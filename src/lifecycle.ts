import { createHash, randomUUID } from 'node:crypto';
import { join, resolve, sep } from 'node:path';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import semver from 'semver';
import { getSkill } from './skills.js';
import { nativePublicationRemovalInventory } from './capabilities.js';
import { assertNativeWriter, markNativeWriterMutation, withNativeWriter, type NativeWriterToken } from './native_writer.js';
import { parseDependencyDeclarations } from './dependencies.js';
import { dataHome, readRegistry, registryRevision, skillPermissions, writeRegistry } from './store.js';
import { runtimeEligibility } from './lifecycle-state.js';
import type { DiscoveredSkill, PackageLifecycle, PackageLifecycleEntry, PackageLifecycleEvent, PackageVersionRecord, Registry, SkillRecord } from './types.js';

export type LifecycleOperation = PackageLifecycleEvent['operation'];
export type LifecycleIntent = { operation: LifecycleOperation; logicalId: string; contentId?: string };
type LifecyclePlan = { formatVersion: 1; planId: string; expectedRevision: string | null; intent: LifecycleIntent; blockers: string[]; current: PackageLifecycleEntry | null; proposed: PackageLifecycleEntry | null; effects: Record<string, unknown> };

const validLogicalId = (value: string): boolean => /^pkg--[a-f0-9]{32}$/.test(value);
const validContentId = (value: string): boolean => /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(value);
const emptyEntry = (): PackageLifecycleEntry => ({ selectionManaged: false, archivedContentIds: [] });
const currentEntry = (registry: Registry, logicalId: string): PackageLifecycleEntry | null => {
  const entry = registry.packageLifecycle?.packages[logicalId];
  return entry ? structuredClone(entry) : null;
};
const setEntry = (registry: Registry, logicalId: string, entry: PackageLifecycleEntry | undefined): void => {
  registry.packageLifecycle ??= { version: 1, packages: {}, history: [] };
  if (entry) registry.packageLifecycle.packages[logicalId] = entry;
  else delete registry.packageLifecycle.packages[logicalId];
};
const recordEvent = (registry: Registry, event: PackageLifecycleEvent): void => {
  registry.packageLifecycle ??= { version: 1, packages: {}, history: [] };
  registry.packageLifecycle.history.push(event);
  registry.packageLifecycle.history = registry.packageLifecycle.history.slice(-1000);
};
const trustSummary = (registry: Registry, skill: SkillRecord | undefined): Record<string, unknown> => {
  if (!skill) return { runtimeTrust: 'removed', permissions: null, syncApproved: false };
  const permission = skillPermissions(skill, undefined, registry.trustPolicy ?? { version: 1, skills: {} });
  return { runtimeTrust: skill.runtimeTrust, trustHashMatches: skill.trustHash === skill.sha256, syncApproved: skill.syncApprovalHash === skill.sha256, permissions: permission };
};
const exactRows = (registry: Registry, logicalId: string): PackageVersionRecord[] => registry.packageVersions.filter(row => row.logicalId === logicalId);
const targetRow = (registry: Registry, logicalId: string, contentId?: string): PackageVersionRecord | undefined => registry.packageVersions.find(row => row.logicalId === logicalId && row.contentId === contentId);

