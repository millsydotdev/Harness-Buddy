import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { exportMemoryStore, type MemorySnapshot } from './memory.js';
import { dataHome, readRegistry, rebuildIndex, registryRevision } from './store.js';
import type { Registry, SkillFile } from './types.js';

type BackupFile = { path: string; sha256: string; size: number };
type BackupManifest = { version: 1; id: string; createdAt: string; files: BackupFile[]; skills: number; capabilities: number; memories: number; proposals: number };
const maxFiles = 100_000;
const maxBytes = 2_000_000_000;
const maxSnapshots = 20;
const sidecars = ['approved-sources.json', 'approved-source-index.json', 'excluded-roots.txt', 'harness-verifications.json', 'feedback.sqlite'];
const snapshotsRoot = (home: string): string => join(home, 'backups', 'snapshots');
const validRelative = (path: string): boolean => !!path && !path.includes('\\') && !path.startsWith('/') && !path.split('/').some(part => !part || part === '.' || part === '..');
const sha256 = (value: Buffer | string): string => createHash('sha256').update(value).digest('hex');

function copyTree(source: string, target: string): void {
  const stat = lstatSync(source);
  if (stat.isSymbolicLink()) throw new Error(`Backup refuses symbolic links: ${source}`);
  if (stat.isDirectory()) {
    mkdirSync(target, { recursive: true, mode: 0o700 });
    for (const entry of readdirSync(source)) copyTree(join(source, entry), join(target, entry));
    return;
  }
  if (!stat.isFile()) throw new Error(`Backup refuses special files: ${source}`);
  mkdirSync(join(target, '..'), { recursive: true, mode: 0o700 });
  writeFileSync(target, readFileSync(source), { mode: Number(stat.mode) & 0o111 ? 0o700 : 0o600, flag: 'wx' });
}

function listFiles(root: string): BackupFile[] {
  const files: BackupFile[] = [];
  let totalBytes = 0;
  const visit = (path: string): void => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error(`Backup refuses symbolic links: ${path}`);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path)) visit(join(path, entry));
      return;
    }
    if (!stat.isFile()) throw new Error(`Backup refuses special files: ${path}`);
    const rel = relative(root, path).split(sep).join('/');
    const bytes = readFileSync(path);
    totalBytes += bytes.byteLength;
    if (!validRelative(rel) || files.length >= maxFiles || totalBytes > maxBytes) throw new Error('Backup exceeds its file-count or size limit.');
    files.push({ path: rel, sha256: sha256(bytes), size: bytes.byteLength });
  };
  visit(root);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

