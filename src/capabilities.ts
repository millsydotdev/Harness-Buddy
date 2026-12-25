import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, opendirSync, openSync, readSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { dataHome, isExecutableResource, readRegistry, skillPermissions, writeRegistry } from './store.js';
import { classifySkillFile, getSkill, trustedSkillResourcePaths } from './skills.js';
import { runtimeEligibility } from './lifecycle-state.js';
import { assertNoRawSecrets, assertSafeMcpDefinition, impliedPermissionsForKind, mergeAntigravityHooks, mergeCodexTomlMcp, mergeGooseYamlMcp, mergeManagedRuleBlock, parseJsoncObject, parseMcpConfigText, patchJsoncTopLevelKey, redactSecretsInText, renderCursorMdcRule, renderGooseYamlRecipe, renderMarkdownAgentToCodexToml, toggleCodexTomlPlugin, verifyNativeConfigHealth, type NativeConfigHealthReport } from './native_config.js';
import { mergeNativeLspConfig } from './lsp.js';
import { recordAuditEvent } from './security_guard.js';
import type { CapabilityKind, CapabilityRecord, Registry, SkillFile } from './types.js';
import type { NativeHarness } from './harness_adapters.js';
import { harnessAdapterEnabled, nativeRoots, projectNativeRoots } from './harness_adapters.js';

export type { NativeHarness } from './harness_adapters.js';

const kinds: CapabilityKind[] = ['skill', 'rule', 'workflow', 'tool', 'mcp', 'lsp', 'prompt-command', 'shell-command', 'agent', 'subagent', 'plugin', 'hook'];
const skippedDirs = new Set(['.git', 'node_modules', '.cache', '__pycache__']);
const sensitivePath = /(^|\/)(\.env(?:\..*)?|credentials?(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519)|[^/]*(?:private[-_]?key|token|secret)[^/]*)$/i;
const sensitiveContent = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16})\b|["'](?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret|secret|token|authorization|x-api-key)["']\s*:\s*["'](?!\$\{)[^"']{8,}["']/i;

type CapabilityOptions = { name?: string; description?: string; home?: string; allowDeclarativeAgents?: boolean; pinnedSourceUrl?: string; expectedPackageSha256?: string; expectedRevision?: string | null; refuseRegistryRecovery?: boolean; reviewedSource?: { url: string; manifestSha256: string } };

const MAX_CAPABILITY_DEPTH=16;
const MAX_CAPABILITY_ENTRIES=2048;
const MAX_CAPABILITY_FILES=256;
const MAX_CAPABILITY_FILE_BYTES=2*1024*1024;
const MAX_CAPABILITY_BYTES=8*1024*1024;

/** Read a fixed-size regular file; never follow symlinks or let a growing
 * source allocate arbitrary memory after the initial stat. */
function readBoundedCapabilityFile(path:string):{contents:Buffer;mode:number}{
  if(realpathSync(path)!==path)throw new Error('Capability package path changed or is a symlink.');
  const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try {
    const before=fstatSync(fd);
    if(!before.isFile()||before.size>MAX_CAPABILITY_FILE_BYTES)throw new Error('Capability file exceeds its size limit or is not a regular file.');
    const contents=Buffer.alloc(before.size);
    let total=0;
    while(total<contents.length){
      const n=readSync(fd,contents,total,contents.length-total,total);
      if(!n)throw new Error('Capability file changed during import.');
      total+=n;
    }
    const extra=Buffer.alloc(1);
    const after=fstatSync(fd), current=lstatSync(path);
    if(readSync(fd,extra,0,1,total)!==0||after.size!==before.size||
        after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs||
        current.ino!==before.ino||current.dev!==before.dev||current.mtimeMs!==before.mtimeMs||
        current.ctimeMs!==before.ctimeMs||current.isSymbolicLink())throw new Error('Capability file changed during import.');
    return {contents,mode:before.mode&0o111?1:0};
  }finally{closeSync(fd);}
}

function packageFiles(root: string, formatVersion?: 2): { files: SkillFile[]; contents: Map<string, Buffer>; sha256: string } {
  if(lstatSync(root).isSymbolicLink())throw new Error('Capability root cannot be a symbolic link.');
  const physicalRoot = realpathSync(root);
  const rows: SkillFile[] = [];
  const contents = new Map<string, Buffer>();
  let entries=0,total=0;
  const visit = (dir: string,depth:number): void => {
    if(depth>MAX_CAPABILITY_DEPTH||realpathSync(dir)!==dir)throw new Error('Capability package exceeds depth limit or contains a symlink.');
    const handle=opendirSync(dir);
    try {
      for(let entry=handle.readSync();entry;entry=handle.readSync()){
        if(++entries>MAX_CAPABILITY_ENTRIES)throw new Error('Capability package exceeds entry-count limit.');
        if (skippedDirs.has(entry.name)) continue;
        const path = join(dir, entry.name);
        if (entry.isSymbolicLink()) throw new Error('Capability packages cannot contain symbolic links.');
        if (entry.isDirectory()) { visit(path,depth+1); continue; }
        if (!entry.isFile()) throw new Error('Unsupported capability package entry.');
        if(rows.length>=MAX_CAPABILITY_FILES)throw new Error('Capability package exceeds file-count limit.');
        const rel = relative(physicalRoot, path).split(sep).join('/');
        if (sensitivePath.test(rel)||/[\0\r\n\\]/.test(rel)) throw new Error('Credential-like or invalid capability file path excluded.');
        const {contents:bytes,mode}=readBoundedCapabilityFile(path);
        total+=bytes.byteLength;
        if(total>MAX_CAPABILITY_BYTES)throw new Error('Capability package exceeds aggregate size limit.');
        if (sensitiveContent.test(bytes.toString('utf8'))) throw new Error(`Credential-like content excluded from capability package: ${rel}`);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const classification = classifySkillFile(rel, mode);
        rows.push({ path: rel, sha256, size: bytes.byteLength, ...(formatVersion === 2 ? { mode, classification } : {}) });
        contents.set(rel, bytes);
      }
    }finally{handle.closeSync();}
  };
  visit(physicalRoot,0);
  if (!rows.length) throw new Error('Capability package is empty.');
  rows.sort((a, b) => a.path.localeCompare(b.path));
  const sha256 = createHash('sha256').update(rows.map(file => formatVersion === 2 ? `${file.path}\0${file.sha256}\0${file.size}\0${file.mode}\0${file.classification}` : `${file.path}\0${file.sha256}\0${file.size}`).join('\n')).digest('hex');
  return { files: rows, contents, sha256 };
}

export function importCapability(kind: CapabilityKind, source: string, options: CapabilityOptions = {}): CapabilityRecord {
  if (!kinds.includes(kind) || kind === 'skill') throw new Error('Import skills with `harness-buddy install`; capability import accepts tools, rules, workflows, MCPs, commands, plugins, hooks, and opt-in declarative agents.');
  if ((kind === 'agent' || kind === 'subagent') && !options.allowDeclarativeAgents) throw new Error('Agent and subagent capabilities are disabled; delegation is not supported.');
  const home = options.home ?? dataHome();
  const root = resolve(source);
  if (!existsSync(root) || lstatSync(root).isSymbolicLink() || !lstatSync(root).isDirectory()) throw new Error('Capability source must be a real local directory.');
  const name = options.name ?? basename(root).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64) throw new Error('Capability names must use lowercase letters, digits, and single hyphens (max 64 characters).');
  const description = (options.description ?? `${kind} capability imported for native harness use.`).trim();
  if (!description || description.length > 1024) throw new Error('Capability description must be 1–1024 characters.');
  const pinned = options.pinnedSourceUrl;
  if (pinned && !/^https:\/\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/blob\/[a-f0-9]{40}\/instructions\/[a-z0-9-]+\.instructions\.md$/.test(pinned))
    throw new Error('Invalid pinned GitHub rule provenance.');
  const reviewed=options.reviewedSource;
  if(reviewed&&(pinned||!/^https:\/\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/blob\/[a-f0-9]{40}\/[A-Za-z0-9._/-]+$/.test(reviewed.url)||! /^[a-f0-9]{64}$/.test(reviewed.manifestSha256)||! /^[a-f0-9]{64}$/.test(options.expectedPackageSha256??'')||options.expectedRevision===undefined))throw new Error('Invalid exact reviewed capability provenance.');
  const provenance = { path: reviewed?.url ?? pinned ?? root, harness: reviewed ? 'reviewed GitHub candidate' : pinned ? 'pinned GitHub rule' : 'local import', firstSeen: new Date().toISOString() };
  const tree = packageFiles(root,2);
  if(options.expectedPackageSha256!==undefined&&tree.sha256!==options.expectedPackageSha256)throw new Error('Reviewed capability package digest changed.');
  const id = `${kind}--${name}--${tree.sha256.slice(0, 16)}`;
  const registry = readRegistry(home, options.refuseRegistryRecovery === true);
  const existing = registry.capabilities.find(item => item.id === id);
  if (existing) {
    readVerifiedCapability(existing.id,home, options.refuseRegistryRecovery === true);
    if (existing.sources.some(sourceRecord => sourceRecord.path === provenance.path)) return existing;
    existing.sources.push(provenance);
    writeRegistry(registry, home, options.expectedRevision);
    return existing;
  }
  const record: CapabilityRecord = {
    id, kind, name, description, sha256: tree.sha256, files: tree.files, packageFormatVersion:2,
    sources: [provenance],
    reviewRequired: true, reviewReasons: ['New capability package requires explicit review.', ...(reviewed ? ['Reviewed local intake manifest: '+reviewed.manifestSha256+'; no runtime permission granted.'] : [])],
    runtimeTrust: 'untrusted', importedAt: new Date().toISOString()
  };
  const transactionId = `transaction-${randomUUID()}`;
  const packageRoot = join(home, 'transactions', transactionId, 'capabilities', id, name);
  try {
    mkdirSync(packageRoot, { recursive: true, mode: 0o700 });
    for (const file of tree.files) {
      const target = join(packageRoot, file.path);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, tree.contents.get(file.path)!, { mode: file.mode ? 0o700 : 0o600, flag: 'wx' });
    }
    const staged=packageFiles(packageRoot,2);
    if(staged.sha256!==tree.sha256||JSON.stringify(staged.files)!==JSON.stringify(tree.files))throw new Error('Staged capability integrity check failed.');
  }catch(error){
    // Before handing off to the registry transaction, we own this staging root.
    rmSync(join(home,'transactions',transactionId),{recursive:true,force:true});
    throw error;
  }
  registry.capabilities.push(record);
  writeRegistry(registry, home, options.expectedRevision, { id: transactionId, moves: [{ staged: `transactions/${transactionId}/capabilities/${id}/${name}`, target: `library/capabilities/${id}/${name}` }] });
  return record;
}

