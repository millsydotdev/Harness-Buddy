import { lstatSync, openSync, closeSync, readSync } from 'node:fs';
import { join } from 'node:path';
import semver from 'semver';
import { BUILD_ID, NODE_ENGINE, PRODUCT_VERSION, REGISTRY_SCHEMA_VERSIONS, SOURCE_REGISTRY_SCHEMA_VERSIONS } from './product.js';

const inspectJsonVersion = (path: string, maximum: number): { state: 'missing' | 'valid' | 'invalid'; version?: number; entryCount?: number } => {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maximum) return { state: 'invalid' };
    const fd = openSync(path, 'r');
    let bytes: Buffer;
    try {
      const opened = lstatSync(path);
      if (!opened.isFile() || opened.isSymbolicLink() || opened.size > maximum || opened.ino !== stat.ino || opened.dev !== stat.dev) return { state: 'invalid' };
      bytes = Buffer.alloc(opened.size);
      const count = readSync(fd, bytes, 0, bytes.length, 0);
      if (count !== bytes.length) return { state: 'invalid' };
    } finally { closeSync(fd); }
    const value = JSON.parse(bytes.toString('utf8')) as { version?: unknown; skills?: unknown; capabilities?: unknown; packageVersions?: unknown; sources?: unknown };
    if (!value || !Number.isSafeInteger(value.version) || (value.version as number) < 1) return { state: 'invalid' };
    if (path.endsWith('registry.json') && [1, 2, 3, 4].includes(value.version as number) && (!Array.isArray(value.skills) || value.version === 3 && !Array.isArray(value.capabilities) || value.version === 4 && (!Array.isArray(value.capabilities) || !Array.isArray(value.packageVersions)))) return { state: 'invalid', version: value.version as number };
    if (path.endsWith('approved-sources.json') && [1, 2, 3].includes(value.version as number) && !Array.isArray(value.sources)) return { state: 'invalid', version: value.version as number };
    return { state: 'valid', version: value.version as number, ...(Array.isArray(value.sources) ? { entryCount: value.sources.length } : {}) };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { state: 'missing' } : { state: 'invalid' };
  }
};

export function compatibilityReport(home: string, serverVersion?: string, serverBuildId?: string): Record<string, unknown> {
  const registry = inspectJsonVersion(join(home, 'registry.json'), 16 * 1024 * 1024);
  const sources = inspectJsonVersion(join(home, 'approved-sources.json'), 512 * 1024);
  let journalVersion: number | undefined;
  const journalPath = join(home, 'registry-transaction.json');
  let transactionPending = false;
  let journalState: 'missing' | 'valid' | 'invalid' = 'missing';
  try {
    const stat = lstatSync(journalPath);
    transactionPending = true;
    journalState = 'invalid';
    if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 34 * 1024 * 1024) {
      const fd = openSync(journalPath, 'r');
      try {
        const opened = lstatSync(journalPath);
        if (opened.isFile() && !opened.isSymbolicLink() && opened.size <= 34 * 1024 * 1024 && opened.ino === stat.ino && opened.dev === stat.dev) {
          const bytes = Buffer.alloc(opened.size);
          if (readSync(fd, bytes, 0, bytes.length, 0) === bytes.length) {
            const entry = JSON.parse(bytes.toString('utf8')) as { after?: unknown };
            if (typeof entry.after === 'string') {
              const pending = JSON.parse(entry.after) as { version?: unknown };
              if (Number.isSafeInteger(pending.version)) journalVersion = pending.version as number;
            }
            journalState = 'valid';
          }
        }
      } finally { closeSync(fd); }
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
    recoveryRequired: transactionPending,
    transactionJournalState: journalState,
    ...(serverVersion === undefined ? {} : { serverVersion, cliServerMismatch: serverVersion !== PRODUCT_VERSION }),
    ...(serverBuildId === undefined ? {} : { serverBuildId, buildIdMismatch: serverBuildId !== BUILD_ID })
  };
}
