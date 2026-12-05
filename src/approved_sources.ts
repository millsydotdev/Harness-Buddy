import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { dataHome, readRegistry, registryRevision } from './store.js';
import { installSourceSkill, parseGitSource, previewSource } from './skills.js';
import { canonicalSource, logicalPackageId, normalizeSemVer } from './packages.js';
import type { SkillRecord } from './types.js';

export type ApprovedSource = { id: string; source: string; approvedAt: string; label: string; type: 'local-directory' | 'local-archive' | 'git' | 'npm' | 'https-archive'; configRevision: number; canonicalNamespace: string };
type SourceFile = { version: number; sources: ApprovedSource[] };
type Candidate = { id: string; name: string; description: string; sha256: string };
type SourceIndex = { version: 1; entries: { sourceId: string; indexedAt: number; candidates: Candidate[]; configRevision?: number; attemptedAt?: number; failedAt?: number; complete?: boolean; reason?: string }[] };
const maxSources = 20;
const maxIndexedCandidatesPerSource = 1_000;
const indexTtlMs = 15 * 60 * 1000;
const filePath = (home: string): string => join(home, 'approved-sources.json');
const indexPath = (home: string): string => join(home, 'approved-source-index.json');
const sourceId = (source: string): string => `source--${createHash('sha256').update(source).digest('hex').slice(0, 16)}`;

