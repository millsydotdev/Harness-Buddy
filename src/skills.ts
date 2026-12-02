import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import { parseDocument } from 'yaml';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync as removeTree } from 'node:fs';
import { tmpdir } from 'node:os';
import { dataHome, readRegistry, indexSkills, indexedTrustedSkill, writeRegistry, readTrustPolicy, skillPermissions, isExecutableResource } from './store.js';
import type { DiscoveredSkill, Registry, ScanResult, SkillFile, SkillRecord } from './types.js';

const hash = (value: Buffer | string): string => createHash('sha256').update(value).digest('hex');
const omittedDirectory = new Set(['.git', 'node_modules', '.cache', '__pycache__']);
const sensitivePath = /(^|\/)(\.env(?:\..*)?|credentials?(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519)|[^/]*(?:private[-_]?key|token|secret)[^/]*)$/i;
const sensitiveContent = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16})\b/;

function rootsForScan(cwd = process.cwd()): { path: string; harness: string }[] {
  const home = process.env.HOME ?? '.';
  const candidates: [string, string][] = [
    [join(home, '.agents/skills'), 'Codex / shared Agent Skills'],
    [join(home, '.codex/skills'), 'Codex'],
    [join(home, '.claude/skills'), 'Claude Code'],
    [join(home, '.gemini/skills'), 'Gemini CLI'],
    [join(home, '.gemini/antigravity/skills'), 'Antigravity'],
    [join(home, '.melvu/skills'), 'Melvu'],
    [join(cwd, '.agents/skills'), 'Project Agent Skills'],
    [join(home, '.codex/plugins/cache'), 'Codex plugins'],
    [join(home, '.claude/plugins'), 'Claude plugins'],
    [join(home, '.gemini/extensions'), 'Gemini extensions']
  ] as const;
  for (const extra of (process.env.SKILL_MANAGER_SKILL_ROOTS ?? '').split(delimiter).filter(Boolean)) candidates.push([resolve(extra), 'Configured skill root']);
  for (const skill of readRegistry().skills) for (const source of skill.sources) if (source.rootPath) candidates.push([source.rootPath, source.harness]);
  return [...new Map(candidates.map(([path, harness]) => [resolve(path), { path: resolve(path), harness }])).values()];
}

function walk(root: string, onFile: (file: string) => void, excludedPaths: string[] = []): { inaccessible: string[]; duplicateDirectories: number; circularLinks: number } {
  const inaccessible: string[] = [];
  let duplicateDirectories = 0;
  let circularLinks = 0;
  let realRoot: string;
  try { realRoot = realpathSync(root); } catch { return { inaccessible: [root], duplicateDirectories, circularLinks }; }
  const visited = new Set<string>();
  const visit = (dir: string, active: Set<string>): void => {
    const lexical = resolve(dir);
    if (excludedPaths.some(path => lexical === path || lexical.startsWith(`${path}${sep}`))) return;
    let physical: string;
    try { physical = realpathSync(dir); } catch { return; }
    if (excludedPaths.some(path => physical === path || physical.startsWith(`${path}${sep}`))) return;
    const rel = relative(realRoot, physical);
    if (rel === '..' || rel.startsWith(`..${sep}`) || resolve(physical) !== realRoot && !resolve(physical).startsWith(`${realRoot}${sep}`)) return;
    if (active.has(physical)) { circularLinks++; return; }
    if (visited.has(physical)) { duplicateDirectories++; return; }
    visited.add(physical);
    const nextActive = new Set(active).add(physical);
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { inaccessible.push(dir); return; }
    for (const entry of entries) {
      if (omittedDirectory.has(entry.name)) continue;
      const item = join(dir, entry.name);
      try {
        if (entry.isSymbolicLink()) {
          const target = realpathSync(item);
          const targetStat = statSync(target);
          if (targetStat.isDirectory()) visit(target, nextActive);
          else if (targetStat.isFile() && entry.name === 'SKILL.md') {
            const relTarget = relative(realRoot, target);
            if (relTarget !== '..' && !relTarget.startsWith(`..${sep}`)) onFile(item);
          }
        } else if (entry.isDirectory()) visit(item, nextActive);
        else if (entry.isFile() && entry.name === 'SKILL.md') onFile(item);
      } catch { /* inaccessible links are reported through the root/package scan */ }
    }
  };
  visit(realRoot, new Set());
  return { inaccessible, duplicateDirectories, circularLinks };
}

