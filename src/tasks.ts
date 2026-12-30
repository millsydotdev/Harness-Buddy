import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { dataHome } from './store.js';

export type TaskStatus = 'pending' | 'in_progress' | 'done' | 'blocked' | 'skipped';
export type TaskPriority = 'low' | 'normal' | 'high';

export type TrackedTask = {
  id: string;
  projectKey: string;
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  required: boolean;
  sourceHarness: string;
  sourceTool: string;
  acceptanceCheck?: string;
  createdAt: string;
  updatedAt: string;
};

export type TaskGatePolicy = {
  projectKey: string;
  enforceGate: boolean;
  updatedAt: string;
};

const secretPattern = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b|(?:password|api[_-]?key|access[_-]?token|secret|authorization)\s*[:=]\s*\S{8,}/i;

const validStatuses = new Set<TaskStatus>(['pending', 'in_progress', 'done', 'blocked', 'skipped']);
const validPriorities = new Set<TaskPriority>(['low', 'normal', 'high']);

function dbFor(home: string): DatabaseSync {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(home, 'tasks.sqlite'), { timeout: 5000 });
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      project_key TEXT NOT NULL,
      title TEXT NOT NULL,
      normalized_title TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','in_progress','done','blocked','skipped')),
      priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high')),
      required INTEGER NOT NULL DEFAULT 1,
      source_harness TEXT NOT NULL DEFAULT 'cli',
      source_tool TEXT NOT NULL DEFAULT 'cli',
      acceptance_check TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_key, status);
    CREATE TABLE IF NOT EXISTS task_policy (
      project_key TEXT PRIMARY KEY,
      enforce_gate INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
  `);
  return db;
}

function readDbFor(home: string): DatabaseSync | undefined {
  const path = join(home, 'tasks.sqlite');
  // Match the existing writer-side busy policy from connection open onward.
  // Concurrent MCP readers may briefly contend on WAL read/recovery locks.
  // A persistent or unrelated error still propagates; never synthesize an
  // empty task list or a permissive gate when a database is locked.
  return existsSync(path) ? new DatabaseSync(path, { readOnly: true, timeout: 5000 }) : undefined;
}

export function taskProjectKey(projectPath: string): string {
  const target = resolve(projectPath);
  return createHash('sha256').update(existsSync(target) ? realpathSync(target) : target).digest('hex');
}

function normalizeTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizeStatus(raw: unknown): TaskStatus {
  const value = String(raw ?? 'pending').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (value === 'completed' || value === 'complete' || value === 'finished' || value === 'done') return 'done';
  if (value === 'in_progress' || value === 'active' || value === 'working' || value === 'running') return 'in_progress';
  if (value === 'blocked' || value === 'failed' || value === 'error') return 'blocked';
  if (value === 'skipped' || value === 'cancelled' || value === 'canceled') return 'skipped';
  return 'pending';
}

function normalizePriority(raw: unknown): TaskPriority {
  const value = String(raw ?? 'normal').trim().toLowerCase();
  if (value === 'high' || value === 'p0' || value === 'p1' || value === 'critical') return 'high';
  if (value === 'low' || value === 'p3') return 'low';
  return 'normal';
}

function assertCleanTaskText(title: string, acceptanceCheck?: string): void {
  if (!title.trim() || title.trim().length > 240) throw new Error('Task title must be 1–240 characters.');
  if (acceptanceCheck && acceptanceCheck.length > 500) throw new Error('Task acceptance check must be <= 500 characters.');
  if (secretPattern.test(`${title}\n${acceptanceCheck ?? ''}`)) {
    throw new Error('Task text appears to contain a credential; refusing to store.');
  }
}

type TaskRow = {
  id: string;
  project_key: string;
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  required: number;
  source_harness: string;
  source_tool: string;
  acceptance_check: string | null;
  created_at: string;
  updated_at: string;
};

function rowToTask(row: TaskRow): TrackedTask {
  return {
    id: row.id,
    projectKey: row.project_key,
    title: row.title,
    status: row.status,
    priority: row.priority,
    required: row.required !== 0,
    sourceHarness: row.source_harness,
    sourceTool: row.source_tool,
    ...(row.acceptance_check ? { acceptanceCheck: row.acceptance_check } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function addTask(input: {
  projectPath: string;
  title: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  required?: boolean;
  sourceHarness?: string;
  sourceTool?: string;
  acceptanceCheck?: string;
  home?: string;
}): TrackedTask {
  assertCleanTaskText(input.title, input.acceptanceCheck);
  const status = input.status ?? 'pending';
  const priority = input.priority ?? 'normal';
  if (!validStatuses.has(status)) throw new Error(`Invalid task status: ${status}`);
  if (!validPriorities.has(priority)) throw new Error(`Invalid task priority: ${priority}`);
  const pKey = taskProjectKey(input.projectPath);
  const now = new Date().toISOString();
  const id = `task--${randomUUID().slice(0, 12)}`;
  const db = dbFor(input.home ?? dataHome());
  try {
    db.prepare(`
      INSERT INTO tasks (id, project_key, title, normalized_title, status, priority, required, source_harness, source_tool, acceptance_check, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, pKey, input.title.trim(), normalizeTitle(input.title), status, priority,
      input.required === false ? 0 : 1,
      (input.sourceHarness ?? 'cli').slice(0, 32),
      (input.sourceTool ?? 'cli').slice(0, 48),
      input.acceptanceCheck?.trim() ?? null,
      now, now
    );
    const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow;
    return rowToTask(row);
  } finally {
    db.close();
  }
}

