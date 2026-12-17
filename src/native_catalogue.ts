import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, realpathSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { resolveDependencyPlan } from './dependency_service.js';
import type { DependencyLimits } from './dependencies.js';
import { managedNativeSkillPublications, nativeCapabilityTarget, nativeSkillLinked, restoreWiring, unpublishNativeSkill, wireCapability, type NativeHarness } from './capabilities.js';
import type { DependencyRoot } from './dependencies.js';
import { readRegistry, registryRevision } from './store.js';

export type NativeCatalogue = { version: 1; packages: { logicalId: string; contentId?: string; required: boolean }[] };
export type SkillPolicyMode = 'native-only' | 'guided' | 'enforced' | 'strict';
const cataloguePath = (project: string): string => join(resolve(project), '.harness-buddy', 'native-catalogue.json');
const publicationPlansPath = (home: string): string => join(home, 'native-catalogue-plans');
const catalogueHash = (catalogue: NativeCatalogue): string => createHash('sha256').update(JSON.stringify({ version: catalogue.version, packages: [...catalogue.packages].sort((a, b) => a.logicalId.localeCompare(b.logicalId)) })).digest('hex');

function nativeTreeHash(target: string): string {
  const hash = createHash('sha256');
  let entries = 0, bytes = 0;
  const visit = (path: string, relativePath: string): void => {
    if (++entries > 20_000) throw new Error('Native publication target exceeds the 20,000-entry review limit.');
    let stat;
    try { stat = lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { hash.update(`missing\0${relativePath}\0`); return; } throw error; }
    if (stat.isSymbolicLink()) { if (!relativePath) throw new Error('Native publication root cannot be a symlink.'); hash.update(`link\0${relativePath}\0${readlinkSync(path)}`); return; }
    if (stat.isDirectory()) {
      hash.update(`dir\0${relativePath}\0`);
      for (const name of readdirSync(path).sort()) visit(join(path, name), relativePath ? `${relativePath}/${name}` : name);
      return;
    }
    if (!stat.isFile()) throw new Error(`Unsupported native publication entry: ${relativePath}`);
    bytes += stat.size;
    if (bytes > 512 * 1024 * 1024) throw new Error('Native publication target exceeds the 512 MiB review limit.');
    hash.update(`file\0${relativePath}\0${stat.mode & 0o777}\0`);
    hash.update(readFileSync(path));
  };
  visit(target, '');
  return hash.digest('hex');
}
const nativeTargetHash = (target?: string): string => target ? nativeTreeHash(target) : createHash('sha256').update('unsupported-native-target').digest('hex');

function assertSafeNativeTarget(project: string, target?: string): void {
  if (!target) return;
  const root = realpathSync(project);
  if (target !== root && !target.startsWith(`${root}${sep}`)) throw new Error('Native publication target escapes the physical project directory.');
  let current = root;
  for (const part of relative(root, target).split(sep).filter(Boolean)) {
    current = join(current, part);
    if (!existsSync(current)) break;
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Native publication target crosses a symlink or non-directory path.');
  }
}
export const nativeCatalogueDependencyLimits: Readonly<DependencyLimits> = Object.freeze({
  maxRoots: 500, maxPackages: 500, maxCandidates: 20_000, maxSolverSteps: 50_000,
  maxDepth: 32, maxEdges: 256, maxManifestBytes: 16 * 1024 * 1024, maxPackageBytes: 64 * 1024 * 1024,
  maxResourceBytes: 16 * 1024 * 1024, enforceInstructionTokenBudget: false
});

export function readNativeCatalogue(project: string): NativeCatalogue {
  const path = cataloguePath(project);
  if (!existsSync(path)) return { version: 1, packages: [] };
  if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isFile() || lstatSync(path).size > 256 * 1024) throw new Error('Native catalogue must be a regular file no larger than 256 KiB.');
  const value = JSON.parse(readFileSync(path, 'utf8')) as NativeCatalogue;
  if (value.version !== 1 || !Array.isArray(value.packages) || value.packages.length > 500 || value.packages.some(item => !item || typeof item.logicalId !== 'string' || !/^pkg--[a-f0-9]{32}$/.test(item.logicalId) || (item.contentId !== undefined && (typeof item.contentId !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(item.contentId))) || typeof item.required !== 'boolean') || new Set(value.packages.map(item => item.logicalId)).size !== value.packages.length) throw new Error('Invalid native catalogue schema.');
  return value;
}