function isProjectSpecificSource(path: string): boolean {
  const home = resolve(process.env.HOME ?? '.');
  let current = resolve(path);
  const pluginRoots = [join(home, '.codex/plugins/cache'), join(home, '.claude/plugins'), join(home, '.gemini/extensions')].map(path => resolve(path));
  if (pluginRoots.some(root => current.startsWith(`${root}${sep}`))) return false;
  while (current !== dirname(current)) {
    try { lstatSync(join(current, '.git')); return current !== home; } catch { current = dirname(current); }
  }
  return false;
}

export function parseManifest(file: string): { name: string; description: string } {
  const text = readFileSync(file, 'utf8');
  const match = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\s*\r?\n|$)/);
  if (!match) throw new Error('SKILL.md must start with YAML frontmatter.');
  const doc = parseDocument(match[1] ?? '', { uniqueKeys: true });
  if (doc.errors.length) throw new Error('SKILL.md frontmatter is invalid YAML.');
  const value = doc.toJS() as Record<string, unknown>;
  const name = value?.name;
  const description = value?.description;
  if (typeof name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64) throw new Error('Manifest name must use lowercase letters, digits, and single hyphens (max 64 characters).');
  if (name !== basename(dirname(file))) throw new Error('Manifest name must match the skill directory name.');
  if (typeof description !== 'string' || !description.trim() || description.length > 1024) throw new Error('Manifest description must contain 1–1024 characters.');
  return { name, description };
}

function packageFiles(skillDir: string): { files: SkillFile[]; secret: boolean } {
  const realRoot = realpathSync(skillDir);
  const found: SkillFile[] = [];
  let secret = false;
  const visit = (dir: string, active: Set<string>): void => {
    const physical = realpathSync(dir);
    if (active.has(physical)) return;
    const relDir = relative(realRoot, physical);
    if (relDir === '..' || relDir.startsWith(`..${sep}`)) { secret = true; return; }
    const nextActive = new Set(active).add(physical);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const item = join(dir, entry.name);
      const rel = relative(skillDir, item).split(sep).join('/');
      if (entry.isDirectory() && omittedDirectory.has(entry.name)) continue;
      if (sensitivePath.test(rel)) { secret = true; continue; }
      try {
        const stat = entry.isSymbolicLink() ? statSync(item) : undefined;
        if (entry.isDirectory() || stat?.isDirectory()) visit(item, nextActive);
        else if (entry.isFile() || stat?.isFile()) {
          const physicalFile = realpathSync(item);
          const fileRel = relative(realRoot, physicalFile);
          if (fileRel === '..' || fileRel.startsWith(`..${sep}`)) { secret = true; continue; }
          const content = readFileSync(item);
          if (sensitiveContent.test(content.toString('utf8'))) { secret = true; continue; }
          found.push({ path: rel, sha256: hash(content), size: content.byteLength });
        }
      } catch { secret = true; }
    }
  };
  visit(skillDir, new Set());
  found.sort((a, b) => a.path.localeCompare(b.path));
  if (!found.some(file => file.path === 'SKILL.md')) secret = true;
  return { files: found, secret };
}

export function packageMatches(path: string, expected: SkillFile[], sha256: string): boolean {
  try {
    const current = packageFiles(path);
    return !current.secret && JSON.stringify(current.files) === JSON.stringify(expected) && hash(current.files.map(file => `${file.path}\0${file.sha256}\0${file.size}`).join('\n')) === sha256;
  } catch { return false; }
}

