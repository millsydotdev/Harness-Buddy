import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import {
  assertNativeDriftRepair,
  capabilitySupport,
  isReviewedRuleReference,
  nativeCapabilityTarget,
  previewCapabilityWiring,
  restoreWiring,
  wireCapability,
  type NativeHarness,
  type NativeDriftAuthority,
  type WiringScope
} from './capabilities.js';
import { harnessStatus } from './harness.js';
import { runtimeEligibility } from './lifecycle-state.js';
import { capabilityActivationCurrent } from './native_config.js';
import { listMemories } from './memory.js';
import { listInstalledPacks } from './packs.js';
import { checkNativeDrift, recordAuditEvent, type DriftItem } from './security_guard.js';
import { dataHome, estimateTokens, readRegistry } from './store.js';
import type { CapabilityKind } from './types.js';

// A selected native command namespace cannot be qualified if another
// projection will introduce OpenCode's raw pre-parse variable substitutions.
const openCodeCommandKinds:readonly CapabilityKind[]=['workflow','prompt-command','shell-command'];
const openCodeConfigKinds:readonly CapabilityKind[]=['mcp','lsp'];
const openCodeMixedExpansionReason='OpenCode named commands cannot be combined with projected configuration containing raw environment/file substitutions; use static configuration or a separate host authority. No secret values were resolved.';

const allNativeHarnesses: NativeHarness[] = ['antigravity', 'gemini', 'codex', 'claude', 'opencode', 'cursor', 'pi', 'goose'];

export type CompanionProfile = {
  version: 1;
  scope: WiringScope;
  projectKey?: string;
  harnesses: NativeHarness[];
  /** Exact skill or capability IDs projected natively into harness dirs/configs. Everything else stays on-demand via MCP to prevent prompt overload. */
  nativeProjections: string[];
  allowDeclarativeAgents?: boolean;
  updatedAt: string;
};

export type CompanionSyncItemPreview = {
  id: string;
  kind: CapabilityKind;
  name: string;
  harness: NativeHarness;
  action: 'wire-native' | 'serve-on-demand-mcp' | 'unsupported' | 'blocked-untrusted';
  destination: string | null;
  permissions: string[];
  referencedCredentials: string[];
  reason: string;
};

export type CompanionSyncPlan = {
  schemaVersion: 2;
  planId: string;
  createdAt: string;
  scope: WiringScope;
  projectKey?: string;
  targetRoot: string;
  harnesses: NativeHarness[];
  allowDeclarativeAgents?: boolean;
  items: CompanionSyncItemPreview[];
  valid: boolean;
  blockers: string[];
  antiOverload: {
    centralTrustedSkills: number;
    centralTrustedCapabilities: number;
    nativeProjectedCount: number;
    keptOnDemandCount: number;
    estimatedPromptTokensSavedPerTurn: number;
  };
};

export type CompanionSyncTransaction = {
  transactionId: string;
  planId: string;
  scope: WiringScope;
  projectKey?: string;
  targetRoot: string;
  harnesses: NativeHarness[];
  state: 'applied' | 'rolled-back';
  appliedAt: string;
  rolledBackAt?: string;
  wirings: {
    id: string;
    kind: CapabilityKind;
    name: string;
    harness: NativeHarness;
    wiringTransaction: string;
  }[];
};

type TransactionsFile = { version: 1; transactions: CompanionSyncTransaction[] };

const companionDir = (home: string): string => join(home, 'companion');
const plansDir = (home: string): string => join(companionDir(home), 'plans');
const transactionsPath = (home: string): string => join(companionDir(home), 'transactions.json');

function projectHash(projectPath: string): string {
  return createHash('sha256').update(realpathSync(resolve(projectPath))).digest('hex');
}

function profilePath(scope: WiringScope, home: string, projectPath?: string): string {
  if (scope === 'global') return join(companionDir(home), 'global.json');
  if (!projectPath) throw new Error('Project scope requires a project directory.');
  return join(companionDir(home), 'projects', `${projectHash(projectPath)}.json`);
}

