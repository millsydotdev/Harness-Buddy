import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveSkills, type ResolveOptions } from './resolver.js';
import { createDependencyCatalog, resolveDependencyPlan, type DependencyPlanResult } from './dependency_service.js';
import type { DependencyRoot } from './dependencies.js';
import { loadTrustedSkill, readTrustedSkillResource, trustedSkill, trustedSkillDirectoryExposure, trustedSkillResourcePaths } from './skills.js';
import { assertNoIncompleteRestore, dataHome, estimateTokens, readRegistry, registryRevision, searchIndex } from './store.js';
import { SkillSessionError, SkillSessions, type ReceiptDelivery } from './skill_sessions.js';
import { RetrievalError, type RetrievalErrorCode } from './retrieval_errors.js';

export { RetrievalError, type RetrievalErrorCode } from './retrieval_errors.js';

type PlanPage = { formatVersion: 1; planId: string; operation: 'dependency' | 'requirements'; registryRevision: string; status: DependencyPlanResult['status']; errorCode?: RetrievalErrorCode; roots: DependencyPlanResult['roots']; usage: DependencyPlanResult['usage']; conflicts: DependencyPlanResult['conflicts']; packageTotal: number; edgeTotal: number; packages: Omit<DependencyPlanResult['packages'][number], 'dependencies'>[]; edges: { fromLogicalId: string; fromContentId: string; logicalId: string; contentId: string; range?: string }[]; packageOffset: number; edgeOffset: number; nextPackageOffset: number | null; nextEdgeOffset: number | null; complete: boolean; continuationId?: string };
type CachedPlan = { id: string; home: string; operation: PlanPage['operation']; sessionId?: string; requirements?: Record<string, unknown>; plan: DependencyPlanResult; createdAt: number; bytes: number; nextPackageOffset: number; nextEdgeOffset: number };
const PLAN_CACHE = { entries: 32, bytes: 8 * 1024 * 1024, ageMs: 5 * 60_000 } as const;
const planCache = new Map<string, CachedPlan>();

function pageText(text: string, metadata: Record<string, unknown>, checksumField: string, offset: number, limit: number): { text: string; offset: number; length: number; complete: boolean } {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= text.length) throw new RetrievalError('INVALID_ARGUMENTS', 'Text offset is outside the content.');
  if (!Number.isSafeInteger(limit) || limit < 256 || limit > 20_000) throw new RetrievalError('INVALID_ARGUMENTS', 'Page token limit is outside the supported range.');
  if (offset > 0 && /[\uD800-\uDBFF]/.test(text[offset - 1]!) && /[\uDC00-\uDFFF]/.test(text[offset]!)) throw new RetrievalError('INVALID_ARGUMENTS', 'Text offset splits a Unicode character.');
  const checksum = createHash('sha256').update(text).digest('hex');
  let low = offset + 1, high = text.length, best = '';
  while (low <= high) {
    let end = Math.floor((low + high) / 2);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!) && /[\uDC00-\uDFFF]/.test(text[end]!)) end--;
    if (end < low) { low++; continue; }
    const candidate = JSON.stringify({ ...metadata, [checksumField]: checksum, offset, totalCharacters: text.length, chunk: text.slice(offset, end), nextOffset: end < text.length ? end : null, complete: end === text.length });
    if (estimateTokens(candidate) <= limit) { best = candidate; low = end + 1; } else high = end - 1;
  }
  if (!best) throw new RetrievalError('RESPONSE_BUDGET_EXCEEDED', 'Could not fit one text character within the response budget.');
  const page = JSON.parse(best) as { chunk: string; complete: boolean };
  return { text: best, offset, length: page.chunk.length, complete: page.complete };
}

function cleanPlanCache(now = Date.now()): void {
  for (const [id, item] of planCache) if (now - item.createdAt >= PLAN_CACHE.ageMs) planCache.delete(id);
  while (planCache.size > PLAN_CACHE.entries || [...planCache.values()].reduce((sum, item) => sum + item.bytes, 0) > PLAN_CACHE.bytes) planCache.delete(planCache.keys().next().value!);
}

