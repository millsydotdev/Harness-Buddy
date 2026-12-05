import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { dataHome } from './store.js';

export type MemoryScope = 'user' | 'project';
export type MemoryEntry = { id: string; scope: MemoryScope; projectKey?: string; title: string; body: string; createdAt: string };
export type MemorySnapshot = { memories: MemoryEntry[]; proposals: MemoryEntry[] };
const secret = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16})\b|(?:password|api[_-]?key|access[_-]?token|secret)\s*[:=]\s*\S{8,}/i;

function dbFor(home: string): DatabaseSync {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(home, 'memory.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN (\'user\',\'project\')), project_key TEXT, title TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL); CREATE VIRTUAL TABLE IF NOT EXISTS memory_search USING fts5(id UNINDEXED, title, body, tokenize="unicode61 remove_diacritics 2"); CREATE TABLE IF NOT EXISTS proposals (id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN (\'user\',\'project\')), project_key TEXT, title TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL);');
  return db;
}
function readDbFor(home: string): DatabaseSync | undefined {
  const path = join(home, 'memory.sqlite');
  return existsSync(path) ? new DatabaseSync(path, { readOnly: true }) : undefined;
}
function projectKey(path: string): string { return createHash('sha256').update(realpathSync(resolve(path))).digest('hex'); }
function check(scope: MemoryScope, title: string, body: string): void {
  if (!['user', 'project'].includes(scope)) throw new Error('Memory scope must be user or project.');
  if (!title.trim() || title.length > 160 || !body.trim() || body.length > 4000) throw new Error('Memory title must be 1–160 characters and body 1–4000 characters.');
  if (secret.test(`${title}\n${body}`)) throw new Error('Memory appears to contain a credential; it was not stored.');
}
function scoped(scope: MemoryScope, projectPath?: string): string | null {
  if (scope === 'user') return null;
  if (!projectPath) throw new Error('Project-scoped memory requires --project <directory>.');
  return projectKey(projectPath);
}
export function proposeMemory(input: { scope: MemoryScope; title: string; body: string; projectPath?: string; home?: string }): string {
  check(input.scope, input.title, input.body);
  const id = randomUUID(); const db = dbFor(input.home ?? dataHome());
  try { db.prepare('INSERT INTO proposals VALUES (?, ?, ?, ?, ?, ?)').run(id, input.scope, scoped(input.scope, input.projectPath), input.title.trim(), input.body.trim(), new Date().toISOString()); }
  finally { db.close(); }
  return id;
}
export function listMemories(options: { pending?: boolean; scope?: MemoryScope; projectPath?: string; home?: string } = {}): MemoryEntry[] {
  const db = readDbFor(options.home ?? dataHome()); if (!db) return []; const table = options.pending ? 'proposals' : 'memories';
  try {
    const where: string[] = []; const params: (string | null)[] = [];
    if (options.scope) { where.push('scope = ?'); params.push(options.scope); }
    if (options.scope === 'project') { where.push('project_key = ?'); params.push(scoped('project', options.projectPath)); }
    const rows = db.prepare(`SELECT id, scope, project_key, title, body, created_at FROM ${table}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC`).all(...params) as {id:string;scope:MemoryScope;project_key:string|null;title:string;body:string;created_at:string}[];
    return rows.map(row => ({ id: row.id, scope: row.scope, ...(row.project_key ? { projectKey: row.project_key } : {}), title: row.title, body: row.body, createdAt: row.created_at }));
  } finally { db.close(); }
}
export function exportMemoryStore(home = dataHome()): MemorySnapshot {
  return { memories: listMemories({ home }), proposals: listMemories({ pending: true, home }) };
}
export function replaceMemoryStore(snapshot: MemorySnapshot, home = dataHome()): void {
  if (!snapshot || !Array.isArray(snapshot.memories) || !Array.isArray(snapshot.proposals)) throw new Error('Invalid memory backup snapshot.');
  const entries = [...snapshot.memories, ...snapshot.proposals];
  if (entries.length > 10_000 || entries.some(entry => !entry || !/^[a-f0-9-]{36}$/.test(entry.id) || !['user', 'project'].includes(entry.scope) || entry.scope === 'project' && !/^[a-f0-9]{64}$/.test(entry.projectKey ?? '') || entry.scope === 'user' && entry.projectKey !== undefined || typeof entry.createdAt !== 'string' || !Number.isFinite(Date.parse(entry.createdAt)))) throw new Error('Invalid memory backup snapshot.');
  for (const entry of entries) check(entry.scope, entry.title, entry.body);
  const db = dbFor(home);
  try {
    db.exec('BEGIN IMMEDIATE; DELETE FROM memory_search; DELETE FROM memories; DELETE FROM proposals;');
    for (const entry of snapshot.memories) {
      db.prepare('INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)').run(entry.id, entry.scope, entry.projectKey ?? null, entry.title.trim(), entry.body.trim(), entry.createdAt);
      db.prepare('INSERT INTO memory_search VALUES (?, ?, ?)').run(entry.id, entry.title.trim(), entry.body.trim());
    }
    for (const entry of snapshot.proposals) db.prepare('INSERT INTO proposals VALUES (?, ?, ?, ?, ?, ?)').run(entry.id, entry.scope, entry.projectKey ?? null, entry.title.trim(), entry.body.trim(), entry.createdAt);
    db.exec('COMMIT;');
  } catch (error) { try { db.exec('ROLLBACK;'); } catch {} throw error; }
  finally { db.close(); }
}
export function approveMemory(id: string, home = dataHome()): MemoryEntry {
  const db = dbFor(home);
  try {
    db.exec('BEGIN IMMEDIATE');
    const row = db.prepare('SELECT id, scope, project_key, title, body, created_at FROM proposals WHERE id = ?').get(id) as {id:string;scope:MemoryScope;project_key:string|null;title:string;body:string;created_at:string}|undefined;
    if (!row) throw new Error(`Unknown pending memory proposal: ${id}`);
    db.prepare('INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)').run(row.id,row.scope,row.project_key,row.title,row.body,row.created_at);
    db.prepare('INSERT INTO memory_search VALUES (?, ?, ?)').run(row.id,row.title,row.body);
    db.prepare('DELETE FROM proposals WHERE id = ?').run(id); db.exec('COMMIT');
    return { id: row.id, scope: row.scope, ...(row.project_key ? { projectKey: row.project_key } : {}), title: row.title, body: row.body, createdAt: row.created_at };
  } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; } finally { db.close(); }
}
export function rejectMemory(id: string, home = dataHome()): boolean { const db = dbFor(home); try { return Number(db.prepare('DELETE FROM proposals WHERE id = ?').run(id).changes) > 0; } finally { db.close(); } }
export function deleteMemory(id: string, home = dataHome()): boolean { const db = dbFor(home); try { db.exec('BEGIN IMMEDIATE'); db.prepare('DELETE FROM memory_search WHERE id = ?').run(id); const deleted = Number(db.prepare('DELETE FROM memories WHERE id = ?').run(id).changes) > 0; db.exec('COMMIT'); return deleted; } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; } finally { db.close(); } }
export function searchMemories(query: string, options: { scope?: MemoryScope; projectPath?: string; limit?: number; home?: string } = {}): MemoryEntry[] {
  const terms = query.trim().split(/\s+/).filter(Boolean); if (!terms.length || terms.length > 20) return [];
  const db = readDbFor(options.home ?? dataHome()); if (!db) return [];
  try {
    const match = terms.map(term => `"${term.replaceAll('"','""')}"*`).join(' AND '); const filters: string[] = []; const params: (string|number|null)[] = [match];
    if (options.scope) { filters.push('m.scope = ?'); params.push(options.scope); }
    if (options.scope === 'project') { filters.push('m.project_key = ?'); params.push(scoped('project', options.projectPath)); }
    if (!options.scope && options.projectPath) { filters.push('(m.scope = \'user\' OR (m.scope = \'project\' AND m.project_key = ?))'); params.push(projectKey(options.projectPath)); }
    params.push(Math.max(1, Math.min(20, options.limit ?? 10)));
    const rows = db.prepare(`SELECT m.id,m.scope,m.project_key,m.title,m.body,m.created_at FROM memory_search s JOIN memories m USING(id) WHERE memory_search MATCH ? ${filters.map(filter => `AND ${filter}`).join(' ')} ORDER BY rank LIMIT ?`).all(...params) as {id:string;scope:MemoryScope;project_key:string|null;title:string;body:string;created_at:string}[];
    return rows.map(row => ({id:row.id,scope:row.scope,...(row.project_key?{projectKey:row.project_key}:{}),title:row.title,body:row.body,createdAt:row.created_at}));
  } catch (error) { if (error instanceof Error && /fts5|syntax/i.test(error.message)) return []; throw error; } finally { db.close(); }
}