function normalizeSource(value: string): string {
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
  if (source.startsWith('npm:')) return 'npm';
  if (/^https:\/\//i.test(source) && /\.(?:zip|tgz|tar|tar\.gz)$/i.test(new URL(source).pathname)) return 'https-archive';
  if (/^https:\/\//i.test(source)) return 'git';
  return ['.zip', '.tgz', '.tar', '.gz'].includes(extname(source).toLowerCase()) ? 'local-archive' : 'local-directory';
}

function sourceNamespace(source: string, type = sourceType(source)): string {
  if (type === 'npm') return `npm:${source.slice(4).split('@').slice(0, -1).join('@').toLowerCase()}`;
  if (type === 'git') {
    const parsed = parseGitSource(source);
    return parsed ? `${parsed.repository.replace(/\.git$/i, '')}${parsed.path ? `/${parsed.path}` : ''}` : source.replace(/\.git$/i, '').replace(/\/$/, '');
  }
  if (type === 'https-archive') return source;
  if (type === 'local-archive') return `local:${createHash('sha256').update(readFileSync(source)).digest('hex')}`;
  return `local:${createHash('sha256').update(resolve(source)).digest('hex')}`;
}

export function approvedSources(home = dataHome()): ApprovedSource[] {
  try {
    const parsed = JSON.parse(readFileSync(filePath(home), 'utf8')) as SourceFile;
    if (![1, 2].includes(parsed.version) || !Array.isArray(parsed.sources) || parsed.sources.length > maxSources || parsed.sources.some(source => {
      if (!source || typeof source.id !== 'string' || !/^source--[a-f0-9]{16}$/.test(source.id) || typeof source.source !== 'string' || !source.source || source.source.length > 4096 || (parsed.version === 1 && source.id !== sourceId(source.source)) || typeof source.approvedAt !== 'string') return true;
      if (parsed.version === 1) return false;
      try { return !['local-directory', 'local-archive', 'git', 'npm', 'https-archive'].includes(source.type) || typeof source.label !== 'string' || source.label.length < 1 || source.label.length > 128 || !Number.isSafeInteger(source.configRevision) || source.configRevision < 1 || canonicalSource(source.canonicalNamespace) !== source.canonicalNamespace; } catch { return true; }
    }) || new Set(parsed.sources.map(source => source.id)).size !== parsed.sources.length) throw new Error('Invalid approved source registry.');
    return parsed.sources.map(source => {
      const type = source.type ?? sourceType(source.source);
      return { ...source, label: typeof source.label === 'string' ? source.label : source.source.startsWith('npm:') ? source.source.slice(4) : source.source.split('/').filter(Boolean).at(-1) ?? 'Local source', type, configRevision: Number.isSafeInteger(source.configRevision) ? source.configRevision : 1, canonicalNamespace: typeof source.canonicalNamespace === 'string' ? source.canonicalNamespace : sourceNamespace(source.source, type) };
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function writeSources(sources: ApprovedSource[], home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const target = filePath(home);
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  // shortcut: source mutations are atomically replaced but not cross-process serialized; add a lock before supporting concurrent source management.
  try { writeFileSync(temporary, `${JSON.stringify({ version: 2, sources }, null, 2)}\n`, { mode: 0o600, flag: 'wx' }); renameSync(temporary, target); }
  finally { rmSync(temporary, { force: true }); }
}

function readSourceIndex(home: string): SourceIndex {
  try {
    const parsed = JSON.parse(readFileSync(indexPath(home), 'utf8')) as SourceIndex;
    if (parsed.version !== 1 || !Array.isArray(parsed.entries) || parsed.entries.some(entry => !entry || typeof entry.sourceId !== 'string' || !/^source--[a-f0-9]{16}$/.test(entry.sourceId) || !Number.isSafeInteger(entry.indexedAt) || !Array.isArray(entry.candidates) || entry.candidates.length > maxIndexedCandidatesPerSource || entry.candidates.some(candidate => !candidate || typeof candidate.id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(candidate.id) || typeof candidate.name !== 'string' || typeof candidate.description !== 'string' || !/^[a-f0-9]{64}$/.test(candidate.sha256)))) throw new Error('Invalid approved source metadata index.');
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, entries: [] };
    throw error;
  }
}

function writeSourceIndex(index: SourceIndex, home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const target = indexPath(home);
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try { writeFileSync(temporary, `${JSON.stringify(index)}\n`, { mode: 0o600, flag: 'wx' }); renameSync(temporary, target); }
  finally { rmSync(temporary, { force: true }); }
}

export function approveSource(value: string, home = dataHome()): ApprovedSource {
  const source = normalizeSource(value);
  const sources = approvedSources(home);
  const id = sourceId(source);
  const existing = sources.find(item => item.id === id);
  if (existing) return existing;
  if (sources.length >= maxSources) throw new Error(`At most ${maxSources} sources can be approved.`);
  const type = sourceType(source);
  const approved: ApprovedSource = { id, source, approvedAt: new Date().toISOString(), label: source.startsWith('npm:') ? source.slice(4) : source.split('/').filter(Boolean).at(-1) ?? source, type, configRevision: 1, canonicalNamespace: sourceNamespace(source, type) };
  writeSources([...sources, approved], home);
  return approved;
}

export async function planSourceRelocation(id: string, location: string, home = dataHome()): Promise<{ planId: string; sourceId: string; fromType: ApprovedSource['type']; toType: ApprovedSource['type']; configRevision: number; discoveredCount: number; discoveredPackages: { name: string; sha256: string }[]; truncated: boolean; complete: boolean; effects: string[] }> {
  const current = approvedSources(home).find(item => item.id === id);
  if (!current) throw new Error(`Approved source not found: ${id}`);
  if (!['local-directory', 'local-archive'].includes(current.type)) throw new Error('Only local approved sources can be relocated.');
  const next = normalizeSource(location);
  if (sourceType(next) !== current.type) throw new Error('Source relocation cannot change the registered source type.');
  if (approvedSources(home).some(item => item.id !== id && item.source === next)) throw new Error('That location is already registered under another source ID.');
  const preview = await previewSource(next);
  if (!preview.complete) throw new Error(`Relocation target scan is incomplete: ${preview.incompleteReasons.join('; ')}`);
  const body = { sourceId: id, from: current.source, to: next, configRevision: current.configRevision, approvedAt: current.approvedAt, discoveredPackages: preview.valid.map(({ id: candidateId, sha256 }) => [candidateId, sha256]).sort(), excluded: preview.excluded.map(item => [item.name, item.reasons]).sort() };
  const planId = `relocate--${createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 24)}`;
  return { planId, sourceId: id, fromType: current.type, toType: sourceType(next), configRevision: current.configRevision, discoveredCount: preview.valid.length, discoveredPackages: preview.valid.slice(0, maxIndexedCandidatesPerSource).map(({ name, sha256 }) => ({ name, sha256 })), truncated: preview.valid.length > maxIndexedCandidatesPerSource, complete: preview.complete, effects: ['Acquisition location changes after apply.', 'Stable source ID and package namespace are retained by explicit relocation.', 'Package names alone do not transfer approvals; new hashes remain untrusted.', 'Cached discovery metadata is cleared.', 'Installed package records and trust remain unchanged.'] };
}

export async function applySourceRelocation(id: string, location: string, planId: string, home = dataHome()): Promise<ApprovedSource> {
  const plan = await planSourceRelocation(id, location, home);
  if (plan.planId !== planId) throw new Error('Source relocation plan is stale; preview the relocation again.');
  const sources = approvedSources(home);
  const current = sources.find(item => item.id === id)!;
  const next = normalizeSource(location);
  const updated = { ...current, source: next, type: sourceType(next), configRevision: current.configRevision + 1 };
  writeSources(sources.map(item => item.id === id ? updated : item), home);
  writeSourceIndex({ version: 1, entries: readSourceIndex(home).entries.filter(entry => entry.sourceId !== id) }, home);
  return updated;
}

export async function planApprovedUpdate(sourceIdValue: string, candidateId: string, home = dataHome()): Promise<{ planId: string; sourceId: string; configRevision: number; candidate: { id: string; name: string; sha256: string; declaredVersion?: string; sourceRevision?: string; verification: string }; logicalId: string; currentContentIds: string[]; selectedContentId?: string; pinnedContentId?: string; trustChanges: false }> {
  const source = approvedSources(home).find(item => item.id === sourceIdValue);
  if (!source) throw new Error(`Approved source not found: ${sourceIdValue}`);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(candidateId)) throw new Error('Invalid skill candidate ID.');
  const preview = await previewSource(source.source);
  if (!preview.complete) throw new Error(`Source discovery is incomplete: ${preview.incompleteReasons.join('; ')}`);
  const candidate = preview.valid.find(item => item.id === candidateId);
  if (!candidate) throw new Error(`Skill candidate changed or no longer available: ${candidateId}`);
  const registry = readRegistry(home);
  const logicalId = logicalPackageId(source.canonicalNamespace, candidate.name);
  const currentContentIds = registry.packageVersions.filter(item => item.logicalId === logicalId).map(item => item.contentId).sort();
  const lifecycle = registry.packageLifecycle?.packages[logicalId];
  const body = { sourceId: source.id, source: source.source, canonicalNamespace: source.canonicalNamespace, configRevision: source.configRevision, registryRevision: registryRevision(home), candidateId: candidate.id, sha256: candidate.sha256, logicalId, currentContentIds, selectedContentId: lifecycle?.selectedContentId, pinnedContentId: lifecycle?.pinnedContentId };
  return { planId: `update--${createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 24)}`, sourceId: source.id, configRevision: source.configRevision, candidate: { id: candidate.id, name: candidate.name, sha256: candidate.sha256, ...(candidate.declaredVersion ? { declaredVersion: candidate.declaredVersion } : {}), ...(candidate.sourceRevision ? { sourceRevision: candidate.sourceRevision } : {}), verification: candidate.verification ?? 'unknown' }, logicalId, currentContentIds, ...(lifecycle?.selectedContentId ? { selectedContentId: lifecycle.selectedContentId } : {}), ...(lifecycle?.pinnedContentId ? { pinnedContentId: lifecycle.pinnedContentId } : {}), trustChanges: false };
}

export async function outdatedApprovedSource(sourceIdValue: string, options: { home?: string; offset?: number; limit?: number } = {}): Promise<{ sourceId: string; sourceType: ApprovedSource['type']; configRevision: number; complete: boolean; status: 'available' | 'unavailable' | 'incomplete'; reason?: string; total: number; offset: number; limit: number; nextOffset: number | null; truncated: boolean; packages: { logicalId: string; name: string; installedContentIds: string[]; selectedContentId: string | null; pinnedContentId: string | null; candidateId?: string; candidateSha256?: string; candidateVersion?: string; sourceRevision?: string; verification: string; status: string }[] }> {
  const home = options.home ?? dataHome();
  const offset = options.offset ?? 0;
  const limit = options.limit ?? 50;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Outdated report paging requires offset >= 0 and limit 1–100.');
  const source = approvedSources(home).find(item => item.id === sourceIdValue);
  if (!source) throw new Error(`Approved source not found: ${sourceIdValue}`);
  const registry = readRegistry(home);
  let preview: Awaited<ReturnType<typeof previewSource>>;
  try {
    preview = await previewSource(source.source);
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
    return { sourceId: source.id, sourceType: source.type, configRevision: source.configRevision, complete: false, status: 'unavailable', reason: 'Source is unavailable; no update conclusion can be drawn.', total: all.length, offset, limit, nextOffset: offset + packages.length < all.length ? offset + packages.length : null, truncated: offset + packages.length < all.length, packages };
  }
  const rows = new Map<string, { logicalId: string; name: string; installedContentIds: string[]; selectedContentId: string | null; pinnedContentId: string | null; candidateId?: string; candidateSha256?: string; candidateVersion?: string; sourceRevision?: string; verification: string; status: string }>();
  const versions = registry.packageVersions.filter(item => item.logicalId === logicalPackageId(source.canonicalNamespace, item.name));
  const installedByName = new Map<string, typeof versions>();
  for (const item of versions) installedByName.set(item.name, [...(installedByName.get(item.name) ?? []), item]);
  const candidateNames = new Set<string>();
  for (const candidate of preview.valid.slice(0, maxIndexedCandidatesPerSource)) {
    candidateNames.add(candidate.name);
    const logicalId = logicalPackageId(source.canonicalNamespace, candidate.name);
    const installed = installedByName.get(candidate.name) ?? [];
    const state = registry.packageLifecycle?.packages[logicalId];
    const same = installed.some(item => item.contentHash === candidate.sha256);
    const candidateVersion = candidate.declaredVersion ? normalizeSemVer(candidate.declaredVersion) : null;
    const conflict = candidateVersion !== null && installed.some(item => item.version === candidateVersion && item.contentHash !== candidate.sha256);
    const status = !preview.complete ? 'incomplete-discovery' : same ? 'up-to-date' : conflict ? 'conflicting-declared-version' : state?.pinnedContentId ? 'pinned' : state?.selectionManaged && !state.selectedContentId ? 'installed-not-selected' : installed.length ? candidateVersion ? 'new-version-available' : 'changed-unversioned-content' : 'new-package';
    rows.set(logicalId, { logicalId, name: candidate.name, installedContentIds: installed.map(item => item.contentId).sort(), selectedContentId: state?.selectedContentId ?? null, pinnedContentId: state?.pinnedContentId ?? null, candidateId: candidate.id, candidateSha256: candidate.sha256, ...(candidate.declaredVersion ? { candidateVersion: candidate.declaredVersion } : {}), ...(candidate.sourceRevision ? { sourceRevision: candidate.sourceRevision } : {}), verification: candidate.verification ?? 'unknown', status });
  }
  const invalidNames = new Set(preview.excluded.map(item => item.name).filter(name => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)));
  for (const name of invalidNames) {
    candidateNames.add(name);
    const logicalId = logicalPackageId(source.canonicalNamespace, name);
    const installed = installedByName.get(name) ?? [];
    const state = registry.packageLifecycle?.packages[logicalId];
    rows.set(logicalId, { logicalId, name, installedContentIds: installed.map(item => item.contentId).sort(), selectedContentId: state?.selectedContentId ?? null, pinnedContentId: state?.pinnedContentId ?? null, verification: 'unknown', status: 'invalid-source-content' });
  }
  if (preview.complete) for (const [name, installed] of installedByName) if (!candidateNames.has(name)) {
    const logicalId = logicalPackageId(source.canonicalNamespace, name);
    const state = registry.packageLifecycle?.packages[logicalId];
    rows.set(logicalId, { logicalId, name, installedContentIds: installed.map(item => item.contentId).sort(), selectedContentId: state?.selectedContentId ?? null, pinnedContentId: state?.pinnedContentId ?? null, verification: 'unknown', status: 'missing-upstream' });
  }
  const sorted = [...rows.values()].sort((a, b) => a.name.localeCompare(b.name) || a.logicalId.localeCompare(b.logicalId));
  const packages = sorted.slice(offset, offset + limit);
  return { sourceId: source.id, sourceType: source.type, configRevision: source.configRevision, complete: preview.complete, status: preview.complete ? 'available' : 'incomplete', ...(preview.complete ? {} : { reason: preview.incompleteReasons.join('; ') }), total: sorted.length, offset, limit, nextOffset: offset + packages.length < sorted.length ? offset + packages.length : null, truncated: offset + packages.length < sorted.length, packages };
}

export async function applyApprovedUpdate(sourceIdValue: string, candidateId: string, planId: string, home = dataHome(), expectedLogicalId?: string): Promise<Pick<SkillRecord, 'id' | 'name' | 'description' | 'sha256' | 'runtimeTrust'>> {
  const plan = await planApprovedUpdate(sourceIdValue, candidateId, home);
  if (plan.planId !== planId) throw new Error('Update plan is stale; refresh the source and preview this candidate again.');
  if (expectedLogicalId && plan.logicalId !== expectedLogicalId) throw new Error(`Candidate belongs to ${plan.logicalId}, not ${expectedLogicalId}.`);
  return installApprovedSkill(sourceIdValue, candidateId, home);
}

export function revokeSource(id: string, home = dataHome()): boolean {
  if (!/^source--[a-f0-9]{16}$/.test(id)) throw new Error('Invalid approved source ID.');
  const sources = approvedSources(home);
  const remaining = sources.filter(source => source.id !== id);
  if (remaining.length === sources.length) return false;
  writeSources(remaining, home);
  writeSourceIndex({ version: 1, entries: readSourceIndex(home).entries.filter(entry => entry.sourceId !== id) }, home);
  return true;
}

export async function searchApprovedSources(query: string, options: { home?: string; limit?: number } = {}): Promise<{ query: string; searchedSources: number; candidates: { sourceId: string; id: string; name: string; description: string; sha256: string; score: number }[]; failedSources: { sourceId: string; reason: string }[] }> {
  const text = query.trim();
  if (!text || text.length > 500) throw new Error('Source search query must contain 1–500 characters.');
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 20)) throw new Error('Source search result limit must be an integer from 1 to 20.');
  const limit = options.limit ?? 10;
  const terms = [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])];
  const home = options.home ?? dataHome();
  const sources = approvedSources(home).slice(0, maxSources);
  const current = readSourceIndex(home);
  const entries = new Map(current.entries.filter(entry => sources.some(source => source.id === entry.sourceId)).map(entry => [entry.sourceId, entry]));
  const candidates: { sourceId: string; id: string; name: string; description: string; sha256: string; score: number }[] = [];
  const failedSources: { sourceId: string; reason: string }[] = [];
  for (const source of sources) {
    try {
      let entry = entries.get(source.id);
      if (!entry || entry.configRevision !== source.configRevision || Date.now() - entry.indexedAt > indexTtlMs) {
        const preview = await previewSource(source.source);
        // shortcut: index the first 1,000 valid records per source; add pagination if sources routinely exceed this limit.
        entry = { sourceId: source.id, indexedAt: Date.now(), attemptedAt: Date.now(), configRevision: source.configRevision, complete: preview.complete, ...(preview.complete ? {} : { reason: preview.incompleteReasons.join('; ') }), candidates: preview.valid.slice(0, maxIndexedCandidatesPerSource).map(({ id, name, description, sha256 }) => ({ id, name, description, sha256 })) };
        entries.set(source.id, entry);
      }
      if (entry.complete === false) failedSources.push({ sourceId: source.id, reason: 'Source scan was incomplete; cached candidates may be stale.' });
      for (const skill of entry.candidates) {
        const words = new Set(`${skill.name.replaceAll('-', ' ')} ${skill.description}`.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []);
        const score = terms.filter(term => [...words].some(word => word === term || word.length >= 4 && term.length >= 4 && (word.startsWith(term) || term.startsWith(word)))).length;
        if (score) candidates.push({ sourceId: source.id, id: skill.id, name: skill.name, description: skill.description, sha256: skill.sha256, score });
      }
    } catch { failedSources.push({ sourceId: source.id, reason: 'Could not scan this approved source; check connectivity and source contents.' }); }
  }
  writeSourceIndex({ version: 1, entries: [...entries.values()] }, home);
  candidates.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { query: text, searchedSources: sources.length, candidates: candidates.slice(0, limit), failedSources };
}

