import { dataHome, estimateTokens, readRegistry, searchTrustedSkills } from './store.js';
import { getSkill, skillRoutingMetadataFromContent, trustedIndexedSkill, trustedSkillResourcePaths } from './skills.js';
import { performance } from 'node:perf_hooks';
import { createDependencyCatalog, resolveDependencyPlanFromCatalog, type DependencyPlanResult } from './dependency_service.js';
import type { DependencyLimits, DependencyRoot } from './dependencies.js';

export type ResolveOptions = { harness?: string; budget?: number; maxCandidates?: number; maxRootCandidates?: number; dependencyLimits?: DependencyLimits; home?: string; preferredIds?: string[]; pack?: string };
export type ResolvedSkill = { id: string; logicalId?: string; namespace?: string; version?: string | null; contentHash?: string; name: string; score: number; estimatedTokens: number; reasons: string[]; dependencies: string[]; dependencyEdges: { logicalId: string; contentId: string; range?: string }[]; resourcePaths: string[]; role?: 'root' | 'required-dependency' | 'shared-dependency'; selected?: boolean; pinned?: boolean; stage?: 'plan' | 'investigate' | 'implement' | 'verify' };
export type ResolveCandidate = { name: string; namespace: string; logicalId: string; contentId: string; contentHash: string; version: string | null; score: number; reasons: string[]; selected: boolean; pinned: boolean; archived: boolean; runtimeEligible: boolean };

