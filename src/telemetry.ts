import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promptBudgetReport } from './companion.js';
import { listAuditEvents } from './security_guard.js';
import { dataHome, estimateTokens, recentHookActivity, recentSkillToolTraces } from './store.js';

export type TelemetrySummary = {
  schemaVersion: 1;
  generatedAt: string;
  toolCalls: {
    totalRecorded: number;
    successCount: number;
    failureCount: number;
    totalBudgetTokensUsed: number;
    byTool: Record<string, number>;
    byHarness: Record<string, number>;
  };
  hookDeliveries: {
    totalRecorded: number;
    totalTokensInjected: number;
    deliveredInstructions: number;
    deliveredDiscovery: number;
    avgLatencyMs: number;
  };
  guardrails: {
    totalAuditEvents: number;
    preToolDenied: number;
    preToolAsked: number;
    stopGateBlocked: number;
    driftDetected: number;
    policyChanges: number;
  };
  tokenSavings: {
    onDemandSkillTokensSavedPerTurn: number;
    lazyMcpProxySchemaTokensCached: number;
    estimatedCumulativeTokensSaved: number;
    anyHarnessOverBudget: boolean;
  };
};

function cachedProxySchemaTokens(home: string): number {
  const path = join(home, 'mcp-proxy-cache.json');
  if (!existsSync(path)) return 0;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { servers?: Record<string, { tools?: unknown[] }> };
    if (!parsed.servers || typeof parsed.servers !== 'object') return 0;
    let total = 0;
    for (const entry of Object.values(parsed.servers)) {
      if (Array.isArray(entry.tools)) total += estimateTokens(JSON.stringify(entry.tools));
    }
    return total;
  } catch {
    return 0;
  }
}

/**
 * Aggregates live local token, hook, tool-trace, and guardrail telemetry across all harnesses
 * without ever reading or emitting raw prompts, secrets, or private host paths.
 */
export function buildTelemetrySummary(options: {
  projectPath?: string;
  homeDir?: string;
  home?: string;
} = {}): TelemetrySummary {
  const home = options.home ?? dataHome();
  const traces = recentSkillToolTraces(500, home);
  const hooks = recentHookActivity(500, home);
  const audit = listAuditEvents({ limit: 200, home });
  const budget = promptBudgetReport({
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.projectPath ? { projectPath: options.projectPath } : {}),
    home
  });

  const byTool: Record<string, number> = {};
  const byHarnessTool: Record<string, number> = {};
  let successCount = 0;
  let failureCount = 0;
  let totalBudgetTokensUsed = 0;
  for (const t of traces) {
    byTool[t.tool] = (byTool[t.tool] ?? 0) + 1;
    byHarnessTool[t.harness] = (byHarnessTool[t.harness] ?? 0) + 1;
    if (t.success) successCount++; else failureCount++;
    totalBudgetTokensUsed += t.budgetUsedTokens;
  }

  let totalTokensInjected = 0;
  let deliveredInstructions = 0;
  let deliveredDiscovery = 0;
  let totalLatencyMs = 0;
  for (const h of hooks) {
    totalTokensInjected += h.estimatedTokens;
    totalLatencyMs += h.latencyMs;
    for (const d of h.delivered) {
      if (d.mode === 'instructions') deliveredInstructions++;
      else deliveredDiscovery++;
    }
  }

  let preToolDenied = 0;
  let preToolAsked = 0;
  let stopGateBlocked = 0;
  let driftDetected = 0;
  let policyChanges = 0;
  for (const ev of audit) {
    if (ev.category === 'pre-tool' && ev.decision === 'deny') preToolDenied++;
    else if (ev.category === 'pre-tool' && ev.decision === 'ask') preToolAsked++;
    else if (ev.category === 'stop-gate' && ev.decision === 'block') stopGateBlocked++;
    else if (ev.category === 'drift' && ev.decision === 'drift') driftDetected++;
    else if (ev.category === 'policy') policyChanges++;
  }

  const proxySchemaTokens = cachedProxySchemaTokens(home);
  const turnsObserved = Math.max(1, hooks.length + Math.ceil(traces.length / 3));
  const perTurnSaved = budget.centralLibrary.onDemandSavedTokens;
  const estimatedCumulativeTokensSaved = (perTurnSaved + proxySchemaTokens) * turnsObserved;

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    toolCalls: {
      totalRecorded: traces.length,
      successCount,
      failureCount,
      totalBudgetTokensUsed,
      byTool,
      byHarness: byHarnessTool
    },
    hookDeliveries: {
      totalRecorded: hooks.length,
      totalTokensInjected,
      deliveredInstructions,
      deliveredDiscovery,
      avgLatencyMs: hooks.length ? Math.round((totalLatencyMs / hooks.length) * 100) / 100 : 0
    },
    guardrails: {
      totalAuditEvents: audit.length,
      preToolDenied,
      preToolAsked,
      stopGateBlocked,
      driftDetected,
      policyChanges
    },
    tokenSavings: {
      onDemandSkillTokensSavedPerTurn: perTurnSaved,
      lazyMcpProxySchemaTokensCached: proxySchemaTokens,
      estimatedCumulativeTokensSaved,
      anyHarnessOverBudget: budget.anyOverBudget
    }
  };
}
