import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import type { CapabilityKind, Registry, SkillPermissions, SkillRecord, TrustPolicy } from './types.js';

const capabilityKinds: CapabilityKind[] = ['tool', 'mcp', 'prompt-command', 'shell-command', 'agent', 'subagent', 'plugin', 'hook'];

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
      if (version !== 1 && version !== 2 && version !== 3) throw new Error('Unsupported skill registry version.');
      const legacy = version === 1 ? { version: 2, skills: value.skills.map((skill: Record<string, unknown>) => ({ ...skill, runtimeTrust: 'untrusted', ...(skill.reviewRequired === false ? { syncApprovalHash: skill.sha256 } : {}) })) } : value;
      const migrated = legacy.version === 2 ? { ...legacy, version: 3, capabilities: [] } : legacy;
      const registry = migrated as Registry;
      if (!Array.isArray(registry.capabilities)) throw new Error('Invalid capability registry.');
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
      for (const capability of registry.capabilities) {
        if (!capabilityKinds.includes(capability.kind) || typeof capability.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(capability.name) || typeof capability.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(capability.sha256) || capability.id !== `${capability.kind}--${capability.name}--${capability.sha256.slice(0, 16)}` || typeof capability.description !== 'string' || !capability.description.trim() || capability.description.length > 1024 || !Array.isArray(capability.files) || !Array.isArray(capability.sources) || !Array.isArray(capability.reviewReasons) || capability.reviewReasons.some(reason => typeof reason !== 'string') || typeof capability.reviewRequired !== 'boolean' || !['untrusted', 'trusted', 'quarantined'].includes(capability.runtimeTrust) || [capability.trustHash, capability.activationHash, capability.syncApprovalHash].some(hash => hash !== undefined && !/^[a-f0-9]{64}$/.test(hash))) throw new Error('Invalid capability registry record.');
        const paths = new Set<string>();
        for (const file of capability.files) {
          if (typeof file.path !== 'string' || isAbsolute(file.path) || file.path.includes('\\') || file.path.split('/').some(part => !part || part === '.' || part === '..') || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0 || paths.has(file.path)) throw new Error('Unsafe or duplicate capability file path or metadata in registry.');
          paths.add(file.path);
        }
        if (!capability.files.length || !capability.sources.every(source => typeof source.path === 'string' && typeof source.harness === 'string' && typeof source.firstSeen === 'string')) throw new Error('Invalid capability package files or provenance.');
      }
      if (version !== 3) writeRegistry(registry, home);
      return registry;
    }
    throw new Error('Invalid skill registry format.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return { version: 3, skills: [], capabilities: [] };
}

export function writeRegistry(registry: Registry, home = dataHome(), expectedRevision?: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const target = join(home, 'registry.json');
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(registry, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    const signature = fileSignature(temporary);
    if (expectedRevision !== undefined && registrySignature(home) !== expectedRevision) throw new Error('Registry changed during this operation; retry against the latest revision.');
    renameSync(temporary, target);
    syncRegistryIndex(registry, home, signature);
  } finally { rmSync(temporary, { force: true }); }
}

