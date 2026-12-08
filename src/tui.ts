import { companionStatus, promptBudgetReport } from './companion.js';
import { buildSessionReplay } from './flight_recorder.js';
import { checkGoalAndVerificationGate, listGoals } from './goals.js';
import { checkNativeDrift, getProjectSecurityPolicy, listAuditEvents } from './security_guard.js';
import { dataHome, readRegistry } from './store.js';
import { buildTelemetrySummary } from './telemetry.js';

export type TuiTab = 1 | 2 | 3 | 4;

function style(text: string, code: string, color: boolean): string {
  return color ? `\u001b[${code}m${text}\u001b[0m` : text;
}

function fit(text: string, width: number): string {
  const clean = text.replace(/[\r\n\t]+/g, ' ');
  return clean.length > width ? `${clean.slice(0, Math.max(1, width - 1))}…` : clean;
}

/**
 * Renders a zero-dependency ANSI terminal dashboard frame for SSH/headless environments.
 */
export function renderTuiSnapshot(options: {
  tab?: TuiTab;
  projectPath?: string;
  width?: number;
  noColor?: boolean;
  home?: string;
} = {}): string {
  const tab: TuiTab = options.tab ?? 1;
  const projectPath = options.projectPath ?? process.cwd();
  const home = options.home ?? dataHome();
  const width = Math.max(40, Math.min(140, options.width ?? (process.stdout.columns || 88)));
  const color = !(options.noColor ?? Boolean(process.env.NO_COLOR));
  const hr = '-'.repeat(width);

  const tabs = [
    [1, '1:Overview'],
    [2, '2:Skills'],
    [3, '3:Goals&Audit'],
    [4, '4:Replay']
  ] as const;
  const tabBar = tabs.map(([n, label]) => (n === tab ? style(`[${label}]`, '1;33', color) : style(` ${label} `, '2', color))).join(' ');

  const lines: string[] = [
    style(fit('Skill-Manager Companion TUI (keys: 1-4 tabs, r refresh, q quit)', width), '1', color),
    tabBar,
    hr
  ];

  if (tab === 1) {
    const status = companionStatus({ projectPath, home });
    const anti = status.antiOverload as { totalTrustedAssets: number; servedOnDemandViaCompanion: number };
    const tel = buildTelemetrySummary({ projectPath, home });
    const drift = checkNativeDrift(home);
    const budget = promptBudgetReport({ projectPath, home });
    lines.push(style('Overview & Telemetry', '1', color));
    lines.push(fit(`Trusted Assets: ${anti.totalTrustedAssets} (${anti.servedOnDemandViaCompanion} served on-demand)`, width));
    lines.push(fit(`Est. Tokens Saved: ${tel.tokenSavings.estimatedCumulativeTokensSaved} (${tel.tokenSavings.onDemandSkillTokensSavedPerTurn}/turn)`, width));
    lines.push(fit(`Observed Harness Usage: ${tel.harnessUsage.totalInputTokens + tel.harnessUsage.totalOutputTokens} tokens (~$${tel.harnessUsage.estimatedCostUsd.toFixed(4)} est.)`, width));
    lines.push(fit(`Guardrails: ${tel.guardrails.preToolDenied} denied, ${tel.guardrails.preToolAsked} asked, ${tel.guardrails.stopGateBlocked} stop-gate blocks`, width));
    lines.push(fit(`Native Drift: ${drift.ok ? `CLEAN (${drift.checkedFiles} files)` : `${drift.driftedCount} DRIFTED, ${drift.missingCount} MISSING`}`, width));
    lines.push('');
    lines.push(style('Harness Prompt Budgets', '1', color));
    for (const h of budget.harnesses.slice(0, 9)) {
      lines.push(fit(`  ${h.harness.padEnd(13)} files=${String(h.nativeFiles).padEnd(4)} estTokens=${String(h.estimatedPromptTokens).padEnd(6)} ${h.overBudget ? 'OVER' : 'OK'}`, width));
    }
  } else if (tab === 2) {
    const reg = readRegistry(home);
    lines.push(style(`Central Library (${reg.skills.length} skills, ${reg.capabilities.length} capabilities)`, '1', color));
    for (const s of reg.skills.slice(0, 20)) {
      lines.push(fit(`  ${s.runtimeTrust.padEnd(11)} ${s.name.padEnd(28)} ${s.sha256.slice(0, 12)}  ${s.description}`, width));
    }
    if (!reg.skills.length) lines.push('  No skills imported yet.');
  } else if (tab === 3) {
    const policy = getProjectSecurityPolicy(projectPath, home);
    const gate = checkGoalAndVerificationGate(projectPath, home);
    const goals = listGoals({ projectPath, home });
    const audits = listAuditEvents({ projectPath, limit: 12, home });
    lines.push(style(`Policy: ${policy.profile.toUpperCase()} | Completion Gate: ${gate.allowed ? 'PASS' : 'BLOCKED'}`, '1', color));
    if (!gate.allowed) lines.push(fit(`  Blockers: ${gate.reasons.join('; ')}`, width));
    lines.push('');
    lines.push(style(`Goals (${goals.length})`, '1', color));
    for (const g of goals.slice(0, 8)) {
      lines.push(fit(`  [${g.status}] ${g.title} (checks: ${g.requiredChecks.join(',') || 'none'})`, width));
    }
    lines.push('');
    lines.push(style(`Recent Audits (${audits.length})`, '1', color));
    for (const a of audits.slice(0, 8)) {
      lines.push(fit(`  ${a.timestamp.slice(11, 19)} ${a.harness.padEnd(11)} ${a.decision.padEnd(6)} ${a.reason}`, width));
    }
  } else {
    const rep = buildSessionReplay({ projectPath, limit: 20, home });
    lines.push(style(`Session Flight Recorder (${rep.totalEvents} events)`, '1', color));
    for (const ev of rep.events.slice(-18)) {
      lines.push(fit(`  ${ev.timestamp.slice(11, 19)} [${ev.source.padEnd(12)}] ${ev.action.padEnd(18)} ${ev.outcome.padEnd(8)} ${ev.summary}`, width));
    }
    if (!rep.events.length) lines.push('  No flight recorder events recorded yet.');
  }

  lines.push(hr);
  return `${lines.join('\n')}\n`;
}

