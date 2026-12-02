import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { Registry, SkillPermissions, SkillRecord, TrustPolicy } from './types.js';

function validTrustPreferences(policy: TrustPolicy): boolean {
  const validId = (id: unknown): boolean => typeof id === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id);
  if (policy.preferredSkills !== undefined && (!Array.isArray(policy.preferredSkills) || !policy.preferredSkills.every(validId))) return false;
  return policy.preferredPacks === undefined || (!!policy.preferredPacks && typeof policy.preferredPacks === 'object' && !Array.isArray(policy.preferredPacks) && Object.entries(policy.preferredPacks).every(([name, ids]) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) && Array.isArray(ids) && ids.every(validId)));
}

export const dataHome = (): string => process.env.SKILL_MANAGER_HOME ?? join(process.env.HOME ?? '.', '.local', 'share', 'skill-manager');

export function readRegistry(home = dataHome()): Registry {
  try {
    const value: unknown = JSON.parse(readFileSync(join(home, 'registry.json'), 'utf8'));
    if (typeof value === 'object' && value !== null && 'version' in value && 'skills' in value && Array.isArray(value.skills)) {
      const version = value.version;
      if (version !== 1 && version !== 2) throw new Error('Unsupported skill registry version.');
      const migrated = version === 1 ? { version: 2, skills: value.skills.map((skill: Record<string, unknown>) => ({ ...skill, runtimeTrust: 'untrusted', ...(skill.reviewRequired === false ? { syncApprovalHash: skill.sha256 } : {}) })) } : value;
      const registry = migrated as Registry;
      if (registry.trustPolicy !== undefined) {
        const policy = registry.trustPolicy;
        if (policy.version !== 1 || !policy.skills || typeof policy.skills !== 'object' || Array.isArray(policy.skills)) throw new Error('Invalid local trust policy.');
        for (const [id, entry] of Object.entries(policy.skills)) if (!/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id) || !/^[a-f0-9]{64}$/.test(entry?.sha256 ?? '') || ['instructionLoading', 'supportingResources', 'executableResources', 'privateGithubBackup'].some(key => typeof (entry?.permissions as unknown as Record<string, unknown> | undefined)?.[key] !== 'boolean')) throw new Error('Invalid local trust policy entry.');
        if (!validTrustPreferences(policy)) throw new Error('Invalid local trust preferences.');
      }
      const ids = new Set<string>();
      for (const skill of registry.skills) {
        if (typeof skill.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name) || typeof skill.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(skill.sha256) || skill.id !== `${skill.name}--${skill.sha256.slice(0, 16)}` || typeof skill.description !== 'string' || !skill.description.trim() || skill.description.length > 1024 || !Array.isArray(skill.files) || !Array.isArray(skill.sources) || !Array.isArray(skill.reviewReasons) || skill.reviewReasons.some(reason => typeof reason !== 'string') || typeof skill.reviewRequired !== 'boolean' || !['untrusted', 'trusted', 'quarantined'].includes(skill.runtimeTrust) || (skill.trustHash !== undefined && !/^[a-f0-9]{64}$/.test(skill.trustHash)) || (skill.syncApprovalHash !== undefined && !/^[a-f0-9]{64}$/.test(skill.syncApprovalHash)) || ids.has(skill.id)) throw new Error('Invalid skill registry record.');
        ids.add(skill.id);
        const paths = new Set<string>();
        for (const file of skill.files) {
          if (typeof file.path !== 'string' || isAbsolute(file.path) || file.path.includes('\\') || file.path.split('/').some(part => !part || part === '.' || part === '..') || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0 || paths.has(file.path)) throw new Error('Unsafe or duplicate skill file path or metadata in registry.');
          paths.add(file.path);
        }
        if (!skill.files.some(file => file.path === 'SKILL.md')) throw new Error('Registry record has no SKILL.md package file.');
        for (const source of skill.sources) if (typeof source.path !== 'string' || typeof source.harness !== 'string' || typeof source.firstSeen !== 'string' || (source.rootPath !== undefined && (typeof source.rootPath !== 'string' || !isAbsolute(source.rootPath)))) throw new Error('Invalid skill provenance record.');
      }
      if (version === 1) writeRegistry(registry, home);
      return registry;
    }
    throw new Error('Invalid skill registry format.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return { version: 2, skills: [] };
}

