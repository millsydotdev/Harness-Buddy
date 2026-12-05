import type { PackageLifecycle, Registry, SkillRecord } from './types.js';

const skillId = /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/;
const logicalId = /^pkg--[a-f0-9]{32}$/;

export function validPackageLifecycle(value: unknown, registry: Registry): value is PackageLifecycle {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const lifecycle = value as PackageLifecycle;
  if (lifecycle.version !== 1 || !lifecycle.packages || typeof lifecycle.packages !== 'object' || Array.isArray(lifecycle.packages) || Object.keys(lifecycle.packages).length > 10_000 || !Array.isArray(lifecycle.history) || lifecycle.history.length > 1000) return false;
  const hasRelation = (logical: string, content: string): boolean => registry.packageVersions.some(row => row.logicalId === logical && row.contentId === content);
  for (const [id, entry] of Object.entries(lifecycle.packages)) {
    if (!logicalId.test(id) || !entry || typeof entry !== 'object' || typeof entry.selectionManaged !== 'boolean' || !Array.isArray(entry.archivedContentIds) || entry.archivedContentIds.length > 1000 || new Set(entry.archivedContentIds).size !== entry.archivedContentIds.length || entry.archivedContentIds.some(content => !skillId.test(content) || !hasRelation(id, content))) return false;
    if (entry.selectedContentId !== undefined && (!skillId.test(entry.selectedContentId) || !hasRelation(id, entry.selectedContentId) || entry.archivedContentIds.includes(entry.selectedContentId) || !entry.selectionManaged)) return false;
    if (entry.pinnedContentId !== undefined && (entry.pinnedContentId !== entry.selectedContentId || !entry.selectionManaged)) return false;
    if (entry.selectionManaged && entry.selectedContentId === undefined && entry.pinnedContentId !== undefined) return false;
  }
  return lifecycle.history.every(event => event && ['select', 'deselect', 'pin', 'unpin', 'archive', 'unarchive', 'uninstall', 'rollback'].includes(event.operation) && logicalId.test(event.logicalId) && (event.contentId === undefined || skillId.test(event.contentId)) && (event.previousContentId === undefined || skillId.test(event.previousContentId)) && Number.isFinite(Date.parse(event.occurredAt)));
}

export function lifecycleRelationshipEligible(registry: Registry, logical: string, contentId: string): boolean {
  const state = registry.packageLifecycle?.packages[logical];
  if (!state) return true;
  if (state.archivedContentIds.includes(contentId)) return false;
  return !state.selectionManaged || state.selectedContentId === contentId;
}

export function lifecycleContentEligible(registry: Registry, contentId: string, logical?: string): boolean {
  const relations = registry.packageVersions.filter(row => row.contentId === contentId);
  if (logical !== undefined) return relations.some(row => row.logicalId === logical) && lifecycleRelationshipEligible(registry, logical, contentId);
  return !relations.length || relations.some(row => lifecycleRelationshipEligible(registry, row.logicalId, contentId));
}

export function runtimeEligibility(registry: Registry, skill: SkillRecord, options: { logicalId?: string; integrityVerified?: boolean } = {}): { eligible: boolean; reason?: string } {
  if (skill.runtimeTrust === 'quarantined') return { eligible: false, reason: 'quarantined' };
  if (skill.runtimeTrust !== 'trusted' || skill.trustHash !== skill.sha256) return { eligible: false, reason: 'untrusted-or-revoked' };
  const permission = registry.trustPolicy?.skills[skill.id];
  if (permission && (permission.sha256 !== skill.sha256 || !permission.permissions.instructionLoading)) return { eligible: false, reason: 'instruction-permission-denied' };
  if (!lifecycleContentEligible(registry, skill.id, options.logicalId)) return { eligible: false, reason: 'not-selected-or-archived' };
  if (options.integrityVerified === false) return { eligible: false, reason: 'integrity-unverified' };
  return { eligible: true };
}
