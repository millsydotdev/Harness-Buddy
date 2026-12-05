import semver from 'semver';
import { parseDocument } from 'yaml';

const packageId = /^pkg--[a-f0-9]{32}$/;
const skillId = /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/;
const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type DependencyDeclaration = { name: string; logicalId?: never; contentId?: never; range?: string } | { name?: never; logicalId: string; contentId?: never; range?: string } | { name?: never; logicalId?: never; contentId: string; range?: never };
export type DependencyCandidate = {
  logicalId: string;
  name: string;
  contentId: string;
  contentHash: string;
  version: string | null;
  dependencies: DependencyDeclaration[];
  manifestBytes: number;
};
export type DependencyRoot = { logicalId: string; range?: string } | { contentId: string };
export type DependencyConflict = { kind: 'missing' | 'ambiguous' | 'incompatible' | 'cycle'; dependency: string; logicalId?: string; range?: string; candidates?: string[] };
export type PackageLock = {
  schemaVersion: 1;
  status: 'resolved' | 'conflict' | 'incomplete';
  roots: string[];
  packages: { logicalId: string; name: string; version: string | null; contentId: string; contentHash: string; dependencies: { logicalId: string; contentId: string; range?: string }[] }[];
  conflicts: DependencyConflict[];
  reason?: { reason: 'candidate-limit' | 'package-limit' | 'byte-limit'; maximum: number };
};