export function writeNativeCatalogue(project: string, value: NativeCatalogue): string {
  const path = cataloguePath(project);
  const directory = dirname(path);
  const current = readNativeCatalogue(project);
  const next = { version: 1 as const, packages: [...value.packages].sort((a, b) => a.logicalId.localeCompare(b.logicalId)) };
  if (current.version !== 1 || next.packages.length > 500 || next.packages.some(item => !/^pkg--[a-f0-9]{32}$/.test(item.logicalId) || (item.contentId !== undefined && !/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(item.contentId)) || typeof item.required !== 'boolean') || new Set(next.packages.map(item => item.logicalId)).size !== next.packages.length) throw new Error('Invalid native catalogue selection.');
  if (existsSync(directory) && (lstatSync(directory).isSymbolicLink() || !lstatSync(directory).isDirectory())) throw new Error('Refusing to write a native catalogue through a non-directory or symlinked .harness-buddy path.');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (existsSync(path) && (lstatSync(path).isSymbolicLink() || !lstatSync(path).isFile())) throw new Error('Refusing to replace a non-regular native catalogue.');
  const temp = `${path}.${randomUUID()}.tmp`;
  try { writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { flag: 'wx', mode: 0o600 }); renameSync(temp, path); }
  catch (error) { try { unlinkSync(temp); } catch {} throw error; }
  return path;
}

export function evaluateRequiredSkillPolicy(input: { mode: SkillPolicyMode; requiredContentIds: string[]; observedContentIds?: string[]; protectedOperation: boolean; skillLoadingOperation?: boolean; enforcementSupported: boolean }): { state: 'not-required' | 'ready' | 'missing' | 'unknown'; decision: 'continue' | 'block' | 'advisory'; missing: string[] } {
  const validId = (id: string): boolean => /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id);
  if (!Array.isArray(input.requiredContentIds) || input.requiredContentIds.length > 100 || input.requiredContentIds.some(id => !validId(id)) || new Set(input.requiredContentIds).size !== input.requiredContentIds.length || input.observedContentIds && (input.observedContentIds.length > 500 || input.observedContentIds.some(id => !validId(id)))) throw new Error('Invalid exact skill identity in required-skill policy evidence.');
  if (!input.protectedOperation || input.skillLoadingOperation || !input.requiredContentIds.length) return { state: 'not-required', decision: 'continue', missing: [] };
  if (input.observedContentIds === undefined) return { state: 'unknown', decision: 'advisory', missing: [] };
  const observed = new Set(input.observedContentIds);
  const missing = input.requiredContentIds.filter(id => !observed.has(id));
  const state = missing.length ? 'missing' as const : 'ready' as const;
  return { state, decision: missing.length ? 'advisory' : 'continue', missing };
}

