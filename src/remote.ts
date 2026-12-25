import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { dataHome, readRegistry, rebuildIndex, writeRegistry, skillPermissions } from './store.js';
import { classifySkillFile, getSkill, PACKAGE_LIMITS } from './skills.js';
import { inspectCapability } from './capabilities.js';
import { exportEncryptedStateBundle, importEncryptedStateBundle } from './state_sync.js';
import { hasReviewedRuleReferenceMarker } from './types.js';
import type { CapabilityKind, CapabilityRecord, PackageVersionRecord, SkillRecord } from './types.js';
import { legacyPackageVersions, mergePackageVersion, logicalPackageId, canonicalSource, validPackageProvenance, normalizeSemVer } from './packages.js';

const repository = (): string => {
  const configured = process.env.HARNESS_BUDDY_GITHUB_REPOSITORY;
  if (!configured) throw new Error('Set HARNESS_BUDDY_GITHUB_REPOSITORY to the private canonical library before using sync.');
  return configured;
};
const repositoryBranch = (): string => process.env.HARNESS_BUDDY_GITHUB_BRANCH ?? 'skill-library';
function verifyRepository(): { name: string; url: string; visibility: string; defaultBranch: string } {
  const name = repository();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name)) throw new Error('Invalid configured GitHub repository.');
  const result = JSON.parse(execFileSync('gh', ['repo', 'view', name, '--json', 'nameWithOwner,url,visibility,defaultBranchRef'], { encoding: 'utf8' })) as { nameWithOwner: string; url: string; visibility: string; defaultBranchRef?: { name?: string } };
  if (result.nameWithOwner.toLowerCase() !== name.toLowerCase() || result.visibility !== 'PRIVATE') throw new Error('Sync stopped: canonical repository identity or private visibility check failed.');
  const branch = repositoryBranch();
  if (!branch || execFileSync('git', ['check-ref-format', '--branch', branch], { encoding: 'utf8' }).trim() !== branch) throw new Error('Invalid configured GitHub library branch.');
  return { name: result.nameWithOwner, url: result.url, visibility: result.visibility, defaultBranch: result.defaultBranchRef?.name ?? 'main' };
}

function githubRepositoryFromUrl(url: string): string | undefined {
  const scp = url.match(/^(?:[^/@:]+@)?github\.com:([^/]+\/[^/]+?)(?:\.git)?$/i);
  if (scp) return scp[1]?.toLowerCase();
  try {
    const parsed = new URL(url);
    if (parsed.hostname.toLowerCase() !== 'github.com' || !['https:', 'ssh:'].includes(parsed.protocol)) return undefined;
    return parsed.pathname.match(/^\/([^/]+\/[^/]+?)(?:\.git)?\/?$/)?.[1]?.toLowerCase();
  } catch { return undefined; }
}

