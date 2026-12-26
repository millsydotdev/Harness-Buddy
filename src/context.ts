import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { dataHome } from './store.js';
import { checkTaskCompletionGate, listTasks } from './tasks.js';
import { listMemories } from './memory.js';

export type ContextScope = 'global' | 'project';
export type ContextKind = 'architecture' | 'convention' | 'goal' | 'doc-ref' | 'handoff' | 'constraint';

export type ContextEntry = {
  id: string;
  scope: ContextScope;
  projectKey?: string;
  kind: ContextKind;
  title: string;
  body: string;
  pinned: boolean;
  enabled: boolean;
  sourceHarness: string;
  createdAt: string;
  updatedAt: string;
};

const validKinds = new Set<ContextKind>(['architecture', 'convention', 'goal', 'doc-ref', 'handoff', 'constraint']);
const secretPattern = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b|(?:password|api[_-]?key|access[_-]?token|secret|authorization)\s*[:=]\s*\S{8,}/i;
const rawTranscript = /<(?:USER_REQUEST|SYSTEM_MESSAGE|conversation_transcript)>|(?:^|\n)\s*(?:User|Human)\s*:[\s\S]{10,}\n\s*(?:Assistant|AI|Model)\s*:/i;

function dbFor(home: string): DatabaseSync {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(home, 'context.sqlite'), { timeout: 5000 });
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS context_items (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL CHECK(scope IN ('global','project')),
      project_key TEXT,
      kind TEXT NOT NULL CHECK(kind IN ('architecture','convention','goal','doc-ref','handoff','constraint')),
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      source_harness TEXT NOT NULL DEFAULT 'cli',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS context_search USING fts5(id UNINDEXED, title, body, tokenize="unicode61 remove_diacritics 2");
  `);
  return db;
}

function readDbFor(home: string): DatabaseSync | undefined {
  const path = join(home, 'context.sqlite');
  // Concurrent MCP workers can open the same WAL while another connection
  // establishes its read mark/recovery lock. Match the existing writer-side
  // five-second SQLite busy policy; never retry non-busy errors or return a
  // synthetic empty result on a lock refusal.
  return existsSync(path) ? new DatabaseSync(path, { readOnly: true, timeout: 5000 }) : undefined;
}

function projectKeyFor(projectPath: string): string {
  const target = resolve(projectPath);
  return createHash('sha256').update(existsSync(target) ? realpathSync(target) : target).digest('hex');
}

function validateContext(scope: ContextScope, kind: ContextKind, title: string, body: string): void {
  if (!['global', 'project'].includes(scope)) throw new Error('Context scope must be global or project.');
  if (!validKinds.has(kind)) throw new Error(`Context kind must be one of: ${[...validKinds].join(', ')}.`);
  if (!title.trim() || title.length > 160 || !body.trim() || body.length > 4000) throw new Error('Context title must be 1–160 characters and body 1–4000 characters.');
  if (secretPattern.test(`${title}\n${body}`)) throw new Error('Context appears to contain a credential; refusing to store.');
  if (rawTranscript.test(`${title}\n${body}`)) throw new Error('Raw conversation transcripts cannot be stored in context; submit a concise note instead.');
}

type ContextRow = {
  id: string;
  scope: ContextScope;
  project_key: string | null;
  kind: ContextKind;
  title: string;
  body: string;
  pinned: number;
  enabled: number;
  source_harness: string;
  created_at: string;
  updated_at: string;
};

function rowToEntry(row: ContextRow): ContextEntry {
  return {
    id: row.id,
    scope: row.scope,
    ...(row.project_key ? { projectKey: row.project_key } : {}),
    kind: row.kind,
    title: row.title,
    body: row.body,
    pinned: row.pinned !== 0,
    enabled: row.enabled !== 0,
    sourceHarness: row.source_harness,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function addContext(input: {
  scope: ContextScope;
  projectPath?: string;
  kind: ContextKind;
  title: string;
  body: string;
  pinned?: boolean;
  sourceHarness?: string;
  home?: string;
}): ContextEntry {
  validateContext(input.scope, input.kind, input.title, input.body);
  if (input.scope === 'project' && !input.projectPath) throw new Error('Project-scoped context requires --project <directory>.');
  const pKey = input.scope === 'project' ? projectKeyFor(input.projectPath!) : null;
  const id = `ctx--${randomUUID().slice(0, 12)}`;
  const now = new Date().toISOString();
  const db = dbFor(input.home ?? dataHome());
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare('INSERT INTO context_items VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)')
      .run(id, input.scope, pKey, input.kind, input.title.trim(), input.body.trim(), input.pinned ? 1 : 0, (input.sourceHarness ?? 'cli').slice(0, 32), now, now);
    db.prepare('INSERT INTO context_search VALUES (?, ?, ?)').run(id, input.title.trim(), input.body.trim());
    db.exec('COMMIT');
    return rowToEntry(db.prepare('SELECT * FROM context_items WHERE id = ?').get(id) as ContextRow);
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  } finally {
    db.close();
  }
}

export function listContext(options: {
  scope?: ContextScope;
  projectPath?: string;
  kind?: ContextKind;
  includeDisabled?: boolean;
  home?: string;
} = {}): ContextEntry[] {
  const db = readDbFor(options.home ?? dataHome());
  if (!db) return [];
  try {
    const where: string[] = [];
    const params: (string | number | null)[] = [];
    if (!options.includeDisabled) where.push('enabled = 1');
    if (options.scope) {
      where.push('scope = ?');
      params.push(options.scope);
      if (options.scope === 'project') {
        if (!options.projectPath) throw new Error('Project-scoped context requires --project <directory>.');
        where.push('project_key = ?');
        params.push(projectKeyFor(options.projectPath));
      }
    } else if (options.projectPath) {
      where.push("(scope = 'global' OR (scope = 'project' AND project_key = ?))");
      params.push(projectKeyFor(options.projectPath));
    }
    if (options.kind) { where.push('kind = ?'); params.push(options.kind); }
    const rows = db.prepare(`SELECT * FROM context_items${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY pinned DESC, updated_at DESC LIMIT 100`).all(...params) as ContextRow[];
    return rows.map(rowToEntry);
  } finally {
    db.close();
  }
}

export function searchContext(query: string, options: {
  scope?: ContextScope;
  projectPath?: string;
  kind?: ContextKind;
  limit?: number;
  home?: string;
} = {}): ContextEntry[] {
  const terms = query.trim().split(/\s+/).filter(Boolean);
  if (!terms.length || terms.length > 20) return [];
  const db = readDbFor(options.home ?? dataHome());
  if (!db) return [];
  try {
    const match = terms.map(term => `"${term.replaceAll('"', '""')}"*`).join(' AND ');
    const filters: string[] = ['c.enabled = 1'];
    const params: (string | number | null)[] = [match];
    if (options.scope) {
      filters.push('c.scope = ?');
      params.push(options.scope);
      if (options.scope === 'project') {
        if (!options.projectPath) throw new Error('Project-scoped context requires --project <directory>.');
        filters.push('c.project_key = ?');
        params.push(projectKeyFor(options.projectPath));
      }
    } else if (options.projectPath) {
      filters.push("(c.scope = 'global' OR (c.scope = 'project' AND c.project_key = ?))");
      params.push(projectKeyFor(options.projectPath));
    }
    if (options.kind) { filters.push('c.kind = ?'); params.push(options.kind); }
    params.push(Math.max(1, Math.min(20, options.limit ?? 10)));
    const rows = db.prepare(`SELECT c.* FROM context_search s JOIN context_items c USING(id) WHERE context_search MATCH ? AND ${filters.join(' AND ')} ORDER BY c.pinned DESC, rank LIMIT ?`).all(...params) as ContextRow[];
    return rows.map(rowToEntry);
  } catch (error) {
    if (error instanceof Error && /fts5|syntax/i.test(error.message)) return [];
    throw error;
  } finally {
    db.close();
  }
}