function makePlan(intent: LifecycleIntent, home: string, knownNativePublications: string[] = []): LifecyclePlan {
  if (!intent || !validLogicalId(intent.logicalId) || !['select', 'deselect', 'pin', 'unpin', 'archive', 'unarchive', 'uninstall', 'rollback'].includes(intent.operation) || (intent.contentId !== undefined && !validContentId(intent.contentId))) throw new Error('Invalid package lifecycle operation or identity.');
  if (!['unpin', 'deselect'].includes(intent.operation) && !intent.contentId) throw new Error('This lifecycle operation requires an exact content ID.');
  const registry = readRegistry(home);
  const expectedRevision = registryRevision(home);
  const current = currentEntry(registry, intent.logicalId);
  const next = structuredClone(current ?? emptyEntry());
  const before = registry.packageVersions.filter(row => row.logicalId === intent.logicalId);
  const target = targetRow(registry, intent.logicalId, intent.contentId);
  const blockers: string[] = [];
  const skill = target ? registry.skills.find(row => row.id === target.contentId) : undefined;
  if (!['unpin', 'deselect'].includes(intent.operation) && !target) throw new Error(`No installed version matches both identities: ${intent.logicalId} ${intent.contentId}`);
  const selectedBefore = current?.selectedContentId;

  switch (intent.operation) {
    case 'select':
    case 'rollback': {
      if (next.archivedContentIds.includes(intent.contentId!)) blockers.push('The target version is archived; unarchive it before selecting or rolling back to it.');
      if (next.pinnedContentId && next.pinnedContentId !== intent.contentId) blockers.push(`Version ${next.pinnedContentId} is pinned; unpin it before selecting another version.`);
      if (skill?.runtimeTrust === 'quarantined') blockers.push('Quarantined content cannot be selected; review or restore its trust state first.');
      if (intent.operation === 'rollback') {
        const version = target!.version;
        const currentVersion = before.find(row => row.contentId === selectedBefore)?.version;
        const wasPreviouslySelected = registry.packageLifecycle?.history.some(event => event.logicalId === intent.logicalId && ['select', 'rollback'].includes(event.operation) && event.contentId === intent.contentId);
        if (!selectedBefore) blockers.push('Rollback requires an explicit current selection; use select to establish one first.');
        else if (!wasPreviouslySelected && (!version || !currentVersion || !semver.lt(version, currentVersion))) blockers.push('Rollback target is not an earlier declared version or a previously selected version; use select for an ordinary version change.');
        if (!skill || skill.runtimeTrust !== 'trusted' || skill.trustHash !== skill.sha256 || !skillPermissions(skill, home, registry.trustPolicy ?? { version: 1, skills: {} }).instructionLoading) blockers.push('Rollback target no longer has current runtime trust and instruction permission.');
        try { getSkill(intent.contentId!, home, registry); } catch { blockers.push('Rollback target package failed integrity validation.'); }
      }
      next.selectionManaged = true;
      next.selectedContentId = intent.contentId!;
      break;
    }
    case 'deselect':
      if (!current?.selectionManaged || !current.selectedContentId) blockers.push('This logical package has no explicit selection to clear.');
      if (current?.pinnedContentId) blockers.push(`Version ${current.pinnedContentId} is pinned; unpin it before clearing selection.`);
      delete next.selectedContentId;
      next.selectionManaged = true;
      break;
    case 'pin':
      if (!current?.selectionManaged || current.selectedContentId !== intent.contentId) blockers.push('Pin only the currently selected exact content ID; select it first.');
      if (current?.pinnedContentId && current.pinnedContentId !== intent.contentId) blockers.push(`Version ${current.pinnedContentId} is already pinned; unpin it first.`);
      next.selectionManaged = true;
      next.selectedContentId = intent.contentId!;
      next.pinnedContentId = intent.contentId!;
      break;
    case 'unpin':
      if (!current?.pinnedContentId) blockers.push('This logical package has no version pin.');
      delete next.pinnedContentId;
      break;
    case 'archive':
      if (next.selectedContentId === intent.contentId) blockers.push('The target is selected; select another installed version or deselect first.');
      if (next.pinnedContentId === intent.contentId) blockers.push('The target is pinned; unpin it first.');
      if (!next.archivedContentIds.includes(intent.contentId!)) next.archivedContentIds.push(intent.contentId!);
      next.archivedContentIds.sort();
      break;
    case 'unarchive':
      if (!next.archivedContentIds.includes(intent.contentId!)) blockers.push('The target version is not archived.');
      next.archivedContentIds = next.archivedContentIds.filter(id => id !== intent.contentId);
      break;
    case 'uninstall': {
      if (next.selectedContentId === intent.contentId) blockers.push('The target is selected; select another version or deselect before uninstalling.');
      if (next.pinnedContentId === intent.contentId) blockers.push('The target is pinned; unpin before uninstalling.');
      const remaining = registry.packageVersions.filter(row => !(row.logicalId === intent.logicalId && row.contentId === intent.contentId));
      const sharedReferences = remaining.filter(row => row.contentId === intent.contentId).map(row => ({ logicalId: row.logicalId, version: row.version }));
      const removesContent = sharedReferences.length === 0;
      const publicationInventory = removesContent ? nativePublicationRemovalInventory(new Set([intent.contentId!]), home) : { labels: [], uncertain: false };
      if (removesContent && (knownNativePublications.length || publicationInventory.labels.length)) blockers.push('The target has managed native publications; explicitly unpublish them from their original scopes before uninstalling.');
      if (removesContent && publicationInventory.uncertain) blockers.push('Native publication ownership inventory is incomplete or malformed; removal is refused until reviewed.');
      const dependents: { contentId: string; name: string; dependency: string }[] = [];
      if (removesContent && skill) {
        for (const dependent of registry.skills) {
          if (dependent.id === skill.id) continue;
          try {
            for (const dependency of parseDependencyDeclarations(getSkill(dependent.id, home).content)) {
              if (dependency.contentId === skill.id || dependency.logicalId === intent.logicalId || dependency.name === skill.name) dependents.push({ contentId: dependent.id, name: dependent.name, dependency: dependency.contentId ?? dependency.logicalId ?? dependency.name ?? skill.name });
            }
          } catch {
            blockers.push(`Cannot verify dependencies because installed package ${dependent.id} failed integrity validation.`);
          }
        }
        if (dependents.length) blockers.push('Installed packages declare a dependency on the target; remove or update those references first.');
      }
      const preferredSkills = (registry.trustPolicy?.preferredSkills ?? []).includes(intent.contentId!) ? [intent.contentId!] : [];
      const preferredPacks = Object.entries(registry.trustPolicy?.preferredPacks ?? {}).filter(([, ids]) => ids.includes(intent.contentId!)).map(([name]) => name);
      if (removesContent && (preferredSkills.length || preferredPacks.length)) blockers.push('The target is referenced by preferred skills or packs; remove those references first.');
      const nextLifecycle = registry.packageLifecycle ? structuredClone(registry.packageLifecycle) : { version: 1 as const, packages: {}, history: [] };
      const entry = nextLifecycle.packages[intent.logicalId];
      if (entry) {
        entry.archivedContentIds = entry.archivedContentIds.filter(id => id !== intent.contentId);
        if (!entry.selectionManaged && !entry.archivedContentIds.length && !entry.pinnedContentId) delete nextLifecycle.packages[intent.logicalId];
        else nextLifecycle.packages[intent.logicalId] = entry;
      }
      const trustBefore = trustSummary(registry, skill);
      const nextRegistry = structuredClone(registry);
      nextRegistry.packageVersions = remaining;
      const stillReferenced = remaining.some(row => row.contentId === intent.contentId);
      if (!stillReferenced) {
        nextRegistry.skills = nextRegistry.skills.filter(row => row.id !== intent.contentId);
        if (nextRegistry.trustPolicy) delete nextRegistry.trustPolicy.skills[intent.contentId!];
      }
      const trustAfter = trustSummary(nextRegistry, stillReferenced ? skill : undefined);
      const effects = {
        sharedContentReferences: sharedReferences,
        contentRemoved: removesContent,
        dependencyReferences: dependents,
        preferredSkillReferences: preferredSkills,
        preferredPackReferences: preferredPacks,
        knownNativePublications: [...new Set([...knownNativePublications, ...publicationInventory.labels])].sort(),
        nativePublicationInventoryUncertain: publicationInventory.uncertain,
        filesEligibleForRemoval: removesContent && skill ? skill.files.map(file => file.path).sort() : [],
        trustAndApprovalBefore: trustBefore,
        trustAndApprovalAfter: trustAfter,
        lifecycleState: nextLifecycle.packages[intent.logicalId] ?? null
      };
      const proposed = (entry ? structuredClone(entry) : current) ?? null;
      const material = { intent, expectedRevision, current, proposed, effects };
      return { formatVersion: 1, planId: createHash('sha256').update(JSON.stringify(material)).digest('hex').slice(0, 32), expectedRevision, intent, blockers, current, proposed, effects };
    }
  }
  setEntry(registry, intent.logicalId, next);
  const effects = {
    affectedVersions: before.map(row => ({ contentId: row.contentId, version: row.version, selected: row.contentId === current?.selectedContentId, pinned: row.contentId === current?.pinnedContentId, archived: current?.archivedContentIds.includes(row.contentId) ?? false })),
    trustAndApproval: trustSummary(registry, skill),
    runtimeAfter: skill ? runtimeEligibility(registry, skill).eligible ? 'eligible-subject-to-integrity-verification' : 'unavailable-under-current-trust-or-permission-policy' : 'unavailable',
    knownNativePublications: [...new Set(knownNativePublications)].sort()
  };
  const material = { intent, expectedRevision, current, proposed: next, effects };
  return { formatVersion: 1, planId: createHash('sha256').update(JSON.stringify(material)).digest('hex').slice(0, 32), expectedRevision, intent, blockers, current, proposed: next, effects };
}