function planPage(item: CachedPlan, packageOffset: number, edgeOffset: number, tokenBudget: number): PlanPage {
  const { plan } = item;
  if (!Number.isSafeInteger(packageOffset) || !Number.isSafeInteger(edgeOffset) || packageOffset !== item.nextPackageOffset || edgeOffset !== item.nextEdgeOffset) throw new RetrievalError('INVALID_CONTINUATION', 'Continuation offsets must match the next expected page.');
  let packageLimit = Math.min(8, plan.packages.length - packageOffset);
  let edgeLimit = 20;
  const allEdges = plan.packages.flatMap(pkg => pkg.dependencies.map(edge => ({ fromLogicalId: pkg.logicalId, fromContentId: pkg.contentId, ...edge })));
  if (edgeOffset > allEdges.length) throw new RetrievalError('INVALID_CONTINUATION', 'Continuation edge offset exceeds the plan.');
  while (true) {
    const packages = plan.packages.slice(packageOffset, packageOffset + packageLimit).map(({ dependencies: _dependencies, ...pkg }) => pkg);
    const edges = allEdges.slice(edgeOffset, edgeOffset + edgeLimit);
    const packageCursor = packageOffset + packages.length;
    const edgeCursor = edgeOffset + edges.length;
    const complete = packageCursor >= plan.packages.length && edgeCursor >= allEdges.length;
    const nextPackageOffset = complete ? null : packageCursor;
    const nextEdgeOffset = complete ? null : edgeCursor;
    const value: PlanPage = { formatVersion: 1, planId: item.id, operation: item.operation, registryRevision: plan.registryRevision, status: plan.status, ...(plan.status === 'conflict' ? { errorCode: 'DEPENDENCY_CONFLICT' as const } : plan.status === 'incomplete' ? { errorCode: 'INCOMPLETE_DEPENDENCY_RESOLUTION' as const } : {}), roots: plan.roots, usage: plan.usage, conflicts: plan.conflicts, packageTotal: plan.packages.length, edgeTotal: allEdges.length, packages, edges, packageOffset, edgeOffset, nextPackageOffset, nextEdgeOffset, complete, ...(!complete ? { continuationId: item.id } : {}) };
    if (estimateTokens(JSON.stringify(value)) <= tokenBudget) {
      if (value.complete) planCache.delete(item.id);
      else { item.nextPackageOffset = nextPackageOffset!; item.nextEdgeOffset = nextEdgeOffset!; }
      return value;
    }
    if (edgeLimit > 1) edgeLimit = Math.max(1, Math.floor(edgeLimit / 2));
    else if (packageLimit > 1) packageLimit = Math.floor(packageLimit / 2);
    else throw new RetrievalError('RESPONSE_BUDGET_EXCEEDED', 'Dependency plan metadata exceeds the declared response budget.');
  }
}

function storePlan(home: string, plan: DependencyPlanResult, operation: PlanPage['operation'], sessionId?: string, requirements?: Record<string, unknown>): CachedPlan {
  const now = Date.now(); cleanPlanCache(now);
  const bytes = Buffer.byteLength(JSON.stringify(plan));
  if (bytes > PLAN_CACHE.bytes) throw new RetrievalError('RESPONSE_BUDGET_EXCEEDED', 'Dependency plan exceeds the bounded continuation cache.');
  const item = { id: randomUUID(), home, operation, ...(sessionId ? { sessionId } : {}), ...(requirements ? { requirements } : {}), plan, createdAt: now, bytes, nextPackageOffset: 0, nextEdgeOffset: 0 };
  planCache.set(item.id, item); cleanPlanCache(now);
  return item;
}

export class SkillRetrievalService {
  constructor(readonly home = dataHome(), readonly sessions?: SkillSessions) {}