export function pushDestinationsMatch(root: string, repositoryName: string): boolean {
  const destinations = execFileSync('git', ['-C', root, 'remote', 'get-url', '--push', '--all', 'origin'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
  return destinations.length > 0 && destinations.every(url => githubRepositoryFromUrl(url) === repositoryName.toLowerCase());
}

function verifyPushDestinations(root: string, remote: ReturnType<typeof verifyRepository>): void {
  if (!pushDestinationsMatch(root, remote.name)) throw new Error('Sync stopped: every Git push destination must be the verified private repository.');
}

function repositoryRoot(remote: ReturnType<typeof verifyRepository>): string {
  const configured = process.env.HARNESS_BUDDY_REPOSITORY_PATH;
  const target = configured ?? join(dataHome(), 'repository');
  if (existsSync(target)) {
    const root = realpathSync(execFileSync('git', ['-C', target, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim());
    const fetchUrl = execFileSync('git', ['-C', root, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim();
    if (githubRepositoryFromUrl(fetchUrl) !== remote.name.toLowerCase()) throw new Error('Configured sync checkout points at a different repository.');
    const current = realpathSync(process.cwd());
    if (root === current) throw new Error('Library sync requires its dedicated checkout; it cannot use the current working repository.');
    return root;
  }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  execFileSync('gh', ['repo', 'clone', remote.name, target, '--', '--branch', remote.defaultBranch], { stdio: 'ignore', timeout: 120_000 });
  return realpathSync(target);
}

function checkoutLibraryBranch(root: string, remote: ReturnType<typeof verifyRepository>): void {
  const branch = repositoryBranch();
  const dirty = execFileSync('git', ['-C', root, 'status', '--porcelain=v1', '-z'], { encoding: 'utf8' });
  if (dirty) throw new Error('Sync stopped because the dedicated library checkout has local changes.');
  execFileSync('git', ['-C', root, 'fetch', 'origin'], { stdio: 'ignore', timeout: 120_000 });
  const remoteBranch = execFileSync('git', ['-C', root, 'branch', '--list', `--remotes`, `origin/${branch}`], { encoding: 'utf8' }).trim();
  const localBranch = execFileSync('git', ['-C', root, 'branch', '--list', branch], { encoding: 'utf8' }).trim();
  if (!localBranch) {
    execFileSync('git', ['-C', root, 'switch', '--create', branch, '--track', remoteBranch ? `origin/${branch}` : `origin/${remote.defaultBranch}`], { stdio: 'ignore' });
  } else execFileSync('git', ['-C', root, 'switch', branch], { stdio: 'ignore' });
  if (remoteBranch) execFileSync('git', ['-C', root, 'pull', '--ff-only', 'origin', branch], { stdio: 'ignore', timeout: 120_000 });
}

export function unpublishedCommitCount(root: string, branch: string, defaultBranch: string): number {
  const remoteBranch = execFileSync('git', ['-C', root, 'branch', '--list', '--remotes', `origin/${branch}`], { encoding: 'utf8' }).trim();
  const base = remoteBranch ? `origin/${branch}` : `origin/${defaultBranch}`;
  return Number(execFileSync('git', ['-C', root, 'rev-list', '--count', `${base}..HEAD`], { encoding: 'utf8' }).trim());
}

function safePath(root: string, target: string): void {
  const rel = relative(root, resolve(target));
  if (rel === '..' || rel.startsWith(`..${sep}`)) throw new Error('Repository path escapes its root.');
  let current = root;
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part);
    try { if (lstatSync(current).isSymbolicLink()) throw new Error(`Sync refuses symbolic links: ${current}`); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}

function matchesPortablePackage(packagePath: string, portable: PortablePackage): boolean {
  try {
    const actual: string[] = [];
    const visit = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const target = join(directory, entry.name);
        if (entry.isSymbolicLink()) throw new Error('Symlink in package.');
        if (entry.isDirectory()) visit(target);
        else if (entry.isFile()) actual.push(relative(packagePath, target).split(sep).join('/'));
        else throw new Error('Unsupported package entry.');
      }
    };
    visit(packagePath);
    const expected = [...portable.files].sort((a, b) => a.path.localeCompare(b.path));
    if (actual.sort((a, b) => a.localeCompare(b)).join('\n') !== expected.map(file => file.path).join('\n')) return false;
    for (const file of expected) {
      const content = readFileSync(join(packagePath, file.path));
      const mode = statSync(join(packagePath, file.path)).mode & 0o111 ? 1 : 0;
      if (content.byteLength !== file.size || createHash('sha256').update(content).digest('hex') !== file.sha256 || (file.mode !== undefined && file.mode !== mode)) return false;
    }
    return true;
  } catch { return false; }
}

type PortablePackage = { id: string; kind?: Exclude<CapabilityKind, 'skill'>; name: string; description: string; sha256: string; files: SkillRecord['files']; packageFormatVersion?: 2; packageVersions?: PackageVersionRecord[] };
const portableHash = (files: SkillRecord['files'], version?: 2): string => createHash('sha256').update(files.map(file => version === 2 ? `${file.path}\0${file.sha256}\0${file.size}\0${file.mode}\0${file.classification}` : `${file.path}\0${file.sha256}\0${file.size}`).join('\n')).digest('hex');
function portableIdentity(value: PortablePackage): PortablePackage {
  return { id: value.id, ...(value.kind !== undefined ? { kind: value.kind } : {}), name: value.name, description: value.description, sha256: value.sha256,
    files: value.files.map(file => ({ path: file.path, sha256: file.sha256, size: file.size, ...(file.mode !== undefined ? { mode: file.mode } : {}), ...(file.classification !== undefined ? { classification: file.classification } : {}) })).sort((a, b) => a.path.localeCompare(b.path)),
    ...(value.packageFormatVersion === 2 ? { packageFormatVersion: 2 as const } : {}) };
}

function existingIdentity(record: SkillRecord | CapabilityRecord): PortablePackage {
  return portableIdentity({ id: record.id, name: record.name, description: record.description, sha256: record.sha256,
    ...('kind' in record && record.kind !== 'skill' ? { kind: record.kind } : {}), files: record.files,
    ...('packageFormatVersion' in record && record.packageFormatVersion === 2 ? { packageFormatVersion: 2 as const } : {}) });
}

function assertSamePortableIdentity(record: SkillRecord | CapabilityRecord, portable: PortablePackage): void {
  if (JSON.stringify(existingIdentity(record)) !== JSON.stringify(portableIdentity(portable))) throw new Error(`Conflicting portable package content for ${portable.id}.`);
}
export function registerPortablePackage(registry: ReturnType<typeof readRegistry>, portable: PortablePackage): boolean {
  validatePortablePackage(portable);
  const existing = [...registry.skills, ...registry.capabilities].find(item => item.id === portable.id);
  if (existing) {
    assertSamePortableIdentity(existing, portable);
    if (!portable.kind && !('kind' in existing)) mergePortableVersions(registry, existing, portable);
    return false;
  }
  const { kind, ...identity } = portableIdentity(portable);
  const record = { ...identity, sources: [], reviewRequired: true, reviewReasons: ['Portable package requires explicit local review.'], runtimeTrust: 'untrusted' as const, importedAt: new Date().toISOString() };
  if (kind) {
    registry.capabilities.push({ ...record, kind });
  } else {
    // A prior orphan policy must not authorize this freshly restored content.
    delete registry.trustPolicy?.skills[record.id];
    registry.skills.push(record);
    mergePortableVersions(registry, record, portable);
  }
  return true;
}

function mergePortableVersions(registry: ReturnType<typeof readRegistry>, record: SkillRecord, portable: PortablePackage): void {
  const versions = portable.packageVersions?.filter(item => item.contentId === record.id && item.contentHash === record.sha256) ?? legacyPackageVersions([record]);
  for (const version of versions) mergePackageVersion(registry.packageVersions, {
    ...version,
    provenance: [...version.provenance.map(source => ({ ...source, verification: 'unknown' as const })), { sourceType: 'portable', canonicalSource: `portable:${record.id}`, contentHash: record.sha256, acquiredAt: record.importedAt, verification: 'content-hash' }]
  });
}

export function mergePortablePackages(remotePackages: unknown[], localPackages: PortablePackage[]): PortablePackage[] {
  const merged = new Map<string, PortablePackage>();
  for (const value of [...remotePackages, ...localPackages]) {
    validatePortablePackage(value);
    const existing = merged.get(value.id);
    if (existing && JSON.stringify(existing) !== JSON.stringify(value)) throw new Error(`Conflicting portable package metadata for ${value.id}.`);
    merged.set(value.id, value);
  }
  return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}
export function porcelainPaths(output: string): string[] {
  return output.split('\0').filter(Boolean).map(record => {
    if (record.length < 4 || record[2] !== ' ') throw new Error('Invalid NUL-delimited Git status record.');
    return record.slice(3);
  });
}

function requireFields(value: unknown, fields: readonly string[]): void {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))) throw new Error('Unexpected portable manifest fields.');
}
function validatePortablePackage(value: unknown): asserts value is PortablePackage {
  requireFields(value, ['id','kind','name','description','sha256','files','packageFormatVersion','packageVersions']);
  if (!value || typeof value !== 'object') throw new Error('Invalid portable skill entry.');
  const skill = value as Partial<PortablePackage>;
  const validKind = skill.kind === undefined || ['rule', 'workflow', 'tool', 'mcp', 'lsp', 'prompt-command', 'shell-command', 'agent', 'subagent', 'plugin', 'hook'].includes(skill.kind);
  const expectedId = typeof skill.sha256 === 'string' ? `${skill.kind ? `${skill.kind}--` : ''}${skill.name}--${skill.sha256.slice(0, 16)}` : '';
  if (!validKind || typeof skill.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name) || typeof skill.description !== 'string' || !skill.description.trim() || skill.description.length > 1024 || typeof skill.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(skill.sha256) || skill.id !== expectedId || !Array.isArray(skill.files)) throw new Error('Invalid portable capability entry.');
  const paths = new Set<string>();
  if (skill.files.length > PACKAGE_LIMITS.files) throw new Error('Portable package has too many files.');
  let total = 0;
  for (const file of skill.files) {
    requireFields(file, ['path','sha256','size','mode','classification']);
    if (!file || typeof file.path !== 'string' || file.path.includes('\\') || /[\0\r\n]/.test(file.path) || file.path.split('/').some(part => !part || part === '.' || part === '..') || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0 || paths.has(file.path)) throw new Error('Unsafe or duplicate file in portable manifest.');
    if ((file.mode !== undefined && ![0, 1].includes(file.mode)) || (file.classification !== undefined && !['instructions', 'documentation', 'text-reference', 'template', 'binary', 'executable', 'unknown'].includes(file.classification))) throw new Error('Invalid portable executable classification.');
    if (file.path.length > PACKAGE_LIMITS.pathLength || file.path.split('/').length > PACKAGE_LIMITS.depth || file.size > PACKAGE_LIMITS.fileBytes || (total += file.size) > PACKAGE_LIMITS.totalBytes) throw new Error('Portable package exceeds ingestion limits.');
    paths.add(file.path);
  }
  if(hasReviewedRuleReferenceMarker(skill.files))throw new Error('Reserved standalone rule references cannot be portable packages.');
  if (skill.packageFormatVersion !== undefined && (skill.packageFormatVersion !== 2 || skill.files.some(file => file.mode === undefined || file.classification !== classifySkillFile(file.path, file.mode)))) throw new Error('Invalid portable package format metadata.');
  if (skill.packageFormatVersion === undefined && skill.files.some(file => file.mode !== undefined || file.classification !== undefined)) throw new Error('Unbound executable metadata in legacy portable package.');
  if (portableHash([...skill.files].sort((a, b) => a.path.localeCompare(b.path)), skill.packageFormatVersion) !== skill.sha256) throw new Error('Portable package tree hash failed.');
  if (!skill.kind && !paths.has('SKILL.md')) throw new Error('Portable skill package has no SKILL.md.');
  if (skill.kind && !paths.size) throw new Error('Portable capability package is empty.');
  if (skill.packageVersions !== undefined && (skill.kind !== undefined || !Array.isArray(skill.packageVersions) || skill.packageVersions.length > 100 || skill.packageVersions.some(item => !item || item.contentId !== skill.id || item.contentHash !== skill.sha256 || item.name !== skill.name || typeof item.publisherDeclared !== 'boolean' || canonicalSource(item.namespace) !== item.namespace || item.logicalId !== logicalPackageId(item.namespace, item.name) || !validPortableVersion(item.version) || !Array.isArray(item.provenance) || !item.provenance.length || item.provenance.length > 100 || item.provenance.some(source => !validPackageProvenance(source, skill.sha256!))))) throw new Error('Invalid portable package identity metadata.');
  for (const item of skill.packageVersions ?? []) {
    requireFields(item, ['logicalId','namespace','name','publisherDeclared','contentId','contentHash','version','sourceRevision','provenance']);
    if (item.sourceRevision !== undefined && !/^[a-f0-9]{7,64}$/i.test(item.sourceRevision)) throw new Error('Invalid portable source revision.');
    for (const source of item.provenance) requireFields(source, ['sourceType','canonicalSource','repository','subdirectory','branchOrTag','sourceRevision','declaredVersion','npmIntegrity','updatePlanId','contentHash','acquiredAt','verification']);
  }
}