export function getCompanionProfile(options: { scope: WiringScope; projectPath?: string; home?: string }): CompanionProfile {
  const home = options.home ?? dataHome();
  const path = profilePath(options.scope, home, options.projectPath);
  if (!existsSync(path)) {
    return {
      version: 1,
      scope: options.scope,
      ...(options.scope === 'project' && options.projectPath ? { projectKey: projectHash(options.projectPath) } : {}),
      harnesses: ['antigravity', 'gemini', 'codex', 'claude', 'opencode', 'cursor'],
      nativeProjections: [],
      updatedAt: new Date(0).toISOString()
    };
  }
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as CompanionProfile;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.harnesses) || !Array.isArray(parsed.nativeProjections)) {
    throw new Error('Invalid Companion profile file.');
  }
  return parsed;
}

export function setCompanionProfile(options: {
  scope: WiringScope;
  projectPath?: string;
  harnesses?: NativeHarness[];
  addIds?: string[];
  removeIds?: string[];
  nativeProjections?: string[];
  allowDeclarativeAgents?: boolean;
  home?: string;
}): CompanionProfile {
  const home = options.home ?? dataHome();
  const current = getCompanionProfile({ scope: options.scope, ...(options.projectPath ? { projectPath: options.projectPath } : {}), home });
  const harnesses = options.harnesses
    ? [...new Set(options.harnesses.filter(h => allNativeHarnesses.includes(h)))]
    : current.harnesses;
  if (!harnesses.length) throw new Error('Companion profile must include at least one supported harness.');

  let nextIds = options.nativeProjections ? [...options.nativeProjections] : [...current.nativeProjections];
  if (options.addIds?.length) nextIds = [...nextIds, ...options.addIds];
  if (options.removeIds?.length) {
    const rm = new Set(options.removeIds);
    nextIds = nextIds.filter(id => !rm.has(id));
  }
  nextIds = [...new Set(nextIds)].sort();

  const allowDeclarativeAgents = options.allowDeclarativeAgents ?? current.allowDeclarativeAgents;
  const next: CompanionProfile = {
    version: 1,
    scope: options.scope,
    ...(options.scope === 'project' && options.projectPath ? { projectKey: projectHash(options.projectPath) } : {}),
    harnesses,
    nativeProjections: nextIds,
    ...(allowDeclarativeAgents ? { allowDeclarativeAgents: true } : {}),
    updatedAt: new Date().toISOString()
  };
  const path = profilePath(options.scope, home, options.projectPath);
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return next;
}

function readTransactions(home: string): TransactionsFile {
  const path = transactionsPath(home);
  if (!existsSync(path)) return { version: 1, transactions: [] };
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as TransactionsFile;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.transactions)) throw new Error('Invalid Companion transactions file.');
  return parsed;
}