export function updateTask(input: {
  id: string;
  projectKey?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  required?: boolean;
  acceptanceCheck?: string;
  home?: string;
}): TrackedTask {
  if (input.status !== undefined && !validStatuses.has(input.status)) throw new Error(`Invalid task status: ${input.status}`);
  if (input.priority !== undefined && !validPriorities.has(input.priority)) throw new Error(`Invalid task priority: ${input.priority}`);
  if (input.acceptanceCheck !== undefined) assertCleanTaskText('ok', input.acceptanceCheck);
  const db = dbFor(input.home ?? dataHome());
  try {
    const scopeSql=input.projectKey===undefined?'':' AND project_key = ?';
    const scopeArgs=input.projectKey===undefined?[]:[input.projectKey];
    const existing = db.prepare(`SELECT * FROM tasks WHERE id = ?${scopeSql}`).get(input.id,...scopeArgs) as TaskRow | undefined;
    if (!existing) throw new Error(`Unknown task ID: ${input.id}`);
    const now = new Date().toISOString();
    const changed=db.prepare(`UPDATE tasks SET status = ?, priority = ?, required = ?, acceptance_check = ?, updated_at = ? WHERE id = ?${scopeSql}`).run(
      input.status ?? existing.status,
      input.priority ?? existing.priority,
      input.required === undefined ? existing.required : (input.required ? 1 : 0),
      input.acceptanceCheck === undefined ? existing.acceptance_check : input.acceptanceCheck.trim(),
      now,
      input.id,
      ...scopeArgs
    );
    if(Number(changed.changes)!==1)throw new Error(`Unknown task ID: ${input.id}`);
    return rowToTask(db.prepare(`SELECT * FROM tasks WHERE id = ?${scopeSql}`).get(input.id,...scopeArgs) as TaskRow);
  } finally {
    db.close();
  }
}

export function deleteTask(id: string, home = dataHome()): boolean {
  const db = dbFor(home);
  try { return Number(db.prepare('DELETE FROM tasks WHERE id = ?').run(id).changes) > 0; }
  finally { db.close(); }
}

export function listTasks(options: { projectPath: string; status?: TaskStatus; limit?: number; home?: string }): TrackedTask[] {
  const db = readDbFor(options.home ?? dataHome());
  if (!db) return [];
  try {
    const pKey = taskProjectKey(options.projectPath);
    const limit = Math.max(1, Math.min(200, options.limit ?? 100));
    const rows = options.status
      ? db.prepare('SELECT * FROM tasks WHERE project_key = ? AND status = ? ORDER BY updated_at DESC LIMIT ?').all(pKey, options.status, limit) as TaskRow[]
      : db.prepare('SELECT * FROM tasks WHERE project_key = ? ORDER BY updated_at DESC LIMIT ?').all(pKey, limit) as TaskRow[];
    return rows.map(rowToTask);
  } finally {
    db.close();
  }
}

