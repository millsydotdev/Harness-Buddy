import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

// Cooperating HB writers share an exclusive physical-target sibling and a
// registry package lease. No PID expiry, stale takeover or same-UID CAS claim.
type NativeWriterToken = object;
export type { NativeWriterToken };
type Held = { path: string; receipt: string; dev: number; ino: number };
type Lease = { home: string; target?: string; locks: Held[]; mutated: boolean };
const active = new WeakMap<NativeWriterToken, Lease>();
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

// An incomplete isolated restore has no admitted live package authority.
// Presence alone (including a dangling link or directory) is a refusal.
// Never read marker bytes, remove it, or treat an unreadable marker as absent.
function assertRestoreComplete(home:string):void {
  try { lstatSync(join(home,'restore-incomplete.json')); }
  catch(error) {
    if (missing(error)) return;
    throw new Error('Incomplete restore marker could not be checked; native writer refused.',{cause:error});
  }
  throw new Error('Incomplete restore marker exists; native writer refused until recovery is explicitly resolved.');
}

function canonicalDirectory(path: string, create: boolean): string {
  const full = resolve(path);
  const chain: string[] = [];
  for (let cursor = full; ; cursor = dirname(cursor)) {
    chain.push(cursor);
    if (cursor === dirname(cursor)) break;
  }
  for (const cursor of chain.reverse()) {
    try {
      const row = lstatSync(cursor);
      if (!row.isDirectory() || row.isSymbolicLink() || realpathSync(cursor) !== cursor) throw new Error('Native writer authority is not an ordinary canonical directory.');
    } catch (error) {
      if (!missing(error) || !create) throw error;
      try { mkdirSync(cursor, { mode: 0o700 }); } catch (failure) { if ((failure as NodeJS.ErrnoException).code !== 'EEXIST') throw failure; }
      const row = lstatSync(cursor);
      if (!row.isDirectory() || row.isSymbolicLink() || realpathSync(cursor) !== cursor) throw new Error('Native writer authority changed during directory preparation.');
    }
  }
  return full;
}

function syncParent(path: string): void {
  // Native Windows directory handles do not support this POSIX durability
  // primitive. The exclusive lock contents are still fsynced on all hosts.
  if (process.platform === 'win32') return;
  const fd = openSync(dirname(path), 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function acquire(path: string, operation: string, owner: { operationId: string; registryKey: string; targetKey: string | null }, role: 'registry' | 'target'): Held {
  // A crash during receipt creation leaves the exclusive file itself as a
  // durable fence. Never infer ownership from a PID, age or a partial record.
  let fd: number;
  try { fd = openSync(path, 'wx', 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Native writer is busy or requires explicit interrupted-operation recovery.');
    throw error;
  }
  const receipt = JSON.stringify({ version: 1, operation, role, ...owner }) + '\n';
  try {
    writeFileSync(fd, receipt);
    fsyncSync(fd);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Native writer lease identity is uncertain.');
    syncParent(path);
    return { path, receipt, dev: stat.dev, ino: stat.ino };
  } finally { closeSync(fd); }
}

function verify(lock: Held): void {
  const fd = openSync(lock.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const row = fstatSync(fd), current = lstatSync(lock.path);
    if (!row.isFile() || row.nlink !== 1 || row.size !== Buffer.byteLength(lock.receipt) ||
      current.isSymbolicLink() || current.nlink !== 1 || current.dev !== lock.dev || current.ino !== lock.ino ||
      row.dev !== lock.dev || row.ino !== lock.ino || readFileSync(fd, 'utf8') !== lock.receipt) {
      throw new Error('Native writer lease changed; automatic release refused.');
    }
  } finally { closeSync(fd); }
}
function release(lock: Held): void {
  verify(lock);
  unlinkSync(lock.path);
  syncParent(lock.path);
}

// Older catalogue journals predate the exclusive writer lease. Refuse all
// writers in that registry until an outstanding journal is reviewed, rather
// than treating an unknown target or interrupted cleanup as safe.
function assertLegacyRecoveryClear(home: string): void {
  const directory = join(home, 'native-catalogue-plans');
  try { canonicalDirectory(directory, false); } catch (error) { if (missing(error)) return; throw error; }
  const handle = opendirSync(directory);
  let entries = 0, bytes = 0;
  try {
    for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
      if (++entries > 20000) throw new Error('Native catalogue recovery inventory exceeds its review limit.');
      if (!/^[a-f0-9-]{36}\.json$/.test(entry.name)) continue;
      const path = join(directory, entry.name);
      const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const row = fstatSync(fd);
        if (!row.isFile() || row.nlink !== 1 || row.size > 8 * 1024 * 1024) throw new Error('Native catalogue recovery record is unreadable.');
        bytes += row.size;
        if (bytes > 128 * 1024 * 1024) throw new Error('Native catalogue recovery inventory exceeds its review limit.');
        const content = Buffer.alloc(row.size);
        let offset = 0;
        while (offset < content.length) {
          const count = readSync(fd, content, offset, content.length-offset, offset);
          if (!count) throw new Error('Native catalogue recovery record changed during read.');
          offset += count;
        }
        const after = fstatSync(fd), current = lstatSync(path);
        if (readSync(fd,Buffer.alloc(1),0,1,offset) !== 0 || after.size !== row.size || after.nlink !== 1 || after.mtimeMs !== row.mtimeMs || after.ctimeMs !== row.ctimeMs || current.dev !== row.dev || current.ino !== row.ino || current.nlink !== 1 || current.isSymbolicLink()) throw new Error('Native catalogue recovery record changed during read.');
        const saved = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(content)) as { version?: number; state?: string };
        if (saved.version !== 1 || !['prepared','applied','applying','recovery-required'].includes(saved.state ?? '')) throw new Error('Native catalogue recovery record is malformed.');
        if (saved.state === 'applying' || saved.state === 'recovery-required') throw new Error('Previous native catalogue mutation needs recovery; explicit review required.');
      } finally { closeSync(fd); }
    }
  } finally { handle.closeSync(); }
}

