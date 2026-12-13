import { createHash } from 'node:crypto';
import semver from 'semver';
import type { PackageProvenance, PackageVersionRecord, Registry, SkillRecord } from './types.js';

const digest = (value: string): string => createHash('sha256').update(value).digest('hex');

export function normalizeSemVer(value: string): string | null {
  const parsed = semver.parse(value);
  return parsed ? `${parsed.version}${parsed.build.length ? `+${parsed.build.join('.')}` : ''}` : null;
}

export function canonicalSource(value: string): string {
  if (!value || value.length > 2048 || /[\0\r\n]/.test(value)) throw new Error('Invalid package source identity.');
  if (/^https:\/\//i.test(value)) {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) throw new Error('Canonical source identifiers cannot contain credentials, queries, or fragments.');
    url.hostname = url.hostname.toLowerCase();
    url.pathname = (url.hostname === 'github.com' ? url.pathname.toLowerCase() : url.pathname).replace(/\/$/, '').replace(/\.git$/i, '');
    return url.toString().replace(/\/$/, '');
  }
  if (value.startsWith('npm:') && /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i.test(value.slice(4))) return `npm:${value.slice(4).toLowerCase()}`;
  if (/^(?:local|authored):[a-f0-9]{64}$/.test(value)) return value;
  if (/^(?:portable|unknown):[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(value)) return value;
  throw new Error('Unsupported canonical package source identity.');
}

export function validPackageProvenance(source: PackageProvenance, contentHash: string): boolean {
  try {
    return ['git', 'npm', 'local', 'archive', 'portable', 'authored', 'unknown'].includes(source.sourceType)
      && canonicalSource(source.canonicalSource) === source.canonicalSource
      && source.contentHash === contentHash && Number.isFinite(Date.parse(source.acquiredAt))
      && ['content-hash', 'npm-integrity', 'git-revision', 'unknown'].includes(source.verification)
      && (source.sourceRevision === undefined || /^[a-f0-9]{7,64}$/i.test(source.sourceRevision))
      && (source.repository === undefined || canonicalSource(source.repository) === source.repository)
      && (source.subdirectory === undefined || (!source.subdirectory.startsWith('/') && !source.subdirectory.includes('\\') && !source.subdirectory.split('/').some(part => part === '..' || part === '.')))
      && (source.branchOrTag === undefined || /^[A-Za-z0-9._/-]{1,256}$/.test(source.branchOrTag))
      && (source.declaredVersion === undefined || semver.valid(source.declaredVersion) !== null)
      && (source.npmIntegrity === undefined || /^sha512-[A-Za-z0-9+/]{86}==$/.test(source.npmIntegrity))
      && (source.updatePlanId === undefined || /^update--[a-f0-9]{24}$/.test(source.updatePlanId));
  } catch { return false; }
}

export function logicalPackageId(namespace: string, name: string): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new Error('Invalid package display name.');
  const source = canonicalSource(namespace);
  return `pkg--${digest(`${source}\0${name}`).slice(0, 32)}`;
}

export function packageVersionFor(skill: SkillRecord, provenance: PackageProvenance): PackageVersionRecord {
  const namespace = canonicalSource(provenance.canonicalSource);
  const declared = provenance.declaredVersion;
  const version = declared === undefined ? null : normalizeSemVer(declared);
  if (declared !== undefined && !version) throw new Error(`Invalid declared semantic version: ${declared}`);
  return {
    logicalId: logicalPackageId(namespace, skill.name), namespace, name: skill.name, publisherDeclared: false,
    contentId: skill.id, contentHash: skill.sha256, version,
    ...(provenance.sourceRevision ? { sourceRevision: provenance.sourceRevision } : {}), provenance: [{ ...provenance, canonicalSource: namespace }]
  };
}

export function mergePackageVersion(records: PackageVersionRecord[], incoming: PackageVersionRecord): void {
  const normalizedVersion = incoming.version === null ? null : normalizeSemVer(incoming.version);
  if (incoming.version !== null && !normalizedVersion) throw new Error(`Invalid declared semantic version: ${incoming.version}`);
  const candidate = { ...incoming, version: normalizedVersion };
  const existing = records.find(item => item.logicalId === candidate.logicalId && item.version === candidate.version && (candidate.version !== null || item.contentId === candidate.contentId));
  if (existing) {
    if (existing.contentId !== candidate.contentId || existing.contentHash !== candidate.contentHash) throw new Error(`Package version conflict for ${candidate.logicalId}@${candidate.version ?? candidate.contentId}.`);
    for (const provenance of candidate.provenance) if (!existing.provenance.some(item => item.canonicalSource === provenance.canonicalSource && item.sourceRevision === provenance.sourceRevision && item.contentHash === provenance.contentHash && item.updatePlanId === provenance.updatePlanId)) existing.provenance.push(provenance);
    return;
  }
  records.push(candidate);
  records.sort((a, b) => a.logicalId.localeCompare(b.logicalId) || (a.version === null ? (b.version === null ? 0 : 1) : b.version === null ? -1 : semver.compare(b.version, a.version)) || (a.version ?? '').localeCompare(b.version ?? '') || a.contentId.localeCompare(b.contentId));
}