function ensureIndexSchema(db: DatabaseSync): void {
  db.exec('CREATE TABLE IF NOT EXISTS skills (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, body TEXT NOT NULL, sha256 TEXT NOT NULL); CREATE VIRTUAL TABLE IF NOT EXISTS skill_search USING fts5(id UNINDEXED, name, description, body, tokenize="unicode61 remove_diacritics 2"); CREATE TABLE IF NOT EXISTS index_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
  const columns = new Set((db.prepare('PRAGMA table_info(skills)').all() as { name: string }[]).map(column => column.name));
  if (!columns.has('record_json')) db.exec("ALTER TABLE skills ADD COLUMN record_json TEXT NOT NULL DEFAULT '{}'");
  if (!columns.has('runtime_trusted')) db.exec('ALTER TABLE skills ADD COLUMN runtime_trusted INTEGER NOT NULL DEFAULT 0');
  if (!columns.has('instruction_loading')) db.exec('ALTER TABLE skills ADD COLUMN instruction_loading INTEGER NOT NULL DEFAULT 0');
  if (!columns.has('preferred')) db.exec('ALTER TABLE skills ADD COLUMN preferred INTEGER NOT NULL DEFAULT 0');
}

function fileSignature(path: string): string {
  const file = statSync(path, { bigint: true });
  return `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}`;
}
const registrySignature = (home: string): string => fileSignature(join(home, 'registry.json'));
export const registryRevision = (home = dataHome()): string => registrySignature(home);

function preferredIds(registry: Registry): Set<string> {
  return new Set([...(registry.trustPolicy?.preferredSkills ?? []), ...Object.values(registry.trustPolicy?.preferredPacks ?? {}).flat()]);
}

function updateIndexMetadata(db: DatabaseSync, registry: Registry, signature: string, home: string): { indexed: number; updated: number } {
  const update = db.prepare('UPDATE skills SET record_json = ?, runtime_trusted = ?, instruction_loading = ?, preferred = ? WHERE id = ?');
  const preferred = preferredIds(registry);
  let updated = 0;
  for (const skill of registry.skills) {
    const trusted = skill.runtimeTrust === 'trusted' && skill.trustHash === skill.sha256;
    const permissions = skillPermissions(skill, home, registry.trustPolicy ?? { version: 1, skills: {} });
    updated += Number(update.run(JSON.stringify(skill), Number(trusted), Number(trusted && permissions.instructionLoading), Number(preferred.has(skill.id)), skill.id).changes);
  }
  const indexed = Number((db.prepare('SELECT count(*) AS count FROM skills').get() as { count: number }).count);
  if (updated === registry.skills.length && indexed === registry.skills.length) {
    db.prepare('INSERT INTO index_state (key, value) VALUES (\'registry_signature\', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(signature);
  }
  db.prepare('INSERT INTO index_state (key, value) VALUES (\'registry_count\', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(String(registry.skills.length));
  return { indexed, updated };
}

function syncRegistryIndex(registry: Registry, home: string, signature: string): void {
  const path = join(home, 'index.sqlite');
  if (!existsSync(path)) return;
  const db = new DatabaseSync(path);
  let rebuild = false;
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    ensureIndexSchema(db);
    db.exec('BEGIN IMMEDIATE;');
    if (registrySignature(home) !== signature) { db.exec('ROLLBACK;'); return; }
    const state = updateIndexMetadata(db, registry, signature, home);
    rebuild = state.updated !== state.indexed || state.indexed > registry.skills.length;
    if (registrySignature(home) !== signature) { db.exec('ROLLBACK;'); rebuild = false; }
    else if (rebuild) db.exec('ROLLBACK;');
    else db.exec('COMMIT;');
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { /* Preserve the original index error. */ }
    throw error;
  } finally { db.close(); }
  if (rebuild) rebuildIndex(home);
}

function syncIndexIfStale(home: string): void {
  const db = new DatabaseSync(join(home, 'index.sqlite'));
  let needsRebuild = false;
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    ensureIndexSchema(db);
    const signature = registrySignature(home);
    const current = db.prepare("SELECT value FROM index_state WHERE key = 'registry_signature'").get() as { value: string } | undefined;
    if (current?.value !== signature) {
      const registry = readRegistry(home);
      if (registrySignature(home) !== signature) throw new Error('Registry changed during index refresh; retry the search.');
      db.exec('BEGIN IMMEDIATE;');
      if (registrySignature(home) !== signature) { db.exec('ROLLBACK;'); throw new Error('Registry changed during index refresh; retry the search.'); }
      const state = updateIndexMetadata(db, registry, signature, home);
      if (state.updated !== state.indexed || state.indexed > registry.skills.length) { db.exec('ROLLBACK;'); needsRebuild = true; }
      else if (state.indexed !== registry.skills.length) { db.exec('ROLLBACK;'); throw new Error('Search index is incomplete; run `skill-manager index rebuild`.'); }
      else {
        if (registrySignature(home) !== signature) { db.exec('ROLLBACK;'); throw new Error('Registry changed during index refresh; retry the search.'); }
        db.exec('COMMIT;');
        if (registrySignature(home) !== signature) throw new Error('Registry changed during index refresh; retry the search.');
      }
    }
    if (!needsRebuild) {
      const expected = Number((db.prepare("SELECT value FROM index_state WHERE key = 'registry_count'").get() as { value: string } | undefined)?.value ?? '-1');
      const indexed = Number((db.prepare('SELECT count(*) AS count FROM skills').get() as { count: number }).count);
      if (indexed !== expected) throw new Error('Search index is incomplete; run `skill-manager index rebuild`.');
    }
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { /* No transaction may be active. */ }
    throw error;
  } finally { db.close(); }
  if (needsRebuild) rebuildIndex(home);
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

function searchableContent(skill: SkillRecord, home: string): { body: string; searchable: string } {
  const packagePath = join(home, 'library', skill.id, skill.name);
  const body = readFileSync(join(packagePath, 'SKILL.md'), 'utf8');
  const searchable = skill.files.filter(file => /\.(?:md|txt|json|ya?ml|toml|html?|xml|[cm]?[jt]s|py|sh)$/i.test(file.path)).map(file => {
    const content = readFileSync(join(packagePath, file.path));
    return content.includes(0) ? '' : `${file.path}\n${content.toString('utf8')}`;
  }).join('\n').slice(0, 100_000);
  return { body, searchable };
}

function insertIndexedSkill(db: DatabaseSync, skill: SkillRecord, registry: Registry, home: string): void {
  const { body, searchable } = searchableContent(skill, home);
  const trusted = skill.runtimeTrust === 'trusted' && skill.trustHash === skill.sha256;
  const permissions = skillPermissions(skill, home, registry.trustPolicy ?? { version: 1, skills: {} });
  const preferred = preferredIds(registry).has(skill.id);
  db.prepare('INSERT OR REPLACE INTO skills (id, name, description, body, sha256, record_json, runtime_trusted, instruction_loading, preferred) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(skill.id, skill.name, skill.description, body, skill.sha256, JSON.stringify(skill), Number(trusted), Number(trusted && permissions.instructionLoading), Number(preferred));
  db.prepare('DELETE FROM skill_search WHERE id = ?').run(skill.id);
  db.prepare('INSERT INTO skill_search VALUES (?, ?, ?, ?)').run(skill.id, skill.name, skill.description, searchable);
}

export function indexSkills(skills: SkillRecord[], home = dataHome()): void {
  if (!skills.length) return;
  const before = registrySignature(home);
  const registry = readRegistry(home);
  const signature = registrySignature(home);
  if (before !== signature) throw new Error('Registry changed during incremental indexing; retry the import.');
  const records = new Map(registry.skills.map(skill => [skill.id, skill]));
  const db = new DatabaseSync(join(home, 'index.sqlite'));
  let needsRebuild = false;
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    ensureIndexSchema(db);
    const indexedBefore = Number((db.prepare('SELECT count(*) AS count FROM skills').get() as { count: number }).count);
    if (indexedBefore !== registry.skills.length - skills.length) needsRebuild = true;
    else {
      db.exec('BEGIN IMMEDIATE;');
      for (const item of skills) {
        const skill = records.get(item.id);
        if (!skill || skill.sha256 !== item.sha256) throw new Error(`Cannot index stale package metadata: ${item.id}`);
        insertIndexedSkill(db, skill, registry, home);
      }
      if (registrySignature(home) !== signature) throw new Error('Registry changed during incremental indexing; retry the import.');
      db.prepare('INSERT INTO index_state (key, value) VALUES (\'registry_signature\', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(signature);
      db.prepare('INSERT INTO index_state (key, value) VALUES (\'registry_count\', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(String(registry.skills.length));
      db.exec('COMMIT;');
    }
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { /* Preserve the original index error. */ }
    throw error;
  } finally { db.close(); }
  if (needsRebuild) rebuildIndex(home);
}

export function rebuildIndex(home = dataHome()): void {
  mkdirSync(dirname(join(home, 'index.sqlite')), { recursive: true, mode: 0o700 });
  const signature = registrySignature(home);
  const registry = readRegistry(home);
  if (registrySignature(home) !== signature) throw new Error('Registry changed during index rebuild; retry the rebuild.');
  const db = new DatabaseSync(join(home, 'index.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    ensureIndexSchema(db);
    db.exec('BEGIN IMMEDIATE; DELETE FROM skills; DELETE FROM skill_search;');
    for (const skill of registry.skills) insertIndexedSkill(db, skill, registry, home);
    db.prepare('INSERT INTO index_state (key, value) VALUES (\'registry_signature\', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(signature);
    db.prepare('INSERT INTO index_state (key, value) VALUES (\'registry_count\', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(String(registry.skills.length));
    if (registrySignature(home) !== signature) throw new Error('Registry changed during index rebuild; retry the rebuild.');
    db.exec('COMMIT;');
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { /* Schema creation can fail before the transaction starts. */ }
    throw error;
  } finally { db.close(); }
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

type IndexedSearchRow = SearchHit & { record_json: string; preferred: number };

function searchRows(query: string, limit: number, home: string, trustedOnly: boolean): IndexedSearchRow[] {
  if (!query.trim()) throw new Error('Search query cannot be empty.');
  syncIndexIfStale(home);
  const db = new DatabaseSync(join(home, 'index.sqlite'), { readOnly: true });
  try {
    return withCurrentIndex(db, home, () => {
      const terms = query.match(/[\p{L}\p{N}_-]+/gu) ?? [];
      if (!terms.length) return [];
      const phrases = terms.map(term => `"${term.replaceAll('"', '""')}"*`);
      const trusted = trustedOnly ? ' AND s.runtime_trusted = 1 AND s.instruction_loading = 1' : '';
      const select = `SELECT s.id, s.name, s.description, s.sha256, s.record_json, s.preferred, bm25(skill_search, 0, 4, 2, 1) AS score FROM skill_search JOIN skills s USING (id) WHERE skill_search MATCH ?${trusted} ORDER BY score, s.name, s.id LIMIT ?`;
      const cap = Math.max(1, Math.min(limit, 100));
      if (phrases.length > 1) {
        const exact = db.prepare(select).all(phrases.join(' AND '), cap) as IndexedSearchRow[];
        if (exact.length) return exact;
      }
      return db.prepare(select).all(phrases.join(' OR '), cap) as IndexedSearchRow[];
    });
  } finally { db.close(); }
}

function withCurrentIndex<T>(db: DatabaseSync, home: string, query: () => T): T {
  const signature = registrySignature(home);
  db.exec('BEGIN;');
  try {
    const indexed = db.prepare("SELECT value FROM index_state WHERE key = 'registry_signature'").get() as { value: string } | undefined;
    if (indexed?.value !== signature) throw new Error('Search index changed; retry the search.');
    const result = query();
    if (registrySignature(home) !== signature) throw new Error('Registry changed during search; retry the request.');
    db.exec('COMMIT;');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { /* Preserve the original query error. */ }
    throw error;
  }
}

export function searchIndex(query: string, limit = 20, home = dataHome(), trustedOnly = false): SearchHit[] {
  return searchRows(query, limit, home, trustedOnly).map(({ record_json: _record, preferred: _preferred, ...hit }) => hit);
}

export function searchTrustedSkills(query: string, limit = 100, home = dataHome()): (SearchHit & { preferred: boolean; skill: SkillRecord })[] {
  return searchRows(query, limit, home, true).map(({ record_json, preferred, ...hit }) => ({ ...hit, preferred: preferred === 1, skill: JSON.parse(record_json) as SkillRecord }));
}

export function indexedTrustedSkill(id: string, home = dataHome()): SkillRecord | undefined {
  syncIndexIfStale(home);
  const db = new DatabaseSync(join(home, 'index.sqlite'), { readOnly: true });
  try { return withCurrentIndex(db, home, () => {
    const row = db.prepare('SELECT record_json FROM skills WHERE id = ? AND runtime_trusted = 1 AND instruction_loading = 1').get(id) as { record_json: string } | undefined;
    if (!row) return undefined;
    const skill = JSON.parse(row.record_json) as SkillRecord;
    return skill.runtimeTrust === 'trusted' && skill.trustHash === skill.sha256 ? skill : undefined;
  }); } finally { db.close(); }
}

export function findIndexedTrustedSkill(reference: string, home = dataHome()): SkillRecord | undefined {
  syncIndexIfStale(home);
  const db = new DatabaseSync(join(home, 'index.sqlite'), { readOnly: true });
  try { return withCurrentIndex(db, home, () => {
    const row = db.prepare('SELECT record_json FROM skills WHERE (id = ? OR name = ?) AND runtime_trusted = 1 AND instruction_loading = 1 ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, id LIMIT 1').get(reference, reference, reference) as { record_json: string } | undefined;
    if (!row) return undefined;
    const skill = JSON.parse(row.record_json) as SkillRecord;
    return skill.runtimeTrust === 'trusted' && skill.trustHash === skill.sha256 ? skill : undefined;
  }); } finally { db.close(); }
}
