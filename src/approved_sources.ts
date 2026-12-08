import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dataHome, readRegistry, registryRevision } from './store.js';
import { importSkills, inspectSourceCandidate, installSourceSkill, parseGitSource, previewSource } from './skills.js';
import { diffPackageCandidate } from './lifecycle.js';
import { canonicalSource, logicalPackageId, normalizeSemVer } from './packages.js';
import type { PackageProvenance, SkillRecord } from './types.js';
import { fetchNpmCatalogue, type HttpsTransport } from './sources.js';
import { resolveSkills, type RequiredSkillSelector } from './resolver.js';

export type ApprovedSource = { id: string; generation: string; source: string; approvedAt: string; label: string; type: 'local-directory' | 'local-archive' | 'git' | 'npm' | 'https-archive' | 'npm-tracked'; configRevision: number; canonicalNamespace: string };
type SourceFile = { version: number; sources: ApprovedSource[] };
type Candidate = { id: string; name: string; description: string; sha256: string; reviewReasons?: string[]; declaredVersion?: string; sourceRevision?: string; npmIntegrity?: string; verification?: PackageProvenance['verification'] };
type SourceIndex = { version: 1; entries: { sourceId: string; generation?: string; indexedAt: number; candidates: Candidate[]; configRevision?: number; attemptedAt?: number; failedAt?: number; complete?: boolean; reason?: string; truncated?: boolean }[] };
type UpdatePlan = { version: 1; planId: string; state: 'prepared' | 'expired' | 'stale' | 'applied' | 'failed' | 'recovery-required'; createdAt: string; expiresAt: string; sourceId: string; generation: string; configRevision: number; namespace: string; source: string; acquisitionSource: string; logicalId: string; name: string; candidateId: string; sha256: string; declaredVersion?: string; sourceRevision?: string; npmIntegrity?: string; expectedRegistryRevision: string; currentContentIds: string[]; selectedContentId?: string; pinnedContentId?: string; error?: string };
type UpdatePlanFile = { version: 1; plans: UpdatePlan[] };
const maxSources = 20;
const maxIndexedCandidatesPerSource = 1_000;
const maxPlans = 100;
const indexTtlMs = 15 * 60 * 1000;
const filePath = (home: string): string => join(home, 'approved-sources.json');
const indexPath = (home: string): string => join(home, 'approved-source-index.json');
const planPath = (home: string): string => join(home, 'package-update-plans.json');
const sourceLockPath = (home: string): string => join(home, 'source-state-lock.sqlite');
const sourceId = (source: string): string => `source--${createHash('sha256').update(source).digest('hex').slice(0, 16)}`;
const maxSourceRegistryBytes = 512 * 1024;
const maxSourceIndexBytes = 32 * 1024 * 1024;
const maxPlanBytes = 2 * 1024 * 1024;
const planTtlMs = 7 * 24 * 60 * 60 * 1000;