function readVerifiedCapability(id: string, home: string, refuseRegistryRecovery = false): { capability: CapabilityRecord; path: string; contents: Map<string, Buffer> } {
  const capability = readRegistry(home, refuseRegistryRecovery).capabilities.find(item => item.id === id);
  if (!capability) throw new Error(`Unknown capability id: ${id}`);
  const path = join(home, 'library', 'capabilities', id, capability.name);
  if(capability.packageFormatVersion!==2)throw new Error('Legacy capability lacks mode/classification integrity. Re-import and explicitly approve the new exact digest.');
  const physicalLibrary=realpathSync(join(home,'library','capabilities'));
  const physicalPath=realpathSync(path);
  if(physicalPath!==join(physicalLibrary,id,capability.name))throw new Error('Capability package escaped its exact library owner.');
  const actual = packageFiles(path,capability.packageFormatVersion);
  if (actual.sha256 !== capability.sha256 || JSON.stringify(actual.files) !== JSON.stringify(capability.files)) throw new Error(`Capability package integrity check failed: ${id}`);
  return { capability, path, contents: actual.contents };
}

export function inspectCapability(id: string, home = dataHome(), refuseRegistryRecovery = false): { capability: CapabilityRecord; path: string } {
  const { capability, path } = readVerifiedCapability(id, home, refuseRegistryRecovery);
  return { capability, path };
}

export function trustCapability(id: string, home = dataHome()): CapabilityRecord {
  const { capability } = inspectCapability(id, home);
  const registry = readRegistry(home);
  const record = registry.capabilities.find(item => item.id === id)!;
  record.runtimeTrust = 'trusted';
  record.trustHash = record.sha256;
  record.reviewRequired = false;
  record.reviewReasons = [];
  writeRegistry(registry, home);
  try { recordAuditEvent({ harness: 'admin', category: 'policy', action: 'capability-trust', decision: 'allow', reason: `Trusted capability ${record.id} (${record.sha256.slice(0, 12)}).`, home }); } catch { /* non-blocking audit */ }
  return record;
}

export function approveCapabilityActivation(id: string, home = dataHome()): CapabilityRecord {
  const { capability } = inspectCapability(id, home);
  if (capability.runtimeTrust !== 'trusted' || capability.trustHash !== capability.sha256) throw new Error('Trust the exact capability hash before approving native activation.');
  const registry = readRegistry(home);
  const record = registry.capabilities.find(item => item.id === id)!;
  record.activationHash = record.sha256;
  writeRegistry(registry, home);
  try { recordAuditEvent({ harness: 'admin', category: 'policy', action: 'capability-activate-approve', decision: 'allow', reason: `Approved capability activation ${record.id} (${record.sha256.slice(0, 12)}).`, home }); } catch { /* non-blocking audit */ }
  return record;
}

export function approveCapabilitySync(id: string, home = dataHome()): CapabilityRecord {
  const { capability } = inspectCapability(id, home);
  const registry = readRegistry(home);
  const record = registry.capabilities.find(item => item.id === id)!;
  record.syncApprovalHash = capability.sha256;
  record.reviewRequired = false;
  record.reviewReasons = [];
  writeRegistry(registry, home);
  try { recordAuditEvent({ harness: 'admin', category: 'policy', action: 'capability-sync-approve', decision: 'allow', reason: `Approved capability sync ${record.id} (${record.sha256.slice(0, 12)}).`, home }); } catch { /* non-blocking audit */ }
  return record;
}

export type WiringScope = 'global' | 'project';

function rootsForScope(scope: WiringScope): Record<NativeHarness, Partial<Record<CapabilityKind, string>>> {
  return scope === 'project' ? projectNativeRoots : nativeRoots;
}

export function nativeCapabilityTarget(kind: CapabilityKind, harness: NativeHarness, baseDir = process.env.HOME ?? process.cwd(), scope: WiringScope = 'global'): string | undefined {
  const root = rootsForScope(scope)[harness][kind];
  return root ? resolve(baseDir, root) : undefined;
}

export type CapabilitySupport = 'native' | 'partial' | 'preview-only' | 'unsupported';
export type CapabilitySupportInfo = { support: CapabilitySupport; evidence: 'official-contract' | 'adapter-fixture'; reason: string };

export function capabilitySupportInfo(kind: CapabilityKind, harness: NativeHarness, scope: WiringScope = 'global', allowDeclarativeAgents = false): CapabilitySupportInfo {
  if ((kind === 'agent' || kind === 'subagent') && !allowDeclarativeAgents) {
    return { support: 'unsupported', evidence: 'official-contract', reason: 'Declarative agent wiring is disabled by Harness Buddy policy.' };
  }
  if (harness === 'freebuff' && kind === 'rule') {
    return scope === 'project'
      ? { support: 'native', evidence: 'official-contract', reason: 'Freebuff reads project AGENTS.md; the managed-block renderer merges a rule into it without altering user prose.' }
      : { support: 'unsupported', evidence: 'official-contract', reason: 'Freebuff documents no global instruction file; rules use project AGENTS.md.' };
  }
  if (harness === 'freebuff' && kind === 'mcp') {
    return { support: 'native', evidence: 'official-contract', reason: 'Freebuff reads stdio MCP servers from .agents/mcp.json in the project or home directory.' };
  }
  if (harness === 'freebuff' && kind === 'hook') {
    return { support: 'unsupported', evidence: 'official-contract', reason: 'Freebuff hooks are Desktop approval settings with no documented file contract; this adapter does not write them.' };
  }
  if (harness === 'freebuff' && kind !== 'skill') {
    return { support: 'unsupported', evidence: 'official-contract', reason: `Freebuff documents no ${kind} discovery surface for Harness Buddy to wire.` };
  }
  if (harness === 'codex' && kind === 'rule') {
    return { support: 'native', evidence: 'official-contract', reason: 'Managed-block Markdown rule renderer merges idempotently into AGENTS.md without altering user prose.' };
  }
  if (harness === 'codex' && scope === 'project' && (kind === 'workflow' || kind === 'prompt-command')) {
    return { support: 'preview-only', evidence: 'official-contract', reason: 'Project workflows should use skills; legacy custom prompts are local-only and deprecated. No project prompt adapter is enabled.' };
  }
  if (harness === 'codex' && (kind === 'workflow' || kind === 'prompt-command')) {
    return { support: 'partial', evidence: 'official-contract', reason: 'Uses Codex legacy custom prompts, which remain available globally but are deprecated.' };
  }
  if (harness === 'opencode' && kind === 'rule') {
    return { support: 'unsupported', evidence: 'official-contract', reason: 'OpenCode project instructions use AGENTS.md or configured instructions; there is no standalone .opencode/rules discovery surface.' };
  }
  if (harness === 'gemini' && kind === 'rule') {
    return { support: 'native', evidence: 'official-contract', reason: 'Managed-block Markdown rule renderer merges idempotently into GEMINI.md without altering user prose.' };
  }
  if (harness === 'cursor' && kind === 'rule') {
    return { support: 'native', evidence: 'official-contract', reason: 'Cursor .mdc rule renderer emits frontmatter-formatted rules into .cursor/rules/.' };
  }
  if (harness === 'antigravity' && kind === 'workflow') {
    return { support: 'native', evidence: 'official-contract', reason: 'Antigravity legacy Markdown workflows remain discoverable but are deprecated in favor of Agent Skills.' };
  }
  if (harness === 'goose' && (kind === 'workflow' || kind === 'prompt-command')) {
    return { support: 'native', evidence: 'official-contract', reason: 'Goose YAML recipe renderer emits native version 1.0.0 recipes into the Goose recipes directory.' };
  }
  if (harness === 'goose' && ['rule', 'agent', 'subagent'].includes(kind)) {
    return { support: 'unsupported', evidence: 'official-contract', reason: 'Goose uses AGENTS.md guidance and YAML recipes; this capability kind has no standalone Goose file adapter.' };
  }
  if (kind === 'skill' && ['codex', 'claude', 'gemini', 'opencode', 'antigravity', 'goose', 'pi', 'cursor', 'freebuff'].includes(harness)) {
    return { support: 'native', evidence: 'official-contract', reason: 'Agent Skills package format and harness discovery path are documented.' };
  }
  if (kind === 'agent' || kind === 'subagent') {
    return ['codex', 'claude', 'opencode', 'antigravity'].includes(harness)
      ? { support: 'native', evidence: 'official-contract', reason: `${harness} documents this agent definition format and discovery path.` }
      : { support: 'preview-only', evidence: 'adapter-fixture', reason: 'The destination has adapter fixture coverage, but native agent discovery and format are not established.' };
  }
  if (harness === 'codex' && ['mcp', 'hook'].includes(kind)) {
    return { support: 'native', evidence: 'official-contract', reason: `Codex documents this ${kind} configuration surface.` };
  }
  if (harness === 'claude' && ['rule', 'workflow', 'prompt-command', 'mcp', 'hook', 'plugin'].includes(kind)) {
    return { support: 'native', evidence: 'official-contract', reason: `Claude Code documents this ${kind} format and discovery surface.` };
  }
  if (harness === 'gemini' && ['workflow', 'prompt-command', 'mcp', 'hook', 'plugin'].includes(kind)) {
    return { support: 'native', evidence: 'official-contract', reason: `Gemini CLI documents this ${kind} format and discovery surface.` };
  }
  if (harness === 'opencode' && ['workflow', 'prompt-command', 'mcp', 'plugin'].includes(kind)) {
    return { support: 'native', evidence: 'official-contract', reason: `OpenCode documents this ${kind} format and discovery surface.` };
  }
  if (harness === 'antigravity' && ['rule', 'prompt-command', 'mcp', 'hook', 'plugin'].includes(kind)) {
    return { support: 'native', evidence: 'official-contract', reason: `Antigravity documents this ${kind} format and discovery surface.` };
  }
  if (harness === 'goose' && kind === 'mcp') {
    return { support: 'native', evidence: 'official-contract', reason: 'Goose documents its MCP extension configuration.' };
  }
  if (kind === 'lsp' && ['antigravity', 'claude', 'opencode', 'codex'].includes(harness)) {
    return { support: 'native', evidence: 'official-contract', reason: `${harness} documents an LSP configuration surface implemented by this adapter.` };
  }
  if (kind === 'shell-command' && harness === 'opencode') {
    return { support: 'native', evidence: 'official-contract', reason: 'OpenCode discovers Markdown commands with shell blocks; execution remains under OpenCode tool permissions.' };
  }
  if (kind === 'hook' && harness === 'opencode') return { support: 'partial', evidence: 'official-contract', reason: 'OpenCode hooks are configuration-based; this adapter does not safely wire hook definitions.' };
  if (kind === 'plugin' && harness !== 'opencode') return { support: 'partial', evidence: 'adapter-fixture', reason: 'The adapter handles only a subset of native plugin package formats.' };
  if (kind === 'tool') return harness === 'opencode'
    ? { support: 'native', evidence: 'official-contract', reason: 'OpenCode discovers TypeScript and JavaScript tools from its native tools directory.' }
    : { support: 'unsupported', evidence: 'official-contract', reason: 'This adapter does not implement a native tool module format for the selected harness.' };
  if (kind === 'shell-command') return harness === 'opencode'
    ? { support: 'partial', evidence: 'official-contract', reason: 'OpenCode shell blocks execute outside the agent tool permission flow and require explicit review.' }
    : { support: 'unsupported', evidence: 'official-contract', reason: 'This adapter does not implement native shell command wiring for the selected harness.' };
  if (rootsForScope(scope)[harness][kind]) {
    return { support: 'preview-only', evidence: 'adapter-fixture', reason: 'Destination is covered by Harness Buddy fixtures only; host discovery and file format are not established.' };
  }
  return { support: 'unsupported', evidence: 'official-contract', reason: `No ${scope} adapter is defined for ${kind} on ${harness}.` };
}

