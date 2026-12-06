import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveDependencyPlan } from './dependency_service.js';
import { managedNativeSkillPublications, nativeCapabilityTarget, nativeSkillLinked, restoreWiring, unpublishNativeSkill, wireCapability, type NativeHarness } from './capabilities.js';
import type { DependencyRoot } from './dependencies.js';
import { readRegistry, registryRevision } from './store.js';

export type NativeCatalogue = { version: 1; packages: { logicalId: string; contentId?: string; required: boolean }[] };
export type SkillPolicyMode = 'native-only' | 'guided' | 'enforced' | 'strict';
const cataloguePath = (project: string): string => join(resolve(project), '.skill-manager', 'native-catalogue.json');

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
  if (existsSync(directory) && (lstatSync(directory).isSymbolicLink() || !lstatSync(directory).isDirectory())) throw new Error('Refusing to write a native catalogue through a non-directory or symlinked .skill-manager path.');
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
  if (input.observedContentIds === undefined) return { state: 'unknown', decision: input.enforcementSupported && ['enforced', 'strict'].includes(input.mode) ? 'block' : 'advisory', missing: [] };
  const observed = new Set(input.observedContentIds);
  const missing = input.requiredContentIds.filter(id => !observed.has(id));
  const state = missing.length ? 'missing' as const : 'ready' as const;
  return { state, decision: missing.length && input.enforcementSupported && ['enforced', 'strict'].includes(input.mode) ? 'block' : missing.length ? 'advisory' : 'continue', missing };
}

export function planNativeCatalogue(catalogue: NativeCatalogue, harness: NativeHarness, project: string, home: string) {
  const registry = readRegistry(home);
  const roots: DependencyRoot[] = catalogue.packages.map(item => ({ logicalId: item.logicalId, ...(item.contentId ? { contentId: item.contentId } : {}) }));
  const plan = roots.length ? resolveDependencyPlan(roots, home) : {
    schemaVersion: 1 as const, status: 'resolved' as const, roots: [], packages: [], conflicts: [],
    usage: { candidateVersions: 0, solverSteps: 0, packages: 0, depth: 0, edges: 0, manifestBytes: 0, packageBytes: 0, resourceBytes: 0, executableBytes: 0, instructionTokens: 0 },
    registryRevision: registryRevision(home)
  };
  const target = nativeCapabilityTarget('skill', harness, project);
  const names = new Map<string, string>();
  for (const pkg of plan.packages) {
    const prior = names.get(pkg.name);
    if (prior && prior !== pkg.contentId) throw new Error(`Native skill name conflict for "${pkg.name}"; no package was published.`);
    names.set(pkg.name, pkg.contentId);
  }
  const unavailable = catalogue.packages.flatMap(item => {
    const row = registry.packageVersions.find(pkg => pkg.logicalId === item.logicalId && (!item.contentId || pkg.contentId === item.contentId));
    return row ? [] : [{ logicalId: item.logicalId, contentId: item.contentId, reason: 'selected package version is unavailable' }];
  });
  const packages = plan.packages.map(pkg => ({ ...pkg, state: nativeSkillLinked(pkg.contentId, harness, project, home) ? 'already-published' as const : 'would-publish' as const }));
  const desired = new Set(plan.packages.map(pkg => pkg.contentId));
  const stalePublications = managedNativeSkillPublications(harness, project, home).filter(id => !desired.has(id));
  return { version: 1 as const, harness, project: resolve(project), target, roots: catalogue.packages, status: plan.status, packages, stalePublications, conflicts: plan.conflicts, unavailable, registryRevision: plan.registryRevision };
}

export function applyNativeCatalogue(catalogue: NativeCatalogue, harness: NativeHarness, project: string, home: string) {
  const plan = planNativeCatalogue(catalogue, harness, project, home);
  if (plan.status !== 'resolved' || plan.unavailable.length || plan.conflicts.length) throw new Error('Native catalogue cannot be published: selected skills or dependencies are unavailable.');
  const transactions: string[] = [];
  try {
    for (const pkg of plan.packages) if (pkg.state !== 'already-published') transactions.push(wireCapability(pkg.contentId, harness, project, home).transaction);
  } catch (error) {
    for (const transaction of transactions.reverse()) restoreWiring(transaction, home, project);
    throw error;
  }
  return { ...plan, packages: plan.packages.map(pkg => ({ ...pkg, state: 'published' as const })), transactions };
}

export function reconcileNativeCatalogue(catalogue: NativeCatalogue, harness: NativeHarness, project: string, home: string, apply = false) {
  const plan = planNativeCatalogue(catalogue, harness, project, home);
  if (!apply) return plan;
  if (plan.status !== 'resolved' || plan.unavailable.length || plan.conflicts.length) throw new Error('Native catalogue cannot be reconciled: selected skills or dependencies are unavailable.');
  const published = applyNativeCatalogue(catalogue, harness, project, home);
  const unpublished = plan.stalePublications.map(id => ({ id, count: unpublishNativeSkill(id, harness, project, home) }));
  return { ...published, stalePublications: plan.stalePublications, unpublished };
}