function currentRegistryRevision(home: string): string | undefined {
  try { return registryRevision(home); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

function withSourceLock<T>(home: string, operation: () => T): T {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(sourceLockPath(home));
  let committed = false;
  try {
    db.exec('PRAGMA busy_timeout=10000; BEGIN IMMEDIATE;');
    const result = operation();
    db.exec('COMMIT;');
    committed = true;
    return result;
  } finally {
    if (!committed) { try { db.exec('ROLLBACK;'); } catch { /* Preserve the source mutation failure. */ } }
    db.close();
  }
}

function sourceTestPoint(point: string, home: string): void {
  if (process.env.SKILL_MANAGER_TESTING !== '1') return;
  if (process.env.SKILL_MANAGER_TEST_KILL_AT === point) process.kill(process.pid, 'SIGKILL');
  if (process.env.SKILL_MANAGER_TEST_PAUSE_AT !== point) return;
  const ready = process.env.SKILL_MANAGER_TEST_READY_FILE;
  const release = process.env.SKILL_MANAGER_TEST_RELEASE_FILE;
  if (!ready || !release) throw new Error('Test barrier requires ready and release marker paths.');
  writeFileSync(ready, `${point}\n`, { mode: 0o600 });
  const deadline = Date.now() + 30_000;
  const signal = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(release)) {
    if (Date.now() >= deadline) throw new Error(`Test barrier timed out at ${point} (${home}).`);
    Atomics.wait(signal, 0, 0, 10);
  }
}

function syncPath(path: string): void {
  const directory = statSync(path).isDirectory();
  if (directory && process.platform === 'win32') return;
  let fd: number | undefined;
  try { fd = openSync(path, directory ? 'r' : 'r+'); fstatSync(fd); fsyncSync(fd); }
  finally { if (fd !== undefined) closeSync(fd); }
}

function normalizeSource(value: string): string {
  if (value.startsWith('npm-track:')) {
    const name = value.slice('npm-track:'.length);
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i.test(name)) throw new Error('Tracked npm sources require a package name, for example npm-track:@scope/name.');
    return `npm-track:${name.toLowerCase()}`;
  }
  if (value.startsWith('npm:')) {
    if (!/^npm:(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*@(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/i.test(value)) throw new Error('Approved npm sources require an exact package version.');
    return value;
  }
  if (/^https:\/\//i.test(value)) {
    let url: URL;
    try { url = new URL(value); } catch { throw new Error('Invalid HTTPS source.'); }
    if (url.username || url.password || url.search || url.hash) throw new Error('Approved source URLs cannot contain credentials, queries, or fragments.');
    if (/\.(?:zip|tgz|tar|tar\.gz)$/i.test(url.pathname)) return url.toString();
    const git = parseGitSource(value);
    if (git && ['github.com', 'gitlab.com'].includes(url.hostname.toLowerCase())) return value.replace(/\/$/, '');
    throw new Error('Approved Git sources must be public GitHub or GitLab URLs; archives must use HTTPS.');
  }
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(value)) throw new Error('Approved remote sources must use HTTPS.');
  if (/^(?:git@|ssh:|git:|file:)/i.test(value)) throw new Error('Approved remote sources must use public HTTPS.');
  const path = resolve(value);
  if (!existsSync(path) || lstatSync(path).isSymbolicLink()) throw new Error('Local approved sources must be existing, non-symlink directories or archives.');
  if (lstatSync(path).isFile() && ['.zip', '.tgz', '.tar', '.gz'].includes(extname(path).toLowerCase())) {
    if (statSync(path).size > 25_000_000) throw new Error('Local archives must be no larger than 25 MB.');
    return realpathSync(path);
  }
  if (!lstatSync(path).isDirectory()) throw new Error('Local approved sources must be existing, non-symlink directories or archives.');
  return realpathSync(path);
}

function sourceType(source: string): ApprovedSource['type'] {
  if (source.startsWith('npm-track:')) return 'npm-tracked';
  if (source.startsWith('npm:')) return 'npm';
  if (/^https:\/\//i.test(source) && /\.(?:zip|tgz|tar|tar\.gz)$/i.test(new URL(source).pathname)) return 'https-archive';
  if (/^https:\/\//i.test(source)) return 'git';
  return ['.zip', '.tgz', '.tar', '.gz'].includes(extname(source).toLowerCase()) ? 'local-archive' : 'local-directory';
}

function sourceNamespace(source: string, type = sourceType(source)): string {
  if (type === 'npm-tracked') return `npm:${source.slice('npm-track:'.length).toLowerCase()}`;
  if (type === 'npm') return `npm:${source.slice(4).split('@').slice(0, -1).join('@').toLowerCase()}`;
  if (type === 'git') {
    const parsed = parseGitSource(source);
    return parsed ? `${parsed.repository.replace(/\.git$/i, '')}${parsed.path ? `/${parsed.path}` : ''}` : source.replace(/\.git$/i, '').replace(/\/$/, '');
  }
  if (type === 'https-archive') return source;
  if (type === 'local-archive') return `local:${createHash('sha256').update(readFileSync(source)).digest('hex')}`;
  return `local:${createHash('sha256').update(resolve(source)).digest('hex')}`;
}

function readApprovedSources(home: string): ApprovedSource[] {
  try {
    const path = filePath(home);
    const file = readFileSync(path);
    if (file.byteLength > maxSourceRegistryBytes) throw new Error('Approved source registry exceeds its 512 KiB limit.');
    const parsed = JSON.parse(file.toString('utf8')) as SourceFile;
    if (![1, 2, 3].includes(parsed.version)) throw new Error('Unsupported approved source registry version. Run `skill-manager compatibility --json` and upgrade Skill-Manager before accessing approved sources.');
    if (!Array.isArray(parsed.sources) || parsed.sources.length > maxSources || parsed.sources.some(source => {
      if (!source || typeof source.id !== 'string' || !/^source--[a-f0-9]{16}$/.test(source.id) || typeof source.source !== 'string' || !source.source || source.source.length > 4096 || (parsed.version === 1 && source.id !== sourceId(source.source)) || typeof source.approvedAt !== 'string') return true;
      if (parsed.version < 3) return false;
      try { return !['local-directory', 'local-archive', 'git', 'npm', 'https-archive', 'npm-tracked'].includes(source.type) || typeof source.label !== 'string' || source.label.length < 1 || source.label.length > 128 || !Number.isSafeInteger(source.configRevision) || source.configRevision < 1 || !/^[a-f0-9-]{36}$/.test(source.generation) || canonicalSource(source.canonicalNamespace) !== source.canonicalNamespace; } catch { return true; }
    }) || new Set(parsed.sources.map(source => source.id)).size !== parsed.sources.length) throw new Error('Invalid approved source registry.');
    return parsed.sources.map(source => {
      const type = source.type ?? sourceType(source.source);
      const generation = typeof source.generation === 'string' ? source.generation : createHash('sha256').update(`legacy-source-generation\0${source.id}\0${source.approvedAt}`).digest('hex').slice(0, 8) + '-0000-4000-8000-' + createHash('sha256').update(source.id).digest('hex').slice(0, 12);
      return { ...source, generation, label: typeof source.label === 'string' ? source.label : source.source.startsWith('npm:') ? source.source.slice(4) : source.source.split('/').filter(Boolean).at(-1) ?? 'Local source', type, configRevision: Number.isSafeInteger(source.configRevision) ? source.configRevision : 1, canonicalNamespace: typeof source.canonicalNamespace === 'string' ? source.canonicalNamespace : sourceNamespace(source.source, type) };
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function approvedSources(home = dataHome()): ApprovedSource[] { return withSourceLock(home, () => readApprovedSources(home)); }

export async function approvedSourceVersions(id: string, options: { home?: string; includePrerelease?: boolean; transport?: HttpsTransport } = {}): Promise<{ sourceId: string; sourceType: ApprovedSource['type']; catalogueOnly: true; distTagsAreMutable: true; versions: { version: string; stable: boolean; tarball: string; integrity: string }[]; distTags: Record<string, string> }> {
  const home = options.home ?? dataHome();
  const source = approvedSources(home).find(item => item.id === id);
  if (!source) throw new Error(`Approved source not found: ${id}`);
  if (source.type !== 'npm' && source.type !== 'npm-tracked') throw new Error('Version catalogues are available for npm sources only.');
  const spec = source.source.startsWith('npm-track:') ? source.source.slice('npm-track:'.length) : source.source.slice(4).replace(/@[^@]+$/, '');
  const catalogue = await fetchNpmCatalogue(spec, options.transport);
  const exact = source.type === 'npm' ? source.source.slice(source.source.lastIndexOf('@') + 1) : undefined;
  const versions = catalogue.versions.filter(item => (!exact || item.version === exact) && (options.includePrerelease || item.stable));
  return { sourceId: source.id, sourceType: source.type, catalogueOnly: true, distTagsAreMutable: true, versions, distTags: catalogue.distTags };
}

function writeSources(sources: ApprovedSource[], home: string, point = 'source-registry-before-rename'): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const target = filePath(home);
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try { writeFileSync(temporary, `${JSON.stringify({ version: 3, sources }, null, 2)}\n`, { mode: 0o600, flag: 'wx' }); syncPath(temporary); sourceTestPoint(point, home); renameSync(temporary, target); syncPath(home); }
  finally { rmSync(temporary, { force: true }); }
}

function readSourceIndex(home: string): SourceIndex {
  try {
    const path = indexPath(home);
    const bytes = readFileSync(path);
    if (bytes.byteLength > maxSourceIndexBytes) throw new Error('Approved source metadata index exceeds its 32 MiB limit.');
    const parsed = JSON.parse(bytes.toString('utf8')) as SourceIndex;
    if (parsed.version !== 1 || !Array.isArray(parsed.entries) || parsed.entries.length > maxSources || parsed.entries.some(entry => !entry || typeof entry.sourceId !== 'string' || !/^source--[a-f0-9]{16}$/.test(entry.sourceId) || !Number.isSafeInteger(entry.indexedAt) || entry.indexedAt < 0 || (entry.generation !== undefined && !/^[a-f0-9-]{36}$/.test(entry.generation)) || (entry.configRevision !== undefined && (!Number.isSafeInteger(entry.configRevision) || entry.configRevision < 1)) || (entry.complete !== undefined && typeof entry.complete !== 'boolean') || (entry.truncated !== undefined && typeof entry.truncated !== 'boolean') || (entry.attemptedAt !== undefined && !Number.isSafeInteger(entry.attemptedAt)) || (entry.failedAt !== undefined && !Number.isSafeInteger(entry.failedAt)) || (entry.reason !== undefined && (typeof entry.reason !== 'string' || entry.reason.length > 2000)) || !Array.isArray(entry.candidates) || entry.candidates.length > maxIndexedCandidatesPerSource || entry.candidates.some(candidate => !candidate || typeof candidate.id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(candidate.id) || typeof candidate.name !== 'string' || candidate.name.length > 64 || typeof candidate.description !== 'string' || candidate.description.length > 1024 || !/^[a-f0-9]{64}$/.test(candidate.sha256) || (candidate.reviewReasons !== undefined && (!Array.isArray(candidate.reviewReasons) || candidate.reviewReasons.length > 100 || candidate.reviewReasons.some((reason: unknown) => typeof reason !== 'string' || reason.length > 500))) || (candidate.declaredVersion !== undefined && typeof candidate.declaredVersion !== 'string') || (candidate.sourceRevision !== undefined && typeof candidate.sourceRevision !== 'string') || (candidate.npmIntegrity !== undefined && typeof candidate.npmIntegrity !== 'string') || (candidate.verification !== undefined && !['content-hash', 'npm-integrity', 'git-revision', 'unknown'].includes(candidate.verification))))) throw new Error('Invalid approved source metadata index.');
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, entries: [] };
    throw error;
  }
}

function writeSourceIndex(index: SourceIndex, home: string, point = 'source-index-before-rename'): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const target = indexPath(home);
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try { writeFileSync(temporary, `${JSON.stringify(index)}\n`, { mode: 0o600, flag: 'wx' }); syncPath(temporary); sourceTestPoint(point, home); renameSync(temporary, target); syncPath(home); }
  finally { rmSync(temporary, { force: true }); }
}

function readPlans(home: string): UpdatePlan[] {
  try {
    const bytes = readFileSync(planPath(home));
    if (bytes.byteLength > maxPlanBytes) throw new Error('Update plan store exceeds its 2 MiB limit.');
    const file = JSON.parse(bytes.toString('utf8')) as UpdatePlanFile;
    if (file.version !== 1 || !Array.isArray(file.plans) || file.plans.length > maxPlans || file.plans.some(plan => {
      if (!plan || plan.version !== 1 || !/^update--[a-f0-9]{24}$/.test(plan.planId) || !['prepared', 'expired', 'stale', 'applied', 'failed', 'recovery-required'].includes(plan.state) || !Number.isFinite(Date.parse(plan.createdAt)) || !Number.isFinite(Date.parse(plan.expiresAt)) || !/^source--[a-f0-9]{16}$/.test(plan.sourceId) || !/^[a-f0-9-]{36}$/.test(plan.generation) || !Number.isSafeInteger(plan.configRevision) || plan.configRevision < 1 || typeof plan.namespace !== 'string' || typeof plan.source !== 'string' || typeof plan.acquisitionSource !== 'string' || typeof plan.logicalId !== 'string' || typeof plan.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(plan.candidateId) || !/^[a-f0-9]{64}$/.test(plan.sha256) || !Array.isArray(plan.currentContentIds) || plan.currentContentIds.length > 1000 || plan.currentContentIds.some(id => !/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id)) || typeof plan.expectedRegistryRevision !== 'string' || (plan.npmIntegrity !== undefined && !/^sha512-[A-Za-z0-9+/]{86}==$/.test(plan.npmIntegrity)) || (plan.sourceRevision !== undefined && !/^[a-f0-9]{40,64}$/i.test(plan.sourceRevision))) return true;
      const body = { version: 1, sourceId: plan.sourceId, generation: plan.generation, source: plan.source, acquisitionSource: plan.acquisitionSource, namespace: plan.namespace, configRevision: plan.configRevision, expectedRegistryRevision: plan.expectedRegistryRevision, candidateId: plan.candidateId, sha256: plan.sha256, declaredVersion: plan.declaredVersion, sourceRevision: plan.sourceRevision, npmIntegrity: plan.npmIntegrity, logicalId: plan.logicalId, currentContentIds: plan.currentContentIds, selectedContentId: plan.selectedContentId, pinnedContentId: plan.pinnedContentId };
      return plan.planId !== `update--${createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 24)}`;
    }) || new Set(file.plans.map(plan => plan.planId)).size !== file.plans.length) throw new Error('Invalid update plan store.');
    return file.plans;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}

function writePlans(plans: UpdatePlan[], home: string, point = 'update-plan-before-rename'): void {
  const target = planPath(home);
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify({ version: 1, plans }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    if (statSync(temporary).size > maxPlanBytes) throw new Error('Update plan store exceeds its 2 MiB limit.');
    syncPath(temporary); sourceTestPoint(point, home); renameSync(temporary, target); syncPath(home);
  } finally { rmSync(temporary, { force: true }); }
}

function invalidatePlans(id: string, generation: string, home: string): void {
  const plans = readPlans(home);
  let changed = false;
  const next = plans.map(plan => {
    if (plan.sourceId !== id || plan.generation !== generation || plan.state !== 'prepared') return plan;
    changed = true; return { ...plan, state: 'stale' as const };
  });
  if (changed) writePlans(next, home);
}

export function approveSource(value: string, home = dataHome()): ApprovedSource {
  const source = normalizeSource(value);
  const id = sourceId(source);
  const type = sourceType(source);
  const canonicalNamespace = sourceNamespace(source, type);
  return withSourceLock(home, () => {
    const sources = readApprovedSources(home);
    const existing = sources.find(item => item.id === id);
    if (existing) {
      if (existing.source !== source) throw new Error('Source ID collision detected.');
      writeSources(sources, home);
      return existing;
    }
    if (sources.length >= maxSources) throw new Error(`At most ${maxSources} sources can be approved.`);
    const approved: ApprovedSource = { id, generation: randomUUID(), source, approvedAt: new Date().toISOString(), label: source.startsWith('npm:') || source.startsWith('npm-track:') ? source.replace(/^npm(?:-track)?:/, '') : source.split('/').filter(Boolean).at(-1) ?? source, type, configRevision: 1, canonicalNamespace };
    writeSources([...sources, approved], home);
    return approved;
  });
}

export async function planSourceRelocation(id: string, location: string, home = dataHome()): Promise<{ planId: string; sourceId: string; generation: string; fromType: ApprovedSource['type']; toType: ApprovedSource['type']; configRevision: number; discoveredCount: number; discoveredPackages: { name: string; sha256: string }[]; truncated: boolean; complete: boolean; effects: string[] }> {
  const current = approvedSources(home).find(item => item.id === id);
  if (!current) throw new Error(`Approved source not found: ${id}`);
  if (!['local-directory', 'local-archive'].includes(current.type)) throw new Error('Only local approved sources can be relocated.');
  const next = normalizeSource(location);
  if (sourceType(next) !== current.type) throw new Error('Source relocation cannot change the registered source type.');
  if (approvedSources(home).some(item => item.id !== id && item.source === next)) throw new Error('That location is already registered under another source ID.');
  const preview = await previewSource(next);
  if (!preview.complete) throw new Error(`Relocation target scan is incomplete: ${preview.incompleteReasons.join('; ')}`);
  const body = { sourceId: id, generation: current.generation, from: current.source, to: next, configRevision: current.configRevision, approvedAt: current.approvedAt, discoveredPackages: preview.valid.map(({ id: candidateId, sha256 }) => [candidateId, sha256]).sort(), excluded: preview.excluded.map(item => [item.name, item.reasons]).sort() };
  const planId = `relocate--${createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 24)}`;
  return { planId, sourceId: id, generation: current.generation, fromType: current.type, toType: sourceType(next), configRevision: current.configRevision, discoveredCount: preview.valid.length, discoveredPackages: preview.valid.slice(0, maxIndexedCandidatesPerSource).map(({ name, sha256 }) => ({ name, sha256 })), truncated: preview.valid.length > maxIndexedCandidatesPerSource, complete: preview.complete, effects: ['Acquisition location changes after apply.', 'Stable source ID and package namespace are retained by explicit relocation.', 'Package names alone do not transfer approvals; new hashes remain untrusted.', 'Cached discovery metadata is cleared.', 'Installed package records and trust remain unchanged.'] };
}

export async function applySourceRelocation(id: string, location: string, planId: string, home = dataHome()): Promise<ApprovedSource> {
  const plan = await planSourceRelocation(id, location, home);
  if (plan.planId !== planId) throw new Error('Source relocation plan is stale; preview the relocation again.');
  const next = normalizeSource(location);
  sourceTestPoint('source-relocation-before-publication', home);
  return withSourceLock(home, () => {
    const sources = readApprovedSources(home);
    const current = sources.find(item => item.id === id);
    if (!current || current.generation !== plan.generation || current.configRevision !== plan.configRevision || current.source === next) throw new Error('Source relocation plan is stale; preview the relocation again.');
    if (sources.some(item => item.id !== id && item.source === next)) throw new Error('That location is already registered under another source ID.');
    const updated = { ...current, source: next, type: sourceType(next), configRevision: current.configRevision + 1 };
    writeSources(sources.map(item => item.id === id ? updated : item), home, 'source-relocation-before-rename');
    writeSourceIndex({ version: 1, entries: readSourceIndex(home).entries.filter(entry => entry.sourceId !== id) }, home);
    invalidatePlans(id, current.generation, home);
    return updated;
  });
}

export async function planApprovedUpdate(sourceIdValue: string, candidateId: string, home = dataHome(), requestedVersion?: string, transport?: HttpsTransport): Promise<{ planId: string; sourceId: string; configRevision: number; candidate: { id: string; name: string; sha256: string; declaredVersion?: string; sourceRevision?: string; npmIntegrity?: string; verification: string }; logicalId: string; currentContentIds: string[]; selectedContentId?: string; pinnedContentId?: string; trustChanges: false }> {
  const source = approvedSources(home).find(item => item.id === sourceIdValue);
  if (!source) throw new Error(`Approved source not found: ${sourceIdValue}`);
  const acquisitionSource = source.type === 'npm-tracked' && requestedVersion ? `npm:${source.source.slice('npm-track:'.length)}@${requestedVersion}` : source.source;
  if (source.type === 'npm-tracked' && !requestedVersion) throw new Error('Tracked npm updates require an exact --version selected from sources versions.');
  if (source.type !== 'npm-tracked' && requestedVersion) throw new Error('--version selection is available only for tracked npm sources.');
  if (candidateId && !/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(candidateId)) throw new Error('Invalid skill candidate ID.');
  const preview = await previewSource(acquisitionSource, transport);
  if (!preview.complete) throw new Error(`Source discovery is incomplete: ${preview.incompleteReasons.join('; ')}`);
  const candidate = preview.valid.find(item => (!candidateId || item.id === candidateId) && (!requestedVersion || item.declaredVersion === requestedVersion));
  if (!candidate) throw new Error(`Skill candidate changed or no longer available: ${candidateId}`);
  const registry = readRegistry(home);
  const logicalId = logicalPackageId(source.canonicalNamespace, candidate.name);
  const currentContentIds = registry.packageVersions.filter(item => item.logicalId === logicalId).map(item => item.contentId).sort();
  const lifecycle = registry.packageLifecycle?.packages[logicalId];
  const expectedRegistryRevision = currentRegistryRevision(home) ?? 'empty';
  const body = { version: 1, sourceId: source.id, generation: source.generation, source: source.source, acquisitionSource, namespace: source.canonicalNamespace, configRevision: source.configRevision, expectedRegistryRevision, candidateId: candidate.id, sha256: candidate.sha256, declaredVersion: candidate.declaredVersion, sourceRevision: candidate.sourceRevision, npmIntegrity: candidate.npmIntegrity, logicalId, currentContentIds, selectedContentId: lifecycle?.selectedContentId, pinnedContentId: lifecycle?.pinnedContentId };
  const planId = `update--${createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 24)}`;
  const plan: UpdatePlan = { version: 1, planId, state: 'prepared', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + planTtlMs).toISOString(), sourceId: source.id, generation: source.generation, configRevision: source.configRevision, namespace: source.canonicalNamespace, source: source.source, acquisitionSource, logicalId, name: candidate.name, candidateId: candidate.id, sha256: candidate.sha256, ...(candidate.declaredVersion ? { declaredVersion: candidate.declaredVersion } : {}), ...(candidate.sourceRevision ? { sourceRevision: candidate.sourceRevision } : {}), ...(candidate.npmIntegrity ? { npmIntegrity: candidate.npmIntegrity } : {}), expectedRegistryRevision, currentContentIds, ...(lifecycle?.selectedContentId ? { selectedContentId: lifecycle.selectedContentId } : {}), ...(lifecycle?.pinnedContentId ? { pinnedContentId: lifecycle.pinnedContentId } : {}) };
  withSourceLock(home, () => {
    const current = readApprovedSources(home).find(item => item.id === source.id);
    if (!current || current.generation !== source.generation || current.configRevision !== source.configRevision) throw new Error('Source changed while preparing the update; refresh and retry.');
    const plans = readPlans(home).filter(item => item.state !== 'expired' && Date.parse(item.expiresAt) > Date.now()).filter(item => item.planId !== planId);
    if (plans.length >= maxPlans) throw new Error(`At most ${maxPlans} active update plans may be retained.`);
    writePlans([...plans, plan], home);
  });
  return { planId, sourceId: source.id, configRevision: source.configRevision, candidate: { id: candidate.id, name: candidate.name, sha256: candidate.sha256, ...(candidate.declaredVersion ? { declaredVersion: candidate.declaredVersion } : {}), ...(candidate.sourceRevision ? { sourceRevision: candidate.sourceRevision } : {}), ...(candidate.npmIntegrity ? { npmIntegrity: candidate.npmIntegrity } : {}), verification: candidate.verification ?? 'unknown' }, logicalId, currentContentIds, ...(lifecycle?.selectedContentId ? { selectedContentId: lifecycle.selectedContentId } : {}), ...(lifecycle?.pinnedContentId ? { pinnedContentId: lifecycle.pinnedContentId } : {}), trustChanges: false };
}

export function inspectApprovedUpdatePlan(planId: string, home = dataHome()): UpdatePlan {
  if (!/^update--[a-f0-9]{24}$/.test(planId)) throw new Error('Invalid update plan ID.');
  return withSourceLock(home, () => {
    const plans = readPlans(home);
    const plan = plans.find(item => item.planId === planId);
    if (!plan) throw new Error(`Update plan not found: ${planId}`);
    if (plan.state === 'prepared') {
      const source = readApprovedSources(home).find(item => item.id === plan.sourceId);
      const installed = readRegistry(home).packageVersions.some(item => item.logicalId === plan.logicalId && item.contentId === plan.candidateId && item.contentHash === plan.sha256 && item.provenance.some(source => source.updatePlanId === plan.planId));
      const stale = !source || source.generation !== plan.generation || source.configRevision !== plan.configRevision || (currentRegistryRevision(home) ?? 'empty') !== plan.expectedRegistryRevision;
      if (installed) { const updated = { ...plan, state: 'applied' as const }; writePlans(plans.map(item => item.planId === planId ? updated : item), home); return updated; }
      const state: UpdatePlan['state'] = Date.parse(plan.expiresAt) <= Date.now() ? 'expired' : stale ? 'stale' : 'prepared';
      if (state !== plan.state) { const updated = { ...plan, state }; writePlans(plans.map(item => item.planId === planId ? updated : item), home); return updated; }
    }
    return plan;
  });
}

export async function diffApprovedUpdateCandidate(planId: string, options: { home?: string; offset?: number; limit?: number; transport?: HttpsTransport } = {}): Promise<Record<string, unknown>> {
  const home = options.home ?? dataHome();
  const plan = inspectApprovedUpdatePlan(planId, home);
  if (!['prepared', 'applied'].includes(plan.state)) throw new Error(`Candidate diff is unavailable for a ${plan.state} update plan.`);
  const source = approvedSources(home).find(item => item.id === plan.sourceId);
  if (!source || source.generation !== plan.generation || source.configRevision !== plan.configRevision) throw new Error('Candidate diff plan is stale because source authorization changed.');
  const oldContentId = plan.selectedContentId ?? plan.currentContentIds[0];
  if (!oldContentId) throw new Error('Candidate diff requires an installed package version.');
  return inspectSourceCandidate(plan.acquisitionSource, plan.candidateId, candidate => {
    if (candidate.sha256 !== plan.sha256 || candidate.provenance?.sourceRevision !== plan.sourceRevision || candidate.provenance?.npmIntegrity !== plan.npmIntegrity || candidate.provenance?.declaredVersion !== plan.declaredVersion) throw new Error('Candidate changed since the update plan was prepared.');
    return diffPackageCandidate(oldContentId, candidate, home, options.offset, options.limit);
  }, options.transport, plan.sourceRevision);
}

export type OutdatedSourceReport = { sourceId: string; sourceType: ApprovedSource['type']; configRevision: number; complete: boolean; scanComplete: boolean; indexComplete: boolean; cacheFreshness: 'live' | 'unknown'; scanOutcome: 'complete' | 'incomplete' | 'unavailable' | 'not-attempted'; status: 'available' | 'unavailable' | 'incomplete' | 'catalogue-only'; reason?: string; total: number; offset: number; limit: number; nextOffset: number | null; truncated: boolean; pageTruncated: boolean; packages: { logicalId: string; name: string; installedContentIds: string[]; selectedContentId: string | null; pinnedContentId: string | null; candidateId?: string; candidateSha256?: string; candidateVersion?: string; sourceRevision?: string; verification: string; status: string }[] };

export async function outdatedApprovedSource(sourceIdValue: string, options: { home?: string; offset?: number; limit?: number; transport?: HttpsTransport } = {}): Promise<OutdatedSourceReport> {
  const home = options.home ?? dataHome();
  const offset = options.offset ?? 0;
  const limit = options.limit ?? 50;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Outdated report paging requires offset >= 0 and limit 1–100.');
  const source = approvedSources(home).find(item => item.id === sourceIdValue);
  if (!source) throw new Error(`Approved source not found: ${sourceIdValue}`);
  const registry = readRegistry(home);
  if (source.type === 'npm-tracked') return { sourceId: source.id, sourceType: source.type, configRevision: source.configRevision, complete: false, scanComplete: false, indexComplete: false, cacheFreshness: 'unknown', scanOutcome: 'not-attempted', status: 'catalogue-only', reason: 'Tracked npm registrations expose version catalogues only; select an exact version and prepare a durable update plan.', total: 0, offset, limit, nextOffset: null, truncated: false, pageTruncated: false, packages: [] };
  let preview: Awaited<ReturnType<typeof previewSource>>;
  try {
    preview = await previewSource(source.source, options.transport);
    if (preview.incompleteReasons.some(reason => reason.startsWith('Source root is unavailable:'))) throw new Error('Source is unavailable.');
  }
  catch {
    const installed = registry.packageVersions.filter(item => item.logicalId === logicalPackageId(source.canonicalNamespace, item.name));
    const rows = new Map<string, { logicalId: string; name: string; installedContentIds: string[]; selectedContentId: string | null; pinnedContentId: string | null; verification: string; status: string }>();
    for (const item of installed) {
      const state = registry.packageLifecycle?.packages[item.logicalId];
      const row = rows.get(item.logicalId) ?? { logicalId: item.logicalId, name: item.name, installedContentIds: [], selectedContentId: state?.selectedContentId ?? null, pinnedContentId: state?.pinnedContentId ?? null, verification: 'unknown', status: 'source-unavailable' };
      if (!row.installedContentIds.includes(item.contentId)) row.installedContentIds.push(item.contentId);
      rows.set(item.logicalId, row);
    }
    const all = [...rows.values()].sort((a, b) => a.name.localeCompare(b.name) || a.logicalId.localeCompare(b.logicalId));
    const packages = all.slice(offset, offset + limit);
    return { sourceId: source.id, sourceType: source.type, configRevision: source.configRevision, complete: false, scanComplete: false, indexComplete: false, cacheFreshness: 'unknown', scanOutcome: 'unavailable', status: 'unavailable', reason: 'Source is unavailable; no update conclusion can be drawn.', total: all.length, offset, limit, nextOffset: offset + packages.length < all.length ? offset + packages.length : null, truncated: false, pageTruncated: offset + packages.length < all.length, packages };
  }
  const rows = new Map<string, { logicalId: string; name: string; installedContentIds: string[]; selectedContentId: string | null; pinnedContentId: string | null; candidateId?: string; candidateSha256?: string; candidateVersion?: string; sourceRevision?: string; verification: string; status: string }>();
  const versions = registry.packageVersions.filter(item => item.logicalId === logicalPackageId(source.canonicalNamespace, item.name));
  const installedByName = new Map<string, typeof versions>();
  for (const item of versions) installedByName.set(item.name, [...(installedByName.get(item.name) ?? []), item]);
  const candidateNames = new Set<string>();
  const indexComplete = preview.valid.length <= maxIndexedCandidatesPerSource;
  for (const candidate of preview.valid.slice(0, maxIndexedCandidatesPerSource)) {
    candidateNames.add(candidate.name);
    const logicalId = logicalPackageId(source.canonicalNamespace, candidate.name);
    const installed = installedByName.get(candidate.name) ?? [];
    const state = registry.packageLifecycle?.packages[logicalId];
    const same = installed.some(item => item.contentHash === candidate.sha256);
    const candidateVersion = candidate.declaredVersion ? normalizeSemVer(candidate.declaredVersion) : null;
    const conflict = candidateVersion !== null && installed.some(item => item.version === candidateVersion && item.contentHash !== candidate.sha256);
    const status = !preview.complete || !indexComplete ? 'incomplete-discovery' : same ? 'up-to-date' : conflict ? 'conflicting-declared-version' : state?.pinnedContentId ? 'pinned' : state?.selectionManaged && !state.selectedContentId ? 'installed-not-selected' : installed.length ? candidateVersion ? 'new-version-available' : 'changed-unversioned-content' : 'new-package';
    rows.set(`${logicalId}\0${candidate.id}`, { logicalId, name: candidate.name, installedContentIds: installed.map(item => item.contentId).sort(), selectedContentId: state?.selectedContentId ?? null, pinnedContentId: state?.pinnedContentId ?? null, candidateId: candidate.id, candidateSha256: candidate.sha256, ...(candidate.declaredVersion ? { candidateVersion: candidate.declaredVersion } : {}), ...(candidate.sourceRevision ? { sourceRevision: candidate.sourceRevision } : {}), verification: candidate.verification ?? 'unknown', status });
  }
  const invalidNames = new Set(preview.excluded.map(item => item.name).filter(name => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)));
  for (const name of invalidNames) {
    candidateNames.add(name);
    const logicalId = logicalPackageId(source.canonicalNamespace, name);
    const installed = installedByName.get(name) ?? [];
    const state = registry.packageLifecycle?.packages[logicalId];
    rows.set(`${logicalId}\0invalid`, { logicalId, name, installedContentIds: installed.map(item => item.contentId).sort(), selectedContentId: state?.selectedContentId ?? null, pinnedContentId: state?.pinnedContentId ?? null, verification: 'unknown', status: 'invalid-source-content' });
  }
  if (preview.complete) for (const [name, installed] of installedByName) if (!candidateNames.has(name)) {
    const logicalId = logicalPackageId(source.canonicalNamespace, name);
    const state = registry.packageLifecycle?.packages[logicalId];
    rows.set(`${logicalId}\0missing`, { logicalId, name, installedContentIds: installed.map(item => item.contentId).sort(), selectedContentId: state?.selectedContentId ?? null, pinnedContentId: state?.pinnedContentId ?? null, verification: 'unknown', status: indexComplete ? 'missing-upstream' : 'incomplete-discovery' });
  }
  const sorted = [...rows.values()].sort((a, b) => a.name.localeCompare(b.name) || a.logicalId.localeCompare(b.logicalId));
  const packages = sorted.slice(offset, offset + limit);
  const complete = preview.complete && indexComplete;
  return { sourceId: source.id, sourceType: source.type, configRevision: source.configRevision, complete, scanComplete: preview.complete, indexComplete, cacheFreshness: 'live', scanOutcome: preview.complete ? 'complete' : 'incomplete', status: complete ? 'available' : 'incomplete', ...(!complete ? { reason: preview.complete ? `Candidate index capped at ${maxIndexedCandidatesPerSource}; missing-upstream conclusions are unavailable.` : preview.incompleteReasons.join('; ') } : {}), total: sorted.length, offset, limit, nextOffset: offset + packages.length < sorted.length ? offset + packages.length : null, truncated: !indexComplete, pageTruncated: offset + packages.length < sorted.length, packages };
}

export async function outdatedApprovedSources(options: { home?: string; offset?: number; limit?: number } = {}): Promise<{ total: number; offset: number; limit: number; nextOffset: number | null; complete: boolean; sources: { sourceId: string; source: string; type: ApprovedSource['type']; status: OutdatedSourceReport['status']; complete: boolean; reason?: string; report?: OutdatedSourceReport }[] }> {
  const home = options.home ?? dataHome();
  const offset = options.offset ?? 0; const limit = options.limit ?? 10;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > maxSources) throw new Error(`All-source report paging requires offset >= 0 and limit 1–${maxSources}.`);
  const sources = approvedSources(home);
  const page = sources.slice(offset, offset + limit);
  const reports = await Promise.all(page.map(async source => {
    try {
      const report = await outdatedApprovedSource(source.id, { home });
      return { sourceId: source.id, source: source.source, type: source.type, status: report.status, complete: report.complete, ...(report.reason ? { reason: report.reason } : {}), report };
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 500) : 'Source report failed.';
      return { sourceId: source.id, source: source.source, type: source.type, status: 'unavailable' as const, complete: false, reason };
    }
  }));
  return { total: sources.length, offset, limit, nextOffset: offset + page.length < sources.length ? offset + page.length : null, complete: reports.every(report => report.complete), sources: reports };
}