export function capabilitySupport(kind: CapabilityKind, harness: NativeHarness, scope: WiringScope = 'global', allowDeclarativeAgents = false): CapabilitySupport {
  return capabilitySupportInfo(kind, harness, scope, allowDeclarativeAgents).support;
}

type WiringSnapshot = { version: 1; id: string; kind: CapabilityKind; harness: NativeHarness; scope?: WiringScope; homeDir: string; target: string; createdAt: string; operation?: 'plugin-state'; publicationManifest?: { path: string; previous?: string; previousSha256?: string; afterSha256: string; legacyPath?: string; legacyPrevious?: string; legacyPreviousSha256?: string }; files: { path: string; existed: boolean; content?: string; mode?: number; afterSha256: string; afterExists?: boolean }[] };
type ManagedSkillPublication = { version: 1; id: string; contentHash: string; harness: NativeHarness; homeDir: string; target: string; transaction: string; permissions: { supportingResources: boolean; executableResources: boolean }; files: { path: string; sha256: string }[] } | { version: 2; id: string; contentHash: string; homeDir: string; target: string; transaction: string; permissions: { supportingResources: boolean; executableResources: boolean }; files: { path: string; sha256: string }[] };

function publicationManifestPath(id: string, _harness: NativeHarness, target: string, home: string): string {
  const key = createHash('sha256').update(`${id}\0${resolve(target)}`).digest('hex');
  return join(home, 'backups', `native-skill-${key}.json`);
}

function legacyPublicationManifestPath(id: string, harness: NativeHarness, target: string, home: string): string {
  const key = createHash('sha256').update(`${id}\0${harness}\0${resolve(target)}`).digest('hex');
  return join(home, 'backups', `native-skill-${key}.json`);
}

function readPublicationManifest(path: string, id: string, harness: NativeHarness, target: string, homeDir: string): { value?: ManagedSkillPublication; raw?: string } {
  if (!existsSync(path)) return {};
  if (lstatSync(path).isSymbolicLink() || !statSync(path).isFile() || statSync(path).size > 128 * 1024) throw new Error('Managed native publication record is unreadable; refusing to modify the target.');
  const raw = readFileSync(path, 'utf8');
  const value = JSON.parse(raw) as ManagedSkillPublication;
  const safeFiles = Array.isArray(value.files) && value.files.length <= 256 && value.files.every(file => file && typeof file.path === 'string' && file.path.length <= 1024 && !file.path.includes('\\') && file.path.split('/').every(part => !!part && part !== '.' && part !== '..') && /^[a-f0-9]{64}$/.test(file.sha256));
  if (![1, 2].includes(value.version) || value.id !== id || value.version === 1 && value.harness !== harness || !/^[0-9a-f-]{36}$/.test(value.transaction) || resolve(value.homeDir) !== resolve(homeDir) || resolve(value.target) !== resolve(target) || !/^[a-f0-9]{64}$/.test(value.contentHash) || !safeFiles || !value.permissions || typeof value.permissions.supportingResources !== 'boolean' || typeof value.permissions.executableResources !== 'boolean') throw new Error('Managed native publication record does not match the requested skill and target.');
  return { value, raw };
}

function writePublicationManifest(path: string, value: ManagedSkillPublication): string {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const raw = `${JSON.stringify(value, null, 2)}\n`;
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, raw, { mode: 0o600, flag: 'wx' });
  renameSync(temporary, path);
  return createHash('sha256').update(raw).digest('hex');
}