export function setTaskGatePolicy(projectPath: string, enforceGate: boolean, home = dataHome()): TaskGatePolicy {
  const pKey = taskProjectKey(projectPath);
  const updatedAt = new Date().toISOString();
  const db = dbFor(home);
  try {
    db.prepare('INSERT INTO task_policy (project_key, enforce_gate, updated_at) VALUES (?, ?, ?) ON CONFLICT(project_key) DO UPDATE SET enforce_gate=excluded.enforce_gate, updated_at=excluded.updated_at')
      .run(pKey, enforceGate ? 1 : 0, updatedAt);
    return { projectKey: pKey, enforceGate, updatedAt };
  } finally {
    db.close();
  }
}

export function getTaskGatePolicy(projectPath: string, home = dataHome()): TaskGatePolicy {
  const pKey = taskProjectKey(projectPath);
  const db = readDbFor(home);
  if (!db) return { projectKey: pKey, enforceGate: false, updatedAt: new Date(0).toISOString() };
  try {
    const row = db.prepare('SELECT project_key, enforce_gate, updated_at FROM task_policy WHERE project_key = ?').get(pKey) as { project_key: string; enforce_gate: number; updated_at: string } | undefined;
    return row ? { projectKey: row.project_key, enforceGate: row.enforce_gate !== 0, updatedAt: row.updated_at } : { projectKey: pKey, enforceGate: false, updatedAt: new Date(0).toISOString() };
  } finally {
    db.close();
  }
}

export function checkTaskCompletionGate(projectPath: string, home = dataHome()): {
  projectKey: string;
  enforceGate: boolean;
  allowed: boolean;
  totalTasks: number;
  openRequiredCount: number;
  openInProgressCount: number;
  blockingTasks: { id: string; title: string; status: TaskStatus; sourceHarness: string }[];
} {
  const policy = getTaskGatePolicy(projectPath, home);
  const all = listTasks({ projectPath, home });
  const blocking = all.filter(t => (t.required && (t.status === 'pending' || t.status === 'in_progress')) || t.status === 'in_progress');
  const openRequiredCount = all.filter(t => t.required && (t.status === 'pending' || t.status === 'in_progress')).length;
  const openInProgressCount = all.filter(t => t.status === 'in_progress').length;
  return {
    projectKey: policy.projectKey,
    enforceGate: policy.enforceGate,
    allowed: !policy.enforceGate || blocking.length === 0,
    totalTasks: all.length,
    openRequiredCount,
    openInProgressCount,
    blockingTasks: blocking.slice(0, 10).map(t => ({ id: t.id, title: t.title, status: t.status, sourceHarness: t.sourceHarness }))
  };
}

const nativeTodoToolNames = new Set(['update_steps', 'todowrite', 'todo_write', 'write_todos', 'taskcreate', 'task_create', 'taskupdate', 'task_update']);

/**
 * Intercepts native todo/task tool calls from Antigravity (`update_steps`), Claude (`TodoWrite`,
 * `TaskCreate`, `TaskUpdate`), Gemini (`write_todos`), or OpenCode (`todowrite`) via PostToolUse /
 * AfterTool lifecycle hooks and syncs them into the Companion's shared project task store.
 */