export function assertNativeWriter(token: NativeWriterToken | undefined, home: string, target?: string): asserts token is NativeWriterToken {
  const lease = token && active.get(token);
  if (!lease || lease.home !== resolve(home) || (target !== undefined && lease.target !== resolve(target))) throw new Error('Exact native writer lease is required.');
  assertRestoreComplete(lease.home);
  for (const lock of lease.locks) verify(lock);
}

export function markNativeWriterMutation(token: NativeWriterToken): void {
  const lease = active.get(token);
  if (!lease) throw new Error('Exact native writer lease is required.');
  assertRestoreComplete(lease.home);
  for (const lock of lease.locks) verify(lock);
  lease.mutated = true;
}

export function withNativeWriter<T>(home: string, target: string | undefined, operation: string, run: (token: NativeWriterToken) => T, parent?: NativeWriterToken): T {
  if (parent) {
    assertNativeWriter(parent, home, target);
    const value=run(parent);
    assertNativeWriter(parent,home,target);
    return value;
  }
  const registry = canonicalDirectory(home, false);
  assertRestoreComplete(registry);
  const physicalTarget = target === undefined ? undefined : resolve(target);
  const token: NativeWriterToken = Object.freeze({});
  const lease: Lease = { home: registry, ...(physicalTarget === undefined ? {} : { target: physicalTarget }), locks: [], mutated: false };
  active.set(token, lease);
  let success = false;
  const owner = { operationId: randomUUID(), registryKey: createHash('sha256').update(registry).digest('hex'), targetKey: physicalTarget === undefined ? null : createHash('sha256').update(physicalTarget).digest('hex') };
  try {
    // All operations take registry before target; contention never waits.
    lease.locks.push(acquire(join(registry, '.native-package-writer.lock'), operation, owner, 'registry'));
    assertRestoreComplete(registry);
    assertLegacyRecoveryClear(registry);
    assertRestoreComplete(registry);
    if (physicalTarget !== undefined) {
      const parentDirectory = canonicalDirectory(dirname(physicalTarget), true);
      // Lock outside the target tree so exact saved tree hashes do not change.
      // Scope and harness are deliberately absent from the physical key.
      const hash = createHash('sha256').update(physicalTarget).digest('hex');
      lease.locks.push(acquire(join(parentDirectory, '.hb-native-target-' + hash + '.lock'), operation, owner, 'target'));
    }
    assertNativeWriter(token,registry,physicalTarget);
    const value = run(token);
    // If an incomplete marker appeared during a mutation, keep our exact
    // leases and report failure, never advertise a completed write.
    assertNativeWriter(token,registry,physicalTarget);
    success = true;
    return value;
  } finally {
    active.delete(token);
    // A thrown operation after the mutation boundary retains both fences.
    // Read-only/preflight refusal releases only the exact leases we acquired.
    if (success || !lease.mutated) for (const lock of [...lease.locks].reverse()) release(lock);
  }
}
