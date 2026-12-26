import { createHash } from 'node:crypto';
import { listCompletedSkillReceipts } from './skill_sessions.js';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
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
    estimatedCumulativeTokensSaved: null;
    provenance: 'local-context-size-estimate-not-provider-savings';
    anyHarnessOverBudget: boolean;
  };
  harnessUsage: {
    filesScanned: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalCacheReadTokens: number;
    estimatedCostUsd: number;
    byModel: Record<string, { inputTokens: number; outputTokens: number; cacheReadTokens: number; estimatedCostUsd: number }>;
  };
};

// Conservative per-million-token reference pricing (input / output / cache-read USD) for local estimation only.
function estimateModelCostUsd(model: string, input: number, output: number, cacheRead: number): number {
  const m = model.toLowerCase();
  let inRate = 3.0;
  let outRate = 15.0;
  let cacheRate = 0.3;
  if (m.includes('opus')) { inRate = 15.0; outRate = 75.0; cacheRate = 1.5; }
  else if (m.includes('haiku') || m.includes('mini') || m.includes('flash')) { inRate = 0.8; outRate = 4.0; cacheRate = 0.08; }
  else if (m.includes('gpt-5') || m.includes('o3') || m.includes('codex')) { inRate = 2.5; outRate = 10.0; cacheRate = 0.25; }
  else if (m.includes('gemini-2.5-pro') || m.includes('gemini-3')) { inRate = 1.25; outRate = 10.0; cacheRate = 0.125; }
  return Number((((input * inRate) + (output * outRate) + (cacheRead * cacheRate)) / 1_000_000).toFixed(4));
}

function collectLocalHarnessUsage(userHome: string): TelemetrySummary['harnessUsage'] {
  const byModel: TelemetrySummary['harnessUsage']['byModel'] = {};
  let filesScanned = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  const maxFiles = 60;

  const scanDir = (root: string, depth = 0): void => {
    if (depth > 3 || filesScanned >= maxFiles || !existsSync(root)) return;
    let entries;
    try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (filesScanned >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      const full = join(root, entry.name);
      if (entry.isDirectory()) { scanDir(full, depth + 1); continue; }
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      try {
        const st = lstatSync(full);
        if (st.size > 4 * 1024 * 1024) continue;
        filesScanned++;
        const lines = readFileSync(full, 'utf8').split('\n');
        for (const line of lines) {
          if (!line.includes('input_tokens')) continue;
          let obj: Record<string, unknown>;
          try { obj = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
          const msg = (obj.message && typeof obj.message === 'object' ? obj.message : obj) as Record<string, unknown>;
          const usage = (msg.usage && typeof msg.usage === 'object' ? msg.usage : undefined) as Record<string, unknown> | undefined;
          if (!usage) continue;
          const inp = typeof usage.input_tokens === 'number' && Number.isFinite(usage.input_tokens) ? usage.input_tokens : 0;
          const out = typeof usage.output_tokens === 'number' && Number.isFinite(usage.output_tokens) ? usage.output_tokens : 0;
          const cache = typeof usage.cache_read_input_tokens === 'number' && Number.isFinite(usage.cache_read_input_tokens) ? usage.cache_read_input_tokens : 0;
          if (inp === 0 && out === 0 && cache === 0) continue;
          const model = typeof msg.model === 'string' && msg.model.trim() ? msg.model.trim().slice(0, 64) : 'unknown';
          totalInputTokens += inp;
          totalOutputTokens += out;
          totalCacheReadTokens += cache;
          const bucket = byModel[model] ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, estimatedCostUsd: 0 };
          bucket.inputTokens += inp;
          bucket.outputTokens += out;
          bucket.cacheReadTokens += cache;
          bucket.estimatedCostUsd = estimateModelCostUsd(model, bucket.inputTokens, bucket.outputTokens, bucket.cacheReadTokens);
          byModel[model] = bucket;
        }
      } catch { /* skip unreadable session log */ }
    }
  };

  scanDir(join(userHome, '.claude/projects'));
  scanDir(join(userHome, '.codex/sessions'));

  const estimatedCostUsd = Number(Object.values(byModel).reduce((s, b) => s + b.estimatedCostUsd, 0).toFixed(4));
  return { filesScanned, totalInputTokens, totalOutputTokens, totalCacheReadTokens, estimatedCostUsd, byModel };
}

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
  const perTurnSaved = budget.centralLibrary.onDemandSavedTokens;

  const harnessUsage = collectLocalHarnessUsage(options.homeDir ?? process.env.HOME ?? homedir());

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
      estimatedCumulativeTokensSaved: null,
      provenance: 'local-context-size-estimate-not-provider-savings',
      anyHarnessOverBudget: budget.anyOverBudget
    },
    harnessUsage
  };
}

// A project MCP call is not permission to inspect unrelated host session logs
// or report shared-library events as observed project activity. The old owner
// local aggregate remains available through its explicit CLI/Control Center.
export function buildProjectTelemetrySummary(options: { projectPath: string; home?: string }): Record<string, unknown> {
  const home = options.home ?? dataHome();
  const projectPath = realpathSync(options.projectPath);
  const projectId = createHash('sha256').update(projectPath).digest('hex').slice(0, 24);
  const receipts = listCompletedSkillReceipts({ home, projectId, limit: 200 });
  const audit = listAuditEvents({ projectPath, home, limit: 200 });
  const budget = promptBudgetReport({ projectPath, home });
  return {
    schemaVersion: 1, scope: 'project', projectId, generatedAt: new Date().toISOString(),
    coverage: { completedReceipts: 'last-up-to-200', audit: 'last-up-to-200', providerUsage: 'unavailable-not-project-attributed', hookDeliveries: 'unavailable-not-project-attributed', toolCalls: 'unavailable-not-project-attributed' },
    completedReceipts: { observed: receipts.length, limitReached: receipts.length === 200 },
    toolCalls: null, hookDeliveries: null, harnessUsage: null,
    guardrails: { totalAuditEvents: audit.length, limitReached: audit.length === 200,
      preToolDenied: audit.filter(ev => ev.category === 'pre-tool' && ev.decision === 'deny').length,
      preToolAsked: audit.filter(ev => ev.category === 'pre-tool' && ev.decision === 'ask').length,
      stopGateBlocked: audit.filter(ev => ev.category === 'stop-gate' && ev.decision === 'block').length,
      driftDetected: audit.filter(ev => ev.category === 'drift' && ev.decision === 'drift').length,
      policyChanges: audit.filter(ev => ev.category === 'policy').length },
    tokenSavings: { onDemandSkillTokensSavedPerTurn: budget.centralLibrary.onDemandSavedTokens, estimatedCumulativeTokensSaved: null,
      provenance: 'local-context-size-estimate-not-provider-savings', anyHarnessOverBudget: budget.anyOverBudget }
  };
}
