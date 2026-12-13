import { PRODUCT_VERSION, BUILD_ID } from '../product.js';
import { capabilityStatus } from '../capabilities.js';
import { buildSessionReplay } from '../flight_recorder.js';
import { listGoals } from '../goals.js';
import { checkNativeDrift, getProjectSecurityPolicy, listAuditEvents } from '../security_guard.js';
import { dataHome, readRegistry } from '../store.js';
import { harnessStatus } from '../harness.js';

export interface TuiHarnessRow {
  id: string;
  installed: boolean;
  detected: boolean;
  connected: boolean | null;
  mcpConfigured: boolean | null;
  verified: boolean;
  mechanism: string;
}

export interface TuiSkillRow {
  id: string;
  name: string;
  runtimeTrust: string;
  description: string;
  sha256: string;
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
  goals: { id: string; title: string; status: string; description: string; requiredChecks: string[] }[];
  audits: TuiActivityRow[];
  replay: TuiActivityRow[];
  capabilityCount: number;
  policyProfile: string;
  nativeDrift: { ok: boolean; checkedFiles: number; driftedCount: number; missingCount: number };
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
    goals: [],
    audits: [],
    replay: [],
    capabilityCount: 0,
    policyProfile: 'Unknown',
    nativeDrift: { ok: false, checkedFiles: 0, driftedCount: 0, missingCount: 0 }
  };
  try {
    const registry = readRegistry(home);
    model.harnesses = harnessStatus(undefined, projectPath, home).map(row => ({
      id: row.id,
      installed: row.installed,
      detected: row.detected,
      connected: row.connected,
      mcpConfigured: row.mcpConfigured,
      verified: row.verified,
      mechanism: row.mechanism
    }));
    model.skills = registry.skills.map(skill => ({
      id: skill.id,
      name: skill.name,
      runtimeTrust: skill.runtimeTrust,
      description: skill.description,
      sha256: skill.sha256
    }));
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
    model.capabilityCount = capabilityStatus(registry).length;
    model.policyProfile = getProjectSecurityPolicy(projectPath, home).profile;
    const drift = checkNativeDrift(home);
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
  if (row.connected === true) return 'Connected';
  if (!row.detected) return row.installed ? 'Installed · not detected' : 'Not detected';
  if (row.connected === false) return 'Detected · not connected';
  if (row.verified) return 'Verified';
  return 'Detected · connection unknown';
}