export function planPackageLifecycle(intent: LifecycleIntent, home = dataHome(), knownNativePublications: string[] = []): LifecyclePlan {
  return makePlan(intent, home, knownNativePublications);
}

export function applyPackageLifecycle(intent: LifecycleIntent, planId: string, home = dataHome(), knownNativePublications: string[] = []): { applied: true; operation: LifecycleOperation; logicalId: string; contentId?: string } {
  if (intent.operation === 'uninstall') return withNativeWriter(home,undefined,'uninstall-package',writer=>applyPackageLifecycleLocked(intent,planId,home,knownNativePublications,writer));
  return applyPackageLifecycleLocked(intent,planId,home,knownNativePublications);
}

function applyPackageLifecycleLocked(intent: LifecycleIntent, planId: string, home: string, knownNativePublications: string[], writer?: NativeWriterToken): { applied: true; operation: LifecycleOperation; logicalId: string; contentId?: string } {
  if (!/^[a-f0-9]{32}$/.test(planId)) throw new Error('An exact plan ID from a dry run is required.');
  const plan = makePlan(intent, home, knownNativePublications);
  if (plan.planId !== planId) throw new Error('Lifecycle plan is stale or does not match this operation; preview again.');
  if (plan.blockers.length) throw new Error(plan.blockers.join(' '));
  const registry = readRegistry(home);
  const removedRelation = intent.operation === 'uninstall' ? targetRow(registry, intent.logicalId, intent.contentId) : undefined;
  const previousContentId = registry.packageLifecycle?.packages[intent.logicalId]?.selectedContentId;
  const entry = plan.proposed ? structuredClone(plan.proposed) : undefined;
  if (intent.operation === 'uninstall') {
    if (!removedRelation) throw new Error('Lifecycle plan target disappeared; preview again.');
    registry.packageVersions = registry.packageVersions.filter(row => !(row.logicalId === intent.logicalId && row.contentId === intent.contentId));
    if (!registry.packageVersions.some(row => row.contentId === intent.contentId)) {
      registry.skills = registry.skills.filter(row => row.id !== intent.contentId);
      if (registry.trustPolicy) delete registry.trustPolicy.skills[intent.contentId!];
    }
    const state = registry.packageLifecycle?.packages[intent.logicalId];
    if (state) {
      state.archivedContentIds = state.archivedContentIds.filter(id => id !== intent.contentId);
      if (state.selectionManaged || state.archivedContentIds.length || state.pinnedContentId) setEntry(registry, intent.logicalId, state);
      else setEntry(registry, intent.logicalId, undefined);
    }
  } else setEntry(registry, intent.logicalId, entry);
  const event: PackageLifecycleEvent = { operation: intent.operation, logicalId: intent.logicalId, ...(intent.contentId ? { contentId: intent.contentId } : {}), ...(previousContentId ? { previousContentId } : {}), occurredAt: new Date().toISOString() };
  recordEvent(registry, event);
  const transactionId = `transaction-${randomUUID()}`;
  const operations = intent.operation === 'uninstall' && !registry.skills.some(skill => skill.id === intent.contentId) && removedRelation
    ? [{ kind: 'remove' as const, target: `library/${intent.contentId}/${removedRelation.name}`, rollback: `transactions/${transactionId}/rollback/${intent.contentId}/${removedRelation.name}` }]
    : undefined;
  if (operations) {
    const inventory = nativePublicationRemovalInventory(new Set([intent.contentId!]), home);
    if (inventory.uncertain || inventory.labels.length) throw new Error('Native publication ownership changed or is uncertain; removal refused.');
    assertNativeWriter(writer,home); markNativeWriterMutation(writer);
    writeRegistry(registry, home, plan.expectedRevision, { id: transactionId, operations });
  } else {
    if (intent.operation === 'uninstall') { assertNativeWriter(writer,home); markNativeWriterMutation(writer); }
    writeRegistry(registry, home, plan.expectedRevision);
  }
  return { applied: true, operation: intent.operation, logicalId: intent.logicalId, ...(intent.contentId ? { contentId: intent.contentId } : {}) };
}