function assertNoSymlinkPath(root: string, target: string): void {
  let current = root;
  for (const segment of relative(root, target).split(sep).filter(Boolean)) {
    current = join(current, segment);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) throw new Error(`Refusing symlink in harness path: ${current}`);
  }
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${label} configuration.`);
  return value as Record<string, unknown>;
}

function readJsonObject(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  if (lstatSync(path).isSymbolicLink()) throw new Error(`Refusing to modify symlinked harness configuration: ${path}`);
  const raw = readFileSync(path, 'utf8');
  return path.toLowerCase().endsWith('.jsonc')
    ? parseJsoncObject(raw, basename(path))
    : record(JSON.parse(raw) as unknown, 'harness');
}

function capabilityPayloads(capability: CapabilityRecord, harness: NativeHarness, homeDir: string, packageRoot: string, scope: WiringScope = 'global', skillResourcePaths?: Set<string>): { path: string; content: Buffer; mode?: number }[] {
  if (capability.kind === 'plugin' && harness === 'claude') {
    const manifestPath = join(packageRoot, '.claude-plugin', 'plugin.json');
    if (!existsSync(manifestPath)) throw new Error('Claude plugin packages require .claude-plugin/plugin.json.');
    const manifest = record(JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown, 'Claude plugin manifest');
    if (manifest.name !== capability.name) throw new Error('Claude plugin manifest name must match the capability name.');
  }
  if (capability.kind === 'plugin' && harness === 'gemini') {
    const manifestPath = join(packageRoot, 'gemini-extension.json');
    if (!existsSync(manifestPath)) throw new Error('Gemini plugin packages require a gemini-extension.json manifest.');
    const manifest = record(JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown, 'Gemini extension manifest');
    if (manifest.name !== capability.name) throw new Error('Gemini extension manifest name must match the capability name.');
  }
  if (capability.kind === 'plugin' && harness === 'antigravity') {
    const manifestPath = existsSync(join(packageRoot, 'plugin.json'))
      ? join(packageRoot, 'plugin.json')
      : join(packageRoot, '.antigravity-plugin', 'plugin.json');
    if (!existsSync(manifestPath)) throw new Error('Antigravity plugin packages require a plugin.json manifest.');
    const manifest = record(JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown, 'Antigravity plugin manifest');
    if (manifest.name !== undefined && manifest.name !== capability.name) throw new Error('Antigravity plugin manifest name must match the capability name.');
    assertNoRawSecrets(manifest, 'plugin.json');
    const pluginHooksPath = join(packageRoot, 'hooks.json');
    if (existsSync(pluginHooksPath)) {
      const parsedHooks = record(JSON.parse(readFileSync(pluginHooksPath, 'utf8')) as unknown, 'Antigravity plugin hooks.json');
      mergeAntigravityHooks({}, parsedHooks);
    }
    const pluginMcpPath = join(packageRoot, 'mcp_config.json');
    if (existsSync(pluginMcpPath)) {
      const parsedMcp = record(JSON.parse(readFileSync(pluginMcpPath, 'utf8')) as unknown, 'Antigravity plugin mcp_config.json');
      assertNoRawSecrets(parsedMcp, 'mcp_config.json');
    }
  }
  if (capability.kind !== 'mcp' && capability.kind !== 'hook' && capability.kind !== 'lsp') {
    let payloadFiles = capability.files;
    if (capability.kind === 'rule' && capability.sources.some(source => source.harness === 'pinned GitHub rule')) {
      const expected = [`${capability.name}.instructions.md`, 'GITHUB-PROVENANCE.json', 'LICENSE'].sort();
      if (JSON.stringify(capability.files.map(file => file.path).sort()) !== JSON.stringify(expected)) {
        throw new Error('Pinned GitHub rule must contain one exact rule, license and provenance.');
      }
      payloadFiles = capability.files.filter(file => file.path === `${capability.name}.instructions.md`);
    }
    return payloadFiles.filter(file => capability.kind !== 'skill' || file.path === 'SKILL.md' || !skillResourcePaths || skillResourcePaths.has(file.path)).map(file => {
      if (capability.kind === 'skill') return { path: join(capability.name, file.path), content: readFileSync(join(packageRoot, file.path)), ...(file.mode === undefined ? {} : { mode: file.mode }) };
      if (capability.kind === 'rule') {
        if (payloadFiles.length !== 1 || !/\.(?:md|mdc)$/i.test(file.path)) throw new Error('Rule wiring requires one Markdown rule file.');
        const rawText = readFileSync(join(packageRoot, file.path), 'utf8');
        if (harness === 'codex' || harness === 'gemini' || harness === 'freebuff') {
          const relFile = harness === 'freebuff'
            ? 'AGENTS.md'
            : harness === 'codex'
              ? (scope === 'project' ? 'AGENTS.md' : '.codex/AGENTS.md')
              : (scope === 'project' ? 'GEMINI.md' : '.gemini/GEMINI.md');
          const destPath = join(homeDir, relFile);
          let existingText = '';
          if (existsSync(destPath)) {
            if (lstatSync(destPath).isSymbolicLink()) throw new Error(`Refusing symlinked harness rule file: ${destPath}`);
            existingText = readFileSync(destPath, 'utf8');
          }
          const merged = mergeManagedRuleBlock(existingText, capability.name, rawText);
          return { path: relFile, content: Buffer.from(merged, 'utf8') };
        }
        if (harness === 'cursor') {
          const rendered = renderCursorMdcRule(rawText, capability.name);
          return { path: `${capability.name}.mdc`, content: Buffer.from(rendered, 'utf8') };
        }
        return { path: `${capability.name}.md`, content: Buffer.from(rawText, 'utf8') };
      }
      if (capability.kind === 'workflow') {
        if (capability.files.length !== 1 || !/\.(?:md|toml|yaml|yml)$/i.test(file.path)) throw new Error('Workflow wiring requires one native Markdown, TOML, or YAML workflow file.');
        const extension = file.path.slice(file.path.lastIndexOf('.')).toLowerCase();
        const rawBytes = readFileSync(join(packageRoot, file.path));
        if (harness === 'goose') {
          if (extension === '.yaml' || extension === '.yml') return { path: `${capability.name}.yaml`, content: rawBytes };
          return { path: `${capability.name}.yaml`, content: Buffer.from(renderGooseYamlRecipe(rawBytes.toString('utf8'), capability.name), 'utf8') };
        }
        if (harness === 'gemini' && extension !== '.md') throw new Error('Gemini CLI workflow commands require Markdown.');
        if (harness !== 'gemini' && extension !== '.md') throw new Error(`${harness} workflow definitions require Markdown.`);
        return { path: `${capability.name}${extension}`, content: rawBytes };
      }
      if (capability.kind === 'tool') {
        if (harness !== 'opencode' || capability.files.length !== 1 || !/\.(?:ts|js)$/i.test(file.path)) throw new Error('OpenCode tool wiring requires one TypeScript or JavaScript tool module.');
        const extension = file.path.slice(file.path.lastIndexOf('.')).toLowerCase();
        return { path: `${capability.name}${extension}`, content: readFileSync(join(packageRoot, file.path)) };
      }
      if (['agent', 'subagent', 'prompt-command', 'shell-command'].includes(capability.kind)) {
        if (capability.files.length !== 1 || !/\.(?:md|toml)$/i.test(file.path)) throw new Error(`${capability.kind} wiring requires one native definition file.`);
        const extension = file.path.slice(file.path.lastIndexOf('.')).toLowerCase();
        if (harness === 'gemini' && capability.kind === 'prompt-command' && extension !== '.md') throw new Error('Gemini CLI prompt commands require Markdown.');
        const content = readFileSync(join(packageRoot, file.path));
        if (harness === 'codex' && ['agent', 'subagent'].includes(capability.kind)) {
          if (extension === '.toml') return { path: `${capability.name}.toml`, content };
          // Deterministically convert standard premade Markdown agent definitions to Codex TOML.
          return { path: `${capability.name}.toml`, content: Buffer.from(renderMarkdownAgentToCodexToml(content.toString('utf8'), capability.name), 'utf8') };
        }
        if (harness === 'goose' && capability.kind === 'prompt-command') {
          return { path: `${capability.name}.yaml`, content: Buffer.from(renderGooseYamlRecipe(content.toString('utf8'), capability.name), 'utf8') };
        }
        if (capability.kind === 'shell-command' && (harness !== 'opencode' || extension !== '.md' || !/!\s*`[^`\n]+`/.test(content.toString('utf8')))) throw new Error('OpenCode shell commands require one Markdown command containing an explicit !`...` shell block.');
        if (capability.kind !== 'shell-command' && !(harness === 'gemini' && capability.kind === 'prompt-command') && extension !== '.md') throw new Error(`${harness} ${capability.kind} definitions require Markdown.`);
        const definition = content.toString('utf8');
        if ((harness === 'gemini' || harness === 'antigravity') && ['agent', 'subagent'].includes(capability.kind)) {
          const frontmatter = /^---\s*\n([\s\S]*?)\n---(?:\s*\n|$)/.exec(definition)?.[1];
          if (!frontmatter || !/^name:\s*[^\s#]+\s*$/m.test(frontmatter) || !/^description:\s*\S.*$/m.test(frontmatter)) throw new Error(`${harness} agent definitions require YAML frontmatter with name and description.`);
        }
        if (harness === 'opencode' && ['agent', 'subagent'].includes(capability.kind)) {
          const frontmatter = /^---\s*\n([\s\S]*?)\n---(?:\s*\n|$)/.exec(definition)?.[1];
          const mode = /^mode:\s*(primary|subagent|all)\s*$/m.exec(frontmatter ?? '')?.[1];
          if (capability.kind === 'subagent' && mode !== 'subagent') throw new Error('OpenCode subagent definitions require `mode: subagent` frontmatter.');
          if (capability.kind === 'agent' && mode === 'subagent') throw new Error('OpenCode agent definitions cannot use `mode: subagent`; import them as a subagent.');
        }
        return { path: `${capability.name}${extension}`, content };
      }
      return { path: join(capability.name, file.path), content: readFileSync(join(packageRoot, file.path)) };
    });
  }
  if (capability.kind === 'lsp') {
    const lspFile = capability.files.length === 1 && ['lsp.json', 'lsp_config.json', '.lsp.json'].includes(capability.files[0]!.path)
      ? capability.files[0]!.path
      : undefined;
    if (!lspFile) throw new Error('lsp package must contain only lsp.json, lsp_config.json, or .lsp.json.');
    const packageConfig = record(JSON.parse(readFileSync(join(packageRoot, lspFile), 'utf8')) as unknown, lspFile);
    const openCodeJsonc = scope === 'project' ? '.opencode/opencode.jsonc' : '.config/opencode/opencode.jsonc';
    const openCodeJson = scope === 'project' ? '.opencode/opencode.json' : '.config/opencode/opencode.json';
    const openCodeRel = existsSync(join(homeDir, openCodeJsonc)) && !existsSync(join(homeDir, openCodeJson)) ? openCodeJsonc : openCodeJson;
    const targetRel = harness === 'antigravity'
      ? (scope === 'project' ? '.agents/lsp_config.json' : '.gemini/config/lsp_config.json')
      : harness === 'claude'
        ? (scope === 'project' ? '.lsp.json' : '.claude/lsp.json')
        : harness === 'opencode'
          ? openCodeRel
          : harness === 'gemini'
            ? '.gemini/lsp.json'
            : harness === 'codex'
              ? '.codex/lsp.json'
              : harness === 'cursor'
                ? '.cursor/lsp.json'
              : harness === 'pi'
                ? (scope === 'project' ? '.pi/lsp.json' : '.pi/agent/lsp.json')
                : harness === 'goose'
                  ? (scope === 'project' ? '.goose/lsp.json' : '.config/goose/lsp.json')
                  : undefined;
    if (!targetRel) throw new Error('Harness does not support LSP configuration wiring.');
    const outputPath = join(homeDir, targetRel);
    const merged = mergeNativeLspConfig(harness, readJsonObject(outputPath), packageConfig);
    return [{ path: relative(homeDir, outputPath), content: Buffer.from(`${JSON.stringify(merged, null, 2)}\n`) }];
  }
  const allowedMcpFiles = ['mcp.json', 'mcp_config.json', 'mcp.yaml', 'mcp.yml', 'mcp.toml'];
  const configFile = capability.kind === 'hook'
    ? (capability.files.length === 1 && capability.files[0]?.path === 'hooks.json' ? 'hooks.json' : undefined)
    : (capability.files.length === 1 && allowedMcpFiles.includes(capability.files[0]?.path ?? '') ? capability.files[0]!.path : undefined);
  if (!configFile) {
    throw new Error(capability.kind === 'hook'
      ? 'hook package must contain only hooks.json.'
      : `mcp package must contain only one of: ${allowedMcpFiles.join(', ')}.`);
  }
  const rawConfigText = readFileSync(join(packageRoot, configFile), 'utf8');
  const packageConfig = capability.kind === 'hook'
    ? record(JSON.parse(rawConfigText) as unknown, configFile)
    : record(parseMcpConfigText(configFile, rawConfigText), configFile);
  assertNoRawSecrets(packageConfig, configFile);
  if (capability.kind === 'mcp' && (harness === 'codex' || harness === 'goose')) {
    const incoming = record(packageConfig.mcpServers ?? packageConfig.servers, 'MCP server');
    const relFile = harness === 'codex'
      ? '.codex/config.toml'
      : (scope === 'project' ? '.goose/config.yaml' : '.config/goose/config.yaml');
    const outputPath = join(homeDir, relFile);
    let existingText = '';
    if (existsSync(outputPath)) {
      if (lstatSync(outputPath).isSymbolicLink()) throw new Error(`Refusing to modify symlinked harness configuration: ${outputPath}`);
      existingText = readFileSync(outputPath, 'utf8');
    }
    const mergedText = harness === 'codex'
      ? mergeCodexTomlMcp(existingText, incoming)
      : mergeGooseYamlMcp(existingText, incoming);
    return [{ path: relative(homeDir, outputPath), content: Buffer.from(mergedText, 'utf8') }];
  }
  const file = capability.kind === 'hook'
    ? harness === 'codex'
      ? '.codex/hooks.json'
      : harness === 'claude'
        ? '.claude/settings.json'
        : harness === 'antigravity'
          ? (scope === 'project' ? '.agents/hooks.json' : '.gemini/config/hooks.json')
          : harness === 'opencode'
            ? (scope === 'project' ? '.opencode/opencode.json' : '.config/opencode/opencode.json')
            : harness === 'cursor'
              ? '.cursor/hooks.json'
              : harness === 'pi'
                ? (scope === 'project' ? '.pi/hooks.json' : '.pi/agent/hooks.json')
              : harness === 'goose'
                ? (scope === 'project' ? '.goose/hooks.json' : '.config/goose/hooks.json')
                : '.gemini/settings.json'
    : harness === 'claude'
      ? (scope === 'project' ? '.mcp.json' : '.claude.json')
      : harness === 'gemini'
        ? '.gemini/settings.json'
        : harness === 'antigravity'
          ? (scope === 'project' ? '.agents/mcp_config.json' : '.gemini/config/mcp_config.json')
          : harness === 'cursor'
            ? '.cursor/mcp.json'
            : harness === 'pi'
              ? (scope === 'project' ? '.pi/mcp.json' : '.pi/agent/mcp.json')
              : harness === 'freebuff'
                ? '.agents/mcp.json'
                : (scope === 'project' ? '.opencode/opencode.json' : '.config/opencode/opencode.json');
  const openCodeJsonc = scope === 'project' ? '.opencode/opencode.jsonc' : '.config/opencode/opencode.jsonc';
  const openCodeJson = scope === 'project' ? '.opencode/opencode.json' : '.config/opencode/opencode.json';
  const resolvedFile = harness === 'opencode' && (capability.kind === 'mcp' || capability.kind === 'hook') && existsSync(join(homeDir, openCodeJsonc)) && !existsSync(join(homeDir, openCodeJson))
    ? openCodeJsonc
    : file;
  const outputPath = join(homeDir, resolvedFile);
  let current = readJsonObject(outputPath);
  if (capability.kind === 'hook') {
    if (harness === 'antigravity') {
      current = mergeAntigravityHooks(current, packageConfig);
    } else {
      const incoming = record(packageConfig.hooks ?? packageConfig, 'hook event');
      const currentHooks = record(current.hooks ?? {}, 'hook event');
      for (const [event, value] of Object.entries(incoming)) {
        if (!Array.isArray(value)) throw new Error(`Invalid hook list for ${event}.`);
        const existing = currentHooks[event] ?? [];
        if (!Array.isArray(existing)) throw new Error(`Invalid existing hook list for ${event}.`);
        const serialized = new Set(existing.map(item => JSON.stringify(item)));
        currentHooks[event] = [...existing, ...value.filter(item => {
          const key = JSON.stringify(item);
          if (serialized.has(key)) return false;
          serialized.add(key);
          return true;
        })];
      }
      current.hooks = currentHooks;
    }
  } else {
    const incoming = record(packageConfig.mcpServers ?? packageConfig.servers, 'MCP server');
    if (harness === 'opencode') {
      const mcp = record(current.mcp ?? {}, 'OpenCode MCP');
      const nested = Object.hasOwn(mcp, 'servers') || Object.keys(mcp).length === 0;
      const servers = nested ? record(mcp.servers ?? {}, 'OpenCode MCP server') : mcp;
      for (const [name, serverValue] of Object.entries(incoming)) {
        if (Object.hasOwn(servers, name)) throw new Error(`MCP server already exists in OpenCode config: ${name}`);
        const server = record(serverValue, 'MCP server');
        assertSafeMcpDefinition(server);
        const endpoint = typeof server.url === 'string' ? server.url : typeof server.serverUrl === 'string' ? server.serverUrl : undefined;
        if (!endpoint && typeof server.command !== 'string') throw new Error(`MCP server needs a URL or local command: ${name}`);
        if (endpoint && !['http:', 'https:'].includes(new URL(endpoint).protocol)) throw new Error(`MCP server URL must use HTTP or HTTPS: ${name}`);
        if (server.args !== undefined && (!Array.isArray(server.args) || server.args.some(arg => typeof arg !== 'string'))) throw new Error(`MCP server arguments must be strings: ${name}`);
        const env = server.env === undefined ? undefined : record(server.env, 'MCP environment');
        if (env && Object.values(env).some(value => typeof value !== 'string')) throw new Error(`MCP environment values must be strings: ${name}`);
        const openCodeEnv = env && Object.fromEntries(Object.entries(env).map(([key, value]) => [key, typeof value === 'string' ? value.replace(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/, '{env:$1}') : value]));
        servers[name] = endpoint
          ? { type: 'remote', url: endpoint, ...(server.headers ? { headers: server.headers } : {}), ...(server.disabled ? { disabled: true } : {}) }
          : { type: 'local', command: [server.command, ...(Array.isArray(server.args) ? server.args : [])], ...(server.cwd ? { cwd: server.cwd } : {}), ...(openCodeEnv ? { environment: openCodeEnv } : {}), ...(server.disabled ? { disabled: true } : {}) };
      }
      if (nested) mcp.servers = servers;
      current.mcp = mcp;
    } else {
      const servers = record(current.mcpServers ?? {}, 'MCP server');
      for (const [name, server] of Object.entries(incoming)) {
        if (Object.hasOwn(servers, name)) throw new Error(`MCP server already exists in ${harness} config: ${name}`);
        const item = record(server, 'MCP server');
        assertSafeMcpDefinition(item);
        const endpoint = typeof item.url === 'string' ? item.url : typeof item.serverUrl === 'string' ? item.serverUrl : undefined;
        if (!endpoint && typeof item.command !== 'string') throw new Error(`MCP server needs a URL or local command: ${name}`);
        if (endpoint && !['http:', 'https:'].includes(new URL(endpoint).protocol)) throw new Error(`MCP server URL must use HTTP or HTTPS: ${name}`);
        if (item.args !== undefined && (!Array.isArray(item.args) || item.args.some(arg => typeof arg !== 'string'))) throw new Error(`MCP server arguments must be strings: ${name}`);
        servers[name] = server;
      }
      current.mcpServers = servers;
    }
  }
  if (resolvedFile.endsWith('.jsonc') && existsSync(outputPath)) {
    const rawExisting = readFileSync(outputPath, 'utf8');
    const topKey = capability.kind === 'hook' ? 'hooks' : (harness === 'opencode' ? 'mcp' : 'mcpServers');
    const patched = patchJsoncTopLevelKey(rawExisting, topKey, current[topKey]);
    return [{ path: relative(homeDir, outputPath), content: Buffer.from(patched.endsWith('\n') ? patched : `${patched}\n`, 'utf8') }];
  }
  return [{ path: relative(homeDir, outputPath), content: Buffer.from(`${JSON.stringify(current, null, 2)}\n`) }];
}

