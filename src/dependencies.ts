import semver from 'semver';
import { parseDocument } from 'yaml';

const packageId = /^pkg--[a-f0-9]{32}$/;
const skillId = /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/;
const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const normalizedVersion = (value: string): string | null => {
  const parsed = semver.parse(value);
  return parsed ? `${parsed.version}${parsed.build.length ? `+${parsed.build.join('.')}` : ''}` : null;
};

export type DependencyDeclaration = { name: string; logicalId?: never; contentId?: never; range?: string } | { name?: never; logicalId: string; contentId?: never; range?: string } | { name?: never; logicalId?: never; contentId: string; range?: never };
export type DependencyCandidate = {
  logicalId: string;
  name: string;
  namespace?: string;
  contentId: string;
  contentHash: string;
  version: string | null;
  dependencies?: DependencyDeclaration[];
  conflicts?: string[];
  eligible?: boolean;
  selected?: boolean;
  pinned?: boolean;
  archived?: boolean;
  unavailableReason?: string;
  manifestBytes: number;
  packageBytes?: number;
  resourceBytes?: number;
  executableBytes?: number;
  instructionTokens?: number;
};
export type DependencyRoot = { logicalId: string; contentId?: string; range?: string } | { contentId: string };
export type DependencyConflict = { kind: 'missing' | 'ambiguous' | 'incompatible' | 'explicit-conflict' | 'unavailable' | 'integrity' | 'cycle'; dependency: string; logicalId?: string; range?: string; candidates?: string[]; reason?: string };
export type DependencyLimits = {
  maxRoots?: number;
  enforceInstructionTokenBudget?: boolean;
  maxCandidates?: number; maxPackages?: number; maxDepth?: number; maxEdges?: number; maxManifestBytes?: number;
  maxPackageBytes?: number; maxResourceBytes?: number; maxInstructionTokens?: number; maxSolverSteps?: number;
};
export type PackageLock = {
  schemaVersion: 1;
  status: 'resolved' | 'conflict' | 'incomplete';
  roots: ({ logicalId: string; contentId?: string; range?: string } | { contentId: string })[];
  packages: { logicalId: string; name: string; namespace?: string; version: string | null; contentId: string; contentHash: string; dependencies: { logicalId: string; contentId: string; range?: string }[] }[];
  usage: { candidateVersions: number; solverSteps: number; packages: number; depth: number; edges: number; manifestBytes: number; packageBytes: number; resourceBytes: number; executableBytes: number; instructionTokens: number };
  conflicts: DependencyConflict[];
  reason?: { reason: 'candidate-limit' | 'package-limit' | 'depth-limit' | 'edge-limit' | 'manifest-byte-limit' | 'package-byte-limit' | 'resource-byte-limit' | 'instruction-token-limit' | 'solver-limit' | 'state-changed'; maximum?: number };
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

const defaultLimits: Required<DependencyLimits> = {
  maxRoots: 32, enforceInstructionTokenBudget: true, maxCandidates: 5000, maxPackages: 64, maxDepth: 32, maxEdges: 256, maxManifestBytes: 2 * 1024 * 1024,
  maxPackageBytes: 16 * 1024 * 1024, maxResourceBytes: 4 * 1024 * 1024, maxInstructionTokens: 6000, maxSolverSteps: 10000
};
const maximumLimits: Required<DependencyLimits> = {
  maxRoots: 500, enforceInstructionTokenBudget: true, maxCandidates: 20000, maxPackages: 500, maxDepth: 64, maxEdges: 2048, maxManifestBytes: 16 * 1024 * 1024,
  maxPackageBytes: 64 * 1024 * 1024, maxResourceBytes: 16 * 1024 * 1024, maxInstructionTokens: 20000, maxSolverSteps: 50000
};

export function resolveDependencyLock(roots: DependencyRoot[], candidates: DependencyCandidate[], limits: DependencyLimits = {}, loadCandidate?: (candidate: DependencyCandidate) => DependencyCandidate): PackageLock {
  const maxima: Required<Omit<DependencyLimits, 'enforceInstructionTokenBudget'>> & { enforceInstructionTokenBudget: boolean } = { ...defaultLimits, ...limits };
  for (const [name, value] of Object.entries(maxima)) {
    if (name === 'enforceInstructionTokenBudget') continue;
    const maximum = maximumLimits[name as keyof Omit<DependencyLimits, 'enforceInstructionTokenBudget'>];
    if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > maximum) throw new Error(`${name} must be a positive safe integer no greater than ${maximum}.`);
  }
  if (!Array.isArray(roots) || roots.length < 1 || roots.length > maxima.maxRoots) throw new Error(`Dependency resolution requires between 1 and ${maxima.maxRoots} root packages.`);
  const empty = (status: PackageLock['status'], conflicts: DependencyConflict[] = [], reason?: NonNullable<PackageLock['reason']>, usage = zeroUsage()): PackageLock => ({ schemaVersion: 1, status, roots: [], packages: [], usage, conflicts, ...(reason ? { reason } : {}) });
  const validCandidate = (item: DependencyCandidate): boolean => packageId.test(item.logicalId) && skillName.test(item.name) && skillId.test(item.contentId) && /^[a-f0-9]{64}$/.test(item.contentHash) && (item.version === null || normalizedVersion(item.version) === item.version) && ['manifestBytes', 'packageBytes', 'resourceBytes', 'executableBytes', 'instructionTokens'].every(key => item[key as keyof DependencyCandidate] === undefined || Number.isSafeInteger(item[key as keyof DependencyCandidate]) && Number(item[key as keyof DependencyCandidate]) >= 0) && (item.dependencies === undefined || Array.isArray(item.dependencies)) && (item.conflicts === undefined || Array.isArray(item.conflicts));
  if (candidates.some(item => !validCandidate(item))) throw new Error('Dependency catalog contains invalid package metadata.');
  const unique = new Map<string, DependencyCandidate>();
  const immutable = new Map<string, DependencyCandidate>();
  for (const item of candidates) {
    const contentKey = `${item.logicalId}\0${item.contentId}`;
    const previousContent = immutable.get(contentKey);
    if (previousContent && (previousContent.contentHash !== item.contentHash || previousContent.name !== item.name)) throw new Error('Dependency catalog contains conflicting immutable package metadata.');
    immutable.set(contentKey, item);
    const key = `${contentKey}\0${item.version ?? ''}`;
    const previous = unique.get(key);
    if (previous && (previous.contentHash !== item.contentHash || previous.version !== item.version || previous.name !== item.name)) throw new Error('Dependency catalog contains conflicting immutable package metadata.');
    unique.set(key, item);
  }
  const catalog = [...unique.values()].sort(compareCandidate);
  const byLogical = group(catalog, item => item.logicalId);
  const byName = group(catalog, item => item.name);
  const byContent = group(catalog, item => item.contentId);
  type Edge = { logicalId: string; contentId: string; range?: string };
  type State = { selected: Map<string, DependencyCandidate>; edges: Map<string, Edge[]>; expanded: Set<string> };
  type Requirement = { declaration: DependencyDeclaration; from?: string; contentId?: string; depth: number };
  const initial: State = { selected: new Map(), edges: new Map(), expanded: new Set() };
  let steps = 0, explored = 0;
  let incomplete: NonNullable<PackageLock['reason']> | undefined;
  let conflict: DependencyConflict | undefined;
  let lastUsage = zeroUsage();
  const emptyUsage = (): PackageLock['usage'] => ({ ...lastUsage, candidateVersions: explored, solverSteps: steps });
  const eligible = (rows: DependencyCandidate[]): DependencyCandidate[] => rows.filter(row => row.eligible !== false);
  const matching = (rows: DependencyCandidate[], range?: string): DependencyCandidate[] => rows.filter(row => range === undefined || row.version !== null && semver.satisfies(row.version, range));
  const target = (declaration: DependencyDeclaration): { rows: DependencyCandidate[]; compatible: DependencyCandidate[]; identity?: string; label: string; range?: string; contentId?: string } => {
    if ('logicalId' in declaration) {
      const rows = byLogical.get(declaration.logicalId) ?? [];
      return { rows, compatible: matching(rows, declaration.range), identity: declaration.logicalId, label: declaration.logicalId, ...(declaration.range ? { range: declaration.range } : {}) };
    }
    if ('contentId' in declaration) {
      const rows = byContent.get(declaration.contentId) ?? [];
      const identities = [...new Set(rows.map(row => row.logicalId))];
      return { rows, compatible: rows, ...(identities.length === 1 ? { identity: identities[0] } : {}), label: declaration.contentId, contentId: declaration.contentId };
    }
    const all = byName.get(declaration.name) ?? [];
    const compatible = matching(all, declaration.range);
    const identities = [...new Set((compatible.length ? compatible : all).map(row => row.logicalId))];
    return { rows: all, compatible, ...(identities.length === 1 ? { identity: identities[0] } : {}), label: declaration.name, ...(declaration.range ? { range: declaration.range } : {}) };
  };
  const measureUsage = (state: State): PackageLock['usage'] => {
    // Preserve the existing last-selected content-ID accounting and metric
    // order, without allocating five copies of the same selected values.
    const once = new Map<string, DependencyCandidate>();
    for (const item of state.selected.values()) once.set(item.contentId, item);
    let manifestBytes = 0, packageBytes = 0, resourceBytes = 0, executableBytes = 0, instructionTokens = 0, edges = 0;
    for (const item of once.values()) {
      manifestBytes += item.manifestBytes;
      packageBytes += item.packageBytes ?? item.manifestBytes;
      resourceBytes += item.resourceBytes ?? 0;
      executableBytes += item.executableBytes ?? 0;
      instructionTokens += item.instructionTokens ?? 0;
    }
    for (const rows of state.edges.values()) edges += rows.length;
    return {
      candidateVersions: explored, solverSteps: steps, packages: state.selected.size,
      depth: edges === 0 ? 0 : maxGraphDepth(state.edges, rootIds),
      edges, manifestBytes, packageBytes, resourceBytes, executableBytes, instructionTokens
    };
  };
  const checkComplete = (state: State): { usage?: PackageLock['usage']; failure?: DependencyConflict; reason?: NonNullable<PackageLock['reason']> } => {
    const cycle = findCycle(state.edges);
    if (cycle) return { failure: { kind: 'cycle', dependency: cycle.join(' -> '), candidates: cycle } };
    // With no explicit declarations there is no pair to inspect. Otherwise
    // retain the original sorted pair order and deterministic first conflict.
    if ([...state.selected.values()].some(item => item.conflicts?.length)) {
      const explicit = [...state.selected.values()].sort(compareCandidate);
      for (let index = 0; index < explicit.length; index++) {
        const a = explicit[index]!;
        const aRefs = new Set([a.name, a.logicalId, a.contentId]);
        for (let otherIndex = index + 1; otherIndex < explicit.length; otherIndex++) {
          const other = explicit[otherIndex]!;
          if (!a.conflicts?.length && !other.conflicts?.length) continue;
          const bRefs = new Set([other.name, other.logicalId, other.contentId]);
          if ((a.conflicts ?? []).some(value => bRefs.has(value)) || (other.conflicts ?? []).some(value => aRefs.has(value))) return { failure: { kind: 'explicit-conflict', dependency: a.logicalId, logicalId: a.logicalId, candidates: [a.contentId, other.contentId] } };
        }
      }
    }
    const usage = measureUsage(state);
    lastUsage = usage;
    const tests: [keyof DependencyLimits, number, number, NonNullable<PackageLock['reason']>['reason']][] = [
      ['maxPackages', usage.packages, maxima.maxPackages, 'package-limit'], ['maxDepth', usage.depth, maxima.maxDepth, 'depth-limit'],
      ['maxEdges', usage.edges, maxima.maxEdges, 'edge-limit'], ['maxManifestBytes', usage.manifestBytes, maxima.maxManifestBytes, 'manifest-byte-limit'],
      ['maxPackageBytes', usage.packageBytes, maxima.maxPackageBytes, 'package-byte-limit'], ['maxResourceBytes', usage.resourceBytes, maxima.maxResourceBytes, 'resource-byte-limit'],
      ...(maxima.enforceInstructionTokenBudget ? [['maxInstructionTokens', usage.instructionTokens, maxima.maxInstructionTokens, 'instruction-token-limit'] as [keyof DependencyLimits, number, number, NonNullable<PackageLock['reason']>['reason']]] : [])
    ];
    for (const [, value, maximum, reason] of tests) if (value > maximum) return { reason: { reason, maximum }, usage };
    if (steps > maxima.maxSolverSteps) return { reason: { reason: 'solver-limit', maximum: maxima.maxSolverSteps }, usage };
    return { usage };
  };
  const rootIds = new Set<string>();
  const rootRequirements: Requirement[] = [];
  const rootOutput: PackageLock['roots'] = [];
  for (const root of roots) {
    let logical: string | undefined; let rows: DependencyCandidate[]; let range: string | undefined;
    if ('logicalId' in root) {
      if (!packageId.test(root.logicalId) || (root.contentId !== undefined && !skillId.test(root.contentId)) || (root.range !== undefined && !semver.validRange(root.range))) throw new Error('Invalid dependency lock root.');
      logical = root.logicalId; range = root.range;
      rows = matching(byLogical.get(logical) ?? [], range).filter(row => root.contentId === undefined || row.contentId === root.contentId);
      rootIds.add(logical);
      rootOutput.push({ logicalId: logical, ...(root.contentId ? { contentId: root.contentId } : {}), ...(range ? { range } : {}) });
      rootRequirements.push({ declaration: { logicalId: logical, ...(range ? { range } : {}) }, ...(root.contentId ? { contentId: root.contentId } : {}), depth: 0 });
      continue;
    }
    if (!skillId.test(root.contentId)) throw new Error('Invalid dependency lock root.');
    rows = byContent.get(root.contentId) ?? [];
    const identities = [...new Set(rows.map(row => row.logicalId))];
    if (identities.length > 1) { const result = empty('conflict', [{ kind: 'ambiguous', dependency: root.contentId, candidates: identities.sort() }]); result.roots.push({ contentId: root.contentId }); return result; }
    logical = identities[0];
    if (logical) { rootIds.add(logical); rootOutput.push({ logicalId: logical, contentId: root.contentId }); rootRequirements.push({ declaration: { logicalId: logical }, contentId: root.contentId, depth: 0 }); }
    else { rootOutput.push({ contentId: root.contentId }); rootRequirements.push({ declaration: { contentId: root.contentId }, depth: 0 }); }
  }

  const recordEdge = (state: State, from: string | undefined, to: DependencyCandidate, range?: string): State => {
    if (!from || from.startsWith('root:')) return state;
    const edge: Edge = { logicalId: to.logicalId, contentId: to.contentId, ...(range ? { range } : {}) };
    const rows = state.edges.get(from) ?? [];
    if (!rows.some(item => item.logicalId === edge.logicalId && item.contentId === edge.contentId && item.range === edge.range)) state.edges.set(from, [...rows, edge]);
    return state;
  };
  const checkAccumulated = (state: State): boolean => {
    lastUsage = measureUsage(state);
    if (lastUsage.packages > maxima.maxPackages) { incomplete ??= { reason: 'package-limit', maximum: maxima.maxPackages }; return false; }
    if (lastUsage.edges > maxima.maxEdges) { incomplete ??= { reason: 'edge-limit', maximum: maxima.maxEdges }; return false; }
    const totals: [number, number, NonNullable<PackageLock['reason']>['reason']][] = [
      [lastUsage.manifestBytes, maxima.maxManifestBytes, 'manifest-byte-limit'],
      [lastUsage.packageBytes, maxima.maxPackageBytes, 'package-byte-limit'],
      [lastUsage.resourceBytes, maxima.maxResourceBytes, 'resource-byte-limit'],
      ...(maxima.enforceInstructionTokenBudget ? [[lastUsage.instructionTokens, maxima.maxInstructionTokens, 'instruction-token-limit'] as [number, number, NonNullable<PackageLock['reason']>['reason']]] : [])
    ];
    for (const [value, maximum, reason] of totals) if (value > maximum) { incomplete ??= { reason, maximum }; return false; }
    return true;
  };
  const solve = (queue: Requirement[], state: State): State | undefined => {
    if (!queue.length) {
      const check = checkComplete(state);
      if (check.reason) { incomplete ??= check.reason; return undefined; }
      if (check.failure) { conflict = check.failure; return undefined; }
      return state;
    }
    if (++steps > maxima.maxSolverSteps) { incomplete ??= { reason: 'solver-limit', maximum: maxima.maxSolverSteps }; return undefined; }
    const requirement = queue[0]!;
    const rest = queue.slice(1);
    const { declaration, from } = requirement;
    if (requirement.depth > maxima.maxDepth) { incomplete ??= { reason: 'depth-limit', maximum: maxima.maxDepth }; return undefined; }
    const matched = target(declaration);
    const identities = [...new Set((matched.compatible.length ? matched.compatible : matched.rows).map(row => row.logicalId))];
    if (!matched.rows.length) { conflict = { kind: 'missing', dependency: matched.label, ...(matched.identity ? { logicalId: matched.identity } : {}), ...(matched.range ? { range: matched.range } : {}) }; return undefined; }
    if (matched.range && !matched.compatible.length) { conflict = { kind: 'incompatible', dependency: matched.label, ...(matched.identity ? { logicalId: matched.identity } : {}), range: matched.range }; return undefined; }
    if (!matched.identity || identities.length > 1) { conflict = { kind: 'ambiguous', dependency: matched.label, candidates: identities.sort() }; return undefined; }
    const allIdentity = byLogical.get(matched.identity) ?? [];
    const scopedRows = matched.compatible.filter(row => row.logicalId === matched.identity && (!matched.contentId || row.contentId === matched.contentId) && (!requirement.contentId || row.contentId === requirement.contentId));
    if ((matched.contentId || requirement.contentId) && !scopedRows.length) { conflict = { kind: 'incompatible', dependency: matched.label, logicalId: matched.identity, ...(matched.range ? { range: matched.range } : {}) }; return undefined; }
    const options = eligible(scopedRows).sort(compareCandidate);
    if (!options.length) {
      const reason = scopedRows.map(row => row.unavailableReason).find(Boolean) ?? 'untrusted-or-unavailable';
      conflict = { kind: reason === 'integrity' ? 'integrity' : 'unavailable', dependency: matched.label, logicalId: matched.identity, ...(matched.range ? { range: matched.range } : {}), reason };
      return undefined;
    }
    if (matched.range && !matching(allIdentity, matched.range).length) { conflict = { kind: 'incompatible', dependency: matched.label, logicalId: matched.identity, range: matched.range }; return undefined; }
    const assigned = state.selected.get(matched.identity);
    if (assigned) {
      if (matched.contentId && assigned.contentId !== matched.contentId || requirement.contentId && assigned.contentId !== requirement.contentId || matched.range && (assigned.version === null || !semver.satisfies(assigned.version, matched.range))) { conflict = { kind: 'incompatible', dependency: matched.label, logicalId: matched.identity, ...(matched.range ? { range: matched.range } : {}) }; return undefined; }
      const next = cloneState(state); recordEdge(next, from, assigned, matched.range);
      if (!checkAccumulated(next)) return undefined;
      return next.expanded.has(assigned.logicalId) ? solve(rest, next) : expand(assigned, rest, next, requirement.depth);
    }
    for (const base of options) {
      if (++explored > maxima.maxCandidates) { incomplete ??= { reason: 'candidate-limit', maximum: maxima.maxCandidates }; return undefined; }
      let option = base;
      if (loadCandidate && base.eligible !== false) {
        try {
          const loaded = loadCandidate(base);
          if (loaded.logicalId !== base.logicalId || loaded.contentId !== base.contentId || loaded.contentHash !== base.contentHash || loaded.version !== base.version || loaded.name !== base.name) throw new Error('Loaded candidate identity differs from the catalog.');
          option = { ...base, ...loaded, eligible: true };
        }
        catch (error) {
          const message = error instanceof Error ? error.message : '';
          const denied = /not trusted|not available|quarantined|permission|archived|selected|revoked/i.test(message);
          conflict = { kind: denied ? 'unavailable' : 'integrity', dependency: base.name, logicalId: base.logicalId, reason: denied ? 'authorization-changed-during-resolution' : 'candidate-integrity-check-failed' };
          continue;
        }
      }
      const next = cloneState(state); next.selected.set(option.logicalId, option); recordEdge(next, from, option, matched.range);
      if (!checkAccumulated(next)) continue;
      const result = expand(option, rest, next, requirement.depth);
      if (result) return result;
      if (incomplete && explored >= maxima.maxCandidates) return undefined;
    }
    return undefined;
  };
  function expand(candidate: DependencyCandidate, rest: Requirement[], state: State, depth: number): State | undefined {
    if (state.expanded.has(candidate.logicalId)) return solve(rest, state);
    const declarations = candidate.dependencies ?? [];
    const next = cloneState(state); next.expanded.add(candidate.logicalId);
    const requirements = declarations.map(declaration => ({ declaration, from: candidate.logicalId, depth: depth + 1 }));
    return solve([...requirements, ...rest], next);
  }
  const solved = solve(rootRequirements, initial);
  if (!solved) {
    const result = empty(incomplete ? 'incomplete' : 'conflict', incomplete ? [] : conflict ? [conflict] : [], incomplete, emptyUsage());
    result.roots = rootOutput.sort((a, b) => ('logicalId' in a ? a.logicalId : '').localeCompare('logicalId' in b ? b.logicalId : '') || (a.contentId ?? '').localeCompare(b.contentId ?? ''));
    return result;
  }
  const checked = checkComplete(solved);
  if (!checked.usage) return empty('conflict', checked.failure ? [checked.failure] : [], checked.reason, emptyUsage());
  return {
    schemaVersion: 1, status: 'resolved', roots: rootOutput.sort((a, b) => ('logicalId' in a ? a.logicalId : '').localeCompare('logicalId' in b ? b.logicalId : '') || (a.contentId ?? '').localeCompare(b.contentId ?? '')),
    packages: [...solved.selected.values()].sort((a, b) => a.logicalId.localeCompare(b.logicalId)).map(item => ({ logicalId: item.logicalId, name: item.name, ...(item.namespace ? { namespace: item.namespace } : {}), version: item.version, contentId: item.contentId, contentHash: item.contentHash, dependencies: [...(solved.edges.get(item.logicalId) ?? [])].sort((a, b) => a.logicalId.localeCompare(b.logicalId) || a.contentId.localeCompare(b.contentId)) })),
    usage: checked.usage, conflicts: []
  };
}

