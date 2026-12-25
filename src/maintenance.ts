import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, realpathSync, renameSync, statSync, rmSync, unlinkSync, writeFileSync, writeSync, type Stats } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { exportMemoryStore, listMemoryConsent, replaceMemoryStore, type MemorySnapshot } from './memory.js';
import { assertNoIncompleteRestore, dataHome, readRegistry, rebuildIndex, registryRevision, writeRegistry } from './store.js';
import { withNativeWriter } from './native_writer.js';
import type { Registry, SkillFile } from './types.js';

type BackupFile = { path: string; sha256: string; size: number };
type BackupManifest = { version: 1; id: string; createdAt: string; files: BackupFile[]; skills: number; capabilities: number; memories: number; proposals: number };
const maxFiles = 100_000;
const maxBytes = 2_000_000_000;
const maxSnapshots = 20;
const maxRegistryBytes = 16 * 1024 * 1024;
const maxManifestBytes = 64 * 1024 * 1024;
const maxMemorySnapshotBytes = 256 * 1024 * 1024;
const chunkBytes = 64 * 1024;
const sidecars = ['approved-sources.json', 'approved-source-index.json', 'excluded-roots.txt', 'harness-verifications.json', 'feedback.sqlite'];
const snapshotsRoot = (home: string): string => join(home, 'backups', 'snapshots');
const validRelative = (path: string): boolean => !!path && !path.includes('\\') && !path.startsWith('/') && !path.split('/').some(part => !part || part === '.' || part === '..');
const sha256 = (value: Buffer | string): string => createHash('sha256').update(value).digest('hex');

type FileStat = Stats;
type FileBudget = { count: number; bytes: number };
function payloadFileLimit(path: string): number {
  return path === 'registry.json' ? maxRegistryBytes : path === 'memory-snapshot.json' ? maxMemorySnapshotBytes : maxBytes;
}
function chargeFile(stat: FileStat, budget: FileBudget): void {
  if (!stat.isFile() || stat.nlink !== 1 || !Number.isSafeInteger(stat.size) || stat.size < 0 ||
      budget.count >= maxFiles || stat.size > maxBytes - budget.bytes) {
    throw new Error('Backup integrity check failed: file-count, size or ordinary-file limit.');
  }
  budget.count++;
  budget.bytes += stat.size;
}
function sameFile(a: FileStat, b: FileStat): boolean {
  return a.isFile() && b.isFile() && a.nlink === 1 && b.nlink === 1 &&
    a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mode === b.mode &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
/** Read only the prevalidated exact size using fixed chunks, with no followed final symlink. */
function readBoundedFile(path: string, expected: FileStat, maxSize: number, consume?: (chunk: Buffer) => void): string {
  if (!expected.isFile() || expected.nlink !== 1 || !Number.isSafeInteger(expected.size) ||
      expected.size < 0 || expected.size > maxSize || realpathSync(path) !== path) {
    throw new Error('Backup integrity check failed: linked, changed or oversized file.');
  }
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  const hash = createHash('sha256');
  try {
    if (!sameFile(expected, fstatSync(fd))) throw new Error('Backup integrity check failed: file changed before read.');
    const buffer = Buffer.alloc(Math.min(chunkBytes, Math.max(1, expected.size)));
    let offset = 0;
    while (offset < expected.size) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, expected.size - offset), offset);
      if (count === 0) throw new Error('Backup integrity check failed: truncated file.');
      const chunk = buffer.subarray(0, count);
      hash.update(chunk);
      consume?.(chunk);
      offset += count;
    }
    if (!sameFile(expected, fstatSync(fd)) || !sameFile(expected, lstatSync(path)) || realpathSync(path) !== path) {
      throw new Error('Backup integrity check failed: file changed while reading.');
    }
    return hash.digest('hex');
  } finally { closeSync(fd); }
}
function readBoundedJson(path: string, cap: number): unknown {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || !Number.isSafeInteger(stat.size) || stat.size < 0 || stat.size > cap || realpathSync(path) !== path) {
    throw new Error('Backup integrity check failed: JSON size or ordinary-file limit.');
  }
  const bytes = Buffer.alloc(stat.size);
  let offset = 0;
  readBoundedFile(path, stat, cap, chunk => { chunk.copy(bytes, offset); offset += chunk.length; });
  return JSON.parse(bytes.toString('utf8')) as unknown;
}
function copyBoundedFile(source: string, target: string, stat: FileStat, budget: FileBudget, limit = maxBytes): void {
  if (stat.size > limit) throw new Error('Backup integrity check failed: per-file JSON size limit.');
  chargeFile(stat, budget); // Before opening the destination or reading source bytes.
  const fd = openSync(target, 'wx', stat.mode & 0o111 ? 0o700 : 0o600);
  try {
    readBoundedFile(source, stat, limit, chunk => {
      let offset = 0;
      while (offset < chunk.length) {
        const written = writeSync(fd, chunk, offset, chunk.length - offset);
        if (!written) throw new Error('Backup copy failed: no write progress.');
        offset += written;
      }
    });
  } finally { closeSync(fd); }
}

