import { PRODUCT_VERSION, BUILD_ID } from '../product.js';
import { capabilityStatus } from '../capabilities.js';
import { buildSessionReplay } from '../flight_recorder.js';
import { listGoals } from '../goals.js';
import { checkNativeDrift, getProjectSecurityPolicy, listAuditEvents } from '../security_guard.js';
import { dataHome, readRegistry } from '../store.js';
import { harnessStatus } from '../harness.js';
import { harnessCapabilityMatrix } from '../harness.js';
import { capabilitySupportInfo, nativeCapabilityTarget } from '../capabilities.js';
import { skillPermissions } from '../store.js';
import { impliedPermissionsForKind } from '../native_config.js';
import type { CapabilityKind } from '../types.js';
import { approvedSources } from '../approved_sources.js';
import { listPackCatalogs } from '../pack_catalog.js';
import { listTasks, type TrackedTask } from '../tasks.js';

export interface TuiHarnessRow {
  id: string;
  installed: boolean;
  detected: boolean;
  connected: boolean | null;
  mcpConfigured: boolean | null;
  nativeResourcesPresent?: boolean | null;
  mcpDeclarationCandidate?: boolean | null;
  verified: boolean;
  mechanism: string;
  version?: string | null;
  minimumVersion?: string | null;
  declaredSupport?: string;
  verificationStatus?: string;
  configurationLocations: string[];
  projectConfigurationLocations: string[];
  capabilities: { kind: string; global: string; project: string; evidence: string; reason?: string }[];
  resources: { kind: string; count: number }[];
}

const harnessNames: Readonly<Record<string, string>> = {
  codex: 'Codex',
  claude: 'Claude Code',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
  pi: 'Pi',
  cursor: 'Cursor',
  goose: 'Goose',
  qwen: 'Qwen Code',
  kiro: 'Kiro CLI',
  freebuff: 'FreeBuff',
  aider: 'Aider'
};

export function harnessDisplayName(id: string): string | undefined {
  return harnessNames[id.toLocaleLowerCase()];
}

export function isUserFacingHarness(row: Pick<TuiHarnessRow, 'installed' | 'detected' | 'connected' | 'mcpConfigured' | 'declaredSupport'>): boolean {
  return row.connected === true || row.mcpConfigured === true || (row.declaredSupport === 'supported' && (row.installed || row.detected));
}

export interface TuiSkillRow {
  id: string;
  name: string;
  runtimeTrust: string;
  description: string;
  sha256: string;
}

export interface TuiCapabilityRow {
  id: string;
  name: string;
  kind: string;
  trusted: boolean;
  activationApproved: boolean;
  description: string;
  availableHarnesses: string[];
}

export interface TuiResourceRow {
  id: string;
  name: string;
  kind: string;
  description: string;
  version: string | null;
  provenance: string;
  compatibleHarnesses: string[];
  supportByHarness: Record<string, string>;
  scope: string;
  trust: string;
  activation: string;
  permissions: string[];
  fileCount: number;
  sha256: string;
  installedAt: string;
}

export interface TuiDiscoverySourceRow {
  id: string;
  label: string;
  type: string;
  configRevision: number;
}

export interface TuiPackCatalogRow {
  id: string;
  name: string;
  publisher: string;
  keyId: string;
  entryCount: number;
  signedAt: string;
}

export interface TuiActivityRow {
  id: string;
  timestamp: string;
  source: string;
  title: string;
  outcome: string;
  detail: string;
}

export interface TuiDashboardModel {
  version: string;
  buildId: string;
  projectPath: string;
  scope: string;
  harnesses: TuiHarnessRow[];
  skills: TuiSkillRow[];
  capabilities: TuiCapabilityRow[];
  resources: TuiResourceRow[];
  discoverySources: TuiDiscoverySourceRow[];
  packCatalogs: TuiPackCatalogRow[];
  goals: { id: string; title: string; status: string; description: string; requiredChecks: string[] }[];
  audits: TuiActivityRow[];
  replay: TuiActivityRow[];
  tasks: TrackedTask[];
  tasksError?: string;
  capabilityCount: number;
  policyProfile: string;
  nativeDrift: { ok: boolean; checkedFiles: number; driftedCount: number; missingCount: number };
  discoveryError?: string;
  error?: string;
}

