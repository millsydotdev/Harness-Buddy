import { dataHome, estimateTokens, readRegistry, searchTrustedSkills } from './store.js';
import { getSkill, skillRoutingMetadataFromContent, trustedIndexedSkill, trustedSkillResourcePaths } from './skills.js';
import { performance } from 'node:perf_hooks';
import semver from 'semver';
import { createDependencyCatalog, resolveDependencyPlanFromCatalog, type DependencyPlanResult } from './dependency_service.js';
import type { DependencyLimits, DependencyRoot } from './dependencies.js';
import type { PackageVersionRecord, Registry } from './types.js';

export type RequiredSkillSelector = string | DependencyRoot;
export type RequiredSkillResult = { selector: RequiredSkillSelector; status: 'exact-verified' | 'required-unavailable'; contentId?: string; logicalId?: string; version?: string | null; reason?: string };
export type ResolveOptions = { harness?: string; budget?: number; maxCandidates?: number; maxRootCandidates?: number; dependencyLimits?: DependencyLimits; home?: string; preferredIds?: string[]; pack?: string; requiredSkills?: RequiredSkillSelector[] };
export type ResolvedSkill = { id: string; logicalId?: string; name: string; score: number; estimatedTokens: number; reasons: string[]; dependencies: string[]; dependencyEdges: { logicalId: string; contentId: string; range?: string }[]; resourcePaths: string[]; required?: boolean; stage?: 'plan' | 'investigate' | 'implement' | 'verify' };
type ResolveResult = { task: string; harness: string; budget: number; estimatedTokens: number; latencyMs: number; resolutionStatus: 'exact-verified' | 'similar-only' | 'required-unavailable' | 'no-match'; recommendationStatus: 'similar-only' | 'none'; requirements: RequiredSkillResult[]; recommendations: ResolvedSkill[]; skills: ResolvedSkill[]; stages: { stage: 'plan' | 'investigate' | 'implement' | 'verify'; skills: string[] }[]; dependencyPlan: (DependencyPlanResult & { skippedRoots: { id: string; reason: string; conflicts: DependencyPlanResult['conflicts'] }[]; rootCandidatesTruncated: boolean }) | null };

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

const validSkillId = /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/;
const validLogicalId = /^pkg--[a-f0-9]{32}$/;
const validSkillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

type RequiredRoot = { logicalId: string; contentId?: string; range?: string };