function validPortableVersion(value: unknown): boolean { return value === null || (typeof value === 'string' && normalizeSemVer(value) === value); }

function approvedPackages(): PortablePackage[] {
  const registry = readRegistry();
  const policy = registry.trustPolicy ?? { version: 1 as const, skills: {} };
  const skills = registry.skills.filter(skill => skill.syncApprovalHash === skill.sha256 && !skill.reviewRequired && skill.runtimeTrust !== 'quarantined' && skillPermissions(skill, dataHome(), policy).privateGithubBackup)
    .map(skill => { getSkill(skill.id); return { id: skill.id, name: skill.name, description: skill.description, sha256: skill.sha256, ...(skill.packageFormatVersion === 2 ? { packageFormatVersion: 2 as const } : {}), files: skill.files, packageVersions: registry.packageVersions.filter(item => item.contentId === skill.id) }; });
  const capabilities = registry.capabilities.filter(item => !hasReviewedRuleReferenceMarker(item.files)&&item.packageFormatVersion === 2 && item.syncApprovalHash === item.sha256 && !item.reviewRequired && item.runtimeTrust !== 'quarantined')
    .map(item => { inspectCapability(item.id); return { id: item.id, kind: item.kind as Exclude<CapabilityKind, 'skill'>, name: item.name, description: item.description, sha256: item.sha256, ...('packageFormatVersion' in item && item.packageFormatVersion === 2 ? { packageFormatVersion: 2 as const } : {}), files: item.files }; });
  return [...skills, ...capabilities];
}