export function buildTuiDashboardModel(options: { projectPath?: string; home?: string } = {}): TuiDashboardModel {
  const projectPath = options.projectPath ?? process.cwd();
  const home = options.home ?? dataHome();
  const model: TuiDashboardModel = {
    version: PRODUCT_VERSION,
    buildId: BUILD_ID,
    projectPath,
    scope: 'Project + global',
    harnesses: [],
    skills: [],
    capabilities: [],
    resources: [],
    discoverySources: [],
    packCatalogs: [],
    goals: [],
    audits: [],
    replay: [],
    tasks: [],
    capabilityCount: 0,
    policyProfile: 'Unknown',
    nativeDrift: { ok: false, checkedFiles: 0, driftedCount: 0, missingCount: 0 }
  };
  try {
    const registry = readRegistry(home);
    const matrix = harnessCapabilityMatrix(process.env.HOME ?? undefined, projectPath, home);
    const resourceCounts = new Map<string, Map<string, number>>();
    const addResource = (harness: string, kind: string): void => {
      const id = harness.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
      if (!resourceCounts.has(id)) resourceCounts.set(id, new Map());
      const counts = resourceCounts.get(id)!;
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
    };
    for (const skill of registry.skills) for (const source of skill.sources) addResource(source.harness, 'skill');
    for (const capability of registry.capabilities) for (const source of capability.sources) addResource(source.harness, capability.kind);
    model.harnesses = harnessStatus(undefined, projectPath, home).map(row => {
      const contract = matrix.harnesses.find(value => value.id === row.id) as Record<string, unknown> | undefined;
      const nativeKinds = Object.keys((contract?.capabilities ?? {}) as Record<string, unknown>);
      const harnessCapabilities = nativeKinds.map(kind => {
        const nativeId = row.id as Parameters<typeof capabilitySupportInfo>[1];
        const isNative = row.id in harnessNames && row.id !== 'aider' && row.id !== 'qwen' && row.id !== 'kiro';
        const globalInfo = isNative ? capabilitySupportInfo(kind as CapabilityKind, nativeId, 'global') : undefined;
        const projectInfo = isNative ? capabilitySupportInfo(kind as CapabilityKind, nativeId, 'project') : undefined;
        const global = globalInfo?.support ?? String((contract?.capabilities as Record<string, unknown> | undefined)?.[kind] ?? 'unsupported');
        const project = projectInfo?.support ?? global;
        return {
          kind,
          global,
          project,
          evidence: globalInfo?.evidence ?? String((contract?.capabilityEvidence as Record<string, unknown> | undefined)?.[kind] ?? 'unknown'),
          ...(globalInfo ? { reason: globalInfo.reason } : {})
        };
      });
      const projectLocations = harnessCapabilities.flatMap(capability => {
        if (capability.project !== 'native' || !(row.id in harnessNames) || row.id === 'aider') return [];
        const target = nativeCapabilityTarget(capability.kind as CapabilityKind, row.id as Parameters<typeof capabilitySupportInfo>[1], projectPath, 'project');
        return target ? [target] : [];
      });
      return {
      id: row.id,
      installed: row.installed,
      detected: row.detected,
      connected: row.connected,
      mcpConfigured: row.mcpConfigured,
      ...((row.id==='qwen'||row.id==='kiro')?{nativeResourcesPresent:row.nativeResourcesPresent,mcpDeclarationCandidate:row.mcpDeclarationCandidate}:{}),
      verified: row.verified,
      mechanism: row.mechanism,
      version: row.verification?.version ?? null,
      minimumVersion: typeof contract?.minimumVersion === 'string' ? contract.minimumVersion : null,
      declaredSupport: String(contract?.declaredSupport ?? 'unknown'),
      verificationStatus: String(contract?.verificationStatus ?? 'unknown'),
      configurationLocations: Array.isArray(contract?.nativeConfigPaths) ? contract.nativeConfigPaths as string[] : [],
      projectConfigurationLocations: [...new Set(projectLocations)],
      capabilities: harnessCapabilities,
      resources: [...(resourceCounts.get(row.id) ?? new Map())].map(([kind, count]) => ({ kind, count }))
    }; }).filter(row => row.id in harnessNames && (isUserFacingHarness(row)||(row.id==='qwen'||row.id==='kiro')&&(row.installed||row.detected||row.nativeResourcesPresent===true||row.mcpDeclarationCandidate===true)));
    model.skills = registry.skills.map(skill => ({
      id: skill.id,
      name: skill.name,
      runtimeTrust: skill.runtimeTrust,
      description: skill.description,
      sha256: skill.sha256
    }));
    const capabilityRows = capabilityStatus(registry);
    const capabilityById = new Map(capabilityRows.map(row => [row.id, row]));
    model.capabilities = registry.capabilities.map(capability => {
      const status = capabilityById.get(capability.id);
      return {
        id: capability.id,
        name: capability.name,
        kind: capability.kind,
        trusted: status?.trusted ?? false,
        activationApproved: status?.activationApproved ?? false,
        description: capability.description,
        availableHarnesses: Object.entries(status?.targets ?? {}).filter(([harness, support]) => support !== 'unsupported' && harness in harnessNames).map(([harness]) => harness)
      };
    });
    model.goals = listGoals({ projectPath, home }).map(goal => ({
      id: goal.id,
      title: goal.title,
      status: goal.status,
      description: goal.description,
      requiredChecks: goal.requiredChecks
    }));
    model.audits = listAuditEvents({ projectPath, limit: 12, home }).map(event => ({
      id: event.id,
      timestamp: event.timestamp,
      source: event.harness,
      title: event.action,
      outcome: event.decision,
      detail: event.reason
    }));
    model.replay = buildSessionReplay({ projectPath, limit: 20, home }).events.map((event, index) => ({
      id: `${event.timestamp}-${event.source}-${index}`,
      timestamp: event.timestamp,
      source: event.source,
      title: event.action,
      outcome: event.outcome,
      detail: event.summary
    }));
    try { model.tasks=listTasks({projectPath,home}); }
    catch(error){model.tasksError=error instanceof Error?error.message:'Task records could not be read.';}
    model.capabilityCount = capabilityRows.filter(row => row.kind !== 'skill').length;
    const projectPrefix = `${projectPath.replace(/[\\/]+$/, '')}/`;
    const inProject = (path: string): boolean => {
      const normalized = path.replaceAll('\\', '/');
      return normalized === projectPath || normalized.startsWith(projectPrefix);
    };
    const packageFor = (id: string) => registry.packageVersions.find(item => item.contentId === id);
    const supportRecord = (kind: CapabilityKind) => Object.fromEntries(model.harnesses.map(harness => {
      const support = harness.capabilities.find(row => row.kind === kind);
      return [harness.id, support ? `${support.global} / ${support.project}` : 'unsupported'];
    }));
    const compatibleHarnessesFor = (kind: CapabilityKind): string[] => model.harnesses.flatMap(harness => {
      const support = harness.capabilities.find(row => row.kind === kind);
      return support && [support.global, support.project].some(value => ['native', 'partial', 'preview-only'].includes(value)) ? [harness.id] : [];
    });
    model.resources = [
      ...registry.skills.map(skill => {
        const pkg = packageFor(skill.id);
        const permissions = skillPermissions(skill, home, registry.trustPolicy);
        const kind = 'skill' as const;
        const support = supportRecord(kind) as Record<string, string>;
        const compatibleHarnesses = compatibleHarnessesFor(kind);
        const scopes = [...new Set(skill.sources.map(source => inProject(source.path) ? 'Project' : 'Global'))];
        return {
          id: skill.id, name: skill.name, kind: 'skill', description: skill.description,
          version: pkg?.version ?? null,
          provenance: pkg?.provenance.map(source => `${source.sourceType}: ${source.canonicalSource}`).join(' · ') ?? 'Provenance unknown',
          compatibleHarnesses, supportByHarness: support,
          scope: scopes.join(' + ') || 'Private library',
          trust: skill.runtimeTrust === 'trusted' && skill.trustHash === skill.sha256 ? 'Trusted' : skill.runtimeTrust === 'quarantined' ? 'Quarantined' : 'Needs review',
          activation: 'Instruction loading only',
          permissions: Object.entries(permissions).map(([permission, allowed]) => `${permission}: ${allowed ? 'allowed' : 'denied'}`),
          fileCount: skill.files.length, sha256: skill.sha256, installedAt: skill.importedAt
        };
      }),
      ...registry.capabilities.map(capability => {
        const status = capabilityById.get(capability.id);
        const support = supportRecord(capability.kind);
        const compatibleHarnesses = compatibleHarnessesFor(capability.kind);
        const scopes = [...new Set(capability.sources.map(source => inProject(source.path) ? 'Project' : 'Global'))];
        const pkg = packageFor(capability.id);
        return {
          id: capability.id, name: capability.name, kind: capability.kind, description: capability.description,
          version: pkg?.version ?? null,
          provenance: pkg?.provenance.map(source => `${source.sourceType}: ${source.canonicalSource}`).join(' · ') ?? (capability.sources.map(source => source.harness).join(', ') || 'Provenance unknown'),
          compatibleHarnesses, supportByHarness: support,
          scope: scopes.join(' + ') || 'Private library',
          trust: status?.trusted ? 'Trusted' : 'Needs review',
          activation: status?.activationApproved ? 'Approved' : 'Not approved',
          permissions: impliedPermissionsForKind(capability.kind),
          fileCount: capability.files.length, sha256: capability.sha256, installedAt: capability.importedAt
        };
      })
    ];
    try {
      model.discoverySources = approvedSources(home).map(source => ({ id: source.id, label: source.label, type: source.type, configRevision: source.configRevision }));
      model.packCatalogs = listPackCatalogs(home).map(catalog => ({ id: catalog.catalogId, name: catalog.name, publisher: catalog.publisher, keyId: catalog.keyId, entryCount: catalog.entryCount, signedAt: catalog.signedAt }));
    } catch (error) {
      model.discoveryError = error instanceof Error ? error.message : 'Discovery registries could not be read.';
    }
    model.policyProfile = getProjectSecurityPolicy(projectPath, home).profile;
    const drift = checkNativeDrift(home,{projectRoot:projectPath});
    model.nativeDrift = {
      ok: drift.ok,
      checkedFiles: drift.checkedFiles,
      driftedCount: drift.driftedCount,
      missingCount: drift.missingCount
    };
  } catch (error) {
    model.error = error instanceof Error ? error.message : 'Unable to read the current environment.';
  }
  return model;
}

export function harnessStatusLabel(row: TuiHarnessRow): string {
  if(row.id==='qwen'||row.id==='kiro')return 'Inventory only';
  if (row.verified) return 'Verified';
  if (row.mcpConfigured === true) return 'MCP configured';
  if (row.connected === true) return 'Resources found';
  if (row.detected) return 'Detected';
  return row.installed ? 'Installed' : 'Not installed';
}
