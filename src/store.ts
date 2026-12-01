import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { Registry, SkillRecord } from './types.js';

export const dataHome = (): string => process.env.SKILL_MANAGER_HOME ?? join(process.env.HOME ?? '.', '.local', 'share', 'skill-manager');

export function readRegistry(home = dataHome()): Registry {
  try {
    const value: unknown = JSON.parse(readFileSync(join(home, 'registry.json'), 'utf8'));
    if (typeof value === 'object' && value !== null && 'version' in value && 'skills' in value && Array.isArray(value.skills)) {
      const version = value.version;
      if (version !== 1 && version !== 2) throw new Error('Unsupported skill registry version.');
      const migrated = version === 1 ? { version: 2, skills: value.skills.map((skill: Record<string, unknown>) => ({ ...skill, runtimeTrust: 'untrusted', ...(skill.reviewRequired === false ? { syncApprovalHash: skill.sha256 } : {}) })) } : value;
      const registry = migrated as Registry;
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