function copyTree(source: string, target: string, budget: FileBudget, limit = maxBytes): void {
  const stat = lstatSync(source);
  if (stat.isSymbolicLink() || realpathSync(source) !== source) throw new Error(`Backup refuses symbolic links: ${source}`);
  if (stat.isDirectory()) {
    mkdirSync(target, { recursive: true, mode: 0o700 });
    for (const entry of readdirSync(source)) copyTree(join(source, entry), join(target, entry), budget);
    return;
  }
  if (!stat.isFile()) throw new Error(`Backup refuses special files: ${source}`);
  mkdirSync(join(target, '..'), { recursive: true, mode: 0o700 });
  copyBoundedFile(source, target, stat, budget, limit);
}

function fileInventory(root: string): { path: string; absolute: string; stat: FileStat }[] {
  const files: { path: string; absolute: string; stat: FileStat }[] = [];
  const budget = { count: 0, bytes: 0 };
  const visit = (absolute: string): void => {
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink() || realpathSync(absolute) !== absolute) throw new Error(`Backup refuses symbolic links: ${absolute}`);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(absolute)) visit(join(absolute, entry));
      return;
    }
    const path = relative(root, absolute).split(sep).join('/');
    if (!validRelative(path)) throw new Error('Backup integrity check failed: invalid file path.');
    if (stat.size > payloadFileLimit(path)) throw new Error('Backup integrity check failed: per-file JSON size limit.');
    chargeFile(stat, budget);
    files.push({ path, absolute, stat });
  };
  visit(root);
  return files.sort((a,b) => a.path.localeCompare(b.path));
}
function listFiles(root: string): BackupFile[] {
  return fileInventory(root).map(file => ({ path: file.path, sha256: readBoundedFile(file.absolute, file.stat, maxBytes), size: file.stat.size }));
}