export function planNativeCatalogue(catalogue: NativeCatalogue, harness: NativeHarness, project: string, home: string) {
  const registry = readRegistry(home);
  const roots: DependencyRoot[] = catalogue.packages.map(item => ({ logicalId: item.logicalId, ...(item.contentId ? { contentId: item.contentId } : {}) }));
  const plan = roots.length ? resolveDependencyPlan(roots, home, nativeCatalogueDependencyLimits) : {
    schemaVersion: 1 as const, status: 'resolved' as const, roots: [], packages: [], conflicts: [],
    usage: { candidateVersions: 0, solverSteps: 0, packages: 0, depth: 0, edges: 0, manifestBytes: 0, packageBytes: 0, resourceBytes: 0, executableBytes: 0, instructionTokens: 0 },
    registryRevision: registryRevision(home)
  };
  const physicalProject = realpathSync(project);
  const target = nativeCapabilityTarget('skill', harness, physicalProject);
  assertSafeNativeTarget(physicalProject, target);
  const names = new Map<string, string>();
  const nameConflicts: { name: string; contentIds: string[] }[] = [];
  for (const pkg of plan.packages) {
    const prior = names.get(pkg.name);
    if (prior && prior !== pkg.contentId) {
      const existing = nameConflicts.find(item => item.name === pkg.name);
      if (existing) existing.contentIds.push(pkg.contentId);
      else nameConflicts.push({ name: pkg.name, contentIds: [prior, pkg.contentId] });
    }
    names.set(pkg.name, pkg.contentId);
  }
  const unavailable = catalogue.packages.flatMap(item => {
    const row = registry.packageVersions.find(pkg => pkg.logicalId === item.logicalId && (!item.contentId || pkg.contentId === item.contentId));
    return row ? [] : [{ logicalId: item.logicalId, contentId: item.contentId, reason: 'selected package version is unavailable' }];
  });
  const packages = plan.packages.map(pkg => ({ ...pkg, state: nativeSkillLinked(pkg.contentId, harness, physicalProject, home) ? 'already-published' as const : 'would-publish' as const }));
  const desired = new Set(plan.packages.map(pkg => pkg.contentId));
  const currentManaged = managedNativeSkillPublications(harness, physicalProject, home);
  const stalePublications = currentManaged.filter(id => !desired.has(id));
  const managedRows = registry.skills.filter(skill => stalePublications.includes(skill.id));
  const replacements = packages.flatMap(pkg => {
    const old = managedRows.find(skill => skill.name === pkg.name && registry.packageVersions.some(version => version.logicalId === pkg.logicalId && version.contentId === skill.id));
    return old ? [{ logicalId: pkg.logicalId, previousContentId: old.id, contentId: pkg.contentId, reason: 'same-name version replacement requires a slot-safe replacement transaction' }] : [];
  });
  const replacementIds = new Set(replacements.map(item => item.previousContentId));
  const removals = stalePublications.filter(id => !replacementIds.has(id));
  const foreignConflicts = target ? packages.filter(pkg => pkg.state !== 'already-published' && existsSync(join(target, pkg.name)) && !currentManaged.includes(pkg.contentId) && !replacements.some(item => item.contentId === pkg.contentId)).map(pkg => ({ name: pkg.name, contentId: pkg.contentId, reason: 'native destination exists without a matching manager ownership record' })) : [];
  const additions = packages.filter(pkg => pkg.state === 'would-publish' && !replacements.some(item => item.contentId === pkg.contentId) && !foreignConflicts.some(item => item.contentId === pkg.contentId));
  const permissionChanges = packages.filter(pkg => pkg.state === 'would-publish' && currentManaged.includes(pkg.contentId));
  const unchanged = packages.filter(pkg => pkg.state === 'already-published');
  const publicationConflicts = [
    ...nameConflicts.map(item => ({ reason: 'same native name selected for different immutable content', ...item })),
    ...replacements,
    ...foreignConflicts,
    ...(!target ? [{ reason: `native publication is unsupported for ${harness}` }] : [])
  ];
  return { version: 1 as const, harness, project: resolve(project), projectIdentity: realpathSync(project), target, unsupportedTarget: !target, catalogueHash: catalogueHash({ version: 1, packages: catalogue.packages }), targetStateHash: nativeTargetHash(target), roots: catalogue.packages, status: plan.status, packages, additions, replacements, permissionChanges, removals, unchanged, stalePublications, publicationConflicts, conflicts: plan.conflicts, unavailable, registryRevision: plan.registryRevision };
}

export function saveNativeCataloguePlan(catalogue: NativeCatalogue, harness: NativeHarness, project: string, home: string): { planId: string; state: 'prepared'; expiresAt: string; plan: ReturnType<typeof planNativeCatalogue> } {
  if (catalogueHash(catalogue) !== catalogueHash(readNativeCatalogue(project))) throw new Error('Save the native catalogue selection before preparing its publication plan.');
  const plan = planNativeCatalogue(catalogue, harness, project, home);
  if (plan.status !== 'resolved' || plan.unsupportedTarget || plan.unavailable.length || plan.conflicts.length || plan.publicationConflicts.length) throw new Error('Cannot save an incomplete, conflicting, or unsupported native catalogue plan.');
  const planId = randomUUID();
  const directory = publicationPlansPath(home);
  if (existsSync(directory) && (lstatSync(directory).isSymbolicLink() || !lstatSync(directory).isDirectory())) throw new Error('Native catalogue plan storage must be a regular directory.');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
  const path = join(directory, `${planId}.json`);
  const temp = `${path}.${randomUUID()}.tmp`;
  try { writeFileSync(temp, `${JSON.stringify({ version: 1, planId, state: 'prepared', createdAt: new Date().toISOString(), expiresAt, catalogue, plan }, null, 2)}\n`, { flag: 'wx', mode: 0o600 }); renameSync(temp, path); }
  catch (error) { try { unlinkSync(temp); } catch {} throw error; }
  return { planId, state: 'prepared', expiresAt, plan };
}