type UntrustedRemovalPlan = {
  formatVersion: 1; planId: string; expectedRevision: string | null;
  packages: { logicalId: string; contentId: string; name: string; sha256: string; integrity: 'verified' | 'invalid' }[];
  blockers: string[];
};

function untrustedRemovalSnapshot(home: string): { plan: UntrustedRemovalPlan; registry: Registry } {
  const expectedRevision = registryRevision(home);
  const registry = readRegistry(home);
  if (registryRevision(home) !== expectedRevision) throw new Error('Registry changed during removal planning; retry.');
  const targets = registry.skills.filter(skill => skill.runtimeTrust === 'untrusted');
  const targetIds = new Set(targets.map(skill => skill.id));
  const targetVersions = registry.packageVersions.filter(version => targetIds.has(version.contentId));
  const blockers: string[] = [];
  const publicationInventory = nativePublicationRemovalInventory(targetIds, home);
  if (publicationInventory.labels.length || publicationInventory.uncertain) blockers.push('An untrusted target may have a managed native publication; explicitly resolve publication ownership before bulk removal.');
  if (targets.some(skill => !targetVersions.some(version => version.contentId === skill.id))) blockers.push('An untrusted package is missing immutable version metadata.');
  const packages = targetVersions.map(version => {
    const skill = targets.find(item => item.id === version.contentId)!;
    let integrity: 'verified' | 'invalid' = 'verified';
    try { getSkill(skill.id, home, registry); } catch { integrity = 'invalid'; }
    return { logicalId: version.logicalId, contentId: skill.id, name: skill.name, sha256: skill.sha256, integrity };
  });
  const lifecycle = registry.packageLifecycle?.packages ?? {};
  if (packages.some(item => lifecycle[item.logicalId]?.selectedContentId === item.contentId || lifecycle[item.logicalId]?.pinnedContentId === item.contentId)) blockers.push('A target package is selected or pinned.');
  const preferred = [
    ...(registry.trustPolicy?.preferredSkills ?? []),
    ...Object.values(registry.trustPolicy?.preferredPacks ?? {}).flat()
  ];
  if (preferred.some(id => targetIds.has(id))) blockers.push('A target package is in a preferred skill list or pack.');
  const remainingVersions = registry.packageVersions.filter(version => !targetIds.has(version.contentId));
  const remainingLogicalIds = new Set(remainingVersions.map(version => version.logicalId));
  const targetLogicalIds = new Set(targetVersions.map(version => version.logicalId));
  const targetNames = new Set(targets.map(skill => skill.name));
  for (const skill of registry.skills.filter(item => item.runtimeTrust === 'trusted' && !targetIds.has(item.id))) {
    try {
      for (const dependency of parseDependencyDeclarations(getSkill(skill.id, home, registry).content)) {
        if ('contentId' in dependency && targetIds.has(dependency.contentId)
          || 'logicalId' in dependency && targetLogicalIds.has(dependency.logicalId) && !remainingLogicalIds.has(dependency.logicalId)
          || 'name' in dependency && targetNames.has(dependency.name)) {
          blockers.push(`Trusted package ${skill.id} depends on an untrusted package selected for removal.`);
          break;
        }
      }
    } catch {
      blockers.push(`Trusted package ${skill.id} failed integrity or dependency validation.`);
    }
  }
  const planId = createHash('sha256').update(JSON.stringify({ expectedRevision, publicationInventory, packages: packages.map(({ contentId, sha256 }) => ({ contentId, sha256 })).sort((a, b) => a.contentId.localeCompare(b.contentId)) })).digest('hex').slice(0, 32);
  if (registryRevision(home) !== expectedRevision) throw new Error('Registry changed during removal planning; retry.');
  return { plan: { formatVersion: 1, planId, expectedRevision, packages, blockers: [...new Set(blockers)] }, registry };
}

export function planUntrustedRemoval(home = dataHome()): UntrustedRemovalPlan {
  return untrustedRemovalSnapshot(home).plan;
}

