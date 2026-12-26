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
const hash = (value: string): string => createHash('sha256').update(value).digest('hex');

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

export function listCompletedSkillReceipts(options: { home?: string; sinceIso?: string; limit?: number; projectId?: string } = {}): PersistedReceiptRecord[] {
  const home = options.home ?? dataHome();
  if (!existsSync(receiptsDbPath(home))) return [];
  const db = openReceiptsDb(home);
  try {
    const limit = Math.max(1, Math.min(200, options.limit ?? 100));
    if (options.projectId !== undefined && !/^[a-f0-9]{24}$/.test(options.projectId)) throw new Error('Invalid project identity filter.');
    const where: string[] = [], params: (string | number)[] = [];
    if (options.projectId !== undefined) { where.push('project_id = ?'); params.push(options.projectId); }
    if (options.sinceIso) { where.push('completed_at >= ?'); params.push(options.sinceIso); }
    params.push(limit);
    const rows = db.prepare('SELECT session_id, project_id, skill_id, skill_name, kind, sha256, completed_at FROM completed_receipts' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY completed_at DESC LIMIT ?').all(...params);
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
type RequiredPackage = { logicalId: string; contentId: string; contentHash: string; dependencies: { logicalId: string; contentId: string; range?: string }[] };
type Session = { projectId?: string; startedAt: string; startedMs: number; reads: Map<string, Read>; calls: number; closed?: boolean; requirementAttempts: number; requirementChanges: number; lastRequirements?: { registryRevision: string; roots: { logicalId: string; contentId: string }[]; packages: RequiredPackage[] }; requirements?: { registryRevision: string; roots: { logicalId: string; contentId: string }[]; packages: RequiredPackage[]; changes: number } };
type ReadAuthorization = 'authorized' | 'revoked' | 'identity-changed';
export type ReceiptDelivery = { kind: Read['kind']; skillId: string; logicalId?: string; path?: string; sha256: string; totalCharacters: number; offset: number; deliveredCharacters: number };
export class SkillSessionError extends Error {
  constructor(readonly state: 'expired' | 'closed' | 'unavailable', message: string) { super(message); }
}

export const SESSION_LIMITS = { sessions: 32, ageMs: 30 * 60_000, reads: 128, ranges: 512, calls: 512, pageSize: 20 } as const;
const TOMBSTONE_BITS = 1 << 20;
const TOMBSTONE_HASHES = 7;

export class SkillSessions {
  private readonly sessions = new Map<string, Session>();
  private readonly tombstones = Buffer.alloc(TOMBSTONE_BITS / 8);
  private readonly terminal = new Map<string, 'closed' | 'expired'>();

  constructor(private readonly now: () => number = Date.now, private readonly persistHome?: string) {}

  start(projectId?: string, requestedId?: string): { sessionId: string; projectId?: string } {
    const sessionId = requestedId ?? randomUUID();
    this.expire();
    if (!isSessionId(sessionId) || this.sessions.has(sessionId) || this.isTombstoned(sessionId)) throw new Error('Skill session ID must be a new UUID that has not been used before.');
    if (this.sessions.size >= SESSION_LIMITS.sessions) throw new Error('Skill receipt session capacity reached; close an existing session and retry.');
    const startedMs = this.now();
    this.sessions.set(sessionId, { ...(projectId ? { projectId } : {}), startedAt: new Date(startedMs).toISOString(), startedMs, reads: new Map(), calls: 0, requirementAttempts: 0, requirementChanges: 0 });
    return { sessionId, ...(projectId ? { projectId } : {}) };
  }

  require(sessionId: unknown): string {
    this.expire();
    const session = this.sessions.get(sessionId as string);
    if (!isSessionId(sessionId)) throw new SkillSessionError('unavailable', 'Start a skill receipt session before loading instructions or resources, then pass its sessionId.');
    if (!session) {
      const terminal = this.terminal.get(sessionId as string);
      if (terminal) throw new SkillSessionError(terminal, 'Skill receipt session is closed or expired; start a new session.');
      throw new SkillSessionError('unavailable', 'Start a skill receipt session before loading instructions or resources, then pass its sessionId.');
    }
    if (session.closed) throw new SkillSessionError('closed', 'Skill receipt session is closed; start a new session.');
    if (this.now() - session.startedMs >= SESSION_LIMITS.ageMs) throw new SkillSessionError('expired', 'Skill receipt session expired; start a new session.');
    return sessionId;
  }

  recordDelivery(sessionId: string, args: Record<string, unknown>, delivery: ReceiptDelivery): void {
    if (args.id !== delivery.skillId || args.logicalId !== delivery.logicalId || (delivery.kind === 'resource' && args.path !== delivery.path)) throw new Error('Receipt delivery identity does not match the requested package or resource.');
    this.recordFields(sessionId, delivery);
  }

  record(sessionId: string, tool: string, args: Record<string, unknown>, output: string): void {
    this.require(sessionId);
    if (typeof args.id !== 'string') throw new Error('Skill receipt requires a skill ID.');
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

    if (!/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(offset) || !Number.isSafeInteger(totalCharacters) || offset < 0 || totalCharacters < 0 || length < 0 || (paged && length === 0 && offset < totalCharacters) || offset + length > totalCharacters) throw new Error('Invalid skill read coverage for receipt.');
    const logicalId = typeof args.logicalId === 'string' ? args.logicalId : undefined;
    this.recordFields(sessionId, { kind, skillId: args.id, ...(logicalId ? { logicalId } : {}), ...(path ? { path } : {}), sha256, totalCharacters, offset, deliveredCharacters: length }, chunk, paged);
  }

  private recordFields(sessionId: string, delivery: ReceiptDelivery, chunk?: string, paged = false): void {
    this.require(sessionId);
    const { kind, skillId, logicalId, path, sha256, totalCharacters, offset, deliveredCharacters } = delivery;
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(skillId) || !/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(offset) || !Number.isSafeInteger(totalCharacters) || !Number.isSafeInteger(deliveredCharacters) || offset < 0 || totalCharacters < 0 || deliveredCharacters < 0 || offset + deliveredCharacters > totalCharacters) throw new Error('Invalid skill read coverage for receipt.');
    if (kind === 'resource' && (!path || path.length > 240)) throw new Error('Invalid resource receipt path.');
    const session = this.sessions.get(sessionId)!;
    if (++session.calls > SESSION_LIMITS.calls) throw new Error('Skill receipt session call limit reached.');
    const key = `${kind}\0${skillId}\0${logicalId ?? ''}\0${path ?? ''}\0${sha256}`;
    const read = session.reads.get(key) ?? { kind, skillId, ...(logicalId ? { logicalId } : {}), ...(path ? { path } : {}), sha256, totalCharacters, ranges: [], calls: 0, receivedCharacters: 0, verified: chunk === undefined };
    if (!session.reads.has(key) && session.reads.size >= SESSION_LIMITS.reads) throw new Error('Skill receipt session read limit reached.');
    if (read.totalCharacters !== totalCharacters || read.sha256 !== sha256) throw new Error('Skill read identity or checksum changed during receipt session.');
    if (read.ranges.length >= SESSION_LIMITS.ranges) throw new Error('Skill receipt session range limit reached.');
    if (chunk !== undefined) {
      if (paged && offset !== read.receivedCharacters) throw new Error('Skill pages must be received once, in offset order; restart the receipt session after a duplicate or out-of-order page.');
      if (!paged && read.calls > 0) throw new Error('Duplicate complete skill read in one receipt session.');
      read.hasher ??= createHash('sha256');
      read.hasher.update(chunk);
      read.receivedCharacters = Math.max(read.receivedCharacters, offset + deliveredCharacters);
      if (read.receivedCharacters === totalCharacters) {
        if (read.hasher.copy().digest('hex') !== sha256) throw new Error('Skill page checksum does not match the complete package or resource.');
        read.verified = true;
      }
    }
    let from = offset, to = offset + deliveredCharacters;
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
    const completeNow = read.verified && (read.totalCharacters === 0 || (read.ranges.length === 1 && read.ranges[0]![0] === 0 && read.ranges[0]![1] === read.totalCharacters));
    if (completeNow && this.persistHome && (kind === 'package' || kind === 'instructions')) {
      try {
        const skillName = skillId.includes('--') ? skillId.slice(0, skillId.lastIndexOf('--')) : skillId;
        const db = openReceiptsDb(this.persistHome);
        try {
          db.prepare('INSERT OR REPLACE INTO completed_receipts (id, session_id, project_id, skill_id, skill_name, kind, sha256, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(`${sessionId}:${skillId}:${kind}`, sessionId, session.projectId ?? null, skillId, skillName, kind, sha256, new Date(this.now()).toISOString());
        } finally { db.close(); }
      } catch { /* Never fail an active receipt read if optional persistence fails. */ }
    }
  }

  registerRequirements(sessionId: unknown, plan: { status: string; registryRevision: string; roots: { logicalId: string; contentId: string }[]; packages: RequiredPackage[] }): Record<string, unknown> {
    const id = this.require(sessionId);
    if (plan.status !== 'resolved' || typeof plan.registryRevision !== 'string' || !plan.registryRevision.length || plan.registryRevision.length > 256 || /[\u0000-\u001f\u007f]/.test(plan.registryRevision) || !Array.isArray(plan.packages) || !plan.packages.length || plan.packages.length > 128) throw new Error('Only a complete resolved dependency plan can become a receipt requirement.');
    if (!Array.isArray(plan.roots) || !plan.roots.length || plan.roots.length > 32 || plan.roots.some(root => !root || !/^pkg--[a-f0-9]{32}$/.test(root.logicalId) || !/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(root.contentId))) throw new Error('Dependency plan contains invalid exact root identities.');
    const roots = plan.roots.map(root => ({ logicalId: root.logicalId, contentId: root.contentId }));
    const identities = new Set<string>();
    let edgeCount = 0;
    const packages = plan.packages.map(pkg => {
      if (!pkg || !/^pkg--[a-f0-9]{32}$/.test(pkg.logicalId) || !/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(pkg.contentId) || !/^[a-f0-9]{64}$/.test(pkg.contentHash) || !Array.isArray(pkg.dependencies) || pkg.dependencies.length > 128) throw new Error('Dependency plan contains an invalid exact package identity.');
      const key = `${pkg.logicalId}\0${pkg.contentId}`;
      if (identities.has(key)) throw new Error('Dependency plan contains duplicate package identities.');
      identities.add(key);
      const dependencies = pkg.dependencies.map(edge => {
        if (!edge || !/^pkg--[a-f0-9]{32}$/.test(edge.logicalId) || !/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(edge.contentId) || edge.range !== undefined && (typeof edge.range !== 'string' || edge.range.length > 128)) throw new Error('Dependency plan contains an invalid exact edge.');
        if (++edgeCount > 256) throw new Error('Dependency plan exceeds the receipt edge limit.');
        return { logicalId: edge.logicalId, contentId: edge.contentId, ...(edge.range === undefined ? {} : { range: edge.range }) };
      });
      return { logicalId: pkg.logicalId, contentId: pkg.contentId, contentHash: pkg.contentHash, dependencies };
    });
    for (const pkg of packages) for (const edge of pkg.dependencies) if (!packages.some(target => target.logicalId === edge.logicalId && target.contentId === edge.contentId)) throw new Error('Dependency plan omits a package required by its exact closure.');
    const session = this.sessions.get(id)!;
    const previous = session.lastRequirements;
    const changed = previous !== undefined && (previous.registryRevision !== plan.registryRevision || JSON.stringify(previous.roots) !== JSON.stringify(roots) || JSON.stringify(previous.packages) !== JSON.stringify(packages));
    if (changed) session.requirementChanges++;
    session.lastRequirements = { registryRevision: plan.registryRevision, roots, packages };
    session.requirements = { ...session.lastRequirements, changes: session.requirementChanges };
    return { registered: true, changed: Boolean(changed), attempt: session.requirementAttempts, roots, packageCount: packages.length, registryRevision: plan.registryRevision };
  }

  invalidateRequirements(sessionId: unknown): { registered: false; previousRequirements: 'invalidated'; attempt: number } {
    const id = this.require(sessionId);
    const session = this.sessions.get(id)!;
    delete session.requirements;
    session.requirementAttempts++;
    return { registered: false, previousRequirements: 'invalidated', attempt: session.requirementAttempts };
  }

  close(sessionId: unknown): { closed: true } {
    const session = this.sessions.get(this.require(sessionId))!;
    session.closed = true;
    return { closed: true };
  }

  status(sessionId: unknown, offset = 0, limit: number = SESSION_LIMITS.pageSize, authorize?: (read: Read) => ReadAuthorization, currentRegistryRevision?: string, authorizeRequirement?: (pkg: RequiredPackage) => ReadAuthorization, section: 'summary' | 'reads' | 'requirements' | 'edges' = 'reads'): Record<string, unknown> {
    this.expire();
    if (isSessionId(sessionId) && this.isTombstoned(sessionId)) return { state: this.terminal.get(sessionId) ?? 'unavailable', readCount: 0, allReadsComplete: false, requirementsComplete: false, section, total: 0, offset: 0, nextOffset: null, complete: true, reads: [] };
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
    const completeReads = (read: Read): boolean => read.verified && (read.totalCharacters === 0 || (read.ranges.length === 1 && read.ranges[0]![0] === 0 && read.ranges[0]![1] === read.totalCharacters));
    const requirements = session.requirements;
    const requirementPackages = requirements?.packages.map(pkg => ({
      logicalId: pkg.logicalId, contentId: pkg.contentId, contentHash: pkg.contentHash, dependencyCount: pkg.dependencies.length,
      authorization: authorizeRequirement?.(pkg) ?? 'authorized',
      complete: all.some(read => read.kind === 'package' && read.skillId === pkg.contentId && read.logicalId === pkg.logicalId && read.sha256 && completeReads(read) && read.authorization === 'authorized')
    }));
    const requirementEdges = requirements?.packages.flatMap(pkg => pkg.dependencies.map(edge => ({ fromLogicalId: pkg.logicalId, fromContentId: pkg.contentId, ...edge }))) ?? [];
    const requirementState = !requirements ? 'not-registered' : requirementPackages?.some(pkg => pkg.authorization !== 'authorized') ? requirementPackages.some(pkg => pkg.authorization === 'identity-changed') ? 'identity-changed' : 'permission-revoked' : currentRegistryRevision !== undefined && currentRegistryRevision !== requirements.registryRevision ? 'stale-plan' : requirementPackages?.every(pkg => pkg.complete) ? 'complete-closure' : requirementPackages?.some(pkg => pkg.complete) ? 'partial-closure' : 'required-package-missing';
    const state = session.closed ? 'closed' : denied ? all.some(read => read.authorization === 'identity-changed') ? 'identity-changed' : 'revoked' : requirements ? requirementState : all.length === 0 ? 'no-reads' : all.every(completeReads) ? 'completed' : 'partial';
    const items = section === 'reads' ? reads : section === 'requirements' ? (requirementPackages ?? []).slice(offset, offset + limit) : section === 'edges' ? requirementEdges.slice(offset, offset + limit) : [];
    const total = section === 'reads' ? all.length : section === 'requirements' ? requirementPackages?.length ?? 0 : section === 'edges' ? requirementEdges.length : 0;
    const nextOffset = offset + items.length < total ? offset + items.length : null;
    return { ...(session.projectId ? { projectId: session.projectId } : {}), startedAt: session.startedAt, state, requirements: { state: requirementState, ...(requirements ? { registryRevision: requirements.registryRevision, roots: requirements.roots, changes: requirements.changes } : {}), packageCount: requirementPackages?.length ?? 0, completePackageCount: requirementPackages?.filter(pkg => pkg.complete).length ?? 0 }, readCount: all.length, allReadsComplete: all.length > 0 && !denied && all.every(completeReads), requirementsComplete: requirementState === 'complete-closure', section, total, offset, limit, nextOffset, complete: nextOffset === null, reads: section === 'reads' ? items : [], ...(section === 'requirements' ? { packages: items } : {}), ...(section === 'edges' ? { edges: items } : {}) };
  }

  private expire(): void {
    const now = this.now();
    for (const [id, session] of this.sessions) if (session.closed || now - session.startedMs >= SESSION_LIMITS.ageMs) {
      this.sessions.delete(id);
      this.addTombstone(id);
      this.terminal.set(id, session.closed ? 'closed' : 'expired');
      while (this.terminal.size > 64) this.terminal.delete(this.terminal.keys().next().value!);
    }
  }

  private tombstoneIndexes(id: string): number[] {
    const digest = createHash('sha256').update(id).digest();
    return Array.from({ length: TOMBSTONE_HASHES }, (_, index) => digest.readUInt32BE(index * 4) % TOMBSTONE_BITS);
  }

  private isTombstoned(id: string): boolean { return this.tombstoneIndexes(id).every(bit => (this.tombstones[bit >> 3]! & (1 << (bit & 7))) !== 0); }
  private addTombstone(id: string): void { for (const bit of this.tombstoneIndexes(id)) this.tombstones[bit >> 3] = this.tombstones[bit >> 3]! | (1 << (bit & 7)); }

  diagnostics(): { activeSessions: number; retainedTerminalSessions: number; tombstoneBytes: number } { return { activeSessions: this.sessions.size, retainedTerminalSessions: this.terminal.size, tombstoneBytes: this.tombstones.byteLength }; }
}

function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
