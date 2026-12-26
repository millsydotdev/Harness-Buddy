import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { listContext } from './context.js';
import { redactSecretsInText } from './native_config.js';
import { getProjectSecurityPolicy, recordAuditEvent } from './security_guard.js';
import { listCompletedSkillReceipts } from './skill_sessions.js';
import { dataHome } from './store.js';
import { checkTaskCompletionGate, listTasks } from './tasks.js';
import { consumeUiQaVerificationReceipt } from './ui_qa.js';

export type GoalStatus = 'active' | 'completed' | 'paused' | 'cancelled';
export type MilestoneStatus = 'pending' | 'in_progress' | 'done' | 'skipped';

export type TrackedGoal = {
  id: string;
  projectKey: string;
  title: string;
  description: string;
  status: GoalStatus;
  requiredChecks: string[];
  requiredSkills: string[];
  enforceGate: boolean;
  createdAt: string;
  updatedAt: string;
  milestones: TrackedMilestone[];
};

export type TrackedMilestone = {
  id: string;
  goalId: string;
  projectKey: string;
  title: string;
  status: MilestoneStatus;
  required: boolean;
  acceptanceCriteria: string | null;
  evidenceSha: string | null;
  createdAt: string;
  updatedAt: string;
};

export type VerificationRecord = {
  id: string;
  projectKey: string;
  checkName: string;
  command: string;
  passed: boolean;
  gitSha: string | null;
  harness: string;
  summary: string | null;
  recordedAt: string;
  uiEvidence?: 'browser' | 'visual';
};

export type GoalVerificationGateResult = {
  projectKey: string;
  enforceGate: boolean;
  allowed: boolean;
  currentGitSha: string | null;
  activeGoalCount: number;
  openRequiredMilestones: { id: string; goalId: string; title: string; status: MilestoneStatus }[];
  missingOrStaleChecks: string[];
  missingRequiredSkills: string[];
  reasons: string[];
};

export type SessionCheckpoint = {
  id: string;
  projectKey: string;
  sourceHarness: string;
  gitSha: string | null;
  summary: string;
  nextAction: string;
  snapshot: {
    activeGoals: { id: string; title: string; openMilestones: number }[];
    openTasksCount: number;
    openTaskTitles: string[];
    latestVerifications: { checkName: string; passed: boolean; gitSha: string | null }[];
    pinnedContextKeys: string[];
  };
  createdAt: string;
};

const goalsDbPath = (home: string): string => join(home, 'goals.sqlite');
const secretPattern = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/;

export function goalProjectKey(projectPath = process.cwd()): string {
  const normalized = resolve(projectPath);
  const physical = existsSync(normalized) ? realpathSync(normalized) : normalized;
  return `proj--${createHash('sha256').update(physical).digest('hex').slice(0, 16)}`;
}

export function currentGitSha(projectPath = process.cwd()): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
      cwd: resolve(projectPath),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000
    }).trim();
    return /^[0-9a-f]{7,40}$/i.test(out) ? out : null;
  } catch {
    return null;
  }
}