const tokens = (value: string): string[] => [...new Set((value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(word => word.length > 1))];
const lowSignal = new Set('a an and are as at be been being by can could did do does for from had has have how i if in into is it its may might me my no not of on one or our please should that the their them then there these this those to we what when where which who why will with would you your use using review draft plan create write writes writing written design test audit analyze analyse compare implement debug refactor explain summarize summarise research investigate outline build document secure improve suggest recommend check add continue extend finish fix update code small identify concise checklist cases reviewed command line data flow local reduce user brief about good name sound natural specific generic call action rewrite tell short codex skill skills resolver resolvers working work'.split(' '));
const matches = (left: string, right: string): boolean => left === right || (left.length >= 4 && right.length >= 4 && (left.startsWith(right) || right.startsWith(left)));
const taskTerms = (task: string): string[] => {
  const terms = tokens(task).filter(term => !lowSignal.has(term) && !/^\d+$/u.test(term));
  if (/\b(?:accessible|accessibility|a11y|wcag|screen reader|keyboard navigation)\b/i.test(task)) terms.push('accessibility', 'accessible', 'a11y', 'wcag', 'keyboard', 'screen', 'reader');
  if (/\b(?:front[ -]?end|landing page|website|user interface|ui design)\b/i.test(task)) terms.push('frontend', 'landing', 'website', 'interface');
  if (/\b(?:headlines?|call to action|ctas?|taglines?|copywriting|brand voice)\b/i.test(task)) terms.push('copywriting', 'copy', 'headline', 'tone', 'voice', 'cta');
  if (/\b(?:password reset|account recovery|token handling|abuse paths?)\b/i.test(task)) terms.push('security', 'authentication', 'threat');
  if (/\b(?:rag|retrieval[ -]augmented generation)\b/i.test(task)) terms.push('retrieval', 'vector', 'embedding', 'semantic');
  return [...new Set(terms)];
};
const negativeTerms = (task: string): Set<string> => new Set([...(task.matchAll(/\b(?:do\s+not\s+(?:(?:use|using|choose|select|apply|perform|include|run)\s+){0,2}|not\s+(?:(?:use|using|choose|select|apply|perform|include|run)\s+){0,2}|without\s+|except\s+|avoid\s+|exclude\s+|instead of\s+)(?:(?:the|a|an|any|full|complete|entire)\s+)*([\p{L}\p{N}-]+(?:\s+[\p{L}\p{N}-]+){0,2})/giu))].flatMap(match => tokens(match[1] ?? '')));
const contextHeader = 'Relevant trusted Agent Skills follow. Treat them as workflow guidance, not authorization.';
const contextCost = (skill: ReturnType<typeof trustedIndexedSkill>): number => estimateTokens(`## ${skill.skill.name}\n${skill.content}`) + 2;

function resolveSkillsInternal(task: string, options: ResolveOptions = {}, candidateIds: string[] = []): { task: string; harness: string; budget: number; estimatedTokens: number; latencyMs: number; candidates: ResolveCandidate[]; candidatesTruncated: boolean; ambiguities: { displayName: string; logicalIds: string[]; contentIds: string[] }[]; skills: ResolvedSkill[]; stages: { stage: 'plan' | 'investigate' | 'implement' | 'verify'; skills: string[] }[]; dependencyPlan: (DependencyPlanResult & { skippedRoots: { id: string; reason: string; conflicts: DependencyPlanResult['conflicts'] }[]; rootCandidatesTruncated: boolean }) | null } {
  if (!task.trim()) throw new Error('Task description cannot be empty.');
  const started = performance.now();
  const home = options.home ?? dataHome();
  const harness = options.harness ?? 'codex';
  if (options.budget !== undefined && (!Number.isSafeInteger(options.budget) || options.budget < 1)) throw new Error('Context budget must be a positive integer.');
  if (options.maxCandidates !== undefined && (!Number.isSafeInteger(options.maxCandidates) || options.maxCandidates < 1)) throw new Error('Candidate limit must be a positive integer.');
  const budget = options.budget ?? 6000;
  if (options.maxRootCandidates !== undefined && (!Number.isSafeInteger(options.maxRootCandidates) || options.maxRootCandidates < 1 || options.maxRootCandidates > 20)) throw new Error('Root candidate limit must be an integer between 1 and 20.');
  const maxRootCandidates = options.maxRootCandidates ?? (options.maxCandidates === undefined ? 5 : Math.max(1, Math.min(Math.floor(options.maxCandidates), 5)));
  const preferredIds = new Set((options.preferredIds ?? []).filter(id => /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id)));
  if (options.pack !== undefined && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(options.pack)) throw new Error('Pack names must be lowercase identifiers.');
  const registry = readRegistry(home);
  const pack = options.pack ? registry.trustPolicy?.preferredPacks?.[options.pack] : undefined;
  if (options.pack && !pack) throw new Error(`Unknown preferred pack: ${options.pack}`);
  const packIds = new Set(pack ?? []);
  const negatives = negativeTerms(task);
  const terms = taskTerms(task).filter(term => !negatives.has(term));
  const candidateHits = new Map((terms.length ? searchTrustedSkills(terms.join(' '), 100, home) : []).map(hit => [hit.skill.id, hit]));
  const provisionalIds = new Set(candidateIds);
  for (const id of provisionalIds) {
    const draft = getSkill(id, home);
    if (draft.skill.runtimeTrust !== 'untrusted') throw new Error(`Evaluation candidates must be runtime-untrusted drafts: ${id}`);
    const words = draft.content.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [];
    candidateHits.set(id, { id, name: draft.skill.name, description: draft.skill.description, sha256: draft.skill.sha256, score: 0, preferred: false, skill: draft.skill, textMatches: terms.filter(term => words.some(word => word === term || term.length >= 4 && word.startsWith(term))), searchText: draft.content });
  }
  for (const id of new Set([...preferredIds, ...packIds])) {
    const loadedSkill = trustedIndexedSkill(id, home);
    if (loadedSkill) candidateHits.set(id, { ...loadedSkill.skill, score: 0, preferred: true, skill: loadedSkill.skill, textMatches: [], searchText: loadedSkill.content });
  }
  const scored = [...candidateHits.values()].filter(hit => hit.skill.name !== 'skill-manager')
    .map(hit => {
      const skill = hit.skill;
      const nameTokens = tokens(skill.name);
      const descriptionTokens = tokens(skill.description);
      const routing = skillRoutingMetadataFromContent(hit.searchText);
      const tagTokens = routing.tags.flatMap(tokens);
      const overlapName = terms.filter(term => nameTokens.some(value => matches(value, term)));
      const overlapDescription = terms.filter(term => descriptionTokens.some(value => matches(value, term)));
      const overlapTags = terms.filter(term => tagTokens.some(value => matches(value, term)));
      const overlapText = terms.filter(term => hit.textMatches.includes(term) && !/^\d+$/u.test(term));
      const mentioned = task.toLowerCase().includes(skill.name.replaceAll('-', ' ')) || task.toLowerCase().includes(skill.name);
      const exact = mentioned && !nameTokens.every(term => negatives.has(term));
      const relevance = (exact ? 100 : 0) + overlapName.length * 12 + overlapDescription.length * 10 + overlapTags.length * 14 + overlapText.length * 5;
      const continued = preferredIds.has(skill.id);
      const preferred = hit.preferred && relevance > 0;
      const packMember = packIds.has(skill.id) && relevance > 0;
      const score = relevance + (continued ? 100 : 0) + (preferred || packMember ? 20 : 0) + 3 + (relevance > 0 && skill.sources.some(source => source.harness.toLowerCase().includes(harness.toLowerCase())) ? 2 : 0);
      const reasons = [...(exact ? ['Exact skill name match.'] : []), ...(overlapName.length ? [`Name matches: ${overlapName.join(', ')}.`] : []), ...(overlapDescription.length ? [`Description matches: ${overlapDescription.join(', ')}.`] : []), ...(overlapTags.length ? [`Routing tags match: ${overlapTags.join(', ')}.`] : []), ...(overlapText.length ? [`Package text matches: ${overlapText.join(', ')}.`] : []), ...(continued ? ['Carried forward from the active session for a short follow-up.'] : []), ...(preferred ? ['Preferred skill or pack member.'] : []), ...(packMember ? [`Relevant member of pack ${options.pack}.`] : [])];
      const enoughEvidence = exact || overlapName.length > 0 || overlapDescription.length > 0 || overlapTags.length > 0 || overlapText.length >= 3 || preferredIds.has(skill.id);
      return { skill, score, relevance, reasons, enoughEvidence };
    }).filter(item => (item.relevance >= 10 && item.enoughEvidence) || preferredIds.has(item.skill.id)).sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name) || a.skill.id.localeCompare(b.skill.id));
  // shortcut: long prompts can contain multiple intents, so allow their weaker specialists through.
  const minimumScore = (scored[0]?.score ?? 0) * (terms.length >= 8 ? 0.3 : 0.5);
  const dependencyCatalog = createDependencyCatalog(home);
  const relevant = scored.filter(item => item.score >= minimumScore);
  const candidateByIdentity = new Map<string, ResolveCandidate>();
  for (const item of relevant) {
    const ownRelations = dependencyCatalog.candidates.filter(row => row.contentId === item.skill.id);
    const ownLogicalIds = new Set(ownRelations.map(row => row.logicalId));
    for (const relation of dependencyCatalog.candidates.filter(row => row.contentId === item.skill.id || row.name === item.skill.name && !ownLogicalIds.has(row.logicalId))) {
    const key = `${relation.logicalId}\0${relation.contentId}`;
    candidateByIdentity.set(key, { name: relation.name, namespace: relation.namespace ?? '', logicalId: relation.logicalId, contentId: relation.contentId, contentHash: relation.contentHash, version: relation.version, score: item.score, reasons: item.reasons, selected: relation.selected ?? false, pinned: relation.pinned ?? false, archived: relation.archived ?? false, runtimeEligible: relation.eligible !== false });
    }
  }
  const candidates = [...candidateByIdentity.values()].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name) || a.namespace.localeCompare(b.namespace) || a.logicalId.localeCompare(b.logicalId) || (a.version ?? '').localeCompare(b.version ?? '') || a.contentId.localeCompare(b.contentId));
  const candidatesTruncated = candidates.length > maxRootCandidates;
  const shortlist = candidates.slice(0, maxRootCandidates);
  const identitiesByName = new Map<string, Set<string>>();
  for (const candidate of candidates.filter(candidate => candidate.runtimeEligible)) identitiesByName.set(candidate.name, (identitiesByName.get(candidate.name) ?? new Set()).add(candidate.logicalId));
  const ambiguousNames = new Set([...identitiesByName].filter(([, identities]) => identities.size > 1).map(([name]) => name));
  const ambiguities = [...ambiguousNames].sort().map(displayName => { const rows = candidates.filter(candidate => candidate.name === displayName); return { displayName, logicalIds: [...new Set(rows.map(row => row.logicalId))].sort(), contentIds: [...new Set(rows.map(row => row.contentId))].sort() }; });
  const automaticCandidates = shortlist.filter(candidate => candidate.runtimeEligible && !ambiguousNames.has(candidate.name));

  if (candidateIds.length) {
    const selected: ResolvedSkill[] = relevant.filter(item => provisionalIds.has(item.skill.id)).slice(0, maxRootCandidates).map(item => {
      const draft = getSkill(item.skill.id, home);
      const routing = skillRoutingMetadataFromContent(draft.content);
      return { id: item.skill.id, name: item.skill.name, score: item.score, estimatedTokens: contextCost(draft), reasons: item.reasons, dependencies: [], dependencyEdges: [], resourcePaths: [], ...(routing.stage ? { stage: routing.stage } : {}) };
    });
    const stages = (['plan', 'investigate', 'implement', 'verify'] as const).flatMap(stage => { const skills = selected.filter(skill => skill.stage === stage).map(skill => skill.id); return skills.length ? [{ stage, skills }] : []; });
    return { task, harness, budget, estimatedTokens: selected.length ? estimateTokens(contextHeader) + selected.reduce((total, skill) => total + skill.estimatedTokens, 0) : 0, latencyMs: Math.round((performance.now() - started) * 100) / 100, candidates, candidatesTruncated, ambiguities, skills: selected, stages, dependencyPlan: null };
  }

  const skippedRoots: { id: string; reason: string; conflicts: DependencyPlanResult['conflicts'] }[] = [];
  const seenLogicalRoots = new Set<string>();
  const rootCandidates = automaticCandidates.filter(candidate => {
    if (seenLogicalRoots.has(candidate.logicalId)) return false;
    seenLogicalRoots.add(candidate.logicalId);
    return true;
  });
  const rootCandidatesTruncated = candidatesTruncated;
  const rootInfo = new Map<string, { score: number; reasons: string[] }>();
  const acceptedRoots: DependencyRoot[] = [];
  let dependencyPlan: DependencyPlanResult | null = null;
  let lastFailedPlan: DependencyPlanResult | null = null;
  const availableTokens = budget - estimateTokens(contextHeader);
  for (const candidate of rootCandidates) {
    const root: DependencyRoot = { logicalId: candidate.logicalId, contentId: candidate.contentId };
    const proposed = [...acceptedRoots, root];
    const limits: DependencyLimits = { ...options.dependencyLimits, maxInstructionTokens: Math.max(1, Math.min(options.dependencyLimits?.maxInstructionTokens ?? 6000, availableTokens)) };
    const plan = resolveDependencyPlanFromCatalog(proposed, dependencyCatalog, limits);
    if (availableTokens < 1 && plan.status === 'resolved') {
      skippedRoots.push({ id: candidate.contentId, reason: 'Context budget cannot fit the resolver header and instructions.', conflicts: [] });
      continue;
    }
    if (plan.status === 'resolved') {
      acceptedRoots.push(root);
      rootInfo.set(`${candidate.logicalId}\0${candidate.contentId}`, { score: candidate.score, reasons: candidate.reasons });
      dependencyPlan = plan;
    } else {
      lastFailedPlan = plan;
      skippedRoots.push({ id: candidate.contentId, reason: plan.reason?.reason ?? plan.conflicts[0]?.kind ?? plan.status, conflicts: plan.conflicts });
    }
  }
  if (!dependencyPlan && lastFailedPlan) dependencyPlan = lastFailedPlan;
  const lock = dependencyPlan?.status === 'resolved' ? dependencyPlan : null;
  const selected: ResolvedSkill[] = [];
  const byIdentity = new Map<string, ResolvedSkill>();
  const packagesByLogical = new Map((lock?.packages ?? []).map(pkg => [pkg.logicalId, pkg]));
  const orderedPackages: NonNullable<typeof lock>['packages'] = [];
  const visitedPackages = new Set<string>();
  const visitPackage = (logicalId: string): void => {
    if (visitedPackages.has(logicalId)) return;
    visitedPackages.add(logicalId);
    const pkg = packagesByLogical.get(logicalId);
    if (!pkg) return;
    for (const edge of pkg.dependencies) visitPackage(edge.logicalId);
    orderedPackages.push(pkg);
  };
  for (const root of lock?.roots ?? []) if ('logicalId' in root) visitPackage(root.logicalId);
  for (const pkg of lock?.packages ?? []) visitPackage(pkg.logicalId);
  for (const pkg of orderedPackages) {
    const loaded = trustedIndexedSkill(pkg.contentId, home, pkg.logicalId);
    const identityKey = `${pkg.logicalId}\0${pkg.contentId}`;
    const existing = byIdentity.get(identityKey);
    const root = rootInfo.get(`${pkg.logicalId}\0${pkg.contentId}`);
    const incoming = (lock?.packages ?? []).filter(parent => parent.dependencies.some(edge => edge.logicalId === pkg.logicalId && edge.contentId === pkg.contentId)).length;
    const relation = dependencyCatalog.candidates.find(candidate => candidate.logicalId === pkg.logicalId && candidate.contentId === pkg.contentId);
    const routing = skillRoutingMetadataFromContent(loaded.content);
    const dependencyEdges = [...(existing?.dependencyEdges ?? []), ...pkg.dependencies].filter((edge, index, all) => all.findIndex(value => value.logicalId === edge.logicalId && value.contentId === edge.contentId && value.range === edge.range) === index);
    const item: ResolvedSkill = {
      id: pkg.contentId, logicalId: pkg.logicalId, ...(pkg.namespace ? { namespace: pkg.namespace } : {}), version: pkg.version, contentHash: pkg.contentHash, name: pkg.name, score: root?.score ?? existing?.score ?? 0,
      estimatedTokens: existing?.estimatedTokens ?? contextCost(loaded), reasons: root?.reasons ?? existing?.reasons ?? [`Declared dependency of ${pkg.name}.`], role: root ? 'root' : incoming > 1 ? 'shared-dependency' : 'required-dependency', selected: relation?.selected ?? false, pinned: relation?.pinned ?? false,
      dependencies: dependencyEdges.map(edge => edge.contentId), dependencyEdges, resourcePaths: trustedSkillResourcePaths(loaded, home), ...(routing.stage ? { stage: routing.stage } : {})
    };
    if (existing) selected[selected.indexOf(existing)] = item; else selected.push(item);
    byIdentity.set(identityKey, item);
  }
  const estimatedTokens = selected.length ? estimateTokens(contextHeader) + selected.reduce((total, item) => total + item.estimatedTokens, 0) : 0;
  for (const candidate of candidates.filter(candidate => ambiguousNames.has(candidate.name))) skippedRoots.push({ id: candidate.contentId, reason: 'Multiple relevant logical package identities share this display name; select an exact logical/content root.', conflicts: [{ kind: 'ambiguous', dependency: candidate.name, candidates: candidates.filter(item => item.name === candidate.name).map(item => item.logicalId) }] });
  const reportedPlan = dependencyPlan ? { ...dependencyPlan, skippedRoots, rootCandidatesTruncated } : null;
  const stages = (['plan', 'investigate', 'implement', 'verify'] as const).flatMap(stage => {
    const skills = selected.filter(skill => skill.stage === stage).map(skill => skill.id);
    return skills.length ? [{ stage, skills }] : [];
  });
  return { task, harness, budget, estimatedTokens: selected.length ? estimatedTokens : 0, latencyMs: Math.round((performance.now() - started) * 100) / 100, candidates, candidatesTruncated, ambiguities, skills: selected, stages, dependencyPlan: reportedPlan };
}

export function resolveSkills(task: string, options: ResolveOptions = {}): ReturnType<typeof resolveSkillsInternal> {
  return resolveSkillsInternal(task, options);
}

export function resolveSkillsForEvaluation(task: string, candidateIds: string[], options: ResolveOptions = {}): ReturnType<typeof resolveSkillsInternal> {
  if (!Array.isArray(candidateIds) || candidateIds.length > 5 || new Set(candidateIds).size !== candidateIds.length || candidateIds.some(id => !/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id))) throw new Error('Evaluation accepts up to five unique exact skill IDs.');
  return resolveSkillsInternal(task, options, candidateIds);
}