export function previewCapabilityWiring(id: string, harness: NativeHarness, homeDir = process.env.HOME ?? process.cwd(), home = dataHome(), scope: WiringScope = 'global', allowDeclarativeAgents = false): { harness: NativeHarness; scope: WiringScope; id: string; kind: CapabilityKind; name: string; support: string; target: string; destinations: { path: string; existed: boolean; bytes: number }[]; permissions: string[]; health: NativeConfigHealthReport } {
  let capability: CapabilityRecord;
  let packageRoot: string;
  try { ({ capability, path: packageRoot } = inspectCapability(id, home)); }
  catch (error) {
    const skill = readRegistry(home).skills.find(item => item.id === id);
    if (!skill) throw error;
    const verified = getSkill(id, home);
    capability = { ...skill, kind: 'skill' };
    packageRoot = verified.path;
  }
  if ((capability.kind === 'agent' || capability.kind === 'subagent') && !allowDeclarativeAgents) throw new Error('Agent and subagent capabilities are disabled; delegation is not supported.');
  const support = capabilitySupport(capability.kind, harness, scope, allowDeclarativeAgents);
  const target = nativeCapabilityTarget(capability.kind, harness, homeDir, scope);
  if (!rootsForScope(scope)[harness][capability.kind] || support !== 'native' || !target) throw new Error(`${capability.kind} wiring is not implemented for ${harness} (${scope}); support is ${support}.`);
  const payloads = capabilityPayloads(capability, harness, resolve(homeDir), packageRoot, scope);
  const health = verifyNativeConfigHealth(harness, capability.kind, payloads);
  return {
    harness, scope, id, kind: capability.kind, name: capability.name, support, target,
    destinations: payloads.map(p => ({ path: p.path, existed: existsSync(resolve(target, p.path)), bytes: p.content.byteLength })),
    permissions: impliedPermissionsForKind(capability.kind),
    health
  };
}

