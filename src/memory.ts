import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { assertNoIncompleteRestore, dataHome } from './store.js';

export type MemoryScope = 'user' | 'project' | 'profile';
export type MemoryEntry = {
  id: string;
  scope: MemoryScope;
  projectKey?: string;
  profileName?: string;
  title: string;
  body: string;
  createdAt: string;
  provenance?: string;
  expiresAt?: string;
  enabled?: boolean;
};
export type MemoryConsentPolicy = {
  scopeKey: string;
  scope: MemoryScope;
  optIn: boolean;
  allowedHarnesses: string[];
  updatedAt: string;
};
export type MemorySnapshot = { memories: MemoryEntry[]; proposals: MemoryEntry[] };

const secret = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b|(?:password|api[_-]?key|access[_-]?token|secret|authorization)\s*[:=]\s*\S{8,}/i;
const rawTranscript = /<(?:USER_REQUEST|SYSTEM_MESSAGE|conversation_transcript)>|(?:^|\n)\s*(?:User|Human)\s*:[\s\S]{10,}\n\s*(?:Assistant|AI|Model)\s*:/i;

function dbFor(home: string): DatabaseSync {
  assertNoIncompleteRestore(home);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(home, 'memory.sqlite'));
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL CHECK(scope IN ('user','project','profile')),
      project_key TEXT,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_search USING fts5(id UNINDEXED, title, body, tokenize="unicode61 remove_diacritics 2");
    CREATE TABLE IF NOT EXISTS proposals (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL CHECK(scope IN ('user','project','profile')),
      project_key TEXT,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memory_metadata (
      id TEXT PRIMARY KEY,
      profile_name TEXT,
      provenance TEXT NOT NULL DEFAULT 'local',
      expires_at TEXT,
      enabled INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS memory_consent (
      scope_key TEXT PRIMARY KEY,
      scope TEXT NOT NULL CHECK(scope IN ('user','project','profile')),
      opt_in INTEGER NOT NULL DEFAULT 0,
      allowed_harnesses TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    );
  `);
  return db;
}

function readDbFor(home: string): DatabaseSync | undefined {
  assertNoIncompleteRestore(home);
  const path = join(home, 'memory.sqlite');
  return existsSync(path) ? new DatabaseSync(path, { readOnly: true }) : undefined;
}

function projectKey(path: string): string {
  return createHash('sha256').update(realpathSync(resolve(path))).digest('hex');
}

function normalizeProfileName(name?: string): string {
  const trimmed = (name ?? '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(trimmed)) {
    throw new Error('Profile-scoped memory requires a valid --profile name (lowercase letters, digits, ., _, -).');
  }
  return trimmed;
}

function scopeKeyFor(scope: MemoryScope, projectPath?: string, profileName?: string): string {
  if (scope === 'user') return 'user:default';
  if (scope === 'project') return `project:${scoped('project', projectPath)}`;
  return `profile:${normalizeProfileName(profileName)}`;
}

function check(scope: MemoryScope, title: string, body: string, expiresAt?: string): void {
  if (!['user', 'project', 'profile'].includes(scope)) throw new Error('Memory scope must be user, project, or profile.');
  if (!title.trim() || title.length > 160 || !body.trim() || body.length > 4000) throw new Error('Memory title must be 1–160 characters and body 1–4000 characters.');
  if (secret.test(`${title}\n${body}`)) throw new Error('Memory appears to contain a credential; it was not stored.');
  if (rawTranscript.test(`${title}\n${body}`)) throw new Error('Raw conversation transcripts cannot be stored in memory; submit a concise summary instead.');
  if (expiresAt !== undefined && !Number.isFinite(Date.parse(expiresAt))) throw new Error('Memory expiresAt must be a valid ISO-8601 timestamp.');
}

function scoped(scope: MemoryScope, projectPath?: string, profileName?: string): string | null {
  if (scope === 'user') return null;
  if (scope === 'profile') return createHash('sha256').update(`profile:${normalizeProfileName(profileName)}`).digest('hex');
  if (!projectPath) throw new Error('Project-scoped memory requires --project <directory>.');
  return projectKey(projectPath);
}

function readMetadataMap(db: DatabaseSync): Map<string, { profileName?: string; provenance?: string; expiresAt?: string; enabled: boolean }> {
  const map = new Map<string, { profileName?: string; provenance?: string; expiresAt?: string; enabled: boolean }>();
  try {
    const rows = db.prepare('SELECT id, profile_name, provenance, expires_at, enabled FROM memory_metadata').all() as { id: string; profile_name: string | null; provenance: string | null; expires_at: string | null; enabled: number }[];
    for (const row of rows) {
      map.set(row.id, {
        ...(row.profile_name ? { profileName: row.profile_name } : {}),
        ...(row.provenance ? { provenance: row.provenance } : {}),
        ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
        enabled: row.enabled !== 0
      });
    }
  } catch { /* Legacy DB without memory_metadata table. */ }
  return map;
}

function isExpired(expiresAt: string | undefined, nowMs: number): boolean {
  return Boolean(expiresAt && Date.parse(expiresAt) <= nowMs);
}

function readConsentPolicies(db: DatabaseSync): Map<string, MemoryConsentPolicy> {
  const map = new Map<string, MemoryConsentPolicy>();
  try {
    const rows = db.prepare('SELECT scope_key, scope, opt_in, allowed_harnesses, updated_at FROM memory_consent').all() as { scope_key: string; scope: MemoryScope; opt_in: number; allowed_harnesses: string; updated_at: string }[];
    for (const row of rows) {
      let allowedHarnesses: string[] = [];
      try {
        const parsed = JSON.parse(row.allowed_harnesses) as unknown;
        if (Array.isArray(parsed)) allowedHarnesses = parsed.filter((v): v is string => typeof v === 'string');
      } catch { /* ignore malformed list */ }
      map.set(row.scope_key, { scopeKey: row.scope_key, scope: row.scope, optIn: row.opt_in !== 0, allowedHarnesses, updatedAt: row.updated_at });
    }
  } catch { /* Legacy DB without memory_consent table. */ }
  return map;
}

export function setMemoryConsent(input: {
  scope: MemoryScope;
  projectPath?: string;
  profileName?: string;
  optIn: boolean;
  allowedHarnesses?: string[];
  home?: string;
}): MemoryConsentPolicy {
  const scopeKey = scopeKeyFor(input.scope, input.projectPath, input.profileName);
  const harnesses = [...new Set((input.allowedHarnesses ?? []).map(h => h.trim().toLowerCase()).filter(Boolean))].sort();
  const updatedAt = new Date().toISOString();
  const db = dbFor(input.home ?? dataHome());
  try {
    db.prepare('INSERT INTO memory_consent (scope_key, scope, opt_in, allowed_harnesses, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(scope_key) DO UPDATE SET opt_in=excluded.opt_in, allowed_harnesses=excluded.allowed_harnesses, updated_at=excluded.updated_at')
      .run(scopeKey, input.scope, input.optIn ? 1 : 0, JSON.stringify(harnesses), updatedAt);
  } finally {
    db.close();
  }
  return { scopeKey, scope: input.scope, optIn: input.optIn, allowedHarnesses: harnesses, updatedAt };
}

export function listMemoryConsent(home = dataHome()): MemoryConsentPolicy[] {
  const db = readDbFor(home);
  if (!db) return [];
  try { return [...readConsentPolicies(db).values()]; }
  finally { db.close(); }
}

export function proposeMemory(input: {
  scope: MemoryScope;
  title: string;
  body: string;
  projectPath?: string;
  profileName?: string;
  provenance?: string;
  expiresAt?: string;
  home?: string;
}): string {
  check(input.scope, input.title, input.body, input.expiresAt);
  const id = randomUUID();
  const db = dbFor(input.home ?? dataHome());
  const normalizedProfile = input.scope === 'profile' ? normalizeProfileName(input.profileName) : null;
  const provenance = (input.provenance ?? 'local').trim().slice(0, 64) || 'local';
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare('INSERT INTO proposals VALUES (?, ?, ?, ?, ?, ?)').run(id, input.scope, scoped(input.scope, input.projectPath, input.profileName), input.title.trim(), input.body.trim(), new Date().toISOString());
    db.prepare('INSERT INTO memory_metadata (id, profile_name, provenance, expires_at, enabled) VALUES (?, ?, ?, ?, 1)').run(id, normalizedProfile, provenance, input.expiresAt ?? null);
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  } finally {
    db.close();
  }
  return id;
}

export function listMemories(options: {
  pending?: boolean;
  scope?: MemoryScope;
  projectPath?: string;
  profileName?: string;
  includeDisabled?: boolean;
  includeExpired?: boolean;
  home?: string;
} = {}): MemoryEntry[] {
  const db = readDbFor(options.home ?? dataHome());
  if (!db) return [];
  const table = options.pending ? 'proposals' : 'memories';
  try {
    const where: string[] = [];
    const params: (string | null)[] = [];
    if (options.scope) { where.push('scope = ?'); params.push(options.scope); }
    if (options.scope === 'project') { where.push('project_key = ?'); params.push(scoped('project', options.projectPath)); }
    if (options.scope === 'profile') { where.push('project_key = ?'); params.push(scoped('profile', undefined, options.profileName)); }
    const rows = db.prepare(`SELECT id, scope, project_key, title, body, created_at FROM ${table}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC`).all(...params) as { id: string; scope: MemoryScope; project_key: string | null; title: string; body: string; created_at: string }[];
    const metaMap = readMetadataMap(db);
    const nowMs = Date.now();
    return rows.flatMap(row => {
      const meta = metaMap.get(row.id);
      const enabled = meta?.enabled ?? true;
      if (!options.includeDisabled && !enabled) return [];
      if (!options.includeExpired && isExpired(meta?.expiresAt, nowMs)) return [];
      return [{
        id: row.id,
        scope: row.scope,
        ...(row.project_key ? { projectKey: row.project_key } : {}),
        ...(meta?.profileName ? { profileName: meta.profileName } : {}),
        title: row.title,
        body: row.body,
        createdAt: row.created_at,
        ...(meta?.provenance ? { provenance: meta.provenance } : {}),
        ...(meta?.expiresAt ? { expiresAt: meta.expiresAt } : {}),
        ...(meta ? { enabled } : {})
      }];
    });
  } finally {
    db.close();
  }
}

export function exportMemoryStore(home = dataHome()): MemorySnapshot {
  return {
    memories: listMemories({ includeDisabled: true, includeExpired: true, home }),
    proposals: listMemories({ pending: true, includeDisabled: true, includeExpired: true, home })
  };
}

export function replaceMemoryStore(snapshot: MemorySnapshot, home = dataHome()): void {
  if (!snapshot || !Array.isArray(snapshot.memories) || !Array.isArray(snapshot.proposals)) throw new Error('Invalid memory backup snapshot.');
  const entries = [...snapshot.memories, ...snapshot.proposals];
  if (entries.length > 10_000 || entries.some(entry => !entry || !/^[a-f0-9-]{36}$/.test(entry.id) || !['user', 'project', 'profile'].includes(entry.scope) || (entry.scope === 'project' || entry.scope === 'profile') && !/^[a-f0-9]{64}$/.test(entry.projectKey ?? '') || entry.scope === 'user' && entry.projectKey !== undefined || typeof entry.createdAt !== 'string' || !Number.isFinite(Date.parse(entry.createdAt)))) throw new Error('Invalid memory backup snapshot.');
  for (const entry of entries) check(entry.scope, entry.title, entry.body, entry.expiresAt);
  const db = dbFor(home);
  try {
    db.exec('BEGIN IMMEDIATE; DELETE FROM memory_search; DELETE FROM memories; DELETE FROM proposals; DELETE FROM memory_metadata;');
    for (const entry of snapshot.memories) {
      db.prepare('INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)').run(entry.id, entry.scope, entry.projectKey ?? null, entry.title.trim(), entry.body.trim(), entry.createdAt);
      db.prepare('INSERT INTO memory_search VALUES (?, ?, ?)').run(entry.id, entry.title.trim(), entry.body.trim());
      db.prepare('INSERT INTO memory_metadata (id, profile_name, provenance, expires_at, enabled) VALUES (?, ?, ?, ?, ?)').run(entry.id, entry.profileName ?? null, entry.provenance ?? 'local', entry.expiresAt ?? null, entry.enabled === false ? 0 : 1);
    }
    for (const entry of snapshot.proposals) {
      db.prepare('INSERT INTO proposals VALUES (?, ?, ?, ?, ?, ?)').run(entry.id, entry.scope, entry.projectKey ?? null, entry.title.trim(), entry.body.trim(), entry.createdAt);
      db.prepare('INSERT INTO memory_metadata (id, profile_name, provenance, expires_at, enabled) VALUES (?, ?, ?, ?, ?)').run(entry.id, entry.profileName ?? null, entry.provenance ?? 'local', entry.expiresAt ?? null, entry.enabled === false ? 0 : 1);
    }
    db.exec('COMMIT;');
  } catch (error) { try { db.exec('ROLLBACK;'); } catch { /* ignore */ } throw error; }
  finally { db.close(); }
}

export function approveMemory(id: string, home = dataHome()): MemoryEntry {
  const db = dbFor(home);
  try {
    db.exec('BEGIN IMMEDIATE');
    const row = db.prepare('SELECT id, scope, project_key, title, body, created_at FROM proposals WHERE id = ?').get(id) as { id: string; scope: MemoryScope; project_key: string | null; title: string; body: string; created_at: string } | undefined;
    if (!row) throw new Error(`Unknown pending memory proposal: ${id}`);
    db.prepare('INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)').run(row.id, row.scope, row.project_key, row.title, row.body, row.created_at);
    db.prepare('INSERT INTO memory_search VALUES (?, ?, ?)').run(row.id, row.title, row.body);
    db.prepare('DELETE FROM proposals WHERE id = ?').run(id);
    const meta = readMetadataMap(db).get(row.id);
    db.exec('COMMIT');
    return {
      id: row.id,
      scope: row.scope,
      ...(row.project_key ? { projectKey: row.project_key } : {}),
      ...(meta?.profileName ? { profileName: meta.profileName } : {}),
      title: row.title,
      body: row.body,
      createdAt: row.created_at,
      ...(meta?.provenance ? { provenance: meta.provenance } : {}),
      ...(meta?.expiresAt ? { expiresAt: meta.expiresAt } : {}),
      ...(meta ? { enabled: meta.enabled } : {})
    };
  } catch (error) { try { db.exec('ROLLBACK'); } catch { /* ignore */ } throw error; } finally { db.close(); }
}

export function setMemoryEnabled(id: string, enabled: boolean, home = dataHome()): { id: string; enabled: boolean } {
  const db = dbFor(home);
  try {
    const exists = db.prepare('SELECT id FROM memories WHERE id = ?').get(id);
    if (!exists) throw new Error(`Unknown approved memory: ${id}`);
    db.prepare('INSERT INTO memory_metadata (id, enabled) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled').run(id, enabled ? 1 : 0);
    return { id, enabled };
  } finally {
    db.close();
  }
}

export function pruneExpiredMemories(home = dataHome(), nowMs = Date.now()): { pruned: number } {
  const db = dbFor(home);
  try {
    const metaMap = readMetadataMap(db);
    const expiredIds = [...metaMap.entries()].filter(([, meta]) => isExpired(meta.expiresAt, nowMs)).map(([id]) => id);
    if (!expiredIds.length) return { pruned: 0 };
    db.exec('BEGIN IMMEDIATE');
    let pruned = 0;
    for (const id of expiredIds) {
      db.prepare('DELETE FROM memory_search WHERE id = ?').run(id);
      pruned += Number(db.prepare('DELETE FROM memories WHERE id = ?').run(id).changes);
      db.prepare('DELETE FROM proposals WHERE id = ?').run(id);
      db.prepare('DELETE FROM memory_metadata WHERE id = ?').run(id);
    }
    db.exec('COMMIT');
    return { pruned };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  } finally {
    db.close();
  }
}

export function rejectMemory(id: string, home = dataHome()): boolean {
  const db = dbFor(home);
  try {
    db.prepare('DELETE FROM memory_metadata WHERE id = ?').run(id);
    return Number(db.prepare('DELETE FROM proposals WHERE id = ?').run(id).changes) > 0;
  } finally {
    db.close();
  }
}

export function deleteMemory(id: string, home = dataHome()): boolean {
  const db = dbFor(home);
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare('DELETE FROM memory_search WHERE id = ?').run(id);
    db.prepare('DELETE FROM memory_metadata WHERE id = ?').run(id);
    const deleted = Number(db.prepare('DELETE FROM memories WHERE id = ?').run(id).changes) > 0;
    db.exec('COMMIT');
    return deleted;
  } catch (error) { try { db.exec('ROLLBACK'); } catch { /* ignore */ } throw error; } finally { db.close(); }
}

export function searchMemories(query: string, options: {
  scope?: MemoryScope;
  projectPath?: string;
  profileName?: string;
  harness?: string;
  requireConsent?: boolean;
  limit?: number;
  home?: string;
} = {}): MemoryEntry[] {
  const terms = query.trim().split(/\s+/).filter(Boolean);
  if (!terms.length || terms.length > 20) return [];
  const db = readDbFor(options.home ?? dataHome());
  if (!db) return [];
  try {
    const match = terms.map(term => `"${term.replaceAll('"', '""')}"*`).join(' AND ');
    const filters: string[] = [];
    const params: (string | number | null)[] = [match];
    if (options.scope) { filters.push('m.scope = ?'); params.push(options.scope); }
    if (options.scope === 'project') { filters.push('m.project_key = ?'); params.push(scoped('project', options.projectPath)); }
    if (options.scope === 'profile') { filters.push('m.project_key = ?'); params.push(scoped('profile', undefined, options.profileName)); }
    if (!options.scope) {
      const orClauses: string[] = ["m.scope = 'user'"];
      if (options.projectPath) {
        orClauses.push("(m.scope = 'project' AND m.project_key = ?)");
        params.push(projectKey(options.projectPath));
      }
      if (options.profileName) {
        orClauses.push("(m.scope = 'profile' AND m.project_key = ?)");
        params.push(scoped('profile', undefined, options.profileName));
      }
      filters.push(`(${orClauses.join(' OR ')})`);
    }
    const maxLimit = Math.max(1, Math.min(20, options.limit ?? 10));
    params.push(maxLimit * 3);
    const rows = db.prepare(`SELECT m.id,m.scope,m.project_key,m.title,m.body,m.created_at FROM memory_search s JOIN memories m USING(id) WHERE memory_search MATCH ? ${filters.map(filter => `AND ${filter}`).join(' ')} ORDER BY rank LIMIT ?`).all(...params) as { id: string; scope: MemoryScope; project_key: string | null; title: string; body: string; created_at: string }[];
    const metaMap = readMetadataMap(db);
    const consentMap = readConsentPolicies(db);
    const nowMs = Date.now();
    const callerHarness = options.harness?.trim().toLowerCase();

    const filtered: MemoryEntry[] = [];
    for (const row of rows) {
      const meta = metaMap.get(row.id);
      if (meta?.enabled === false) continue;
      if (isExpired(meta?.expiresAt, nowMs)) continue;
      const entryScopeKey = row.scope === 'user'
        ? 'user:default'
        : row.scope === 'project'
          ? `project:${row.project_key ?? ''}`
          : `profile:${meta?.profileName ?? ''}`;
      const policy = consentMap.get(entryScopeKey);
      if (options.requireConsent) {
        if (!policy?.optIn) continue;
        if (callerHarness && policy.allowedHarnesses.length > 0 && !policy.allowedHarnesses.includes(callerHarness)) continue;
      } else if (policy) {
        if (!policy.optIn) continue;
        if (callerHarness && policy.allowedHarnesses.length > 0 && !policy.allowedHarnesses.includes(callerHarness)) continue;
      }
      filtered.push({
        id: row.id,
        scope: row.scope,
        ...(row.project_key ? { projectKey: row.project_key } : {}),
        ...(meta?.profileName ? { profileName: meta.profileName } : {}),
        title: row.title,
        body: row.body,
        createdAt: row.created_at,
        ...(meta?.provenance ? { provenance: meta.provenance } : {}),
        ...(meta?.expiresAt ? { expiresAt: meta.expiresAt } : {}),
        ...(meta ? { enabled: meta.enabled } : {})
      });
      if (filtered.length >= maxLimit) break;
    }
    return filtered;
  } catch (error) {
    if (error instanceof Error && /fts5|syntax/i.test(error.message)) return [];
    throw error;
  } finally {
    db.close();
  }
}