/**
 * Harness roots hold copies of one library package. Collapse unselected local/legacy identities
 * for the same content into one record so resolve does not list every root as a separate package.
 * Groups with lifecycle state stay untouched, so a selection or pin never moves silently.
 */
export function consolidateContentBoundPackageVersions(registry: Registry): number {
  const groups = new Map<string, PackageVersionRecord[]>();
  for (const version of registry.packageVersions) {
    const contentBound = version.namespace.startsWith('local:') || version.namespace.startsWith('unknown:');
    if (version.version !== null || !contentBound) continue;
    const rows = groups.get(version.contentId);
    if (rows) rows.push(version); else groups.set(version.contentId, [version]);
  }
  const lifecycle = registry.packageLifecycle?.packages;
  let removed = 0;
  for (const rows of groups.values()) {
    if (rows.length < 2 || rows.some(row => lifecycle?.[row.logicalId])) continue;
    rows.sort((a, b) => Number(b.namespace.startsWith('unknown:')) - Number(a.namespace.startsWith('unknown:')) || a.logicalId.localeCompare(b.logicalId));
    const winner = rows[0]!;
    for (const other of rows.slice(1)) {
      for (const source of other.provenance) {
        if (!winner.provenance.some(current => current.canonicalSource === source.canonicalSource && current.sourceRevision === source.sourceRevision && current.contentHash === source.contentHash && current.updatePlanId === source.updatePlanId)) winner.provenance.push(source);
      }
      registry.packageVersions = registry.packageVersions.filter(version => version !== other);
      removed++;
    }
  }
  if (removed) registry.packageVersions.sort((a, b) => a.logicalId.localeCompare(b.logicalId) || (a.version === null ? (b.version === null ? 0 : 1) : b.version === null ? -1 : semver.compare(b.version, a.version)) || (a.version ?? '').localeCompare(b.version ?? '') || a.contentId.localeCompare(b.contentId));
  return removed;
}

export function legacyPackageVersions(skills: SkillRecord[]): PackageVersionRecord[] {
  return skills.map(skill => {
    const namespace = `unknown:${skill.id}`;
    const source: PackageProvenance = { sourceType: 'unknown', canonicalSource: namespace, contentHash: skill.sha256, acquiredAt: skill.importedAt, verification: 'unknown' };
    return { logicalId: logicalPackageId(namespace, skill.name), namespace, name: skill.name, publisherDeclared: false, contentId: skill.id, contentHash: skill.sha256, version: null, provenance: [source] };
  }).sort((a, b) => a.logicalId.localeCompare(b.logicalId));
}

export function normalizeRegistry(value: Record<string, unknown>): Registry {
  if (!Array.isArray(value.skills)) throw new Error('Invalid package registry.');
  if (value.version === 4) {
    if (!Array.isArray(value.capabilities) || !Array.isArray(value.packageVersions)) throw new Error('Invalid package version registry.');
    return value as unknown as Registry;
  }
  if (![1, 2, 3].includes(value.version as number)) throw new Error('Unsupported skill registry version.');
  if ((value.version === 3) && !Array.isArray(value.capabilities)) throw new Error('Invalid package registry.');
  const legacy = value.version === 1 ? value.skills.map((item: unknown) => {
    const skill = item as Record<string, unknown>;
    return { ...skill, runtimeTrust: 'untrusted', ...(skill.reviewRequired === false ? { syncApprovalHash: skill.sha256 } : {}) };
  }) : value.skills;
  return {
    version: 4,
    skills: legacy as SkillRecord[],
    capabilities: ((value.version === 1 || value.version === 2) ? [] : value.capabilities) as Registry['capabilities'],
    packageVersions: legacyPackageVersions(legacy as SkillRecord[]),
    ...(value.trustPolicy ? { trustPolicy: value.trustPolicy as NonNullable<Registry['trustPolicy']> } : {})
  };
}