export function parseDependencyDeclarations(content: string): DependencyDeclaration[] {
  const match = content.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return [];
  const document = parseDocument(match[1] ?? '', { uniqueKeys: true });
  if (document.errors.length) throw new Error('Skill dependency frontmatter is invalid.');
  const manifest = document.toJS() as Record<string, unknown> | null;
  const metadata = manifest?.metadata && typeof manifest.metadata === 'object' && !Array.isArray(manifest.metadata) ? manifest.metadata as Record<string, unknown> : {};
  const raw = manifest?.dependencies ?? metadata.dependencies;
  if (raw === undefined) return [];
  const entries = Array.isArray(raw) ? raw : [raw];
  if (entries.length > 128) throw new Error('Skill declares more than 128 dependencies.');
  return entries.map((entry): DependencyDeclaration => {
    if (typeof entry === 'string') {
      const value = entry.trim();
      if (skillId.test(value)) return { contentId: value };
      const at = value.lastIndexOf('@');
      const name = at > 0 ? value.slice(0, at) : value;
      const range = at > 0 ? value.slice(at + 1) : undefined;
      if (!skillName.test(name) || (range !== undefined && !semver.validRange(range))) throw new Error('Skill dependency must be a package name, exact skill ID, or name@SemVer-range.');
      return { name, ...(range ? { range } : {}) };
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Skill dependency entries must be names or package selectors.');
    const value = entry as Record<string, unknown>;
    if (Object.keys(value).some(key => !['name', 'logicalId', 'contentId', 'version', 'range'].includes(key))) throw new Error('Skill dependency selector has an unsupported field.');
    const range = value.range ?? value.version;
    if (range !== undefined && (typeof range !== 'string' || !semver.validRange(range))) throw new Error('Skill dependency version must be a valid SemVer range.');
    if (value.name !== undefined && typeof value.name === 'string' && skillName.test(value.name) && value.logicalId === undefined && value.contentId === undefined) return { name: value.name, ...(range ? { range: range as string } : {}) };
    if (value.logicalId !== undefined && typeof value.logicalId === 'string' && packageId.test(value.logicalId) && value.name === undefined && value.contentId === undefined) return { logicalId: value.logicalId, ...(range ? { range: range as string } : {}) };
    if (value.contentId !== undefined && typeof value.contentId === 'string' && skillId.test(value.contentId) && value.name === undefined && value.logicalId === undefined && range === undefined) return { contentId: value.contentId };
    throw new Error('Skill dependency selector must contain one valid name, logicalId, or exact contentId.');
  });
}

export function resolveDependencyLock(roots: DependencyRoot[], candidates: DependencyCandidate[], limits: { maxCandidates?: number; maxPackages?: number; maxBytes?: number } = {}): PackageLock {
  const maxCandidates = limits.maxCandidates ?? 1000;
  const maxPackages = limits.maxPackages ?? 64;
  const maxBytes = limits.maxBytes ?? 2 * 1024 * 1024;
  for (const [name, value] of Object.entries({ maxCandidates, maxPackages, maxBytes })) if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive safe integer.`);
  if (!Array.isArray(roots) || roots.length < 1 || roots.length > 32) throw new Error('Dependency resolution requires between 1 and 32 root packages.');
  const empty = (status: PackageLock['status'], conflicts: DependencyConflict[] = [], reason?: NonNullable<PackageLock['reason']>): PackageLock => ({ schemaVersion: 1, status, roots: [], packages: [], conflicts, ...(reason ? { reason } : {}) });
  if (candidates.length > maxCandidates) return empty('incomplete', [], { reason: 'candidate-limit', maximum: maxCandidates });
  const validCandidate = (item: DependencyCandidate): boolean => packageId.test(item.logicalId) && skillName.test(item.name) && skillId.test(item.contentId) && /^[a-f0-9]{64}$/.test(item.contentHash) && (item.version === null || semver.valid(item.version) === item.version) && Number.isSafeInteger(item.manifestBytes) && item.manifestBytes >= 0 && Array.isArray(item.dependencies);
  if (candidates.some(item => !validCandidate(item))) throw new Error('Dependency catalog contains invalid package metadata.');
  const unique = new Map<string, DependencyCandidate>();
  for (const item of candidates) unique.set(`${item.logicalId}\0${item.contentId}`, item);
  const catalog = [...unique.values()].sort(compareCandidate);
  const byLogical = new Map<string, DependencyCandidate[]>();
  const byName = new Map<string, DependencyCandidate[]>();
  const byContent = new Map<string, DependencyCandidate[]>();
  for (const item of catalog) {
    byLogical.set(item.logicalId, [...(byLogical.get(item.logicalId) ?? []), item]);
    byName.set(item.name, [...(byName.get(item.name) ?? []), item]);
    byContent.set(item.contentId, [...(byContent.get(item.contentId) ?? []), item]);
  }
  const selected = new Map<string, DependencyCandidate>();
  const edges = new Map<string, Map<string, { logicalId: string; contentId: string; range?: string }>>();
  let totalBytes = 0;
  let failure: DependencyConflict | undefined;
  let incomplete: NonNullable<PackageLock['reason']> | undefined;

  const matching = (rows: DependencyCandidate[], range?: string): DependencyCandidate[] => rows.filter(row => range === undefined ? true : row.version !== null && semver.satisfies(row.version, range));
  const targetFor = (dependency: DependencyDeclaration): { logicalId?: string; rows: DependencyCandidate[]; label: string } => {
    if ('logicalId' in dependency) return { logicalId: dependency.logicalId, rows: byLogical.get(dependency.logicalId) ?? [], label: dependency.logicalId };
    if ('contentId' in dependency) {
      const rows = byContent.get(dependency.contentId) ?? [];
      const identities = [...new Set(rows.map(row => row.logicalId))];
      return { ...(identities.length === 1 && identities[0] ? { logicalId: identities[0] } : {}), rows, label: dependency.contentId };
    }
    const rows = byName.get(dependency.name) ?? [];
    const compatible = matching(rows, dependency.range);
    const identities = [...new Set((compatible.length ? compatible : rows).map(row => row.logicalId))];
    return { ...(identities.length === 1 && identities[0] ? { logicalId: identities[0] } : {}), rows: compatible.length ? compatible : rows, label: dependency.name };
  };

  type Requirement = { logicalId: string; range?: string; contentId?: string; from?: string; label: string; path: string[] };
  const resolveQueue = (queue: Requirement[]): boolean => {
    if (incomplete) return false;
    const [requirement, ...rest] = queue;
    if (!requirement) return true;
    const rows = byLogical.get(requirement.logicalId) ?? [];
    const options = matching(rows, requirement.range).filter(option => !requirement.contentId || option.contentId === requirement.contentId);
    const assigned = selected.get(requirement.logicalId);
    if (requirement.from) {
      const target = assigned ?? options[0];
      if (target) {
        const edge = { logicalId: target.logicalId, contentId: target.contentId, ...(requirement.range ? { range: requirement.range } : {}) };
        const fromEdges = edges.get(requirement.from) ?? new Map();
        fromEdges.set(target.logicalId, edge);
        edges.set(requirement.from, fromEdges);
      }
    }
    if (assigned) {
      if (requirement.contentId && assigned.contentId !== requirement.contentId || requirement.range && (assigned.version === null || !semver.satisfies(assigned.version, requirement.range))) {
        failure = { kind: 'incompatible', dependency: requirement.label, logicalId: requirement.logicalId, ...(requirement.range ? { range: requirement.range } : {}) };
        return false;
      }
      if (requirement.path.includes(requirement.logicalId)) {
        const cyclePath = requirement.path.slice(requirement.path.indexOf(requirement.logicalId));
        failure = { kind: 'cycle', dependency: cyclePath.join(' -> '), logicalId: requirement.logicalId, candidates: [...cyclePath, requirement.logicalId] };
        return false;
      }
      return resolveQueue(rest);
    }
    if (!rows.length) {
      failure = { kind: 'missing', dependency: requirement.label, logicalId: requirement.logicalId, ...(requirement.range ? { range: requirement.range } : {}) };
      return false;
    }
    if (!options.length) {
      failure = { kind: 'incompatible', dependency: requirement.label, logicalId: requirement.logicalId, ...(requirement.range ? { range: requirement.range } : {}) };
      return false;
    }
    for (const option of options) {
      if (selected.size >= maxPackages) { incomplete = { reason: 'package-limit', maximum: maxPackages }; return false; }
      // shortcut: byte accounting covers SKILL.md only; include resources if locks later close over them.
      if (totalBytes + option.manifestBytes > maxBytes) { incomplete = { reason: 'byte-limit', maximum: maxBytes }; return false; }
      const previousFailure = failure;
      const previousEdges = new Map([...edges].map(([from, links]) => [from, new Map(links)]));
      failure = undefined;
      selected.set(option.logicalId, option);
      totalBytes += option.manifestBytes;
      const requirements: Requirement[] = [];
      let bad = false;
      for (const dependency of option.dependencies) {
        if (dependency.range && !semver.validRange(dependency.range)) throw new Error('Dependency catalog contains an invalid version range.');
        const target = targetFor(dependency);
        const identities = [...new Set(target.rows.map(row => row.logicalId))];
        if (!target.rows.length) {
          failure = { kind: 'missing', dependency: target.label, ...(target.logicalId ? { logicalId: target.logicalId } : {}), ...(dependency.range ? { range: dependency.range } : {}) };
          bad = true;
          break;
        }
        if (!target.logicalId || identities.length !== 1) {
          failure = { kind: 'ambiguous', dependency: target.label, candidates: identities.sort() };
          bad = true;
          break;
        }
        requirements.push({ logicalId: target.logicalId, ...(dependency.range ? { range: dependency.range } : {}), ...(dependency.contentId ? { contentId: dependency.contentId } : {}), from: option.logicalId, label: target.label, path: [...requirement.path, option.logicalId] });
      }
      if (!bad && resolveQueue([...requirements, ...rest])) return true;
      selected.delete(option.logicalId);
      totalBytes -= option.manifestBytes;
      edges.clear();
      for (const [from, links] of previousEdges) edges.set(from, links);
      if (incomplete) return false;
      if (!failure) failure = previousFailure;
    }
    return false;
  };

  const rootRequirements: Requirement[] = [];
  for (const root of roots) {
    let rows: DependencyCandidate[];
    let installed: DependencyCandidate[];
    let identity: string | undefined;
    let range: string | undefined;
    if ('logicalId' in root) {
      if (!packageId.test(root.logicalId) || (root.range !== undefined && !semver.validRange(root.range))) throw new Error('Invalid dependency lock root.');
      identity = root.logicalId;
      range = root.range;
      installed = byLogical.get(identity) ?? [];
      rows = matching(installed, range);
    } else {
      if (!skillId.test(root.contentId)) throw new Error('Invalid dependency lock root.');
      rows = byContent.get(root.contentId) ?? [];
      installed = rows;
      const identities = [...new Set(rows.map(row => row.logicalId))];
      if (identities.length > 1) return empty('conflict', [{ kind: 'ambiguous', dependency: root.contentId, candidates: identities.sort() }]);
      identity = identities[0];
    }
    if (!identity || !rows.length) return empty('conflict', [{ kind: installed.length ? 'incompatible' : 'missing', dependency: 'logicalId' in root ? root.logicalId : root.contentId, ...('logicalId' in root ? { logicalId: root.logicalId } : {}), ...('range' in root && root.range ? { range: root.range } : {}) }]);
    rootRequirements.push({ logicalId: identity, ...(range ? { range } : {}), ...('contentId' in root ? { contentId: root.contentId } : {}), label: identity, path: [] });
  }
  if (!resolveQueue(rootRequirements)) return incomplete ? empty('incomplete', [], incomplete) : empty('conflict', failure ? [failure] : []);

  const cycle = (): string[] | undefined => {
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visit = (id: string, path: string[]): string[] | undefined => {
      if (visiting.has(id)) return [...path.slice(path.indexOf(id)), id];
      if (visited.has(id)) return undefined;
      visiting.add(id);
      for (const child of [...(edges.get(id)?.keys() ?? [])].sort()) {
        const found = visit(child, [...path, id]);
        if (found) return found;
      }
      visiting.delete(id);
      visited.add(id);
      return undefined;
    };
    for (const id of [...selected.keys()].sort()) {
      const found = visit(id, []);
      if (found) return found;
    }
    return undefined;
  };
  const cyclePath = cycle();
  if (cyclePath) return empty('conflict', [{ kind: 'cycle', dependency: cyclePath.join(' -> '), candidates: cyclePath }]);
  return {
    schemaVersion: 1,
    status: 'resolved',
    roots: [...new Set(rootRequirements.map(item => item.logicalId))].sort(),
    packages: [...selected.values()].sort((a, b) => a.logicalId.localeCompare(b.logicalId)).map(item => ({
      logicalId: item.logicalId, name: item.name, version: item.version, contentId: item.contentId, contentHash: item.contentHash,
      dependencies: [...(edges.get(item.logicalId)?.values() ?? [])].sort((a, b) => a.logicalId.localeCompare(b.logicalId))
    })),
    conflicts: []
  };
}

function compareCandidate(a: DependencyCandidate, b: DependencyCandidate): number {
  if (a.version === null) return b.version === null ? a.contentId.localeCompare(b.contentId) : 1;
  if (b.version === null) return -1;
  return semver.rcompare(a.version, b.version) || a.version.localeCompare(b.version) || a.contentId.localeCompare(b.contentId);
}
