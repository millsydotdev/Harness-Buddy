import { existsSync, lstatSync, mkdirSync, opendirSync, readFileSync, readlinkSync, readdirSync, realpathSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { assertNativeWriter, markNativeWriterMutation, withNativeWriter, type NativeWriterToken } from './native_writer.js';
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
function nativeEntryExists(path: string): boolean {
  try { lstatSync(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

function assertSafeNativeTarget(project: string, target?: string): void {
  if (!target) return;
  const root = realpathSync(project);
  if (target !== root && !target.startsWith(`${root}${sep}`)) throw new Error('Native publication target escapes the physical project directory.');
  let current = root;
  for (const part of relative(root, target).split(sep).filter(Boolean)) {
    current = join(current, part);
    let stat;
    try { stat = lstatSync(current); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') break; throw error; }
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
  const target = nativeCapabilityTarget('skill', harness, physicalProject, 'project');
  assertSafeNativeTarget(physicalProject, target);
  // Older releases incorrectly used global-layout paths inside the project.
  // Never silently remove or migrate those publications in an ordinary plan.
  const legacyTarget = nativeCapabilityTarget('skill', harness, physicalProject, 'global');
  const legacyProjectPublications = legacyTarget !== target
    ? managedNativeSkillPublications(harness, physicalProject, home, 'global')
    : [];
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
  const packages = plan.packages.map(pkg => ({ ...pkg, state: nativeSkillLinked(pkg.contentId, harness, physicalProject, home, 'project') ? 'already-published' as const : 'would-publish' as const }));
  const desired = new Set(plan.packages.map(pkg => pkg.contentId));
  const currentManaged = managedNativeSkillPublications(harness, physicalProject, home, 'project');
  const stalePublications = currentManaged.filter(id => !desired.has(id));
  const managedRows = registry.skills.filter(skill => stalePublications.includes(skill.id));
  const replacements = packages.flatMap(pkg => {
    const old = managedRows.find(skill => skill.name === pkg.name && registry.packageVersions.some(version => version.logicalId === pkg.logicalId && version.contentId === skill.id));
    return old ? [{ logicalId: pkg.logicalId, previousContentId: old.id, contentId: pkg.contentId, reason: 'same-name version replacement requires a slot-safe replacement transaction' }] : [];
  });
  const replacementIds = new Set(replacements.map(item => item.previousContentId));
  const removals = stalePublications.filter(id => !replacementIds.has(id));
  const foreignConflicts = target ? packages.filter(pkg => pkg.state !== 'already-published' && nativeEntryExists(join(target, pkg.name)) && !currentManaged.includes(pkg.contentId) && !replacements.some(item => item.contentId === pkg.contentId)).map(pkg => ({ name: pkg.name, contentId: pkg.contentId, reason: 'native destination exists without a matching manager ownership record' })) : [];
  const additions = packages.filter(pkg => pkg.state === 'would-publish' && !replacements.some(item => item.contentId === pkg.contentId) && !foreignConflicts.some(item => item.contentId === pkg.contentId));
  const permissionChanges = packages.filter(pkg => pkg.state === 'would-publish' && currentManaged.includes(pkg.contentId));
  const unchanged = packages.filter(pkg => pkg.state === 'already-published');
  const publicationConflicts = [
    ...nameConflicts.map(item => ({ reason: 'same native name selected for different immutable content', ...item })),
    ...replacements,
    ...foreignConflicts,
    ...legacyProjectPublications.map(contentId => ({ contentId, reason: 'legacy global-layout publication exists inside this project; inspect and explicitly migrate before republishing' })),
    ...(!target ? [{ reason: `native publication is unsupported for ${harness}` }] : [])
  ];
  return { version: 1 as const, scope: 'project' as const, harness, project: resolve(project), projectIdentity: physicalProject, target, legacyProjectPublications, unsupportedTarget: !target, catalogueHash: catalogueHash({ version: 1, packages: catalogue.packages }), targetStateHash: nativeTargetHash(target), roots: catalogue.packages, status: plan.status, packages, additions, replacements, permissionChanges, removals, unchanged, stalePublications, publicationConflicts, conflicts: plan.conflicts, unavailable, registryRevision: plan.registryRevision };
}

// An interrupted mutation may leave native files changed before its last
// receipt was written. Do not start another publication for that project/harness
// until the outstanding exact transaction has been explicitly recovered.
function assertCatalogueRecoveryClear(home: string, project: string, harness: NativeHarness): void {
  const target = nativeCapabilityTarget('skill', harness, project, 'project');
  if (!target) throw new Error('Unsupported native catalogue project target.');
  assertSafeNativeTarget(project, target);
  const directory = publicationPlansPath(home);
  let stat;
  try { stat = lstatSync(directory); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Native catalogue recovery storage is not a regular directory.');
  const handle = opendirSync(directory);
  let entries = 0, bytes = 0;
  try {
    for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
      if (++entries > 20_000) throw new Error('Native catalogue recovery inventory exceeds its review limit.');
      if (!/^[a-f0-9-]{36}\.json$/.test(entry.name)) continue;
      const path = join(directory, entry.name);
      const row = lstatSync(path);
      if (!row.isFile() || row.isSymbolicLink() || row.size > 8 * 1024 * 1024) throw new Error('Native catalogue recovery record is unreadable.');
      bytes += row.size;
      if (bytes > 128 * 1024 * 1024) throw new Error('Native catalogue recovery inventory exceeds its review limit.');
      const saved = JSON.parse(readFileSync(path, 'utf8')) as { version?: number; state?: string; plan?: { harness?: string; projectIdentity?: string; target?: string; scope?: string } };
      if (saved.version !== 1 || !['prepared','applying','applied','recovery-required'].includes(saved.state ?? '') || !saved.plan || typeof saved.plan.harness !== 'string' || typeof saved.plan.projectIdentity !== 'string') throw new Error('Native catalogue recovery record is malformed; inspect it before publication.');
      if (saved.plan.projectIdentity === project && (saved.state === 'applying' || saved.state === 'recovery-required')) {
        // Several hosts (Codex, Gemini, Antigravity, Goose, Freebuff) share
        // the same physical project skill directory. Fence the slot, not the
        // host label. An incomplete legacy record cannot establish its slot.
        let priorTarget: string | undefined;
        try { priorTarget = nativeCapabilityTarget('skill', saved.plan.harness as NativeHarness, project, 'project'); } catch { /* unknown adapter */ }
        if (saved.plan.scope !== 'project' || !priorTarget || saved.plan.target !== priorTarget) throw new Error('A legacy or unknown native catalogue mutation needs recovery; do not retry project publication until reviewed.');
        if (priorTarget === target) throw new Error('A previous native catalogue mutation needs recovery for this physical target; do not retry publication until reviewed.');
      }
    }
  } finally { handle.closeSync(); }
}

function persistPublicationState(path: string, value: unknown): void {
  const temp = path + '.' + randomUUID() + '.tmp';
  try { writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); renameSync(temp, path); }
  catch (error) { try { unlinkSync(temp); } catch {} throw error; }
}

export function saveNativeCataloguePlan(catalogue: NativeCatalogue, harness: NativeHarness, project: string, home: string): { planId: string; state: 'prepared'; expiresAt: string; plan: ReturnType<typeof planNativeCatalogue> } {
  if (catalogueHash(catalogue) !== catalogueHash(readNativeCatalogue(project))) throw new Error('Save the native catalogue selection before preparing its publication plan.');
  assertCatalogueRecoveryClear(home, realpathSync(project), harness);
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

type NativeCatalogueOperationResult = ReturnType<typeof applyNativeCatalogueOperation>;
export type NativeCatalogueApplyResult = NativeCatalogueOperationResult & {
  planId: string;
  state: 'applied';
  unpublished: { id: string; count: number }[];
};

export function applySavedNativeCataloguePlan(planId: string, harness: NativeHarness, project: string, home: string): NativeCatalogueApplyResult {
  if (!/^[a-f0-9-]{36}$/.test(planId)) throw new Error('Invalid native catalogue plan ID.');
  const physicalProject = realpathSync(project);
  const target = nativeCapabilityTarget('skill', harness, physicalProject, 'project');
  if (!target) throw new Error('Unsupported native catalogue project target.');
  assertSafeNativeTarget(physicalProject,target);
  return withNativeWriter(home,target,'apply-catalogue',writer=>applySavedNativeCataloguePlanLocked(planId,harness,physicalProject,home,writer));
}

function applySavedNativeCataloguePlanLocked(planId: string, harness: NativeHarness, project: string, home: string, writer: NativeWriterToken): NativeCatalogueApplyResult {
  if (!/^[a-f0-9-]{36}$/.test(planId)) throw new Error('Invalid native catalogue plan ID.');
  const directory = publicationPlansPath(home);
  if (existsSync(directory) && (lstatSync(directory).isSymbolicLink() || !lstatSync(directory).isDirectory())) throw new Error('Native catalogue plan storage must be a regular directory.');
  const path = join(directory, `${planId}.json`);
  if (!existsSync(path) || lstatSync(path).isSymbolicLink() || !lstatSync(path).isFile() || lstatSync(path).size > 8 * 1024 * 1024) throw new Error('Saved native catalogue plan is unavailable.');
  const saved = JSON.parse(readFileSync(path, 'utf8')) as { version: number; planId: string; state: string; expiresAt: string; catalogue: NativeCatalogue; plan: ReturnType<typeof planNativeCatalogue> };
  if (saved.version !== 1 || saved.planId !== planId || saved.state !== 'prepared' || !Number.isFinite(Date.parse(saved.expiresAt)) || Date.parse(saved.expiresAt) <= Date.now()) throw new Error('Saved native catalogue plan is stale or expired.');
  const physicalProject = realpathSync(project);
  const target = nativeCapabilityTarget('skill', harness, physicalProject, 'project');
  // Do not hash a path supplied by a saved plan until the actual owner/scope
  // and current native target have been independently established.
  if (saved.plan.scope !== 'project' || saved.plan.unsupportedTarget || !target || saved.plan.target !== target || saved.plan.harness !== harness || saved.plan.projectIdentity !== physicalProject || saved.plan.catalogueHash !== catalogueHash(readNativeCatalogue(project)) || saved.plan.registryRevision !== registryRevision(home)) throw new Error('Saved native catalogue plan is stale; preview and review a new plan.');
  assertSafeNativeTarget(physicalProject, target);
  assertNativeWriter(writer,home,target);
  if (saved.plan.targetStateHash !== nativeTargetHash(target)) throw new Error('Saved native catalogue plan is stale; preview and review a new plan.');
  const current = planNativeCatalogue(saved.catalogue, harness, physicalProject, home);
  if (current.scope !== saved.plan.scope || current.target !== target || current.catalogueHash !== saved.plan.catalogueHash || current.targetStateHash !== saved.plan.targetStateHash || current.registryRevision !== saved.plan.registryRevision || JSON.stringify(current.removals) !== JSON.stringify(saved.plan.removals) || JSON.stringify(current.legacyProjectPublications) !== JSON.stringify(saved.plan.legacyProjectPublications)) throw new Error('Saved native catalogue plan changed; preview and review a new plan.');
  assertCatalogueRecoveryClear(home, physicalProject, harness);
  // Validate all removable owners/bytes before the first publication write.
  // Each actual unpublish independently revalidates the same exact inventory.
  for (const id of current.removals) unpublishNativeSkill(id, harness, physicalProject, home, 'project', true);
  let result: NativeCatalogueOperationResult | undefined;
  const unpublished: { id: string; count: number }[] = [];
  const record = (state: 'applying' | 'recovery-required' | 'applied') => persistPublicationState(path, { ...saved, state,
    publishedTransactions: result?.transactions ?? [], unpublished });
  markNativeWriterMutation(writer);
  record('applying');
  try {
    result = applyNativeCatalogueOperation(saved.catalogue, harness, physicalProject, home, writer, saved.plan);
    record('applying');
    for (const id of current.removals) {
      unpublished.push({ id, count: unpublishNativeSkill(id, harness, physicalProject, home, 'project', false, writer) });
      record('applying');
    }
    record('applied');
    return { planId, state: 'applied' as const, ...result, unpublished };
  } catch (error) {
    // The existing applying journal remains a recovery fence if recording the
    // failure itself is interrupted. Never describe a partial cleanup as atomic.
    try { record('recovery-required'); } catch { /* retain applying fence */ }
    throw new Error('Native catalogue mutation needs recovery; inspect recorded publication/cleanup progress before retrying.', { cause: error });
  }
}

function applyNativeCatalogueOperation(catalogue: NativeCatalogue, harness: NativeHarness, project: string, home: string, writer: NativeWriterToken, reviewedPlan?: ReturnType<typeof planNativeCatalogue>) {
  const plan = planNativeCatalogue(catalogue, harness, project, home);
  if (reviewedPlan && (reviewedPlan.scope !== 'project' || plan.target !== reviewedPlan.target || plan.harness !== reviewedPlan.harness || plan.projectIdentity !== reviewedPlan.projectIdentity || plan.catalogueHash !== reviewedPlan.catalogueHash || plan.registryRevision !== reviewedPlan.registryRevision || plan.targetStateHash !== reviewedPlan.targetStateHash || JSON.stringify(plan.packages) !== JSON.stringify(reviewedPlan.packages) || JSON.stringify(plan.removals) !== JSON.stringify(reviewedPlan.removals) || JSON.stringify(plan.legacyProjectPublications) !== JSON.stringify(reviewedPlan.legacyProjectPublications))) throw new Error('Saved native catalogue plan changed; preview and review a new plan.');
  if (plan.status !== 'resolved' || plan.unavailable.length || plan.conflicts.length || plan.publicationConflicts.length) throw new Error('Native catalogue cannot be published: selected skills, dependencies, or native destinations are unavailable or conflicting.');
  const transactions: string[] = [];
  try {
    for (const pkg of plan.packages) if (pkg.state !== 'already-published') transactions.push(wireCapability(pkg.contentId, harness, realpathSync(project), home, 'project', false, writer).transaction);
  } catch (error) {
    for (const transaction of transactions.reverse()) restoreWiring(transaction, home, realpathSync(project), writer);
    throw error;
  }
  return { ...plan, packages: plan.packages.map(pkg => ({ ...pkg, state: 'published' as const })), transactions };
}

export function applyNativeCatalogue(catalogue: NativeCatalogue, harness: NativeHarness, project: string, home: string, reviewedPlan?: ReturnType<typeof planNativeCatalogue>): NativeCatalogueApplyResult {
  // All exported mutation paths must carry a durable applying receipt.
  // Existing callers with a previously reviewed plan cannot use it to bypass
  // a stale target or replace the saved selection.
  if (reviewedPlan) {
    const current = planNativeCatalogue(catalogue, harness, project, home);
    if (JSON.stringify(current) !== JSON.stringify(reviewedPlan)) throw new Error('Reviewed native catalogue plan changed; preview and review a new plan.');
  }
  const saved = saveNativeCataloguePlan(catalogue, harness, project, home);
  return applySavedNativeCataloguePlan(saved.planId, harness, project, home);
}

export function reconcileNativeCatalogue(catalogue: NativeCatalogue, harness: NativeHarness, project: string, home: string, apply = false) {
  const plan = planNativeCatalogue(catalogue, harness, project, home);
  if (!apply) return plan;
  // Reconciliation is a saved selection mutation, not an unjournaled direct
  // cleanup. The caller must persist the desired catalogue before applying.
  const reviewed = saveNativeCataloguePlan(catalogue, harness, project, home);
  return applySavedNativeCataloguePlan(reviewed.planId, harness, project, home);
}
