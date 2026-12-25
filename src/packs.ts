import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { unpackSkillArchive } from './archive.js';
import { approveCapabilityActivation, capabilitySupport, importCapability, trustCapability, type NativeHarness } from './capabilities.js';
import { assertNoRawSecrets, impliedPermissionsForKind, workflowActivationPermissionsHash, workflowDefinitionFormatIssue } from './native_config.js';
import { importSkills, parseGitSource, parseManifest, scanSkills, trustSkill } from './skills.js';
import { fetchNpmArchiveWithIntegrity, fetchPublicHttps, type HttpsTransport } from './sources.js';
import { verifyDirectorySignature, type SignatureVerificationResult } from './signatures.js';
import { dataHome } from './store.js';
import type { CapabilityKind } from './types.js';

const supportedHarnesses: NativeHarness[] = ['antigravity', 'gemini', 'codex', 'claude', 'opencode', 'cursor', 'pi', 'goose','freebuff'];

export type PackSourceType = 'https-archive' | 'npm' | 'git' | 'local-archive' | 'local-directory';

export type DiscoveredPackComponent = {
  id: string;
  kind: CapabilityKind;
  name: string;
  description: string;
  relativePath: string;
  sha256: string;
  files: string[];
  permissions: string[];
  referencedCredentials: string[];
  optInRequired?: boolean;
  harnessSupport: Record<NativeHarness, 'native' | 'partial' | 'preview-only' | 'unsupported' | 'disabled-by-policy'>;
};

export type PackPreviewResult = {
  schemaVersion: 1;
  source: string;
  sourceType: PackSourceType;
  packName: string;
  packDigest: string;
  signature?: SignatureVerificationResult;
  integrity?: string;
  sourceRevision?: string;
  componentCount: number;
  byKind: Partial<Record<CapabilityKind, number>>;
  components: DiscoveredPackComponent[];
  automaticTrust: false;
  automaticWiring: false;
};

export type InstalledPackRecord = {
  packId: string;
  packName: string;
  sourceType: PackSourceType;
  packDigest: string;
  signature?: SignatureVerificationResult;
  integrity?: string;
  sourceRevision?: string;
  installedAt: string;
  components: {
    componentId: string;
    kind: CapabilityKind;
    name: string;
    sha256: string;
    registryId: string;
    runtimeTrust: 'untrusted' | 'trusted';
    activationApproved?: boolean;
    activationPermissionsHash?: string;
    permissions?: string[];
  }[];
  skippedAgents?: string[];
};

type PacksStateFile = { version: 1; packs: InstalledPackRecord[] };

const packsDir = (home: string): string => join(home, 'packs');
const packsStatePath = (home: string): string => join(packsDir(home), 'installed.json');

function readPacksState(home: string): PacksStateFile {
  const path = packsStatePath(home);
  if (!existsSync(path)) return { version: 1, packs: [] };
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as PacksStateFile;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.packs)) throw new Error('Invalid installed packs metadata.');
  return parsed;
}