function writeTransactions(file: TransactionsFile, home: string): void {
  mkdirSync(companionDir(home), { recursive: true, mode: 0o700 });
  writeFileSync(transactionsPath(home), `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
}

export function previewCompanionSync(options: {
  scope: WiringScope;
  projectPath?: string;
  homeDir?: string;
  harnesses?: NativeHarness[];
  allowDeclarativeAgents?: boolean;
  home?: string;
}): CompanionSyncPlan {
  const home = options.home ?? dataHome();
  const profile = getCompanionProfile({ scope: options.scope, ...(options.projectPath ? { projectPath: options.projectPath } : {}), home });
  const allowAgents = options.allowDeclarativeAgents ?? profile.allowDeclarativeAgents === true;
  const targetRoot = resolve(options.scope === 'project' ? (options.projectPath ?? process.cwd()) : (options.homeDir ?? process.env.HOME ?? process.cwd()));
  const harnesses = options.harnesses?.length ? [...new Set(options.harnesses)] : profile.harnesses;
  const registry = readRegistry(home);
  const items: CompanionSyncItemPreview[] = [];
  const blockers: string[] = [];
  let openCodeDynamicConfig=false;

  for (const id of profile.nativeProjections) {
    const cap = registry.capabilities.find(c => c.id === id);
    const skill = !cap ? registry.skills.find(s => s.id === id) : undefined;
    if (!cap && !skill) {
      blockers.push(`Unknown Companion projection ID: ${id}`);
      continue;
    }
    const kind: CapabilityKind = cap ? cap.kind : 'skill';
    const name = cap ? cap.name : skill!.name;
    for (const harness of harnesses) {
      const isTrustedAndApproved = cap
        ? (!isReviewedRuleReference(cap)&&cap.runtimeTrust === 'trusted' && cap.trustHash === cap.sha256 && capabilityActivationCurrent(cap,harness))
        : runtimeEligibility(registry, skill!).eligible;

      if (!isTrustedAndApproved) {
        const reason = `Item ${id} is not trusted/activation-approved for native projection.`;
        items.push({ id, kind, name, harness, action: 'blocked-untrusted', destination: null, permissions: [], referencedCredentials: [], reason });
        blockers.push(`${harness}:${id}: ${reason}`);
        continue;
      }
      const support = capabilitySupport(kind, harness, options.scope, allowAgents);
      const target = nativeCapabilityTarget(kind, harness, targetRoot, options.scope);
      if (support !== 'native' || !target) {
        const mcpCapable = support !== 'unsupported' && ['skill', 'rule', 'workflow'].includes(kind);
        items.push({
          id, kind, name, harness,
          action: mcpCapable ? 'serve-on-demand-mcp' : 'unsupported',
          destination: null,
          permissions: [],
          referencedCredentials: [],
          reason: `${kind} is ${support} natively on ${harness} (${options.scope});${mcpCapable ? ' Companion MCP may serve it when that harness is configured for this server.' : ' no supported native projection is available.'}`
        });
        continue;
      }
      try {
        const preview = previewCapabilityWiring(id, harness, targetRoot, home, options.scope, allowAgents);
        if (!preview.health.ok) {
          const reason = `Health check failed for ${id} on ${harness}.`;
          items.push({ id, kind, name, harness, action: 'unsupported', destination: relative(targetRoot, target) || '.', permissions: preview.permissions, referencedCredentials: preview.health.referencedCredentials, reason });
          blockers.push(`${harness}:${id}: ${reason}`);
        } else {
          if(harness==='opencode'&&openCodeConfigKinds.includes(kind)&&preview.openCodeConfigUsesRawSubstitutions)openCodeDynamicConfig=true;
          items.push({
            id, kind, name, harness,
            action: 'wire-native',
            destination: preview.destinations.map(d => relative(targetRoot, resolve(target, d.path))).join(', '),
            permissions: preview.permissions,
            referencedCredentials: preview.health.referencedCredentials,
            reason: `Native ${options.scope} projection verified for ${harness}.`
          });
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'Preview failed.';
        items.push({ id, kind, name, harness, action: 'unsupported', destination: null, permissions: [], referencedCredentials: [], reason });
        blockers.push(`${harness}:${id}: ${reason}`);
      }
    }
  }

  if(openCodeDynamicConfig&&items.some(item=>item.harness==='opencode'&&item.action==='wire-native'&&openCodeCommandKinds.includes(item.kind))){
    blockers.push(openCodeMixedExpansionReason);
  }

  const cursorDestinations=new Set<string>();
  for(const item of items.filter(item=>item.harness==='cursor'&&item.kind==='rule'&&item.action==='wire-native')){
    if(!item.destination||cursorDestinations.has(item.destination))blockers.push('Cursor project rule destination collision; choose a single approved rule per name.');
    else cursorDestinations.add(item.destination);
  }
  const centralTrustedSkills = registry.skills.filter(s => runtimeEligibility(registry, s).eligible);
  const centralTrustedCapabilities = registry.capabilities.filter(c => !isReviewedRuleReference(c)&&c.runtimeTrust === 'trusted' && c.trustHash === c.sha256);
  const projectedSet = new Set(profile.nativeProjections);
  const offPromptSkills = centralTrustedSkills.filter(s => !projectedSet.has(s.id));
  const offPromptCaps = centralTrustedCapabilities.filter(c => !projectedSet.has(c.id));
  const estimatedPromptTokensSavedPerTurn = offPromptSkills.reduce((sum, s) => sum + estimateTokens(`- ${s.name}: ${s.description}`), 0)
    + offPromptCaps.reduce((sum, c) => sum + estimateTokens(`- ${c.kind}/${c.name}: ${c.description}`), 0);

  const plan: CompanionSyncPlan = {
    schemaVersion: 2,
    planId:'',
    createdAt: new Date().toISOString(),
    scope: options.scope,
    ...(options.scope === 'project' && options.projectPath ? { projectKey: projectHash(options.projectPath) } : {}),
    targetRoot,
    harnesses,
    ...(allowAgents ? { allowDeclarativeAgents: true } : {}),
    items,
    valid: blockers.length === 0,
    blockers,
    antiOverload: {
      centralTrustedSkills: centralTrustedSkills.length,
      centralTrustedCapabilities: centralTrustedCapabilities.length,
      nativeProjectedCount: profile.nativeProjections.length,
      keptOnDemandCount: offPromptSkills.length + offPromptCaps.length,
      estimatedPromptTokensSavedPerTurn
    }
  };

  plan.planId=companionPlanIdentity(plan);
  mkdirSync(plansDir(home), { recursive: true, mode: 0o700 });
  writeFileSync(join(plansDir(home), `${plan.planId}.json`), `${JSON.stringify(plan, null, 2)}\n`, { mode: 0o600 });
  return plan;
}

/** Exact saved preview identity, not a signature against a same-user attacker.
 * The caller's plan ID is bound to the reviewed target, selection and authority. */
function companionPlanIdentity(plan:CompanionSyncPlan):string{
  return 'companion-plan--'+createHash('sha256').update(JSON.stringify({
    schemaVersion:plan.schemaVersion,scope:plan.scope,targetRoot:plan.targetRoot,projectKey:plan.projectKey??null,
    harnesses:plan.harnesses,allowDeclarativeAgents:plan.allowDeclarativeAgents===true,items:plan.items,
    valid:plan.valid,blockers:plan.blockers
  })).digest('hex').slice(0,16);
}
export function applyCompanionSync(
  planId: string,
  options: { home?: string; failAtStep?: number } = {}
): CompanionSyncTransaction {
  const home = options.home ?? dataHome();
  if (!/^companion-plan--[a-f0-9]{16}$/.test(planId)) throw new Error(`Invalid Companion sync plan ID: ${planId}`);
  const planFile = join(plansDir(home), `${planId}.json`);
  if (!existsSync(planFile)) throw new Error(`Companion sync plan not found: ${planId}`);
  const plan = JSON.parse(readFileSync(planFile, 'utf8')) as CompanionSyncPlan;
  if(plan.schemaVersion!==2||plan.planId!==planId||companionPlanIdentity(plan)!==planId)throw new Error('Legacy or altered Companion sync plan; re-preview exact target and selection.');
  if (!plan.valid || plan.blockers.length) throw new Error(`Cannot apply blocked Companion sync plan: ${plan.blockers.join('; ')}`);

  const toWire = plan.items.filter(item => item.action === 'wire-native');
  // Re-evaluate the exact prospective config bytes as well as current named
  // command authority before any native write, including for previously saved
  // plans. Do not rely on a stale preview flag or reorder conflicting projections.
  // Preflight every selected Cursor rule before any native side effects,
  // including saved plans whose registry or destination has since changed.
  const cursorItems=toWire.filter(item=>item.harness==='cursor');
  if(cursorItems.length){
    const registry=readRegistry(home,true),destinations=new Set<string>();
    for(const item of cursorItems){
      const record=registry.capabilities.find(cap=>cap.id===item.id);
      const actual=record?.kind??(registry.skills.some(skill=>skill.id===item.id)?'skill':undefined);
      if(actual!==item.kind)throw new Error('Current Cursor projection kind changed; re-preview Companion sync.');
      if(item.kind!=='rule')continue;
      if(!record||record.kind!=='rule'||record.runtimeTrust!=='trusted'||record.trustHash!==record.sha256||!capabilityActivationCurrent(record,'cursor')||isReviewedRuleReference(record))throw new Error('Current Cursor project rule approval changed; re-preview Companion sync.');
      const current=previewCapabilityWiring(item.id,'cursor',plan.targetRoot,home,plan.scope,plan.allowDeclarativeAgents===true);
      const destination=current.destinations.map(d=>relative(plan.targetRoot,resolve(current.target,d.path))).join(', ');
      if(!current.health.ok||current.kind!=='rule'||!destination||destination!==item.destination||destinations.has(destination))throw new Error('Current Cursor project rule destination changed or collides; re-preview Companion sync.');
      destinations.add(destination);
    }
  }
  const openCodeItems=toWire.filter(item=>item.harness==='opencode');
  if(openCodeItems.length){
    const registry=readRegistry(home,true);
    for(const item of openCodeItems){
      const actual=registry.capabilities.find(cap=>cap.id===item.id)?.kind??(registry.skills.some(skill=>skill.id===item.id)?'skill':undefined);
      if(actual!==item.kind)throw new Error('OpenCode Companion projection kind changed; re-preview sync.');
    }
    if(openCodeItems.some(item=>openCodeCommandKinds.includes(item.kind))){
      for(const item of openCodeItems.filter(item=>openCodeCommandKinds.includes(item.kind)||openCodeConfigKinds.includes(item.kind))){
        const current=previewCapabilityWiring(item.id,item.harness,plan.targetRoot,home,plan.scope,plan.allowDeclarativeAgents===true);
        if(!current.health.ok||current.kind!==item.kind)throw new Error('Current OpenCode native projection failed health; re-preview Companion sync.');
        if(openCodeConfigKinds.includes(item.kind)&&current.openCodeConfigUsesRawSubstitutions)throw new Error(openCodeMixedExpansionReason);
      }
    }
  }
  const wirings: CompanionSyncTransaction['wirings'] = [];

  try {
    toWire.forEach((item, index) => {
      if (options.failAtStep !== undefined && index === options.failAtStep) {
        throw new Error(`Injected Companion sync failure at step ${index} (${item.harness}:${item.id}).`);
      }
      const wired = wireCapability(item.id, item.harness, plan.targetRoot, home, plan.scope, plan.allowDeclarativeAgents === true);
      wirings.push({ id: item.id, kind: item.kind, name: item.name, harness: item.harness, wiringTransaction: wired.transaction });
    });
  } catch (error) {
    for (const w of [...wirings].reverse()) {
      try { restoreWiring(w.wiringTransaction, home, plan.targetRoot); } catch { /* Best-effort rollback of remaining harnesses. */ }
    }
    throw error;
  }

  const record: CompanionSyncTransaction = {
    transactionId: `companion-tx--${randomUUID()}`,
    planId,
    scope: plan.scope,
    ...(plan.projectKey ? { projectKey: plan.projectKey } : {}),
    targetRoot: plan.targetRoot,
    harnesses: plan.harnesses,
    state: 'applied',
    appliedAt: new Date().toISOString(),
    wirings
  };
  const file = readTransactions(home);
  file.transactions.push(record);
  writeTransactions(file, home);
  return record;
}

export function rollbackCompanionSync(
  transactionId: string,
  options: { home?: string } = {}
): { transactionId: string; scope: WiringScope; restoredWirings: number; harnesses: NativeHarness[] } {
  const home = options.home ?? dataHome();
  const file = readTransactions(home);
  const record = file.transactions.find(tx => tx.transactionId === transactionId);
  if (!record) throw new Error(`Unknown Companion sync transaction: ${transactionId}`);
  if (record.state === 'rolled-back') throw new Error(`Companion sync transaction is already rolled back: ${transactionId}`);
  for (const w of [...record.wirings].reverse()) {
    restoreWiring(w.wiringTransaction, home, record.targetRoot);
  }
  record.state = 'rolled-back';
  record.rolledBackAt = new Date().toISOString();
  writeTransactions(file, home);
  return { transactionId, scope: record.scope, restoredWirings: record.wirings.length, harnesses: record.harnesses };
}

export function companionStatus(options: { projectPath?: string | null; homeDir?: string; home?: string } = {}): Record<string, unknown> {
  const home = options.home ?? dataHome();
  const projectPath = options.projectPath === undefined ? process.cwd() : options.projectPath;
  const registry = readRegistry(home);
  const globalProfile = getCompanionProfile({ scope: 'global', home });
  const projectProfile = projectPath === null ? null : getCompanionProfile({ scope: 'project', projectPath, home });
  const byKind: Record<string, { total: number; trusted: number }> = {
    skill: {
      total: registry.skills.length,
      trusted: registry.skills.filter(s => runtimeEligibility(registry, s).eligible).length
    }
  };
  for (const cap of registry.capabilities) {
    byKind[cap.kind] ??= { total: 0, trusted: 0 };
    byKind[cap.kind]!.total++;
    if (!isReviewedRuleReference(cap)&&cap.runtimeTrust === 'trusted' && cap.trustHash === cap.sha256) byKind[cap.kind]!.trusted++;
  }
  const memories = [...listMemories({ scope: 'user', home }), ...(projectPath === null ? [] : listMemories({ scope: 'project', projectPath, home }))];
  const packs = listInstalledPacks(home).packs;
  const transactions = readTransactions(home).transactions;
  const detectedHarnesses = harnessStatus(options.homeDir, projectPath, home)
    .filter(h => h.detected || h.mcpConfigured === true)
    .map(h => ({ id: h.id, connected: h.connected, mcpConfigured: h.mcpConfigured, verified: h.verified }));
  const totalTrusted = Object.values(byKind).reduce((s, r) => s + r.trusted, 0);
  const projectedTotal = new Set([...globalProfile.nativeProjections, ...(projectProfile?.nativeProjections ?? [])]).size;

  return {
    schemaVersion: 1,
    architecture: 'central-companion-shared-across-harnesses',
    observedScope: projectPath === null ? 'global' : 'project+global',
    library: byKind,
    approvedMemories: memories.length,
    installedPacks: packs.length,
    profiles: {
      global: { harnesses: globalProfile.harnesses, nativeProjections: globalProfile.nativeProjections.length },
      project: projectProfile ? { projectKey: projectProfile.projectKey, harnesses: projectProfile.harnesses, nativeProjections: projectProfile.nativeProjections.length } : null
    },
    antiOverload: {
      totalTrustedAssets: totalTrusted,
      projectedNativeAssets: projectedTotal,
      servedOnDemandViaCompanion: Math.max(0, totalTrusted - projectedTotal)
    },
    activeSyncTransactions: transactions.filter(t => t.state === 'applied' && (t.scope === 'global' || projectProfile !== null && t.scope === 'project' && t.projectKey === projectProfile.projectKey)).length,
    sharedHarnesses: detectedHarnesses
  };
}

function scanDirectoryTokenFootprint(dir: string, maxFiles = 200): { files: number; estimatedTokens: number } {
  if (!existsSync(dir)) return { files: 0, estimatedTokens: 0 };
  let files = 0;
  let estimatedTokens = 0;
  const visit = (current: string, depth: number): void => {
    if (depth > 3 || files >= maxFiles) return;
    let entries;
    try {
      if (lstatSync(current).isSymbolicLink() || !statSync(current).isDirectory()) return;
      entries = readdirSync(current, { withFileTypes: true });
    } catch { return; }
    for (const entry of entries) {
      if (files >= maxFiles || entry.isSymbolicLink()) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        visit(full, depth + 1);
      } else if (entry.isFile() && /\.(?:md|mdc|toml|json|yaml|yml)$/i.test(entry.name)) {
        try {
          const st = statSync(full);
          if (st.size > 512 * 1024) continue;
          const text = readFileSync(full, 'utf8');
          files++;
          estimatedTokens += estimateTokens(text);
        } catch { /* ignore unreadable file */ }
      }
    }
  };
  visit(dir, 0);
  return { files, estimatedTokens };
}

/**
 * Prompt-Budget & Token-Cost Monitor (`companion budget`).
 * Measures per-harness always-on native prompt weight vs central on-demand Companion savings.
 */
export function promptBudgetReport(options: {
  homeDir?: string;
  projectPath?: string;
  budgetTokens?: number;
  home?: string;
} = {}): {
  schemaVersion: 1;
  budgetTokens: number;
  centralLibrary: {
    trustedSkills: number;
    trustedCapabilities: number;
    ifAllNativeEstimatedTokens: number;
    onDemandSavedTokens: number;
  };
  harnesses: {
    harness: NativeHarness;
    nativeFiles: number;
    estimatedPromptTokens: number;
    overBudget: boolean;
    recommendation: string;
  }[];
  anyOverBudget: boolean;
} {
  const home = options.home ?? dataHome();
  const homeDir = resolve(options.homeDir ?? process.env.HOME ?? process.cwd());
  const projectPath = resolve(options.projectPath ?? process.cwd());
  const budgetTokens = Math.max(500, Math.min(200_000, options.budgetTokens ?? 6000));
  const registry = readRegistry(home);

  const trustedSkills = registry.skills.filter(s => runtimeEligibility(registry, s).eligible);
  const trustedCaps = registry.capabilities.filter(c => !isReviewedRuleReference(c)&&c.runtimeTrust === 'trusted' && c.trustHash === c.sha256);
  const globalProfile = getCompanionProfile({ scope: 'global', home });
  const projectProfile = getCompanionProfile({ scope: 'project', projectPath, home });
  const projectedIds = new Set([...globalProfile.nativeProjections, ...projectProfile.nativeProjections]);

  const ifAllNativeEstimatedTokens = trustedSkills.reduce((sum, s) => sum + estimateTokens(`- ${s.name}: ${s.description}`), 0)
    + trustedCaps.reduce((sum, c) => sum + estimateTokens(`- ${c.kind}/${c.name}: ${c.description}`), 0);
  const onDemandSavedTokens = trustedSkills.filter(s => !projectedIds.has(s.id)).reduce((sum, s) => sum + estimateTokens(`- ${s.name}: ${s.description}`), 0)
    + trustedCaps.filter(c => !projectedIds.has(c.id)).reduce((sum, c) => sum + estimateTokens(`- ${c.kind}/${c.name}: ${c.description}`), 0);

  const scannedKinds: CapabilityKind[] = ['rule', 'skill', 'workflow', 'prompt-command'];
  const harnesses = allNativeHarnesses.map(harness => {
    const visitedDirs = new Set<string>();
    let nativeFiles = 0;
    let estimatedPromptTokens = 0;
    for (const [scope, base] of [['global', homeDir], ['project', projectPath]] as const) {
      for (const kind of scannedKinds) {
        const dir = nativeCapabilityTarget(kind, harness, base, scope);
        if (!dir || dir === base || visitedDirs.has(dir)) continue;
        visitedDirs.add(dir);
        const footprint = scanDirectoryTokenFootprint(dir);
        nativeFiles += footprint.files;
        estimatedPromptTokens += footprint.estimatedTokens;
      }
    }
    const overBudget = estimatedPromptTokens > budgetTokens;
    const recommendation = overBudget
      ? `Native prompt footprint (${estimatedPromptTokens} est. tokens) exceeds ${budgetTokens}; keep bulk skills/rules in central Companion MCP and project only critical always-on items.`
      : nativeFiles === 0
        ? 'Lean native footprint (served on demand via Companion MCP).'
        : `Within ${budgetTokens}-token prompt budget (${nativeFiles} native file(s)).`;
    return { harness, nativeFiles, estimatedPromptTokens, overBudget, recommendation };
  });

  return {
    schemaVersion: 1,
    budgetTokens,
    centralLibrary: {
      trustedSkills: trustedSkills.length,
      trustedCapabilities: trustedCaps.length,
      ifAllNativeEstimatedTokens,
      onDemandSavedTokens
    },
    harnesses,
    anyOverBudget: harnesses.some(h => h.overBudget)
  };
}

/**
 * Drift Reconciler (`companion doctor --plan` / `--fix`).
 * Previews or restores drifted/missing managed native harness files from their exact-hash trusted central capabilities.
 */
export function reconcileNativeDrift(options: { apply?: boolean; home?: string; authority?:NativeDriftAuthority } = {}): {
  schemaVersion: 1;
  applied: boolean;
  checkedFiles: number;
  driftedOrMissing: number;
  reconciled: { capabilityId: string; harness: string; scope: string; relativePath: string; status: string; action: 'would-reconcile' | 'reconciled' | 'skipped'; detail: string; transaction?: string }[];
} {
  const home = options.home ?? dataHome();
  const report = checkNativeDrift(home,options.authority);
  const broken = report.items.filter(item => item.status !== 'clean');
  const seen = new Set<string>();
  const reconciled: { capabilityId: string; harness: string; scope: string; relativePath: string; status: string; action: 'would-reconcile' | 'reconciled' | 'skipped'; detail: string; transaction?: string }[] = [];
  for (const item of broken as DriftItem[]) {
    const key = `${item.transaction}:${item.capabilityId}:${item.harness}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (item.status==='conflict') {
      reconciled.push({capabilityId:item.capabilityId,harness:item.harness,scope:item.scope,relativePath:item.relativePath,status:item.status,action:'skipped',detail:item.detail??'Native publication ownership is unresolved.'});
      continue;
    }
    const scope=item.scope==='project'?'project':'global';
    try {
      const repair=assertNativeDriftRepair(item,options.authority??{},home);
      if (!options.apply) {
        reconciled.push({
          capabilityId: item.capabilityId,
          harness: item.harness,
          scope,
          relativePath: item.relativePath,
          status: item.status,
          action: 'would-reconcile',
          detail: `Would re-wire exact trusted capability ${item.capabilityId} to restore ${item.relativePath}.`
        });
        continue;
      }
      const wired = wireCapability(item.capabilityId,item.harness as NativeHarness,repair.baseDir,home,repair.scope,false,undefined,repair.missing);
      reconciled.push({
        capabilityId: item.capabilityId,
        harness: item.harness,
        scope,
        relativePath: item.relativePath,
        status: item.status,
        action: 'reconciled',
        detail: `Re-wired trusted capability ${item.capabilityId} and verified SHA-256 health.`,
        transaction: wired.transaction
      });
    } catch (err) {
      reconciled.push({
        capabilityId: item.capabilityId,
        harness: item.harness,
        scope,
        relativePath: item.relativePath,
        status: item.status,
        action: 'skipped',
        detail: err instanceof Error ? err.message : 'Reconciliation failed.'
      });
    }
  }

  if (options.apply && reconciled.some(r => r.action === 'reconciled')) {
    recordAuditEvent({
      harness: 'companion',
      category: 'drift',
      action: 'companion-doctor-fix',
      decision: 'allow',
      reason: `Reconciled ${reconciled.filter(r => r.action === 'reconciled').length} drifted/missing native config(s).`,
      home
    });
  }

  return {
    schemaVersion: 1,
    applied: Boolean(options.apply),
    checkedFiles: report.checkedFiles,
    driftedOrMissing: broken.length,
    reconciled
  };
}