export async function applyApprovedUpdate(sourceIdValue: string, candidateId: string, planId: string, home = dataHome(), expectedLogicalId?: string, transport?: HttpsTransport): Promise<Pick<SkillRecord, 'id' | 'name' | 'description' | 'sha256' | 'runtimeTrust'>> {
  const plan = inspectApprovedUpdatePlan(planId, home);
  if (plan.state !== 'prepared') throw new Error(`Update plan is ${plan.state}; prepare a new exact-candidate plan.`);
  if (plan.sourceId !== sourceIdValue || plan.candidateId !== candidateId) throw new Error('Update plan does not authorize this source and candidate.');
  if (expectedLogicalId && plan.logicalId !== expectedLogicalId) throw new Error(`Candidate belongs to ${plan.logicalId}, not ${expectedLogicalId}.`);
  const source = approvedSources(home).find(item => item.id === sourceIdValue);
  if (!source || source.generation !== plan.generation || source.configRevision !== plan.configRevision) throw new Error('Update plan source authorization is stale.');
  const installed = await installSourceSkill(plan.acquisitionSource, candidateId, home, plan.namespace, {
    sha256: plan.sha256,
    expectedRevision: plan.expectedRegistryRevision === 'empty' ? null : plan.expectedRegistryRevision,
    ...(plan.sourceRevision ? { sourceRevision: plan.sourceRevision } : {}),
    ...(plan.npmIntegrity ? { npmIntegrity: plan.npmIntegrity } : {}),
    ...(plan.declaredVersion ? { declaredVersion: plan.declaredVersion } : {}),
    updatePlanId: plan.planId,
    publish: scan => {
      sourceTestPoint('update-plan-before-package-publication', home);
      return withSourceLock(home, () => {
      const currentSource = readApprovedSources(home).find(item => item.id === plan.sourceId);
      if (!currentSource || currentSource.generation !== plan.generation || currentSource.configRevision !== plan.configRevision) throw new Error('Source authorization changed before update publication.');
      const plans = readPlans(home);
      const currentPlan = plans.find(item => item.planId === planId);
      if (!currentPlan || currentPlan.state !== 'prepared' || Date.parse(currentPlan.expiresAt) <= Date.now()) throw new Error('Update plan is no longer prepared.');
      if ((currentRegistryRevision(home) ?? 'empty') !== plan.expectedRegistryRevision) throw new Error('Registry changed after update planning; prepare a new plan.');
      const result = importSkills(scan, home, plan.expectedRegistryRevision === 'empty' ? null : plan.expectedRegistryRevision);
      const skill = result.skills.find(item => item.id === plan.candidateId);
      if (!skill) throw new Error('Candidate publication did not register the exact planned content.');
      sourceTestPoint('update-plan-after-package-publication', home);
      writePlans(plans.map(item => item.planId === planId ? { ...item, state: 'applied' } : item), home, 'update-plan-applied-state-before-rename');
      return skill;
      });
    }
  }, transport);
  return { id: installed.id, name: installed.name, description: installed.description, sha256: installed.sha256, runtimeTrust: installed.runtimeTrust };
}

