import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { ensureWindowsPrivateDirectory,ensureWindowsPrivateFile,verifyWindowsPrivateFile,windowsPrivateAcls,windowsTelemetryReservation,writePrivateNewFile } from './windows_acl.js';
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { REVIEWED_RULE_REFERENCE_MARKER,hasReviewedRuleReferenceMarker,assertReviewedRuleReferenceRecord,capabilityNativeEntrypointsHash } from './types.js';
import { assertReviewedStandaloneRuleAdmission } from './reviewed_candidate_intake.js';
import type { CapabilityKind, Registry, SkillPermissions, SkillRecord, TrustPolicy } from './types.js';
import { normalizeRegistry, logicalPackageId, canonicalSource, validPackageProvenance, normalizeSemVer } from './packages.js';
import { runtimeEligibility, validPackageLifecycle } from './lifecycle-state.js';
import { RetrievalError } from './retrieval_errors.js';
import type { ReceiptDelivery } from './skill_sessions.js';

const capabilityKinds: CapabilityKind[] = ['rule', 'workflow', 'tool', 'mcp', 'lsp', 'prompt-command', 'shell-command', 'agent', 'subagent', 'plugin', 'hook'];
const registrySnapshots = new WeakMap<Registry, { home: string; revision: string | null }>();
const transactionFile = (home: string): string => join(home, 'registry-transaction.json');
const publishingHomes = new Set<string>();
export type PackageOperation = { kind: 'add'; staged: string; target: string } | { kind: 'replace'; staged: string; target: string; rollback: string } | { kind: 'remove'; target: string; rollback: string; allowUntrustedCorrupt?: true };

function transactionFault(point: string): void {
  if (process.env.HARNESS_BUDDY_TESTING !== '1') return;
  if (process.env.HARNESS_BUDDY_TEST_PAUSE_AT === point) {
    const delay = Number(process.env.HARNESS_BUDDY_TEST_DELAY_MS ?? 0);
    if (Number.isSafeInteger(delay) && delay > 0 && delay <= 5_000) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
  }
  if (process.env.HARNESS_BUDDY_TEST_FAULT !== point) return;
  if (process.env.HARNESS_BUDDY_TEST_FAULT_MODE === 'kill') {
    // Synchronous test-only evidence: distinguish reaching the requested
    // transaction boundary from an unrelated exit with the same status on Win32.
    writeSync(2, `HB_TEST_HARD_TERMINATION:${point}\n`);
    process.kill(process.pid, 'SIGKILL');
  }
  throw new Error(`Injected transaction fault at ${point}.`);
}

function operationPath(home: string, id: string, path: string, root: 'transactions' | 'library'): string {
  const parts = path.split('/');
  const valid = !path.includes('\\') && parts.every(part => !!part && part !== '.' && part !== '..') && path.length <= 2048 && parts[0] === root && (root !== 'transactions' || (parts[1] === id && parts.length >= 4)) && (root !== 'library' || parts.length === (parts[1] === 'capabilities' ? 4 : 3));
  if (!valid) throw new Error('Invalid package transaction path.');
  if (root === 'library') {
    const packageId = parts[parts[1] === 'capabilities' ? 2 : 1]!;
    const name = parts.at(-1)!;
    if (!/^[a-z0-9-]+--[a-f0-9]{16}$/.test(packageId) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new Error('Invalid package transaction target identity.');
  }
  const absolute = join(home, ...parts);
  if (relative(home, absolute).startsWith(`..${sep}`)) throw new Error('Package transaction path escapes the private data home.');
  return absolute;
}

function movePath(source: string, destination: string): void {
  mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
  renameSync(source, destination);
  syncDirectory(dirname(source));
  syncDirectory(dirname(destination));
}

function validateParents(home: string, path: string): void {
  let current = home;
  for (const part of relative(home, path).split(sep).slice(0, -1)) {
    current = join(current, part);
    try { if (lstatSync(current).isSymbolicLink()) throw new Error('Package transaction path crosses a symbolic link.'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; else break; }
  }
}

function validateOperations(home: string, id: string, operations: PackageOperation[]): void {
  if (!Array.isArray(operations) || operations.length > 20_000) throw new Error('Invalid package transaction operation list.');
  const targets = new Set<string>();
  const ownedPaths = new Set<string>();
  const treeBudget = { entries: 0 };
  for (const operation of operations) {
    if (!operation || !['add', 'replace', 'remove'].includes(operation.kind)) throw new Error('Invalid package transaction operation.');
    if ('allowUntrustedCorrupt' in operation && (operation.kind !== 'remove' || operation.allowUntrustedCorrupt !== true)) throw new Error('Invalid untrusted package removal flag.');
    const target = operationPath(home, id, operation.target, 'library');
    if (targets.has(operation.target)) throw new Error('Package transaction contains duplicate targets.');
    targets.add(operation.target);
    if ('staged' in operation) {
      operationPath(home, id, operation.staged, 'transactions');
      if (operation.staged.split('/')[2] === 'rollback' || operation.kind === 'replace' && operation.staged.split('/')[2] !== 'staged' || ownedPaths.has(operation.staged)) throw new Error('Invalid or duplicate package staging path.');
      ownedPaths.add(operation.staged);
    }
    if ('rollback' in operation) {
      operationPath(home, id, operation.rollback, 'transactions');
      if (operation.rollback.split('/')[2] !== 'rollback' || ownedPaths.has(operation.rollback)) throw new Error('Invalid or duplicate package rollback path.');
      ownedPaths.add(operation.rollback);
    }
    if (operation.kind === 'add' && (!('staged' in operation) || 'rollback' in operation) || operation.kind === 'replace' && (!('staged' in operation) || !('rollback' in operation)) || operation.kind === 'remove' && ('staged' in operation || !('rollback' in operation))) throw new Error('Package transaction operation has invalid paths.');
    const paths = [target, ...('staged' in operation ? [operationPath(home, id, operation.staged, 'transactions')] : []), ...('rollback' in operation ? [operationPath(home, id, operation.rollback, 'transactions')] : [])];
    for (const path of paths) validateParents(home, path);
    for (const path of paths) {
      if (existsSync(path)) {
        const stat = lstatSync(path);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Package transaction path is not a real directory.');
        syncTree(path, treeBudget);
      }
    }
  }
}

function packageRecord(registry: Registry, target: string): SkillRecord | Registry['capabilities'][number] | undefined {
  const parts = target.split('/');
  const capability = parts[1] === 'capabilities';
  const id = parts[capability ? 2 : 1];
  const name = parts[capability ? 3 : 2];
  return (capability ? registry.capabilities : registry.skills).find(record => record.id === id && record.name === name);
}

function validatePackageTree(path: string, record: SkillRecord | Registry['capabilities'][number]): void {
  for (const file of record.files) {
    if (!file || typeof file.path !== 'string' || file.path.includes('\\') || file.path.startsWith('/') || file.path.split('/').some(part => !part || part === '.' || part === '..') || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0 || (file.mode !== undefined && ![0, 1].includes(file.mode))) throw new Error(`Invalid package file metadata in transaction: ${record.id}`);
  }
  const files = new Map<string, Buffer>();
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const target = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error('Package transaction tree contains a symbolic link.');
      if (entry.isDirectory()) visit(target);
      else if (entry.isFile()) files.set(relative(path, target).split(sep).join('/'), readFileSync(target));
      else throw new Error('Package transaction tree contains a special file.');
    }
  };
  visit(path);
  if (files.size !== record.files.length) throw new Error(`Package transaction content does not match registry metadata: ${record.id}`);
  for (const file of record.files) {
    const bytes = files.get(file.path);
    if (!bytes || bytes.byteLength !== file.size || createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new Error(`Package transaction file failed registry verification: ${record.id}/${file.path}`);
    if (file.mode !== undefined && Number((statSync(join(path, ...file.path.split('/'))).mode & 0o111) !== 0) !== file.mode) throw new Error(`Package transaction mode failed registry verification: ${record.id}/${file.path}`);
  }
  const digest = createHash('sha256').update([...record.files].sort((a, b) => a.path.localeCompare(b.path)).map(file => 'packageFormatVersion' in record && record.packageFormatVersion === 2
    ? `${file.path}\0${file.sha256}\0${file.size}\0${file.mode}\0${file.classification}`
    : `${file.path}\0${file.sha256}\0${file.size}`).join('\n')).digest('hex');
  if (digest !== record.sha256) throw new Error(`Package transaction tree hash does not match registry metadata: ${record.id}`);
}

function validateOperationContents(home: string, id: string, operations: PackageOperation[], beforeText: string | null, afterText: string, finalized = false): void {
  const before = beforeText === null ? undefined : JSON.parse(beforeText) as Registry;
  const after = JSON.parse(afterText) as Registry;
  for (const operation of operations) {
    const target = operationPath(home, id, operation.target, 'library');
    const original = before ? packageRecord(before, operation.target) : undefined;
    const next = packageRecord(after, operation.target);
    const staged = 'staged' in operation ? operationPath(home, id, operation.staged, 'transactions') : undefined;
    const rollback = 'rollback' in operation ? operationPath(home, id, operation.rollback, 'transactions') : undefined;
    if (operation.kind === 'add') {
      if (original || !next) throw new Error(`Package addition does not match registry snapshots: ${operation.target}`);
      const content = staged && existsSync(staged) ? staged : target;
      if (!existsSync(content)) throw new Error(`Package addition has no verified tree: ${operation.target}`);
      validatePackageTree(content, next);
    } else if (operation.kind === 'replace') {
      if (!original || !next || original.sha256 !== next.sha256 || original.id !== next.id) throw new Error(`Package replacement changes immutable identity: ${operation.target}`);
      const content = staged && existsSync(staged) ? staged : target;
      if (!existsSync(content)) throw new Error(`Package replacement has no verified replacement tree: ${operation.target}`);
      validatePackageTree(content, next);
    } else {
      if (!original || next) throw new Error(`Package removal does not match registry snapshots: ${operation.target}`);
      if (operation.allowUntrustedCorrupt && original.runtimeTrust !== 'untrusted') throw new Error('Only untrusted package trees may be removed without content verification.');
      if (finalized && !existsSync(target)) continue;
      const content = target && existsSync(target) ? target : rollback;
      if (!content || !existsSync(content)) throw new Error(`Package removal has no verifiable original tree: ${operation.target}`);
      if (!operation.allowUntrustedCorrupt) validatePackageTree(content, original);
    }
  }
}

function reconcileOperations(home: string, operations: PackageOperation[], commit: boolean): void {
  for (const operation of operations) {
    const target = operationPath(home, 'transaction-placeholder', operation.target, 'library');
    const staged = 'staged' in operation ? operationPath(home, operation.staged.split('/')[1]!, operation.staged, 'transactions') : undefined;
    const rollback = 'rollback' in operation ? operationPath(home, operation.rollback.split('/')[1]!, operation.rollback, 'transactions') : undefined;
    if (operation.kind === 'add') {
      if (commit) {
        if (staged && existsSync(staged) && !existsSync(target)) { movePath(staged, target); transactionFault('after-package-published'); }
        if (!existsSync(target) || (staged && existsSync(staged))) throw new Error('Cannot safely complete package addition; transaction paths conflict.');
      } else if (staged && !existsSync(staged) && existsSync(target)) movePath(target, staged);
      else if (staged && existsSync(staged) && existsSync(target)) throw new Error('Cannot safely roll back package addition; target is occupied.');
      else if (staged && !existsSync(staged) && !existsSync(target)) throw new Error('Cannot safely roll back package addition; both staged and target trees are missing.');
    } else if (operation.kind === 'replace') {
      if (!staged || !rollback) throw new Error('Invalid package replacement operation.');
      if (commit) {
        if (existsSync(staged) && existsSync(target) && !existsSync(rollback)) { movePath(target, rollback); transactionFault('after-original-moved'); }
        if (existsSync(staged) && !existsSync(target)) { movePath(staged, target); transactionFault('after-package-published'); }
        if (!existsSync(target) || existsSync(staged)) throw new Error('Cannot safely complete package replacement; transaction paths conflict.');
      } else {
        if (existsSync(rollback) && existsSync(target) && !existsSync(staged)) movePath(target, staged);
        if (existsSync(rollback) && !existsSync(target)) movePath(rollback, target);
        if (!existsSync(target) || (!existsSync(rollback) && !existsSync(staged))) throw new Error('Cannot safely roll back package replacement; original tree is missing.');
      }
    } else {
      if (!rollback) throw new Error('Invalid package removal operation.');
      if (commit) {
        if (existsSync(target) && !existsSync(rollback)) { movePath(target, rollback); transactionFault('after-original-moved'); }
        if (existsSync(target) || !existsSync(rollback)) throw new Error('Cannot safely complete package removal; transaction paths conflict.');
      } else {
        if (existsSync(rollback) && !existsSync(target)) movePath(rollback, target);
        if (!existsSync(target)) throw new Error('Cannot safely roll back package removal; original tree is missing.');
      }
    }
  }
}

function syncFile(path: string): void { const fd = openSync(path, 'r+'); try { fsyncSync(fd); } finally { closeSync(fd); } }
function syncDirectory(path: string): void { try { const fd = openSync(path, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } } catch { /* Directory fsync is not supported on every platform. */ } }
function syncAncestors(path: string, stop: string): void { let current = path; while (current === stop || !relative(stop, current).startsWith(`..${sep}`)) { syncDirectory(current); if (current === stop) break; current = dirname(current); } }
function syncTree(path: string, budget = { entries: 0 }): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error('Staged package contains a symbolic link.');
  if (stat.isDirectory()) {
    if (++budget.entries > 50_000) throw new Error('Staged package transaction exceeds its directory-entry limit.');
    for (const name of readdirSync(path)) syncTree(join(path, name), budget);
    syncDirectory(path);
  } else if (stat.isFile()) { if (++budget.entries > 50_000) throw new Error('Staged package transaction exceeds its directory-entry limit.'); syncFile(path); }
  else throw new Error('Staged package transaction contains a special file.');
}