export function scanSkills(cwd = process.cwd(), rootOverrides?: { path: string; harness: string }[], excludedPaths: string[] = []): ScanResult {
  const roots = rootOverrides ?? rootsForScan(cwd);
  const skills: DiscoveredSkill[] = [];
  const inaccessible: string[] = [];
  let duplicateDirectories = 0;
  let circularLinks = 0;
  const physicalSkills = new Set<string>();
  for (const root of roots) {
    if (!exists(root.path)) continue;
    const traversal = walk(root.path, file => {
      let physical: string;
      try { physical = realpathSync(file); } catch { return; }
      if (physicalSkills.has(physical)) return;
      physicalSkills.add(physical);
      const skillDir = dirname(file);
      const errors: string[] = [];
      let details = { name: basename(skillDir), description: '' };
      try { details = parseManifest(file); } catch (error) { errors.push(error instanceof Error ? error.message : 'Invalid manifest.'); }
      if (details.name === 'skill-manager') return;
      const packageInfo = packageFiles(skillDir);
      if (packageInfo.secret) errors.push('Package contains a credential-like file or secret pattern; excluded from import.');
      const reviewReasons = ['Human review required before synchronising this imported package.'];
      if (isProjectSpecificSource(skillDir)) reviewReasons.push('Project-specific source location.');
      skills.push({
        path: skillDir,
        rootPath: root.path,
        harness: root.harness,
        ...details,
        sha256: hash(packageInfo.files.map(file => `${file.path}\0${file.sha256}\0${file.size}`).join('\n')),
        files: packageInfo.files,
        valid: errors.length === 0,
        errors,
        reviewReasons
      });
    }, excludedPaths.map(path => resolve(path)));
    inaccessible.push(...traversal.inaccessible);
    duplicateDirectories += traversal.duplicateDirectories;
    circularLinks += traversal.circularLinks;
  }
  const seen = new Set<string>();
  let duplicates = 0;
  for (const skill of skills) { if (seen.has(skill.sha256)) duplicates++; else seen.add(skill.sha256); }
  return { roots: roots.map(root => ({ ...root, exists: exists(root.path), accessible: exists(root.path) && !inaccessible.includes(root.path) })), skills, inaccessible, duplicates, duplicateDirectories, circularLinks, invalid: skills.filter(skill => !skill.valid).length };
}

function exists(path: string): boolean { try { statSync(path); return true; } catch { return false; } }

export function importSkills(scan = scanSkills(), home = dataHome()): { discovered: number; imported: number; duplicated: number; excluded: number; failed: number; skills: SkillRecord[] } {
  const registry = readRegistry(home);
  const byHash = new Map(registry.skills.map(skill => [skill.sha256, skill]));
  let imported = 0;
  let duplicated = 0;
  let excluded = 0;
  let failed = 0;
  const newlyIndexed: SkillRecord[] = [];
  const scannedHashes = new Set<string>();
  for (const item of scan.skills) {
    if (!item.valid) { excluded++; continue; }
    const duplicateCopy = scannedHashes.has(item.sha256);
    scannedHashes.add(item.sha256);
    if (duplicateCopy) duplicated++;
    try {
      const existing = byHash.get(item.sha256);
      if (existing) {
        if (!existing.sources.some(source => source.path === item.path)) existing.sources.push({ path: item.path, ...(item.harness === 'Git install' ? {} : { rootPath: item.rootPath }), harness: item.harness, firstSeen: new Date().toISOString() });
        for (const reason of item.reviewReasons) if (!existing.reviewReasons.includes(reason)) existing.reviewReasons.push(reason);
        const projectSpecific = existing.sources.some(source => isProjectSpecificSource(source.path));
        existing.reviewReasons = projectSpecific ? [...new Set([...existing.reviewReasons, 'Project-specific source location.'])] : existing.reviewReasons.filter(reason => reason !== 'Project-specific source location.');
        continue;
      }
      const id = `${item.name}--${item.sha256.slice(0, 16)}`;
      const record: SkillRecord = {
        id, name: item.name, description: item.description, sha256: item.sha256, files: item.files,
        sources: [{ path: item.path, ...(item.harness === 'Git install' ? {} : { rootPath: item.rootPath }), harness: item.harness, firstSeen: new Date().toISOString() }],
        reviewRequired: true, reviewReasons: item.reviewReasons, runtimeTrust: 'untrusted', importedAt: new Date().toISOString()
      };
      const destination = join(home, 'library', id, item.name);
      mkdirSync(destination, { recursive: true, mode: 0o700 });
      const sourceRoot = realpathSync(item.path);
      for (const file of item.files) {
        const sourceFile = realpathSync(join(item.path, file.path));
        const sourceRelative = relative(sourceRoot, sourceFile);
        if (sourceRelative === '..' || sourceRelative.startsWith(`..${sep}`)) throw new Error('Skill resource escaped its source package.');
        const target = join(destination, file.path);
        if (relative(destination, target).startsWith(`..${sep}`)) throw new Error('Path traversal in skill package.');
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        copyFileSync(sourceFile, target);
      }
      if (hash(packageFiles(destination).files.map(file => `${file.path}\0${file.sha256}\0${file.size}`).join('\n')) !== item.sha256) throw new Error('Copied skill package hash does not match source.');
      registry.skills.push(record);
      byHash.set(item.sha256, record);
      newlyIndexed.push(record);
      imported++;
    } catch {
      failed++;
      rmSync(join(home, 'library', `${item.name}--${item.sha256.slice(0, 16)}`), { recursive: true, force: true });
    }
  }
  registry.skills.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  writeRegistry(registry, home);
  indexSkills(newlyIndexed, home);
  return { discovered: scan.skills.length, imported, duplicated, excluded, failed, skills: registry.skills };
}

