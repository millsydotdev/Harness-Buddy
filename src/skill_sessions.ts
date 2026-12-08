import { createHash, randomUUID, type Hash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dataHome } from './store.js';

export type PersistedReceiptRecord = {
  sessionId: string;
  projectId: string | null;
  skillId: string;
  skillName: string;
  kind: string;
  sha256: string;
  completedAt: string;
};

const receiptsDbPath = (home: string): string => join(home, 'receipts.sqlite');

function openReceiptsDb(home: string): DatabaseSync {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(receiptsDbPath(home));
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS completed_receipts (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      project_id TEXT,
      skill_id TEXT NOT NULL,
      skill_name TEXT NOT NULL,
      kind TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      completed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_receipts_completed ON completed_receipts(completed_at DESC);
  `);
  return db;
}

export function listCompletedSkillReceipts(options: { home?: string; sinceIso?: string; limit?: number } = {}): PersistedReceiptRecord[] {
  const home = options.home ?? dataHome();
  if (!existsSync(receiptsDbPath(home))) return [];
  const db = openReceiptsDb(home);
  try {
    const limit = Math.max(1, Math.min(200, options.limit ?? 100));
    const rows = options.sinceIso
      ? db.prepare('SELECT session_id, project_id, skill_id, skill_name, kind, sha256, completed_at FROM completed_receipts WHERE completed_at >= ? ORDER BY completed_at DESC LIMIT ?').all(options.sinceIso, limit)
      : db.prepare('SELECT session_id, project_id, skill_id, skill_name, kind, sha256, completed_at FROM completed_receipts ORDER BY completed_at DESC LIMIT ?').all(limit);
    return (rows as { session_id: string; project_id: string | null; skill_id: string; skill_name: string; kind: string; sha256: string; completed_at: string }[]).map(r => ({
      sessionId: r.session_id,
      projectId: r.project_id,
      skillId: r.skill_id,
      skillName: r.skill_name,
      kind: r.kind,
      sha256: r.sha256,
      completedAt: r.completed_at
    }));
  } finally {
    db.close();
  }
}

type Read = { kind: 'instructions' | 'package' | 'resource'; skillId: string; logicalId?: string; path?: string; sha256: string; totalCharacters: number; ranges: [number, number][]; calls: number; receivedCharacters: number; verified: boolean; hasher?: Hash };
type Session = { projectId?: string; startedAt: string; startedMs: number; reads: Map<string, Read>; calls: number; closed?: boolean };
type ReadAuthorization = 'authorized' | 'revoked' | 'identity-changed';

export const SESSION_LIMITS = { sessions: 32, ageMs: 30 * 60_000, reads: 128, ranges: 512, calls: 512, pageSize: 20 } as const;

export class SkillSessions {
  private readonly sessions = new Map<string, Session>();
  private readonly expired = new Set<string>();
  private readonly closed = new Set<string>();

  constructor(private readonly now: () => number = Date.now, private readonly persistHome?: string) {}

  start(projectId?: string, requestedId?: string): { sessionId: string; projectId?: string } {
    const sessionId = requestedId ?? randomUUID();
    this.expire();
    if (!isSessionId(sessionId) || this.sessions.has(sessionId)) throw new Error('Skill session ID must be a new UUID.');
    if (this.sessions.size >= SESSION_LIMITS.sessions) throw new Error('Skill receipt session capacity reached; close an existing session and retry.');
    const startedMs = this.now();
    this.sessions.set(sessionId, { ...(projectId ? { projectId } : {}), startedAt: new Date(startedMs).toISOString(), startedMs, reads: new Map(), calls: 0 });
    return { sessionId, ...(projectId ? { projectId } : {}) };
  }

  require(sessionId: unknown): string {
    this.expire();
    const session = this.sessions.get(sessionId as string);
    if (!isSessionId(sessionId)) throw new Error('Start a skill receipt session before loading instructions or resources, then pass its sessionId.');
    if (!session) {
      if (this.closed.has(sessionId) || this.expired.has(sessionId)) throw new Error('Skill receipt session is closed or expired; start a new session.');
      throw new Error('Start a skill receipt session before loading instructions or resources, then pass its sessionId.');
    }
    if (session.closed || this.now() - session.startedMs >= SESSION_LIMITS.ageMs) throw new Error('Skill receipt session is closed or expired; start a new session.');
    return sessionId;
  }

  record(sessionId: string, tool: string, args: Record<string, unknown>, output: string): void {
    this.require(sessionId);
    if (typeof args.id !== 'string') throw new Error('Skill receipt requires a skill ID.');
    const session = this.sessions.get(sessionId)!;
    if (++session.calls > SESSION_LIMITS.calls) throw new Error('Skill receipt session call limit reached.');
    let kind: Read['kind'];
    let path: string | undefined;
    let sha256: string;
    let totalCharacters: number;
    let offset: number;
    let length: number;
    let chunk: string;
    let paged = false;
    let value: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(output);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) value = parsed as Record<string, unknown>;
    } catch { /* Plain-text compatibility instructions are recorded below. */ }

    if (tool === 'skill_load') {
      kind = 'instructions'; sha256 = hash(output); totalCharacters = output.length; offset = 0; chunk = output; length = output.length;
    } else if (tool === 'skill_load_v1' && typeof value.packageSha256 === 'string') {
      kind = 'package'; sha256 = value.packageSha256; paged = true;
      if (value.id !== args.id || typeof value.offset !== 'number' || typeof value.totalCharacters !== 'number' || typeof value.chunk !== 'string' || typeof value.complete !== 'boolean' || value.complete !== (value.offset + value.chunk.length === value.totalCharacters) || value.nextOffset !== (value.complete ? null : value.offset + value.chunk.length) || value.offset !== (args.offset ?? 0)) throw new Error('Invalid skill package page for receipt.');
      offset = value.offset; totalCharacters = value.totalCharacters; chunk = value.chunk; length = chunk.length;
    } else if (tool === 'skill_read_resource' && typeof value.resourceSha256 === 'string') {
      kind = 'resource'; sha256 = value.resourceSha256; paged = true;
      if (value.id !== args.id || value.path !== args.path || typeof value.offset !== 'number' || typeof value.totalCharacters !== 'number' || typeof value.chunk !== 'string' || typeof value.complete !== 'boolean' || value.complete !== (value.offset + value.chunk.length === value.totalCharacters) || value.nextOffset !== (value.complete ? null : value.offset + value.chunk.length) || value.offset !== (args.offset ?? 0)) throw new Error('Invalid skill resource page for receipt.');
      path = args.path as string; offset = value.offset; totalCharacters = value.totalCharacters; chunk = value.chunk; length = chunk.length;
    } else if (tool === 'skill_load_v1' && value.formatVersion === 1 && value.id === args.id) {
      kind = 'package'; sha256 = hash(output); totalCharacters = output.length; offset = 0; chunk = output; length = output.length;
    } else if (tool === 'skill_read_resource' && typeof args.path === 'string') {
      kind = 'resource'; path = args.path; sha256 = hash(output); totalCharacters = output.length; offset = 0; chunk = output; length = output.length;
    } else throw new Error('Skill read could not be recorded in the session receipt.');

    if (!/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(offset) || !Number.isSafeInteger(totalCharacters) || offset < 0 || totalCharacters < 0 || length < 0 || paged && length === 0 && offset < totalCharacters || offset + length > totalCharacters) throw new Error('Invalid skill read coverage for receipt.');
    const logicalId = typeof args.logicalId === 'string' ? args.logicalId : undefined;
    const key = `${kind}\0${args.id}\0${logicalId ?? ''}\0${path ?? ''}\0${sha256}`;
    const read = session.reads.get(key) ?? { kind, skillId: args.id, ...(logicalId ? { logicalId } : {}), ...(path ? { path } : {}), sha256, totalCharacters, ranges: [], calls: 0, receivedCharacters: 0, verified: false };
    if (!session.reads.has(key) && session.reads.size >= SESSION_LIMITS.reads) throw new Error('Skill receipt session read limit reached.');
    if (read.totalCharacters !== totalCharacters || read.sha256 !== sha256) throw new Error('Skill read identity or checksum changed during receipt session.');
    if (read.ranges.length >= SESSION_LIMITS.ranges) throw new Error('Skill receipt session range limit reached.');
    if (paged && offset !== read.receivedCharacters) throw new Error('Skill pages must be received once, in offset order; restart the receipt session after a duplicate or out-of-order page.');
    if (!paged && read.calls > 0) throw new Error('Duplicate complete skill read in one receipt session.');
    read.hasher ??= createHash('sha256');
    read.hasher.update(chunk!);
    read.receivedCharacters = Math.max(read.receivedCharacters, offset + length);
    if (read.receivedCharacters === totalCharacters) {
      if (read.hasher.copy().digest('hex') !== sha256) throw new Error('Skill page checksum does not match the complete package or resource.');
      read.verified = true;
      if (this.persistHome && (kind === 'package' || kind === 'instructions')) {
        try {
          const skillName = args.id.includes('--') ? args.id.slice(0, args.id.lastIndexOf('--')) : args.id;
          const db = openReceiptsDb(this.persistHome);
          try {
            db.prepare('INSERT OR REPLACE INTO completed_receipts (id, session_id, project_id, skill_id, skill_name, kind, sha256, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
              .run(`${sessionId}:${args.id}:${kind}`, sessionId, session.projectId ?? null, args.id, skillName, kind, sha256, new Date(this.now()).toISOString());
          } finally { db.close(); }
        } catch { /* Never fail an active receipt read if optional persistence fails. */ }
      }
    }
    let from = offset, to = offset + length;
    const merged: [number, number][] = [];
    let inserted = false;
    for (const range of read.ranges) {
      if (range[1] < from) merged.push(range);
      else if (to < range[0]) { if (!inserted) { merged.push([from, to]); inserted = true; } merged.push(range); }
      else { from = Math.min(from, range[0]); to = Math.max(to, range[1]); }
    }
    if (!inserted) merged.push([from, to]);
    read.ranges = merged;
    read.calls++;
    session.reads.set(key, read);
  }

  close(sessionId: unknown): { closed: true } {
    const session = this.sessions.get(this.require(sessionId))!;
    session.closed = true;
    return { closed: true };
  }

  status(sessionId: unknown, offset = 0, limit: number = SESSION_LIMITS.pageSize, authorize?: (read: Read) => ReadAuthorization): Record<string, unknown> {
    this.expire();
    if (isSessionId(sessionId) && this.expired.has(sessionId)) return { state: 'expired', readCount: 0, allReadsComplete: false, offset: 0, nextOffset: null, reads: [] };
    if (isSessionId(sessionId) && this.closed.has(sessionId)) return { state: 'closed', readCount: 0, allReadsComplete: false, offset: 0, nextOffset: null, reads: [] };
    const session = this.sessions.get(this.require(sessionId))!;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > SESSION_LIMITS.pageSize) throw new Error(`Receipt status pages must be between 1 and ${SESSION_LIMITS.pageSize} reads.`);
    const all = [...session.reads.values()].map(read => ({ ...read, authorization: authorize?.(read) ?? 'authorized' }));
    const reads = all.slice(offset, offset + limit).map(read => {
      const ranges = read.ranges;
      let end = 0;
      let receivedCharacters = 0;
      let contiguous = true;
      for (const [from, to] of ranges) {
        if (from > end) contiguous = false;
        if (to > end) { receivedCharacters += to - Math.max(from, end); end = to; }
      }
      const complete = read.verified && (read.totalCharacters === 0 || (contiguous && end === read.totalCharacters));
      return { kind: read.kind, skillId: read.skillId, ...(read.logicalId ? { logicalId: read.logicalId } : {}), ...(read.path && read.authorization === 'authorized' ? { path: read.path } : {}), sha256: read.sha256, totalCharacters: read.totalCharacters, receivedCharacters, calls: read.calls, complete, authorization: read.authorization };
    });
    const denied = all.some(read => read.authorization !== 'authorized');
    return { ...(session.projectId ? { projectId: session.projectId } : {}), startedAt: session.startedAt, state: session.closed ? 'closed' : denied ? all.some(read => read.authorization === 'identity-changed') ? 'identity-changed' : 'revoked' : all.length === 0 ? 'no-reads' : all.every(read => read.verified && read.ranges.length === 1 && read.ranges[0]![0] === 0 && read.ranges[0]![1] === read.totalCharacters) ? 'completed' : 'partial', readCount: all.length, allReadsComplete: all.length > 0 && !denied && all.every(read => read.verified && (read.totalCharacters === 0 || (read.ranges.length === 1 && read.ranges[0]![0] === 0 && read.ranges[0]![1] === read.totalCharacters))), offset, nextOffset: offset + reads.length < all.length ? offset + reads.length : null, reads };
  }

  private expire(): void {
    const now = this.now();
    for (const [id, session] of this.sessions) if (session.closed || now - session.startedMs >= SESSION_LIMITS.ageMs) {
      this.sessions.delete(id);
      (session.closed ? this.closed : this.expired).add(id);
      while (this.expired.size > 64) this.expired.delete(this.expired.values().next().value!);
      while (this.closed.size > 64) this.closed.delete(this.closed.values().next().value!);
    }
  }
}

function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function hash(value: string): string { return createHash('sha256').update(value).digest('hex'); }
