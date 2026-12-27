import { createHash } from 'node:crypto';

export type SkillFile = { path: string; sha256: string; size: number; mode?: number; classification?: 'instructions' | 'documentation' | 'text-reference' | 'template' | 'binary' | 'executable' | 'unknown' };

export type SkillRecord = {
  id: string;
  name: string;
  description: string;
  sha256: string;
  files: SkillFile[];
  packageFormatVersion?: 2;
  sources: { path: string; rootPath?: string; harness: string; firstSeen: string }[];
  reviewRequired: boolean;
  reviewReasons: string[];
  runtimeTrust: 'untrusted' | 'trusted' | 'quarantined';
  trustHash?: string;
  syncApprovalHash?: string;
  importedAt: string;
};

export type CapabilityKind = 'skill' | 'rule' | 'workflow' | 'tool' | 'mcp' | 'lsp' | 'prompt-command' | 'shell-command' | 'agent' | 'subagent' | 'plugin' | 'hook';
/** Explicit logical native definition selected from an otherwise complete package. */
export type CapabilityNativeEntrypoints = { version: 1; byHarness: Record<string,string> };
export function capabilityNativeEntrypointsHash(entries:CapabilityNativeEntrypoints):string {
  return createHash('sha256').update(JSON.stringify({version:entries.version,byHarness:Object.fromEntries(Object.entries(entries.byHarness).sort(([a],[b])=>a.localeCompare(b)))})).digest('hex');
}
export type CapabilityRecord = {
  packageFormatVersion?: 2;
  id: string;
  kind: CapabilityKind;
  name: string;
  description: string;
  sha256: string;
  files: SkillFile[];
  nativeEntrypoints?: CapabilityNativeEntrypoints;
  nativeEntrypointsHash?: string;
  sources: { path: string; harness: string; firstSeen: string }[];
  reviewRequired: boolean;
  reviewReasons: string[];
  runtimeTrust: 'untrusted' | 'trusted' | 'quarantined';
  trustHash?: string;
  activationHash?: string;
  activationPermissionsHash?: string;
  activationNativeEntrypointsHash?: string;
  syncApprovalHash?: string;
  importedAt: string;
};

export const REVIEWED_RULE_REFERENCE_MARKER='REVIEWED-RULE-REFERENCE.json';
export function hasReviewedRuleReferenceMarker(files:readonly {path:string}[]):boolean {
  return files.some(file=>typeof file?.path==='string'&&file.path.split('/').at(-1)?.toLowerCase()===REVIEWED_RULE_REFERENCE_MARKER.toLowerCase());
}
export function assertReviewedRuleReferenceRecord(item:CapabilityRecord):void {
  if(!hasReviewedRuleReferenceMarker(item.files)) {
    if(item.sources.some(source=>source.harness==='reviewed standalone rule reference'))throw new Error('Standalone rule reference provenance has no reserved marker.');
    return;
  }
  const markers=item.files.filter(file=>hasReviewedRuleReferenceMarker([file]));
  if(item.kind!=='rule'||markers.length!==1||markers[0]?.path!==REVIEWED_RULE_REFERENCE_MARKER||markers[0]?.mode!==0||
      item.packageFormatVersion!==2||item.runtimeTrust!=='untrusted'||!item.reviewRequired||item.trustHash!==undefined||item.activationHash!==undefined||item.activationPermissionsHash!==undefined||item.activationNativeEntrypointsHash!==undefined||item.nativeEntrypointsHash!==undefined||item.nativeEntrypoints!==undefined||item.syncApprovalHash!==undefined||
      item.sources.length!==1||item.sources[0]?.harness!=='reviewed standalone rule reference'||!/^https:\/\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/blob\/[a-f0-9]{40}\/[A-Za-z0-9._/-]+\.instructions\.md$/.test(item.sources[0].path))
    throw new Error('Reviewed standalone rule reference has invalid reserved marker or runtime authority.');
}
export type SkillPermissions = { instructionLoading: boolean; supportingResources: boolean; executableResources: boolean; privateGithubBackup: boolean };
export type TrustPolicy = { version: 1; skills: Record<string, { sha256: string; permissions: SkillPermissions }>; preferredSkills?: string[]; preferredPacks?: Record<string, string[]> };
export type PackageProvenance = { sourceType: 'git' | 'npm' | 'local' | 'archive' | 'portable' | 'authored' | 'unknown'; canonicalSource: string; repository?: string; subdirectory?: string; branchOrTag?: string; sourceRevision?: string; declaredVersion?: string; npmIntegrity?: string; updatePlanId?: string; contentHash: string; acquiredAt: string; verification: 'content-hash' | 'npm-integrity' | 'git-revision' | 'unknown' };
export type PackageVersionRecord = { logicalId: string; namespace: string; name: string; publisherDeclared: boolean; contentId: string; contentHash: string; version: string | null; sourceRevision?: string; provenance: PackageProvenance[] };
export type PackageLifecycleEntry = { selectionManaged: boolean; selectedContentId?: string; pinnedContentId?: string; archivedContentIds: string[] };
export type PackageLifecycleEvent = { operation: 'select' | 'deselect' | 'pin' | 'unpin' | 'archive' | 'unarchive' | 'uninstall' | 'rollback'; logicalId: string; contentId?: string; previousContentId?: string; occurredAt: string };
export type PackageLifecycle = { version: 1; packages: Record<string, PackageLifecycleEntry>; history: PackageLifecycleEvent[] };
export type Registry = { version: 4; skills: SkillRecord[]; capabilities: CapabilityRecord[]; packageVersions: PackageVersionRecord[]; packageLifecycle?: PackageLifecycle; trustPolicy?: TrustPolicy };

export type DiscoveredSkill = {
  path: string;
  rootPath: string;
  harness: string;
  name: string;
  description: string;
  sha256: string;
  files: SkillFile[];
  valid: boolean;
  errors: string[];
  reviewReasons: string[];
  provenance?: PackageProvenance;
  /** Exact stable source identity for a separately reviewed local intake; no root scan. */
  registrationSource?: { path: string; harness: string };
};

export type ScanResult = {
  roots: { path: string; harness: string; exists: boolean; accessible: boolean }[];
  skills: DiscoveredSkill[];
  inaccessible: string[];
  duplicates: number;
  duplicateDirectories: number;
  circularLinks: number;
  invalid: number;
  complete: boolean;
  incompleteReasons: string[];
};