export function applyUntrustedRemoval(planId: string, home = dataHome()): { applied: true; removedVersions: number; removedPackages: number; transaction: string } {
  return withNativeWriter(home,undefined,'uninstall-untrusted',writer=>applyUntrustedRemovalLocked(planId,home,writer));
}

function applyUntrustedRemovalLocked(planId: string, home: string, writer: NativeWriterToken): { applied: true; removedVersions: number; removedPackages: number; transaction: string } {
  if (!/^[a-f0-9]{32}$/.test(planId)) throw new Error('An exact plan ID from a dry run is required.');
  const { plan, registry } = untrustedRemovalSnapshot(home);
  if (plan.planId !== planId) throw new Error('Untrusted removal plan is stale; preview again.');
  if (plan.blockers.length) throw new Error(plan.blockers.join(' '));
  if (!plan.packages.length) return { applied: true, removedVersions: 0, removedPackages: 0, transaction: '' };
  const targetIds = new Set(plan.packages.map(item => item.contentId));
  const targetNames = new Map(plan.packages.map(item => [item.contentId, item.name]));
  const transaction = `transaction-${randomUUID()}`;
  const operations = [...targetIds].map(contentId => ({
    kind: 'remove' as const,
    target: `library/${contentId}/${targetNames.get(contentId)!}`,
    rollback: `transactions/${transaction}/rollback/${contentId}/${targetNames.get(contentId)!}`,
    allowUntrustedCorrupt: true as const
  }));
  const removedVersions = registry.packageVersions.filter(version => targetIds.has(version.contentId));
  registry.skills = registry.skills.filter(skill => !targetIds.has(skill.id));
  registry.packageVersions = registry.packageVersions.filter(version => !targetIds.has(version.contentId));
  if (registry.trustPolicy) for (const id of targetIds) delete registry.trustPolicy.skills[id];
  registry.packageLifecycle ??= { version: 1, packages: {}, history: [] };
  const targetLogicalIds = new Set(removedVersions.map(version => version.logicalId));
  for (const logicalId of targetLogicalIds) {
    const entry = registry.packageLifecycle.packages[logicalId];
    if (!entry) continue;
    entry.archivedContentIds = entry.archivedContentIds.filter(id => !targetIds.has(id));
    if (!entry.selectionManaged && !entry.archivedContentIds.length && !entry.pinnedContentId) delete registry.packageLifecycle.packages[logicalId];
  }
  for (const version of removedVersions) registry.packageLifecycle.history.push({ operation: 'uninstall', logicalId: version.logicalId, contentId: version.contentId, occurredAt: new Date().toISOString() });
  registry.packageLifecycle.history = registry.packageLifecycle.history.slice(-1000);
  const inventory = nativePublicationRemovalInventory(targetIds, home);
  if (inventory.uncertain || inventory.labels.length) throw new Error('Native publication ownership changed or is uncertain; removal refused.');
  assertNativeWriter(writer,home); markNativeWriterMutation(writer);
  writeRegistry(registry, home, plan.expectedRevision, { id: transaction, operations });
  return { applied: true, removedVersions: removedVersions.length, removedPackages: targetIds.size, transaction };
}

const textual = new Set(['instructions', 'documentation', 'text-reference', 'template']);
function boundedTextDiff(before: string, after: string): { before: string[]; after: string[]; truncated: boolean } | undefined {
  if (Buffer.byteLength(before) > 32_768 || Buffer.byteLength(after) > 32_768) return undefined;
  const oldLines = before.split(/\r?\n/);
  const newLines = after.split(/\r?\n/);
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix && oldLines[oldLines.length - suffix - 1] === newLines[newLines.length - suffix - 1]) suffix++;
  const oldChange = oldLines.slice(prefix, oldLines.length - suffix);
  const newChange = newLines.slice(prefix, newLines.length - suffix);
  const clip = (lines: string[]): { value: string[]; truncated: boolean } => {
    let remaining = 1024;
    let truncated = lines.length > 20;
    const value: string[] = [];
    for (const line of lines.slice(0, 20)) {
      if (!remaining) { truncated = true; break; }
      const part = line.slice(0, Math.min(200, remaining));
      if (part.length !== line.length) truncated = true;
      value.push(part);
      remaining -= part.length;
    }
    return { value, truncated };
  };
  const old = clip(oldChange), next = clip(newChange);
  return { before: old.value, after: next.value, truncated: old.truncated || next.truncated };
}

