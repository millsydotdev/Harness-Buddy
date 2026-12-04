import { createHash, randomUUID } from 'node:crypto';

type Read = { kind: 'instructions' | 'package' | 'resource'; skillId: string; path?: string; sha256: string; totalCharacters: number; ranges: [number, number][]; calls: number };
type Session = { projectId?: string; startedAt: string; reads: Map<string, Read> };

export class SkillSessions {
  private readonly sessions = new Map<string, Session>();

  start(projectId?: string, requestedId?: string): { sessionId: string; projectId?: string } {
    const sessionId = requestedId ?? randomUUID();
    if (!isSessionId(sessionId) || this.sessions.has(sessionId)) throw new Error('Skill session ID must be a new UUID.');
    if (this.sessions.size >= 50) this.sessions.delete(this.sessions.keys().next().value!);
    this.sessions.set(sessionId, { ...(projectId ? { projectId } : {}), startedAt: new Date().toISOString(), reads: new Map() });
    return { sessionId, ...(projectId ? { projectId } : {}) };
  }

  require(sessionId: unknown): string {
    if (!isSessionId(sessionId) || !this.sessions.has(sessionId)) throw new Error('Start a skill receipt session before loading instructions or resources, then pass its sessionId.');
    return sessionId;
  }

  record(sessionId: string, tool: string, args: Record<string, unknown>, output: string): void {
    this.require(sessionId);
    if (typeof args.id !== 'string') throw new Error('Skill receipt requires a skill ID.');
    const session = this.sessions.get(sessionId)!;
    let kind: Read['kind'];
    let path: string | undefined;
    let sha256: string;
    let totalCharacters: number;
    let offset: number;
    let length: number;
    let value: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(output);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) value = parsed as Record<string, unknown>;
    } catch { /* Plain-text compatibility instructions are recorded below. */ }

    if (tool === 'skill_load') {
      kind = 'instructions'; sha256 = hash(output); totalCharacters = output.length; offset = 0; length = output.length;
    } else if (tool === 'skill_load_v1' && typeof value.packageSha256 === 'string') {
      kind = 'package'; sha256 = value.packageSha256;
      if (value.id !== args.id || typeof value.offset !== 'number' || typeof value.totalCharacters !== 'number' || typeof value.chunk !== 'string') throw new Error('Invalid skill package page for receipt.');
      offset = value.offset; totalCharacters = value.totalCharacters; length = value.chunk.length;
    } else if (tool === 'skill_read_resource' && typeof value.resourceSha256 === 'string') {
      kind = 'resource'; sha256 = value.resourceSha256;
      if (value.id !== args.id || value.path !== args.path || typeof value.offset !== 'number' || typeof value.totalCharacters !== 'number' || typeof value.chunk !== 'string') throw new Error('Invalid skill resource page for receipt.');
      path = args.path as string; offset = value.offset; totalCharacters = value.totalCharacters; length = value.chunk.length;
    } else if (tool === 'skill_load_v1' && value.formatVersion === 1 && value.id === args.id) {
      kind = 'package'; sha256 = hash(output); totalCharacters = output.length; offset = 0; length = output.length;
    } else if (tool === 'skill_read_resource' && typeof args.path === 'string') {
      kind = 'resource'; path = args.path; sha256 = hash(output); totalCharacters = output.length; offset = 0; length = output.length;
    } else throw new Error('Skill read could not be recorded in the session receipt.');

    if (!/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(offset) || !Number.isSafeInteger(totalCharacters) || offset < 0 || totalCharacters < 0 || length < 0 || offset + length > totalCharacters) throw new Error('Invalid skill read coverage for receipt.');
    const key = `${kind}\0${args.id}\0${path ?? ''}\0${sha256}`;
    const read = session.reads.get(key) ?? { kind, skillId: args.id, ...(path ? { path } : {}), sha256, totalCharacters, ranges: [], calls: 0 };
    if (read.totalCharacters !== totalCharacters) throw new Error('Skill read length changed during receipt session.');
    read.ranges.push([offset, offset + length]);
    read.calls++;
    session.reads.set(key, read);
  }

  status(sessionId: unknown): Record<string, unknown> {
    const session = this.sessions.get(this.require(sessionId))!;
    const reads = [...session.reads.values()].map(read => {
      const ranges = [...read.ranges].sort((a, b) => a[0] - b[0]);
      let end = 0;
      let receivedCharacters = 0;
      let contiguous = true;
      for (const [from, to] of ranges) {
        if (from > end) contiguous = false;
        if (to > end) { receivedCharacters += to - Math.max(from, end); end = to; }
      }
      const complete = read.totalCharacters === 0 || (contiguous && end === read.totalCharacters);
      return { kind: read.kind, skillId: read.skillId, ...(read.path ? { path: read.path } : {}), sha256: read.sha256, totalCharacters: read.totalCharacters, receivedCharacters, calls: read.calls, complete };
    });
    return { ...(session.projectId ? { projectId: session.projectId } : {}), startedAt: session.startedAt, readCount: reads.length, allReadsComplete: reads.every(read => read.complete), reads };
  }
}

function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function hash(value: string): string { return createHash('sha256').update(value).digest('hex'); }