export async function refreshApprovedSource(id: string, home = dataHome()): Promise<{ sourceId: string; configRevision: number; attemptedAt: number; lastSuccessfulRefresh?: number; lastFailedRefresh?: number; complete: boolean; candidateCount: number; stale: boolean; reason?: string }> {
  const source = approvedSources(home).find(item => item.id === id);
  if (!source) throw new Error(`Approved source not found: ${id}`);
  const index = readSourceIndex(home);
  const previous = index.entries.find(entry => entry.sourceId === id);
  const attemptedAt = Date.now();
  try {
    const preview = await previewSource(source.source);
    const entry = { sourceId: id, indexedAt: preview.complete ? attemptedAt : (previous?.indexedAt ?? 0), attemptedAt, configRevision: source.configRevision, ...(preview.complete ? {} : { failedAt: attemptedAt, reason: preview.incompleteReasons.join('; ') }), complete: preview.complete, candidates: preview.valid.slice(0, maxIndexedCandidatesPerSource).map(({ id: candidateId, name, description, sha256 }) => ({ id: candidateId, name, description, sha256 })) };
    writeSourceIndex({ version: 1, entries: [...index.entries.filter(item => item.sourceId !== id), entry] }, home);
    return { sourceId: id, configRevision: source.configRevision, attemptedAt, ...(preview.complete ? { lastSuccessfulRefresh: attemptedAt } : previous?.indexedAt ? { lastSuccessfulRefresh: previous.indexedAt } : {}), ...(!preview.complete ? { lastFailedRefresh: attemptedAt } : {}), complete: preview.complete, candidateCount: entry.candidates.length, stale: !preview.complete, ...(preview.complete ? {} : { reason: entry.reason }) };
  } catch {
    const reason = 'Could not refresh source; check availability and source contents.';
    const entry = { sourceId: id, indexedAt: previous?.indexedAt ?? 0, attemptedAt, failedAt: attemptedAt, configRevision: source.configRevision, complete: false, reason, candidates: previous?.candidates ?? [] };
    writeSourceIndex({ version: 1, entries: [...index.entries.filter(item => item.sourceId !== id), entry] }, home);
    return { sourceId: id, configRevision: source.configRevision, attemptedAt, ...(previous?.indexedAt ? { lastSuccessfulRefresh: previous.indexedAt } : {}), lastFailedRefresh: attemptedAt, complete: false, candidateCount: entry.candidates.length, stale: entry.candidates.length > 0, reason };
  }
}

export async function installApprovedSkill(sourceIdValue: string, candidateId: string, home = dataHome()): Promise<Pick<SkillRecord, 'id' | 'name' | 'description' | 'sha256' | 'runtimeTrust'>> {
  const source = approvedSources(home).find(item => item.id === sourceIdValue);
  if (!source) throw new Error(`Approved source not found: ${sourceIdValue}`);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(candidateId)) throw new Error('Invalid skill candidate ID.');
  const installed = await installSourceSkill(source.source, candidateId, home, source.canonicalNamespace);
  return { id: installed.id, name: installed.name, description: installed.description, sha256: installed.sha256, runtimeTrust: installed.runtimeTrust };
}
