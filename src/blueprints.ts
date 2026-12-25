import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { getCompanionProfile, setCompanionProfile } from './companion.js';
import { createGoal, listGoals } from './goals.js';
import { runtimeEligibility } from './lifecycle-state.js';
import { listLspServers, registerLspPreset } from './lsp.js';
import { assertNoRawSecrets, capabilityActivationCurrent, impliedPermissionsForKind } from './native_config.js';
import { getProjectSecurityPolicy, setProjectSecurityPolicy, type SecurityPolicyProfile } from './security_guard.js';
import { dataHome, readRegistry } from './store.js';
import { hasReviewedRuleReferenceMarker } from './types.js';
import type { CapabilityKind } from './types.js';

export type BlueprintPolicyRule = {
  id: string;
  action: 'deny' | 'ask';
  toolMatch?: string;
  pathPattern?: string;
  commandPattern?: string;
  contentPattern?: string;
  message: string;
};

export type ProjectBlueprint = {
  schemaVersion: 1;
  name: string;
  securityProfile: SecurityPolicyProfile;
  requiredChecks: string[];
  requiredSkills: string[];
  lspPresets: string[];
  skills: string[];
  capabilities: { kind: CapabilityKind; name: string }[];
  collections?: string[];
  policyRules?: BlueprintPolicyRule[];
  loopBreakerThreshold?: number;
};

export type ProjectLockfile = {
  schemaVersion: 1;
  blueprintSha256: string;
  generatedAt: string;
  skills: { name: string; id: string; sha256: string }[];
  capabilities: { kind: CapabilityKind; name: string; id: string; sha256: string }[];
  lspServers: { name: string; sha256: string }[];
};

const blueprintPath = (projectPath: string): string => join(resolve(projectPath), 'companion.json');
const lockfilePath = (projectPath: string): string => join(resolve(projectPath), 'companion.lock.json');

export function readProjectBlueprint(projectPath = process.cwd()): ProjectBlueprint | null {
  const path = blueprintPath(projectPath);
  if (!existsSync(path)) return null;
  if (lstatSync(path).isSymbolicLink()) throw new Error('Refusing symlinked companion.json.');
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as ProjectBlueprint;
  if (!parsed || parsed.schemaVersion !== 1 || typeof parsed.name !== 'string') {
    throw new Error('Invalid companion.json blueprint.');
  }
  if (parsed.policyRules !== undefined) {
    if (!Array.isArray(parsed.policyRules) || parsed.policyRules.length > 50) {
      throw new Error('Invalid companion.json policyRules (must be an array of at most 50 rules).');
    }
    for (const rule of parsed.policyRules) {
      if (!rule || typeof rule !== 'object' || typeof rule.id !== 'string' || !rule.id.trim() || !['deny', 'ask'].includes(rule.action) || typeof rule.message !== 'string' || !rule.message.trim()) {
        throw new Error('Invalid companion.json policy rule entry.');
      }
      for (const field of ['toolMatch', 'pathPattern', 'commandPattern', 'contentPattern'] as const) {
        const pattern = rule[field];
        if (pattern !== undefined) {
          if (typeof pattern !== 'string' || pattern.length > 200) throw new Error(`Invalid policy rule ${field} in ${rule.id}.`);
          try { new RegExp(pattern, 'i'); } catch { throw new Error(`Invalid regex in policy rule ${rule.id}.${field}.`); }
        }
      }
    }
  }
  if (parsed.loopBreakerThreshold !== undefined && (!Number.isSafeInteger(parsed.loopBreakerThreshold) || parsed.loopBreakerThreshold < 2 || parsed.loopBreakerThreshold > 20)) {
    throw new Error('Invalid companion.json loopBreakerThreshold (must be an integer between 2 and 20).');
  }
  assertNoRawSecrets(parsed, 'companion.json');
  return parsed;
}

export function initProjectBlueprint(
  projectPath = process.cwd(),
  options: {
    name?: string;
    securityProfile?: SecurityPolicyProfile;
    requiredChecks?: string[];
    requiredSkills?: string[];
    lspPresets?: string[];
    skills?: string[];
    capabilities?: { kind: CapabilityKind; name: string }[];
    collections?: string[];
    home?: string;
  } = {}
): { path: string; blueprint: ProjectBlueprint } {
  const home = options.home ?? dataHome();
  const root = resolve(projectPath);
  const policy = getProjectSecurityPolicy(root, home);
  const activeGoals = listGoals({ projectPath: root, status: 'active', home });
  const profile = getCompanionProfile({ scope: 'project', projectPath: root, home });
  const registry = readRegistry(home);

  const projectedSkills = profile.nativeProjections
    .map(id => registry.skills.find(s => s.id === id)?.name)
    .filter((n): n is string => Boolean(n));
  const projectedCaps = profile.nativeProjections
    .map(id => registry.capabilities.find(c => c.id === id))
    .filter((c): c is NonNullable<typeof c> => Boolean(c))
    .map(c => ({ kind: c.kind, name: c.name }));

  const blueprint: ProjectBlueprint = {
    schemaVersion: 1,
    name: (options.name ?? basename(root)).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 64) || 'project',
    securityProfile: options.securityProfile ?? policy.profile,
    requiredChecks: [...new Set(options.requiredChecks ?? activeGoals.flatMap(g => g.requiredChecks))].sort(),
    requiredSkills: [...new Set(options.requiredSkills ?? activeGoals.flatMap(g => g.requiredSkills))].sort(),
    lspPresets: [...new Set(options.lspPresets ?? listLspServers(home).map(s => s.name))].sort(),
    skills: [...new Set(options.skills ?? projectedSkills)].sort(),
    capabilities: options.capabilities ?? projectedCaps,
    ...(options.collections?.length ? { collections: [...new Set(options.collections)].sort() } : {})
  };
  assertNoRawSecrets(blueprint, 'companion.json');
  const dest = blueprintPath(root);
  writeFileSync(dest, `${JSON.stringify(blueprint, null, 2)}\n`, { mode: 0o644 });
  return { path: dest, blueprint };
}