export function revokeSource(id: string, home = dataHome()): boolean {
  if (!/^source--[a-f0-9]{16}$/.test(id)) throw new Error('Invalid approved source ID.');
  return withSourceLock(home, () => {
    const sources = readApprovedSources(home);
    const existing = sources.find(source => source.id === id);
    if (!existing) return false;
    writeSources(sources.filter(source => source.id !== id), home, 'source-revocation-before-rename');
    writeSourceIndex({ version: 1, entries: readSourceIndex(home).entries.filter(entry => entry.sourceId !== id) }, home);
    invalidatePlans(id, existing.generation, home);
    return true;
  });
}

export async function searchApprovedSources(query: string, options: { home?: string; limit?: number } = {}): Promise<{ query: string; searchedSources: number; candidates: { sourceId: string; id: string; name: string; description: string; sha256: string; score: number; reviewReasons: string[]; declaredVersion?: string; sourceRevision?: string; npmIntegrity?: string; verification?: PackageProvenance['verification'] }[]; failedSources: { sourceId: string; reason: string }[] }> {
  const text = query.trim();
  if (!text || text.length > 500) throw new Error('Source search query must contain 1–500 characters.');
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 20)) throw new Error('Source search result limit must be an integer from 1 to 20.');
  const limit = options.limit ?? 10;
  const terms = [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])];
  const home = options.home ?? dataHome();
  const sources = approvedSources(home).slice(0, maxSources);
  const current = readSourceIndex(home);
  const entries = new Map(current.entries.filter(entry => sources.some(source => source.id === entry.sourceId)).map(entry => [entry.sourceId, entry]));
  const candidates: { sourceId: string; id: string; name: string; description: string; sha256: string; score: number; reviewReasons: string[]; declaredVersion?: string; sourceRevision?: string; npmIntegrity?: string; verification?: PackageProvenance['verification'] }[] = [];
  const failedSources: { sourceId: string; reason: string }[] = [];
  for (const source of sources) {
    try {
      let entry = entries.get(source.id);
      if (!entry || entry.generation !== source.generation || entry.configRevision !== source.configRevision || Date.now() - entry.indexedAt > indexTtlMs) {
        const attemptedAt = Date.now();
        const preview = await previewSource(source.source);
        const truncated = preview.valid.length > maxIndexedCandidatesPerSource;
        entry = { sourceId: source.id, generation: source.generation, indexedAt: Date.now(), attemptedAt, configRevision: source.configRevision, complete: preview.complete, truncated, ...(!preview.complete ? { reason: preview.incompleteReasons.join('; ') } : {}), candidates: preview.valid.slice(0, maxIndexedCandidatesPerSource).map(({ id, name, description, sha256, reviewReasons, declaredVersion, sourceRevision, npmIntegrity, verification }) => ({ id, name, description, sha256, reviewReasons, ...(declaredVersion ? { declaredVersion } : {}), ...(sourceRevision ? { sourceRevision } : {}), ...(npmIntegrity ? { npmIntegrity } : {}), ...(verification ? { verification } : {}) })) };
        entries.set(source.id, entry);
      }
      if (entry.complete === false) failedSources.push({ sourceId: source.id, reason: 'Source scan was incomplete; cached candidates may be stale.' });
      else if (entry.truncated) failedSources.push({ sourceId: source.id, reason: `Candidate index is truncated at ${maxIndexedCandidatesPerSource}; additional matches are unknown.` });
      for (const skill of entry.candidates) {
        const words = new Set(`${skill.name.replaceAll('-', ' ')} ${skill.description}`.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []);
        const score = terms.filter(term => [...words].some(word => word === term || word.length >= 4 && term.length >= 4 && (word.startsWith(term) || term.startsWith(word)))).length;
        if (score) candidates.push({ sourceId: source.id, id: skill.id, name: skill.name, description: skill.description, sha256: skill.sha256, score, reviewReasons: skill.reviewReasons ?? [], ...(skill.declaredVersion ? { declaredVersion: skill.declaredVersion } : {}), ...(skill.sourceRevision ? { sourceRevision: skill.sourceRevision } : {}), ...(skill.npmIntegrity ? { npmIntegrity: skill.npmIntegrity } : {}), ...(skill.verification ? { verification: skill.verification } : {}) });
      }
    } catch { failedSources.push({ sourceId: source.id, reason: 'Could not scan this approved source; check connectivity and source contents.' }); }
  }
  withSourceLock(home, () => {
    const active = readApprovedSources(home);
    const current = new Map(active.map(source => [source.id, source]));
    const latest = readSourceIndex(home);
    const latestEntries = new Map(latest.entries.map(entry => [entry.sourceId, entry]));
    const validEntries = [...entries.values()].filter(entry => {
      const source = current.get(entry.sourceId);
      return source && source.generation === entry.generation && source.configRevision === entry.configRevision;
    }).map(entry => {
      const accepted = latestEntries.get(entry.sourceId);
      return accepted && accepted.generation === entry.generation && accepted.configRevision === entry.configRevision && (accepted.attemptedAt ?? 0) >= (entry.attemptedAt ?? 0) ? accepted : entry;
    });
    const searchedIds = new Set(sources.map(source => source.id));
    writeSourceIndex({ version: 1, entries: [...latest.entries.filter(entry => !searchedIds.has(entry.sourceId) && current.get(entry.sourceId)?.generation === entry.generation), ...validEntries] }, home);
  });
  candidates.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { query: text, searchedSources: sources.length, candidates: candidates.slice(0, limit), failedSources };
}