/**
 * Starts the interactive keyboard-driven ANSI TUI when connected to a TTY, or prints one
 * snapshot frame when `--snapshot` is passed or stdout is non-TTY.
 */
export async function runInteractiveTui(options: {
  projectPath?: string;
  snapshot?: boolean;
  tab?: TuiTab;
  home?: string;
} = {}): Promise<void> {
  if (options.snapshot || !process.stdin.isTTY || !process.stdout.isTTY) {
    process.stdout.write(renderTuiSnapshot({
      tab: options.tab ?? 1,
      ...(options.projectPath ? { projectPath: options.projectPath } : {}),
      ...(options.home ? { home: options.home } : {})
    }));
    return;
  }

  let currentTab: TuiTab = options.tab ?? 1;
  const draw = (): void => {
    process.stdout.write('\u001b[2J\u001b[H');
    process.stdout.write(renderTuiSnapshot({
      tab: currentTab,
      ...(options.projectPath ? { projectPath: options.projectPath } : {}),
      ...(options.home ? { home: options.home } : {})
    }));
  };

  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding('utf8');
  draw();

  await new Promise<void>(resolveDone => {
    const cleanup = (): void => {
      try { process.stdin.setRawMode(false); } catch { /* ignore */ }
      process.stdin.pause();
      process.stdin.off('data', onKey);
      resolveDone();
    };
    const onKey = (chunk: string): void => {
      if (chunk === 'q' || chunk === 'Q' || chunk === '\u0003') { cleanup(); return; }
      if (chunk === '1' || chunk === '2' || chunk === '3' || chunk === '4') { currentTab = Number(chunk) as TuiTab; draw(); return; }
      if (chunk === 'r' || chunk === 'R') { draw(); }
    };
    process.stdin.on('data', onKey);
  });
}