export function syncDryRun(): { repository: { name: string; url: string; visibility: string }; branch: string; approved: number; pendingReview: number; packages: { id: string; kind?: Exclude<CapabilityKind, 'skill'>; name: string; files: number }[]; action: 'dry-run' } {
  const remote = verifyRepository();
  const registry = readRegistry();
  const packages = approvedPackages();
  return { repository: remote, branch: repositoryBranch(), approved: packages.length, pendingReview: registry.skills.length + registry.capabilities.length - packages.length, packages: packages.map(pkg => ({ id: pkg.id, ...(pkg.kind ? { kind: pkg.kind } : {}), name: pkg.name, files: pkg.files.length })), action: 'dry-run' };
}

export type SyncOptions = {
  includeState?: boolean;
  passphrase?: string;
};

export function stageEncryptedStateForSync(repoRoot: string, passphrase: string, home = dataHome()): { relativePath: string; bundleSha256: string } {
  const dest = join(repoRoot, 'library', 'companion-state.enc.json');
  safePath(repoRoot, dest);
  mkdirSync(dirname(dest), { recursive: true });
  const exported = exportEncryptedStateBundle({ outputPath: dest, passphrase, home });
  return { relativePath: 'library/companion-state.enc.json', bundleSha256: exported.plaintextSha256 };
}