export function diffPackageVersions(oldContentId: string, newContentId: string, home = dataHome(), offset = 0, limit = 20): Record<string, unknown> {
  if (!validContentId(oldContentId) || !validContentId(newContentId) || oldContentId === newContentId) throw new Error('Package diff requires two different exact content IDs.');
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Package diff pages require offset >= 0 and limit from 1 to 100.');
  const registry = readRegistry(home);
  const oldResult = getSkill(oldContentId, home, registry);
  const newResult = getSkill(newContentId, home, registry);
  const oldFiles = new Map(oldResult.skill.files.map(file => [file.path, file]));
  const newFiles = new Map(newResult.skill.files.map(file => [file.path, file]));
  type DiffFile = { path: string; status: 'added' | 'removed' | 'modified' | 'unchanged'; before: { size: number; sha256: string; classification: string; executable: boolean } | null; after: { size: number; sha256: string; classification: string; executable: boolean } | null; textDiff?: { before: string[]; after: string[]; truncated: boolean } };
  let textDiffs = 0;
  const rows: DiffFile[] = [...new Set([...oldFiles.keys(), ...newFiles.keys()])].sort().map(path => {
    const before = oldFiles.get(path);
    const after = newFiles.get(path);
    const status = !before ? 'added' : !after ? 'removed' : before.sha256 === after.sha256 && before.mode === after.mode && before.classification === after.classification ? 'unchanged' : 'modified';
    const item: DiffFile = { path, status, before: before ? { size: before.size, sha256: before.sha256, classification: before.classification ?? 'unknown', executable: before.classification === 'executable' || Boolean(before.mode) } : null, after: after ? { size: after.size, sha256: after.sha256, classification: after.classification ?? 'unknown', executable: after.classification === 'executable' || Boolean(after.mode) } : null };
    if (status === 'modified' && before && after && (path === 'SKILL.md' || (textual.has(before.classification ?? '') && textual.has(after.classification ?? '')))) {
      try {
        if (textDiffs < 5) {
          const oldText = new TextDecoder('utf-8', { fatal: true }).decode(readDiffText(oldResult.path, path, before));
          const newText = new TextDecoder('utf-8', { fatal: true }).decode(readDiffText(newResult.path, path, after));
          const difference = boundedTextDiff(oldText, newText);
          if (difference) { item.textDiff = difference; textDiffs++; }
        }
      } catch { /* Binary and invalid UTF-8 data are summarized by hash and size only. */ }
    }
    return { ...item, path: redactPackagePath(path) };
  });
  const metadata = (contentId: string): Record<string, unknown> => ({
    versions: registry.packageVersions.filter(row => row.contentId === contentId).map(row => ({ logicalId: row.logicalId, version: row.version, sourceTypes: [...new Set(row.provenance.map(source => source.sourceType))].sort(), verifications: [...new Set(row.provenance.map(source => source.verification))].sort(), hasSourceRevision: row.sourceRevision !== undefined })),
    trust: trustSummary(registry, registry.skills.find(skill => skill.id === contentId))
  });
  const files = rows.slice(offset, offset + limit);
  const nextOffset = offset + files.length < rows.length ? offset + files.length : null;
  return { oldContentId, newContentId, files, totalFiles: rows.length, offset, limit, nextOffset, truncated: nextOffset !== null || offset > 0, summary: { added: rows.filter(row => row.status === 'added').length, removed: rows.filter(row => row.status === 'removed').length, modified: rows.filter(row => row.status === 'modified').length, unchanged: rows.filter(row => row.status === 'unchanged').length, changedInstructions: rows.filter(row => row.status !== 'unchanged' && (row.path === 'SKILL.md' || row.before?.classification === 'instructions' || row.after?.classification === 'instructions')).length, changedSupportingResources: rows.filter(row => row.status !== 'unchanged' && row.path !== 'SKILL.md').length, changedExecutableClassification: rows.filter(row => row.status === 'modified' && row.before?.executable !== row.after?.executable).length }, metadata: { old: metadata(oldContentId), new: metadata(newContentId) } };
}

export function diffPackageCandidate(oldContentId: string, candidate: DiscoveredSkill, home = dataHome(), offset = 0, limit = 20): Record<string, unknown> {
  if (!validContentId(oldContentId) || !candidate.valid || !/^[a-f0-9]{64}$/.test(candidate.sha256)) throw new Error('Candidate diff requires a verified package and an installed exact content ID.');
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Package diff pages require offset >= 0 and limit from 1 to 100.');
  const registry = readRegistry(home);
  const oldResult = getSkill(oldContentId, home, registry);
  const oldFiles = new Map(oldResult.skill.files.map(file => [file.path, file]));
  const newFiles = new Map(candidate.files.map(file => [file.path, file]));
  let textDiffs = 0;
  const rows = [...new Set([...oldFiles.keys(), ...newFiles.keys()])].sort().map(path => {
    const before = oldFiles.get(path); const after = newFiles.get(path);
    const status = !before ? 'added' : !after ? 'removed' : before.sha256 === after.sha256 && before.mode === after.mode && before.classification === after.classification ? 'unchanged' : 'modified';
    const item: Record<string, unknown> = { path: redactPackagePath(path), status, before: before ? { size: before.size, sha256: before.sha256, classification: before.classification ?? 'unknown', executable: before.classification === 'executable' || Boolean(before.mode) } : null, after: after ? { size: after.size, sha256: after.sha256, classification: after.classification ?? 'unknown', executable: after.classification === 'executable' || Boolean(after.mode) } : null };
    if (status === 'modified' && before && after && (path === 'SKILL.md' || (textual.has(before.classification ?? '') && textual.has(after.classification ?? ''))) && textDiffs < 5) {
      try {
        const oldText = new TextDecoder('utf-8', { fatal: true }).decode(readDiffText(oldResult.path, path, before));
        const newText = new TextDecoder('utf-8', { fatal: true }).decode(readDiffText(candidate.path, path, after));
        const difference = boundedTextDiff(oldText, newText);
        if (difference) { item.textDiff = difference; textDiffs++; }
      } catch { /* Binary and invalid UTF-8 data are summarized by hash and size only. */ }
    }
    return item;
  });
  const files = rows.slice(offset, offset + limit);
  const nextOffset = offset + files.length < rows.length ? offset + files.length : null;
  const installed = registry.packageVersions.find(item => item.contentId === oldContentId);
  const state = installed ? registry.packageLifecycle?.packages[installed.logicalId] : undefined;
  return { oldContentId, candidateId: `${candidate.name}--${candidate.sha256.slice(0, 16)}`, candidateSha256: candidate.sha256, files, totalFiles: rows.length, offset, limit, nextOffset, truncated: nextOffset !== null || offset > 0, summary: { added: rows.filter(row => row.status === 'added').length, removed: rows.filter(row => row.status === 'removed').length, modified: rows.filter(row => row.status === 'modified').length, unchanged: rows.filter(row => row.status === 'unchanged').length, changedInstructions: rows.filter(row => row.status !== 'unchanged' && row.path === 'SKILL.md').length, changedSupportingResources: rows.filter(row => row.status !== 'unchanged' && row.path !== 'SKILL.md').length, changedExecutableClassification: rows.filter(row => row.status === 'modified' && (row.before as { executable?: boolean } | null)?.executable !== (row.after as { executable?: boolean } | null)?.executable).length }, metadata: { old: { version: installed?.version ?? null, sourceRevision: installed?.sourceRevision, selected: state?.selectedContentId === oldContentId, pinned: state?.pinnedContentId === oldContentId, provenance: installed?.provenance.map(source => ({ sourceType: source.sourceType, sourceRevision: source.sourceRevision, declaredVersion: source.declaredVersion, verification: source.verification })), trust: trustSummary(registry, oldResult.skill) }, candidate: { version: candidate.provenance?.declaredVersion ?? null, sourceRevision: candidate.provenance?.sourceRevision, sourceType: candidate.provenance?.sourceType ?? 'unknown', verification: candidate.provenance?.verification ?? 'unknown', trustChanges: false, permissionImplications: 'No trust or resource permissions are granted by comparison.', trust: 'untrusted until explicitly approved' } } };
}