function assertWindowsRegistryAuthority(home:string):void{
  if(process.platform!=='win32')return;
  const files=['registry.json','registry-transaction.json','registry-lock.sqlite','registry-lock.sqlite-wal','registry-lock.sqlite-shm','registry-lock.sqlite-journal'];
  windowsPrivateAcls([{path:home,kind:'directory',children:true,optional:true},...files.map(name=>({path:join(home,name),kind:'file' as const,optional:true}))]);
}
function openPrivateStoreDb(path:string,options?:{readOnly?:boolean}):DatabaseSync{
  if(process.platform==='win32'){
    const sidecars=['-wal','-shm','-journal'].map(suffix=>({path:path+suffix,kind:'file' as const,optional:true}));
    // Read-only: every target is checked together before opening SQLite;
    // sidecars still get a fresh final admission. Writable: keep the
    // pre-create sidecar/parent gate, then freshly inspect the database
    // and the sidecars together after exclusive empty-file preparation.
    if(options?.readOnly){
      windowsPrivateAcls([{path:dirname(path),kind:'directory',children:true},...sidecars,{path,kind:'file'}]);
      windowsPrivateAcls(sidecars);
    }else{
      windowsPrivateAcls([{path:dirname(path),kind:'directory',children:true,optional:true},...sidecars]);
      ensureWindowsPrivateFile(path,sidecars);
    }
  }
  return options===undefined?new DatabaseSync(path):new DatabaseSync(path,options);
}
// SQLite serializes cooperating registry writers and recovers its lock on
// process exit. Each Windows authority worker is itself bounded to 15s;
// one ordinary publication invokes several of them while holding the lock.
// A 5s busy slice is not evidence that the caller's snapshot is stale.
// Keep a finite overall contention budget; never retry a transaction body.
const REGISTRY_LOCK_SLICE_MS = 5_000;
const REGISTRY_LOCK_BUDGET_MS = 30_000;
function beginRegistryWriteLock(lock: DatabaseSync, purpose: 'Registry'|'Telemetry' = 'Registry'): void {
  const deadline = performance.now() + REGISTRY_LOCK_BUDGET_MS;
  let observed = false;
  for (;;) {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw new Error(`${purpose} is busy with another operation; retry after it completes.`);
    lock.exec(`PRAGMA busy_timeout = ${Math.min(REGISTRY_LOCK_SLICE_MS, remaining)};`);
    try { lock.exec('BEGIN IMMEDIATE;'); return; }
    catch (error) {
      const sqlite = error as {code?:string;errcode?:number};
      // Do not retry an I/O, permission, schema, or unrelated SQLite failure.
      if (sqlite?.code !== 'ERR_SQLITE_ERROR' || sqlite.errcode !== 5) throw error;
      if (!observed) {
        observed = true;
        if (process.env.HARNESS_BUDDY_TESTING === '1' && process.env.HARNESS_BUDDY_TEST_REGISTRY_LOCK_OBSERVE === '1')
          writeSync(2, purpose==='Registry'?'HB_TEST_REGISTRY_LOCK_BUSY\n':'HB_TEST_TELEMETRY_LOCK_BUSY\n');
      }
      const pause = Math.min(25, Math.max(0, deadline - performance.now()));
      if (pause > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause);
    }
  }
}

function recoverRegistryTransaction(home: string): void {
  if (publishingHomes.has(home)) return;
  const journal = transactionFile(home);
  if (!existsSync(journal)) return;
  const lock = openPrivateStoreDb(join(home, 'registry-lock.sqlite'));
  let committed = false;
  try {
    beginRegistryWriteLock(lock);
    assertWindowsRegistryAuthority(home);
    assertNoIncompleteRestore(home);
    if (!existsSync(journal)) { lock.exec('COMMIT;'); committed = true; return; }
    if (statSync(journal).size > 34 * 1024 * 1024) throw new Error('Registry transaction journal exceeds its 34 MiB limit.');
    const entry = JSON.parse(readFileSync(journal, 'utf8')) as { id: string; expectedRevision?: string | null; before: string | null; after: string; state?: 'prepared' | 'committing' | 'reconciled'; operations?: PackageOperation[]; moves?: { staged: string; target: string }[] };
    if (!entry || !/^transaction-[a-f0-9-]{36}$/.test(entry.id) || typeof entry.after !== 'string' || (entry.before !== null && typeof entry.before !== 'string') || Buffer.byteLength(entry.after) > 16 * 1024 * 1024 || (entry.before !== null && Buffer.byteLength(entry.before) > 16 * 1024 * 1024) || (entry.expectedRevision !== undefined && entry.expectedRevision !== null && (typeof entry.expectedRevision !== 'string' || entry.expectedRevision.length > 256)) || (entry.state !== undefined && !['prepared', 'committing', 'reconciled'].includes(entry.state)) || !Array.isArray(entry.operations ?? entry.moves ?? []) || (entry.operations ?? entry.moves ?? []).length > 20_000) throw new Error('Invalid registry transaction journal.');
    const operations: PackageOperation[] = entry.operations ?? (entry.moves ?? []).map(move => ({ kind: 'add' as const, staged: move.staged, target: move.target }));
    validateOperations(home, entry.id, operations);
    const target = join(home, 'registry.json');
    const current = existsSync(target) ? readFileSync(target, 'utf8') : null;
    if (current !== entry.after && current !== entry.before) throw new Error('Registry transaction encountered an unrelated registry revision; recovery stopped.');
    validateOperationContents(home, entry.id, operations, entry.before, entry.after, entry.state === 'reconciled');
    transactionFault('during-restart-recovery');
    const commitDecision = entry.state ? entry.state !== 'prepared' : current === entry.after;
    const selected = commitDecision ? entry.after : entry.before;
    if (entry.state === 'reconciled') {
      for (const operation of operations) {
        const targetPath = operationPath(home, entry.id, operation.target, 'library');
        if ((operation.kind === 'remove') === existsSync(targetPath)) throw new Error('Reconciled package transaction does not match its recorded outcome.');
      }
    } else if (entry.state !== 'prepared') reconcileOperations(home, operations, commitDecision);
    const temporary = `${target}.${process.pid}.${randomUUID()}.recovery.tmp`;
    if (selected === null) rmSync(target, { force: true });
    else if (current !== selected) { writePrivateNewFile(temporary,selected); syncFile(temporary); renameSync(temporary,target); verifyWindowsPrivateFile(target); syncDirectory(home); }
    if (selected !== null) {
      publishingHomes.add(home);
      transactionFault('before-index-reconciliation');
      try { rebuildIndex(home); } finally { publishingHomes.delete(home); }
    }
    transactionFault('before-transaction-cleanup');
    rmSync(join(home, 'transactions', entry.id), { recursive: true, force: true });
    syncDirectory(join(home, 'transactions'));
    rmSync(journal, { force: true });
    syncDirectory(home);
    lock.exec('COMMIT;'); committed = true;
  } finally { if (!committed) { try { lock.exec('ROLLBACK;'); } catch { /* Preserve recovery failure. */ } } lock.close(); }
}

function validTrustPreferences(policy: TrustPolicy): boolean {
  const validId = (id: unknown): boolean => typeof id === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id);
  if (policy.preferredSkills !== undefined && (!Array.isArray(policy.preferredSkills) || !policy.preferredSkills.every(validId))) return false;
  return policy.preferredPacks === undefined || (!!policy.preferredPacks && typeof policy.preferredPacks === 'object' && !Array.isArray(policy.preferredPacks) && Object.entries(policy.preferredPacks).every(([name, ids]) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) && Array.isArray(ids) && ids.every(validId)));
}

export const dataHome = (): string => process.env.HARNESS_BUDDY_HOME ?? (process.platform==='win32'
  ?join(process.env.LOCALAPPDATA&&isAbsolute(process.env.LOCALAPPDATA)?process.env.LOCALAPPDATA:homedir(),'HarnessBuddy')
  :join(process.env.HOME??'.','.local','share','harness-buddy'));

export function estimateTokens(text: string): number {
  // shortcut: UTF-8/code-point ratio is approximate, use a host tokenizer if one is later made available locally.
  let unicode = 0;
  let codePoints = 0;
  for (const character of text) {
    codePoints++;
    if (character.codePointAt(0)! > 0x7f) unicode++;
  }
  const ascii = codePoints - unicode;
  return Math.ceil(Math.max(Buffer.byteLength(text, 'utf8') / 4, unicode + ascii / 4));
}

type CachedRegistrySnapshot = { ino: number; size: number; mtimeMs: number; ctimeMs: number; registry: Registry };
const readOnlyRegistryCache = new Map<string, CachedRegistrySnapshot>();

export function invalidateRegistryReadCache(home?: string): void {
  if (home) readOnlyRegistryCache.delete(home);
  else readOnlyRegistryCache.clear();
}

