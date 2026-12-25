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
export type CapabilityRecord = {
  packageFormatVersion?: 2;
  id: string;
  kind: CapabilityKind;
  name: string;
  description: string;
  sha256: string;
  files: SkillFile[];
  sources: { path: string; harness: string; firstSeen: string }[];
  reviewRequired: boolean;
  reviewReasons: string[];
  runtimeTrust: 'untrusted' | 'trusted' | 'quarantined';
  trustHash?: string;
  activationHash?: string;
  activationPermissionsHash?: string;
  syncApprovalHash?: string;
  importedAt: string;
};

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
