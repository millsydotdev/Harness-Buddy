import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runtimeEligibility } from './lifecycle-state.js';
import { dataHome, readRegistry, searchTrustedSkills } from './store.js';

export type VectorProvider = 'local-ngrams' | 'ollama';
export type EmbedderFn = (text: string) => Promise<number[]>;

export type HybridSearchHit = {
  id: string;
  name: string;
  description: string;
  ftsRank: number | null;
  vectorScore: number | null;
  rrfScore: number;
};

const DIMS = 256;
const vectorsDbPath = (home: string): string => join(home, 'vectors.sqlite');
const allowedLoopbackHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function openVectorsDb(home: string): DatabaseSync {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(vectorsDbPath(home));
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS skill_vectors (
      skill_id TEXT PRIMARY KEY,
      sha256 TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      dims INTEGER NOT NULL,
      vector_json TEXT NOT NULL,
      indexed_at TEXT NOT NULL
    );
  `);
  return db;
}

/**
 * Deterministic, zero-dependency local semantic-neighbor vectorizer combining word stems
 * and character trigrams into an L2-normalized 256-dim vector. Works 100% offline.
 */
export function localNgramEmbed(text: string): number[] {
  const vec = new Float64Array(DIMS);
  const normalized = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!normalized) return Array.from(vec);
  const tokens = normalized.split(' ').filter(t => t.length >= 2);
  const addFeature = (feat: string, weight: number): void => {
    let h = 2166136261;
    for (let i = 0; i < feat.length; i++) {
      h ^= feat.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const idx = (h >>> 0) % DIMS;
    const sign = ((h >>> 16) & 1) === 0 ? 1 : -1;
    vec[idx] = (vec[idx] ?? 0) + sign * weight;
  };
  for (const tok of tokens) {
    addFeature(`w:${tok}`, 2.5);
    if (tok.length >= 4) addFeature(`p:${tok.slice(0, 4)}`, 1.5);
    const padded = `^${tok}$`;
    for (let i = 0; i + 3 <= padded.length; i++) {
      addFeature(`g:${padded.slice(i, i + 3)}`, 1.0);
    }
  }
  let norm = 0;
  for (let i = 0; i < DIMS; i++) norm += vec[i]! * vec[i]!;
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < DIMS; i++) vec[i] = vec[i]! / norm;
  }
  return Array.from(vec);
}

async function ollamaEmbed(text: string, endpoint: string, model: string): Promise<number[]> {
  const parsed = new URL(endpoint);
  if (!allowedLoopbackHosts.has(parsed.hostname)) {
    throw new Error(`Local embedding endpoint must bind to loopback (127.0.0.1/localhost/::1); refused "${parsed.hostname}".`);
  }
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, prompt: text })
  });
  if (!res.ok) throw new Error(`Ollama embeddings endpoint returned HTTP ${res.status}.`);
  const data = await res.json() as { embedding?: number[] };
  if (!Array.isArray(data.embedding) || !data.embedding.length) {
    throw new Error('Ollama embeddings response missing numeric embedding array.');
  }
  return data.embedding;
}

function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < len; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    na += av * av;
    nb += bv * bv;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

/**
 * Indexes all runtime-eligible trusted skills into `vectors.sqlite` using either the offline
 * `local-ngrams` embedder or an opt-in local loopback Ollama model.
 */
export async function indexSkillVectors(options: {
  provider?: VectorProvider;
  endpoint?: string;
  model?: string;
  embedder?: EmbedderFn;
  home?: string;
} = {}): Promise<{ indexed: number; skipped: number; provider: VectorProvider; model: string }> {
  const home = options.home ?? dataHome();
  const provider: VectorProvider = options.provider ?? 'local-ngrams';
  const endpoint = options.endpoint ?? 'http://127.0.0.1:11434/api/embeddings';
  const model = options.model ?? (provider === 'ollama' ? 'nomic-embed-text' : 'local-trigram-256');
  const embed: EmbedderFn = options.embedder
    ?? (provider === 'ollama' ? (text => ollamaEmbed(text, endpoint, model)) : (async text => localNgramEmbed(text)));

  const registry = readRegistry(home);
  const eligible = registry.skills.filter(s => runtimeEligibility(registry, s).eligible);
  const db = openVectorsDb(home);
  let indexed = 0;
  let skipped = 0;
  try {
    const existingRows = db.prepare('SELECT skill_id, sha256, provider, model FROM skill_vectors').all() as { skill_id: string; sha256: string; provider: string; model: string }[];
    const existingMap = new Map(existingRows.map(r => [r.skill_id, r]));
    const activeIds = new Set(eligible.map(s => s.id));
    for (const row of existingRows) {
      if (!activeIds.has(row.skill_id)) db.prepare('DELETE FROM skill_vectors WHERE skill_id = ?').run(row.skill_id);
    }

    const upsert = db.prepare(`
      INSERT INTO skill_vectors (skill_id, sha256, provider, model, dims, vector_json, indexed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(skill_id) DO UPDATE SET
        sha256 = excluded.sha256, provider = excluded.provider, model = excluded.model,
        dims = excluded.dims, vector_json = excluded.vector_json, indexed_at = excluded.indexed_at
    `);
    for (const skill of eligible) {
      const prev = existingMap.get(skill.id);
      if (prev && prev.sha256 === skill.sha256 && prev.provider === provider && prev.model === model) {
        skipped++;
        continue;
      }
      const vec = await embed(`${skill.name} ${skill.description}`);
      upsert.run(skill.id, skill.sha256, provider, model, vec.length, JSON.stringify(vec), new Date().toISOString());
      indexed++;
    }
    return { indexed, skipped, provider, model };
  } finally {
    db.close();
  }
}

export function vectorIndexStatus(home = dataHome()): { present: boolean; count: number; providers: string[] } {
  if (!existsSync(vectorsDbPath(home))) return { present: false, count: 0, providers: [] };
  const db = openVectorsDb(home);
  try {
    const rows = db.prepare('SELECT provider, COUNT(*) as cnt FROM skill_vectors GROUP BY provider').all() as { provider: string; cnt: number }[];
    return {
      present: true,
      count: rows.reduce((s, r) => s + r.cnt, 0),
      providers: rows.map(r => r.provider)
    };
  } finally {
    db.close();
  }
}

/**
 * Incrementally updates or removes one skill's local-ngrams vector when `vectors.sqlite` already exists.
 * Zero-cost no-op if the user has not enabled vector indexing.
 */
export function syncSkillVectorIncremental(
  skill: { id: string; name: string; description: string; sha256: string; eligible: boolean },
  home = dataHome()
): boolean {
  if (!existsSync(vectorsDbPath(home))) return false;
  const db = openVectorsDb(home);
  try {
    if (!skill.eligible) {
      db.prepare('DELETE FROM skill_vectors WHERE skill_id = ?').run(skill.id);
      return true;
    }
    const vec = localNgramEmbed(`${skill.name} ${skill.description}`);
    db.prepare(`
      INSERT INTO skill_vectors (skill_id, sha256, provider, model, dims, vector_json, indexed_at)
      VALUES (?, ?, 'local-ngrams', 'local-trigram-256', ?, ?, ?)
      ON CONFLICT(skill_id) DO UPDATE SET
        sha256 = excluded.sha256, dims = excluded.dims, vector_json = excluded.vector_json, indexed_at = excluded.indexed_at
    `).run(skill.id, skill.sha256, vec.length, JSON.stringify(vec), new Date().toISOString());
    return true;
  } finally {
    db.close();
  }
}

/**
 * Synchronous local-ngrams vector similarity lookup used by `resolveSkills` when `vectors.sqlite` exists.
 */
export function localVectorCandidateScores(query: string, home = dataHome(), limit = 15): { id: string; sha256: string; score: number }[] {
  if (!existsSync(vectorsDbPath(home))) return [];
  const qVec = localNgramEmbed(query);
  const db = openVectorsDb(home);
  try {
    const rows = db.prepare("SELECT skill_id, sha256, vector_json FROM skill_vectors WHERE provider = 'local-ngrams'").all() as { skill_id: string; sha256: string; vector_json: string }[];
    return rows
      .map(r => ({ id: r.skill_id, sha256: r.sha256, score: cosineSimilarity(qVec, JSON.parse(r.vector_json) as number[]) }))
      .filter(r => r.score >= 0.15)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  } finally {
    db.close();
  }
}

/**
 * Hybrid FTS5 + local vector search fused via Reciprocal Rank Fusion (RRF).
 * Always returns only currently runtime-eligible trusted skills.
 */
export async function hybridSearchSkills(
  query: string,
  options: {
    limit?: number;
    provider?: VectorProvider;
    endpoint?: string;
    model?: string;
    embedder?: EmbedderFn;
    home?: string;
  } = {}
): Promise<HybridSearchHit[]> {
  const home = options.home ?? dataHome();
  const limit = Math.max(1, Math.min(20, options.limit ?? 10));
  const provider: VectorProvider = options.provider ?? 'local-ngrams';
  const endpoint = options.endpoint ?? 'http://127.0.0.1:11434/api/embeddings';
  const model = options.model ?? (provider === 'ollama' ? 'nomic-embed-text' : 'local-trigram-256');
  const embed: EmbedderFn = options.embedder
    ?? (provider === 'ollama' ? (text => ollamaEmbed(text, endpoint, model)) : (async text => localNgramEmbed(text)));

  const registry = readRegistry(home);
  const eligibleMap = new Map(registry.skills.filter(s => runtimeEligibility(registry, s).eligible).map(s => [s.id, s]));

  // 1. Zero-model FTS5 fast-path hits.
  const ftsHits = searchTrustedSkills(query, limit * 2, home).filter(h => eligibleMap.has(h.id));
  const ftsRankById = new Map<string, number>();
  ftsHits.forEach((h, idx) => ftsRankById.set(h.id, idx + 1));

  // 2. Local vector similarity hits (if vectors.sqlite exists).
  const vecScoreById = new Map<string, number>();
  const vecRankById = new Map<string, number>();
  if (existsSync(vectorsDbPath(home))) {
    const qVec = await embed(query);
    const db = openVectorsDb(home);
    try {
      const rows = db.prepare('SELECT skill_id, sha256, vector_json FROM skill_vectors WHERE provider = ? AND model = ?').all(provider, model) as { skill_id: string; sha256: string; vector_json: string }[];
      const scored = rows
        .filter(r => {
          const s = eligibleMap.get(r.skill_id);
          return Boolean(s && s.sha256 === r.sha256);
        })
        .map(r => ({ id: r.skill_id, score: cosineSimilarity(qVec, JSON.parse(r.vector_json) as number[]) }))
        .filter(r => r.score > 0.05)
        .sort((a, b) => b.score - a.score);
      scored.forEach((item, idx) => {
        vecScoreById.set(item.id, Number(item.score.toFixed(4)));
        vecRankById.set(item.id, idx + 1);
      });
    } finally {
      db.close();
    }
  }

  // 3. Reciprocal Rank Fusion (k = 60).
  const candidateIds = new Set<string>([...ftsRankById.keys(), ...vecRankById.keys()]);
  const fused: HybridSearchHit[] = [];
  for (const id of candidateIds) {
    const skill = eligibleMap.get(id);
    if (!skill) continue;
    const ftsRank = ftsRankById.get(id) ?? null;
    const vecRank = vecRankById.get(id) ?? null;
    const rrfScore = (ftsRank !== null ? 1 / (60 + ftsRank) : 0) + (vecRank !== null ? 1 / (60 + vecRank) : 0);
    fused.push({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      ftsRank,
      vectorScore: vecScoreById.get(id) ?? null,
      rrfScore: Number(rrfScore.toFixed(6))
    });
  }
  return fused
    .sort((a, b) => b.rrfScore - a.rrfScore || a.name.localeCompare(b.name))
    .slice(0, limit);
}