/** A fresh isolated restore is not a usable data home until its exact copy completes. */
export function assertNoIncompleteRestore(home: string): void {
  try { lstatSync(join(home, 'restore-incomplete.json')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  throw new Error('Incomplete isolated restore; this data home is not ready for use.');
}

export function readRegistryReadOnly(home = dataHome()): Registry {
  assertWindowsRegistryAuthority(home);
  assertNoIncompleteRestore(home);
  const registryPath = join(home, 'registry.json');
  if (!existsSync(transactionFile(home))) {
    try {
      const stat = statSync(registryPath);
      const cached = readOnlyRegistryCache.get(home);
      if (cached && cached.ino === stat.ino && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs && cached.ctimeMs === stat.ctimeMs) {
        return cached.registry;
      }
      const registry = readRegistry(home);
      const after = statSync(registryPath);
      if (after.ino === stat.ino && after.size === stat.size && after.mtimeMs === stat.mtimeMs && after.ctimeMs === stat.ctimeMs) {
        readOnlyRegistryCache.set(home, { ino: after.ino, size: after.size, mtimeMs: after.mtimeMs, ctimeMs: after.ctimeMs, registry });
      }
      return registry;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return readRegistry(home);
      throw error;
    }
  }
  readOnlyRegistryCache.delete(home);
  return readRegistry(home);
}

export function readRegistry(home = dataHome(), refuseRecovery = false): Registry {
  assertWindowsRegistryAuthority(home);
  assertNoIncompleteRestore(home);
  const assertNoPending = (): void => {
    if (!refuseRecovery) return;
    try { lstatSync(transactionFile(home)); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    throw new Error('Registry has pending recovery; explicit recovery is required before reviewed intake.');
  };
  assertNoPending();
  const registryPath = join(home, 'registry.json');
  const unsupportedSchema = (): Error => new RetrievalError('UNSUPPORTED_SCHEMA', 'Unsupported skill registry version. Run `harness-buddy compatibility --json` and upgrade Harness Buddy before accessing this registry; stored data was not changed.');
  const assertVersion = (serialized: string | null | undefined): void => {
    if (serialized == null) return;
    try {
      const value = JSON.parse(serialized) as { version?: unknown };
      if (Number.isSafeInteger(value?.version) && ![1, 2, 3, 4].includes(value.version as number)) throw unsupportedSchema();
    } catch (error) { if (error instanceof Error && /Unsupported skill registry version/.test(error.message)) throw error; }
  };
  if (!refuseRecovery && existsSync(transactionFile(home))) {
    try {
      const stat = statSync(registryPath);
      if (stat.size <= 16 * 1024 * 1024) assertVersion(readFileSync(registryPath, 'utf8'));
    } catch (error) {
      if (error instanceof Error && /Unsupported skill registry version/.test(error.message)) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { /* Let the normal validation/recovery path report corruption or oversize data. */ }
    }
    try {
      const journal = readFileSync(transactionFile(home), 'utf8');
      if (Buffer.byteLength(journal) <= 34 * 1024 * 1024) {
        const entry = JSON.parse(journal) as { before?: unknown; after?: unknown };
        if (typeof entry.before === 'string') assertVersion(entry.before);
        if (typeof entry.after === 'string') assertVersion(entry.after);
      }
    } catch (error) {
      if (error instanceof Error && /Unsupported skill registry version/.test(error.message)) throw error;
    }
    recoverRegistryTransaction(home);
  }
  const revisionBefore = currentRegistryRevision(home);
  try {
    if (statSync(registryPath).size > 16 * 1024 * 1024) throw new Error('Skill registry exceeds its 16 MiB limit.');
    const value: unknown = JSON.parse(readFileSync(registryPath, 'utf8'));
    if (typeof value === 'object' && value !== null && 'version' in value && Number.isSafeInteger((value as { version?: unknown }).version) && ![1, 2, 3, 4].includes((value as { version: number }).version)) {
      throw unsupportedSchema();
    }
    if (currentRegistryRevision(home) !== revisionBefore) throw new Error('Registry changed while it was being read; retry the operation.');
    if (typeof value === 'object' && value !== null && 'version' in value && 'skills' in value && Array.isArray(value.skills)) {
      const version = value.version;
      if (refuseRecovery && version !== 4) throw new Error('Explicit registry schema migration required before reviewed intake.');
      const registry = normalizeRegistry(value as Record<string, unknown>);
      if (!Array.isArray(registry.capabilities)) throw new Error('Invalid capability registry.');
      if (registry.trustPolicy !== undefined) {
        const policy = registry.trustPolicy;
        if (policy.version !== 1 || !policy.skills || typeof policy.skills !== 'object' || Array.isArray(policy.skills)) throw new Error('Invalid local trust policy.');
        for (const [id, entry] of Object.entries(policy.skills)) if (!/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id) || !/^[a-f0-9]{64}$/.test(entry?.sha256 ?? '') || ['instructionLoading', 'supportingResources', 'executableResources', 'privateGithubBackup'].some(key => typeof (entry?.permissions as unknown as Record<string, unknown> | undefined)?.[key] !== 'boolean')) throw new Error('Invalid local trust policy entry.');
        if (!validTrustPreferences(policy)) throw new Error('Invalid local trust preferences.');
      }
      if (!validPackageLifecycle(registry.packageLifecycle, registry)) throw new Error('Invalid package lifecycle registry.');
      const ids = new Set<string>();
      for (const skill of registry.skills) {
        if (typeof skill.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name) || typeof skill.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(skill.sha256) || skill.id !== `${skill.name}--${skill.sha256.slice(0, 16)}` || typeof skill.description !== 'string' || !skill.description.trim() || skill.description.length > 1024 || !Array.isArray(skill.files) || !Array.isArray(skill.sources) || !Array.isArray(skill.reviewReasons) || skill.reviewReasons.some(reason => typeof reason !== 'string') || typeof skill.reviewRequired !== 'boolean' || !['untrusted', 'trusted', 'quarantined'].includes(skill.runtimeTrust) || (skill.trustHash !== undefined && !/^[a-f0-9]{64}$/.test(skill.trustHash)) || (skill.syncApprovalHash !== undefined && !/^[a-f0-9]{64}$/.test(skill.syncApprovalHash)) || ids.has(skill.id)) throw new Error('Invalid skill registry record.');
        ids.add(skill.id);
        const paths = new Set<string>();
        for (const file of skill.files) {
          if (typeof file.path !== 'string' || isAbsolute(file.path) || file.path.includes('\\') || file.path.split('/').some(part => !part || part === '.' || part === '..') || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0 || paths.has(file.path)) throw new Error('Unsafe or duplicate skill file path or metadata in registry.');
          if ((file.mode !== undefined && ![0, 1].includes(file.mode)) || (file.classification !== undefined && !['instructions', 'documentation', 'text-reference', 'template', 'binary', 'executable', 'unknown'].includes(file.classification))) throw new Error('Invalid hash-bound skill file classification.');
          paths.add(file.path);
        }
        if (skill.packageFormatVersion !== undefined && (skill.packageFormatVersion !== 2 || skill.files.some(file => file.mode === undefined || file.classification === undefined))) throw new Error('Invalid skill package format metadata.');
        if(hasReviewedRuleReferenceMarker(skill.files))throw new Error('Reserved standalone rule marker cannot be a skill.');
        if (!skill.files.some(file => file.path === 'SKILL.md')) throw new Error('Registry record has no SKILL.md package file.');
        for (const source of skill.sources) if (typeof source.path !== 'string' || typeof source.harness !== 'string' || typeof source.firstSeen !== 'string' || (source.rootPath !== undefined && (typeof source.rootPath !== 'string' || !isAbsolute(source.rootPath)))) throw new Error('Invalid skill provenance record.');
      }
      for (const capability of registry.capabilities) {
        if (!capabilityKinds.includes(capability.kind) || typeof capability.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(capability.name) || typeof capability.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(capability.sha256) || capability.id !== `${capability.kind}--${capability.name}--${capability.sha256.slice(0, 16)}` || typeof capability.description !== 'string' || !capability.description.trim() || capability.description.length > 1024 || !Array.isArray(capability.files) || !Array.isArray(capability.sources) || !Array.isArray(capability.reviewReasons) || capability.reviewReasons.some(reason => typeof reason !== 'string') || typeof capability.reviewRequired !== 'boolean' || !['untrusted', 'trusted', 'quarantined'].includes(capability.runtimeTrust) || [capability.trustHash, capability.activationHash, capability.activationPermissionsHash, capability.activationNativeEntrypointsHash, capability.nativeEntrypointsHash, capability.syncApprovalHash].some(hash => hash !== undefined && !/^[a-f0-9]{64}$/.test(hash))) throw new Error('Invalid capability registry record.');
        const paths = new Set<string>();
        for (const file of capability.files) {
          if (typeof file.path !== 'string' || isAbsolute(file.path) || file.path.includes('\\') || file.path.split('/').some(part => !part || part === '.' || part === '..') || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0 || paths.has(file.path)) throw new Error('Unsafe or duplicate capability file path or metadata in registry.');
          if(capability.packageFormatVersion===2 && (file.mode!==0&&file.mode!==1||!['instructions','documentation','text-reference','template','binary','executable','unknown'].includes(file.classification??'')))throw new Error('Invalid hash-bound capability file classification.');
          paths.add(file.path);
        }
        if(capability.packageFormatVersion!==undefined&&capability.packageFormatVersion!==2)throw new Error('Invalid capability package format metadata.');
        if(capability.nativeEntrypoints!==undefined){
          const nativeHosts=new Set(['codex','claude','gemini','opencode','antigravity','pi','cursor','goose','freebuff']);
          if(capability.nativeEntrypoints.version!==1||!capability.nativeEntrypoints.byHarness||typeof capability.nativeEntrypoints.byHarness!=='object'||Array.isArray(capability.nativeEntrypoints.byHarness))throw new Error('Invalid native entrypoint metadata version.');
          const entries=Object.entries(capability.nativeEntrypoints.byHarness);
          if(!entries.length||entries.length>9)throw new Error('Invalid native entrypoint metadata host count.');
          for(const [harness,path] of entries){
            const file=typeof path==='string'?capability.files.find(candidate=>candidate.path===path):undefined;
            const extension=typeof path==='string'&&(capability.kind==='rule'?/\.(?:md|mdc)$/i.test(path):/\.(?:md|toml)$/i.test(path));
            if(!['rule','agent','subagent'].includes(capability.kind)||!nativeHosts.has(harness)||typeof path!=='string'||!extension||isAbsolute(path)||path.includes('\\')||path.split('/').some(part=>!part||part==='.'||part==='..')||!file||file.mode!==0||!(['instructions','documentation','text-reference','template'].includes(file.classification??'')||/\.mdc$/i.test(file.path)&&file.classification==='unknown'))throw new Error('Invalid native entrypoint metadata.');
          }
          if(capability.nativeEntrypointsHash!==capabilityNativeEntrypointsHash(capability.nativeEntrypoints))throw new Error('Native entrypoint metadata digest mismatch.');
        }else if(capability.nativeEntrypointsHash!==undefined||capability.activationNativeEntrypointsHash!==undefined)throw new Error('Native entrypoint digest has no entrypoint metadata.');
        if (!capability.files.length || !capability.sources.every(source => typeof source.path === 'string' && typeof source.harness === 'string' && typeof source.firstSeen === 'string')) throw new Error('Invalid capability package files or provenance.');
      }
      assertUniqueCapabilityReferences(registry.capabilities);
      const skillsById = new Map(registry.skills.map(record => [record.id, record]));
      const packageVersions = new Set<string>();
      const coveredSkills = new Set<string>();
      for (const item of registry.packageVersions) {
        const skill = skillsById.get(item.contentId);
        const key = `${item.logicalId}\0${item.version ?? item.contentId}`;
        if (!skill || item.contentHash !== skill.sha256 || item.name !== skill.name || typeof item.publisherDeclared !== 'boolean' || canonicalSource(item.namespace) !== item.namespace || item.logicalId !== logicalPackageId(item.namespace, item.name) || (item.version !== null && normalizeSemVer(item.version) !== item.version) || !Array.isArray(item.provenance) || !item.provenance.length || item.provenance.some(source => !validPackageProvenance(source, item.contentHash))) throw new Error('Invalid immutable package version record.');
        if (packageVersions.has(key)) throw new Error('Conflicting immutable package version records.');
        packageVersions.add(key);
        coveredSkills.add(item.contentId);
      }
      if (registry.skills.some(skill => !coveredSkills.has(skill.id))) throw new Error('Registry skill is missing immutable package version metadata.');
      assertNoPending();
      if (version !== 4) writeRegistry(registry, home, revisionBefore);
      else registrySnapshots.set(registry, { home, revision: revisionBefore });
      return registry;
    }
    throw new Error('Invalid skill registry format.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  assertNoPending();
  const empty: Registry = { version: 4, skills: [], capabilities: [], packageVersions: [] };
  registrySnapshots.set(empty, { home, revision: revisionBefore });
  return empty;
}

export function transactionDiagnostics(home = dataHome()): { pendingRecovery: boolean; suspectedOrphanStages: { id: string; modifiedAt: string }[]; truncated: boolean } {
  const pendingRecovery = existsSync(transactionFile(home));
  if (pendingRecovery) return { pendingRecovery: true, suspectedOrphanStages: [], truncated: false };
  const root = join(home, 'transactions');
  if (!existsSync(root)) return { pendingRecovery: false, suspectedOrphanStages: [], truncated: false };
  const directory = opendirSync(root);
  const suspects: { id: string; modifiedAt: string }[] = [];
  let truncated = false;
  try {
    for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
      if (suspects.length === 256) { truncated = true; break; }
      if (entry.isDirectory() && /^transaction-[a-f0-9-]{36}$/.test(entry.name)) suspects.push({ id: entry.name, modifiedAt: statSync(join(root, entry.name)).mtime.toISOString() });
    }
  } finally { directory.closeSync(); }
  return { pendingRecovery: false, suspectedOrphanStages: suspects, truncated };
}

// IDs are registry-wide capability identities. Standalone references also bind one
// immutable source entry; two distinct package IDs cannot represent that entry.
function assertUniqueCapabilityReferences(records:Registry['capabilities']):void {
  const ids=new Set<string>();
  const sources=new Set<string>();
  for(const record of records){
    if(ids.has(record.id))throw new Error('Duplicate capability registry ID.');
    ids.add(record.id);
    assertReviewedRuleReferenceRecord(record);
    if(hasReviewedRuleReferenceMarker(record.files)){
      const path=record.sources[0]!.path;
      if(sources.has(path))throw new Error('Duplicate reserved standalone rule marker source path.');
      sources.add(path);
    }
  }
}

export function writeRegistry(registry: Registry, home = dataHome(), expectedRevision?: string | null, packageTransaction?: { id: string; moves?: { staged: string; target: string }[]; operations?: PackageOperation[]; reviewedRuleAdmission?:object }): void {
  assertWindowsRegistryAuthority(home);
  assertNoIncompleteRestore(home);
  readOnlyRegistryCache.delete(home);
  if (registry.version !== 4 || !Array.isArray(registry.packageVersions)) throw new Error('Registry writes require the current versioned package schema.');
  if (!validPackageLifecycle(registry.packageLifecycle, registry)) throw new Error('Invalid package lifecycle registry.');
  if(registry.skills.some(skill=>hasReviewedRuleReferenceMarker(skill.files)))throw new Error('Reserved standalone rule marker cannot be a skill.');
  assertUniqueCapabilityReferences(registry.capabilities);
  const skillsById = new Map(registry.skills.map(record => [record.id, record]));
  const packageVersionKeys = new Set<string>();
  const coveredSkills = new Set<string>();
  for (const item of registry.packageVersions) {
    const skill = skillsById.get(item.contentId);
    const key = `${item.logicalId}\0${item.version ?? item.contentId}`;
    if (!skill || item.contentHash !== skill.sha256 || item.name !== skill.name || typeof item.publisherDeclared !== 'boolean' || canonicalSource(item.namespace) !== item.namespace || item.logicalId !== logicalPackageId(item.namespace, item.name) || (item.version !== null && normalizeSemVer(item.version) !== item.version) || !Array.isArray(item.provenance) || !item.provenance.length || item.provenance.some(source => !validPackageProvenance(source, item.contentHash))) throw new Error('Invalid immutable package version record.');
    if (packageVersionKeys.has(key)) throw new Error('Conflicting immutable package version records.');
    packageVersionKeys.add(key);
    coveredSkills.add(item.contentId);
  }
  if (registry.skills.some(skill => !coveredSkills.has(skill.id))) throw new Error('Registry skill is missing immutable package version metadata.');
  ensureWindowsPrivateDirectory(home);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const target = join(home, 'registry.json');
  const expected = expectedRevision === undefined
    ? registrySnapshots.get(registry)?.home === home ? registrySnapshots.get(registry)!.revision : null
    : expectedRevision;
  const lock = openPrivateStoreDb(join(home, 'registry-lock.sqlite'));
  let transaction = false;
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  const journal = transactionFile(home);
  try {
    beginRegistryWriteLock(lock);
    transaction = true;
    assertWindowsRegistryAuthority(home);
    assertNoIncompleteRestore(home);
    if (existsSync(journal)) throw new Error('A registry transaction is pending recovery; no new transaction may overwrite its journal.');
    if (currentRegistryRevision(home) !== expected) throw new Error('Registry changed during this operation; retry against the latest revision.');
    const before = existsSync(target) ? readFileSync(target, 'utf8') : null;
    const previousCapabilities=before?(JSON.parse(before) as Registry).capabilities??[]:[];
    assertUniqueCapabilityReferences(previousCapabilities);
    const previousReferences=previousCapabilities.filter(row=>hasReviewedRuleReferenceMarker(row.files));
    for(const prior of previousReferences){
      const successor=registry.capabilities.find(row=>row.id===prior.id);
      if(successor&&JSON.stringify(successor)!==JSON.stringify(prior))throw new Error('Existing standalone rule reference is immutable; remove or re-review explicitly.');
    }
    const nextReferences=registry.capabilities.filter(row=>hasReviewedRuleReferenceMarker(row.files));
    const introduced=nextReferences.filter(row=>!previousReferences.some(prior=>prior.id===row.id));
    if(introduced.length>1||introduced.length===0&&packageTransaction?.reviewedRuleAdmission)throw new Error('Reserved standalone rule marker admission must identify one new exact reference.');
    for(const row of nextReferences){
      const prior=previousReferences.find(item=>item.id===row.id);
      if(prior){
        if(JSON.stringify(prior)!==JSON.stringify(row))throw new Error('Existing standalone rule reference is immutable; remove or re-review explicitly.');
        continue;
      }
      const marker=row.files.find(file=>file.path===REVIEWED_RULE_REFERENCE_MARKER)!;
      const manifest=row.reviewReasons.map(reason=>/^Reviewed local intake manifest: ([a-f0-9]{64}); no runtime permission granted\.$/.exec(reason)).find(Boolean)?.[1];
      if(!manifest||!packageTransaction?.moves?.some(move=>move.target==='library/capabilities/'+row.id+'/'+row.name))throw new Error('Reserved standalone rule marker requires exact reviewed package transaction.');
      assertReviewedStandaloneRuleAdmission(packageTransaction.reviewedRuleAdmission,{kind:row.kind,name:row.name,home,revision:expected,sourceUrl:row.sources[0]!.path,manifestSha256:manifest,packageSha256:row.sha256,markerSha256:marker.sha256});
    }

    const after = `${JSON.stringify(registry, null, 2)}\n`;
    if (Buffer.byteLength(after) > 16 * 1024 * 1024) throw new Error('Registry exceeds its 16 MiB transaction limit.');
    const transactionId = packageTransaction?.id ?? `transaction-${randomUUID()}`;
    const operations: PackageOperation[] = packageTransaction?.operations ?? (packageTransaction?.moves ?? []).map(move => ({ kind: 'add', ...move }));
    if (!/^transaction-[a-f0-9-]{36}$/.test(transactionId)) throw new Error('Invalid package transaction ID.');
    validateOperations(home, transactionId, operations);
    validateOperationContents(home, transactionId, operations, before, after);
    for (const operation of operations) {
      const targetPath = operationPath(home, transactionId, operation.target, 'library');
      const stagedPath = 'staged' in operation ? operationPath(home, transactionId, operation.staged, 'transactions') : undefined;
      const rollbackPath = 'rollback' in operation ? operationPath(home, transactionId, operation.rollback, 'transactions') : undefined;
      if (operation.kind === 'add' && (!stagedPath || !existsSync(stagedPath) || existsSync(targetPath)) || operation.kind === 'replace' && (!stagedPath || !rollbackPath || !existsSync(stagedPath) || !existsSync(targetPath) || existsSync(rollbackPath)) || operation.kind === 'remove' && (!rollbackPath || !existsSync(targetPath) || existsSync(rollbackPath))) throw new Error(`Package ${operation.kind} precondition failed for ${operation.target}.`);
    }
    for (const operation of operations) if ('staged' in operation) syncAncestors(dirname(join(home, operation.staged)), join(home, 'transactions'));
    transactionFault('after-staging');
    const journalContents = JSON.stringify({ id: transactionId, expectedRevision: expected, before, after, state: 'prepared', operations });
    if (Buffer.byteLength(journalContents) > 34 * 1024 * 1024) throw new Error('Registry transaction journal exceeds its 34 MiB limit.');
    const publishJournal = (contents: string): void => {
      const next = `${journal}.${process.pid}.${randomUUID()}.tmp`;
      writePrivateNewFile(next,contents); syncFile(next); renameSync(next,journal); verifyWindowsPrivateFile(journal); syncDirectory(home);
    };
    publishJournal(journalContents);
    transactionFault('after-journal-publication');
    publishJournal(JSON.stringify({ id: transactionId, expectedRevision: expected, before, after, state: 'committing', operations }));
    transactionFault('before-package-moves');
    reconcileOperations(home, operations, true);
    transactionFault('before-registry-publication');
    writePrivateNewFile(temporary,after);
    syncFile(temporary);
    renameSync(temporary,target);
    verifyWindowsPrivateFile(target);
    syncDirectory(home);
    transactionFault('after-registry-publication');
    const signature = fileSignature(target);
    registrySnapshots.set(registry, { home, revision: signature });
    publishingHomes.add(home);
    try { transactionFault('during-index-reconciliation'); syncRegistryIndex(registry, home, signature); } finally { publishingHomes.delete(home); }
    publishJournal(JSON.stringify({ id: transactionId, expectedRevision: expected, before, after, state: 'reconciled', operations }));
    transactionFault('before-transaction-cleanup');
    rmSync(join(home, 'transactions', transactionId), { recursive: true, force: true });
    syncDirectory(join(home, 'transactions'));
    transactionFault('after-transaction-cleanup');
    rmSync(journal, { force: true });
    syncDirectory(home);
    lock.exec('COMMIT;');
    transaction = false;
  } catch (error) {
    if (transaction) { try { lock.exec('ROLLBACK;'); } catch { /* Preserve the original write error. */ } }
    // The registry snapshot is authoritative; a stale derived FTS index is rebuilt on the next read.
    throw error;
  } finally {
    rmSync(temporary, { force: true });
    lock.close();
  }
}

function ensureIndexSchema(db: DatabaseSync): void {
  db.exec('CREATE TABLE IF NOT EXISTS skills (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, body TEXT NOT NULL, sha256 TEXT NOT NULL); CREATE VIRTUAL TABLE IF NOT EXISTS skill_search USING fts5(id UNINDEXED, name, description, body, tokenize="unicode61 remove_diacritics 2"); CREATE TABLE IF NOT EXISTS index_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
  const rank = db.prepare("SELECT value FROM index_state WHERE key = 'fts_rank'").get() as { value: string } | undefined;
  if (rank?.value !== 'bm25(0,4,2,1)') {
    db.prepare("INSERT INTO skill_search(skill_search, rank) VALUES ('rank', 'bm25(0,4,2,1)')").run();
    db.prepare("INSERT INTO index_state (key, value) VALUES ('fts_rank', 'bm25(0,4,2,1)') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
  }
  const columns = new Set((db.prepare('PRAGMA table_info(skills)').all() as { name: string }[]).map(column => column.name));
  if (!columns.has('record_json')) db.exec("ALTER TABLE skills ADD COLUMN record_json TEXT NOT NULL DEFAULT '{}'");
  if (!columns.has('runtime_trusted')) db.exec('ALTER TABLE skills ADD COLUMN runtime_trusted INTEGER NOT NULL DEFAULT 0');
  if (!columns.has('instruction_loading')) db.exec('ALTER TABLE skills ADD COLUMN instruction_loading INTEGER NOT NULL DEFAULT 0');
  if (!columns.has('preferred')) db.exec('ALTER TABLE skills ADD COLUMN preferred INTEGER NOT NULL DEFAULT 0');
  if (!columns.has('runtime_eligible')) {
    db.exec('ALTER TABLE skills ADD COLUMN runtime_eligible INTEGER NOT NULL DEFAULT 0; DELETE FROM index_state WHERE key = \'registry_signature\';');
  }
}

function fileSignature(path: string): string {
  const file = statSync(path, { bigint: true });
  return `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}`;
}
function currentRegistryRevision(home: string): string | null {
  const path = join(home, 'registry.json');
  return existsSync(path) ? fileSignature(path) : null;
}
const registrySignature = (home: string): string => {
  assertWindowsRegistryAuthority(home);
  assertNoIncompleteRestore(home);
  return fileSignature(join(home, 'registry.json'));
};
export const registryRevision = (home = dataHome()): string => registrySignature(home);

function preferredIds(registry: Registry): Set<string> {
  return new Set([...(registry.trustPolicy?.preferredSkills ?? []), ...Object.values(registry.trustPolicy?.preferredPacks ?? {}).flat()]);
}

function updateIndexMetadata(db: DatabaseSync, registry: Registry, signature: string, home: string): { indexed: number; updated: number } {
  const update = db.prepare('UPDATE skills SET record_json = ?, runtime_trusted = ?, instruction_loading = ?, preferred = ?, runtime_eligible = ? WHERE id = ?');
  const preferred = preferredIds(registry);
  let updated = 0;
  for (const skill of registry.skills) {
    const trusted = skill.runtimeTrust === 'trusted' && skill.trustHash === skill.sha256;
    const permissions = skillPermissions(skill, home, registry.trustPolicy ?? { version: 1, skills: {} });
    const eligible = runtimeEligibility(registry, skill).eligible;
    updated += Number(update.run(JSON.stringify(skill), Number(trusted), Number(trusted && permissions.instructionLoading), Number(preferred.has(skill.id)), Number(eligible), skill.id).changes);
  }
  const indexed = Number((db.prepare('SELECT count(*) AS count FROM skills').get() as { count: number }).count);
  if (updated === registry.skills.length && indexed === registry.skills.length) {
    db.prepare('INSERT INTO index_state (key, value) VALUES (\'registry_signature\', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(signature);
  }
  db.prepare('INSERT INTO index_state (key, value) VALUES (\'registry_count\', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(String(registry.skills.length));
  return { indexed, updated };
}

function syncRegistryIndex(registry: Registry, home: string, signature: string): void {
  const path = join(home, 'index.sqlite');
  if (!existsSync(path)) { rebuildIndex(home); return; }
  const db = openPrivateStoreDb(path);
  let rebuild = false;
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    ensureIndexSchema(db);
    db.exec('BEGIN IMMEDIATE;');
    if (registrySignature(home) !== signature) { db.exec('ROLLBACK;'); return; }
    const state = updateIndexMetadata(db, registry, signature, home);
    rebuild = state.updated !== registry.skills.length || state.indexed !== registry.skills.length;
    if (registrySignature(home) !== signature) { db.exec('ROLLBACK;'); rebuild = false; }
    else if (rebuild) db.exec('ROLLBACK;');
    else db.exec('COMMIT;');
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { /* Preserve the original index error. */ }
    throw error;
  } finally { db.close(); }
  if (rebuild) rebuildIndex(home);
}

function syncIndexIfStale(home: string): void {
  assertWindowsRegistryAuthority(home);
  assertNoIncompleteRestore(home);
  const db = openPrivateStoreDb(join(home, 'index.sqlite'));
  let needsRebuild = false;
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    ensureIndexSchema(db);
    const signature = registrySignature(home);
    const current = db.prepare("SELECT value FROM index_state WHERE key = 'registry_signature'").get() as { value: string } | undefined;
    if (current?.value !== signature) {
      const registry = readRegistry(home);
      if (registrySignature(home) !== signature) throw new Error('Registry changed during index refresh; retry the search.');
      db.exec('BEGIN IMMEDIATE;');
      if (registrySignature(home) !== signature) { db.exec('ROLLBACK;'); throw new Error('Registry changed during index refresh; retry the search.'); }
      const state = updateIndexMetadata(db, registry, signature, home);
      if (state.updated !== state.indexed || state.indexed > registry.skills.length) { db.exec('ROLLBACK;'); needsRebuild = true; }
      else if (state.indexed !== registry.skills.length) { db.exec('ROLLBACK;'); throw new Error('Search index is incomplete; run `harness-buddy index rebuild`.'); }
      else {
        if (registrySignature(home) !== signature) { db.exec('ROLLBACK;'); throw new Error('Registry changed during index refresh; retry the search.'); }
        db.exec('COMMIT;');
        if (registrySignature(home) !== signature) throw new Error('Registry changed during index refresh; retry the search.');
      }
    }
    if (!needsRebuild) {
      const expected = Number((db.prepare("SELECT value FROM index_state WHERE key = 'registry_count'").get() as { value: string } | undefined)?.value ?? '-1');
      const indexed = Number((db.prepare('SELECT count(*) AS count FROM skills').get() as { count: number }).count);
      if (indexed !== expected) throw new Error('Search index is incomplete; run `harness-buddy index rebuild`.');
    }
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { /* No transaction may be active. */ }
    throw error;
  } finally { db.close(); }
  if (needsRebuild) rebuildIndex(home);
}

export function readTrustPolicy(home = dataHome()): TrustPolicy {
  const policy = readRegistryReadOnly(home).trustPolicy;
  if (policy === undefined) return { version: 1, skills: {} };
  if (policy.version !== 1 || !policy.skills || typeof policy.skills !== 'object' || Array.isArray(policy.skills)) throw new Error('Invalid local trust policy.');
  for (const [id, entry] of Object.entries(policy.skills)) {
      const permissions = entry?.permissions;
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id) || !/^[a-f0-9]{64}$/.test(entry?.sha256 ?? '') || !permissions || ['instructionLoading', 'supportingResources', 'executableResources', 'privateGithubBackup'].some(key => typeof (permissions as unknown as Record<string, unknown>)[key] !== 'boolean')) throw new Error('Invalid local trust policy entry.');
  }
  if (!validTrustPreferences(policy)) throw new Error('Invalid local trust preferences.');
  return policy;
}

export function skillPermissions(skill: SkillRecord, home = dataHome(), policy = readTrustPolicy(home)): SkillPermissions {
  assertNoIncompleteRestore(home);
  const configured = policy.skills[skill.id];
  if (configured) return configured.sha256 === skill.sha256 ? configured.permissions : { instructionLoading: false, supportingResources: false, executableResources: false, privateGithubBackup: false };
  const trusted = skill.runtimeTrust === 'trusted' && skill.trustHash === skill.sha256;
  return {
    instructionLoading: trusted,
    supportingResources: trusted,
    executableResources: false,
    privateGithubBackup: skill.syncApprovalHash === skill.sha256 && !skill.reviewRequired && skill.runtimeTrust !== 'quarantined'
  };
}

function searchableContent(skill: SkillRecord, home: string): { body: string; searchable: string } {
  const packagePath = join(home, 'library', skill.id, skill.name);
  const body = readFileSync(join(packagePath, 'SKILL.md'));
  const searchable = skill.files.filter(file => /\.(?:md|txt|json|ya?ml|toml|html?|xml|[cm]?[jt]s|py|sh)$/i.test(file.path)).map(file => {
    const content = file.path === 'SKILL.md' ? body : readFileSync(join(packagePath, file.path));
    return content.includes(0) ? '' : `${file.path}\n${content.toString('utf8')}`;
  }).join('\n').slice(0, 100_000);
  return { body: body.toString('utf8'), searchable };
}

function insertIndexedSkill(db: DatabaseSync, skill: SkillRecord, registry: Registry, home: string): void {
  const { body, searchable } = searchableContent(skill, home);
  const trusted = skill.runtimeTrust === 'trusted' && skill.trustHash === skill.sha256;
  const permissions = skillPermissions(skill, home, registry.trustPolicy ?? { version: 1, skills: {} });
  const preferred = preferredIds(registry).has(skill.id);
  db.prepare('INSERT OR REPLACE INTO skills (id, name, description, body, sha256, record_json, runtime_trusted, instruction_loading, preferred, runtime_eligible) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(skill.id, skill.name, skill.description, body, skill.sha256, JSON.stringify(skill), Number(trusted), Number(trusted && permissions.instructionLoading), Number(preferred), Number(runtimeEligibility(registry, skill).eligible));
  db.prepare('DELETE FROM skill_search WHERE id = ?').run(skill.id);
  db.prepare('INSERT INTO skill_search VALUES (?, ?, ?, ?)').run(skill.id, skill.name, skill.description, searchable);
}

export function indexSkills(skills: SkillRecord[], home = dataHome()): void {
  if (!skills.length) return;
  const before = registrySignature(home);
  const registry = readRegistry(home);
  const signature = registrySignature(home);
  if (before !== signature) throw new Error('Registry changed during incremental indexing; retry the import.');
  const records = new Map(registry.skills.map(skill => [skill.id, skill]));
  const db = openPrivateStoreDb(join(home, 'index.sqlite'));
  let needsRebuild = false;
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    ensureIndexSchema(db);
    const indexedBefore = Number((db.prepare('SELECT count(*) AS count FROM skills').get() as { count: number }).count);
    if (indexedBefore !== registry.skills.length - skills.length) needsRebuild = true;
    else {
      db.exec('BEGIN IMMEDIATE;');
      for (const item of skills) {
        const skill = records.get(item.id);
        if (!skill || skill.sha256 !== item.sha256) throw new Error(`Cannot index stale package metadata: ${item.id}`);
        insertIndexedSkill(db, skill, registry, home);
      }
      if (registrySignature(home) !== signature) throw new Error('Registry changed during incremental indexing; retry the import.');
      db.prepare('INSERT INTO index_state (key, value) VALUES (\'registry_signature\', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(signature);
      db.prepare('INSERT INTO index_state (key, value) VALUES (\'registry_count\', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(String(registry.skills.length));
      db.exec('COMMIT;');
    }
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { /* Preserve the original index error. */ }
    throw error;
  } finally { db.close(); }
  if (needsRebuild) rebuildIndex(home);
}

export function rebuildIndex(home = dataHome()): void {
  ensureWindowsPrivateDirectory(home);
  mkdirSync(dirname(join(home, 'index.sqlite')), { recursive: true, mode: 0o700 });
  const signature = registrySignature(home);
  const registry = readRegistry(home);
  if (registrySignature(home) !== signature) throw new Error('Registry changed during index rebuild; retry the rebuild.');
  const db = openPrivateStoreDb(join(home, 'index.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    ensureIndexSchema(db);
    db.exec('BEGIN IMMEDIATE; DELETE FROM skills; DELETE FROM skill_search;');
    transactionFault('during-index-rebuild');
    for (const skill of registry.skills) insertIndexedSkill(db, skill, registry, home);
    db.prepare('INSERT INTO index_state (key, value) VALUES (\'registry_signature\', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(signature);
    db.prepare('INSERT INTO index_state (key, value) VALUES (\'registry_count\', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(String(registry.skills.length));
    if (registrySignature(home) !== signature) throw new Error('Registry changed during index rebuild; retry the rebuild.');
    db.exec('COMMIT;');
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { /* Schema creation can fail before the transaction starts. */ }
    throw error;
  } finally { db.close(); }
}

export type HookActivity = {
  invokedAt: string;
  sessionHash?: string;
  selected: { id: string; sha256: string }[];
  delivered: { id: string; mode: 'instructions' | 'discovery' }[];
  skipped: { id: string; reason: string }[];
  estimatedTokens: number;
  latencyMs: number;
  error?: string;
  fallback?: string;
};

export type SkillToolTrace = {
  id: string;
  runId: string;
  caseId?: string;
  occurredAt: string;
  harness: string;
  tool: string;
  skillIds: string[];
  resourcePath?: string;
  budgetUsedTokens: number;
  budgetLimitTokens: number;
  success: boolean;
  activityVersion?: 2;
  event?: SkillActivityEvent;
  delivery?: ReceiptDelivery;
};

export type SkillActivityEvent = 'discovered' | 'recommended' | 'selected' | 'native-activation-observed' | 'instructions-partially-delivered' | 'instructions-completely-delivered' | 'resource-partially-delivered' | 'resource-completely-delivered' | 'required-dependency-missing' | 'permission-denied' | 'retrieval-failed' | 'application-reported' | 'task-outcome-verified' | 'instructions-delivery-unverified' | 'resource-delivery-unverified' | 'legacy-ambiguous';

export function skillActivityEvent(tool: string, success: boolean, delivery?: ReceiptDelivery): SkillActivityEvent {
  if (!success) return 'retrieval-failed';
  if (tool === 'skill_resolve' || tool === 'skill_search') return 'discovered';
  if (tool === 'skill_recommend') return 'recommended';
  if (tool === 'skill_session_require' || tool === 'dependency_resolve') return 'selected';
  if (tool === 'skill_load' || tool === 'skill_load_v1' || tool === 'skill_inject') {
    const instructionPayload = delivery?.kind === 'instructions' || tool === 'skill_load_v1' && delivery?.kind === 'package';
    return instructionPayload && delivery.offset === 0 && delivery.deliveredCharacters === delivery.totalCharacters ? 'instructions-completely-delivered' : instructionPayload ? 'instructions-partially-delivered' : 'instructions-delivery-unverified';
  }
  if (tool === 'skill_read_resource') {
    return delivery?.kind === 'resource' && delivery.offset === 0 && delivery.deliveredCharacters === delivery.totalCharacters ? 'resource-completely-delivered' : delivery?.kind === 'resource' ? 'resource-partially-delivered' : 'resource-delivery-unverified';
  }
  return 'legacy-ambiguous';
}

export function skillToolTraceDetails(tool: string, args: Record<string, unknown>, delivery?: ReceiptDelivery, output = ''): Pick<SkillToolTrace, 'skillIds' | 'resourcePath' | 'event' | 'delivery'> {
  const skillIds = new Set<string>();
  if (typeof args.id === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(args.id)) skillIds.add(args.id);
  if (['skill_resolve', 'skill_search', 'skill_recommend'].includes(tool)) {
    try {
      const value = JSON.parse(output) as { skills?: { id?: unknown }[]; candidates?: { id?: unknown; contentId?: unknown }[]; packages?: { id?: unknown; contentId?: unknown }[] };
      const discovered: { id?: unknown; contentId?: unknown }[] = [...(value.skills ?? []), ...(value.candidates ?? []), ...(value.packages ?? [])];
      for (const item of discovered) {
        const id = typeof item.id === 'string' ? item.id : item.contentId;
        if (typeof id === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id)) skillIds.add(id);
      }
    } catch { /* Invalid or non-JSON discovery output carries no candidate identities. */ }
  }
  const resourcePath = tool === 'skill_read_resource' && typeof args.path === 'string' && args.path.length <= 240 && !args.path.includes('\\') && !args.path.startsWith('/') && !args.path.split('/').some(part => !part || part === '.' || part === '..') ? args.path : undefined;
  if (delivery) skillIds.add(delivery.skillId);
  return { skillIds: [...skillIds].slice(0, 20), ...(resourcePath ? { resourcePath } : {}), ...(delivery ? { delivery } : {}), event: skillActivityEvent(tool, true, delivery) };
}

// An existing Windows home will receive a fresh combined ACL review before
// the reservation is opened. Do not repeat a parent-only native query just
// to execute mkdir on an already-existing directory. Missing homes still
// need the exact established creation checks.
function prepareHookActivityHome(home:string):void {
  if(process.platform==='win32'){
    try{lstatSync(home);return;}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    ensureWindowsPrivateDirectory(home);
  }
  mkdirSync(home,{recursive:true,mode:0o700});
}

// The mutable telemetry DB must not change while another cooperating Windows
// process performs its strict native ACL/identity review. Use a separate
// never-mutated SQLite reservation DB *before* opening/reviewing telemetry.
// SQLite owns crash release; no transaction body is retried. POSIX retains
// the current direct SQLite behavior.
function withHookActivityStore<T>(home:string, readOnly:boolean, action:(db:DatabaseSync)=>T):T {
  const path=join(home,'hook-activity.sqlite');
  const lockPath=join(home,'hook-activity-lock.sqlite');
  let lock:DatabaseSync|undefined;
  let acquired=false;
  let primary=false;
  let stage='reservation';
  try {
    if(process.platform==='win32'){
      let existingLock=true;
      try{lstatSync(lockPath);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;existingLock=false;}
      // Do not let a legacy reader race the first current writer between
      // absence detection and mutable DB ACL review. A read-only operation
      // must not create a reservation; require a real qualified writer first.
      if(readOnly&&!existingLock)throw new Error('Local telemetry reservation is missing; a trusted local telemetry write must initialize it before read. Retry after that write completes.');
      windowsTelemetryReservation(home,readOnly);
      // Both a writer and a reader now require the existing exact qualified
      // reservation, never a silent SQLite create after authority readback.
      const uri=pathToFileURL(lockPath);uri.searchParams.set('mode','rw');
      lock=new DatabaseSync(uri.href);
      stage='reservation-acquire';
      beginRegistryWriteLock(lock,'Telemetry');
      acquired=true;
    }
    stage='mutable-database-admission';
    const db=openPrivateStoreDb(path,readOnly?{readOnly:true}:undefined);
    stage='mutable-database-operation';
    try{return action(db);}finally{db.close();}
  }catch(error){
    primary=true;
    if(process.env.HARNESS_BUDDY_TESTING==='1'){
      const e=error as {message?:unknown;code?:unknown;errcode?:unknown};
      // Fixed vocabulary only; never log paths, ACL descriptors, payloads or
      // provider/registry contents. A stage alone cannot distinguish a native
      // operator timeout from real changed identity or permission refusal.
      const category=typeof e?.message==='string'?/\((ACL_[A-Z_]+|PS_[A-Z_]+|MACHINE_[A-Z_]+)\)\.$/.exec(e.message)?.[1]:undefined;
      const reason=category??(e?.code==='ERR_SQLITE_ERROR'&&Number.isSafeInteger(e.errcode)?'SQLITE_'+String(e.errcode):'UNCLASSIFIED');
      writeSync(2,'HB_TEST_TELEMETRY_ADMISSION_STAGE:'+stage+'\nHB_TEST_TELEMETRY_ADMISSION_REASON:'+reason+'\n');
    }
    throw error;
  }finally{
    if(lock){
      try{if(acquired)lock.exec('ROLLBACK;');}catch(error){if(!primary)throw error;}
      finally{lock.close();}
    }
  }
}

export function recordSkillToolTrace(trace: Omit<SkillToolTrace, 'id' | 'occurredAt' | 'activityVersion' | 'event'> & { id?: string; occurredAt?: string; event?: SkillActivityEvent }, home = dataHome()): SkillToolTrace {
  const validSkillId = (id: string): boolean => /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id);
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
  const delivery = trace.delivery;
  const validDelivery = !delivery || (['instructions', 'package', 'resource'].includes(delivery.kind) && validSkillId(delivery.skillId) && (delivery.logicalId === undefined || /^pkg--[a-f0-9]{32}$/.test(delivery.logicalId)) && /^[a-f0-9]{64}$/.test(delivery.sha256) && Number.isSafeInteger(delivery.offset) && Number.isSafeInteger(delivery.totalCharacters) && Number.isSafeInteger(delivery.deliveredCharacters) && delivery.offset >= 0 && delivery.totalCharacters >= 0 && delivery.deliveredCharacters >= 0 && delivery.offset + delivery.deliveredCharacters <= delivery.totalCharacters && (delivery.kind !== 'resource' || typeof delivery.path === 'string' && !!delivery.path && delivery.path.length <= 240 && !delivery.path.includes('\\') && !delivery.path.startsWith('/') && !delivery.path.split('/').some(part => !part || part === '.' || part === '..')) && trace.skillIds.includes(delivery.skillId));
  if (!validDelivery || !uuid.test(trace.runId) || (trace.id !== undefined && !uuid.test(trace.id)) || (trace.caseId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(trace.caseId)) || (trace.occurredAt !== undefined && !Number.isFinite(Date.parse(trace.occurredAt))) || !/^[a-z][a-z0-9-]{0,31}$/.test(trace.harness) || !/^[a-z][a-z0-9_]{0,63}$/.test(trace.tool) || !Array.isArray(trace.skillIds) || trace.skillIds.length > 20 || trace.skillIds.some(id => !validSkillId(id)) || (trace.resourcePath !== undefined && (!trace.resourcePath || trace.resourcePath.length > 240 || /[\u0000-\u001f]/.test(trace.resourcePath) || trace.resourcePath.includes('\\') || trace.resourcePath.split('/').some(part => !part || part === '.' || part === '..') || trace.resourcePath.startsWith('/'))) || !Number.isSafeInteger(trace.budgetUsedTokens) || trace.budgetUsedTokens < 0 || !Number.isSafeInteger(trace.budgetLimitTokens) || trace.budgetLimitTokens < 1 || trace.budgetUsedTokens > trace.budgetLimitTokens || typeof trace.success !== 'boolean') throw new Error('Invalid skill tool trace.');
  const record: SkillToolTrace = { ...trace, id: trace.id ?? randomUUID(), occurredAt: trace.occurredAt ?? new Date().toISOString(), activityVersion: 2, event: skillActivityEvent(trace.tool, trace.success, trace.delivery) };
  prepareHookActivityHome(home);
  withHookActivityStore(home,false,db=>{
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS skill_tool_activity (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, case_id TEXT, occurred_at TEXT NOT NULL, harness TEXT NOT NULL, tool TEXT NOT NULL, skill_ids TEXT NOT NULL, resource_path TEXT, budget_used_tokens INTEGER NOT NULL, budget_limit_tokens INTEGER NOT NULL, success INTEGER NOT NULL CHECK(success IN (0,1)));');
    const columns = new Set((db.prepare('PRAGMA table_info(skill_tool_activity)').all() as { name: string }[]).map(column => column.name));
    if (!columns.has('activity_version')) db.exec('ALTER TABLE skill_tool_activity ADD COLUMN activity_version INTEGER NOT NULL DEFAULT 1');
    if (!columns.has('event')) db.exec("ALTER TABLE skill_tool_activity ADD COLUMN event TEXT NOT NULL DEFAULT 'legacy-ambiguous'");
    if (!columns.has('delivery')) db.exec('ALTER TABLE skill_tool_activity ADD COLUMN delivery TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS skill_tool_activity_run_id ON skill_tool_activity(run_id, occurred_at); CREATE INDEX IF NOT EXISTS skill_tool_activity_case_id ON skill_tool_activity(case_id, occurred_at);');
    db.prepare('INSERT INTO skill_tool_activity (id, run_id, case_id, occurred_at, harness, tool, skill_ids, resource_path, budget_used_tokens, budget_limit_tokens, success, activity_version, event, delivery) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(record.id, record.runId, record.caseId ?? null, record.occurredAt, record.harness, record.tool, JSON.stringify(record.skillIds), record.resourcePath ?? null, record.budgetUsedTokens, record.budgetLimitTokens, record.success ? 1 : 0, 2, record.event ?? 'legacy-ambiguous', record.delivery ? JSON.stringify(record.delivery) : null);
    db.exec('DELETE FROM skill_tool_activity WHERE id NOT IN (SELECT id FROM skill_tool_activity ORDER BY occurred_at DESC LIMIT 5000); COMMIT;');
  } catch (error) { try { db.exec('ROLLBACK;'); } catch {} throw error; }
  });
  return record;
}

export function recentSkillToolTraces(limit = 100, home = dataHome(), caseId?: string, offset = 0): SkillToolTrace[] {
  const path = join(home, 'hook-activity.sqlite');
  if (!existsSync(path)) return [];
  const boundedLimit = Number.isSafeInteger(limit) ? Math.max(1, Math.min(limit, 2000)) : 100;
  const boundedOffset = Number.isSafeInteger(offset) ? Math.max(0, offset) : 0;
  return withHookActivityStore(home,true,db=>{
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'skill_tool_activity'").get()) return [];
    const rows = caseId
      ? db.prepare('SELECT * FROM skill_tool_activity WHERE case_id = ? ORDER BY occurred_at DESC LIMIT ? OFFSET ?').all(caseId, boundedLimit, boundedOffset)
      : db.prepare('SELECT * FROM skill_tool_activity ORDER BY occurred_at DESC LIMIT ? OFFSET ?').all(boundedLimit, boundedOffset);
    return (rows as { id:string;run_id:string;case_id:string|null;occurred_at:string;harness:string;tool:string;skill_ids:string;resource_path:string|null;budget_used_tokens:number;budget_limit_tokens:number;success:number;activity_version?:number;event?:string;delivery?:string|null }[]).flatMap(row => {
      try {
        const skillIds = JSON.parse(row.skill_ids) as string[];
        if (!Array.isArray(skillIds) || skillIds.some(id => typeof id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id))) return [];
        const events = new Set<SkillActivityEvent>(['discovered', 'recommended', 'selected', 'native-activation-observed', 'instructions-partially-delivered', 'instructions-completely-delivered', 'resource-partially-delivered', 'resource-completely-delivered', 'required-dependency-missing', 'permission-denied', 'retrieval-failed', 'application-reported', 'task-outcome-verified', 'instructions-delivery-unverified', 'resource-delivery-unverified', 'legacy-ambiguous']);
        const event = events.has(row.event as SkillActivityEvent) ? row.event as SkillActivityEvent : 'legacy-ambiguous';
        const delivery = row.delivery ? JSON.parse(row.delivery) as ReceiptDelivery : undefined;
        return [{ id: row.id, runId: row.run_id, ...(row.case_id ? { caseId: row.case_id } : {}), occurredAt: row.occurred_at, harness: row.harness, tool: row.tool, skillIds, ...(row.resource_path ? { resourcePath: row.resource_path } : {}), budgetUsedTokens: row.budget_used_tokens, budgetLimitTokens: row.budget_limit_tokens, success: row.success === 1, ...(row.activity_version === 2 ? { activityVersion: 2 as const } : {}), event, ...(delivery ? { delivery } : {}) }];
      } catch { return []; }
    });
  });
}

export function summarizeSkillActivity(traces: SkillToolTrace[]): { caseId?: string; harnesses: string[]; discoveredSkills: string[]; selectedSkills: string[]; completeInstructions: { skillId: string; logicalId?: string }[]; partialInstructions: { skillId: string; logicalId?: string }[]; completeResources: { skillId: string; logicalId?: string; path: string }[]; partialResources: { skillId: string; logicalId?: string; path: string }[]; failedCalls: number; nativeActivationObservations: number; applicationReports: number; verifiedOutcomes: number; unknownEvidence: number }[] {
  const tasks = new Map<string, { caseId?: string; harnesses: Set<string>; discoveredSkills: Set<string>; selectedSkills: Set<string>; failedCalls: number; nativeActivationObservations: number; applicationReports: number; verifiedOutcomes: number; unknownEvidence: number; transfers: Map<string, { kind: string; skillId: string; logicalId?: string; path?: string; total: number; ranges: [number, number][] }> }>();
  for (const trace of traces) {
    const taskKey = `${trace.caseId ?? ''}\0${trace.runId}`;
    const task = tasks.get(taskKey) ?? { ...(trace.caseId ? { caseId: trace.caseId } : {}), harnesses: new Set<string>(), discoveredSkills: new Set<string>(), selectedSkills: new Set<string>(), failedCalls: 0, nativeActivationObservations: 0, applicationReports: 0, verifiedOutcomes: 0, unknownEvidence: 0, transfers: new Map() };
    task.harnesses.add(trace.harness);
    if (trace.event === 'discovered' || trace.event === 'recommended') for (const id of trace.skillIds) task.discoveredSkills.add(id);
    if (trace.event === 'selected') for (const id of trace.skillIds) task.selectedSkills.add(id);
    if (!trace.success) task.failedCalls++;
    if (trace.event === 'native-activation-observed') task.nativeActivationObservations++;
    if (trace.event === 'application-reported') task.applicationReports++;
    if (trace.event === 'task-outcome-verified') task.verifiedOutcomes++;
    if (trace.event === 'legacy-ambiguous' || trace.event === 'instructions-delivery-unverified' || trace.event === 'resource-delivery-unverified') task.unknownEvidence++;
    const delivery = trace.success ? trace.delivery : undefined;
    if (delivery && Number.isSafeInteger(delivery.offset) && Number.isSafeInteger(delivery.deliveredCharacters) && Number.isSafeInteger(delivery.totalCharacters) && delivery.offset >= 0 && delivery.deliveredCharacters >= 0 && delivery.totalCharacters >= 0 && delivery.offset + delivery.deliveredCharacters <= delivery.totalCharacters) {
      const key = `${delivery.kind}\0${delivery.logicalId ?? ''}\0${delivery.skillId}\0${delivery.path ?? ''}\0${delivery.sha256}`;
      const transfer = task.transfers.get(key) ?? { kind: delivery.kind, skillId: delivery.skillId, ...(delivery.logicalId ? { logicalId: delivery.logicalId } : {}), ...(delivery.path ? { path: delivery.path } : {}), total: delivery.totalCharacters, ranges: [] };
      if (transfer.total === delivery.totalCharacters) transfer.ranges.push([delivery.offset, delivery.offset + delivery.deliveredCharacters]);
      task.transfers.set(key, transfer);
    }
    tasks.set(taskKey, task);
  }
  return [...tasks.values()].map(task => {
    const completeInstructions: { skillId: string; logicalId?: string }[] = [], partialInstructions: { skillId: string; logicalId?: string }[] = [];
    const completeResources: { skillId: string; logicalId?: string; path: string }[] = [], partialResources: { skillId: string; logicalId?: string; path: string }[] = [];
    for (const transfer of task.transfers.values()) {
      const ranges = transfer.ranges.sort((a, b) => a[0] - b[0]);
      let end = 0;
      for (const [from, to] of ranges) { if (from > end) break; end = Math.max(end, to); }
      const complete = transfer.total === 0 || end === transfer.total;
      const identity = { skillId: transfer.skillId, ...(transfer.logicalId ? { logicalId: transfer.logicalId } : {}) };
      if (transfer.kind === 'instructions' || transfer.kind === 'package') (complete ? completeInstructions : partialInstructions).push(identity);
      if (transfer.kind === 'resource' && transfer.path) (complete ? completeResources : partialResources).push({ ...identity, path: transfer.path });
    }
    return { ...(task.caseId ? { caseId: task.caseId } : {}), harnesses: [...task.harnesses].sort(), discoveredSkills: [...task.discoveredSkills].sort(), selectedSkills: [...task.selectedSkills].sort(), completeInstructions, partialInstructions, completeResources, partialResources, failedCalls: task.failedCalls, nativeActivationObservations: task.nativeActivationObservations, applicationReports: task.applicationReports, verifiedOutcomes: task.verifiedOutcomes, unknownEvidence: task.unknownEvidence };
  });
}

type HookActivityRow = { invoked_at: string; session_hash: string | null; selected: string; delivered: string; skipped: string; estimated_tokens: number; latency_ms: number; error: string | null; fallback: string | null };

function parseHookActivity(row: HookActivityRow): HookActivity | undefined {
  try {
    const selected = JSON.parse(row.selected) as HookActivity['selected'];
    const rawDelivered = JSON.parse(row.delivered) as (string | HookActivity['delivered'][number])[];
    const delivered = rawDelivered.map(item => typeof item === 'string' ? { id: item, mode: 'instructions' as const } : item);
    const skipped = JSON.parse(row.skipped) as HookActivity['skipped'];
    const validId = (id: unknown): boolean => typeof id === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id);
    if (typeof row.invoked_at !== 'string' || !Array.isArray(selected) || selected.some(item => !item || !validId(item.id) || !/^[a-f0-9]{64}$/.test(item.sha256)) || !Array.isArray(delivered) || delivered.some(item => !item || !validId(item.id) || !['instructions', 'discovery'].includes(item.mode)) || !Array.isArray(skipped) || skipped.some(item => !item || !validId(item.id) || typeof item.reason !== 'string') || !Number.isSafeInteger(row.estimated_tokens) || row.estimated_tokens < 0 || !Number.isFinite(row.latency_ms) || row.latency_ms < 0) return undefined;
    return { invokedAt: row.invoked_at, ...(row.session_hash ? { sessionHash: row.session_hash } : {}), selected, delivered, skipped, estimatedTokens: row.estimated_tokens, latencyMs: row.latency_ms, ...(row.error ? { error: row.error } : {}), ...(row.fallback ? { fallback: row.fallback } : {}) };
  } catch { return undefined; }
}

function hookActivity(home: string, limit: number, sessionHash?: string): HookActivity[] {
  const rows: HookActivityRow[] = [];
  for (const path of [join(home, 'hook-activity.sqlite'), join(home, 'index.sqlite')]) {
    if (!existsSync(path)) continue;
    const read=(db:DatabaseSync)=>{
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hook_activity'").get()) return;
      const query = sessionHash
        ? 'SELECT invoked_at, session_hash, selected, delivered, skipped, estimated_tokens, latency_ms, error, fallback FROM hook_activity WHERE session_hash = ? ORDER BY id DESC LIMIT ?'
        : 'SELECT invoked_at, session_hash, selected, delivered, skipped, estimated_tokens, latency_ms, error, fallback FROM hook_activity ORDER BY id DESC LIMIT ?';
      rows.push(...(sessionHash ? db.prepare(query).all(sessionHash, limit) : db.prepare(query).all(limit)) as HookActivityRow[]);
    };
    if(path===join(home,'hook-activity.sqlite'))withHookActivityStore(home,true,read);
    else {
      const db=openPrivateStoreDb(path,{readOnly:true});
      try{read(db);}finally{db.close();}
    }
  }
  return rows.flatMap(row => { const activity = parseHookActivity(row); return activity ? [activity] : []; }).sort((a, b) => b.invokedAt.localeCompare(a.invokedAt));
}

export function isExecutableResource(path: string, packagePath?: string): boolean {
  if (/\.(?:sh|bash|zsh|fish|py|pyw|js|mjs|cjs|ts|tsx|jsx|rb|pl|php|ps1|bat|cmd|exe|bin|jar)$/i.test(path)) return true;
  try { return Boolean(packagePath && (statSync(join(packagePath, path)).mode & 0o111)); } catch { return false; }
}

export function recordHookActivity(activity: HookActivity, home = dataHome()): void {
  prepareHookActivityHome(home);
  withHookActivityStore(home,false,db=>{
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS hook_activity (id INTEGER PRIMARY KEY, invoked_at TEXT NOT NULL, session_hash TEXT, selected TEXT NOT NULL, delivered TEXT NOT NULL, skipped TEXT NOT NULL, estimated_tokens INTEGER NOT NULL, latency_ms REAL NOT NULL, error TEXT, fallback TEXT); CREATE INDEX IF NOT EXISTS hook_activity_session_id ON hook_activity(session_hash, id)');
    db.prepare('INSERT INTO hook_activity (invoked_at, session_hash, selected, delivered, skipped, estimated_tokens, latency_ms, error, fallback) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(activity.invokedAt, activity.sessionHash ?? null, JSON.stringify(activity.selected), JSON.stringify(activity.delivered), JSON.stringify(activity.skipped), activity.estimatedTokens, activity.latencyMs, activity.error ?? null, activity.fallback ?? null);
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
  });
}

export function recentHookActivity(limit = 20, home = dataHome()): HookActivity[] {
  const boundedLimit = Number.isSafeInteger(limit) ? Math.max(1, Math.min(limit, 200)) : 20;
  return hookActivity(home, boundedLimit).slice(0, boundedLimit);
}

export function lastHookActivityForSession(sessionHash: string, home = dataHome()): HookActivity | undefined {
  if (!/^[a-f0-9]{64}$/.test(sessionHash)) return undefined;
  return hookActivity(home, 1, sessionHash)[0];
}

type IndexedSearchRow = Pick<SkillRecord, 'id' | 'name' | 'description' | 'sha256'> & { score: number; record_json: string; preferred: number; search_body: string };

export type SearchHit = Pick<SkillRecord, 'id' | 'name' | 'description' | 'sha256'> & { score: number; logicalId?: string; namespace?: string; version?: string | null; contentHash?: string; selected?: boolean; pinned?: boolean; archived?: boolean; runtimeEligible?: boolean };

/** FTS query against an already-admitted private SQLite read transaction. */
function querySearchRows(db: DatabaseSync, query: string, limit: number, trustedOnly: boolean, includePartialMatches = false): IndexedSearchRow[] {
  const rawTerms = [...new Set(query.match(/[\p{L}\p{N}_-]+/gu) ?? [])];
  if (!rawTerms.length) return [];
  const terms = rawTerms.slice(0, 40);
  const phrases = terms.map(term => `"${term.replaceAll('"', '""')}"*`);
  const trusted = trustedOnly ? ' AND s.runtime_trusted = 1 AND s.instruction_loading = 1 AND s.runtime_eligible = 1' : '';
  const select = `SELECT s.id, s.name, s.description, s.sha256, s.record_json, s.preferred, skill_search.body AS search_body, rank AS score FROM skill_search JOIN skills s USING (id) WHERE skill_search MATCH ?${trusted} ORDER BY rank LIMIT ?`;
  const cap = Math.max(1, Math.min(limit, 100));
  if (phrases.length > 1) {
    const exact = db.prepare(select).all(phrases.join(' AND '), cap) as IndexedSearchRow[];
    if (exact.length) {
      if (!includePartialMatches || exact.length >= cap) return exact;
      const ids = new Set(exact.map(row => row.id));
      const partial = db.prepare(select).all(phrases.join(' OR '), cap) as IndexedSearchRow[];
      return [...exact, ...partial.filter(row => !ids.has(row.id))].slice(0, cap);
    }
  }
  return db.prepare(select).all(phrases.join(' OR '), cap) as IndexedSearchRow[];
}

function searchRows(query: string, limit: number, home: string, trustedOnly: boolean, includePartialMatches = false): IndexedSearchRow[] {
  if (!query.trim()) throw new Error('Search query cannot be empty.');
  syncIndexIfStale(home);
  const db = openPrivateStoreDb(join(home, 'index.sqlite'), { readOnly: true });
  try { return withCurrentIndex(db, home, () => querySearchRows(db, query, limit, trustedOnly, includePartialMatches)); }
  finally { db.close(); }
}

function withCurrentIndex<T>(db: DatabaseSync, home: string, query: () => T): T {
  const signature = registrySignature(home);
  db.exec('BEGIN;');
  try {
    const indexed = db.prepare("SELECT value FROM index_state WHERE key = 'registry_signature'").get() as { value: string } | undefined;
    if (indexed?.value !== signature) throw new Error('Search index changed; retry the search.');
    const result = query();
    if (registrySignature(home) !== signature) throw new Error('Registry changed during search; retry the request.');
    db.exec('COMMIT;');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { /* Preserve the original query error. */ }
    throw error;
  }
}

export function searchIndex(query: string, limit = 20, home = dataHome(), trustedOnly = false): SearchHit[] {
  return searchRows(query, limit, home, trustedOnly).map(({ record_json: _record, preferred: _preferred, search_body: _body, ...hit }) => hit);
}

export function searchTrustedSkills(query: string, limit = 100, home = dataHome()): (SearchHit & { preferred: boolean; skill: SkillRecord; textMatches: string[]; searchText: string })[] {
  const allTerms = [...new Set(query.match(/[\p{L}\p{N}_-]+/gu) ?? [])].map(term => term.toLowerCase());
  const terms = allTerms.slice(0, 48);
  if (!query.trim()) throw new Error('Search query cannot be empty.');
  // FTS and metadata are one logical search. Keep both under the same
  // already-qualified private index handle and exact registry revision
  // fence. Opening and qualifying a second SQLite snapshot is redundant,
  // especially on Windows, and could merge results from different revisions.
  syncIndexIfStale(home);
  const db = openPrivateStoreDb(join(home, 'index.sqlite'), { readOnly: true });
  try {
    return withCurrentIndex(db, home, () => {
      const indexed = querySearchRows(db, query, limit, true, true).map(({ record_json, preferred, search_body, ...hit }) => {
        const wordSet = new Set(search_body.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? []);
        const uniqueWords = [...wordSet];
        const textMatches = terms.filter(term => wordSet.has(term) || (term.length >= 4 && uniqueWords.some(word => word.startsWith(term))));
        return { ...hit, preferred: preferred === 1, skill: JSON.parse(record_json) as SkillRecord, textMatches, searchText: search_body };
      });
      const prefixes = [...new Set(terms.flatMap(term => term.length >= 5 ? [term, term.slice(0, -1)] : [term]).filter(term => term.length >= 2))].slice(0, 36);
      if (!prefixes.length) return indexed.filter((hit, index) => indexed.findIndex(row => row.id === hit.id) === index).slice(0, Math.max(1, Math.min(limit, 100)));
      const conditions = prefixes.flatMap(() => ['lower(s.name) LIKE ?', 'lower(s.description) LIKE ?']);
      const rank = prefixes.flatMap(() => ['(lower(s.name) LIKE ?)', '(lower(s.description) LIKE ?)']).join(' + ');
      const trusted = ' AND s.runtime_trusted = 1 AND s.instruction_loading = 1 AND s.runtime_eligible = 1';
      const rows = db.prepare(`SELECT s.id, s.name, s.description, s.sha256, s.record_json, s.preferred FROM skills s WHERE (${conditions.join(' OR ')})${trusted} ORDER BY (${rank}) DESC, s.id LIMIT ?`).all(...prefixes.flatMap(term => [`%${term}%`, `%${term}%`]), ...prefixes.flatMap(term => [`%${term}%`, `%${term}%`]), Math.max(1, Math.min(limit, 100))) as IndexedSearchRow[];
      const metadata = rows.map(({ record_json, preferred, ...hit }) => ({ ...hit, score: 0, preferred: preferred === 1, skill: JSON.parse(record_json) as SkillRecord, textMatches: [], searchText: `${hit.name} ${hit.description}` }));
      const byId = new Map<string, (typeof indexed)[number]>(metadata.map(hit => [hit.id, hit]));
      for (const hit of indexed) if (!byId.has(hit.id)) byId.set(hit.id, hit);
      return [...byId.values()].slice(0, Math.max(1, Math.min(limit, 100)));
    });
  } finally { db.close(); }
}

export function indexedTrustedSkill(id: string, home = dataHome()): SkillRecord | undefined {
  syncIndexIfStale(home);
  const db = openPrivateStoreDb(join(home, 'index.sqlite'), { readOnly: true });
  try { return withCurrentIndex(db, home, () => {
    const row = db.prepare('SELECT record_json FROM skills WHERE id = ? AND runtime_trusted = 1 AND instruction_loading = 1 AND runtime_eligible = 1').get(id) as { record_json: string } | undefined;
    if (!row) return undefined;
    const skill = JSON.parse(row.record_json) as SkillRecord;
    return runtimeEligibility(readRegistryReadOnly(home), skill).eligible ? skill : undefined;
  }); } finally { db.close(); }
}

export function findIndexedTrustedSkill(reference: string, home = dataHome()): SkillRecord | undefined {
  syncIndexIfStale(home);
  const db = openPrivateStoreDb(join(home, 'index.sqlite'), { readOnly: true });
  try { return withCurrentIndex(db, home, () => {
    const row = db.prepare('SELECT record_json FROM skills WHERE (id = ? OR name = ?) AND runtime_trusted = 1 AND instruction_loading = 1 AND runtime_eligible = 1 ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, id LIMIT 1').get(reference, reference, reference) as { record_json: string } | undefined;
    if (!row) return undefined;
    const skill = JSON.parse(row.record_json) as SkillRecord;
    return runtimeEligibility(readRegistryReadOnly(home), skill).eligible ? skill : undefined;
  }); } finally { db.close(); }
}
