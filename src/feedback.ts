import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { dataHome } from './store.js';

export type SkillFeedback = {
  id: string;
  caseId: string;
  runId?: string;
  harness: string;
  outcome: 'pass' | 'fail';
  answerCheckStatus: 'pass' | 'fail' | 'not-evaluated';
  failedMustContainCount: number;
  matchedMustNotContainCount: number;
  createdAt: string;
};

const databasePath = (home: string): string => join(home, 'feedback.sqlite');
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const caseId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function writableDb(home: string): DatabaseSync {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const path = databasePath(home);
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS skill_feedback (id TEXT PRIMARY KEY, case_id TEXT NOT NULL, run_id TEXT, harness TEXT NOT NULL, outcome TEXT NOT NULL CHECK(outcome IN (\'pass\',\'fail\')), answer_check_status TEXT NOT NULL CHECK(answer_check_status IN (\'pass\',\'fail\',\'not-evaluated\')), failed_must_contain_count INTEGER NOT NULL, matched_must_not_contain_count INTEGER NOT NULL, created_at TEXT NOT NULL); CREATE INDEX IF NOT EXISTS skill_feedback_case_id ON skill_feedback(case_id, created_at);');
    chmodSync(path, 0o600);
    return db;
  } catch (error) { db.close(); throw error; }
}

export function recordSkillFeedback(input: Omit<SkillFeedback, 'id' | 'createdAt'>, home = dataHome()): SkillFeedback {
  if (!input || typeof input.caseId !== 'string' || !caseId.test(input.caseId) || input.runId !== undefined && (typeof input.runId !== 'string' || !uuid.test(input.runId)) || typeof input.harness !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(input.harness) || !['pass', 'fail'].includes(input.outcome) || !['pass', 'fail', 'not-evaluated'].includes(input.answerCheckStatus) || !Number.isSafeInteger(input.failedMustContainCount) || input.failedMustContainCount < 0 || input.failedMustContainCount > 10 || !Number.isSafeInteger(input.matchedMustNotContainCount) || input.matchedMustNotContainCount < 0 || input.matchedMustNotContainCount > 10) throw new Error('Invalid skill feedback.');
  const record: SkillFeedback = { id: randomUUID(), ...input, createdAt: new Date().toISOString() };
  const db = writableDb(home);
  try {
    db.exec('BEGIN IMMEDIATE;');
    db.prepare('INSERT INTO skill_feedback VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(record.id, record.caseId, record.runId ?? null, record.harness, record.outcome, record.answerCheckStatus, record.failedMustContainCount, record.matchedMustNotContainCount, record.createdAt);
    db.exec('DELETE FROM skill_feedback WHERE id NOT IN (SELECT id FROM skill_feedback ORDER BY created_at DESC LIMIT 5000); COMMIT;');
  } catch (error) { try { db.exec('ROLLBACK;'); } catch {} throw error; }
  finally { db.close(); }
  return record;
}

export function recentSkillFeedback(limit = 100, home = dataHome()): SkillFeedback[] {
  const path = databasePath(home);
  if (!existsSync(path)) return [];
  const bounded = Number.isSafeInteger(limit) ? Math.max(1, Math.min(limit, 5000)) : 100;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='skill_feedback'").get()) return [];
    const rows = db.prepare('SELECT * FROM skill_feedback ORDER BY created_at DESC LIMIT ?').all(bounded) as { id: string; case_id: string; run_id: string | null; harness: string; outcome: 'pass' | 'fail'; answer_check_status: SkillFeedback['answerCheckStatus']; failed_must_contain_count: number; matched_must_not_contain_count: number; created_at: string }[];
    return rows.flatMap(row => {
      if (!uuid.test(row.id) || !caseId.test(row.case_id) || row.run_id !== null && !uuid.test(row.run_id) || !/^[a-z][a-z0-9-]{0,31}$/.test(row.harness) || !['pass', 'fail'].includes(row.outcome) || !['pass', 'fail', 'not-evaluated'].includes(row.answer_check_status) || !Number.isSafeInteger(row.failed_must_contain_count) || row.failed_must_contain_count < 0 || row.failed_must_contain_count > 10 || !Number.isSafeInteger(row.matched_must_not_contain_count) || row.matched_must_not_contain_count < 0 || row.matched_must_not_contain_count > 10 || !Number.isFinite(Date.parse(row.created_at))) return [];
      return [{ id: row.id, caseId: row.case_id, ...(row.run_id ? { runId: row.run_id } : {}), harness: row.harness, outcome: row.outcome, answerCheckStatus: row.answer_check_status, failedMustContainCount: row.failed_must_contain_count, matchedMustNotContainCount: row.matched_must_not_contain_count, createdAt: row.created_at }];
    });
  } finally { db.close(); }
}

export function deleteSkillFeedback(id: string, home = dataHome()): boolean {
  if (!uuid.test(id)) throw new Error('Invalid feedback ID.');
  const path = databasePath(home);
  if (!existsSync(path)) return false;
  const db = new DatabaseSync(path);
  try { return Number(db.prepare('DELETE FROM skill_feedback WHERE id = ?').run(id).changes) > 0; }
  finally { db.close(); }
}