function verifySkillPackage(skill: SkillRecord, home: string): { skill: SkillRecord; path: string; content: string; resources: string[] } {
  const id = skill.id;
  const path = join(home, 'library', skill.id, skill.name);
  const current = packageFiles(path);
  if (current.secret || JSON.stringify(current.files) !== JSON.stringify(skill.files) || hash(current.files.map(file => `${file.path}\0${file.sha256}\0${file.size}`).join('\n')) !== skill.sha256) throw new Error(`Skill package integrity check failed: ${id}`);
  const manifest = skill.files.find(file => file.path === 'SKILL.md')!;
  const bytes = readFileSync(join(path, manifest.path));
  if (bytes.byteLength !== manifest.size || hash(bytes) !== manifest.sha256) throw new Error(`Skill package integrity check failed: ${id}`);
  return { skill, path, content: bytes.toString('utf8'), resources: skill.files.filter(file => file.path !== 'SKILL.md').map(file => file.path) };
}

export function getSkill(id: string, home = dataHome(), registry = readRegistry(home)): { skill: SkillRecord; path: string; content: string; resources: string[] } {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id)) throw new Error(`Invalid skill id: ${id}`);
  const skill = registry.skills.find(record => record.id === id);
  if (!skill) throw new Error(`Unknown skill id: ${id}`);
  return verifySkillPackage(skill, home);
}

export function trustedIndexedSkill(id: string, home = dataHome()): ReturnType<typeof getSkill> {
  const record = indexedTrustedSkill(id, home);
  if (!record) throw new Error(`Skill is not trusted for runtime use: ${id}`);
  return verifySkillPackage(record, home);
}

export function trustSkill(id: string, home = dataHome()): SkillRecord {
  const { skill } = getSkill(id, home);
  const registry = readRegistry(home);
  const record = registry.skills.find(item => item.id === id)!;
  record.runtimeTrust = 'trusted';
  record.trustHash = skill.sha256;
  registry.trustPolicy ??= { version: 1, skills: {} };
  registry.trustPolicy.skills[id] = { sha256: skill.sha256, permissions: { instructionLoading: true, supportingResources: false, executableResources: false, privateGithubBackup: false } };
  writeRegistry(registry, home);
  return record;
}

export function quarantineSkill(id: string, home = dataHome()): SkillRecord {
  const registry = readRegistry(home);
  const skill = registry.skills.find(item => item.id === id);
  if (!skill) throw new Error(`Unknown skill id: ${id}`);
  skill.runtimeTrust = 'quarantined';
  delete skill.trustHash;
  delete skill.syncApprovalHash;
  skill.reviewRequired = true;
  registry.trustPolicy ??= { version: 1, skills: {} };
  registry.trustPolicy.skills[id] = { sha256: skill.sha256, permissions: { instructionLoading: false, supportingResources: false, executableResources: false, privateGithubBackup: false } };
  writeRegistry(registry, home);
  return skill;
}