export async function discoverRequiredSkill(selector: RequiredSkillSelector, options: { home?: string; query?: string; limit?: number } = {}) {
  const home = options.home ?? dataHome();
  const query = (options.query ?? (typeof selector === 'string' ? selector : '')).trim();
  if (!query || query.length > 500) throw new Error('Skill discovery requires a 1–500 character query.');
  const registry = readRegistry(home);
  const local = registry.skills.length ? resolveSkills(query, { home, requiredSkills: [selector], maxCandidates: 5 }) : undefined;
  const requirement = local?.requirements[0] ?? { selector, status: 'required-unavailable' as const, reason: 'not-found' };
  if (requirement?.status === 'exact-verified') return {
    status: 'already-available', query, requirement,
    recommendations: local?.recommendations.map(({ id, name, score, reasons }) => ({ id, name, score, reasons })) ?? [],
    searchedSources: 0, candidates: [], failedSources: [], automaticInstall: false
  };
  for (const source of approvedSources(home)) await refreshApprovedSource(source.id, home);
  const results = await searchApprovedSources(query, { home, ...(options.limit === undefined ? {} : { limit: options.limit }) });
  const sources = new Map(approvedSources(home).map(source => [source.id, source]));
  const candidates = results.candidates.map(candidate => {
    const source = sources.get(candidate.sourceId);
    const exact = typeof selector === 'string' && (selector.toLowerCase() === candidate.name.toLowerCase() || selector === candidate.id);
    return {
      ...candidate, requiredMatch: exact ? 'exact-name' : 'similar-only',
      source: source ? { id: source.id, label: source.label, type: source.type } : { id: candidate.sourceId, label: 'revoked-or-changed', type: 'unknown' },
      metadata: {
        version: candidate.declaredVersion ?? null, publisher: 'not-asserted', license: 'not-declared',
        compatibility: 'not-declared', dependencies: 'not-inspected', conflicts: 'not-evaluated',
        integrity: { sha256: candidate.sha256, verification: candidate.verification ?? 'content-hash' },
        validation: candidate.reviewReasons.length ? { status: 'requires-review', reasons: candidate.reviewReasons } : { status: 'scan-valid', reasons: [] },
        destination: 'private-library-as-untrusted', installation: 'separate-explicit-source-install'
      }
    };
  });
  const activeSources = new Set(approvedSources(home).map(source => source.id));
  const failedSourceIds = new Set(results.failedSources.map(source => source.sourceId));
  const safeCandidates = candidates.filter(candidate => activeSources.has(candidate.sourceId) && !failedSourceIds.has(candidate.sourceId));
  const status = safeCandidates.some(candidate => candidate.requiredMatch === 'exact-name') ? 'exact-candidate-found'
    : safeCandidates.length ? 'similar-candidates-only'
      : results.failedSources.length ? 'source-unavailable' : 'no-candidate';
  return {
    status, query, requirement,
    recommendations: local?.recommendations.map(({ id, name, score, reasons }) => ({ id, name, score, reasons })) ?? [],
    searchedSources: results.searchedSources, candidates: safeCandidates,
    failedSources: results.failedSources, automaticInstall: false
  };
}