export function setContextEnabled(id: string, enabled: boolean, home = dataHome()): { id: string; enabled: boolean } {
  const db = dbFor(home);
  try {
    const updated = Number(db.prepare('UPDATE context_items SET enabled = ?, updated_at = ? WHERE id = ?').run(enabled ? 1 : 0, new Date().toISOString(), id).changes);
    if (!updated) throw new Error(`Unknown context entry: ${id}`);
    return { id, enabled };
  } finally {
    db.close();
  }
}

export function deleteContext(id: string, home = dataHome()): boolean {
  const db = dbFor(home);
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare('DELETE FROM context_search WHERE id = ?').run(id);
    const deleted = Number(db.prepare('DELETE FROM context_items WHERE id = ?').run(id).changes) > 0;
    db.exec('COMMIT');
    return deleted;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  } finally {
    db.close();
  }
}

/**
 * Produces a bounded, secret-free, path-private cross-harness handoff snapshot combining active
 * project/global context, tracked tasks/todos, and approved project memories so any AI harness
 * can resume work without raw transcript dumps.
 */
export function buildCrossHarnessHandoff(projectPath: string, home = dataHome()): Record<string, unknown> {
  const pKey = projectKeyFor(projectPath);
  const contexts = listContext({ projectPath, home }).slice(0, 10);
  const tasks = listTasks({ projectPath, home, limit: 25 });
  const gate = checkTaskCompletionGate(projectPath, home);
  const memories = listMemories({ scope: 'project', projectPath, home }).slice(0, 5);
  return {
    schemaVersion: 1,
    projectKey: pKey,
    generatedAt: new Date().toISOString(),
    taskGate: {
      enforceGate: gate.enforceGate,
      allowedToFinish: gate.allowed,
      openRequiredCount: gate.openRequiredCount,
      openInProgressCount: gate.openInProgressCount
    },
    activeTasks: tasks.filter(t => t.status !== 'done' && t.status !== 'skipped').slice(0, 15).map(t => ({ id: t.id, title: t.title, status: t.status, priority: t.priority, required: t.required, sourceHarness: t.sourceHarness, sourceTool: t.sourceTool })),
    recentlyCompletedTasks: tasks.filter(t => t.status === 'done').slice(0, 10).map(t => ({ id: t.id, title: t.title, updatedAt: t.updatedAt })),
    pinnedContext: contexts.filter(c => c.pinned).map(c => ({ id: c.id, scope: c.scope, kind: c.kind, title: c.title, body: c.body.slice(0, 400) })),
    contextSummary: contexts.filter(c => !c.pinned).slice(0, 5).map(c => ({ id: c.id, scope: c.scope, kind: c.kind, title: c.title })),
    approvedProjectMemories: memories.map(m => ({ id: m.id, title: m.title, body: m.body.slice(0, 240) }))
  };
}