function verifyFiles(payload: string, files: BackupFile[]): void {
  if (files.length > maxFiles) throw new Error('Backup integrity check failed: too many files.');
  const expected = new Map<string, BackupFile>();
  let totalBytes = 0;
  for (const file of files) {
    if (!file || !validRelative(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > maxBytes - totalBytes || file.size > payloadFileLimit(file.path) || expected.has(file.path)) throw new Error('Backup integrity check failed: invalid or oversized manifest.');
    expected.set(file.path, file);
    totalBytes += file.size;
  }
  if (!expected.has('registry.json') || !expected.has('memory-snapshot.json')) throw new Error('Backup integrity check failed: required JSON file missing.');
  // Inspect the entire actual inventory before reading any payload file. Unknown,
  // oversized or linked files never enter the hashing/decoding pipeline.
  const actual = fileInventory(payload);
  if (actual.length !== expected.size || actual.some(file => expected.get(file.path)?.size !== file.stat.size)) throw new Error('Backup integrity check failed: file set or size changed.');
  for (const file of actual) {
    if (readBoundedFile(file.absolute, file.stat, maxBytes) !== expected.get(file.path)?.sha256) throw new Error(`Backup integrity check failed: ${file.path}`);
  }
}

function validatePackagePayload(payload: string, registry: Registry): void {
  const checkPackage = (base: string, id: string, name: string, files: SkillFile[], expectedHash: string, formatVersion?: 2): void => {
    const manifestHash = sha256([...files].sort((a, b) => a.path.localeCompare(b.path)).map(file => formatVersion === 2 ? `${file.path}\0${file.sha256}\0${file.size}\0${file.mode}\0${file.classification}` : `${file.path}\0${file.sha256}\0${file.size}`).join('\n'));
    if (manifestHash !== expectedHash) throw new Error(`Package manifest hash does not match its registry hash: ${id}`);
    for (const file of files) {
      if (!validRelative(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0) throw new Error(`Invalid package manifest in backup: ${id}`);
      const path = join(payload, 'library', base, id, name, ...file.path.split('/'));
      const stat = lstatSync(path);
      const mode = stat.mode & 0o111 ? 1 : 0;
      if (stat.size !== file.size || file.size > maxBytes || readBoundedFile(path, stat, file.size) !== file.sha256 || (file.mode !== undefined && file.mode !== mode)) throw new Error(`Package integrity check failed in backup: ${id}/${file.path}`);
    }
  };
  for (const skill of registry.skills) checkPackage('', skill.id, skill.name, skill.files, skill.sha256, skill.packageFormatVersion);
  for (const capability of registry.capabilities) checkPackage('capabilities', capability.id, capability.name, capability.files, capability.sha256,capability.packageFormatVersion);
}

function readManifest(home: string, id: string): { path: string; payload: string; manifest: BackupManifest } {
  if (!/^backup-[0-9]+-[a-f0-9]{8}$/.test(id)) throw new Error('Invalid backup ID.');
  const path = join(snapshotsRoot(realpathSync(resolve(home))), id);
  if (realpathSync(path) !== path) throw new Error('Backup integrity check failed: linked snapshot ancestor.');
  const directory = lstatSync(path);
  const manifestFile = join(path, 'manifest.json');
  const file = lstatSync(manifestFile);
  if (!directory.isDirectory() || directory.isSymbolicLink() || !file.isFile() || file.isSymbolicLink()) throw new Error('Backup integrity check failed: invalid snapshot path.');
  const manifest = readBoundedJson(manifestFile, maxManifestBytes) as BackupManifest;
  if (manifest.version !== 1 || manifest.id !== id || !Array.isArray(manifest.files)) throw new Error('Backup integrity check failed: invalid manifest.');
  const payload = join(path, 'payload');
  if (realpathSync(payload) !== payload || !lstatSync(payload).isDirectory()) throw new Error('Backup integrity check failed: linked payload.');
  verifyFiles(payload, manifest.files);
  const registry = readRegistry(payload, true);
  validatePackagePayload(payload, registry);
  const memory = readBoundedJson(join(payload, 'memory-snapshot.json'), maxMemorySnapshotBytes) as MemorySnapshot;
  if (!Array.isArray(memory.memories) || !Array.isArray(memory.proposals) || memory.memories.length !== manifest.memories || memory.proposals.length !== manifest.proposals) throw new Error('Backup integrity check failed: memory snapshot.');
  return { path, payload, manifest };
}

function copyState(home: string, payload: string): { registry: Registry; memory: MemorySnapshot } {
  const registryPath = join(home, 'registry.json');
  if (!existsSync(registryPath)) throw new Error('Cannot back up before the local registry is initialized.');
  if (!lstatSync(registryPath).isFile()) throw new Error('Backup integrity check failed: live registry is not an ordinary file.');
  const budget = { count: 0, bytes: 0 };
  copyTree(registryPath, join(payload, 'registry.json'), budget, maxRegistryBytes);
  const library = join(home, 'library');
  if (existsSync(library)) copyTree(library, join(payload, 'library'), budget);
  else mkdirSync(join(payload, 'library'), { mode: 0o700 });
  for (const name of sidecars) if (existsSync(join(home, name))) copyTree(join(home, name), join(payload, name), budget);
  const memory = exportMemoryStore(home);
  const serializedMemory = JSON.stringify(memory) + '\n';
  const memoryBytes = Buffer.byteLength(serializedMemory);
  if (memoryBytes > maxMemorySnapshotBytes || memoryBytes > maxBytes - budget.bytes || budget.count >= maxFiles) throw new Error('Backup memory snapshot exceeds its size or file-count limit.');
  writeFileSync(join(payload, 'memory-snapshot.json'), serializedMemory, { mode: 0o600, flag: 'wx' });
  return { registry: readRegistry(payload), memory };
}

function ordinaryDirectory(path: string): Stats {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path) throw new Error('Backup directory must be an ordinary canonical directory.');
  return stat;
}
function sameOrdinaryDirectory(path: string, identity: Stats): boolean {
  try {
    const stat = ordinaryDirectory(path);
    return stat.dev === identity.dev && stat.ino === identity.ino;
  } catch { return false; }
}
function createBackupDirectory(path: string, parent: string, parentIdentity: Stats): Stats {
  if (!sameOrdinaryDirectory(parent, parentIdentity)) throw new Error('Backup parent directory changed.');
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const stat = ordinaryDirectory(path);
  if (!sameOrdinaryDirectory(parent, parentIdentity)) throw new Error('Backup parent directory changed.');
  return stat;
}
export function createLocalBackup(home = dataHome()): { id: string; path: string; manifestPath: string; files: number; bytes: number; skills: number; capabilities: number; memories: number; proposals: number } {
  home = realpathSync(resolve(home));
  assertNoIncompleteRestore(home);
  // Read the active package/registry tree under the same exclusive lease used
  // by cooperating native catalogue writers. No active package state is
  // mutated; a failed owned backup must not retain an unrelated writer fence.
  return withNativeWriter(home, undefined, 'backup-snapshot', () => {
    assertNoIncompleteRestore(home);
    return createLocalBackupLocked(home);
  });
}

function createLocalBackupLocked(home: string): ReturnType<typeof createLocalBackup> {
  const homeIdentity = ordinaryDirectory(home);
  const backups = join(home, 'backups');
  const backupIdentity = createBackupDirectory(backups, home, homeIdentity);
  const root = snapshotsRoot(home);
  const rootIdentity = createBackupDirectory(root, backups, backupIdentity);
  const id = `backup-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const staging = join(root, `.${id}.tmp`);
  const finalPath = join(root, id);
  const revision = registryRevision(home);
  // Exclusive stage reservation: never adopt or clean a pre-existing directory.
  if (!sameOrdinaryDirectory(home, homeIdentity) || !sameOrdinaryDirectory(backups, backupIdentity) || !sameOrdinaryDirectory(root, rootIdentity)) throw new Error('Backup directory authority changed.');
  mkdirSync(staging, { mode: 0o700 });
  const stagingIdentity = ordinaryDirectory(staging);
  const assertStage = () => {
    if (!sameOrdinaryDirectory(home, homeIdentity) || !sameOrdinaryDirectory(backups, backupIdentity) || !sameOrdinaryDirectory(root, rootIdentity) || !sameOrdinaryDirectory(staging, stagingIdentity)) throw new Error('Backup stage directory authority changed.');
  };
  try {
    assertStage();
    mkdirSync(join(staging, 'payload'), { mode: 0o700 });
    const state = copyState(home, join(staging, 'payload'));
    if (registryRevision(home) !== revision) throw new Error('Registry changed during backup; retry the operation.');
    validatePackagePayload(join(staging, 'payload'), state.registry);
    const files = listFiles(join(staging, 'payload'));
    const bytes = files.reduce((sum, file) => sum + file.size, 0);
    const manifest: BackupManifest = { version: 1, id, createdAt: new Date().toISOString(), files, skills: state.registry.skills.length, capabilities: state.registry.capabilities.length, memories: state.memory.memories.length, proposals: state.memory.proposals.length };
    for (const existing of listLocalBackups(home)) {
      const existingPayload = join(root, existing.id, 'payload');
      try {
        verifyFiles(existingPayload, existing.files);
        if (JSON.stringify(existing.files) === JSON.stringify(files)) {
          assertStage();
          rmSync(staging, { recursive: true, force: true });
          return { id: existing.id, path: join(root, existing.id), manifestPath: join(root, existing.id, 'manifest.json'), files: existing.files.length, bytes: existing.files.reduce((sum, file) => sum + file.size, 0), skills: existing.skills, capabilities: existing.capabilities, memories: existing.memories, proposals: existing.proposals };
        }
      } catch { /* Keep damaged backups visible and create a fresh verified snapshot. */ }
    }
    if (listLocalBackups(home).length >= maxSnapshots) throw new Error(`Backup limit of ${maxSnapshots} reached; remove an old snapshot after preserving it elsewhere.`);
    const serializedManifest = JSON.stringify(manifest, null, 2) + '\n';
    if (Buffer.byteLength(serializedManifest) > maxManifestBytes) throw new Error('Backup manifest exceeds its size limit.');
    assertStage();
    writeFileSync(join(staging, 'manifest.json'), serializedManifest, { mode: 0o600, flag: 'wx' });
    assertStage();
    try { lstatSync(finalPath); throw new Error('Backup destination already exists.'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    renameSync(staging, finalPath);
    return { id, path: finalPath, manifestPath: join(finalPath, 'manifest.json'), files: files.length, bytes, skills: manifest.skills, capabilities: manifest.capabilities, memories: manifest.memories, proposals: manifest.proposals };
  } catch (error) {
    if (sameOrdinaryDirectory(home, homeIdentity) && sameOrdinaryDirectory(backups, backupIdentity) && sameOrdinaryDirectory(root, rootIdentity) && sameOrdinaryDirectory(staging, stagingIdentity)) rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

export function listLocalBackups(home = dataHome()): BackupManifest[] {
  if (!existsSync(snapshotsRoot(home))) return [];
  const root = snapshotsRoot(realpathSync(resolve(home)));
  if (realpathSync(root) !== root) throw new Error('Backup snapshot root is linked.');
  return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^backup-[0-9]+-[a-f0-9]{8}$/.test(entry.name)).map(entry => {
    try { return readBoundedJson(join(root, entry.name, 'manifest.json'), maxManifestBytes) as BackupManifest; }
    catch { return undefined; }
  }).filter((manifest): manifest is BackupManifest => !!manifest).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function verifyLocalBackup(id: string, home = dataHome()): BackupManifest {
  return readManifest(home, id).manifest;
}

export function restoreLocalBackup(id: string, home = dataHome()): never {
  verifyLocalBackup(id, home);
  throw new Error('In-place backup restore is disabled because registry, package, memory, and sidecar recovery is not crash-atomic. The backup was verified and left unchanged.');
}

/** In-place recovery remains disabled until registry, packages, SQLite stores,
 * permissions and recovery journals have one verified crash-safe transaction. */
export function restoreLocalBackupInPlace(
  id: string,
  options: { confirmBackupId: string; home?: string }
): never {
  if (options.confirmBackupId.trim() !== id.trim()) throw new Error(`Confirmation backup ID mismatch: pass --confirm-backup ${id} to identify the backup.`);
  verifyLocalBackup(id, options.home ?? dataHome());
  throw new Error('In-place backup restore is disabled; the verified backup and live data are unchanged. Use maintenance restore <backup-id> --to <new-directory>.');
}

/** Restore only into a separately selected directory. Snapshot bytes are
 * checked before and after staging; the recovered library is not automatically
 * authorized for execution or sync. Memory proposals remain pending and user
 * consent for harnesses is deliberately not restored.
 */
export function restoreLocalBackupToDirectory(
  id: string,
  targetDir: string,
  home = dataHome()
): { id: string; target: string; filesRestored: number; snapshotFilesVerified: number; skills: number; capabilities: number; memories: number; proposals: number; indexRebuilt: boolean; historicalApprovalsRestored: false; memoryConsentRestored: false; sourceApprovalsRestored: false; reapprovalRequired: number } {
  const verified = readManifest(home, id);
  const liveHome = realpathSync(resolve(home));
  const destination = resolve(targetDir);
  const parent = dirname(destination);
  if (realpathSync(parent) !== parent || !lstatSync(parent).isDirectory()) throw new Error('Restore target parent must be a canonical real directory.');
  if (destination === liveHome || destination.startsWith(liveHome + sep) || liveHome.startsWith(destination + sep)) {
    throw new Error('Isolated backup restore target cannot overlap the live data home.');
  }
  const parentIdentity = lstatSync(parent);
  const sameDirectory = (p: string, expected: Stats) => {
    try {
      const s = lstatSync(p);
      return s.isDirectory() && !s.isSymbolicLink() && realpathSync(p) === p && s.dev === expected.dev && s.ino === expected.ino;
    } catch { return false; }
  };
  const requireAbsent = () => {
    try { lstatSync(destination); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    throw new Error('Restore target must not exist; choose a new directory.');
  };
  requireAbsent();
  const stage = mkdtempSync(join(parent, '.hb-restore-'));
  const stageIdentity = lstatSync(stage);
  try {
    const stageBudget = { count: 0, bytes: 0 };
    for (const entry of readdirSync(verified.payload)) {
      if (!['registry.json', 'library', 'memory-snapshot.json', ...sidecars].includes(entry)) throw new Error('Unexpected backup payload entry.');
      copyTree(join(verified.payload, entry), join(stage, entry), stageBudget, payloadFileLimit(entry));
    }
    verifyFiles(stage, verified.manifest.files);
    const snapshot = readBoundedJson(join(stage, 'memory-snapshot.json'), maxMemorySnapshotBytes) as MemorySnapshot;
    const registry = readRegistry(stage, true);
    validatePackagePayload(stage, registry);
    // Keep exact content IDs, files, package versions, pin/selection state and
    // prior quarantine. Do not resurrect historical approval for previously
    // trusted content, even if the backup predates a live revocation.
    for (const record of [...registry.skills, ...registry.capabilities]) {
      if (record.runtimeTrust !== 'quarantined') record.runtimeTrust = 'untrusted';
      record.reviewRequired = true;
      record.reviewReasons = [...new Set([...record.reviewReasons, 'Recovered from an isolated backup; current explicit approval is required.'])];
      delete record.trustHash;
      delete record.syncApprovalHash;
      if ('activationHash' in record) delete record.activationHash;
      if ('activationPermissionsHash' in record) delete record.activationPermissionsHash;
    }
    if (registry.trustPolicy) registry.trustPolicy.skills = {};
    // Source approvals and prior host receipts remain in the immutable backup;
    // they are not effective authority in the recovered data home.
    for (const name of ['approved-sources.json', 'approved-source-index.json', 'harness-verifications.json']) {
      rmSync(join(stage, name), { force: true });
    }
    writeRegistry(registry, stage, registryRevision(stage));
    replaceMemoryStore(snapshot, stage);
    const recovered = exportMemoryStore(stage);
    const canonical = (value: MemorySnapshot) => {
      const normalized = (rows: MemorySnapshot['memories']) => [...rows].sort((a,b) => a.id.localeCompare(b.id)).map(row => ({ id: row.id, scope: row.scope, projectKey: row.projectKey ?? null, profileName: row.profileName ?? null, title: row.title, body: row.body, createdAt: row.createdAt, provenance: row.provenance ?? 'local', expiresAt: row.expiresAt ?? null, enabled: row.enabled ?? true }));
      return JSON.stringify({ memories: normalized(value.memories), proposals: normalized(value.proposals) });
    };
    if (canonical(recovered) !== canonical(snapshot) || listMemoryConsent(stage).length !== 0) throw new Error('Recovered memory records or proposal/consent state failed exact verification.');
    // The source backup still contains the immutable original snapshot.
    rmSync(join(stage, 'memory-snapshot.json'));
    rebuildIndex(stage);
    validatePackagePayload(stage, readRegistry(stage, true));
    const completedFiles = listFiles(stage);
    if (!sameDirectory(parent, parentIdentity) || !sameDirectory(stage, stageIdentity)) throw new Error('Restore stage or parent changed before publication.');
    requireAbsent();
    // Exclusive directory creation is the portable no-clobber primitive.
    // Do not rename over the selected destination, even if it appears empty.
    mkdirSync(destination, { mode: 0o700 });
    const destinationIdentity = lstatSync(destination);
    const marker = join(destination, 'restore-incomplete.json');
    writeFileSync(marker, JSON.stringify({ version: 1, backupId: id, state: 'copying-verified-restore' }) + '\\n', { flag: 'wx', mode: 0o600 });
    const markerIdentity = lstatSync(marker);
    const assertOwned = () => {
      if (!sameDirectory(parent, parentIdentity) || !sameDirectory(stage, stageIdentity) || !sameDirectory(destination, destinationIdentity)) throw new Error('Restore directory ownership changed.');
    };
    // No replacement of any pre-existing file or directory. Registry last
    // and startup guard marker prevent normal registry/memory use until done.
    const publishBudget = { count: 0, bytes: 0 };
    const copyExclusive = (source: string, target: string): void => {
      assertOwned();
      const stat = lstatSync(source);
      if (stat.isSymbolicLink() || realpathSync(source) !== source) throw new Error('Restored stage path changed.');
      if (stat.isDirectory()) {
        mkdirSync(target, { mode: 0o700 });
        const identity = lstatSync(target);
        for (const entry of readdirSync(source)) {
          if (!sameDirectory(target, identity)) throw new Error('Restore target directory changed during copy.');
          copyExclusive(join(source, entry), join(target, entry));
        }
      } else {
        if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid restored stage file.');
        if (realpathSync(dirname(target)) !== dirname(target)) throw new Error('Restore target path changed.');
        copyBoundedFile(source, target, stat, publishBudget, payloadFileLimit(relative(destination, target).split(sep).join('/')));
      }
    };
    for (const entry of readdirSync(stage).filter(name => name !== 'registry.json')) copyExclusive(join(stage, entry), join(destination, entry));
    copyExclusive(join(stage, 'registry.json'), join(destination, 'registry.json'));
    assertOwned();
    const received = listFiles(destination).filter(file => file.path !== 'restore-incomplete.json');
    if (JSON.stringify(received) !== JSON.stringify(completedFiles)) throw new Error('Published isolated copy failed exact file verification; incomplete marker retained.');
    validatePackagePayload(destination, registry);
    // Verified stage index bytes were copied exactly, but the registry signature includes inode/device.
    // Bind the index to the destination while its incomplete marker still blocks normal startup.
    const indexPath = join(destination, 'index.sqlite');
    const stageSignature = registryRevision(stage);
    const signatureAtDestination = () => {
      const row = statSync(join(destination, 'registry.json'), { bigint: true });
      return `${row.dev}:${row.ino}:${row.size}:${row.mtimeNs}`;
    };
    const destinationSignature = signatureAtDestination();
    const index = new DatabaseSync(indexPath);
    try {
      index.exec('BEGIN IMMEDIATE');
      const saved = index.prepare("SELECT value FROM index_state WHERE key = 'registry_signature'").get() as { value: string } | undefined;
      const count = index.prepare('SELECT count(*) AS count FROM skills').get() as { count: number };
      const ftsCount = index.prepare('SELECT count(*) AS count FROM skill_search').get() as { count: number };
      const trusted = index.prepare('SELECT count(*) AS count FROM skills WHERE runtime_trusted != 0 OR instruction_loading != 0 OR runtime_eligible != 0').get() as { count: number };
      if (saved?.value !== stageSignature || Number(count.count) !== registry.skills.length || Number(ftsCount.count) !== registry.skills.length || Number(trusted.count) !== 0) throw new Error('Recovered index does not match the verified untrusted stage.');
      const changed = index.prepare("UPDATE index_state SET value = ? WHERE key = 'registry_signature' AND value = ?").run(destinationSignature, stageSignature);
      if (Number(changed.changes) !== 1) throw new Error('Recovered index signature could not be rebound.');
      index.exec('COMMIT');
    } catch (error) {
      try { index.exec('ROLLBACK'); } catch { /* Preserve original finalization failure and marker. */ }
      throw error;
    } finally { index.close(); }
    if (signatureAtDestination() !== destinationSignature) throw new Error('Recovered registry changed during index finalization.');
    const actualMarker = lstatSync(marker);
    if (!actualMarker.isFile() || actualMarker.isSymbolicLink() || actualMarker.ino !== markerIdentity.ino || actualMarker.dev !== markerIdentity.dev || actualMarker.nlink !== 1) throw new Error('Restore marker changed.');
    assertOwned();
    unlinkSync(marker);
    return {
      id: verified.manifest.id, target: destination,
      snapshotFilesVerified: verified.manifest.files.length,
      filesRestored: verified.manifest.files.filter(file => !['registry.json', 'memory-snapshot.json', 'approved-sources.json', 'approved-source-index.json', 'harness-verifications.json'].includes(file.path)).length,
      skills: registry.skills.length, capabilities: registry.capabilities.length,
      memories: recovered.memories.length, proposals: recovered.proposals.length, indexRebuilt: true,
      historicalApprovalsRestored: false, memoryConsentRestored: false, sourceApprovalsRestored: false,
      reapprovalRequired: registry.skills.length + registry.capabilities.length
    };
  } finally {
    // A failed publication leaves the new target (and any incomplete marker)
    // for explicit diagnosis; never recursively remove the requested target.
    // Only clean the unique own stage when its path and parent still match.
    if (sameDirectory(parent, parentIdentity) && sameDirectory(stage, stageIdentity)) rmSync(stage, { recursive: true, force: true });
    // No claim of race-proof same-user filesystem isolation.
  }
}

/** Listing is diagnostic only. A pre-journal stage can belong to a currently
 * running process, and the absence of a journal cannot prove it is abandoned.
 */
export function pruneOrphanStages(options: { apply?: boolean; home?: string } = {}): {
  applied: boolean;
  journalActive: boolean;
  orphanDirectories: string[];
  removedCount: number;
  reason: string;
} {
  if (options.apply) throw new Error('Automatic orphan pruning is disabled until a durable stage-owner lease can prove abandonment. No directories were removed.');
  const home = resolve(options.home ?? dataHome());
  const journalActive = existsSync(join(home, 'registry-transaction.json')) || existsSync(join(home, 'restore-transaction.json'));
  const txDir = join(home, 'transactions');
  const reason = 'Suspected stage directories only; ownership and abandonment are not established.';
  let stat: Stats;
  try { stat = lstatSync(txDir); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { applied: false, journalActive, orphanDirectories: [], removedCount: 0, reason };
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory() || realpathSync(txDir) !== txDir) throw new Error('Transaction stage root is not a canonical real directory.');
  if (journalActive) return { applied: false, journalActive: true, orphanDirectories: [], removedCount: 0, reason };
  const orphans = readdirSync(txDir, { withFileTypes: true })
    .filter(e => !e.isSymbolicLink() && e.isDirectory())
    .map(e => e.name)
    .sort();
  return { applied: false, journalActive: false, orphanDirectories: orphans, removedCount: 0, reason };
}

export function runMaintenance(home = dataHome()): { backup: ReturnType<typeof createLocalBackup> | null; validation: { valid: number; invalid: { id: string; reason: string }[] }; index: { rebuilt: boolean; skills: number } } {
  home = realpathSync(resolve(home));
  const registry = readRegistry(home);
  const invalid: { id: string; reason: string }[] = [];
  let valid = 0;
  for (const skill of registry.skills) {
    try {
      for (const file of skill.files) {
        const path = join(home, 'library', skill.id, skill.name, ...file.path.split('/'));
        const stat = lstatSync(path);
        if (stat.size !== file.size || file.size > maxBytes || readBoundedFile(path, stat, file.size) !== file.sha256) throw new Error('Package hash mismatch.');
      }
      valid++;
    } catch (error) { invalid.push({ id: skill.id, reason: error instanceof Error ? error.message : 'Package validation failed.' }); }
  }
  for (const capability of registry.capabilities) {
    try {
      for (const file of capability.files) {
        const path = join(home, 'library', 'capabilities', capability.id, capability.name, ...file.path.split('/'));
        const stat = lstatSync(path);
        if (stat.size !== file.size || file.size > maxBytes || readBoundedFile(path, stat, file.size) !== file.sha256) throw new Error('Package hash mismatch.');
      }
      valid++;
    } catch (error) { invalid.push({ id: capability.id, reason: error instanceof Error ? error.message : 'Package validation failed.' }); }
  }
  const rebuilt = invalid.length === 0;
  if (!rebuilt) return { backup: null, validation: { valid, invalid }, index: { rebuilt: false, skills: registry.skills.length } };
  const backup = createLocalBackup(home);
  rebuildIndex(home);
  return { backup, validation: { valid, invalid }, index: { rebuilt: true, skills: registry.skills.length } };
}
