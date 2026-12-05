import { dataHome, estimateTokens, readRegistry, searchTrustedSkills } from './store.js';
import { getSkill, skillRoutingMetadataFromContent, trustedIndexedSkill, trustedSkillResourcePaths } from './skills.js';
import { performance } from 'node:perf_hooks';
import { createDependencyCatalog, resolveDependencyPlanFromCatalog, type DependencyPlanResult } from './dependency_service.js';
import type { DependencyLimits, DependencyRoot } from './dependencies.js';

export type ResolveOptions = { harness?: string; budget?: number; maxCandidates?: number; maxRootCandidates?: number; dependencyLimits?: DependencyLimits; home?: string; preferredIds?: string[]; pack?: string };
export type ResolvedSkill = { id: string; logicalId?: string; name: string; score: number; estimatedTokens: number; reasons: string[]; dependencies: string[]; dependencyEdges: { logicalId: string; contentId: string; range?: string }[]; resourcePaths: string[]; stage?: 'plan' | 'investigate' | 'implement' | 'verify' };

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

function resolveSkillsInternal(task: string, options: ResolveOptions = {}, candidateIds: string[] = []): { task: string; harness: string; budget: number; estimatedTokens: number; latencyMs: number; skills: ResolvedSkill[]; stages: { stage: 'plan' | 'investigate' | 'implement' | 'verify'; skills: string[] }[]; dependencyPlan: (DependencyPlanResult & { skippedRoots: { id: string; reason: string; conflicts: DependencyPlanResult['conflicts'] }[]; rootCandidatesTruncated: boolean }) | null } {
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
  const candidates = new Map((terms.length ? searchTrustedSkills(terms.join(' '), 100, home) : []).map(hit => [hit.skill.id, hit]));
  const provisionalIds = new Set(candidateIds);
  for (const id of provisionalIds) {
    const draft = getSkill(id, home);
    if (draft.skill.runtimeTrust !== 'untrusted') throw new Error(`Evaluation candidates must be runtime-untrusted drafts: ${id}`);
    const words = draft.content.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [];
    candidates.set(id, { id, name: draft.skill.name, description: draft.skill.description, sha256: draft.skill.sha256, score: 0, preferred: false, skill: draft.skill, textMatches: terms.filter(term => words.some(word => word === term || term.length >= 4 && word.startsWith(term))), searchText: draft.content });
  }
  for (const id of new Set([...preferredIds, ...packIds])) {
    const loadedSkill = trustedIndexedSkill(id, home);
    if (loadedSkill) candidates.set(id, { ...loadedSkill.skill, score: 0, preferred: true, skill: loadedSkill.skill, textMatches: [], searchText: loadedSkill.content });
  }
  const scored = [...candidates.values()].filter(hit => hit.skill.name !== 'skill-manager')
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
  const bestByName = new Map<string, typeof scored[number]>();
  for (const item of scored) if (item.score >= minimumScore && !bestByName.has(item.skill.name)) bestByName.set(item.skill.name, item);

  if (candidateIds.length) {
    const selected: ResolvedSkill[] = [...bestByName.values()].filter(item => provisionalIds.has(item.skill.id)).slice(0, maxRootCandidates).map(item => {
      const draft = getSkill(item.skill.id, home);
      const routing = skillRoutingMetadataFromContent(draft.content);
      return { id: item.skill.id, name: item.skill.name, score: item.score, estimatedTokens: contextCost(draft), reasons: item.reasons, dependencies: [], dependencyEdges: [], resourcePaths: [], ...(routing.stage ? { stage: routing.stage } : {}) };
    });
    const stages = (['plan', 'investigate', 'implement', 'verify'] as const).flatMap(stage => { const skills = selected.filter(skill => skill.stage === stage).map(skill => skill.id); return skills.length ? [{ stage, skills }] : []; });
    return { task, harness, budget, estimatedTokens: selected.length ? estimateTokens(contextHeader) + selected.reduce((total, skill) => total + skill.estimatedTokens, 0) : 0, latencyMs: Math.round((performance.now() - started) * 100) / 100, skills: selected, stages, dependencyPlan: null };
  }

  const dependencyCatalog = createDependencyCatalog(home);
  const skippedRoots: { id: string; reason: string; conflicts: DependencyPlanResult['conflicts'] }[] = [];
  const rootCandidates = [...bestByName.values()];
  const rootCandidatesTruncated = rootCandidates.length > maxRootCandidates;
  const rootInfo = new Map<string, { score: number; reasons: string[] }>();
  const acceptedRoots: DependencyRoot[] = [];
  let dependencyPlan: DependencyPlanResult | null = null;
  let lastFailedPlan: DependencyPlanResult | null = null;
  const availableTokens = budget - estimateTokens(contextHeader);
  for (const candidate of rootCandidates.slice(0, maxRootCandidates)) {
    const relations = dependencyCatalog.candidates.filter(item => item.contentId === candidate.skill.id && item.eligible !== false).sort((a, b) => a.logicalId.localeCompare(b.logicalId));
    const relation = relations[0];
    if (!relation) { skippedRoots.push({ id: candidate.skill.id, reason: 'No runtime-eligible logical package relationship is available.', conflicts: [] }); continue; }
    const root: DependencyRoot = { logicalId: relation.logicalId, contentId: relation.contentId };
    const proposed = [...acceptedRoots, root];
    const limits: DependencyLimits = { ...options.dependencyLimits, maxInstructionTokens: Math.max(1, Math.min(options.dependencyLimits?.maxInstructionTokens ?? 6000, availableTokens)) };
    const plan = resolveDependencyPlanFromCatalog(proposed, dependencyCatalog, limits);
    if (availableTokens < 1 && plan.status === 'resolved') {
      skippedRoots.push({ id: candidate.skill.id, reason: 'Context budget cannot fit the resolver header and instructions.', conflicts: [] });
      continue;
    }
    if (plan.status === 'resolved') {
      acceptedRoots.push(root);
      rootInfo.set(relation.logicalId, { score: candidate.score, reasons: candidate.reasons });
      dependencyPlan = plan;
    } else {
      lastFailedPlan = plan;
      skippedRoots.push({ id: candidate.skill.id, reason: plan.reason?.reason ?? plan.conflicts[0]?.kind ?? plan.status, conflicts: plan.conflicts });
    }
  }
  if (!dependencyPlan && lastFailedPlan) dependencyPlan = lastFailedPlan;
  const lock = dependencyPlan?.status === 'resolved' ? dependencyPlan : null;
  const selected: ResolvedSkill[] = [];
  const byContent = new Map<string, ResolvedSkill>();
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
    const existing = byContent.get(pkg.contentId);
    const root = rootInfo.get(pkg.logicalId);
    const routing = skillRoutingMetadataFromContent(loaded.content);
    const dependencyEdges = [...(existing?.dependencyEdges ?? []), ...pkg.dependencies].filter((edge, index, all) => all.findIndex(value => value.logicalId === edge.logicalId && value.contentId === edge.contentId && value.range === edge.range) === index);
    const item: ResolvedSkill = {
      id: pkg.contentId, logicalId: existing?.logicalId ?? pkg.logicalId, name: pkg.name, score: root?.score ?? existing?.score ?? 0,
      estimatedTokens: existing?.estimatedTokens ?? contextCost(loaded), reasons: root?.reasons ?? existing?.reasons ?? [`Declared dependency of ${pkg.name}.`],
      dependencies: dependencyEdges.map(edge => edge.contentId), dependencyEdges, resourcePaths: trustedSkillResourcePaths(loaded, home), ...(routing.stage ? { stage: routing.stage } : {})
    };
    if (existing) selected[selected.indexOf(existing)] = item; else selected.push(item);
    byContent.set(pkg.contentId, item);
  }
  const estimatedTokens = selected.length ? estimateTokens(contextHeader) + selected.reduce((total, item) => total + item.estimatedTokens, 0) : 0;
  const reportedPlan = dependencyPlan ? { ...dependencyPlan, skippedRoots, rootCandidatesTruncated } : null;
  const stages = (['plan', 'investigate', 'implement', 'verify'] as const).flatMap(stage => {
    const skills = selected.filter(skill => skill.stage === stage).map(skill => skill.id);
    return skills.length ? [{ stage, skills }] : [];
  });
  return { task, harness, budget, estimatedTokens: selected.length ? estimatedTokens : 0, latencyMs: Math.round((performance.now() - started) * 100) / 100, skills: selected, stages, dependencyPlan: reportedPlan };
}

export function resolveSkills(task: string, options: ResolveOptions = {}): ReturnType<typeof resolveSkillsInternal> {
  return resolveSkillsInternal(task, options);
}

export function resolveSkillsForEvaluation(task: string, candidateIds: string[], options: ResolveOptions = {}): ReturnType<typeof resolveSkillsInternal> {
  if (!Array.isArray(candidateIds) || candidateIds.length > 5 || new Set(candidateIds).size !== candidateIds.length || candidateIds.some(id => !/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id))) throw new Error('Evaluation accepts up to five unique exact skill IDs.');
  return resolveSkillsInternal(task, options, candidateIds);
}