function dbFor(home: string): DatabaseSync {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(goalsDbPath(home));
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS goals (
      id TEXT PRIMARY KEY,
      project_key TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL,
      required_checks_json TEXT NOT NULL,
      required_skills_json TEXT NOT NULL,
      enforce_gate INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_goals_project ON goals(project_key, status);
    CREATE TABLE IF NOT EXISTS milestones (
      id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL,
      project_key TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      required INTEGER NOT NULL DEFAULT 1,
      acceptance_criteria TEXT,
      evidence_sha TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_milestones_goal ON milestones(goal_id);
    CREATE TABLE IF NOT EXISTS verifications (
      id TEXT PRIMARY KEY,
      project_key TEXT NOT NULL,
      check_name TEXT NOT NULL,
      command TEXT NOT NULL,
      passed INTEGER NOT NULL,
      git_sha TEXT,
      harness TEXT NOT NULL,
      summary TEXT,
      recorded_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_verifications_project ON verifications(project_key, recorded_at DESC);
    CREATE TABLE IF NOT EXISTS ui_verification_authority (
      verification_id TEXT PRIMARY KEY,
      project_key TEXT NOT NULL,
      check_name TEXT NOT NULL,
      git_sha TEXT,
      coverage TEXT NOT NULL CHECK (coverage IN ('browser', 'visual'))
    );
    CREATE TABLE IF NOT EXISTS checkpoints (
      id TEXT PRIMARY KEY,
      project_key TEXT NOT NULL,
      source_harness TEXT NOT NULL,
      git_sha TEXT,
      summary TEXT NOT NULL,
      next_action TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_checkpoints_project ON checkpoints(project_key, created_at DESC);
  `);
  return db;
}

function readDbFor(home: string): DatabaseSync | null {
  if (!existsSync(goalsDbPath(home))) return null;
  return dbFor(home);
}

function assertCleanText(value: string, label: string, maxLen: number): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${label} cannot be empty.`);
  if (secretPattern.test(trimmed)) throw new Error(`${label} cannot contain raw secrets or private keys.`);
  return trimmed.slice(0, maxLen);
}

type GoalRow = {
  id: string;
  project_key: string;
  title: string;
  description: string;
  status: GoalStatus;
  required_checks_json: string;
  required_skills_json: string;
  enforce_gate: number;
  created_at: string;
  updated_at: string;
};

type MilestoneRow = {
  id: string;
  goal_id: string;
  project_key: string;
  title: string;
  status: MilestoneStatus;
  required: number;
  acceptance_criteria: string | null;
  evidence_sha: string | null;
  created_at: string;
  updated_at: string;
};

function rowToMilestone(r: MilestoneRow): TrackedMilestone {
  return {
    id: r.id,
    goalId: r.goal_id,
    projectKey: r.project_key,
    title: r.title,
    status: r.status,
    required: r.required !== 0,
    acceptanceCriteria: r.acceptance_criteria,
    evidenceSha: r.evidence_sha,
    createdAt: r.created_at,
    updatedAt: r.updated_at
  };
}

function rowToGoal(r: GoalRow, milestones: TrackedMilestone[]): TrackedGoal {
  return {
    id: r.id,
    projectKey: r.project_key,
    title: r.title,
    description: r.description,
    status: r.status,
    requiredChecks: JSON.parse(r.required_checks_json) as string[],
    requiredSkills: JSON.parse(r.required_skills_json) as string[],
    enforceGate: r.enforce_gate !== 0,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    milestones
  };
}

export function createGoal(options: {
  projectPath?: string;
  title: string;
  description?: string;
  requiredChecks?: string[];
  requiredSkills?: string[];
  enforceGate?: boolean;
  home?: string;
}): TrackedGoal {
  const home = options.home ?? dataHome();
  const projectKey = goalProjectKey(options.projectPath);
  const title = assertCleanText(options.title, 'Goal title', 240);
  const description = options.description ? assertCleanText(options.description, 'Goal description', 1500) : '';
  const requiredChecks = [...new Set((options.requiredChecks ?? []).map(c => c.trim().toLowerCase()).filter(Boolean))];
  const requiredSkills = [...new Set((options.requiredSkills ?? []).map(s => s.trim()).filter(Boolean))];
  const enforceGate = options.enforceGate ?? true;
  const id = `goal--${randomUUID().slice(0, 12)}`;
  const now = new Date().toISOString();

  const db = dbFor(home);
  try {
    db.prepare(`
      INSERT INTO goals (id, project_key, title, description, status, required_checks_json, required_skills_json, enforce_gate, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)
    `).run(id, projectKey, title, description, JSON.stringify(requiredChecks), JSON.stringify(requiredSkills), enforceGate ? 1 : 0, now, now);
    return {
      id, projectKey, title, description, status: 'active',
      requiredChecks, requiredSkills, enforceGate,
      createdAt: now, updatedAt: now, milestones: []
    };
  } finally {
    db.close();
  }
}

export function updateGoal(
  id: string,
  patch: { status?: GoalStatus; title?: string; description?: string; requiredChecks?: string[]; enforceGate?: boolean },
  home = dataHome()
): TrackedGoal {
  const db = dbFor(home);
  try {
    const existing = db.prepare('SELECT * FROM goals WHERE id = ?').get(id) as GoalRow | undefined;
    if (!existing) throw new Error(`Unknown goal id: ${id}`);
    const status = patch.status ?? existing.status;
    if (!['active', 'completed', 'paused', 'cancelled'].includes(status)) throw new Error(`Invalid goal status: ${status}`);
    const title = patch.title ? assertCleanText(patch.title, 'Goal title', 240) : existing.title;
    const description = patch.description !== undefined ? (patch.description ? assertCleanText(patch.description, 'Goal description', 1500) : '') : existing.description;
    const requiredChecks = patch.requiredChecks ? [...new Set(patch.requiredChecks.map(c => c.trim().toLowerCase()).filter(Boolean))] : JSON.parse(existing.required_checks_json) as string[];
    const enforceGate = patch.enforceGate ?? (existing.enforce_gate !== 0);
    const updatedAt = new Date().toISOString();
    db.prepare(`
      UPDATE goals SET title = ?, description = ?, status = ?, required_checks_json = ?, enforce_gate = ?, updated_at = ? WHERE id = ?
    `).run(title, description, status, JSON.stringify(requiredChecks), enforceGate ? 1 : 0, updatedAt, id);
    const row = db.prepare('SELECT * FROM goals WHERE id = ?').get(id) as GoalRow;
    const mRows = db.prepare('SELECT * FROM milestones WHERE goal_id = ? ORDER BY created_at ASC').all(id) as MilestoneRow[];
    return rowToGoal(row, mRows.map(rowToMilestone));
  } finally {
    db.close();
  }
}

export function addMilestone(options: {
  goalId: string;
  title: string;
  required?: boolean;
  acceptanceCriteria?: string;
  home?: string;
}): TrackedMilestone {
  const home = options.home ?? dataHome();
  const title = assertCleanText(options.title, 'Milestone title', 240);
  const acceptance = options.acceptanceCriteria ? assertCleanText(options.acceptanceCriteria, 'Acceptance criteria', 400) : null;
  const db = dbFor(home);
  try {
    const goal = db.prepare('SELECT project_key FROM goals WHERE id = ?').get(options.goalId) as { project_key: string } | undefined;
    if (!goal) throw new Error(`Unknown goal id: ${options.goalId}`);
    const id = `ms--${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const required = options.required ?? true;
    db.prepare(`
      INSERT INTO milestones (id, goal_id, project_key, title, status, required, acceptance_criteria, evidence_sha, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'pending', ?, ?, NULL, ?, ?)
    `).run(id, options.goalId, goal.project_key, title, required ? 1 : 0, acceptance, now, now);
    return {
      id, goalId: options.goalId, projectKey: goal.project_key, title,
      status: 'pending', required, acceptanceCriteria: acceptance, evidenceSha: null,
      createdAt: now, updatedAt: now
    };
  } finally {
    db.close();
  }
}

export function updateMilestone(
  id: string,
  patch: { status?: MilestoneStatus; evidenceSha?: string; title?: string; required?: boolean },
  home = dataHome()
): TrackedMilestone {
  const db = dbFor(home);
  try {
    const existing = db.prepare('SELECT * FROM milestones WHERE id = ?').get(id) as MilestoneRow | undefined;
    if (!existing) throw new Error(`Unknown milestone id: ${id}`);
    const status = patch.status ?? existing.status;
    if (!['pending', 'in_progress', 'done', 'skipped'].includes(status)) throw new Error(`Invalid milestone status: ${status}`);
    const title = patch.title ? assertCleanText(patch.title, 'Milestone title', 240) : existing.title;
    const required = patch.required ?? (existing.required !== 0);
    const evidenceSha = patch.evidenceSha !== undefined ? patch.evidenceSha.trim().slice(0, 40) : existing.evidence_sha;
    const updatedAt = new Date().toISOString();
    db.prepare(`
      UPDATE milestones SET title = ?, status = ?, required = ?, evidence_sha = ?, updated_at = ? WHERE id = ?
    `).run(title, status, required ? 1 : 0, evidenceSha, updatedAt, id);
    const row = db.prepare('SELECT * FROM milestones WHERE id = ?').get(id) as MilestoneRow;
    return rowToMilestone(row);
  } finally {
    db.close();
  }
}

export function listGoals(options: { projectPath?: string; status?: GoalStatus; home?: string } = {}): TrackedGoal[] {
  const home = options.home ?? dataHome();
  const db = readDbFor(home);
  if (!db) return [];
  try {
    const pKey = goalProjectKey(options.projectPath);
    const rows = options.status
      ? db.prepare('SELECT * FROM goals WHERE project_key = ? AND status = ? ORDER BY updated_at DESC').all(pKey, options.status) as GoalRow[]
      : db.prepare('SELECT * FROM goals WHERE project_key = ? ORDER BY updated_at DESC').all(pKey) as GoalRow[];
    return rows.map(row => {
      const mRows = db.prepare('SELECT * FROM milestones WHERE goal_id = ? ORDER BY created_at ASC').all(row.id) as MilestoneRow[];
      return rowToGoal(row, mRows.map(rowToMilestone));
    });
  } finally {
    db.close();
  }
}

type VerificationInput = {
  projectPath?: string;
  checkName: string;
  command: string;
  passed: boolean;
  gitSha?: string | null;
  harness?: string;
  summary?: string;
  home?: string;
};

function strictUiCoverage(checkName: string): 'browser' | 'visual' | null {
  return checkName === 'ui-qa-visual' ? 'visual' : checkName === 'ui-qa-browser' ? 'browser' : null;
}

function ordinaryVerificationName(value: string): string {
  const name = assertCleanText(value, 'Check name', 64).toLowerCase();
  if (strictUiCoverage(name)) throw new Error('Reserved UI evidence check; use goal ui-check with the required browser or visual coverage.');
  return name;
}

export function recordVerificationResult(options: VerificationInput): VerificationRecord {
  return insertVerificationResult({ ...options, checkName: ordinaryVerificationName(options.checkName) });
}

/** Only the actual UI check service can mint the single-use in-process
 * receipt. Generic CLI/manual/run callers cannot provide coverage metadata. */
export function recordUiQaVerificationResult(options: VerificationInput, receipt: object): VerificationRecord {
  const authority = consumeUiQaVerificationReceipt(receipt);
  const checkName = assertCleanText(options.checkName, 'Check name', 64).toLowerCase();
  const required = strictUiCoverage(checkName);
  if (!authority || !required || authority.checkName !== checkName ||
      authority.projectKey !== goalProjectKey(options.projectPath) || authority.passed !== options.passed ||
      authority.gitSha !== options.gitSha ||
      (options.passed && (authority.coverage === null || (required === 'visual' && authority.coverage !== 'visual')))) {
    throw new Error('Reserved UI evidence receipt is missing or does not match this verification.');
  }
  return insertVerificationResult({ ...options, checkName }, options.passed ? authority.coverage ?? undefined : undefined);
}

function insertVerificationResult(options: VerificationInput, uiEvidence?: 'browser' | 'visual'): VerificationRecord {
  const home = options.home ?? dataHome();
  const projectKey = goalProjectKey(options.projectPath);
  const checkName = assertCleanText(options.checkName, 'Check name', 64).toLowerCase();
  const command = redactSecretsInText(assertCleanText(options.command, 'Command', 300));
  const gitSha = options.gitSha !== undefined ? options.gitSha : currentGitSha(options.projectPath);
  const harness = (options.harness ?? 'cli').trim().slice(0, 32);
  const summary = options.summary ? redactSecretsInText(options.summary.trim()).slice(0, 400) : null;
  const id = `ver--${randomUUID().slice(0, 12)}`;
  const recordedAt = new Date().toISOString();

  const db = dbFor(home);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`
        INSERT INTO verifications (id, project_key, check_name, command, passed, git_sha, harness, summary, recorded_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, projectKey, checkName, command, options.passed ? 1 : 0, gitSha, harness, summary, recordedAt);
      if (uiEvidence) db.prepare(`INSERT INTO ui_verification_authority
        (verification_id, project_key, check_name, git_sha, coverage) VALUES (?, ?, ?, ?, ?)`)
        .run(id, projectKey, checkName, gitSha, uiEvidence);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return { id, projectKey, checkName, command, passed: options.passed, gitSha, harness, summary, recordedAt, ...(uiEvidence ? { uiEvidence } : {}) };
  } finally {
    db.close();
  }
}

const verificationCommandMatchers: { checkName: string; pattern: RegExp }[] = [
  { checkName: 'typecheck', pattern: /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?typecheck\b|\btsc\b[^\n]*--noEmit\b|\b(?:mypy|pyright)\b/i },
  { checkName: 'lint', pattern: /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?lint\b|\b(?:eslint|biome\s+check|ruff\s+check|flake8|cargo\s+clippy|golangci-lint)\b/i },
  { checkName: 'tests', pattern: /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|\b(?:vitest|jest|pytest|cargo\s+test|go\s+test|dotnet\s+test|rspec|phpunit|ctest|mvn\s+test|gradle\s+test)\b|\bnode\b[^\n]*--test\b/i },
  { checkName: 'build', pattern: /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build\b|\b(?:tsc|cargo\s+build|go\s+build|vite\s+build|next\s+build|esbuild|webpack)\b/i }
];

const shellPostTools = new Set(['run_command', 'bash', 'shell', 'exec_command', 'terminal', 'execute_command', 'run_shell_command']);

/**
 * Automatically detects test/build/lint/typecheck shell invocations from PostToolUse payloads
 * and records SHA-bound verification results into goals.sqlite with zero manual bookkeeping.
 */
export function autoRecordVerificationFromPostTool(
  payload: Record<string, unknown>,
  harness: string,
  home = dataHome()
): { recorded: boolean; record?: VerificationRecord } {
  const toolCall = payload.toolCall && typeof payload.toolCall === 'object' ? payload.toolCall as Record<string, unknown> : undefined;
  const rawName = typeof toolCall?.name === 'string'
    ? toolCall.name
    : typeof payload.tool_name === 'string'
      ? payload.tool_name
      : typeof payload.toolName === 'string'
        ? payload.toolName
        : '';
  const normalizedName = rawName.toLowerCase().replace(/[^a-z_]/g, '');
  if (!shellPostTools.has(normalizedName)) return { recorded: false };

  const args = (toolCall?.args && typeof toolCall.args === 'object'
    ? toolCall.args
    : payload.tool_input && typeof payload.tool_input === 'object'
      ? payload.tool_input
      : payload.args && typeof payload.args === 'object'
        ? payload.args
        : {}) as Record<string, unknown>;
  let command = '';
  for (const key of ['CommandLine', 'command', 'cmd', 'script']) {
    if (typeof args[key] === 'string' && (args[key] as string).trim()) { command = (args[key] as string).trim(); break; }
  }
  if (!command) return { recorded: false };

  const matched = verificationCommandMatchers.find(m => m.pattern.test(command));
  if (!matched) return { recorded: false };

  const resp = (payload.tool_response && typeof payload.tool_response === 'object' ? payload.tool_response
    : payload.toolResponse && typeof payload.toolResponse === 'object' ? payload.toolResponse
      : payload.result && typeof payload.result === 'object' ? payload.result
        : undefined) as Record<string, unknown> | undefined;

  let passed: boolean | undefined;
  for (const candidate of [payload.exitCode, payload.exit_code, resp?.exitCode, resp?.exit_code, resp?.code]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      passed = candidate === 0;
      break;
    }
  }
  if (passed === undefined) {
    if (payload.isError === true || payload.is_error === true || resp?.isError === true || resp?.is_error === true) passed = false;
    else if (payload.isError === false || resp?.isError === false || payload.status === 'success' || resp?.status === 'success') passed = true;
    else return { recorded: false };
  }

  const cwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd : process.cwd();
  const rawOutput = typeof resp?.stdout === 'string' ? resp.stdout : typeof resp?.output === 'string' ? resp.output : typeof payload.output === 'string' ? payload.output : '';
  const summary = `auto-post-tool (${passed ? 'pass' : 'fail'})${rawOutput ? `: ${rawOutput.trim().slice(-200)}` : ''}`;
  const record = recordVerificationResult({
    projectPath: cwd,
    checkName: matched.checkName,
    command,
    passed,
    harness,
    summary,
    home
  });
  return { recorded: true, record };
}

/**
 * Runs one explicit, user-supplied verification command (no shell, bounded time and output) in the project
 * and records the real exit status against the current git HEAD. CLI-only; never exposed through runtime MCP.
 */
export function runVerificationCheck(options: {
  projectPath?: string;
  checkName: string;
  argv: string[];
  timeoutMs?: number;
  harness?: string;
  home?: string;
}): VerificationRecord & { exitCode: number | null; timedOut: boolean; durationMs: number } {
  // Reject reserved names before starting any user-supplied process.
  const checkName = ordinaryVerificationName(options.checkName);
  const [bin, ...args] = options.argv;
  if (!bin || /[\0\r\n]/.test(bin) || options.argv.some(a => /\0/.test(a))) throw new Error('Verification run requires a command, e.g. goal run npm-test -- npm test');
  const cwd = resolve(options.projectPath ?? process.cwd());
  const timeoutMs = Math.max(1000, Math.min(1_800_000, options.timeoutMs ?? 600_000));
  const started = Date.now();
  const proc = spawnSync(bin, args, { cwd, shell: false, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const durationMs = Date.now() - started;
  const timedOut = proc.error !== undefined && (proc.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
  const passed = !proc.error && proc.status === 0;
  const detail = proc.error ? (timedOut ? `timed out after ${timeoutMs}ms` : `could not start: ${(proc.error as NodeJS.ErrnoException).code ?? 'error'}`) : `exit ${proc.status}`;
  const record = recordVerificationResult({
    ...(options.projectPath ? { projectPath: options.projectPath } : {}),
    checkName,
    command: 'user-supplied',
    passed,
    harness: options.harness ?? 'cli-run',
    summary: detail,
    ...(options.home ? { home: options.home } : {})
  });
  return { ...record, exitCode: proc.status, timedOut, durationMs };
}

export function listVerifications(options: { projectPath?: string; limit?: number; home?: string } = {}): VerificationRecord[] {
  const home = options.home ?? dataHome();
  const db = readDbFor(home);
  if (!db) return [];
  try {
    const pKey = goalProjectKey(options.projectPath);
    const limit = Math.max(1, Math.min(100, options.limit ?? 20));
    const rows = db.prepare(`SELECT v.*, a.coverage AS ui_evidence FROM verifications v
      LEFT JOIN ui_verification_authority a ON a.verification_id = v.id AND a.project_key = v.project_key
        AND a.check_name = v.check_name AND a.git_sha IS v.git_sha
      WHERE v.project_key = ? ORDER BY v.recorded_at DESC, v.rowid DESC LIMIT ?`).all(pKey, limit) as {
      id: string;
      project_key: string;
      check_name: string;
      command: string;
      passed: number;
      git_sha: string | null;
      harness: string;
      summary: string | null;
      recorded_at: string;
      ui_evidence: string | null;
    }[];
    return rows.map(r => ({
      id: r.id,
      projectKey: r.project_key,
      checkName: r.check_name,
      command: r.command,
      passed: r.passed !== 0,
      gitSha: r.git_sha,
      harness: r.harness,
      summary: r.summary,
      recordedAt: r.recorded_at,
      ...(r.ui_evidence === 'browser' || r.ui_evidence === 'visual' ? { uiEvidence: r.ui_evidence } : {})
    }));
  } finally {
    db.close();
  }
}

export function checkGoalAndVerificationGate(projectPath = process.cwd(), home = dataHome()): GoalVerificationGateResult {
  const projectKey = goalProjectKey(projectPath);
  const policy = getProjectSecurityPolicy(projectPath, home);
  const activeGoals = listGoals({ projectPath, status: 'active', home });
  const enforcedGoals = activeGoals.filter(g => g.enforceGate);
  const headSha = currentGitSha(projectPath);
  const verifications = listVerifications({ projectPath, limit: 100, home });

  const openRequiredMilestones: { id: string; goalId: string; title: string; status: MilestoneStatus }[] = [];
  const requiredChecks = new Set<string>();
  const requiredSkills = new Set<string>();

  for (const goal of enforcedGoals) {
    for (const ms of goal.milestones) {
      if (ms.required && (ms.status === 'pending' || ms.status === 'in_progress')) {
        openRequiredMilestones.push({ id: ms.id, goalId: goal.id, title: ms.title, status: ms.status });
      }
    }
    for (const chk of goal.requiredChecks) requiredChecks.add(chk);
    for (const sk of goal.requiredSkills) requiredSkills.add(sk);
  }

  const missingOrStaleChecks: string[] = [];
  const latestByCheck = new Map<string, VerificationRecord>();
  for (const v of verifications) {
    if (!latestByCheck.has(v.checkName)) latestByCheck.set(v.checkName, v);
  }

  for (const checkName of requiredChecks) {
    const latest = latestByCheck.get(checkName);
    const requiredUi = strictUiCoverage(checkName);
    const qualifiedUi = !requiredUi || Boolean(latest &&
      (requiredUi === 'visual' ? latest.uiEvidence === 'visual' : latest.uiEvidence === 'browser' || latest.uiEvidence === 'visual') &&
      latest.gitSha === headSha);
    if (!latest || !latest.passed || !qualifiedUi || (headSha && latest.gitSha && latest.gitSha !== headSha)) {
      missingOrStaleChecks.push(checkName);
    }
  }

  if (policy.requireVerification && requiredChecks.size === 0) {
    const anyFreshPass = verifications.some(v => v.passed && (!headSha || !v.gitSha || v.gitSha === headSha));
    if (!anyFreshPass) missingOrStaleChecks.push('any-verification-at-head');
  }

  const missingRequiredSkills: string[] = [];
  if (requiredSkills.size > 0) {
    const receipts = listCompletedSkillReceipts({ home, limit: 200 });
    for (const reqSkill of requiredSkills) {
      const target = reqSkill.toLowerCase();
      const satisfied = receipts.some(r => r.skillId.toLowerCase() === target || r.skillName.toLowerCase() === target);
      if (!satisfied) missingRequiredSkills.push(reqSkill);
    }
  }

  const enforceGate = enforcedGoals.length > 0 || policy.requireVerification;
  const reasons: string[] = [];
  if (openRequiredMilestones.length) {
    reasons.push(`${openRequiredMilestones.length} required milestone(s) remain incomplete: ${openRequiredMilestones.slice(0, 5).map(m => `[${m.status}] ${m.title}`).join('; ')}`);
  }
  if (missingOrStaleChecks.length) {
    reasons.push(`Required verification check(s) missing or stale for current HEAD${headSha ? ` (${headSha})` : ''}: ${missingOrStaleChecks.join(', ')}`);
  }
  if (missingRequiredSkills.length) {
    reasons.push(`Required skill receipt(s) not completed: ${missingRequiredSkills.join(', ')}`);
  }

  return {
    projectKey,
    enforceGate,
    allowed: !enforceGate || reasons.length === 0,
    currentGitSha: headSha,
    activeGoalCount: activeGoals.length,
    openRequiredMilestones: openRequiredMilestones.slice(0, 10),
    missingOrStaleChecks,
    missingRequiredSkills,
    reasons
  };
}

export function saveCheckpoint(options: {
  projectPath?: string;
  summary: string;
  nextAction: string;
  sourceHarness?: string;
  home?: string;
}): SessionCheckpoint {
  const home = options.home ?? dataHome();
  const projectPath = options.projectPath ?? process.cwd();
  const projectKey = goalProjectKey(projectPath);
  const summary = redactSecretsInText(assertCleanText(options.summary, 'Checkpoint summary', 1000));
  const nextAction = redactSecretsInText(assertCleanText(options.nextAction, 'Next action', 500));
  const sourceHarness = (options.sourceHarness ?? 'cli').trim().slice(0, 32);
  const gitSha = currentGitSha(projectPath);

  const activeGoals = listGoals({ projectPath, status: 'active', home });
  const tasks = listTasks({ projectPath, home });
  const openTasks = tasks.filter(t => t.status === 'pending' || t.status === 'in_progress');
  const verifications = listVerifications({ projectPath, limit: 10, home });
  const contextEntries = listContext({ projectPath, scope: 'project', home });
  const pinnedContextKeys = contextEntries.filter(e => e.pinned).map(e => e.title).slice(0, 10);

  const snapshot: SessionCheckpoint['snapshot'] = {
    activeGoals: activeGoals.slice(0, 5).map(g => ({
      id: g.id,
      title: g.title,
      openMilestones: g.milestones.filter(m => m.status === 'pending' || m.status === 'in_progress').length
    })),
    openTasksCount: openTasks.length,
    openTaskTitles: openTasks.slice(0, 8).map(t => t.title),
    latestVerifications: verifications.slice(0, 5).map(v => ({ checkName: v.checkName, passed: v.passed, gitSha: v.gitSha })),
    pinnedContextKeys
  };

  const id = `chk--${randomUUID().slice(0, 12)}`;
  const createdAt = new Date().toISOString();
  const db = dbFor(home);
  try {
    db.prepare(`
      INSERT INTO checkpoints (id, project_key, source_harness, git_sha, summary, next_action, snapshot_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, projectKey, sourceHarness, gitSha, summary, nextAction, JSON.stringify(snapshot), createdAt);
    return { id, projectKey, sourceHarness, gitSha, summary, nextAction, snapshot, createdAt };
  } finally {
    db.close();
  }
}

export function listCheckpoints(options: { projectPath?: string; limit?: number; home?: string } = {}): SessionCheckpoint[] {
  const home = options.home ?? dataHome();
  const db = readDbFor(home);
  if (!db) return [];
  try {
    const pKey = goalProjectKey(options.projectPath);
    const limit = Math.max(1, Math.min(50, options.limit ?? 10));
    const rows = db.prepare('SELECT * FROM checkpoints WHERE project_key = ? ORDER BY created_at DESC LIMIT ?').all(pKey, limit) as {
      id: string;
      project_key: string;
      source_harness: string;
      git_sha: string | null;
      summary: string;
      next_action: string;
      snapshot_json: string;
      created_at: string;
    }[];
    return rows.map(r => ({
      id: r.id,
      projectKey: r.project_key,
      sourceHarness: r.source_harness,
      gitSha: r.git_sha,
      summary: r.summary,
      nextAction: r.next_action,
      snapshot: JSON.parse(r.snapshot_json) as SessionCheckpoint['snapshot'],
      createdAt: r.created_at
    }));
  } finally {
    db.close();
  }
}

export function getLatestCheckpoint(projectPath = process.cwd(), home = dataHome()): SessionCheckpoint | null {
  return listCheckpoints({ projectPath, limit: 1, home })[0] ?? null;
}

/**
 * Unified Stop-gate hook evaluator combining:
 * 1. Tracked tasks completion gate (when task gate or strict project policy is enabled)
 * 2. Active goals & required milestones gate
 * 3. SHA-bound verification/test check gate
 * Respects `continuationActive` / `stop_hook_active` and user/error termination to prevent infinite loops.
 */
export function formatUnifiedStopGateHookOutput(
  harness: 'antigravity' | 'claude',
  payload: { cwd?: unknown; continuationActive?: unknown; stop_hook_active?: unknown; terminationReason?: unknown },
  home = dataHome()
): Record<string, unknown> {
  if (payload.continuationActive === true || payload.stop_hook_active === true) return {};
  if (typeof payload.terminationReason === 'string' && ['USER_CANCELED', 'ERROR', 'MAX_INVOCATIONS', 'MAX_FORCED_INVOCATIONS', 'MAX_TOKEN_BUDGET_EXCEEDED'].includes(payload.terminationReason)) {
    return {};
  }
  const cwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd : process.cwd();
  const policy = getProjectSecurityPolicy(cwd, home);
  const taskGate = checkTaskCompletionGate(cwd, home);
  const goalGate = checkGoalAndVerificationGate(cwd, home);

  const reasons: string[] = [];
  if ((taskGate.enforceGate || policy.enforceTaskGate) && taskGate.blockingTasks.length > 0) {
    const summary = taskGate.blockingTasks.map(t => `[${t.status}] ${t.title} (${t.id})`).join('; ');
    reasons.push(`Tracked tasks incomplete (${taskGate.blockingTasks.length}): ${summary}`);
  }
  if (!goalGate.allowed && goalGate.reasons.length > 0) {
    reasons.push(...goalGate.reasons);
  }
  if (!reasons.length) return {};

  const combinedReason = `Companion enforcement gate: ${reasons.join(' | ')}. Resolve blockers or record passing verification before finishing.`;
  recordAuditEvent({
    projectPath: cwd,
    harness,
    category: 'stop-gate',
    action: 'stop-enforcement',
    decision: 'block',
    reason: combinedReason,
    home
  });
  return harness === 'antigravity'
    ? { decision: 'continue', reason: combinedReason }
    : { decision: 'block', reason: combinedReason };
}
