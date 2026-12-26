import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { listCheckpoints, listVerifications } from './goals.js';
import { redactSecretsInText } from './native_config.js';
import { listAuditEvents, securityProjectKey } from './security_guard.js';
import { listCompletedSkillReceipts } from './skill_sessions.js';
import { dataHome, recentHookActivity, recentSkillToolTraces } from './store.js';

export type FlightEventSource = 'hook' | 'skill-tool' | 'receipt' | 'audit' | 'verification' | 'checkpoint';

export type FlightRecorderEvent = {
  timestamp: string;
  source: FlightEventSource;
  harness: string;
  action: string;
  outcome: string;
  summary: string;
  sessionId?: string;
};

export type SessionReplayReport = {
  schemaVersion: 1;
  projectKey: string | null;
  sessionId: string | null;
  totalEvents: number;
  countsBySource: Record<FlightEventSource, number>;
  events: FlightRecorderEvent[];
  coverage?: { scope: 'project'; unattributedHooks: 'omitted'; unattributedSkillTools: 'omitted' };
};

/**
 * Session Flight Recorder & Replay (`companion replay`).
 * Produces a unified, secret-redacted chronological timeline combining hook injections,
 * MCP skill tool calls, completed skill receipts, security guardrail/policy/LSP audits,
 * goal verifications, and session checkpoints.
 */
export function buildSessionReplay(options: {
  projectPath?: string;
  sessionId?: string;
  sinceIso?: string;
  limit?: number;
  home?: string;
  projectOnly?: boolean;
} = {}): SessionReplayReport {
  const home = options.home ?? dataHome();
  const limit = Math.max(1, Math.min(200, options.limit ?? 80));
  const projectKey = options.projectPath ? securityProjectKey(options.projectPath) : null;
  if (options.projectOnly && !options.projectPath) throw new Error('Project-only replay requires a bound project.');
  const receiptProjectId = options.projectOnly ? createHash('sha256').update(realpathSync(options.projectPath!)).digest('hex').slice(0, 24) : undefined;
  const sessionFilter = options.sessionId?.trim() || null;
  const sinceIso = options.sinceIso?.trim() || null;

  const events: FlightRecorderEvent[] = [];

  for (const h of options.projectOnly ? [] : recentHookActivity(limit, home)) {
    if (sessionFilter && h.sessionHash !== sessionFilter) continue;
    events.push({
      timestamp: h.invokedAt,
      source: 'hook',
      harness: 'hook',
      action: 'prompt-hook',
      outcome: h.error ? 'error' : 'ok',
      summary: redactSecretsInText(h.error ?? `Selected ${h.selected.length}, delivered ${h.delivered.length} skill(s); est. ${h.estimatedTokens} tokens`),
      ...(h.sessionHash ? { sessionId: h.sessionHash } : {})
    });
  }

  for (const t of options.projectOnly ? [] : recentSkillToolTraces(limit, home)) {
    if (sessionFilter && t.runId !== sessionFilter) continue;
    events.push({
      timestamp: t.occurredAt,
      source: 'skill-tool',
      harness: t.harness,
      action: t.tool,
      outcome: t.success ? 'ok' : 'error',
      summary: redactSecretsInText(`${t.event ?? t.tool}${t.skillIds.length ? ` (${t.skillIds.join(', ')})` : ''}, budget ${t.budgetUsedTokens}/${t.budgetLimitTokens}`),
      sessionId: t.runId
    });
  }

  for (const r of listCompletedSkillReceipts({ home, ...(sinceIso ? { sinceIso } : {}), ...(receiptProjectId ? { projectId: receiptProjectId } : {}), limit })) {
    if (sessionFilter && r.sessionId !== sessionFilter) continue;
    events.push({
      timestamp: r.completedAt,
      source: 'receipt',
      harness: 'mcp',
      action: `receipt:${r.kind}`,
      outcome: 'verified',
      summary: `Completed SHA-verified ${r.kind} read for ${r.skillName} (${r.sha256.slice(0, 12)})`,
      sessionId: r.sessionId
    });
  }

  for (const a of listAuditEvents({ ...(options.projectPath ? { projectPath: options.projectPath } : {}), limit, home })) {
    if (sessionFilter) continue;
    events.push({
      timestamp: a.timestamp,
      source: 'audit',
      harness: a.harness,
      action: `${a.category}:${a.action}`,
      outcome: a.decision,
      summary: redactSecretsInText(a.reason)
    });
  }

  for (const v of listVerifications({ ...(options.projectPath ? { projectPath: options.projectPath } : {}), limit, home })) {
    if (sessionFilter) continue;
    events.push({
      timestamp: v.recordedAt,
      source: 'verification',
      harness: v.harness,
      action: `verify:${v.checkName}`,
      outcome: v.passed ? 'pass' : 'fail',
      summary: redactSecretsInText(`${v.command}${v.gitSha ? ` @ ${v.gitSha}` : ''}${v.summary ? ` - ${v.summary}` : ''}`)
    });
  }

  for (const c of listCheckpoints({ ...(options.projectPath ? { projectPath: options.projectPath } : {}), limit: Math.min(limit, 25), home })) {
    if (sessionFilter) continue;
    events.push({
      timestamp: c.createdAt,
      source: 'checkpoint',
      harness: c.sourceHarness,
      action: 'checkpoint',
      outcome: 'saved',
      summary: redactSecretsInText(`${c.summary} -> next: ${c.nextAction}`)
    });
  }

  const filtered = sinceIso ? events.filter(e => e.timestamp >= sinceIso) : events;
  filtered.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const bounded = filtered.slice(-limit);

  const countsBySource: Record<FlightEventSource, number> = {
    hook: 0,
    'skill-tool': 0,
    receipt: 0,
    audit: 0,
    verification: 0,
    checkpoint: 0
  };
  for (const ev of bounded) countsBySource[ev.source]++;

  return {
    schemaVersion: 1,
    projectKey,
    sessionId: sessionFilter,
    totalEvents: bounded.length,
    countsBySource,
    events: bounded,
    ...(options.projectOnly ? { coverage: { scope: 'project', unattributedHooks: 'omitted', unattributedSkillTools: 'omitted' } as const } : {})
  };
}