export function writeRegistry(registry: Registry, home = dataHome()): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const target = join(home, 'registry.json');
  const temporary = `${target}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(registry, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, target);
}

export function readTrustPolicy(home = dataHome()): TrustPolicy {
  const policy = readRegistry(home).trustPolicy;
  if (policy === undefined) return { version: 1, skills: {} };
  if (policy.version !== 1 || !policy.skills || typeof policy.skills !== 'object' || Array.isArray(policy.skills)) throw new Error('Invalid local trust policy.');
  for (const [id, entry] of Object.entries(policy.skills)) {
      const permissions = entry?.permissions;
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id) || !/^[a-f0-9]{64}$/.test(entry?.sha256 ?? '') || !permissions || ['instructionLoading', 'supportingResources', 'executableResources', 'privateGithubBackup'].some(key => typeof (permissions as unknown as Record<string, unknown>)[key] !== 'boolean')) throw new Error('Invalid local trust policy entry.');
  }
  if (!validTrustPreferences(policy)) throw new Error('Invalid local trust preferences.');
  return policy;
}

export function skillPermissions(skill: SkillRecord, home = dataHome(), policy = readTrustPolicy(home)): SkillPermissions {
  const configured = policy.skills[skill.id];
  if (configured) return configured.sha256 === skill.sha256 ? configured.permissions : { instructionLoading: false, supportingResources: false, executableResources: false, privateGithubBackup: false };
  const trusted = skill.runtimeTrust === 'trusted' && skill.trustHash === skill.sha256;
  return {
    instructionLoading: trusted,
    supportingResources: trusted,
    executableResources: false,
    privateGithubBackup: skill.syncApprovalHash === skill.sha256 && !skill.reviewRequired && skill.runtimeTrust !== 'quarantined'
  };
}

export function rebuildIndex(home = dataHome()): void {
  mkdirSync(dirname(join(home, 'index.sqlite')), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(home, 'index.sqlite'));
  try {
    db.exec('PRAGMA journal_mode = DELETE; CREATE TABLE IF NOT EXISTS skills (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, body TEXT NOT NULL, sha256 TEXT NOT NULL); CREATE VIRTUAL TABLE IF NOT EXISTS skill_search USING fts5(id UNINDEXED, name, description, body, tokenize="unicode61 remove_diacritics 2"); BEGIN IMMEDIATE; DELETE FROM skills; DELETE FROM skill_search;');
    const insertSkill = db.prepare('INSERT INTO skills VALUES (?, ?, ?, ?, ?)');
    const insertSearch = db.prepare('INSERT INTO skill_search VALUES (?, ?, ?, ?)');
    for (const skill of readRegistry(home).skills) {
      const packagePath = join(home, 'library', skill.id, skill.name);
      const body = readFileSync(join(packagePath, 'SKILL.md'), 'utf8');
      const searchable = skill.files.filter(file => /\.(?:md|txt|json|ya?ml|toml|html?|xml|[cm]?[jt]s|py|sh)$/i.test(file.path)).map(file => {
        const content = readFileSync(join(packagePath, file.path));
        return content.includes(0) ? '' : `${file.path}\n${content.toString('utf8')}`;
      }).join('\n').slice(0, 100_000);
      insertSkill.run(skill.id, skill.name, skill.description, body, skill.sha256);
      insertSearch.run(skill.id, skill.name, skill.description, searchable);
    }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* Schema creation can fail before the transaction starts. */ }
    throw error;
  } finally {
    db.close();
  }
}

export type HookActivity = {
  invokedAt: string;
  sessionHash?: string;
  selected: { id: string; sha256: string }[];
  delivered: { id: string; mode: 'instructions' | 'discovery' }[];
  skipped: { id: string; reason: string }[];
  estimatedTokens: number;
  latencyMs: number;
  error?: string;
  fallback?: string;
};

type HookActivityRow = { invoked_at: string; session_hash: string | null; selected: string; delivered: string; skipped: string; estimated_tokens: number; latency_ms: number; error: string | null; fallback: string | null };

function parseHookActivity(row: HookActivityRow): HookActivity | undefined {
  try {
    const selected = JSON.parse(row.selected) as HookActivity['selected'];
    const rawDelivered = JSON.parse(row.delivered) as (string | HookActivity['delivered'][number])[];
    const delivered = rawDelivered.map(item => typeof item === 'string' ? { id: item, mode: 'instructions' as const } : item);
    const skipped = JSON.parse(row.skipped) as HookActivity['skipped'];
    const validId = (id: unknown): boolean => typeof id === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id);
    if (typeof row.invoked_at !== 'string' || !Array.isArray(selected) || selected.some(item => !item || !validId(item.id) || !/^[a-f0-9]{64}$/.test(item.sha256)) || !Array.isArray(delivered) || delivered.some(item => !item || !validId(item.id) || !['instructions', 'discovery'].includes(item.mode)) || !Array.isArray(skipped) || skipped.some(item => !item || !validId(item.id) || typeof item.reason !== 'string') || !Number.isSafeInteger(row.estimated_tokens) || row.estimated_tokens < 0 || !Number.isFinite(row.latency_ms) || row.latency_ms < 0) return undefined;
    return { invokedAt: row.invoked_at, ...(row.session_hash ? { sessionHash: row.session_hash } : {}), selected, delivered, skipped, estimatedTokens: row.estimated_tokens, latencyMs: row.latency_ms, ...(row.error ? { error: row.error } : {}), ...(row.fallback ? { fallback: row.fallback } : {}) };
  } catch { return undefined; }
}

function hookActivity(home: string, limit: number, sessionHash?: string): HookActivity[] {
  const rows: HookActivityRow[] = [];
  for (const path of [join(home, 'hook-activity.sqlite'), join(home, 'index.sqlite')]) {
    if (!existsSync(path)) continue;
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hook_activity'").get()) continue;
      const query = sessionHash
        ? 'SELECT invoked_at, session_hash, selected, delivered, skipped, estimated_tokens, latency_ms, error, fallback FROM hook_activity WHERE session_hash = ? ORDER BY id DESC LIMIT ?'
        : 'SELECT invoked_at, session_hash, selected, delivered, skipped, estimated_tokens, latency_ms, error, fallback FROM hook_activity ORDER BY id DESC LIMIT ?';
      rows.push(...(sessionHash ? db.prepare(query).all(sessionHash, limit) : db.prepare(query).all(limit)) as HookActivityRow[]);
    } finally { db.close(); }
  }
  return rows.flatMap(row => { const activity = parseHookActivity(row); return activity ? [activity] : []; }).sort((a, b) => b.invokedAt.localeCompare(a.invokedAt));
}

export function isExecutableResource(path: string, packagePath?: string): boolean {
  if (/\.(?:sh|bash|zsh|fish|py|pyw|js|mjs|cjs|ts|tsx|jsx|rb|pl|php|ps1|bat|cmd|exe|bin|jar)$/i.test(path)) return true;
  try { return Boolean(packagePath && (statSync(join(packagePath, path)).mode & 0o111)); } catch { return false; }
}

export function recordHookActivity(activity: HookActivity, home = dataHome()): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(home, 'hook-activity.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS hook_activity (id INTEGER PRIMARY KEY, invoked_at TEXT NOT NULL, session_hash TEXT, selected TEXT NOT NULL, delivered TEXT NOT NULL, skipped TEXT NOT NULL, estimated_tokens INTEGER NOT NULL, latency_ms REAL NOT NULL, error TEXT, fallback TEXT); CREATE INDEX IF NOT EXISTS hook_activity_session_id ON hook_activity(session_hash, id)');
    db.prepare('INSERT INTO hook_activity (invoked_at, session_hash, selected, delivered, skipped, estimated_tokens, latency_ms, error, fallback) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(activity.invokedAt, activity.sessionHash ?? null, JSON.stringify(activity.selected), JSON.stringify(activity.delivered), JSON.stringify(activity.skipped), activity.estimatedTokens, activity.latencyMs, activity.error ?? null, activity.fallback ?? null);
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  } finally { db.close(); }
}

export function recentHookActivity(limit = 20, home = dataHome()): HookActivity[] {
  const boundedLimit = Number.isSafeInteger(limit) ? Math.max(1, Math.min(limit, 200)) : 20;
  return hookActivity(home, boundedLimit).slice(0, boundedLimit);
}

export function lastHookActivityForSession(sessionHash: string, home = dataHome()): HookActivity | undefined {
  if (!/^[a-f0-9]{64}$/.test(sessionHash)) return undefined;
  return hookActivity(home, 1, sessionHash)[0];
}

export type SearchHit = Pick<SkillRecord, 'id' | 'name' | 'description' | 'sha256'> & { score: number };

export function searchIndex(query: string, limit = 20, home = dataHome()): SearchHit[] {
  if (!query.trim()) throw new Error('Search query cannot be empty.');
  const db = new DatabaseSync(join(home, 'index.sqlite'), { readOnly: true });
  try {
    const terms = query.match(/[\p{L}\p{N}_-]+/gu) ?? [];
    if (!terms.length) return [];
    const phrases = terms.map(term => `"${term.replaceAll('"', '""')}"`);
    const select = 'SELECT s.id, s.name, s.description, s.sha256, bm25(skill_search, 0, 4, 2, 1) AS score FROM skill_search JOIN skills s USING (id) WHERE skill_search MATCH ? ORDER BY score, s.name, s.id LIMIT ?';
    const cap = Math.max(1, Math.min(limit, 100));
    if (phrases.length > 1) {
      const exact = db.prepare(select).all(phrases.join(' AND '), cap) as SearchHit[];
      if (exact.length) return exact;
    }
    return db.prepare(select).all(phrases.join(' OR '), cap) as SearchHit[];
  } finally { db.close(); }
}