export function syncNativeTodoToolEvent(
  payload: {
    toolCall?: { name?: unknown; args?: unknown };
    tool_name?: unknown;
    tool_input?: unknown;
    cwd?: unknown;
    error?: unknown;
  },
  harness: string,
  home = dataHome()
): { synced: number; tool?: string; projectKey?: string } {
  if (typeof payload.error === 'string' && payload.error.trim()) return { synced: 0 };
  const rawName = typeof payload.toolCall?.name === 'string'
    ? payload.toolCall.name
    : typeof payload.tool_name === 'string'
      ? payload.tool_name
      : '';
  const normalizedName = rawName.toLowerCase().replace(/[^a-z_]/g, '');
  if (!nativeTodoToolNames.has(normalizedName)) return { synced: 0 };

  const args = (payload.toolCall?.args && typeof payload.toolCall.args === 'object' ? payload.toolCall.args : payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {}) as Record<string, unknown>;
  const cwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd : process.cwd();
  const pKey = taskProjectKey(cwd);

  const items: { title: string; status: TaskStatus; priority: TaskPriority }[] = [];
  if (Array.isArray(args.steps)) {
    for (const s of args.steps) {
      if (!s || typeof s !== 'object') continue;
      const row = s as Record<string, unknown>;
      if (typeof row.title === 'string' && row.title.trim()) {
        items.push({ title: row.title.trim(), status: normalizeStatus(row.status), priority: 'normal' });
      }
    }
  } else if (Array.isArray(args.todos)) {
    for (const t of args.todos) {
      if (!t || typeof t !== 'object') continue;
      const row = t as Record<string, unknown>;
      const title = typeof row.content === 'string' ? row.content : typeof row.description === 'string' ? row.description : typeof row.title === 'string' ? row.title : '';
      if (title.trim()) items.push({ title: title.trim(), status: normalizeStatus(row.status), priority: normalizePriority(row.priority) });
    }
  } else if (typeof args.subject === 'string' || typeof args.title === 'string') {
    const title = (typeof args.subject === 'string' ? args.subject : args.title as string).trim();
    if (title) items.push({ title, status: normalizeStatus(args.status), priority: normalizePriority(args.priority) });
  }

  if (!items.length) return { synced: 0, tool: rawName, projectKey: pKey };
  const db = dbFor(home);
  const now = new Date().toISOString();
  let synced = 0;
  try {
    db.exec('BEGIN IMMEDIATE');
    for (const item of items) {
      if (secretPattern.test(item.title)) continue;
      const norm = normalizeTitle(item.title);
      const existing = db.prepare('SELECT id FROM tasks WHERE project_key = ? AND normalized_title = ?').get(pKey, norm) as { id: string } | undefined;
      if (existing) {
        db.prepare('UPDATE tasks SET status = ?, priority = ?, source_harness = ?, source_tool = ?, updated_at = ? WHERE id = ?')
          .run(item.status, item.priority, harness.slice(0, 32), rawName.slice(0, 48), now, existing.id);
      } else {
        db.prepare(`
          INSERT INTO tasks (id, project_key, title, normalized_title, status, priority, required, source_harness, source_tool, acceptance_check, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, NULL, ?, ?)
        `).run(`task--${randomUUID().slice(0, 12)}`, pKey, item.title.slice(0, 240), norm, item.status, item.priority, harness.slice(0, 32), rawName.slice(0, 48), now, now);
      }
      synced++;
    }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  } finally {
    db.close();
  }
  return { synced, tool: rawName, projectKey: pKey };
}

/**
 * Formats a Stop-hook enforcement response when `enforceGate` is active and tracked required tasks
 * remain incomplete. Respects `continuationActive` and user cancellation to prevent infinite loops.
 */
export function formatStopGateHookOutput(
  harness: 'antigravity' | 'claude',
  payload: { cwd?: unknown; continuationActive?: unknown; stop_hook_active?: unknown; terminationReason?: unknown },
  home = dataHome()
): Record<string, unknown> {
  if (payload.continuationActive === true || payload.stop_hook_active === true) return {};
  if (typeof payload.terminationReason === 'string' && ['USER_CANCELED', 'ERROR', 'MAX_INVOCATIONS', 'MAX_FORCED_INVOCATIONS', 'MAX_TOKEN_BUDGET_EXCEEDED'].includes(payload.terminationReason)) {
    return {};
  }
  const cwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd : process.cwd();
  const gate = checkTaskCompletionGate(cwd, home);
  if (gate.allowed) return {};
  const summary = gate.blockingTasks.map(t => `[${t.status}] ${t.title} (${t.id})`).join('; ');
  const reason = `Companion task gate: ${gate.blockingTasks.length} tracked task(s) remain incomplete: ${summary}. Complete them or explicitly mark them skipped/blocked before finishing.`;
  return harness === 'antigravity'
    ? { decision: 'continue', reason }
    : { decision: 'block', reason };
}
