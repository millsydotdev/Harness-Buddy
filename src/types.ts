export type SkillFile = { path: string; sha256: string; size: number };

export type SkillRecord = {
  id: string;
  name: string;
  description: string;
  sha256: string;
  files: SkillFile[];
  sources: { path: string; rootPath?: string; harness: string; firstSeen: string }[];
  reviewRequired: boolean;
  reviewReasons: string[];
  runtimeTrust: 'untrusted' | 'trusted' | 'quarantined';
  trustHash?: string;
  syncApprovalHash?: string;
  importedAt: string;
};

export type Registry = { version: 2; skills: SkillRecord[] };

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
};
