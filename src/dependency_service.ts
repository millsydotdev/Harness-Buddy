import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { estimateTokens, isExecutableResource, readRegistryReadOnly, registryRevision } from './store.js';
import { parseDependencyDeclarations, resolveDependencyLock, type DependencyCandidate, type DependencyLimits, type DependencyRoot, type PackageLock } from './dependencies.js';
import { runtimeEligibility } from './lifecycle-state.js';
import { skillRoutingMetadataFromContent, trustedIndexedSkill, trustedSkillResourcePaths } from './skills.js';

export type DependencyPlanResult = PackageLock & { registryRevision: string };
export type DependencyCatalog = { candidates: DependencyCandidate[]; registryRevision: string; loadCandidate: (candidate: DependencyCandidate) => DependencyCandidate; home: string };
const currentRevision = (home: string): string => existsSync(join(home, 'registry.json')) ? registryRevision(home) : 'missing';

export function createDependencyCatalog(home: string): DependencyCatalog {
  const revision = currentRevision(home);
  const registry = readRegistryReadOnly(home);
  const skills = new Map(registry.skills.map(skill => [skill.id, skill]));
  const candidates: DependencyCandidate[] = registry.packageVersions.map(version => {
    const skill = skills.get(version.contentId);
    const lifecycle = registry.packageLifecycle?.packages[version.logicalId];
    const state = { selected: lifecycle?.selectedContentId === version.contentId, pinned: lifecycle?.pinnedContentId === version.contentId, archived: lifecycle?.archivedContentIds.includes(version.contentId) ?? false };
    if (!skill || skill.sha256 !== version.contentHash) return { logicalId: version.logicalId, name: version.name, namespace: version.namespace, contentId: version.contentId, contentHash: version.contentHash, version: version.version, ...state, eligible: false, unavailableReason: 'integrity', manifestBytes: 0 };
    const manifestBytes = skill.files.find(file => file.path === 'SKILL.md')?.size;
    const eligibility = runtimeEligibility(registry, skill, { logicalId: version.logicalId });
    return { logicalId: version.logicalId, name: version.name, namespace: version.namespace, contentId: version.contentId, contentHash: version.contentHash, version: version.version, ...state, eligible: eligibility.eligible && manifestBytes !== undefined, ...(!eligibility.eligible && eligibility.reason ? { unavailableReason: eligibility.reason } : manifestBytes === undefined ? { unavailableReason: 'integrity' } : {}), manifestBytes: manifestBytes ?? 0, packageBytes: skill.files.reduce((total, file) => total + file.size, 0) };
  });
  const loaded = new Map<string, DependencyCandidate>();
  const loadCandidate = (base: DependencyCandidate): DependencyCandidate => {
    const key = `${base.logicalId}\0${base.contentId}\0${base.version ?? ''}`;
    const cached = loaded.get(key);
    if (cached) return cached;
    const packageData = trustedIndexedSkill(base.contentId, home, base.logicalId);
    if (packageData.skill.sha256 !== base.contentHash || packageData.skill.name !== base.name) throw new Error('Package identity changed during dependency resolution.');
    const registryNow = readRegistryReadOnly(home);
    const current = registryNow.packageVersions.find(item => item.logicalId === base.logicalId && item.contentId === base.contentId);
    if (!current || current.contentHash !== base.contentHash || current.version !== base.version) throw new Error('Package identity changed during dependency resolution.');
    const resources = trustedSkillResourcePaths(packageData, home).map(path => packageData.skill.files.find(file => file.path === path)).filter((file): file is NonNullable<typeof file> => !!file);
    const executableBytes = resources.filter(file => file.classification === 'executable' || isExecutableResource(file.path, packageData.path)).reduce((total, file) => total + file.size, 0);
    const candidate: DependencyCandidate = {
      ...base,
      dependencies: parseDependencyDeclarations(packageData.content),
      conflicts: skillRoutingMetadataFromContent(packageData.content).conflicts,
      manifestBytes: Buffer.byteLength(packageData.content),
      packageBytes: packageData.skill.files.reduce((total, file) => total + file.size, 0),
      resourceBytes: resources.reduce((total, file) => total + (file.classification === 'executable' || isExecutableResource(file.path, packageData.path) ? 0 : file.size), 0),
      executableBytes,
      instructionTokens: estimateTokens(`## ${packageData.skill.name}\n${packageData.content}`) + 2
    };
    loaded.set(key, candidate);
    return candidate;
  };
  return { candidates, registryRevision: revision, loadCandidate, home };
}

export function resolveDependencyPlanFromCatalog(roots: DependencyRoot[], catalog: DependencyCatalog, limits: DependencyLimits = {}): DependencyPlanResult {
  const plan = resolveDependencyLock(roots, catalog.candidates, limits, catalog.loadCandidate);
  const revision = currentRevision(catalog.home);
  if (revision !== catalog.registryRevision) return { ...plan, status: 'incomplete', packages: [], conflicts: [], usage: { candidateVersions: 0, solverSteps: 0, packages: 0, depth: 0, edges: 0, manifestBytes: 0, packageBytes: 0, resourceBytes: 0, executableBytes: 0, instructionTokens: 0 }, reason: { reason: 'state-changed' }, registryRevision: revision };
  return { ...plan, registryRevision: catalog.registryRevision };
}

export function resolveDependencyPlan(roots: DependencyRoot[], home: string, limits: DependencyLimits = {}): DependencyPlanResult {
  return resolveDependencyPlanFromCatalog(roots, createDependencyCatalog(home), limits);
}