export function generateBlueprintLock(projectPath = process.cwd(), home = dataHome()): { path: string; lockfile: ProjectLockfile } {
  const blueprint = readProjectBlueprint(projectPath);
  if (!blueprint) throw new Error('No companion.json found in project directory; run `harness-buddy blueprint init` first.');
  const registry = readRegistry(home);
  const lsps = listLspServers(home);

  const lockedSkills: ProjectLockfile['skills'] = [];
  for (const name of blueprint.skills) {
    const match = registry.skills.find(s => s.name === name && runtimeEligibility(registry, s).eligible)
      ?? registry.skills.find(s => s.name === name);
    if (match) lockedSkills.push({ name: match.name, id: match.id, sha256: match.sha256 });
  }
  const lockedCaps: ProjectLockfile['capabilities'] = [];
  for (const ref of blueprint.capabilities) {
    const match = registry.capabilities.find(c => !hasReviewedRuleReferenceMarker(c.files)&&c.kind === ref.kind && c.name === ref.name && c.runtimeTrust === 'trusted')
      ?? registry.capabilities.find(c => !hasReviewedRuleReferenceMarker(c.files)&&c.kind === ref.kind && c.name === ref.name);
    if (match) lockedCaps.push({ kind: match.kind, name: match.name, id: match.id, sha256: match.sha256 });
  }
  const lockedLsps = blueprint.lspPresets
    .map(name => lsps.find(s => s.name === name))
    .filter((s): s is NonNullable<typeof s> => Boolean(s))
    .map(s => ({ name: s.name, sha256: s.sha256 }));

  const lockfile: ProjectLockfile = {
    schemaVersion: 1,
    blueprintSha256: createHash('sha256').update(JSON.stringify(blueprint)).digest('hex'),
    generatedAt: new Date().toISOString(),
    skills: lockedSkills,
    capabilities: lockedCaps,
    lspServers: lockedLsps
  };
  const dest = lockfilePath(projectPath);
  writeFileSync(dest, `${JSON.stringify(lockfile, null, 2)}\n`, { mode: 0o644 });
  return { path: dest, lockfile };
}