  search(query: string, limit = 20): ReturnType<typeof searchIndex> {
    if (typeof query !== 'string' || query.trim().length < 1 || query.length > 500 || !Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new RetrievalError('INVALID_ARGUMENTS', 'Search requires 1 to 500 query characters and a limit from 1 to 20.');
    const relationships = createDependencyCatalog(this.home).candidates;
    return searchIndex(query, limit, this.home).flatMap(hit => relationships.filter(pkg => pkg.contentId === hit.id).map(pkg => ({ ...hit, logicalId: pkg.logicalId, ...(pkg.namespace ? { namespace: pkg.namespace } : {}), version: pkg.version, contentHash: pkg.contentHash, selected: pkg.selected ?? false, pinned: pkg.pinned ?? false, archived: pkg.archived ?? false, runtimeEligible: pkg.eligible !== false })));
  }

  searchBatch(queries: unknown): { results: { query: string; candidates: ReturnType<SkillRetrievalService['search']> }[] } {
    if (!Array.isArray(queries) || queries.length < 1 || queries.length > 4 || queries.some(query => typeof query !== 'string' || query.trim().length < 1 || query.length > 500)) throw new RetrievalError('INVALID_ARGUMENTS', 'Provide one to four focused queries, each 1 to 500 characters.');
    return { results: queries.map(query => ({ query: (query as string).trim(), candidates: this.search((query as string).trim(), 5) })) };
  }

  resolve(query: string, budget = 6000, options: Omit<ResolveOptions, 'home' | 'budget'> = {}): ReturnType<typeof resolveSkills> {
    if (typeof query !== 'string' || query.trim().length < 1 || query.length > 500) throw new RetrievalError('INVALID_ARGUMENTS', 'Resolution requires 1 to 500 query characters.');
    return resolveSkills(query, { ...options, budget, home: this.home });
  }

  getPackage(id: string, logicalId?: string): { skill: ReturnType<typeof trustedSkill>['skill']; content: string; resources: string[]; path?: string } {
    const value = trustedSkill(id, this.home, logicalId);
    const resources = trustedSkillResourcePaths(value, this.home);
    return { skill: value.skill, content: value.content, resources, ...(trustedSkillDirectoryExposure(value, this.home) ? { path: value.path } : {}) };
  }

  readResourceContent(id: string, path: string, logicalId?: string): string { return readTrustedSkillResource(id, path, this.home, logicalId); }

  recordDelivery(sessionId: unknown, args: Record<string, unknown>, delivery: ReceiptDelivery): void {
    assertNoIncompleteRestore(this.home);
    if (!this.sessions) throw new RetrievalError('CAPABILITY_UNAVAILABLE', 'Receipt sessions are unavailable in this runtime.');
    this.sessions.recordDelivery(sessionId as string, args, delivery);
  }

  resolveDependencies(roots: DependencyRoot[], continuationId?: string, packageOffset = 0, edgeOffset = 0, tokenBudget = 6000): PlanPage {
    assertNoIncompleteRestore(this.home);
    cleanPlanCache();
    if (continuationId) {
      const item = planCache.get(continuationId);
      if (!item || item.home !== this.home || item.operation !== 'dependency') throw new RetrievalError('INVALID_CONTINUATION', 'Dependency continuation is unknown, expired, or belongs to another operation.');
      const revision = existsSync(join(this.home, 'registry.json')) ? registryRevision(this.home) : 'missing';
      if (revision !== item.plan.registryRevision) { planCache.delete(continuationId); throw new RetrievalError('STALE_PLAN', 'Registry state changed while the dependency plan was being delivered.'); }
      return planPage(item, packageOffset, edgeOffset, tokenBudget);
    }
    if (packageOffset !== 0 || edgeOffset !== 0) throw new RetrievalError('INVALID_CONTINUATION', 'A new dependency plan must start at offset zero.');
    const plan = resolveDependencyPlan(roots, this.home);
    return planPage(storePlan(this.home, plan, 'dependency'), packageOffset, edgeOffset, tokenBudget);
  }

  require(sessionId: unknown, roots: DependencyRoot[] | undefined, tokenBudget = 6000, continuationId?: string, packageOffset = 0, edgeOffset = 0): { plan: PlanPage; requirements: Record<string, unknown> } {
    assertNoIncompleteRestore(this.home);
    if (!this.sessions) throw new RetrievalError('CAPABILITY_UNAVAILABLE', 'Receipt sessions are unavailable in this runtime.');
    try { this.sessions.require(sessionId); }
    catch (error) { throw new RetrievalError(error instanceof SkillSessionError && (error.state === 'expired' || error.state === 'closed') ? 'EXPIRED_SESSION' : 'SESSION_UNAVAILABLE', error instanceof SkillSessionError ? error.message : 'Start an active skill receipt session before registering requirements.'); }
    if (continuationId) {
      const item = planCache.get(continuationId);
      if (!item || item.home !== this.home || item.operation !== 'requirements' || item.sessionId !== sessionId) throw new RetrievalError('INVALID_CONTINUATION', 'Requirement continuation is unknown, expired, or belongs to another receipt.');
      const revision = existsSync(join(this.home, 'registry.json')) ? registryRevision(this.home) : 'missing';
      if (revision !== item.plan.registryRevision) { planCache.delete(continuationId); throw new RetrievalError('STALE_PLAN', 'Registry state changed while the requirement plan was being delivered.'); }
      return { plan: planPage(item, packageOffset, edgeOffset, Math.max(1, tokenBudget - 256)), requirements: item.requirements ?? { registered: item.plan.status === 'resolved', continuation: true } };
    }
    if (!Array.isArray(roots) || roots.length < 1) throw new RetrievalError('INVALID_ARGUMENTS', 'Provide one or more exact dependency roots.');
    const invalidated = this.sessions.invalidateRequirements(sessionId);
    let plan: DependencyPlanResult;
    try { plan = resolveDependencyPlan(roots, this.home, { maxInstructionTokens: 20_000 }); }
    catch (error) { throw new RetrievalError('INCOMPLETE_DEPENDENCY_RESOLUTION', `${error instanceof Error ? error.message : 'Dependency planning failed.'} Previous receipt requirements were invalidated.`); }
    const exactRoots = plan.roots.flatMap(root => {
      const pkg = plan.packages.find(item => ('logicalId' in root ? item.logicalId === root.logicalId : true) && (!root.contentId || item.contentId === root.contentId) && (!('contentId' in root) || !root.contentId || item.contentId === root.contentId));
      return pkg ? [{ logicalId: pkg.logicalId, contentId: pkg.contentId }] : [];
    });
    if (plan.status === 'resolved' && exactRoots.length !== plan.roots.length) throw new RetrievalError('INCOMPLETE_DEPENDENCY_RESOLUTION', 'Resolved plan did not retain every exact root identity. Previous receipt requirements were invalidated.');
    const requirements = plan.status === 'resolved' ? this.sessions.registerRequirements(sessionId, { ...plan, roots: exactRoots }) : { ...invalidated, reason: plan.reason?.reason ?? plan.conflicts[0]?.kind ?? plan.status };
    const operation = storePlan(this.home, plan, 'requirements', sessionId as string, requirements);
    return { plan: planPage(operation, 0, 0, Math.max(1, tokenBudget - 256)), requirements };
  }

  load(id: string, logicalId?: string, offset?: number, tokenBudget = 6000): { text: string; delivery: ReceiptDelivery } {
    trustedSkill(id, this.home, logicalId);
    const value = loadTrustedSkill(id, this.home, logicalId);
    const packageText = JSON.stringify(value);
    const checksum = createHash('sha256').update(packageText).digest('hex');
    if (offset === undefined && estimateTokens(packageText) <= tokenBudget) return { text: packageText, delivery: { kind: 'package', skillId: id, ...(logicalId ? { logicalId } : {}), sha256: checksum, totalCharacters: packageText.length, offset: 0, deliveredCharacters: packageText.length } };
    const page = pageText(packageText, { formatVersion: 1, id }, 'packageSha256', offset ?? 0, tokenBudget);
    return { text: page.text, delivery: { kind: 'package', skillId: id, ...(logicalId ? { logicalId } : {}), sha256: checksum, totalCharacters: packageText.length, offset: page.offset, deliveredCharacters: page.length } };
  }

  readInstructions(id: string, logicalId?: string): { text: string; delivery: ReceiptDelivery } {
    const text = trustedSkill(id, this.home, logicalId).content;
    return { text, delivery: { kind: 'instructions', skillId: id, ...(logicalId ? { logicalId } : {}), sha256: createHash('sha256').update(text).digest('hex'), totalCharacters: text.length, offset: 0, deliveredCharacters: text.length } };
  }

  readResource(id: string, path: string, logicalId?: string, offset?: number, tokenBudget = 6000): { text: string; delivery: ReceiptDelivery } {
    const content = readTrustedSkillResource(id, path, this.home, logicalId);
    const checksum = createHash('sha256').update(content).digest('hex');
    if (offset === undefined && estimateTokens(content) <= tokenBudget) return { text: content, delivery: { kind: 'resource', skillId: id, ...(logicalId ? { logicalId } : {}), path, sha256: checksum, totalCharacters: content.length, offset: 0, deliveredCharacters: content.length } };
    const page = pageText(content, { formatVersion: 1, id, path }, 'resourceSha256', offset ?? 0, tokenBudget);
    return { text: page.text, delivery: { kind: 'resource', skillId: id, ...(logicalId ? { logicalId } : {}), path, sha256: checksum, totalCharacters: content.length, offset: page.offset, deliveredCharacters: page.length } };
  }

  status(sessionId: unknown, offset = 0, limit = 20, section: 'summary' | 'reads' | 'requirements' | 'edges' = 'reads'): Record<string, unknown> {
    assertNoIncompleteRestore(this.home);
    if (!this.sessions) throw new RetrievalError('CAPABILITY_UNAVAILABLE', 'Receipt sessions are unavailable in this runtime.');
    const verified = new Map<string, ReturnType<typeof trustedSkill>>();
    return this.sessions.status(sessionId, offset, limit, read => {
      try {
        const key = `${read.skillId}\0${read.logicalId ?? ''}`;
        const skill = verified.get(key) ?? trustedSkill(read.skillId, this.home, read.logicalId);
        verified.set(key, skill);
        if (read.kind === 'package') return createHash('sha256').update(JSON.stringify(loadTrustedSkill(read.skillId, this.home, read.logicalId))).digest('hex') === read.sha256 ? 'authorized' : 'identity-changed';
        if (read.kind === 'instructions') return createHash('sha256').update(skill.content).digest('hex') === read.sha256 ? 'authorized' : 'identity-changed';
        const metadata = skill.skill.files.find(file => file.path === read.path);
        return metadata?.sha256 === read.sha256 && loadTrustedSkill(read.skillId, this.home, read.logicalId).resourcePaths.includes(read.path ?? '') ? 'authorized' : 'revoked';
      } catch { return 'revoked'; }
    }, registryRevision(this.home), pkg => {
      try { return trustedSkill(pkg.contentId, this.home, pkg.logicalId).skill.sha256 === pkg.contentHash ? 'authorized' : 'identity-changed'; }
      catch { return 'revoked'; }
    }, section);
  }

  close(sessionId: unknown): { closed: true } {
    if (!this.sessions) throw new RetrievalError('CAPABILITY_UNAVAILABLE', 'Receipt sessions are unavailable in this runtime.');
    return this.sessions.close(sessionId);
  }
}

export function continuationDiagnostics(): { entries: number; bytes: number; maximumEntries: number; maximumBytes: number } {
  cleanPlanCache();
  return { entries: planCache.size, bytes: [...planCache.values()].reduce((sum, item) => sum + item.bytes, 0), maximumEntries: PLAN_CACHE.entries, maximumBytes: PLAN_CACHE.bytes };
}
