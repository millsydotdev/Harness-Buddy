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

export type CapabilityKind = 'skill' | 'tool' | 'mcp' | 'prompt-command' | 'shell-command' | 'agent' | 'subagent' | 'plugin' | 'hook';
export type CapabilityRecord = {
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
  syncApprovalHash?: string;
  importedAt: string;
};

export type SkillPermissions = { instructionLoading: boolean; supportingResources: boolean; executableResources: boolean; privateGithubBackup: boolean };
export type TrustPolicy = { version: 1; skills: Record<string, { sha256: string; permissions: SkillPermissions }>; preferredSkills?: string[]; preferredPacks?: Record<string, string[]> };
export type Registry = { version: 3; skills: SkillRecord[]; capabilities: CapabilityRecord[]; trustPolicy?: TrustPolicy };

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