function redactPackagePath(path: string): string {
  return path.split('/').map(part => /(?:^\.env|credential|secret|token|private[-_]?key)/i.test(part) ? '[redacted]' : part).join('/');
}

function readDiffText(root: string, path: string, metadata: { size: number; sha256: string }): Buffer {
  const target = resolve(root, ...path.split('/'));
  if (!target.startsWith(`${resolve(root)}${sep}`) || lstatSync(target).isSymbolicLink() || !realpathSync(target).startsWith(`${realpathSync(root)}${sep}`)) throw new Error('Diff resource path changed or escaped package.');
  if (metadata.size > 32_768) throw new Error('Diff text exceeds the bounded text limit.');
  const bytes = readFileSync(target);
  if (bytes.length !== metadata.size || createHash('sha256').update(bytes).digest('hex') !== metadata.sha256) throw new Error('Diff resource integrity check failed.');
  return bytes;
}

export function packageLifecycleStatus(logicalId: string, home = dataHome()): Record<string, unknown> {
  if (!validLogicalId(logicalId)) throw new Error('Invalid logical package ID.');
  const registry = readRegistry(home);
  const rows = exactRows(registry, logicalId);
  if (!rows.length && !registry.packageLifecycle?.packages[logicalId]) throw new Error(`Unknown logical package ID: ${logicalId}`);
  const state = registry.packageLifecycle?.packages[logicalId];
  return { logicalId, selectionMode: state?.selectionManaged ? 'explicit' : 'legacy-compatible', selectedContentId: state?.selectedContentId ?? null, pinnedContentId: state?.pinnedContentId ?? null, versions: rows.map(row => ({ contentId: row.contentId, version: row.version, archived: state?.archivedContentIds.includes(row.contentId) ?? false, selected: state?.selectedContentId === row.contentId, pinned: state?.pinnedContentId === row.contentId, runtimeTrust: registry.skills.find(skill => skill.id === row.contentId)?.runtimeTrust ?? 'removed' })) };
}

export function packageLifecycleHistory(logicalId: string, home = dataHome()): PackageLifecycleEvent[] {
  if (!validLogicalId(logicalId)) throw new Error('Invalid logical package ID.');
  return readRegistry(home).packageLifecycle?.history.filter(event => event.logicalId === logicalId).slice().reverse() ?? [];
}

export function lifecycleUninstallTreeTarget(home: string, contentId: string, name: string): { target: string; rollback: string; transactionId: string } {
  const transactionId = `transaction-${randomUUID()}`;
  const target = join('library', contentId, name).split(sep).join('/');
  return { target, rollback: `transactions/${transactionId}/rollback/${contentId}/${name}`, transactionId };
}

export type DuplicateSkillGroupReport = {
  name: string;
  copyCount: number;
  alreadyResolved: boolean;
  canonicalLogicalId: string;
  canonicalContentId: string;
  canonicalDescription: string;
  reason: string;
};

/**
 * Groups duplicate same-name trusted skills and (on apply=true) selects one canonical winner per
 * duplicate group in packageLifecycle — eliminating ambiguity without deleting any package files.
 */