export function wireCapability(id: string, harness: NativeHarness, homeDir = process.env.HOME ?? process.cwd(), home = dataHome(), scope: WiringScope = 'global', allowDeclarativeAgents = false): { transaction: string; harness: NativeHarness; scope: WiringScope; id: string; target: string; support: string; health: NativeConfigHealthReport } {
  if (!harnessAdapterEnabled(harness)) throw new Error(`The ${harness} adapter is disabled.`);
  let capability: CapabilityRecord;
  let packageRoot: string;
  let skillResourcePaths: Set<string> | undefined;
  let skillPermissionsAtPublish: ReturnType<typeof skillPermissions> | undefined;
  try { ({ capability, path: packageRoot } = inspectCapability(id, home)); }
  catch (error) {
    const skill = readRegistry(home).skills.find(item => item.id === id);
    if (!skill) throw error;
    const verified = getSkill(id, home);
    const permissions = skillPermissions(skill, home);
    if (!runtimeEligibility(readRegistry(home), skill).eligible || !permissions.instructionLoading) throw new Error('Native skill activation requires current runtime eligibility.');
    skillPermissionsAtPublish = permissions;
    skillResourcePaths = new Set(trustedSkillResourcePaths({ ...verified, skill, path: verified.path }, home));
    capability = { ...skill, kind: 'skill' };
    packageRoot = verified.path;
  }
  if ((capability.kind === 'agent' || capability.kind === 'subagent') && !allowDeclarativeAgents) throw new Error('Agent and subagent capabilities are disabled; delegation is not supported.');
  if (capability.kind !== 'skill' && (capability.runtimeTrust !== 'trusted' || capability.trustHash !== capability.sha256 || capability.activationHash !== capability.sha256)) throw new Error('Native activation requires exact-hash trust and activation approval.');
  const support = capabilitySupport(capability.kind, harness, scope, allowDeclarativeAgents);
  const target = nativeCapabilityTarget(capability.kind, harness, homeDir, scope);
  const relativeRoot = rootsForScope(scope)[harness][capability.kind];
  if (!relativeRoot || support !== 'native') throw new Error(`${capability.kind} wiring is not implemented for ${harness} (${scope}); support is ${support}.`);
  if (!target) throw new Error(`${capability.kind} wiring is not implemented for ${harness}.`);
  if (target !== resolve(homeDir) && !target.startsWith(`${resolve(homeDir)}${sep}`)) throw new Error('Harness target escapes the target directory.');
  assertNoSymlinkPath(resolve(homeDir), target);
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) throw new Error(`Refusing to replace a symlinked harness target: ${target}`);
  const payloads = capabilityPayloads(capability, harness, resolve(homeDir), packageRoot, scope, skillResourcePaths);
  const health = verifyNativeConfigHealth(harness, capability.kind, payloads);
  if (!health.ok) {
    const failed = health.checks.filter(c => !c.passed).map(c => `${c.check}: ${c.detail}`).join('; ');
    throw new Error(`Native configuration health check failed before apply: ${failed}`);
  }
  const transaction = randomUUID();
  const backupDir = join(home, 'backups');
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const snapshot: WiringSnapshot = { version: 1, id, kind: capability.kind, harness, scope, homeDir: resolve(homeDir), target, createdAt: new Date().toISOString(), files: [] };
  let publication: ManagedSkillPublication | undefined;
  let publicationPath: string | undefined;
  let previousManifest: string | undefined;
  let publicationAfterHash: string | undefined;
  let priorPublication: ManagedSkillPublication | undefined;
  if (capability.kind === 'skill') {
    const skill = capability as typeof capability & { packageFormatVersion?: 1 | 2 };
    const permissions = skillPermissionsAtPublish ?? skillPermissions(skill as never, home);
    publicationPath = publicationManifestPath(id, harness, target, home);
    const canonicalPrevious = readPublicationManifest(publicationPath, id, harness, target, resolve(homeDir));
    const legacyRecords = (Object.keys(nativeRoots) as NativeHarness[]).map(owner => ({ owner, path: legacyPublicationManifestPath(id, owner, target, home) })).filter(item => item.path !== publicationPath && existsSync(item.path));
    if (legacyRecords.length > 1) throw new Error('Multiple legacy per-harness publication records share this native destination; inspect them before republishing.');
    const legacy = legacyRecords[0];
    const legacyPrevious = legacy ? readPublicationManifest(legacy.path, id, legacy.owner, target, resolve(homeDir)) : {};
    if (canonicalPrevious.value && legacyPrevious.value) throw new Error('Canonical and legacy publication records both claim this native destination; inspect them before republishing.');
    const previous = canonicalPrevious.value ? canonicalPrevious : legacyPrevious;
    priorPublication = previous.value;
    previousManifest = canonicalPrevious.raw;
    if (previous.value && previous.value.contentHash !== capability.sha256) throw new Error('Managed publication content identity changed; inspect the previous copy before republishing.');
    const oldFiles = new Map((previous.value?.files ?? []).map(file => [file.path, file.sha256]));
    const desired = new Map(payloads.map(payload => [payload.path, createHash('sha256').update(payload.content).digest('hex')]));
    const skillRoot = join(target, capability.name);
    if (!previous.value && existsSync(skillRoot)) throw new Error('A legacy or foreign native skill directory already exists; refusing to overwrite it. Inspect or remove it explicitly before publishing.');
    for (const [path, oldHash] of oldFiles) {
      const destination = resolve(target, path);
      if (!destination.startsWith(`${resolve(skillRoot)}${sep}`)) throw new Error('Managed publication record contains a path outside its skill directory.');
      assertNoSymlinkPath(target, destination);
      if (existsSync(destination)) {
        if (lstatSync(destination).isSymbolicLink() || !statSync(destination).isFile() || createHash('sha256').update(readFileSync(destination)).digest('hex') !== oldHash) throw new Error(`Managed native file was modified; refusing to overwrite or remove it: ${path}`);
      }
    }
    for (const payload of payloads) {
      const destination = resolve(target, payload.path);
      if (!destination.startsWith(`${resolve(skillRoot)}${sep}`)) throw new Error('Capability file path escapes the skill target.');
      assertNoSymlinkPath(target, destination);
      const oldHash = oldFiles.get(payload.path);
      if (existsSync(destination) && !oldHash) throw new Error(`Native skill file is not manager-owned; refusing to overwrite it: ${payload.path}`);
      if (existsSync(destination)) snapshot.files.push({ path: payload.path, existed: true, content: readFileSync(destination).toString('base64'), mode: statSync(destination).mode & 0o777, afterSha256: desired.get(payload.path)! });
      else snapshot.files.push({ path: payload.path, existed: false, afterSha256: desired.get(payload.path)! });
    }
    for (const [path, oldHash] of oldFiles) if (!desired.has(path)) {
      const destination = resolve(target, path);
      if (existsSync(destination)) snapshot.files.push({ path, existed: true, content: readFileSync(destination).toString('base64'), mode: statSync(destination).mode & 0o777, afterSha256: oldHash, afterExists: false });
      else snapshot.files.push({ path, existed: false, afterSha256: oldHash, afterExists: false });
    }
    publication = { version: 2, id, contentHash: capability.sha256, homeDir: resolve(homeDir), target, transaction, permissions: { supportingResources: permissions.supportingResources, executableResources: permissions.executableResources }, files: [...desired].map(([path, sha256]) => ({ path, sha256 })) };
    const raw = `${JSON.stringify(publication, null, 2)}\n`;
    publicationAfterHash = createHash('sha256').update(raw).digest('hex');
    snapshot.publicationManifest = { path: publicationPath, ...(previousManifest === undefined ? {} : { previous: previousManifest, previousSha256: createHash('sha256').update(previousManifest).digest('hex') }), afterSha256: publicationAfterHash, ...(legacy ? { legacyPath: legacy.path, ...(legacyPrevious.raw ? { legacyPrevious: legacyPrevious.raw, legacyPreviousSha256: createHash('sha256').update(legacyPrevious.raw).digest('hex') } : {}) } : {}) };
  } else for (const payload of payloads) {
    const destination = resolve(target, payload.path);
    if (!destination.startsWith(`${target}${sep}`)) throw new Error('Capability file path escapes the harness target.');
    assertNoSymlinkPath(target, destination);
    if (existsSync(destination)) {
      if (lstatSync(destination).isSymbolicLink() || !statSync(destination).isFile()) throw new Error(`Refusing to overwrite non-file harness target: ${destination}`);
      snapshot.files.push({ path: payload.path, existed: true, content: readFileSync(destination).toString('base64'), mode: statSync(destination).mode & 0o777, afterSha256: createHash('sha256').update(payload.content).digest('hex') });
    } else snapshot.files.push({ path: payload.path, existed: false, afterSha256: createHash('sha256').update(payload.content).digest('hex') });
  }
  const backup = join(backupDir, `capability-wire-${transaction}.json`);
  writeFileSync(backup, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  try {
    for (const payload of payloads) {
      const destination = join(target, payload.path);
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      writeFileSync(destination, payload.content, { mode: payload.mode ? 0o700 : 0o600 });
    }
    const postWritePayloads = payloads.map(p => ({ path: p.path, content: readFileSync(join(target, p.path)) }));
    const postHealth = verifyNativeConfigHealth(harness, capability.kind, postWritePayloads);
    if (!postHealth.ok) throw new Error('Post-write native configuration health verification failed.');
    if (publication) {
      const desired = new Set(publication.files.map(file => file.path));
      for (const prior of priorPublication?.files ?? []) if (!desired.has(prior.path)) {
        const stale = resolve(target, prior.path);
        if (existsSync(stale)) rmSync(stale);
        let parent = dirname(stale);
        while (parent.startsWith(`${resolve(join(target, capability.name))}${sep}`)) { try { rmdirSync(parent); } catch { break; } parent = dirname(parent); }
      }
      writePublicationManifest(publicationPath!, publication);
      if (publicationAfterHash !== createHash('sha256').update(readFileSync(publicationPath!)).digest('hex')) throw new Error('Managed publication record failed its write check.');
      if (snapshot.publicationManifest?.legacyPath) rmSync(snapshot.publicationManifest.legacyPath, { force: true });
    }
  } catch (error) {
    restoreWiring(transaction, home, resolve(homeDir));
    throw error;
  }
  return { transaction, harness, scope, id, target, support, health };
}

export function loadTrustedCapability(id: string, home = dataHome(), allowDeclarativeAgents = false): { id: string; kind: CapabilityKind; name: string; description: string; sha256: string; files: { path: string; content: string; size: number }[] } {
  const { capability, contents } = readVerifiedCapability(id, home);
  if ((capability.kind === 'agent' || capability.kind === 'subagent') && !allowDeclarativeAgents) throw new Error('Agent and subagent capabilities are disabled; delegation is not supported.');
  if (capability.runtimeTrust !== 'trusted' || capability.trustHash !== capability.sha256) {
    throw new Error(`Capability is not runtime-trusted for exact hash: ${id}`);
  }
  const files = capability.files.map(file => {
    const raw = contents.get(file.path)!.toString('utf8');
    return { path: file.path, content: redactSecretsInText(raw), size: file.size };
  });
  return { id: capability.id, kind: capability.kind, name: capability.name, description: capability.description, sha256: capability.sha256, files };
}

