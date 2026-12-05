import { createHash, randomUUID } from 'node:crypto';

type Read = { kind: 'instructions' | 'package' | 'resource'; skillId: string; logicalId?: string; path?: string; sha256: string; totalCharacters: number; ranges: [number, number][]; calls: number };
type RequiredPackage = { logicalId: string; contentId: string; contentHash: string; dependencies: { logicalId: string; contentId: string; range?: string }[] };
type Session = { projectId?: string; startedAt: string; startedMs: number; reads: Map<string, Read>; calls: number; closed?: boolean; requirements?: { registryRevision: string; packages: RequiredPackage[]; changes: number } };
type ReadAuthorization = 'authorized' | 'revoked' | 'identity-changed';

export const SESSION_LIMITS = { sessions: 32, ageMs: 30 * 60_000, reads: 128, ranges: 512, calls: 512, pageSize: 20 } as const;

export class SkillSessions {
  private readonly sessions = new Map<string, Session>();
  private readonly expired = new Set<string>();
  private readonly closed = new Set<string>();

  constructor(private readonly now: () => number = Date.now) {}

  start(projectId?: string, requestedId?: string): { sessionId: string; projectId?: string } {
    const sessionId = requestedId ?? randomUUID();
    this.expire();
    if (!isSessionId(sessionId) || this.sessions.has(sessionId) || this.closed.has(sessionId) || this.expired.has(sessionId)) throw new Error('Skill session ID must be a new UUID that has not been used before.');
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
    const logicalId = typeof args.logicalId === 'string' ? args.logicalId : undefined;
    const key = `${kind}\0${args.id}\0${logicalId ?? ''}\0${path ?? ''}\0${sha256}`;
    const read = session.reads.get(key) ?? { kind, skillId: args.id, ...(logicalId ? { logicalId } : {}), ...(path ? { path } : {}), sha256, totalCharacters, ranges: [], calls: 0 };
    if (!session.reads.has(key) && session.reads.size >= SESSION_LIMITS.reads) throw new Error('Skill receipt session read limit reached.');
    if (read.totalCharacters !== totalCharacters) throw new Error('Skill read length changed during receipt session.');
    if (read.ranges.length >= SESSION_LIMITS.ranges) throw new Error('Skill receipt session range limit reached.');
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

  registerRequirements(sessionId: unknown, plan: { status: string; registryRevision: string; packages: RequiredPackage[] }): Record<string, unknown> {
    const id = this.require(sessionId);
    if (plan.status !== 'resolved' || typeof plan.registryRevision !== 'string' || !plan.registryRevision.length || plan.registryRevision.length > 256 || /[\u0000-\u001f\u007f]/.test(plan.registryRevision) || !Array.isArray(plan.packages) || !plan.packages.length || plan.packages.length > 128) throw new Error('Only a complete resolved dependency plan can become a receipt requirement.');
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
    const previous = session.requirements;
    const changed = previous && JSON.stringify(previous.packages) !== JSON.stringify(packages);
    session.requirements = { registryRevision: plan.registryRevision, packages, changes: (previous?.changes ?? 0) + (changed ? 1 : 0) };
    return { registered: true, changed: Boolean(changed), packageCount: packages.length, registryRevision: plan.registryRevision };
  }

  close(sessionId: unknown): { closed: true } {
    const session = this.sessions.get(this.require(sessionId))!;
    session.closed = true;
    return { closed: true };
  }

  status(sessionId: unknown, offset = 0, limit: number = SESSION_LIMITS.pageSize, authorize?: (read: Read) => ReadAuthorization, currentRegistryRevision?: string, authorizeRequirement?: (pkg: RequiredPackage) => ReadAuthorization): Record<string, unknown> {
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
      const complete = read.totalCharacters === 0 || (contiguous && end === read.totalCharacters);
      return { kind: read.kind, skillId: read.skillId, ...(read.logicalId ? { logicalId: read.logicalId } : {}), ...(read.path && read.authorization === 'authorized' ? { path: read.path } : {}), sha256: read.sha256, totalCharacters: read.totalCharacters, receivedCharacters, calls: read.calls, complete, authorization: read.authorization };
    });
    const denied = all.some(read => read.authorization !== 'authorized');
    const completeReads = (read: Read): boolean => read.totalCharacters === 0 || (read.ranges.length === 1 && read.ranges[0]![0] === 0 && read.ranges[0]![1] === read.totalCharacters);
    const requirements = session.requirements;
    const requirementPackages = requirements?.packages.map(pkg => ({
      logicalId: pkg.logicalId, contentId: pkg.contentId, contentHash: pkg.contentHash, dependencies: pkg.dependencies,
      authorization: authorizeRequirement?.(pkg) ?? 'authorized',
      complete: all.some(read => read.kind === 'package' && read.skillId === pkg.contentId && read.logicalId === pkg.logicalId && read.sha256 && completeReads(read) && (authorize?.(read) ?? 'authorized') === 'authorized')
    }));
    const requirementState = !requirements ? 'not-registered' : requirementPackages?.some(pkg => pkg.authorization !== 'authorized') ? requirementPackages.some(pkg => pkg.authorization === 'identity-changed') ? 'identity-changed' : 'permission-revoked' : currentRegistryRevision !== undefined && currentRegistryRevision !== requirements.registryRevision ? 'stale-plan' : requirementPackages?.every(pkg => pkg.complete) ? 'complete-closure' : requirementPackages?.some(pkg => pkg.complete) ? 'partial-closure' : 'required-package-missing';
    const state = session.closed ? 'closed' : denied ? all.some(read => read.authorization === 'identity-changed') ? 'identity-changed' : 'revoked' : requirements ? requirementState : all.length === 0 ? 'no-reads' : all.every(completeReads) ? 'completed' : 'partial';
    return { ...(session.projectId ? { projectId: session.projectId } : {}), startedAt: session.startedAt, state, ...(requirements ? { requirements: { state: requirementState, registryRevision: requirements.registryRevision, packageCount: requirements.packages.length, completePackageCount: requirementPackages?.filter(pkg => pkg.complete).length ?? 0, changes: requirements.changes, packages: requirementPackages } } : { requirements: { state: 'not-registered', packageCount: 0, completePackageCount: 0 } }), readCount: all.length, allReadsComplete: all.length > 0 && !denied && all.every(completeReads), offset, nextOffset: offset + reads.length < all.length ? offset + reads.length : null, reads };
  }

  private expire(): void {
    const now = this.now();
    for (const [id, session] of this.sessions) if (session.closed || now - session.startedMs >= SESSION_LIMITS.ageMs) {
      this.sessions.delete(id);
      (session.closed ? this.closed : this.expired).add(id);
    }
  }
}

function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function hash(value: string): string { return createHash('sha256').update(value).digest('hex'); }