export function applySavedNativeCataloguePlan(planId: string, harness: NativeHarness, project: string, home: string) {
  if (!/^[a-f0-9-]{36}$/.test(planId)) throw new Error('Invalid native catalogue plan ID.');
  const directory = publicationPlansPath(home);
  if (existsSync(directory) && (lstatSync(directory).isSymbolicLink() || !lstatSync(directory).isDirectory())) throw new Error('Native catalogue plan storage must be a regular directory.');
  const path = join(directory, `${planId}.json`);
  if (!existsSync(path) || lstatSync(path).isSymbolicLink() || !lstatSync(path).isFile() || lstatSync(path).size > 8 * 1024 * 1024) throw new Error('Saved native catalogue plan is unavailable.');
  const saved = JSON.parse(readFileSync(path, 'utf8')) as { version: number; planId: string; state: string; expiresAt: string; catalogue: NativeCatalogue; plan: ReturnType<typeof planNativeCatalogue> };
  if (saved.version !== 1 || saved.planId !== planId || saved.state !== 'prepared' || !Number.isFinite(Date.parse(saved.expiresAt)) || Date.parse(saved.expiresAt) <= Date.now()) throw new Error('Saved native catalogue plan is stale or expired.');
  if (saved.plan.unsupportedTarget || !saved.plan.target || saved.plan.harness !== harness || saved.plan.projectIdentity !== realpathSync(project) || saved.plan.catalogueHash !== catalogueHash(readNativeCatalogue(project)) || saved.plan.registryRevision !== registryRevision(home) || saved.plan.targetStateHash !== nativeTargetHash(saved.plan.target)) throw new Error('Saved native catalogue plan is stale; preview and review a new plan.');
  const current = planNativeCatalogue(saved.catalogue, harness, project, home);
  if (current.catalogueHash !== saved.plan.catalogueHash || current.targetStateHash !== saved.plan.targetStateHash || current.registryRevision !== saved.plan.registryRevision) throw new Error('Saved native catalogue plan changed; preview and review a new plan.');
  const physicalProject = realpathSync(project);
  const result = applyNativeCatalogue(saved.catalogue, harness, physicalProject, home, saved.plan);
  let unpublished: { id: string; count: number }[];
  try { unpublished = saved.plan.removals.map(id => ({ id, count: unpublishNativeSkill(id, harness, physicalProject, home) })); }
  catch (error) {
    const recovery = `${path}.${randomUUID()}.tmp`;
    try { writeFileSync(recovery, `${JSON.stringify({ ...saved, state: 'recovery-required' }, null, 2)}\n`, { flag: 'wx', mode: 0o600 }); renameSync(recovery, path); }
    catch { try { unlinkSync(recovery); } catch {} }
    throw new Error(`Native catalogue publication needs recovery after a cleanup failure: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
  const temp = `${path}.${randomUUID()}.tmp`;
  try { writeFileSync(temp, `${JSON.stringify({ ...saved, state: 'applied' }, null, 2)}\n`, { flag: 'wx', mode: 0o600 }); renameSync(temp, path); }
  catch (error) { try { unlinkSync(temp); } catch {} throw error; }
  return { planId, state: 'applied' as const, ...result, unpublished };
}

export function applyNativeCatalogue(catalogue: NativeCatalogue, harness: NativeHarness, project: string, home: string, reviewedPlan?: ReturnType<typeof planNativeCatalogue>) {
  const plan = planNativeCatalogue(catalogue, harness, project, home);
  if (reviewedPlan && (plan.catalogueHash !== reviewedPlan.catalogueHash || plan.registryRevision !== reviewedPlan.registryRevision || plan.targetStateHash !== reviewedPlan.targetStateHash || JSON.stringify(plan.packages) !== JSON.stringify(reviewedPlan.packages))) throw new Error('Saved native catalogue plan changed; preview and review a new plan.');
  if (plan.status !== 'resolved' || plan.unavailable.length || plan.conflicts.length || plan.publicationConflicts.length) throw new Error('Native catalogue cannot be published: selected skills, dependencies, or native destinations are unavailable or conflicting.');
  const transactions: string[] = [];
  try {
    for (const pkg of plan.packages) if (pkg.state !== 'already-published') transactions.push(wireCapability(pkg.contentId, harness, realpathSync(project), home).transaction);
  } catch (error) {
    for (const transaction of transactions.reverse()) restoreWiring(transaction, home, realpathSync(project));
    throw error;
  }
  return { ...plan, packages: plan.packages.map(pkg => ({ ...pkg, state: 'published' as const })), transactions };
}

export function reconcileNativeCatalogue(catalogue: NativeCatalogue, harness: NativeHarness, project: string, home: string, apply = false) {
  const plan = planNativeCatalogue(catalogue, harness, project, home);
  if (!apply) return plan;
  if (plan.status !== 'resolved' || plan.unavailable.length || plan.conflicts.length) throw new Error('Native catalogue cannot be reconciled: selected skills or dependencies are unavailable.');
  const physicalProject = realpathSync(project);
  const published = applyNativeCatalogue(catalogue, harness, physicalProject, home);
  const unpublished = plan.stalePublications.map(id => ({ id, count: unpublishNativeSkill(id, harness, physicalProject, home) }));
  return { ...published, stalePublications: plan.stalePublications, unpublished };
}