export function previewProjectBlueprint(projectPath = process.cwd(), home = dataHome()): {
  schemaVersion: 1;
  present: boolean;
  blueprintName: string | null;
  securityProfile: SecurityPolicyProfile | null;
  lockfilePresent: boolean;
  lockfileInSync: boolean;
  matched: { kind: string; name: string; id: string; trusted: boolean; lockMatched: boolean; activationApproved?: boolean; permissions?: string[] }[];
  missing: { kind: string; name: string }[];
  untrusted: { kind: string; name: string; id: string }[];
  hashMismatches: { kind: string; name: string; expectedSha256: string; actualSha256: string }[];
  lspPresets: { name: string; registered: boolean; approved: boolean }[];
  automaticTrust: false;
} {
  const blueprint = readProjectBlueprint(projectPath);
  if (!blueprint) {
    return {
      schemaVersion: 1, present: false, blueprintName: null, securityProfile: null,
      lockfilePresent: false, lockfileInSync: false,
      matched: [], missing: [], untrusted: [], hashMismatches: [], lspPresets: [],
      automaticTrust: false
    };
  }
  const registry = readRegistry(home);
  const lsps = listLspServers(home);
  const lockPath = lockfilePath(projectPath);
  const lockfile = existsSync(lockPath) && !lstatSync(lockPath).isSymbolicLink()
    ? JSON.parse(readFileSync(lockPath, 'utf8')) as ProjectLockfile
    : null;
  const currentBpHash = createHash('sha256').update(JSON.stringify(blueprint)).digest('hex');

  const matched: { kind: string; name: string; id: string; trusted: boolean; lockMatched: boolean; activationApproved?: boolean; permissions?: string[] }[] = [];
  const missing: { kind: string; name: string }[] = [];
  const untrusted: { kind: string; name: string; id: string }[] = [];
  const hashMismatches: { kind: string; name: string; expectedSha256: string; actualSha256: string }[] = [];

  for (const name of blueprint.skills) {
    const locked = lockfile?.skills.find(s => s.name === name);
    const local = registry.skills.find(s => s.name === name && runtimeEligibility(registry, s).eligible)
      ?? registry.skills.find(s => s.name === name);
    if (!local) { missing.push({ kind: 'skill', name }); continue; }
    const trusted = runtimeEligibility(registry, local).eligible;
    if (!trusted) untrusted.push({ kind: 'skill', name, id: local.id });
    const lockMatched = !locked || locked.sha256 === local.sha256;
    if (!lockMatched && locked) hashMismatches.push({ kind: 'skill', name, expectedSha256: locked.sha256, actualSha256: local.sha256 });
    matched.push({ kind: 'skill', name, id: local.id, trusted, lockMatched });
  }

  for (const ref of blueprint.capabilities) {
    const locked = lockfile?.capabilities.find(c => c.kind === ref.kind && c.name === ref.name);
    const local = registry.capabilities.find(c => !hasReviewedRuleReferenceMarker(c.files)&&c.kind === ref.kind && c.name === ref.name && c.runtimeTrust === 'trusted')
      ?? registry.capabilities.find(c => !hasReviewedRuleReferenceMarker(c.files)&&c.kind === ref.kind && c.name === ref.name);
    if (!local) { missing.push({ kind: ref.kind, name: ref.name }); continue; }
    const trusted = local.runtimeTrust === 'trusted' && local.trustHash === local.sha256;
    if (!trusted) untrusted.push({ kind: ref.kind, name: ref.name, id: local.id });
    const lockMatched = !locked || locked.sha256 === local.sha256;
    if (!lockMatched && locked) hashMismatches.push({ kind: ref.kind, name: ref.name, expectedSha256: locked.sha256, actualSha256: local.sha256 });
    matched.push({ kind: ref.kind, name: ref.name, id: local.id, trusted, lockMatched, activationApproved:capabilityActivationCurrent(local),permissions:impliedPermissionsForKind(local.kind) });
  }

  const lspStatuses = blueprint.lspPresets.map(name => {
    const reg = lsps.find(s => s.name === name);
    return { name, registered: Boolean(reg), approved: Boolean(reg && reg.approved && reg.approvedSha256 === reg.sha256) };
  });

  return {
    schemaVersion: 1,
    present: true,
    blueprintName: blueprint.name,
    securityProfile: blueprint.securityProfile,
    lockfilePresent: Boolean(lockfile),
    lockfileInSync: Boolean(lockfile && lockfile.blueprintSha256 === currentBpHash && hashMismatches.length === 0),
    matched,
    missing,
    untrusted,
    hashMismatches,
    lspPresets: lspStatuses,
    automaticTrust: false
  };
}

/**
 * Applies safe, non-privilege project configuration from `companion.json`: sets security policy,
 * registers declared LSP presets (still requiring human approval before execution), sets Companion
 * project projections for already-trusted/lock-verified items, and creates a project goal if checks/skills are required.
 */
export function applyProjectBlueprint(projectPath = process.cwd(), home = dataHome()): {
  applied: true;
  securityProfile: SecurityPolicyProfile;
  projectedIds: string[];
  registeredLspPresets: string[];
  goalCreated: string | null;
  preview: ReturnType<typeof previewProjectBlueprint>;
} {
  const blueprint = readProjectBlueprint(projectPath);
  if (!blueprint) throw new Error('No companion.json found in project directory.');
  const preview = previewProjectBlueprint(projectPath, home);
  if (preview.hashMismatches.length) {
    throw new Error(`Blueprint lockfile SHA-256 mismatch detected for: ${preview.hashMismatches.map(m => `${m.kind}/${m.name}`).join(', ')}.`);
  }

  setProjectSecurityPolicy({ projectPath, profile: blueprint.securityProfile, home });

  const registeredLspPresets: string[] = [];
  for (const preset of blueprint.lspPresets) {
    try {
      registerLspPreset(preset, home);
      registeredLspPresets.push(preset);
    } catch { /* ignore custom non-preset server name */ }
  }

  const projectedIds = preview.matched.filter(m => m.trusted && m.lockMatched).map(m => m.id);
  if (projectedIds.length) {
    setCompanionProfile({ scope: 'project', projectPath, addIds: projectedIds, home });
  }

  let goalCreated: string | null = null;
  if ((blueprint.requiredChecks.length || blueprint.requiredSkills.length) && listGoals({ projectPath, status: 'active', home }).length === 0) {
    const goal = createGoal({
      projectPath,
      title: `Blueprint requirements (${blueprint.name})`,
      requiredChecks: blueprint.requiredChecks,
      requiredSkills: blueprint.requiredSkills,
      enforceGate: true,
      home
    });
    goalCreated = goal.id;
  }

  return {
    applied: true,
    securityProfile: blueprint.securityProfile,
    projectedIds,
    registeredLspPresets,
    goalCreated,
    preview: previewProjectBlueprint(projectPath, home)
  };
}