function compareCandidate(a: DependencyCandidate, b: DependencyCandidate): number {
  if (a.version === null) return b.version === null ? a.contentId.localeCompare(b.contentId) : 1;
  if (b.version === null) return -1;
  return semver.rcompare(a.version, b.version) || a.version.localeCompare(b.version) || a.contentId.localeCompare(b.contentId);
}
function group<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const result = new Map<string, T[]>();
  for (const item of items) {
    const id = key(item);
    const rows = result.get(id);
    if (rows) rows.push(item);
    else result.set(id, [item]);
  }
  return result;
}
function cloneState(state: { selected: Map<string, DependencyCandidate>; edges: Map<string, { logicalId: string; contentId: string; range?: string }[]>; expanded: Set<string> }): typeof state {
  return { selected: new Map(state.selected), edges: new Map([...state.edges].map(([id, edges]) => [id, [...edges]])), expanded: new Set(state.expanded) };
}
function findCycle(edges: Map<string, { logicalId: string }[]>): string[] | undefined {
  const visiting = new Set<string>(), visited = new Set<string>();
  const visit = (id: string, path: string[]): string[] | undefined => {
    if (visiting.has(id)) return [...path.slice(path.indexOf(id)), id];
    if (visited.has(id)) return undefined;
    visiting.add(id);
    for (const target of [...new Set((edges.get(id) ?? []).map(edge => edge.logicalId))].sort()) { const cycle = visit(target, [...path, id]); if (cycle) return cycle; }
    visiting.delete(id); visited.add(id); return undefined;
  };
  for (const id of [...edges.keys()].sort()) { const cycle = visit(id, []); if (cycle) return cycle; }
  return undefined;
}
function maxGraphDepth(edges: Map<string, { logicalId: string }[]>, roots: Set<string>): number {
  const cache = new Map<string, number>();
  const visiting = new Set<string>();
  const walk = (id: string): number => {
    const known = cache.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const depth = Math.max(0, ...(edges.get(id) ?? []).map(edge => 1 + walk(edge.logicalId)));
    visiting.delete(id);
    cache.set(id, depth);
    return depth;
  };
  return Math.max(0, ...[...roots].map(walk));
}
function zeroUsage(): PackageLock['usage'] { return { candidateVersions: 0, solverSteps: 0, packages: 0, depth: 0, edges: 0, manifestBytes: 0, packageBytes: 0, resourceBytes: 0, executableBytes: 0, instructionTokens: 0 }; }