export function restoreEncryptedStateFromSync(repoRoot: string, passphrase: string, home = dataHome()): { restored: boolean; counts?: Record<string, number> } {
  const src = join(repoRoot, 'library', 'companion-state.enc.json');
  if (!existsSync(src)) return { restored: false };
  safePath(repoRoot, src);
  const imported = importEncryptedStateBundle({ inputPath: src, passphrase, apply: true, home });
  return { restored: true, counts: imported.imported };
}

export function syncPush(options: SyncOptions = {}): { repository: string; branch: string; synced: number; files: number; pushed: boolean; stateSynced?: boolean } {
  const remote = verifyRepository();
  const packages = approvedPackages();
  const passphrase = options.passphrase ?? process.env.HARNESS_BUDDY_SYNC_PASSPHRASE;
  if (options.includeState && (!passphrase || passphrase.length < 8)) {
    throw new Error('Encrypted state sync requires --passphrase (or HARNESS_BUDDY_SYNC_PASSPHRASE) of at least 8 characters.');
  }
  if (!packages.length && !options.includeState) return { repository: remote.name, branch: repositoryBranch(), synced: 0, files: 0, pushed: false };
  const root = repositoryRoot(remote);
  verifyPushDestinations(root, remote);
  checkoutLibraryBranch(root, remote);
  const stagedBefore = execFileSync('git', ['-C', root, 'diff', '--cached', '--name-only'], { encoding: 'utf8' }).trim();
  if (stagedBefore) throw new Error('Sync stopped because unrelated files are already staged.');
  const allowed: string[] = [];
  for (const pkg of packages) {
    validatePortablePackage(pkg);
    const sourceRoot = join(dataHome(), 'library', ...(pkg.kind ? ['capabilities'] : ['skills']), pkg.id, pkg.name);
    const destinationRoot = join(root, 'library', ...(pkg.kind ? ['capabilities'] : ['skills']), pkg.id, pkg.name);
    safePath(dataHome(), sourceRoot);
    if (!matchesPortablePackage(sourceRoot, pkg)) throw new Error(`Local portable package failed file or mode verification: ${pkg.id}.`);
    for (const file of pkg.files) {
      // The package identity and its relative paths were validated above.
      const source = join(sourceRoot, file.path);
      const target = join(destinationRoot, file.path);
      safePath(root, target);
      const bytes = readFileSync(source);
      if (createHash('sha256').update(bytes).digest('hex') !== file.sha256 || bytes.byteLength !== file.size) throw new Error(`Package integrity check failed: ${pkg.id}/${file.path}`);
      if (existsSync(target) && !readFileSync(target).equals(bytes)) throw new Error(`Repository package path has existing, different content: ${pkg.id}/${file.path}`);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes, { mode: statSync(source).mode & 0o777 });
      allowed.push(relative(root, target).split(sep).join('/'));
    }
  }
  const manifestPath = join(root, 'library', 'manifest.json');
  safePath(root, manifestPath);
  let remotePackages: unknown[] = [];
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version: number; repository: string; packages: unknown };
    if (manifest.version !== 1 || typeof manifest.repository !== 'string' || manifest.repository.toLowerCase() !== remote.name.toLowerCase() || !Array.isArray(manifest.packages)) throw new Error('Sync stopped because the existing portable manifest is invalid.');
    remotePackages = manifest.packages;
    for (const pkg of remotePackages) {
      validatePortablePackage(pkg);
      const rootPath = join(root, 'library', ...(pkg.kind ? ['capabilities'] : ['skills']), pkg.id, pkg.name);
      safePath(root, rootPath);
      if (!matchesPortablePackage(rootPath, pkg)) throw new Error(`Existing repository package failed file or mode verification: ${pkg.id}.`);
      for (const file of pkg.files) {
        safePath(root, join(rootPath, file.path));
        const bytes = readFileSync(join(rootPath, file.path));
        if (bytes.byteLength !== file.size || createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new Error(`Existing repository package failed hash verification: ${pkg.id}/${file.path}`);
      }
      if (portableHash(pkg.files, pkg.packageFormatVersion) !== pkg.sha256) throw new Error(`Existing repository package tree hash failed: ${pkg.id}`);
    }
  }
  const merged = mergePortablePackages(remotePackages, packages);
  const manifestContent = `${JSON.stringify({ version: 1, repository: remote.name, packages: merged }, null, 2)}\n`;
  if (existsSync(manifestPath)) {
    const staged = execFileSync('git', ['-C', root, 'status', '--porcelain', '--', 'library/manifest.json'], { encoding: 'utf8' }).trim();
    if (staged) throw new Error('Sync stopped because the portable manifest has local changes.');
    const tracked = execFileSync('git', ['-C', root, 'ls-files', '--error-unmatch', '--', 'library/manifest.json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!tracked && readFileSync(manifestPath, 'utf8') !== manifestContent) throw new Error('Sync stopped because an untracked manifest already exists.');
  }
  writeFileSync(manifestPath, manifestContent);
  allowed.push('library/manifest.json');
  let stateSynced = false;
  if (options.includeState && passphrase) {
    const stagedState = stageEncryptedStateForSync(root, passphrase, dataHome());
    allowed.push(stagedState.relativePath);
    stateSynced = true;
  }
  const status = porcelainPaths(execFileSync('git', ['-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], { encoding: 'utf8' }));
  const allowedSet = new Set(allowed);
  if (status.some(path => !allowedSet.has(path))) throw new Error('Sync stopped because unrelated or unapproved working-tree changes exist.');
  for (let offset = 0; offset < allowed.length; offset += 100) execFileSync('git', ['-C', root, 'add', '--force', '--', ...allowed.slice(offset, offset + 100)], { stdio: 'ignore' });
  const staged = execFileSync('git', ['-C', root, 'diff', '--cached', '--name-only'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
  if (staged.some(path => !allowedSet.has(path))) throw new Error('Sync stopped because unrelated or unapproved files became staged.');
  const changes = execFileSync('git', ['-C', root, 'diff', '--cached', '--name-only'], { encoding: 'utf8' }).trim();
  if (changes) execFileSync('git', ['-C', root, 'commit', '-m', 'Sync approved skill library'], { stdio: 'ignore' });
  const pending = unpublishedCommitCount(root, repositoryBranch(), remote.defaultBranch);
  if (pending) {
    verifyPushDestinations(root, remote);
    execFileSync('git', ['-C', root, 'push', 'origin', `HEAD:refs/heads/${repositoryBranch()}`], { stdio: 'inherit' });
  }
  return { repository: remote.name, branch: execFileSync('git', ['-C', root, 'branch', '--show-current'], { encoding: 'utf8' }).trim(), synced: packages.length, files: staged.length, pushed: pending > 0, ...(options.includeState ? { stateSynced } : {}) };
}

export function restorePortablePackage(portable: PortablePackage, root: string, home = dataHome()): boolean {
  validatePortablePackage(portable);
  const sourceRoot = join(root, 'library', ...(portable.kind ? ['capabilities'] : ['skills']), portable.id, portable.name);
  const targetRoot = join(home, 'library', ...(portable.kind ? ['capabilities'] : []), portable.id, portable.name);
  const rows = [...portable.files].sort((a, b) => a.path.localeCompare(b.path));
  safePath(root, sourceRoot);
  if (!matchesPortablePackage(sourceRoot, portable)) throw new Error(`Remote package failed file or mode verification: ${portable.id}.`);
  const bytesByPath = new Map<string, Buffer>();
  for (const file of rows) {
    const source = join(sourceRoot, file.path);
    safePath(root, source);
    const bytes = readFileSync(source);
    if (createHash('sha256').update(bytes).digest('hex') !== file.sha256 || bytes.byteLength !== file.size) throw new Error(`Remote package failed hash verification: ${portable.id}/${file.path}`);
    bytesByPath.set(file.path, bytes);
  }
  if (portableHash(rows, portable.packageFormatVersion) !== portable.sha256) throw new Error(`Remote package tree hash failed: ${portable.id}`);
  const registry = readRegistry(home);
  const existing = portable.kind ? registry.capabilities.find(item => item.id === portable.id) : registry.skills.find(item => item.id === portable.id);
  if (!existing) throw new Error(`Portable repair is allowed only for the exact registered package identity: ${portable.id}`);
  assertSamePortableIdentity(existing, portable);
  if (matchesPortablePackage(targetRoot, portable)) return false;
  const transactionId = `transaction-${randomUUID()}`;
  const stagedPackage = join(home, 'transactions', transactionId, 'staged', ...(portable.kind ? ['capabilities'] : []), portable.id, portable.name);
  const rollbackPackage = join(home, 'transactions', transactionId, 'rollback', ...(portable.kind ? ['capabilities'] : []), portable.id, portable.name);
  mkdirSync(stagedPackage, { recursive: true, mode: 0o700 });
  for (const [path, bytes] of bytesByPath) {
    const target = join(stagedPackage, path);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, bytes, { mode: rows.find(file => file.path === path)?.mode ? 0o700 : 0o600 });
  }
  writeRegistry(registry, home, undefined, { id: transactionId, operations: [{ kind: 'replace', staged: relative(home, stagedPackage).split(sep).join('/'), target: relative(home, targetRoot).split(sep).join('/'), rollback: relative(home, rollbackPackage).split(sep).join('/') }] });
  return true;
}

export function restorePortablePackages(packages: PortablePackage[], root: string, home = dataHome()): { restored: number; skipped: number } {
  const registry = readRegistry(home);
  let restored = 0;
  let skipped = 0;
  const transactionId = `transaction-${randomUUID()}`;
  const moves: { staged: string; target: string }[] = [];
  const ids = new Set<string>();
  // Validate every entry before staging any writes, including previously registered IDs.
  for (const portable of packages) {
    validatePortablePackage(portable);
    if (ids.has(portable.id)) throw new Error(`Duplicate portable package: ${portable.id}.`);
    ids.add(portable.id);
    const sourceRoot = join(root, 'library', ...(portable.kind ? ['capabilities'] : ['skills']), portable.id, portable.name);
    safePath(root, sourceRoot);
    if (!matchesPortablePackage(sourceRoot, portable)) throw new Error(`Remote package failed file or mode verification: ${portable.id}.`);
    const existing = [...registry.skills, ...registry.capabilities].find(item => item.id === portable.id);
    if (existing) {
      assertSamePortableIdentity(existing, portable);
      const targetRoot = join(home, 'library', ...(portable.kind ? ['capabilities'] : []), portable.id, portable.name);
      safePath(home, targetRoot);
      if (!matchesPortablePackage(targetRoot, portable)) throw new Error(`Registered package files differ; use explicit exact repair: ${portable.id}.`);
    }
  }
  for (const portable of packages) {
    validatePortablePackage(portable);
    const sourceRoot = join(root, 'library', ...(portable.kind ? ['capabilities'] : ['skills']), portable.id, portable.name);
    const stagedRoot = join(home, 'transactions', transactionId, portable.kind ? 'capabilities' : 'skills', portable.id, portable.name);
    const rows = [...portable.files].sort((a, b) => a.path.localeCompare(b.path));
    const alreadyRegistered = portable.kind ? registry.capabilities.some(item => item.id === portable.id) : registry.skills.some(item => item.id === portable.id);
    if (alreadyRegistered) { registerPortablePackage(registry, portable); skipped++; continue; }
    try {
      for (const file of rows) {
        const source = join(sourceRoot, file.path);
        safePath(root, source);
        const bytes = readFileSync(source);
        if (bytes.byteLength !== file.size || createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new Error(`Remote package failed hash verification: ${portable.id}/${file.path}`);
        const target = join(stagedRoot, file.path);
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, bytes, { mode: file.mode ? 0o700 : 0o600, flag: 'wx' });
      }
      if (portableHash(rows, portable.packageFormatVersion) !== portable.sha256) throw new Error(`Remote package tree hash failed: ${portable.id}`);
      if (registerPortablePackage(registry, portable)) {
        moves.push({ staged: relative(home, stagedRoot).split(sep).join('/'), target: `library/${portable.kind ? 'capabilities/' : ''}${portable.id}/${portable.name}` });
        restored++;
      }
    } catch (error) { rmSync(join(home, 'transactions', transactionId), { recursive: true, force: true }); throw error; }
  }
  registry.version = 4;
  registry.skills.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  registry.capabilities.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  writeRegistry(registry, home, undefined, moves.length ? { id: transactionId, moves } : undefined);
  return { restored, skipped };
}

export function syncPull(options: SyncOptions = {}): { repository: string; restored: number; skipped: number; stateRestored?: boolean } {
  const remote = verifyRepository();
  const root = repositoryRoot(remote);
  checkoutLibraryBranch(root, remote);
  const status = execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }).trim();
  if (status) throw new Error('Pull stopped because the configured repository checkout has local changes.');
  const manifestPath = join(root, 'library', 'manifest.json');
  if (!existsSync(manifestPath)) throw new Error('Private repository has no portable skill manifest.');
  safePath(root, manifestPath);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version: number; repository: string; packages: PortablePackage[] };
  if (manifest.version !== 1 || (typeof manifest.repository !== 'string' || manifest.repository.toLowerCase() !== remote.name.toLowerCase()) || !Array.isArray(manifest.packages)) throw new Error('Invalid portable library manifest.');
  const restored = restorePortablePackages(manifest.packages, root, dataHome());
  let stateRestored: boolean | undefined;
  if (options.includeState) {
    const passphrase = options.passphrase ?? process.env.HARNESS_BUDDY_SYNC_PASSPHRASE;
    if (!passphrase || passphrase.length < 8) {
      throw new Error('Encrypted state pull requires --passphrase (or HARNESS_BUDDY_SYNC_PASSPHRASE) of at least 8 characters.');
    }
    stateRestored = restoreEncryptedStateFromSync(root, passphrase, dataHome()).restored;
  }
  return { repository: remote.name, ...restored, ...(stateRestored !== undefined ? { stateRestored } : {}) };
}