export async function refreshApprovedSource(id: string, home = dataHome()): Promise<{ sourceId: string; configRevision: number; attemptedAt: number; lastSuccessfulRefresh?: number; lastFailedRefresh?: number; complete: boolean; scanComplete: boolean; indexComplete: boolean; truncated: boolean; candidateCount: number; stale: boolean; reason?: string }> {
  const source = approvedSources(home).find(item => item.id === id);
  if (!source) throw new Error(`Approved source not found: ${id}`);
  const index = readSourceIndex(home);
  const previous = index.entries.find(entry => entry.sourceId === id && entry.generation === source.generation && entry.configRevision === source.configRevision);
  const attemptedAt = Date.now();
  try {
    const preview = await previewSource(source.source);
    const truncated = preview.valid.length > maxIndexedCandidatesPerSource;
    const entry = { sourceId: id, generation: source.generation, indexedAt: preview.complete ? attemptedAt : (previous?.indexedAt ?? 0), attemptedAt, configRevision: source.configRevision, ...(preview.complete ? {} : { failedAt: attemptedAt, reason: preview.incompleteReasons.join('; ') }), complete: preview.complete, truncated, candidates: preview.valid.slice(0, maxIndexedCandidatesPerSource).map(({ id: candidateId, name, description, sha256, reviewReasons, declaredVersion, sourceRevision, npmIntegrity, verification }) => ({ id: candidateId, name, description, sha256, reviewReasons, ...(declaredVersion ? { declaredVersion } : {}), ...(sourceRevision ? { sourceRevision } : {}), ...(npmIntegrity ? { npmIntegrity } : {}), ...(verification ? { verification } : {}) })) };
    sourceTestPoint('source-refresh-before-cache-publication', home);
    withSourceLock(home, () => {
      const current = readApprovedSources(home).find(item => item.id === id);
      if (!current || current.generation !== source.generation || current.configRevision !== source.configRevision) throw new Error('Source changed during refresh; stale results were discarded.');
      const latest = readSourceIndex(home);
      const newer = latest.entries.find(item => item.sourceId === id && item.generation === source.generation && item.configRevision === source.configRevision);
      if (newer?.attemptedAt !== undefined && newer.attemptedAt >= attemptedAt) throw new Error('A newer source refresh already published; stale results were discarded.');
      writeSourceIndex({ version: 1, entries: [...latest.entries.filter(item => item.sourceId !== id), entry] }, home, 'source-refresh-cache-before-rename');
    });
    return { sourceId: id, configRevision: source.configRevision, attemptedAt, ...(preview.complete ? { lastSuccessfulRefresh: attemptedAt } : previous?.indexedAt ? { lastSuccessfulRefresh: previous.indexedAt } : {}), ...(!preview.complete ? { lastFailedRefresh: attemptedAt } : {}), complete: preview.complete && !truncated, scanComplete: preview.complete, indexComplete: !truncated, truncated, candidateCount: entry.candidates.length, stale: !preview.complete, ...(preview.complete && !truncated ? {} : { reason: preview.complete ? `Candidate index capped at ${maxIndexedCandidatesPerSource}.` : entry.reason }) };
  } catch (error) {
    if (error instanceof Error && /Source changed during refresh|newer source refresh already published/i.test(error.message)) throw error;
    const reason = 'Could not refresh source; check availability and source contents.';
    const entry = { sourceId: id, generation: source.generation, indexedAt: previous?.indexedAt ?? 0, attemptedAt, failedAt: attemptedAt, configRevision: source.configRevision, complete: false, reason, candidates: previous?.candidates ?? [], truncated: previous?.truncated ?? false };
    sourceTestPoint('source-refresh-before-cache-publication', home);
    withSourceLock(home, () => {
      const current = readApprovedSources(home).find(item => item.id === id);
      if (!current || current.generation !== source.generation || current.configRevision !== source.configRevision) throw new Error('Source changed during refresh; stale results were discarded.');
      const latest = readSourceIndex(home);
      const newer = latest.entries.find(item => item.sourceId === id && item.generation === source.generation && item.configRevision === source.configRevision);
      if (newer?.attemptedAt !== undefined && newer.attemptedAt >= attemptedAt) throw new Error('A newer source refresh already published; stale failure was discarded.');
      writeSourceIndex({ version: 1, entries: [...latest.entries.filter(item => item.sourceId !== id), entry] }, home, 'source-refresh-cache-before-rename');
    });
    return { sourceId: id, configRevision: source.configRevision, attemptedAt, ...(previous?.indexedAt ? { lastSuccessfulRefresh: previous.indexedAt } : {}), lastFailedRefresh: attemptedAt, complete: false, scanComplete: false, indexComplete: !entry.truncated, truncated: entry.truncated, candidateCount: entry.candidates.length, stale: entry.candidates.length > 0, reason };
  }
}

export async function installApprovedSkill(sourceIdValue: string, candidateId: string, home = dataHome(), transport?: HttpsTransport): Promise<Pick<SkillRecord, 'id' | 'name' | 'description' | 'sha256' | 'runtimeTrust'>> {
  const source = approvedSources(home).find(item => item.id === sourceIdValue);
  if (!source) throw new Error(`Approved source not found: ${sourceIdValue}`);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(candidateId)) throw new Error('Invalid skill candidate ID.');
  const installed = await installSourceSkill(source.source, candidateId, home, source.canonicalNamespace, {
    publish: scan => {
      sourceTestPoint('admin-install-before-package-publication', home);
      return withSourceLock(home, () => {
      const current = readApprovedSources(home).find(item => item.id === sourceIdValue);
      if (!current || current.generation !== source.generation || current.configRevision !== source.configRevision) throw new Error('Source authorization changed before package publication.');
      const result = importSkills(scan, home);
      const skill = result.skills.find(item => item.id === candidateId);
      if (!skill) throw new Error('Candidate publication did not register the selected content.');
      return skill;
      });
    }
  }, transport);
  return { id: installed.id, name: installed.name, description: installed.description, sha256: installed.sha256, runtimeTrust: installed.runtimeTrust };
}
