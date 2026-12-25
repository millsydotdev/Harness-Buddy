import { constants, fstatSync, lstatSync, openSync, closeSync, readSync } from 'node:fs';
import { join } from 'node:path';
import semver from 'semver';
import { BUILD_ID, NODE_ENGINE, PRODUCT_VERSION, REGISTRY_SCHEMA_VERSIONS, SOURCE_REGISTRY_SCHEMA_VERSIONS } from './product.js';

const readBoundedRegularFile = (path: string, maximum: number, expected?: ReturnType<typeof lstatSync>): Buffer => {
  const initial = lstatSync(path);
  if (!initial.isFile() || initial.isSymbolicLink() || initial.size > maximum || expected && (expected.dev !== initial.dev || expected.ino !== initial.ino)) throw new Error('Invalid bounded metadata file.');
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const fd = openSync(path, flags);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > maximum || opened.ino !== initial.ino || opened.dev !== initial.dev) throw new Error('Metadata file changed during inspection.');
    const bytes = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) throw new Error('Short metadata read.');
      offset += count;
    }
    const current = lstatSync(path);
    if (!current.isFile() || current.isSymbolicLink() || current.ino !== opened.ino || current.dev !== opened.dev) throw new Error('Metadata file was replaced during inspection.');
    return bytes;
  } finally { closeSync(fd); }
};

const inspectJsonVersion = (path: string, maximum: number): { state: 'missing' | 'valid' | 'invalid'; version?: number; entryCount?: number } => {
  let initial: ReturnType<typeof lstatSync>;
  try { initial = lstatSync(path); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { state: 'missing' } : { state: 'invalid' }; }
  try {
    const bytes = readBoundedRegularFile(path, maximum, initial);
    const value = JSON.parse(bytes.toString('utf8')) as { version?: unknown; skills?: unknown; capabilities?: unknown; packageVersions?: unknown; sources?: unknown };
    if (!value || !Number.isSafeInteger(value.version) || (value.version as number) < 1) return { state: 'invalid' };
    if (path.endsWith('registry.json') && [1, 2, 3, 4].includes(value.version as number) && (!Array.isArray(value.skills) || value.version === 3 && !Array.isArray(value.capabilities) || value.version === 4 && (!Array.isArray(value.capabilities) || !Array.isArray(value.packageVersions)))) return { state: 'invalid', version: value.version as number };
    if (path.endsWith('approved-sources.json') && [1, 2, 3].includes(value.version as number) && !Array.isArray(value.sources)) return { state: 'invalid', version: value.version as number };
    return { state: 'valid', version: value.version as number, ...(Array.isArray(value.sources) ? { entryCount: value.sources.length } : {}) };
  } catch {
    return { state: 'invalid' };
  }
};