export function resolveTrustedCapabilities(query: string, options: { kind?: CapabilityKind; limit?: number; allowDeclarativeAgents?: boolean; home?: string } = {}): { id: string; kind: CapabilityKind; name: string; description: string; sha256: string; score: number }[] {
  const home = options.home ?? dataHome();
  const terms = [...new Set((query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(w => w.length > 1))];
  const registry = readRegistry(home);
  const scored = registry.capabilities
    .filter(item => item.packageFormatVersion===2 && item.runtimeTrust === 'trusted' && item.trustHash === item.sha256 && (options.allowDeclarativeAgents || (item.kind !== 'agent' && item.kind !== 'subagent')) && (!options.kind || item.kind === options.kind))
    .map(item => {
      const hayName = item.name.toLowerCase();
      const hayDesc = item.description.toLowerCase();
      let score = 0;
      for (const t of terms) {
        if (hayName === t) score += 20;
        else if (hayName.includes(t)) score += 10;
        if (hayDesc.includes(t)) score += 6;
        if (item.kind.toLowerCase().includes(t)) score += 4;
      }
      return { id: item.id, kind: item.kind, name: item.name, description: item.description, sha256: item.sha256, score };
    })
    .filter(item => !terms.length || item.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const valid:typeof scored=[];
  const limit=Math.max(1,Math.min(20,options.limit??10));
  // Only current exact verified packages are eligible; avoid an unbounded
  // disk scan over a large third-party resource catalogue.
  for(const item of scored.slice(0,Math.min(200,limit*10))){
    try{readVerifiedCapability(item.id,home);valid.push(item);}catch{/* no trust for changed packages */}
    if(valid.length>=limit)break;
  }
  return valid;
}

export function nativeSkillLinked(id: string, harness: NativeHarness, homeDir = process.env.HOME ?? process.cwd(), home = dataHome(), scope: WiringScope = 'global'): boolean {
  const registry = readRegistry(home);
  const skill = registry.skills.find(item => item.id === id);
  const target = nativeCapabilityTarget('skill', harness, homeDir, scope);
  if (!skill || !target || !runtimeEligibility(registry, skill).eligible || !skillPermissions(skill, home, registry.trustPolicy ?? { version: 1, skills: {} }).instructionLoading) return false;
  try {
    const manifest = readPublicationManifest(publicationManifestPath(id, harness, target, home), id, harness, target, resolve(homeDir)).value
      ?? readPublicationManifest(legacyPublicationManifestPath(id, harness, target, home), id, harness, target, resolve(homeDir)).value;
    if (!manifest || manifest.contentHash !== skill.sha256) return false;
    const trusted = getSkill(id, home);
    const verified = trusted.skill;
    const allowed = new Set(trustedSkillResourcePaths(trusted, home));
    const expected = verified.files.filter(file => file.path === 'SKILL.md' || allowed.has(file.path));
    const actual = packageFiles(join(target, verified.name), verified.packageFormatVersion);
    return JSON.stringify(actual.files) === JSON.stringify(expected);
  } catch { return false; }
}

export function knownNativeSkillPublications(id: string, homeDir = process.env.HOME ?? process.cwd(), home = dataHome()): NativeHarness[] {
  const skill = readRegistry(home).skills.find(item => item.id === id);
  if (!skill) return [];
  return (['codex', 'claude', 'gemini', 'opencode', 'antigravity', 'pi', 'cursor', 'goose', 'freebuff'] as NativeHarness[]).filter(harness => {
    const target = nativeCapabilityTarget('skill', harness, homeDir);
    if (!target) return false;
    try {
      const manifestPath = publicationManifestPath(id, harness, target, home);
      if (readPublicationManifest(manifestPath, id, harness, target, resolve(homeDir)).value) return true;
      const legacyPath = legacyPublicationManifestPath(id, harness, target, home);
      if (readPublicationManifest(legacyPath, id, harness, target, resolve(homeDir)).value) return true;
      return false;
    } catch { return false; }
  });
}

export function managedNativeSkillPublications(harness: NativeHarness, homeDir = process.env.HOME ?? process.cwd(), home = dataHome()): string[] {
  const target = nativeCapabilityTarget('skill', harness, homeDir);
  if (!target) return [];
  const registry = readRegistry(home);
  return registry.skills.filter(skill => {
    try {
      const canonical = readPublicationManifest(publicationManifestPath(skill.id, harness, target, home), skill.id, harness, target, resolve(homeDir)).value;
      if (canonical) return true;
      return (Object.keys(nativeRoots) as NativeHarness[]).some(owner => {
        const path = legacyPublicationManifestPath(skill.id, owner, target, home);
        return existsSync(path) && !!readPublicationManifest(path, skill.id, owner, target, resolve(homeDir)).value;
      });
    } catch { return false; }
  }).map(skill => skill.id);
}

export function unpublishNativeSkill(id: string, harness: NativeHarness, homeDir = process.env.HOME ?? process.cwd(), home = dataHome()): number {
  const target = nativeCapabilityTarget('skill', harness, homeDir);
  if (!target) throw new Error(`Skill publication is not implemented for ${harness}.`);
  const canonicalPath = publicationManifestPath(id, harness, target, home);
  const canonical = readPublicationManifest(canonicalPath, id, harness, target, resolve(homeDir)).value;
  const legacy = (Object.keys(nativeRoots) as NativeHarness[]).map(owner => ({ owner, path: legacyPublicationManifestPath(id, owner, target, home) })).filter(item => item.path !== canonicalPath && existsSync(item.path));
  if (legacy.length > 1 || canonical && legacy.length) throw new Error('Multiple managed publication records claim this native destination; inspect them before reconciliation.');
  const publicationPath = canonical ? canonicalPath : legacy[0]?.path;
  const publication = canonical ?? (legacy[0] && readPublicationManifest(legacy[0].path, id, legacy[0].owner, target, resolve(homeDir)).value);
  if (!publication || !publicationPath) return 0;
  const skill = readRegistry(home).skills.find(item => item.id === id);
  if (!skill) throw new Error('Managed native skill identity is unavailable; refusing to remove an unknown destination.');
  const skillRoot = resolve(target, skill.name);
  for (const file of publication.files) {
    const destination = resolve(target, file.path);
    if (!destination.startsWith(`${skillRoot}${sep}`)) throw new Error('Managed publication record contains a path outside its skill directory.');
    assertNoSymlinkPath(target, destination);
    if (existsSync(destination) && (lstatSync(destination).isSymbolicLink() || !statSync(destination).isFile() || createHash('sha256').update(readFileSync(destination)).digest('hex') !== file.sha256)) throw new Error(`Managed native file was modified; refusing to remove it: ${file.path}`);
  }
  let removed = 0;
  for (const file of publication.files) {
    const destination = resolve(target, file.path);
    if (existsSync(destination)) { unlinkSync(destination); removed++; }
    let parent = dirname(destination);
    while (parent.startsWith(`${skillRoot}${sep}`)) { try { rmdirSync(parent); } catch { break; } parent = dirname(parent); }
  }
  unlinkSync(publicationPath);
  try { rmdirSync(skillRoot); } catch {}
  return removed;
}

export function restoreWiring(transaction: string, home = dataHome(), homeDir = process.env.HOME ?? process.cwd()): { transaction: string; restored: number } {
  if (!/^[0-9a-f-]{36}$/.test(transaction)) throw new Error('Invalid wiring transaction identifier.');
  const backup = join(home, 'backups', `capability-wire-${transaction}.json`);
  if (!existsSync(backup)) throw new Error('No matching capability wiring backup exists.');
  const snapshot = JSON.parse(readFileSync(backup, 'utf8')) as WiringSnapshot;
  const snapshotScope: WiringScope = snapshot.scope === 'project' ? 'project' : 'global';
  const expectedRoot = rootsForScope(snapshotScope)[snapshot.harness]?.[snapshot.kind];
  const expectedTarget = snapshot.operation === 'plugin-state' && snapshot.harness === 'opencode' && snapshot.kind === 'plugin'
    ? resolve(snapshot.homeDir, '.config/opencode')
    : snapshot.operation === 'plugin-state' && snapshot.harness === 'antigravity' && snapshot.kind === 'plugin'
      ? resolve(snapshot.homeDir, '.gemini/config')
      : snapshot.operation === 'plugin-state' && snapshot.harness === 'codex' && snapshot.kind === 'plugin'
        ? resolve(snapshot.homeDir, '.codex')
        : expectedRoot ? resolve(snapshot.homeDir, expectedRoot) : undefined;
  const legacyGeminiSkillTarget = snapshot.harness === 'gemini' && snapshot.kind === 'skill' ? resolve(snapshot.homeDir, '.gemini/skills') : undefined;
  const expectedPluginStateFile = snapshot.harness === 'antigravity' ? 'config.json' : snapshot.harness === 'codex' ? 'config.toml' : 'opencode.json';
  if (snapshot.version !== 1 || typeof snapshot.target !== 'string' || typeof snapshot.homeDir !== 'string' || resolve(snapshot.homeDir) !== resolve(homeDir) || !expectedTarget || resolve(snapshot.target) !== expectedTarget && resolve(snapshot.target) !== legacyGeminiSkillTarget || !Array.isArray(snapshot.files) || snapshot.operation === 'plugin-state' && (snapshot.files.length !== 1 || snapshot.files[0]?.path !== expectedPluginStateFile)) throw new Error('Invalid wiring backup.');
  assertNoSymlinkPath(resolve(snapshot.homeDir), resolve(snapshot.target));
  const publicationChange = snapshot.publicationManifest;
  if (publicationChange) {
    const backupRoot = resolve(home, 'backups');
    if (snapshot.kind !== 'skill' || !resolve(publicationChange.path).startsWith(`${backupRoot}${sep}`) || publicationChange.path.includes('..') || publicationChange.legacyPath && (!resolve(publicationChange.legacyPath).startsWith(`${backupRoot}${sep}`) || publicationChange.legacyPath.includes('..'))) throw new Error('Invalid managed publication rollback record.');
    const currentRaw = existsSync(publicationChange.path) ? readFileSync(publicationChange.path, 'utf8') : undefined;
    const currentHash = currentRaw === undefined ? undefined : createHash('sha256').update(currentRaw).digest('hex');
    const alreadyPrevious = publicationChange.previous === undefined ? currentRaw === undefined : currentHash === publicationChange.previousSha256;
    if (currentHash !== publicationChange.afterSha256 && !alreadyPrevious) throw new Error('Managed publication changed after activation; rollback stopped.');
    if (publicationChange.legacyPath) {
      const legacyRaw = existsSync(publicationChange.legacyPath) ? readFileSync(publicationChange.legacyPath, 'utf8') : undefined;
      const legacyHash = legacyRaw === undefined ? undefined : createHash('sha256').update(legacyRaw).digest('hex');
      const legacyPrevious = publicationChange.legacyPrevious === undefined ? legacyRaw === undefined : legacyHash === publicationChange.legacyPreviousSha256;
      if (!legacyPrevious) throw new Error('Legacy managed publication changed after activation; rollback stopped.');
    }
  }
  const restoreFiles: typeof snapshot.files = [];
  for (const file of snapshot.files) {
    const target = resolve(snapshot.target, file.path);
    if (!target.startsWith(`${resolve(snapshot.target)}${sep}`)) throw new Error('Unsafe path in wiring backup.');
    if (!existsSync(target)) {
      if (file.afterExists === false) { if (file.existed) restoreFiles.push(file); continue; }
      if (file.existed) throw new Error(`Harness file changed after activation; rollback stopped: ${target}`);
      continue;
    }
    if (lstatSync(target).isSymbolicLink() || !statSync(target).isFile()) throw new Error(`Harness file changed after activation; rollback stopped: ${target}`);
    const actual = createHash('sha256').update(readFileSync(target)).digest('hex');
    if (actual !== file.afterSha256) {
      const original = file.existed ? createHash('sha256').update(Buffer.from(file.content ?? '', 'base64')).digest('hex') : undefined;
      if (actual !== original) throw new Error(`Harness file changed after activation; rollback stopped: ${target}`);
      continue;
    }
    restoreFiles.push(file);
  }
  for (const file of restoreFiles) {
    const target = resolve(snapshot.target, file.path);
    if (file.existed) {
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, Buffer.from(file.content ?? '', 'base64'), { mode: file.mode ?? 0o600 });
    } else rmSync(target, { force: true });
  }
  for (const file of snapshot.files.filter(item => !item.existed)) {
    let current = dirname(resolve(snapshot.target, file.path));
    while (current.startsWith(`${resolve(snapshot.target)}${sep}`)) {
      try { rmdirSync(current); } catch { break; }
      current = dirname(current);
    }
  }
  if (publicationChange) {
    if (publicationChange.previous === undefined) rmSync(publicationChange.path, { force: true });
    else {
      const temporary = `${publicationChange.path}.${randomUUID()}.tmp`;
      writeFileSync(temporary, publicationChange.previous, { mode: 0o600, flag: 'wx' });
      renameSync(temporary, publicationChange.path);
    }
    if (publicationChange.legacyPath) {
      if (publicationChange.legacyPrevious === undefined) rmSync(publicationChange.legacyPath, { force: true });
      else {
        const temporary = `${publicationChange.legacyPath}.${randomUUID()}.tmp`;
        writeFileSync(temporary, publicationChange.legacyPrevious, { mode: 0o600, flag: 'wx' });
        renameSync(temporary, publicationChange.legacyPath);
      }
    }
  }
  rmSync(backup, { force: true });
  return { transaction, restored: snapshot.files.length };
}

export function capabilityStatus(registry: Registry = readRegistry()): { id: string; kind: CapabilityKind; name: string; trusted: boolean; activationApproved: boolean; targets: Record<NativeHarness, string> }[] {
  const rows = registry.capabilities.map(item => ({ id: item.id, kind: item.kind, name: item.name, trusted: item.packageFormatVersion===2 && item.runtimeTrust === 'trusted' && item.trustHash === item.sha256, activationApproved: item.packageFormatVersion===2 && item.activationHash === item.sha256 }));
  rows.push(...registry.skills.map(item => ({ id: item.id, kind: 'skill' as const, name: item.name, trusted: runtimeEligibility(registry, item).eligible, activationApproved: runtimeEligibility(registry, item).eligible })));
  return rows.map(item => ({ ...item, targets: Object.fromEntries((Object.keys(nativeRoots) as NativeHarness[]).map(harness => [harness, capabilitySupport(item.kind, harness)])) as Record<NativeHarness, string> }));
}

export function searchCapabilities(query: string, registry: Registry = readRegistry()): ReturnType<typeof capabilityStatus> {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return capabilityStatus(registry).filter(item => {
    const source = `${item.kind} ${item.name} ${registry.capabilities.find(capability => capability.id === item.id)?.description ?? registry.skills.find(skill => skill.id === item.id)?.description ?? ''}`.toLowerCase();
    return terms.every(term => source.includes(term));
  });
}

export function pluginStatus(home = dataHome(), homeDir = process.env.HOME ?? process.cwd()): { id: string; name: string; trusted: boolean; activationApproved: boolean; installed: boolean; integrity: 'valid' | 'changed' | 'not-installed'; targets: Record<NativeHarness, string> }[] {
  const registry = readRegistry(home);
  return registry.capabilities.filter(item => item.kind === 'plugin').map(item => {
    let installed = false;
    let integrity: 'valid' | 'changed' | 'not-installed' = 'not-installed';
    for (const harness of ['claude', 'gemini', 'opencode', 'antigravity', 'codex', 'cursor', 'pi', 'goose'] as const) {
      const root = join(resolve(homeDir), nativeRoots[harness].plugin!, item.name);
      if (!existsSync(root)) continue;
      try {
        if (item.packageFormatVersion===2 && packageFiles(root,2).sha256 === item.sha256) { installed = true; integrity = 'valid'; break; }
        integrity = 'changed';
      } catch { integrity = 'changed'; }
    }
    return {
      id: item.id,
      name: item.name,
      trusted: item.packageFormatVersion===2 && item.runtimeTrust === 'trusted' && item.trustHash === item.sha256,
      activationApproved: item.packageFormatVersion===2 && item.activationHash === item.sha256,
      installed,
      integrity,
      targets: Object.fromEntries((Object.keys(nativeRoots) as NativeHarness[]).map(harness => [harness, capabilitySupport('plugin', harness)])) as Record<NativeHarness, string>
    };
  });
}

export function discoverPlugins(home = dataHome(), homeDir = process.env.HOME ?? process.cwd()): { harness: NativeHarness; name: string; path: string; registered: boolean }[] {
  const registry = readRegistry(home);
  const result: { harness: NativeHarness; name: string; path: string; registered: boolean }[] = [];
  for (const harness of ['claude', 'gemini', 'opencode', 'antigravity', 'codex', 'cursor', 'pi', 'goose'] as const) {
    const root = join(resolve(homeDir), nativeRoots[harness].plugin!);
    if (!existsSync(root) || lstatSync(root).isSymbolicLink() || !lstatSync(root).isDirectory()) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const dir = join(root, entry.name);
      if (harness === 'claude' && !existsSync(join(dir, '.claude-plugin', 'plugin.json'))) continue;
      if (harness === 'gemini' && !existsSync(join(dir, 'gemini-extension.json'))) continue;
      if (harness === 'antigravity' && !existsSync(join(dir, 'plugin.json')) && !existsSync(join(dir, '.antigravity-plugin', 'plugin.json'))) continue;
      if (harness === 'codex' && !existsSync(join(dir, 'plugin.json')) && !existsSync(join(dir, '.codex-plugin', 'plugin.json'))) continue;
      if (harness === 'cursor' && !existsSync(join(dir, 'plugin.json')) && !existsSync(join(dir, '.cursor-plugin', 'plugin.json'))) continue;
      result.push({ harness, name: entry.name, path: dir, registered: registry.capabilities.some(item => item.kind === 'plugin' && item.name === entry.name) });
    }
  }
  return result;
}

