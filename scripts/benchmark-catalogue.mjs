import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

const defaultSizes = [10_000, 100_000, 1_000_000];
const sizes = process.argv.slice(2).length ? process.argv.slice(2).map(Number) : defaultSizes;
if (sizes.some(size => !Number.isSafeInteger(size) || size < 1 || size > 1_000_000)) throw new Error('Catalogue sizes must be integers from 1 to 1,000,000.');

function measure(size) {
  const home = mkdtempSync(join(tmpdir(), 'skill-manager-benchmark-'));
  const db = new DatabaseSync(join(home, 'index.sqlite'));
  try {
    db.exec('PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; CREATE TABLE skills (id TEXT PRIMARY KEY, name TEXT NOT NULL, runtime_trusted INTEGER NOT NULL); CREATE VIRTUAL TABLE skill_search USING fts5(id UNINDEXED, name, description, body); INSERT INTO skill_search(skill_search, rank) VALUES (\'rank\', \'bm25(0,4,2,1)\');');
    const insertSkill = db.prepare('INSERT INTO skills VALUES (?, ?, ?)');
    const insertSearch = db.prepare('INSERT INTO skill_search VALUES (?, ?, ?, ?)');
    const started = performance.now();
    db.exec('BEGIN');
    for (let index = 0; index < size; index++) {
      const id = `synthetic-${index.toString().padStart(7, '0')}`;
      const name = `synthetic-${index}`;
      insertSkill.run(id, name, index % 5 === 0 ? 0 : 1);
      insertSearch.run(id, name, 'catalogue benchmark capability', 'bounded trusted catalogue benchmark search');
    }
    db.exec('COMMIT');
    const buildMs = Math.round((performance.now() - started) * 100) / 100;
    const query = db.prepare('SELECT s.id FROM skill_search JOIN skills s USING (id) WHERE skill_search MATCH ? AND s.runtime_trusted = 1 ORDER BY rank LIMIT 25');
    const samples = [];
    let resultCount = 0;
    for (let index = 0; index < 20; index++) {
      const before = performance.now();
      const rows = query.all('"bounded" AND "trusted" AND "catalogue"');
      samples.push(performance.now() - before);
      assert.ok(rows.length <= 25);
      assert.ok(rows.every(row => Number(db.prepare('SELECT runtime_trusted FROM skills WHERE id = ?').get(row.id).runtime_trusted) === 1));
      resultCount = rows.length;
    }
    samples.sort((a, b) => a - b);
    const percentile = (fraction) => Math.round(samples[Math.ceil(samples.length * fraction) - 1] * 100) / 100;
    return { entries: size, buildMs, queryP50Ms: percentile(0.5), queryP95Ms: percentile(0.95), resultsPerQuery: resultCount, resultLimit: 25 };
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
}

console.log(JSON.stringify({ method: 'synthetic SQLite FTS5, 20 warmed trusted searches, local temporary catalogue', results: sizes.map(measure) }, null, 2));