export function dedupeDuplicateSkillGroups(
  home = dataHome(),
  options: { apply?: boolean } = {}
): {
  schemaVersion: 1;
  action: 'dry-run' | 'applied';
  totalDuplicateGroups: number;
  totalDuplicateCopies: number;
  alreadyResolvedGroups: number;
  resolvedNow: number;
  groups: DuplicateSkillGroupReport[];
} {
  const registry = readRegistry(home);
  const skillsById = new Map(registry.skills.map(skill => [skill.id, skill]));
  const byName = new Map<string, typeof registry.packageVersions>();
  for (const pv of registry.packageVersions) {
    const skill = skillsById.get(pv.contentId);
    if (!skill || skill.runtimeTrust !== 'trusted' || skill.trustHash !== skill.sha256) continue;
    const list = byName.get(pv.name);
    if (list) list.push(pv); else byName.set(pv.name, [pv]);
  }

  const isMostlyAscii = (text: string): boolean => {
    let nonAscii = 0;
    for (const ch of text) if (ch.codePointAt(0)! > 0x7f) nonAscii++;
    return nonAscii <= Math.max(2, Math.floor(text.length * 0.1));
  };

  const groups: DuplicateSkillGroupReport[] = [];
  let totalDuplicateCopies = 0;
  let alreadyResolvedGroups = 0;
  let resolvedNow = 0;

  registry.packageLifecycle ??= { version: 1, packages: {}, history: [] };
  const now = new Date().toISOString();

  for (const [name, rows] of [...byName.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const distinctLogicalIds = [...new Set(rows.map(r => r.logicalId))];
    if (distinctLogicalIds.length <= 1) continue;
    totalDuplicateCopies += rows.length;

    const alreadySelected = rows.filter(r => {
      const st = registry.packageLifecycle?.packages[r.logicalId];
      return st?.pinnedContentId === r.contentId || st?.selectedContentId === r.contentId;
    });
    if (alreadySelected.length === 1) {
      alreadyResolvedGroups++;
      const win = alreadySelected[0]!;
      const winSkill = skillsById.get(win.contentId)!;
      groups.push({
        name,
        copyCount: rows.length,
        alreadyResolved: true,
        canonicalLogicalId: win.logicalId,
        canonicalContentId: win.contentId,
        canonicalDescription: winSkill.description.slice(0, 120),
        reason: 'Already pinned/selected.'
      });
      continue;
    }

    // Score each candidate copy deterministically: English/ASCII > richer file count > description detail > newest firstSeen
    const ranked = [...rows].sort((a, b) => {
      const sa = skillsById.get(a.contentId)!;
      const sb = skillsById.get(b.contentId)!;
      const asciiDiff = Number(isMostlyAscii(sb.description)) - Number(isMostlyAscii(sa.description));
      if (asciiDiff !== 0) return asciiDiff;
      const filesDiff = sb.files.length - sa.files.length;
      if (filesDiff !== 0) return filesDiff;
      const descDiff = Math.min(sb.description.length, 300) - Math.min(sa.description.length, 300);
      if (descDiff !== 0) return descDiff;
      const aDate = sa.sources[0]?.firstSeen ?? '';
      const bDate = sb.sources[0]?.firstSeen ?? '';
      if (aDate !== bDate) return bDate.localeCompare(aDate);
      return a.contentId.localeCompare(b.contentId);
    });
    const winner = ranked[0]!;
    const winnerSkill = skillsById.get(winner.contentId)!;

    if (options.apply) {
      for (const row of rows) {
        const current = registry.packageLifecycle.packages[row.logicalId];
        if (row.logicalId === winner.logicalId) {
          registry.packageLifecycle.packages[row.logicalId] = {
            selectionManaged: true,
            selectedContentId: winner.contentId,
            ...(current?.pinnedContentId ? { pinnedContentId: current.pinnedContentId } : {}),
            archivedContentIds: (current?.archivedContentIds ?? []).filter(id => id !== winner.contentId)
          };
          registry.packageLifecycle.history.push({ operation: 'select', logicalId: winner.logicalId, contentId: winner.contentId, occurredAt: now });
        } else if (current && (current.selectedContentId === row.contentId || current.pinnedContentId === row.contentId)) {
          registry.packageLifecycle.packages[row.logicalId] = {
            selectionManaged: true,
            archivedContentIds: current.archivedContentIds ?? []
          };
        }
      }
      resolvedNow++;
    }

    groups.push({
      name,
      copyCount: rows.length,
      alreadyResolved: false,
      canonicalLogicalId: winner.logicalId,
      canonicalContentId: winner.contentId,
      canonicalDescription: winnerSkill.description.slice(0, 120),
      reason: isMostlyAscii(winnerSkill.description)
        ? `Selected richest English copy (${winnerSkill.files.length} file(s)) over ${rows.length - 1} duplicate(s).`
        : `Selected canonical copy (${winnerSkill.files.length} file(s)) over ${rows.length - 1} duplicate(s).`
    });
  }

  if (options.apply && resolvedNow > 0) {
    registry.packageLifecycle.history = registry.packageLifecycle.history.slice(-1000);
    writeRegistry(registry, home);
  }

  return {
    schemaVersion: 1,
    action: options.apply ? 'applied' : 'dry-run',
    totalDuplicateGroups: groups.length,
    totalDuplicateCopies,
    alreadyResolvedGroups,
    resolvedNow,
    groups: groups.slice(0, 100)
  };
}