function requiredRoots(selectors: RequiredSkillSelector[], registry: Registry): { roots: RequiredRoot[]; results: RequiredSkillResult[] } {
  const versions = registry.packageVersions;
  if (!Array.isArray(selectors) || selectors.length < 1 || selectors.length > 10) throw new Error('Required skills must contain between 1 and 10 selectors.');
  const roots: RequiredRoot[] = [];
  const results: RequiredSkillResult[] = [];
  for (const selector of selectors) {
    let root: RequiredRoot | undefined;
    let rows: PackageVersionRecord[] = [];
    let reason = 'not-found';
    if (typeof selector === 'string') {
      if (validSkillId.test(selector)) {
        rows = versions.filter(item => item.contentId === selector);
        if (rows.length === 1) root = { logicalId: rows[0]!.logicalId, contentId: selector };
        else if (rows.length > 1) reason = 'ambiguous-identity';
      } else if (validLogicalId.test(selector)) {
        rows = versions.filter(item => item.logicalId === selector);
        if (rows.length) root = { logicalId: selector };
      } else if (validSkillName.test(selector.toLowerCase())) {
        rows = versions.filter(item => item.name.toLowerCase() === selector.toLowerCase());
        const logicalIds = [...new Set(rows.map(item => item.logicalId))];
        if (logicalIds.length === 1) root = { logicalId: logicalIds[0]! };
        else if (logicalIds.length > 1) {
          const preferred = rows.filter(item => {
            const state = registry.packageLifecycle?.packages[item.logicalId];
            return state?.pinnedContentId === item.contentId || state?.selectedContentId === item.contentId;
          });
          const chosen = preferred.length === 1 ? preferred[0] : undefined;
          if (chosen) root = { logicalId: chosen.logicalId, contentId: chosen.contentId };
          else reason = 'ambiguous-identity';
        }
      }
    } else if (selector && typeof selector === 'object' && !Array.isArray(selector)) {
      const row = selector as Record<string, unknown>;
      if (Object.keys(row).every(key => ['logicalId', 'contentId', 'range'].includes(key))
        && typeof row.logicalId === 'string' && validLogicalId.test(row.logicalId)
        && (row.contentId === undefined || typeof row.contentId === 'string' && validSkillId.test(row.contentId))
        && (row.range === undefined || typeof row.range === 'string' && !!semver.validRange(row.range))) {
        rows = versions.filter(item => item.logicalId === row.logicalId && (row.contentId === undefined || item.contentId === row.contentId));
        if (rows.length) root = { logicalId: row.logicalId, ...(typeof row.contentId === 'string' ? { contentId: row.contentId } : {}), ...(typeof row.range === 'string' ? { range: row.range } : {}) };
      } else if (Object.keys(row).length === 1 && typeof row.contentId === 'string' && validSkillId.test(row.contentId)) {
        rows = versions.filter(item => item.contentId === row.contentId);
        const logicalIds = [...new Set(rows.map(item => item.logicalId))];
        if (logicalIds.length === 1) root = { logicalId: logicalIds[0]!, contentId: row.contentId };
        else if (logicalIds.length > 1) reason = 'ambiguous-identity';
      }
    }
    if (!root) { results.push({ selector, status: 'required-unavailable', reason }); continue; }
    let resolvedRoot: RequiredRoot = root;
    const rootRows = versions.filter(item => item.logicalId === resolvedRoot.logicalId && (!resolvedRoot.contentId || item.contentId === resolvedRoot.contentId));
    if (!resolvedRoot.contentId && rootRows.length > 1) {
      const state = registry.packageLifecycle?.packages[resolvedRoot.logicalId];
      const chosen = state?.pinnedContentId ?? state?.selectedContentId;
      if (chosen) resolvedRoot = { logicalId: resolvedRoot.logicalId, contentId: chosen };
    }
    roots.push(resolvedRoot);
    results.push({ selector, status: 'required-unavailable', logicalId: resolvedRoot.logicalId, ...(resolvedRoot.contentId ? { contentId: resolvedRoot.contentId } : {}), reason: 'not-verified' });
  }
  return { roots, results };
}