function writePacksState(state: PacksStateFile, home: string): void {
  mkdirSync(packsDir(home), { recursive: true, mode: 0o700 });
  writeFileSync(packsStatePath(home), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

function sanitizeName(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return cleaned || 'pack-item';
}

function unwrapSingleTopDir(root: string): string {
  const entries = readdirSync(root, { withFileTypes: true }).filter(e => !e.name.startsWith('.') && e.name !== '__MACOSX');
  if (entries.length === 1 && entries[0]!.isDirectory() && !existsSync(join(root, 'bundle.json')) && !existsSync(join(root, 'SKILL.md')) && !existsSync(join(root, 'plugin.json'))) {
    return join(root, entries[0]!.name);
  }
  return root;
}

/**
 * Normalizes popular GitHub pack/plugin links (e.g. `github:owner/repo/sub#branch` or
 * `https://github.com/owner/repo/tree/main/plugins/foo`) into the strict `parseGitSource` format.
 */
export function normalizePackSource(rawSource: string): string {
  const source = rawSource.trim();
  const ghShorthand = /^github:([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)(?:\/([^#]+))?(?:#([^\s]+))?$/i.exec(source);
  if (ghShorthand) {
    const [, owner, repo, sub, ref] = ghShorthand;
    const cleanRepo = repo!.replace(/\.git$/i, '');
    const suffix = ref && sub ? `#${ref}:${sub}` : ref ? `#${ref}` : sub ? `#HEAD:${sub}` : '';
    return `https://github.com/${owner}/${cleanRepo}.git${suffix}`;
  }
  const ghTree = /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/tree\/([^/?#]+)(?:\/([^?#]+))?\/?$/i.exec(source);
  if (ghTree) {
    const [, owner, repo, branch, sub] = ghTree;
    const cleanRepo = repo!.replace(/\.git$/i, '');
    return `https://github.com/${owner}/${cleanRepo}.git#${branch}${sub ? `:${sub.replace(/\/+$/, '')}` : ''}`;
  }
  return source;
}

async function withStagedPack<T>(
  rawSource: string,
  fn: (staged: { root: string; sourceType: PackSourceType; packName: string; integrity?: string; sourceRevision?: string }) => T,
  transport?: HttpsTransport
): Promise<T> {
  const source = normalizePackSource(rawSource);
  let tempRoot: string | undefined;
  try {
    if (source.startsWith('npm:')) {
      const { archive, integrity } = await fetchNpmArchiveWithIntegrity(source, transport);
      tempRoot = mkdtempSync(join(tmpdir(), 'harness-buddy-pack-'));
      const extractDir = join(tempRoot, 'extract');
      mkdirSync(extractDir, { recursive: true, mode: 0o700 });
      unpackSkillArchive(archive, extractDir);
      const root = unwrapSingleTopDir(extractDir);
      const spec = source.slice(4);
      const packName = sanitizeName(spec.slice(0, spec.lastIndexOf('@')));
      return fn({ root, sourceType: 'npm', packName, integrity });
    }
    if (/^https:\/\//i.test(source) && /\.(?:tgz|tar\.gz|zip)(?:[?#].*)?$/i.test(source)) {
      const archive = await fetchPublicHttps(source, undefined, transport);
      tempRoot = mkdtempSync(join(tmpdir(), 'harness-buddy-pack-'));
      const extractDir = join(tempRoot, 'extract');
      mkdirSync(extractDir, { recursive: true, mode: 0o700 });
      unpackSkillArchive(archive, extractDir);
      const root = unwrapSingleTopDir(extractDir);
      const urlPath = new URL(source).pathname;
      const packName = sanitizeName(basename(urlPath).replace(/\.(?:tar\.gz|tgz|zip)$/i, ''));
      return fn({ root, sourceType: 'https-archive', packName });
    }
    const git = parseGitSource(source);
    if (git) {
      tempRoot = mkdtempSync(join(tmpdir(), 'harness-buddy-pack-'));
      const repoDir = join(tempRoot, 'repo');
      const args = ['clone', '--depth', '1', '--config', 'core.symlinks=false', '--config', 'core.hooksPath=/dev/null', ...(git.branch ? ['--branch', git.branch] : []), git.repository, repoDir];
      execFileSync('git', args, { stdio: 'ignore', timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
      const sourceRevision = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5_000 }).trim();
      const targetRoot = git.path ? resolve(repoDir, git.path) : repoDir;
      if (targetRoot !== repoDir && !targetRoot.startsWith(`${repoDir}${sep}`)) throw new Error('Git pack subdirectory escapes repository root.');
      if (!existsSync(targetRoot)) throw new Error(`Git pack subdirectory not found: ${git.path}`);
      const packName = sanitizeName(git.path ? basename(git.path) : basename(git.repository).replace(/\.git$/i, ''));
      return fn({ root: targetRoot, sourceType: 'git', packName, sourceRevision });
    }
    const localPath = resolve(source);
    if (!existsSync(localPath)) throw new Error(`Pack source not found: ${source}`);
    const stat = lstatSync(localPath);
    if (stat.isSymbolicLink()) throw new Error('Pack source cannot be a symbolic link.');
    if (stat.isFile() && /\.(?:tgz|tar\.gz|zip)$/i.test(localPath)) {
      tempRoot = mkdtempSync(join(tmpdir(), 'harness-buddy-pack-'));
      const extractDir = join(tempRoot, 'extract');
      mkdirSync(extractDir, { recursive: true, mode: 0o700 });
      unpackSkillArchive(readFileSync(localPath), extractDir);
      const root = unwrapSingleTopDir(extractDir);
      const packName = sanitizeName(basename(localPath).replace(/\.(?:tar\.gz|tgz|zip)$/i, ''));
      return fn({ root, sourceType: 'local-archive', packName });
    }
    if (stat.isDirectory()) {
      return fn({ root: realpathSync(localPath), sourceType: 'local-directory', packName: sanitizeName(basename(localPath)) });
    }
    throw new Error('Unsupported pack source. Use a public HTTPS archive/Git URL, npm:<pkg>@<semver>, local archive, or local directory.');
  } finally {
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
  }
}

function inspectFileOrDir(root: string, targetPath: string): { files: string[]; sha256: string; referencedCredentials: string[] } {
  const physicalRoot = realpathSync(root);
  const physicalTarget = realpathSync(targetPath);
  if (physicalTarget !== physicalRoot && !physicalTarget.startsWith(`${physicalRoot}${sep}`)) {
    throw new Error('Pack component escapes staging directory.');
  }
  const refs = new Set<string>();
  const rows: { rel: string; sha256: string; size: number }[] = [];
  const stat = lstatSync(physicalTarget);
  if (stat.isFile()) {
    const bytes = readFileSync(physicalTarget);
    const name = basename(physicalTarget);
    if (name.endsWith('.json')) {
      for (const r of assertNoRawSecrets(JSON.parse(bytes.toString('utf8')) as unknown, name)) refs.add(r);
    } else {
      assertNoRawSecrets(bytes.toString('utf8'), name);
    }
    rows.push({ rel: name, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.byteLength });
  } else {
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.name === '.git' || entry.name === 'node_modules') continue;
        const next = join(dir, entry.name);
        if (entry.isSymbolicLink()) throw new Error(`Pack component cannot contain symlinks: ${entry.name}`);
        if (entry.isDirectory()) { walk(next); continue; }
        if (!entry.isFile()) throw new Error(`Unsupported entry in pack component: ${entry.name}`);
        const bytes = readFileSync(next);
        const rel = relative(physicalTarget, next).split(sep).join('/');
        if (rel.endsWith('.json')) {
          for (const r of assertNoRawSecrets(JSON.parse(bytes.toString('utf8')) as unknown, rel)) refs.add(r);
        } else {
          assertNoRawSecrets(bytes.toString('utf8'), rel);
        }
        rows.push({ rel, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.byteLength });
      }
    };
    walk(physicalTarget);
  }
  if (!rows.length) throw new Error('Pack component has no files.');
  const sha256 = createHash('sha256').update(rows.map(r => `${r.rel}\0${r.sha256}\0${r.size}`).join('\n')).digest('hex');
  return { files: rows.map(r => r.rel), sha256, referencedCredentials: [...refs].sort() };
}

function harnessSupportMap(kind: CapabilityKind, files:readonly string[], allowDeclarativeAgents = false): Record<NativeHarness, 'native' | 'partial' | 'preview-only' | 'unsupported' | 'disabled-by-policy'> {
  return Object.fromEntries(supportedHarnesses.map(h => [
    h,
    (kind === 'agent' || kind === 'subagent') && !allowDeclarativeAgents ? 'disabled-by-policy' : workflowDefinitionFormatIssue(kind,h,files) ? 'unsupported' : capabilitySupport(kind, h, 'global', allowDeclarativeAgents)
  ])) as Record<NativeHarness, 'native' | 'partial' | 'preview-only' | 'unsupported' | 'disabled-by-policy'>;
}

type InternalPackComponent = DiscoveredPackComponent & { fullPath: string; isSingleFile: boolean };

function discoverPackComponents(root: string, allowDeclarativeAgents = false): InternalPackComponent[] {
  const discovered: InternalPackComponent[] = [];
  const seen = new Set<string>();
  const add = (kind: CapabilityKind, name: string, description: string, fullPath: string): void => {
    const isAgent = kind === 'agent' || kind === 'subagent';
    const cleanName = sanitizeName(name);
    const key = `${kind}:${cleanName}`;
    if (seen.has(key)) {
      if(kind==='workflow'||kind==='prompt-command') throw new Error('Duplicate workflow/command identity in pack; use distinct names for distinct native definitions.');
      return;
    }
    seen.add(key);
    const inspected = inspectFileOrDir(root, fullPath);
    const isSingleFile = lstatSync(fullPath).isFile();
    discovered.push({
      id: `${kind}:${cleanName}`,
      kind,
      name: cleanName,
      description: description.trim().slice(0, 1024) || `${kind} component from pack`,
      relativePath: relative(root, fullPath).split(sep).join('/') || '.',
      sha256: inspected.sha256,
      files: inspected.files,
      permissions: isAgent ? ['data-only:declarative-agent-definition-opt-in'] : impliedPermissionsForKind(kind),
      referencedCredentials: inspected.referencedCredentials,
      ...(isAgent ? { optInRequired: true } : {}),
      harnessSupport: harnessSupportMap(kind, inspected.files, allowDeclarativeAgents),
      fullPath,
      isSingleFile
    });
  };

  // 1. Explicit bundle.json manifest takes precedence.
  const bundleManifestPath = join(root, 'bundle.json');
  if (existsSync(bundleManifestPath) && !lstatSync(bundleManifestPath).isSymbolicLink()) {
    const manifest = JSON.parse(readFileSync(bundleManifestPath, 'utf8')) as { components?: { kind: CapabilityKind; name: string; description?: string; path: string }[] };
    if (Array.isArray(manifest.components)) {
      for (const comp of manifest.components) {
        const compPath = resolve(root, comp.path);
        if (compPath !== root && !compPath.startsWith(`${root}${sep}`)) throw new Error(`Pack component path escapes root: ${comp.path}`);
        add(comp.kind, comp.name, comp.description ?? `${comp.kind} ${comp.name}`, compPath);
      }
      return discovered;
    }
  }

  // 2. Root SKILL.md (single skill pack).
  if (existsSync(join(root, 'SKILL.md'))) {
    const meta = parseManifest(join(root, 'SKILL.md'));
    add('skill', meta.name, meta.description, root);
  }

  // 3. skills/<name>/SKILL.md
  const skillsDir = join(root, 'skills');
  if (existsSync(skillsDir) && lstatSync(skillsDir).isDirectory()) {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const skillDir = join(skillsDir, entry.name);
      if (existsSync(join(skillDir, 'SKILL.md'))) {
        const meta = parseManifest(join(skillDir, 'SKILL.md'));
        add('skill', meta.name, meta.description, skillDir);
      }
    }
  }

  // 4. rules/*.md|*.mdc
  const rulesDir = join(root, 'rules');
  if (existsSync(rulesDir) && lstatSync(rulesDir).isDirectory()) {
    for (const entry of readdirSync(rulesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || entry.isSymbolicLink() || !/\.(?:md|mdc)$/i.test(entry.name)) continue;
      const stem = basename(entry.name, extname(entry.name));
      add('rule', stem, `Rule ${stem} from online pack.`, join(rulesDir, entry.name));
    }
  }

  // 5. Native workflow scripts/recipes/templates and prompt commands. These
  // are inert candidates; static format support is distinct from activation.
  for (const [folder, kind] of [['workflows', 'workflow'], ['commands', 'prompt-command']] as const) {
    const dir = join(root, folder);
    if (!existsSync(dir) || !lstatSync(dir).isDirectory()) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const supportedSource=kind==='workflow'?/\.(?:md|toml|js|ya?ml)$/i:/\.(?:md|toml|ya?ml)$/i;
      if (!entry.isFile() || entry.isSymbolicLink() || !supportedSource.test(entry.name)) continue;
      const stem = basename(entry.name, extname(entry.name));
      add(kind, stem, `${kind} ${stem} from online pack.`, join(dir, entry.name));
    }
  }

  // 5b. agents/*.md|*.toml and subagents/*.md|*.toml (premade declarative agent definitions from third-party packs/plugins)
  for (const [folder, kind] of [['agents', 'agent'], ['subagents', 'subagent']] as const) {
    const dir = join(root, folder);
    if (!existsSync(dir) || !lstatSync(dir).isDirectory()) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || entry.isSymbolicLink() || !/\.(?:md|toml)$/i.test(entry.name)) continue;
      const stem = basename(entry.name, extname(entry.name));
      add(kind, stem, `Premade declarative ${kind} ${stem} from pack.`, join(dir, entry.name));
    }
  }

  // 6. mcp.json / mcp_config.json / mcp.yaml / mcp.yml / mcp.toml or mcps/<name>/mcp.*
  for (const fileName of ['mcp.json', 'mcp_config.json', 'mcp.yaml', 'mcp.yml', 'mcp.toml']) {
    const path = join(root, fileName);
    if (existsSync(path) && lstatSync(path).isFile()) {
      add('mcp', sanitizeName(basename(root)), `MCP server definitions from ${fileName}.`, path);
      break;
    }
  }
  const mcpsDir = join(root, 'mcps');
  if (existsSync(mcpsDir) && lstatSync(mcpsDir).isDirectory()) {
    for (const entry of readdirSync(mcpsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      for (const fileName of ['mcp.json', 'mcp_config.json', 'mcp.yaml', 'mcp.yml', 'mcp.toml']) {
        const mcpPath = join(mcpsDir, entry.name, fileName);
        if (existsSync(mcpPath) && lstatSync(mcpPath).isFile()) {
          add('mcp', entry.name, `MCP capability ${entry.name}.`, join(mcpsDir, entry.name));
          break;
        }
      }
    }
  }

  // 6b. lsp.json / lsp_config.json / .lsp.json or lsps/<name>/lsp.json
  for (const fileName of ['lsp.json', 'lsp_config.json', '.lsp.json']) {
    const path = join(root, fileName);
    if (existsSync(path) && lstatSync(path).isFile()) {
      add('lsp', sanitizeName(basename(root)), `LSP server definitions from ${fileName}.`, path);
      break;
    }
  }
  const lspsDir = join(root, 'lsps');
  if (existsSync(lspsDir) && lstatSync(lspsDir).isDirectory()) {
    for (const entry of readdirSync(lspsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const lspPath = join(lspsDir, entry.name, 'lsp.json');
      if (existsSync(lspPath) && lstatSync(lspPath).isFile()) add('lsp', entry.name, `LSP capability ${entry.name}.`, join(lspsDir, entry.name));
    }
  }

  // 7. hooks.json or hooks/<name>/hooks.json
  const rootHooks = join(root, 'hooks.json');
  if (existsSync(rootHooks) && lstatSync(rootHooks).isFile() && !existsSync(join(root, 'plugin.json'))) {
    add('hook', sanitizeName(basename(root)), 'Lifecycle hook definitions from hooks.json.', rootHooks);
  }
  const hooksDir = join(root, 'hooks');
  if (existsSync(hooksDir) && lstatSync(hooksDir).isDirectory()) {
    for (const entry of readdirSync(hooksDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const hookPath = join(hooksDir, entry.name, 'hooks.json');
      if (existsSync(hookPath) && lstatSync(hookPath).isFile()) add('hook', entry.name, `Hook capability ${entry.name}.`, join(hooksDir, entry.name));
    }
  }

  // 8. plugins/<name>/ or root plugin.json / gemini-extension.json / .claude-plugin/plugin.json / .codex-plugin/plugin.json / .cursor-plugin/plugin.json
  const isPluginDir = (dir: string): boolean => existsSync(join(dir, 'plugin.json')) || existsSync(join(dir, '.antigravity-plugin/plugin.json')) || existsSync(join(dir, 'gemini-extension.json')) || existsSync(join(dir, '.claude-plugin/plugin.json')) || existsSync(join(dir, '.codex-plugin/plugin.json')) || existsSync(join(dir, '.cursor-plugin/plugin.json'));
  if (isPluginDir(root)) {
    add('plugin', sanitizeName(basename(root)), `Native plugin ${basename(root)}.`, root);
  }
  const pluginsDir = join(root, 'plugins');
  if (existsSync(pluginsDir) && lstatSync(pluginsDir).isDirectory()) {
    for (const entry of readdirSync(pluginsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const pluginDir = join(pluginsDir, entry.name);
      if (isPluginDir(pluginDir)) add('plugin', entry.name, `Native plugin ${entry.name}.`, pluginDir);
    }
  }

  if (!discovered.length) throw new Error('No supported skills, rules, workflows, commands, hooks, MCPs, or plugins were found in this pack.');
  return discovered;
}

function packDigestFor(components: DiscoveredPackComponent[]): string {
  return createHash('sha256')
    .update(components.map(c => `${c.kind}\0${c.name}\0${c.sha256}${workflowActivationPermissionsHash(c.kind) ? '\0'+workflowActivationPermissionsHash(c.kind) : ''}`).sort().join('\n'))
    .digest('hex');
}

export async function previewOnlinePack(
  source: string,
  options: { transport?: HttpsTransport; allowDeclarativeAgents?: boolean; home?: string } = {}
): Promise<PackPreviewResult> {
  return withStagedPack(source, ({ root, sourceType, packName, integrity, sourceRevision }) => {
    const internal = discoverPackComponents(root, options.allowDeclarativeAgents === true);
    const components: DiscoveredPackComponent[] = internal.map(({ fullPath: _f, isSingleFile: _s, ...pub }) => pub);
    const byKind: Partial<Record<CapabilityKind, number>> = {};
    for (const c of components) byKind[c.kind] = (byKind[c.kind] ?? 0) + 1;
    const signature = verifyDirectorySignature(root, options.home ?? dataHome());
    return {
      schemaVersion: 1,
      source: sourceType === 'local-directory' || sourceType === 'local-archive' ? basename(source) : source,
      sourceType,
      packName,
      packDigest: packDigestFor(components),
      signature,
      ...(integrity ? { integrity } : {}),
      ...(sourceRevision ? { sourceRevision } : {}),
      componentCount: components.length,
      byKind,
      components,
      automaticTrust: false,
      automaticWiring: false
    };
  }, options.transport);
}

export async function installOnlinePack(
  source: string,
  options: { home?: string; expectedDigest?: string; allowDeclarativeAgents?: boolean; transport?: HttpsTransport } = {}
): Promise<InstalledPackRecord> {
  const home = options.home ?? dataHome();
  return withStagedPack(source, ({ root, sourceType, packName, integrity, sourceRevision }) => {
    const internal = discoverPackComponents(root, options.allowDeclarativeAgents === true);
    const digest = packDigestFor(internal);
    if (options.expectedDigest && options.expectedDigest !== digest) {
      throw new Error(`Online pack digest changed after preview (expected ${options.expectedDigest}, got ${digest}).`);
    }
    const stagedImportRoot = mkdtempSync(join(tmpdir(), 'harness-buddy-pack-import-'));
    try {
      const installedComponents: InstalledPackRecord['components'] = [];
      const skippedAgents: string[] = [];
      for (const comp of internal) {
        if ((comp.kind === 'agent' || comp.kind === 'subagent') && !options.allowDeclarativeAgents) {
          skippedAgents.push(comp.id);
          continue;
        }
        if (comp.kind === 'skill') {
          const scan = scanSkills(dirname(comp.fullPath), [{ path: comp.fullPath, harness: `pack:${packName}` }]);
          const result = importSkills(scan, home);
          const skill = result.skills.find(s => s.name === comp.name);
          if (!skill) throw new Error(`Failed to import skill "${comp.name}" from pack.`);
          installedComponents.push({ componentId: comp.id, kind: 'skill', name: comp.name, sha256: comp.sha256, registryId: skill.id, runtimeTrust: 'untrusted' });
        } else {
          let importDir = comp.fullPath;
          if (comp.isSingleFile) {
            importDir = join(stagedImportRoot, comp.kind, comp.name);
            mkdirSync(importDir, { recursive: true, mode: 0o700 });
            const targetName = comp.kind === 'mcp' ? 'mcp.json' : comp.kind === 'hook' ? 'hooks.json' : basename(comp.fullPath);
            writeFileSync(join(importDir, targetName), readFileSync(comp.fullPath), { mode: 0o600 });
          }
          const imported = importCapability(comp.kind, importDir, {
            home,
            name: comp.name,
            description: comp.description,
            allowDeclarativeAgents: options.allowDeclarativeAgents === true
          });
          const permissionsHash=workflowActivationPermissionsHash(comp.kind);
          installedComponents.push({ componentId: comp.id, kind: comp.kind, name: comp.name, sha256: comp.sha256, registryId: imported.id, runtimeTrust: 'untrusted', ...(permissionsHash ? {activationPermissionsHash:permissionsHash,permissions:comp.permissions} : {}) });
        }
      }
      const record: InstalledPackRecord = {
        packId: `pack--${packName}--${digest.slice(0, 16)}`,
        packName,
        sourceType,
        packDigest: digest,
        ...(integrity ? { integrity } : {}),
        ...(sourceRevision ? { sourceRevision } : {}),
        installedAt: new Date().toISOString(),
        components: installedComponents,
        ...(skippedAgents.length ? { skippedAgents } : {})
      };
      const state = readPacksState(home);
      state.packs = [...state.packs.filter(p => p.packId !== record.packId), record];
      writePacksState(state, home);
      return record;
    } finally {
      rmSync(stagedImportRoot, { recursive: true, force: true });
    }
  }, options.transport);
}

/**
 * Explicitly approves every exact-hash component in a previously installed and reviewed pack.
 * Requires the exact SHA-256 `expectedDigest` from `pack preview` / `pack install`.
 */
export function approveInstalledPack(
  packId: string,
  options: { expectedDigest: string; approveActivation?: boolean; home?: string }
): { packId: string; approvedCount: number; activationApprovedCount: number; packDigest: string } {
  const home = options.home ?? dataHome();
  const state = readPacksState(home);
  const pack = state.packs.find(p => p.packId === packId);
  if (!pack) throw new Error(`Unknown installed pack ID: ${packId}`);
  if (pack.packDigest !== options.expectedDigest) {
    throw new Error(`Pack digest mismatch for ${packId}; re-inspect the pack before approving.`);
  }
  // Old pack plans never disclosed expanded native workflow execution rights.
  // Refuse the entire activation request before any trust mutation.
  if(options.approveActivation && pack.components.some(c=>{const hash=workflowActivationPermissionsHash(c.kind);return hash!==undefined && (c.activationPermissionsHash!==hash || JSON.stringify(c.permissions)!==JSON.stringify(impliedPermissionsForKind(c.kind)));})) throw new Error('Pack native workflow permissions changed; re-preview and reinstall before activation approval.');
  let approvedCount = 0;
  let activationApprovedCount = 0;
  for (const comp of pack.components) {
    if (comp.kind === 'skill') {
      trustSkill(comp.registryId, home);
      comp.runtimeTrust = 'trusted';
      approvedCount++;
    } else {
      trustCapability(comp.registryId, home);
      comp.runtimeTrust = 'trusted';
      approvedCount++;
      if (options.approveActivation) {
        approveCapabilityActivation(comp.registryId, home);
        comp.activationApproved = true;
        activationApprovedCount++;
      }
    }
  }
  writePacksState(state, home);
  return { packId, approvedCount, activationApprovedCount, packDigest: pack.packDigest };
}

export function listInstalledPacks(home = dataHome()): { version: 1; packs: InstalledPackRecord[] } {
  return readPacksState(home);
}