export function setPluginEnabled(id: string, harness: NativeHarness, enabled: boolean, home = dataHome(), homeDir = process.env.HOME ?? process.cwd(), env: NodeJS.ProcessEnv = process.env, cliPath: string = harness): { id: string; harness: NativeHarness; enabled: boolean; output: string; transaction?: string } {
  const { capability } = inspectCapability(id, home);
  if (capability.kind !== 'plugin') throw new Error('Plugin lifecycle actions require a plugin capability.');
  const status = pluginStatus(home, homeDir).find(item => item.id === id);
  if (!status?.installed || status.integrity !== 'valid') throw new Error('Plugin must be wired with matching content before changing its enabled state.');
  if (enabled && (capability.runtimeTrust !== 'trusted' || capability.trustHash !== capability.sha256 || capability.activationHash !== capability.sha256)) throw new Error('Enabling a plugin requires exact-hash trust and activation approval.');
  const action = enabled ? 'enable' : 'disable';
  if (harness === 'opencode') {
    if (existsSync(join(homeDir, '.config/opencode/opencode.jsonc'))) throw new Error('OpenCode JSONC plugin config needs a manual edit; no config was changed.');
    const target = resolve(homeDir, '.config/opencode');
    assertNoSymlinkPath(resolve(homeDir), target);
    const configPath = join(target, 'opencode.json');
    const current = readJsonObject(configPath);
    const plugins = current.plugins ?? [];
    if (!Array.isArray(plugins) || plugins.some(item => typeof item !== 'string' && (!item || typeof item !== 'object' || Array.isArray(item)))) throw new Error('Invalid OpenCode plugin configuration.');
    const entry = enabled ? capability.name : `-${capability.name}`;
    current.plugins = [...plugins.filter(item => item !== capability.name && item !== `-${capability.name}`), entry];
    const content = `${JSON.stringify(current, null, 2)}\n`;
    const transaction = randomUUID();
    const backupDir = join(home, 'backups');
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const snapshot: WiringSnapshot = {
      version: 1, id, kind: 'plugin', harness, homeDir: resolve(homeDir), target, createdAt: new Date().toISOString(), operation: 'plugin-state',
      files: [{ path: 'opencode.json', existed: existsSync(configPath), ...(existsSync(configPath) ? { content: readFileSync(configPath).toString('base64'), mode: statSync(configPath).mode & 0o777 } : {}), afterSha256: createHash('sha256').update(content).digest('hex') }]
    };
    writeFileSync(join(backupDir, `capability-wire-${transaction}.json`), `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    try {
      mkdirSync(target, { recursive: true, mode: 0o700 });
      writeFileSync(configPath, content, { mode: 0o600 });
    } catch (error) {
      restoreWiring(transaction, home, resolve(homeDir));
      throw error;
    }
    return { id, harness, enabled, output: `Updated ${configPath}`, transaction };
  }
  if (harness === 'antigravity') {
    const target = resolve(homeDir, '.gemini/config');
    assertNoSymlinkPath(resolve(homeDir), target);
    const configPath = join(target, 'config.json');
    const current = readJsonObject(configPath);
    const pluginsMap = record(current.plugins ?? {}, 'Antigravity plugin configuration');
    const existingPlugin = pluginsMap[capability.name];
    const nextEntry = existingPlugin && typeof existingPlugin === 'object' && !Array.isArray(existingPlugin)
      ? { ...(existingPlugin as Record<string, unknown>), enabled }
      : { enabled };
    current.plugins = { ...pluginsMap, [capability.name]: nextEntry };
    const content = `${JSON.stringify(current, null, 2)}\n`;
    const transaction = randomUUID();
    const backupDir = join(home, 'backups');
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const snapshot: WiringSnapshot = {
      version: 1, id, kind: 'plugin', harness, homeDir: resolve(homeDir), target, createdAt: new Date().toISOString(), operation: 'plugin-state',
      files: [{ path: 'config.json', existed: existsSync(configPath), ...(existsSync(configPath) ? { content: readFileSync(configPath).toString('base64'), mode: statSync(configPath).mode & 0o777 } : {}), afterSha256: createHash('sha256').update(content).digest('hex') }]
    };
    writeFileSync(join(backupDir, `capability-wire-${transaction}.json`), `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    try {
      mkdirSync(target, { recursive: true, mode: 0o700 });
      writeFileSync(configPath, content, { mode: 0o600 });
    } catch (error) {
      restoreWiring(transaction, home, resolve(homeDir));
      throw error;
    }
    return { id, harness, enabled, output: `Updated ${configPath}`, transaction };
  }
  if (harness === 'codex') {
    const target = resolve(homeDir, '.codex');
    assertNoSymlinkPath(resolve(homeDir), target);
    const configPath = join(target, 'config.toml');
    const existed = existsSync(configPath);
    if (existed && lstatSync(configPath).isSymbolicLink()) throw new Error(`Refusing to modify symlinked Codex config: ${configPath}`);
    const existingText = existed ? readFileSync(configPath, 'utf8') : '';
    const nextText = toggleCodexTomlPlugin(existingText, capability.name, enabled);
    const transaction = randomUUID();
    const backupDir = join(home, 'backups');
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const snapshot: WiringSnapshot = {
      version: 1, id, kind: 'plugin', harness, homeDir: resolve(homeDir), target, createdAt: new Date().toISOString(), operation: 'plugin-state',
      files: [{ path: 'config.toml', existed, ...(existed ? { content: readFileSync(configPath).toString('base64'), mode: statSync(configPath).mode & 0o777 } : {}), afterSha256: createHash('sha256').update(nextText).digest('hex') }]
    };
    writeFileSync(join(backupDir, `capability-wire-${transaction}.json`), `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    try {
      mkdirSync(target, { recursive: true, mode: 0o700 });
      writeFileSync(configPath, nextText, { mode: 0o600 });
    } catch (error) {
      restoreWiring(transaction, home, resolve(homeDir));
      throw error;
    }
    return { id, harness, enabled, output: `Updated ${configPath}`, transaction };
  }
  const args = harness === 'claude'
    ? ['plugin', action, `${capability.name}@skills-dir`, '--scope', 'user']
    : harness === 'gemini'
      ? ['extensions', action, capability.name, '--scope', 'user']
      : undefined;
  if (!args) throw new Error(`Native plugin ${action} is not implemented for ${harness}.`);
  const output = execFileSync(cliPath, args, { encoding: 'utf8', env });
  return { id, harness, enabled, output: output.trim() };
}