function resolveSkillsInternal(task: string, options: ResolveOptions = {}, candidateIds: string[] = []): ResolveResult {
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
  const requirements = options.requiredSkills ? requiredRoots(options.requiredSkills, registry) : { roots: [], results: [] };
  const selectorKey = (value: RequiredSkillSelector): string => typeof value === 'string' ? value : value && typeof value === 'object' && 'logicalId' in value ? `${value.logicalId}:${value.contentId ?? ''}:${value.range ?? ''}` : value && typeof value === 'object' ? value.contentId : String(value);
  if (options.requiredSkills && new Set(options.requiredSkills.map(selectorKey)).size !== options.requiredSkills.length) throw new Error('Required skill selectors must be unique.');
  const availableTokens = budget - estimateTokens(contextHeader);
  let requiredPlan: DependencyPlanResult | null = null;
  const requirementPlans = requirements.roots.map(root => resolveDependencyPlanFromCatalog([root], createDependencyCatalog(home), {
    ...options.dependencyLimits,
    maxInstructionTokens: Math.max(1, Math.min(options.dependencyLimits?.maxInstructionTokens ?? 6000, availableTokens))
  }));
  let rootIndex = 0;
  const verifiedRequiredRoots: RequiredRoot[] = [];
  for (let index = 0; index < requirements.results.length; index++) {
    const result = requirements.results[index]!;
    if (result.reason !== 'not-verified') continue;
    const root = requirements.roots[rootIndex]!;
    const plan = requirementPlans[rootIndex++]!;
    const match = plan.status === 'resolved' ? plan.packages.find(item => item.logicalId === root.logicalId && (!root.contentId || item.contentId === root.contentId)) : undefined;
    if (!match) {
      requirements.results[index] = { ...result, reason: plan.conflicts[0]?.reason ?? plan.conflicts[0]?.kind ?? plan.reason?.reason ?? 'unavailable' };
    } else {
      requirements.results[index] = { ...result, status: 'exact-verified', logicalId: match.logicalId, contentId: match.contentId, version: match.version };
      verifiedRequiredRoots.push(root);
    }
  }
  if (verifiedRequiredRoots.length) {
    const combined = resolveDependencyPlanFromCatalog(verifiedRequiredRoots, createDependencyCatalog(home), {
      ...options.dependencyLimits,
      maxInstructionTokens: Math.max(1, Math.min(options.dependencyLimits?.maxInstructionTokens ?? 6000, availableTokens))
    });
    if (combined.status === 'resolved') requiredPlan = combined;
    else {
      for (let index = 0; index < requirements.results.length; index++) if (requirements.results[index]?.status === 'exact-verified') requirements.results[index] = { ...requirements.results[index]!, status: 'required-unavailable', reason: combined.conflicts[0]?.reason ?? combined.conflicts[0]?.kind ?? combined.reason?.reason ?? 'required-conflict' };
      verifiedRequiredRoots.length = 0;
    }
  }
  const verifiedRequiredIds = new Set((requiredPlan?.packages ?? []).filter(item => verifiedRequiredRoots.some(root => root.logicalId === item.logicalId && (!root.contentId || root.contentId === item.contentId))).map(item => item.contentId));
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
    const recommendations = selected.filter(skill => !verifiedRequiredIds.has(skill.id));
    return { task, harness, budget, estimatedTokens: selected.length ? estimateTokens(contextHeader) + selected.reduce((total, skill) => total + skill.estimatedTokens, 0) : 0, latencyMs: Math.round((performance.now() - started) * 100) / 100, resolutionStatus: requirements.results.length ? requirements.results.every(item => item.status === 'exact-verified') ? 'exact-verified' : 'required-unavailable' : selected.length ? 'similar-only' : 'no-match', recommendationStatus: recommendations.length ? 'similar-only' : 'none', requirements: requirements.results, recommendations, skills: selected, stages, dependencyPlan: null };
  }

  const dependencyCatalog = createDependencyCatalog(home);
  const skippedRoots: { id: string; reason: string; conflicts: DependencyPlanResult['conflicts'] }[] = [];
  const rootCandidates = [...bestByName.values()].filter(item => !verifiedRequiredIds.has(item.skill.id));
  const rootCandidatesTruncated = rootCandidates.length > maxRootCandidates;
  const rootInfo = new Map<string, { score: number; reasons: string[] }>();
  const acceptedRoots: DependencyRoot[] = [...verifiedRequiredRoots];
  for (const pkg of requiredPlan?.packages ?? []) if (verifiedRequiredIds.has(pkg.contentId)) rootInfo.set(pkg.logicalId, { score: Number.MAX_SAFE_INTEGER, reasons: ['Required selector matched an exact, trusted, integrity-verified package version.'] });
  let dependencyPlan: DependencyPlanResult | null = requiredPlan;
  let lastFailedPlan: DependencyPlanResult | null = null;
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
      dependencies: dependencyEdges.map(edge => edge.contentId), dependencyEdges, resourcePaths: trustedSkillResourcePaths(loaded, home), ...(verifiedRequiredIds.has(pkg.contentId) ? { required: true } : {}), ...(routing.stage ? { stage: routing.stage } : {})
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
  const recommendations = selected.filter(skill => !verifiedRequiredIds.has(skill.id));
  return { task, harness, budget, estimatedTokens: selected.length ? estimatedTokens : 0, latencyMs: Math.round((performance.now() - started) * 100) / 100, resolutionStatus: requirements.results.length ? requirements.results.every(item => item.status === 'exact-verified') ? 'exact-verified' : 'required-unavailable' : selected.length ? 'similar-only' : 'no-match', recommendationStatus: recommendations.length ? 'similar-only' : 'none', requirements: requirements.results, recommendations, skills: selected, stages, dependencyPlan: reportedPlan };
}

export function resolveSkills(task: string, options: ResolveOptions = {}): ReturnType<typeof resolveSkillsInternal> {
  return resolveSkillsInternal(task, options);
}

export function resolveSkillsForEvaluation(task: string, candidateIds: string[], options: ResolveOptions = {}): ReturnType<typeof resolveSkillsInternal> {
  if (!Array.isArray(candidateIds) || candidateIds.length > 5 || new Set(candidateIds).size !== candidateIds.length || candidateIds.some(id => !/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id))) throw new Error('Evaluation accepts up to five unique exact skill IDs.');
  return resolveSkillsInternal(task, options, candidateIds);
}