export function compatibilityReport(home: string, serverVersion?: string, serverBuildId?: string): Record<string, unknown> {
  const registry = inspectJsonVersion(join(home, 'registry.json'), 16 * 1024 * 1024);
  const sources = inspectJsonVersion(join(home, 'approved-sources.json'), 512 * 1024);
  let journalVersion: number | undefined;
  const journalPath = join(home, 'registry-transaction.json');
  let isolatedRestoreIncomplete = false;
  try { lstatSync(join(home, 'restore-incomplete.json')); isolatedRestoreIncomplete = true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') isolatedRestoreIncomplete = true; }
  let transactionPending = false;
  let journalState: 'missing' | 'valid' | 'invalid' = 'missing';
  try {
    const stat = lstatSync(journalPath);
    transactionPending = true;
    journalState = 'invalid';
    if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 34 * 1024 * 1024) {
      const bytes = readBoundedRegularFile(journalPath, 34 * 1024 * 1024, stat);
      const entry = JSON.parse(bytes.toString('utf8')) as { id?: unknown; expectedRevision?: unknown; before?: unknown; after?: unknown; state?: unknown; operations?: unknown; moves?: unknown };
      const operations = entry.operations ?? entry.moves ?? [];
      const revisionValid = entry.expectedRevision === undefined || entry.expectedRevision === null || typeof entry.expectedRevision === 'string' && entry.expectedRevision.length <= 256;
      const operationsValid = Array.isArray(operations) && operations.length <= 20_000 && operations.every(operation => {
        if (!operation || typeof operation !== 'object' || Array.isArray(operation)) return false;
        const row = operation as Record<string, unknown>;
        if (entry.operations === undefined) return typeof row.staged === 'string' && typeof row.target === 'string';
        if (row.kind === 'add') return typeof row.staged === 'string' && typeof row.target === 'string';
        if (row.kind === 'replace') return typeof row.staged === 'string' && typeof row.target === 'string' && typeof row.rollback === 'string';
        if (row.kind === 'remove') return typeof row.target === 'string' && typeof row.rollback === 'string';
        return false;
      });
      if (typeof entry.id !== 'string' || !/^transaction-[a-f0-9-]{36}$/.test(entry.id) || typeof entry.after !== 'string' || Buffer.byteLength(entry.after) > 16 * 1024 * 1024 || (entry.before !== null && typeof entry.before !== 'string') || typeof entry.before === 'string' && Buffer.byteLength(entry.before) > 16 * 1024 * 1024 || !revisionValid || entry.state !== undefined && !['prepared', 'committing', 'reconciled'].includes(entry.state as string) || !operationsValid) throw new Error('Invalid transaction journal structure.');
      const pending = JSON.parse(entry.after) as { version?: unknown };
      if (Number.isSafeInteger(pending.version) && (pending.version as number) > 0) journalVersion = pending.version as number;
      journalState = 'valid';
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { transactionPending = true; journalState = 'invalid'; }
  }
  const detectedRegistrySchema = registry.version ?? journalVersion;
  const registrySupported = (registry.state === 'valid' ? REGISTRY_SCHEMA_VERSIONS.includes(registry.version as typeof REGISTRY_SCHEMA_VERSIONS[number]) : registry.state === 'missing') && (journalVersion === undefined || REGISTRY_SCHEMA_VERSIONS.includes(journalVersion as typeof REGISTRY_SCHEMA_VERSIONS[number]));
  const sourceSupported = sources.state === 'missing' || sources.state === 'valid' && SOURCE_REGISTRY_SCHEMA_VERSIONS.includes(sources.version as typeof SOURCE_REGISTRY_SCHEMA_VERSIONS[number]);
  const registryState = registry.state === 'invalid' ? 'invalid-or-corrupt' : [registry.version, journalVersion].some(version => version !== undefined && version > Math.max(...REGISTRY_SCHEMA_VERSIONS)) ? 'unsupported-newer' : registry.state;
  const sourceRegistryState = sources.state === 'invalid' ? 'invalid-or-corrupt' : sources.version !== undefined && sources.version > Math.max(...SOURCE_REGISTRY_SCHEMA_VERSIONS) ? 'unsupported-newer' : sources.state;
  return {
    schemaVersion: 1,
    productVersion: PRODUCT_VERSION,
    buildId: BUILD_ID,
    cliVersion: PRODUCT_VERSION,
    mcpServerVersion: PRODUCT_VERSION,
    nodeVersion: process.versions.node,
    requiredNode: NODE_ENGINE,
    nodeCompatible: semver.satisfies(process.versions.node, NODE_ENGINE),
    supportedRegistrySchemas: REGISTRY_SCHEMA_VERSIONS,
    detectedRegistrySchema: detectedRegistrySchema ?? null,
    pendingRegistrySchema: journalVersion ?? null,
    registryState,
    registryCompatible: registrySupported,
    migrationRequired: registry.state === 'valid' && registry.version !== 4 && registrySupported,
    supportedSourceRegistrySchemas: SOURCE_REGISTRY_SCHEMA_VERSIONS,
    detectedSourceRegistrySchema: sources.version ?? null,
    detectedSourceCount: sources.entryCount ?? null,
    sourceRegistryState,
    sourceRegistryCompatible: sourceSupported,
    sourceMigrationRequired: sources.state === 'valid' && (sources.version ?? 3) < 3,
    recoveryRequired: transactionPending || isolatedRestoreIncomplete,
    ...(isolatedRestoreIncomplete ? { isolatedRestoreIncomplete: true } : {}),
    transactionJournalState: journalState,
    ...(serverVersion === undefined ? {} : { serverVersion, cliServerMismatch: serverVersion !== PRODUCT_VERSION }),
    ...(serverBuildId === undefined ? {} : { serverBuildId, buildIdMismatch: serverBuildId !== BUILD_ID })
  };
}