export function setSkillPermission(id: string, permission: keyof import('./types.js').SkillPermissions, allowed: boolean, home = dataHome()): SkillRecord {
  const current = getSkill(id, home).skill;
  const registry = readRegistry(home);
  const skill = registry.skills.find(item => item.id === id)!;
  registry.trustPolicy ??= { version: 1, skills: {} };
  registry.trustPolicy.skills[id] = { sha256: current.sha256, permissions: { ...skillPermissions(skill, home, registry.trustPolicy), [permission]: allowed } };
  if (permission === 'instructionLoading') {
    skill.runtimeTrust = allowed ? 'trusted' : 'untrusted';
    if (allowed) skill.trustHash = skill.sha256;
    else delete skill.trustHash;
  }
  if (permission === 'privateGithubBackup' && !allowed) delete skill.syncApprovalHash;
  writeRegistry(registry, home);
  return skill;
}

export function setPreferredSkill(id: string, preferred: boolean, home = dataHome()): void {
  const { skill } = getSkill(id, home);
  if (preferred && !skillPermissions(skill, home).instructionLoading) throw new Error('Only a hash-trusted skill can be preferred.');
  const registry = readRegistry(home);
  registry.trustPolicy ??= { version: 1, skills: {} };
  const next = new Set(registry.trustPolicy.preferredSkills ?? []);
  if (preferred) next.add(id); else next.delete(id);
  registry.trustPolicy.preferredSkills = [...next].sort();
  writeRegistry(registry, home);
}

export function setPreferredPack(name: string, ids: string[], home = dataHome()): void {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || !ids.length) throw new Error('Pack names must be lowercase identifiers and packs must contain at least one skill.');
  const registry = readRegistry(home);
  const unique = [...new Set(ids)];
  for (const id of unique) {
    const { skill } = getSkill(id, home);
    if (!skillPermissions(skill, home).instructionLoading) throw new Error(`Pack member is not hash-trusted: ${id}`);
  }
  registry.trustPolicy ??= { version: 1, skills: {} };
  registry.trustPolicy.preferredPacks ??= {};
  registry.trustPolicy.preferredPacks[name] = unique;
  writeRegistry(registry, home);
}

export function removePreferredPack(name: string, home = dataHome()): void {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new Error('Pack names must be lowercase identifiers.');
  const registry = readRegistry(home);
  if (registry.trustPolicy?.preferredPacks) delete registry.trustPolicy.preferredPacks[name];
  writeRegistry(registry, home);
}

export function approveSkill(id: string, home = dataHome()): SkillRecord {
  const registry: Registry = readRegistry(home);
  const skill = registry.skills.find(record => record.id === id);
  if (!skill) throw new Error(`Unknown skill id: ${id}`);
  getSkill(id, home);
  skill.reviewRequired = false;
  skill.syncApprovalHash = skill.sha256;
  skill.reviewReasons = [];
  registry.trustPolicy ??= { version: 1, skills: {} };
  registry.trustPolicy.skills[id] = { sha256: skill.sha256, permissions: { ...skillPermissions(skill, home, readTrustPolicy(home)), privateGithubBackup: true } };
  writeRegistry(registry, home);
  return skill;
}

export function skillDependencies(id: string, home = dataHome()): string[] {
  const { content } = getSkill(id, home);
  return skillDependenciesFromContent(content);
}

export function skillDependenciesFromContent(content: string): string[] {
  const match = content.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\s*\r?\n|$)/);
  if (!match) return [];
  const value = parseDocument(match[1] ?? '', { uniqueKeys: true }).toJS() as Record<string, unknown>;
  const raw = value.dependencies ?? (typeof value.metadata === 'object' && value.metadata ? (value.metadata as Record<string, unknown>).dependencies : undefined);
  if (typeof raw === 'string') return [raw];
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
}

export function trustedSkill(id: string, home = dataHome()): ReturnType<typeof getSkill> {
  const result = getSkill(id, home);
  if (result.skill.runtimeTrust !== 'trusted' || result.skill.trustHash !== result.skill.sha256 || !skillPermissions(result.skill, home).instructionLoading) throw new Error(`Skill is not trusted for runtime use: ${id}`);
  return result;
}