function verifyFiles(payload: string, files: BackupFile[]): void {
  if (files.length > maxFiles) throw new Error('Backup integrity check failed: too many files.');
  const expected = new Set<string>();
  let totalBytes = 0;
  for (const file of files) {
    if (!file || !validRelative(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0 || expected.has(file.path)) throw new Error('Backup integrity check failed: invalid manifest.');
    expected.add(file.path);
    const path = join(payload, ...file.path.split('/'));
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Backup integrity check failed: ${file.path}`);
    const bytes = readFileSync(path);
    totalBytes += bytes.byteLength;
    if (bytes.byteLength !== file.size || sha256(bytes) !== file.sha256 || totalBytes > maxBytes) throw new Error(`Backup integrity check failed: ${file.path}`);
  }
  const actual = listFiles(payload).map(file => file.path);
  if (actual.length !== expected.size || actual.some(path => !expected.has(path))) throw new Error('Backup integrity check failed: file set changed.');
}

function validatePackagePayload(payload: string, registry: Registry): void {
  const checkPackage = (base: string, id: string, name: string, files: SkillFile[], expectedHash: string, formatVersion?: 2): void => {
    const manifestHash = sha256([...files].sort((a, b) => a.path.localeCompare(b.path)).map(file => formatVersion === 2 ? `${file.path}\0${file.sha256}\0${file.size}\0${file.mode}\0${file.classification}` : `${file.path}\0${file.sha256}\0${file.size}`).join('\n'));
    if (manifestHash !== expectedHash) throw new Error(`Package manifest hash does not match its registry hash: ${id}`);
    for (const file of files) {
      if (!validRelative(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0) throw new Error(`Invalid package manifest in backup: ${id}`);
      const bytes = readFileSync(join(payload, 'library', base, id, name, ...file.path.split('/')));
      const path = join(payload, 'library', base, id, name, ...file.path.split('/'));
      const mode = lstatSync(path).mode & 0o111 ? 1 : 0;
      if (bytes.byteLength !== file.size || sha256(bytes) !== file.sha256 || (file.mode !== undefined && file.mode !== mode)) throw new Error(`Package integrity check failed in backup: ${id}/${file.path}`);
    }
  };
  for (const skill of registry.skills) checkPackage('', skill.id, skill.name, skill.files, skill.sha256, skill.packageFormatVersion);
  for (const capability of registry.capabilities) checkPackage('capabilities', capability.id, capability.name, capability.files, capability.sha256,capability.packageFormatVersion);
}

function readManifest(home: string, id: string): { path: string; payload: string; manifest: BackupManifest } {
  if (!/^backup-[0-9]+-[a-f0-9]{8}$/.test(id)) throw new Error('Invalid backup ID.');
  const path = join(snapshotsRoot(home), id);
  const directory = lstatSync(path);
  const manifestFile = join(path, 'manifest.json');
  const file = lstatSync(manifestFile);
  if (!directory.isDirectory() || directory.isSymbolicLink() || !file.isFile() || file.isSymbolicLink()) throw new Error('Backup integrity check failed: invalid snapshot path.');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as BackupManifest;
  if (manifest.version !== 1 || manifest.id !== id || !Array.isArray(manifest.files)) throw new Error('Backup integrity check failed: invalid manifest.');
  const payload = join(path, 'payload');
  verifyFiles(payload, manifest.files);
  const registry = readRegistry(payload);
  validatePackagePayload(payload, registry);
  const memory = JSON.parse(readFileSync(join(payload, 'memory-snapshot.json'), 'utf8')) as MemorySnapshot;
  if (!Array.isArray(memory.memories) || !Array.isArray(memory.proposals) || memory.memories.length !== manifest.memories || memory.proposals.length !== manifest.proposals) throw new Error('Backup integrity check failed: memory snapshot.');
  return { path, payload, manifest };
}

function copyState(home: string, payload: string): { registry: Registry; memory: MemorySnapshot } {
  mkdirSync(payload, { recursive: true, mode: 0o700 });
  const registryPath = join(home, 'registry.json');
  if (!existsSync(registryPath)) throw new Error('Cannot back up before the local registry is initialized.');
  copyTree(registryPath, join(payload, 'registry.json'));
  const library = join(home, 'library');
  if (existsSync(library)) copyTree(library, join(payload, 'library'));
  else mkdirSync(join(payload, 'library'), { mode: 0o700 });
  for (const name of sidecars) if (existsSync(join(home, name))) copyTree(join(home, name), join(payload, name));
  const memory = exportMemoryStore(home);
  writeFileSync(join(payload, 'memory-snapshot.json'), `${JSON.stringify(memory)}\n`, { mode: 0o600, flag: 'wx' });
  return { registry: readRegistry(payload), memory };
}

export function createLocalBackup(home = dataHome()): { id: string; path: string; manifestPath: string; files: number; bytes: number; skills: number; capabilities: number; memories: number; proposals: number } {
  home = resolve(home);
  const root = snapshotsRoot(home);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const id = `backup-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const staging = join(root, `.${id}.tmp`);
  const finalPath = join(root, id);
  const revision = registryRevision(home);
  try {
    mkdirSync(join(staging, 'payload'), { recursive: true, mode: 0o700 });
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
          rmSync(staging, { recursive: true, force: true });
          return { id: existing.id, path: join(root, existing.id), manifestPath: join(root, existing.id, 'manifest.json'), files: existing.files.length, bytes: existing.files.reduce((sum, file) => sum + file.size, 0), skills: existing.skills, capabilities: existing.capabilities, memories: existing.memories, proposals: existing.proposals };
        }
      } catch { /* Keep damaged backups visible and create a fresh verified snapshot. */ }
    }
    if (listLocalBackups(home).length >= maxSnapshots) throw new Error(`Backup limit of ${maxSnapshots} reached; remove an old snapshot after preserving it elsewhere.`);
    writeFileSync(join(staging, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(staging, finalPath);
    return { id, path: finalPath, manifestPath: join(finalPath, 'manifest.json'), files: files.length, bytes, skills: manifest.skills, capabilities: manifest.capabilities, memories: manifest.memories, proposals: manifest.proposals };
  } catch (error) { rmSync(staging, { recursive: true, force: true }); throw error; }
}

export function listLocalBackups(home = dataHome()): BackupManifest[] {
  const root = snapshotsRoot(home);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^backup-[0-9]+-[a-f0-9]{8}$/.test(entry.name)).map(entry => {
    try { return JSON.parse(readFileSync(join(root, entry.name, 'manifest.json'), 'utf8')) as BackupManifest; }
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

/**
 * Staged, journaled in-place backup restore with automatic pre-restore safety snapshot and rollback.
 * Requires explicit `--confirm-backup <id>` matching the verified backup ID and refuses if a registry
 * transaction journal is currently active.
 */
export function restoreLocalBackupInPlace(
  id: string,
  options: { confirmBackupId: string; home?: string }
): {
  id: string;
  safetyBackupId: string;
  filesRestored: number;
  skills: number;
  capabilities: number;
  indexRebuilt: boolean;
} {
  const home = resolve(options.home ?? dataHome());
  if (options.confirmBackupId.trim() !== id.trim()) {
    throw new Error(`Confirmation backup ID mismatch: pass --confirm-backup ${id} to confirm in-place restore.`);
  }
  if (existsSync(join(home, 'registry-transaction.json'))) {
    throw new Error('Cannot run in-place restore while an active registry transaction journal exists.');
  }
  const verified = readManifest(home, id);
  const safetyBackup = createLocalBackup(home);
  const journalPath = join(home, 'restore-transaction.json');
  const stageDir = join(home, 'transactions', `restore-stage-${Date.now()}`);
  mkdirSync(stageDir, { recursive: true, mode: 0o700 });

  const restoreEntries = readdirSync(verified.payload);
  try {
    // 1. Stage all backup payload entries first and verify every hash before touching live state.
    for (const entry of restoreEntries) {
      copyTree(join(verified.payload, entry), join(stageDir, entry));
    }
    for (const file of verified.manifest.files) {
      const stagedPath = join(stageDir, ...file.path.split('/'));
      const bytes = readFileSync(stagedPath);
      if (bytes.byteLength !== file.size || sha256(bytes) !== file.sha256) {
        throw new Error(`Staged restore file failed SHA-256 verification: ${file.path}`);
      }
    }

    // 2. Write crash-recovery restore journal referencing the safety backup.
    writeFileSync(journalPath, `${JSON.stringify({
      version: 1,
      backupId: verified.manifest.id,
      safetyBackupId: safetyBackup.id,
      startedAt: new Date().toISOString(),
      entries: restoreEntries
    }, null, 2)}\n`, { mode: 0o600 });

    // 3. Replace live data files/directories from verified stage.
    for (const entry of restoreEntries) {
      const liveDest = join(home, entry);
      if (existsSync(liveDest)) rmSync(liveDest, { recursive: true, force: true });
      copyTree(join(stageDir, entry), liveDest);
    }

    // 4. Verify live restored files match manifest and rebuild SQLite FTS index.
    for (const file of verified.manifest.files) {
      const livePath = join(home, ...file.path.split('/'));
      const bytes = readFileSync(livePath);
      if (bytes.byteLength !== file.size || sha256(bytes) !== file.sha256) {
        throw new Error(`Post-restore verification failed: ${file.path}`);
      }
    }
    rebuildIndex(home);
    rmSync(journalPath, { force: true });
    return {
      id: verified.manifest.id,
      safetyBackupId: safetyBackup.id,
      filesRestored: verified.manifest.files.length,
      skills: verified.manifest.skills,
      capabilities: verified.manifest.capabilities,
      indexRebuilt: true
    };
  } catch (err) {
    // Automatic rollback from safety backup if anything failed during live swap.
    try {
      const safety = readManifest(home, safetyBackup.id);
      for (const entry of readdirSync(safety.payload)) {
        const liveDest = join(home, entry);
        if (existsSync(liveDest)) rmSync(liveDest, { recursive: true, force: true });
        copyTree(join(safety.payload, entry), liveDest);
      }
      rebuildIndex(home);
      rmSync(journalPath, { force: true });
    } catch { /* leave restore-transaction.json in place for manual recovery */ }
    throw err;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

/**
 * Safely restores a verified backup snapshot into a brand-new or empty isolated directory without
 * mutating the live data home. Rebuilds the SQLite FTS index inside the restored isolated home.
 */
export function restoreLocalBackupToDirectory(
  id: string,
  targetDir: string,
  home = dataHome()
): { id: string; target: string; filesRestored: number; skills: number; capabilities: number; indexRebuilt: boolean } {
  const verified = readManifest(home, id);
  const destination = resolve(targetDir);
  if (destination === resolve(home) || destination.startsWith(`${resolve(home)}${sep}`)) {
    throw new Error('Isolated backup restore target cannot be inside the live data home.');
  }
  if (existsSync(destination)) {
    const stat = lstatSync(destination);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Restore target must be a real directory.');
    if (readdirSync(destination).length > 0) throw new Error('Restore target directory must be empty.');
  } else {
    mkdirSync(destination, { recursive: true, mode: 0o700 });
  }
  for (const entry of readdirSync(verified.payload)) {
    copyTree(join(verified.payload, entry), join(destination, entry));
  }
  rebuildIndex(destination);
  return {
    id: verified.manifest.id,
    target: destination,
    filesRestored: verified.manifest.files.length,
    skills: verified.manifest.skills,
    capabilities: verified.manifest.capabilities,
    indexRebuilt: true
  };
}

/**
 * Safe orphan-stage garbage collection for leftover pre-journal directories under `<home>/transactions/`.
 * Refuses cleanup if an active registry transaction journal exists.
 */
export function pruneOrphanStages(options: { apply?: boolean; home?: string } = {}): {
  applied: boolean;
  journalActive: boolean;
  orphanDirectories: string[];
  removedCount: number;
} {
  const home = resolve(options.home ?? dataHome());
  const journalActive = existsSync(join(home, 'registry-transaction.json'));
  const txDir = join(home, 'transactions');
  if (!existsSync(txDir)) return { applied: Boolean(options.apply), journalActive, orphanDirectories: [], removedCount: 0 };
  if (journalActive) {
    return { applied: false, journalActive: true, orphanDirectories: [], removedCount: 0 };
  }
  const orphans = readdirSync(txDir, { withFileTypes: true })
    .filter(e => !e.isSymbolicLink() && e.isDirectory())
    .map(e => e.name)
    .sort();
  let removedCount = 0;
  if (options.apply) {
    for (const name of orphans) {
      rmSync(join(txDir, name), { recursive: true, force: true });
      removedCount++;
    }
  }
  return { applied: Boolean(options.apply), journalActive: false, orphanDirectories: orphans, removedCount };
}

export function runMaintenance(home = dataHome()): { backup: ReturnType<typeof createLocalBackup> | null; validation: { valid: number; invalid: { id: string; reason: string }[] }; index: { rebuilt: boolean; skills: number } } {
  const registry = readRegistry(home);
  const invalid: { id: string; reason: string }[] = [];
  let valid = 0;
  for (const skill of registry.skills) {
    try {
      for (const file of skill.files) {
        const path = join(home, 'library', skill.id, skill.name, ...file.path.split('/'));
        const bytes = readFileSync(path);
        if (bytes.byteLength !== file.size || sha256(bytes) !== file.sha256) throw new Error('Package hash mismatch.');
      }
      valid++;
    } catch (error) { invalid.push({ id: skill.id, reason: error instanceof Error ? error.message : 'Package validation failed.' }); }
  }
  for (const capability of registry.capabilities) {
    try {
      for (const file of capability.files) {
        const path = join(home, 'library', 'capabilities', capability.id, capability.name, ...file.path.split('/'));
        const bytes = readFileSync(path);
        if (bytes.byteLength !== file.size || sha256(bytes) !== file.sha256) throw new Error('Package hash mismatch.');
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