export function readTrustedSkillResource(id: string, path: string, home = dataHome()): string {
  const skill = trustedSkill(id, home);
  if (!path || path.includes('\\') || path.split('/').some(part => part === '.' || part === '..') || !skill.resources.includes(path)) throw new Error('Resource path is not declared by the skill package.');
  const target = resolve(skill.path, path);
  if (!target.startsWith(`${resolve(skill.path)}${sep}`)) throw new Error('Resource path escapes the package.');
  const permissions = skillPermissions(skill.skill, home);
  if (!permissions.supportingResources || (isExecutableResource(path, skill.path) && !permissions.executableResources)) throw new Error('Resource access is not approved for this package.');
  const bytes = readFileSync(target);
  const metadata = skill.skill.files.find(file => file.path === path);
  if (!metadata || bytes.byteLength !== metadata.size || hash(bytes) !== metadata.sha256) throw new Error('Resource integrity check failed.');
  return bytes.toString('utf8');
}

export function registryCounts(registry = readRegistry(), home = dataHome()): Record<string, number> {
  const policy = registry.trustPolicy ?? { version: 1 as const, skills: {} };
  return { total: registry.skills.length, pendingReview: registry.skills.filter(skill => skill.reviewRequired || skill.syncApprovalHash !== skill.sha256).length, approvedForSync: registry.skills.filter(skill => skill.syncApprovalHash === skill.sha256 && skillPermissions(skill, home, policy).privateGithubBackup).length, runtimeTrusted: registry.skills.filter(skill => skill.runtimeTrust === 'trusted' && skill.trustHash === skill.sha256 && skillPermissions(skill, home, policy).instructionLoading).length, quarantined: registry.skills.filter(skill => skill.runtimeTrust === 'quarantined').length };
}

export function installSource(source: string, home = dataHome()): ReturnType<typeof importSkills> {
  let root = resolve(source);
  try { if (statSync(root).isFile() && basename(root) === 'SKILL.md') root = dirname(root); } catch { /* Git URLs are resolved below. */ }
  let temporary: string | undefined;
  let harness = 'Local install';
  try {
    if (/^(https:\/\/|ssh:\/\/|git@)/i.test(source)) {
      if (/^(https:\/\/|ssh:\/\/)/i.test(source)) {
        const url = new URL(source);
        if (url.username || url.password || url.search || url.hash) throw new Error('Remote install URLs cannot include embedded credentials, query strings, or fragments.');
      }
      const github = source.match(/^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?(?:\/tree\/([^/]+)(?:\/(.*))?)?\/?$/);
      const repository = github ? `https://github.com/${github[1]}.git` : source;
      if (!repository.endsWith('.git') && !github) throw new Error('Remote install accepts Git URLs or GitHub repository/tree URLs.');
      temporary = mkdtempSync(join(tmpdir(), 'skill-manager-'));
      const branch = github?.[2];
      const sparse = Boolean(github?.[3]);
      execFileSync('git', ['clone', '--depth', '1', ...(sparse ? ['--filter=blob:none', '--sparse'] : []), ...(branch ? ['--branch', branch] : []), repository, temporary], { stdio: 'ignore', timeout: 120_000 });
      if (github?.[3]) {
        if (github[3].split('/').some(part => !part || part === '.' || part === '..')) throw new Error('GitHub skill subdirectory is not a safe relative path.');
        execFileSync('git', ['-C', temporary, 'sparse-checkout', 'set', github[3]], { stdio: 'ignore', timeout: 30_000 });
        root = join(temporary, github[3]);
        const relativeRoot = relative(temporary, root);
        if (relativeRoot === '..' || relativeRoot.startsWith(`..${sep}`)) throw new Error('GitHub skill subdirectory escapes the temporary clone.');
      } else root = temporary;
      harness = 'Git install';
    }
    const scan = scanSkills(process.cwd(), [{ path: root, harness }]);
    if (!scan.skills.length) throw new Error('Source contains no Agent Skills package with a SKILL.md.');
    return importSkills(scan, home);
  } finally { if (temporary) removeTree(temporary, { recursive: true, force: true }); }
}
