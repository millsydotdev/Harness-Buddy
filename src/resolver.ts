import { dataHome, estimateTokens, readRegistryReadOnly, searchTrustedSkills } from './store.js';
import { getSkill, skillRoutingMetadataFromContent, trustedIndexedSkill, trustedSkillResourcePaths } from './skills.js';
import { localVectorCandidateScores } from './vector_search.js';
import { performance } from 'node:perf_hooks';
import semver from 'semver';
import { createDependencyCatalog, resolveDependencyPlanFromCatalog, type DependencyPlanResult } from './dependency_service.js';
import type { DependencyLimits, DependencyRoot } from './dependencies.js';
import type { PackageVersionRecord, Registry } from './types.js';

export type RequiredSkillSelector = string | DependencyRoot;
export type RequiredSkillResult = { selector: RequiredSkillSelector; status: 'exact-verified' | 'required-unavailable'; contentId?: string; logicalId?: string; version?: string | null; reason?: string };
export type ResolveOptions = { harness?: string; budget?: number; maxCandidates?: number; maxRootCandidates?: number; dependencyLimits?: DependencyLimits; home?: string; preferredIds?: string[]; pack?: string; requiredSkills?: RequiredSkillSelector[] };
export type ResolvedSkill = { id: string; logicalId?: string; namespace?: string; version?: string | null; contentHash?: string; name: string; score: number; estimatedTokens: number; reasons: string[]; dependencies: string[]; dependencyEdges: { logicalId: string; contentId: string; range?: string }[]; resourcePaths: string[]; role?: 'root' | 'required-dependency' | 'shared-dependency'; selected?: boolean; pinned?: boolean; required?: boolean; stage?: 'plan' | 'investigate' | 'implement' | 'verify' };
export type ResolveCandidate = { name: string; description?: string; namespace: string; logicalId: string; contentId: string; contentHash: string; version: string | null; score: number; reasons: string[]; selected: boolean; pinned: boolean; archived: boolean; runtimeEligible: boolean };
type ResolveResult = { task: string; harness: string; budget: number; estimatedTokens: number; latencyMs: number; candidates: ResolveCandidate[]; candidatesTruncated: boolean; ambiguities: { displayName: string; logicalIds: string[]; contentIds: string[] }[]; resolutionStatus: 'exact-verified' | 'similar-only' | 'required-unavailable' | 'no-match'; recommendationStatus: 'similar-only' | 'none'; requirements: RequiredSkillResult[]; recommendations: ResolvedSkill[]; skills: ResolvedSkill[]; stages: { stage: 'plan' | 'investigate' | 'implement' | 'verify'; skills: string[] }[]; dependencyPlan: (DependencyPlanResult & { skippedRoots: { id: string; reason: string; conflicts: DependencyPlanResult['conflicts'] }[]; rootCandidatesTruncated: boolean }) | null };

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
  const registry = readRegistryReadOnly(home);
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
  const candidateHits = new Map((terms.length ? searchTrustedSkills(terms.join(' '), 100, home) : []).map(hit => [hit.skill.id, hit]));
  // When opt-in vectors.sqlite exists, fuse semantic-neighbor candidates seamlessly without overriding FTS5 exact matches.
  if (terms.length) {
    try {
      for (const vecHit of localVectorCandidateScores(task, home, 15)) {
        if (candidateHits.has(vecHit.id)) continue;
        const loaded = trustedIndexedSkill(vecHit.id, home);
        if (loaded && loaded.skill.sha256 === vecHit.sha256) {
          candidateHits.set(vecHit.id, {
            id: loaded.skill.id,
            name: loaded.skill.name,
            description: loaded.skill.description,
            sha256: loaded.skill.sha256,
            score: Math.round(vecHit.score * 15),
            preferred: false,
            skill: loaded.skill,
            textMatches: terms.slice(0, 2),
            searchText: loaded.content
          });
        }
      }
    } catch { /* vector fusion is strictly optional */ }
  }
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
      const enoughEvidence = exact || overlapName.length > 0 || overlapDescription.length > 0 || overlapTags.length > 0 || (terms.length < 20 && overlapText.length >= 3) || preferredIds.has(skill.id);
      return { skill, score, relevance, reasons, enoughEvidence };
    }).filter(item => (item.relevance >= (terms.length >= 20 ? 18 : 10) && item.enoughEvidence) || preferredIds.has(item.skill.id)).sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name) || a.skill.id.localeCompare(b.skill.id));
  // shortcut: long prompts can contain multiple intents, while very long backlogs stay tight to avoid noise.
  const minimumScore = (scored[0]?.score ?? 0) * (terms.length >= 20 ? 0.6 : terms.length >= 8 ? 0.3 : 0.5);
  const dependencyCatalog = createDependencyCatalog(home);
  const relevant = scored.filter(item => item.score >= minimumScore);
  const byContentId = new Map<string, typeof dependencyCatalog.candidates>();
  const byName = new Map<string, typeof dependencyCatalog.candidates>();
  for (const row of dependencyCatalog.candidates) {
    const listById = byContentId.get(row.contentId);
    if (listById) listById.push(row); else byContentId.set(row.contentId, [row]);
    const listByName = byName.get(row.name);
    if (listByName) listByName.push(row); else byName.set(row.name, [row]);
  }
  const candidateByIdentity = new Map<string, ResolveCandidate>();
  const descriptionByContentId = new Map(registry.skills.map(skill => [skill.id, skill.description]));
  for (const item of relevant) {
    const ownRelations = byContentId.get(item.skill.id) ?? [];
    const ownLogicalIds = new Set(ownRelations.map(row => row.logicalId));
    const related = [...ownRelations, ...(byName.get(item.skill.name) ?? []).filter(row => !ownLogicalIds.has(row.logicalId))];
    for (const relation of related) {
      const key = `${relation.logicalId}\0${relation.contentId}`;
      const desc = descriptionByContentId.get(relation.contentId) ?? item.skill.description;
      candidateByIdentity.set(key, { name: relation.name, ...(desc ? { description: desc } : {}), namespace: relation.namespace ?? '', logicalId: relation.logicalId, contentId: relation.contentId, contentHash: relation.contentHash, version: relation.version, score: item.score, reasons: item.reasons, selected: relation.selected ?? false, pinned: relation.pinned ?? false, archived: relation.archived ?? false, runtimeEligible: relation.eligible !== false });
    }
  }
  const rawCandidates = [...candidateByIdentity.values()].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name) || a.namespace.localeCompare(b.namespace) || a.logicalId.localeCompare(b.logicalId) || (a.version ?? '').localeCompare(b.version ?? '') || a.contentId.localeCompare(b.contentId));
  const identitiesByName = new Map<string, Set<string>>();
  for (const candidate of rawCandidates.filter(candidate => candidate.runtimeEligible)) identitiesByName.set(candidate.name, (identitiesByName.get(candidate.name) ?? new Set()).add(candidate.logicalId));
  const ambiguousNames = new Set([...identitiesByName].filter(([, identities]) => identities.size > 1).map(([name]) => name));
  // Diversity-first ordering: surface distinct skill names (preferring unambiguous roots first) so duplicate copies of one ambiguous name do not starve other matching domains out of the shortlist.
  const distinctPrimary: ResolveCandidate[] = [];
  const duplicateOverflow: ResolveCandidate[] = [];
  const seenCandidateNames = new Set<string>();
  const prioritized = [...rawCandidates].sort((a, b) => {
    const aAmb = ambiguousNames.has(a.name) ? 1 : 0;
    const bAmb = ambiguousNames.has(b.name) ? 1 : 0;
    if (aAmb !== bAmb) return aAmb - bAmb;
    return b.score - a.score || a.name.localeCompare(b.name) || a.namespace.localeCompare(b.namespace) || a.logicalId.localeCompare(b.logicalId) || (a.version ?? '').localeCompare(b.version ?? '') || a.contentId.localeCompare(b.contentId);
  });
  for (const candidate of prioritized) {
    if (!seenCandidateNames.has(candidate.name)) {
      seenCandidateNames.add(candidate.name);
      distinctPrimary.push(candidate);
    } else {
      duplicateOverflow.push(candidate);
    }
  }
  const candidates = [...distinctPrimary, ...duplicateOverflow];
  const candidatesTruncated = candidates.length > maxRootCandidates;
  const shortlist = candidates.slice(0, maxRootCandidates);
  const ambiguities = [...ambiguousNames].sort().map(displayName => { const rows = rawCandidates.filter(candidate => candidate.name === displayName); return { displayName, logicalIds: [...new Set(rows.map(row => row.logicalId))].sort(), contentIds: [...new Set(rows.map(row => row.contentId))].sort() }; });
  const automaticCandidates = shortlist.filter(candidate => candidate.runtimeEligible && !ambiguousNames.has(candidate.name));

  if (candidateIds.length) {
    const selected: ResolvedSkill[] = relevant.filter(item => provisionalIds.has(item.skill.id)).slice(0, maxRootCandidates).map(item => {
      const draft = getSkill(item.skill.id, home);
      const routing = skillRoutingMetadataFromContent(draft.content);
      return { id: item.skill.id, name: item.skill.name, score: item.score, estimatedTokens: contextCost(draft), reasons: item.reasons, dependencies: [], dependencyEdges: [], resourcePaths: [], ...(routing.stage ? { stage: routing.stage } : {}) };
    });
    const stages = (['plan', 'investigate', 'implement', 'verify'] as const).flatMap(stage => { const skills = selected.filter(skill => skill.stage === stage).map(skill => skill.id); return skills.length ? [{ stage, skills }] : []; });
    const recommendations = selected.filter(skill => !verifiedRequiredIds.has(skill.id));
    return { task, harness, budget, estimatedTokens: selected.length ? estimateTokens(contextHeader) + selected.reduce((total, skill) => total + skill.estimatedTokens, 0) : 0, latencyMs: Math.round((performance.now() - started) * 100) / 100, candidates, candidatesTruncated, ambiguities, resolutionStatus: requirements.results.length ? requirements.results.every(item => item.status === 'exact-verified') ? 'exact-verified' : 'required-unavailable' : selected.length ? 'similar-only' : 'no-match', recommendationStatus: recommendations.length ? 'similar-only' : 'none', requirements: requirements.results, recommendations, skills: selected, stages, dependencyPlan: null };
  }

  const skippedRoots: { id: string; reason: string; conflicts: DependencyPlanResult['conflicts'] }[] = [];
  const seenLogicalRoots = new Set<string>();
  const rootCandidates = automaticCandidates.filter(candidate => {
    if (verifiedRequiredIds.has(candidate.contentId) || seenLogicalRoots.has(candidate.logicalId)) return false;
    seenLogicalRoots.add(candidate.logicalId);
    return true;
  });
  const rootCandidatesTruncated = candidatesTruncated;
  const rootInfo = new Map<string, { score: number; reasons: string[] }>();
  const acceptedRoots: DependencyRoot[] = [...verifiedRequiredRoots];
  for (const pkg of requiredPlan?.packages ?? []) if (verifiedRequiredIds.has(pkg.contentId)) rootInfo.set(`${pkg.logicalId}\0${pkg.contentId}`, { score: Number.MAX_SAFE_INTEGER, reasons: ['Required selector matched an exact, trusted, integrity-verified package version.'] });
  let dependencyPlan: DependencyPlanResult | null = requiredPlan;
  let lastFailedPlan: DependencyPlanResult | null = null;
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
      dependencies: dependencyEdges.map(edge => edge.contentId), dependencyEdges, resourcePaths: trustedSkillResourcePaths(loaded, home), ...(verifiedRequiredIds.has(pkg.contentId) ? { required: true } : {}), ...(routing.stage ? { stage: routing.stage } : {})
    };
    if (existing) selected[selected.indexOf(existing)] = item; else selected.push(item);
    byIdentity.set(identityKey, item);
  }
  const estimatedTokens = selected.length ? estimateTokens(contextHeader) + selected.reduce((total, item) => total + item.estimatedTokens, 0) : 0;
  for (const displayName of [...ambiguousNames].sort()) {
    const rows = rawCandidates.filter(candidate => candidate.name === displayName);
    const first = rows[0];
    if (!first) continue;
    skippedRoots.push({ id: first.contentId, reason: `Multiple relevant logical package identities share display name "${displayName}" (${rows.length} copies); select an exact logicalId/contentId.`, conflicts: [{ kind: 'ambiguous', dependency: displayName, candidates: [...new Set(rows.map(item => item.logicalId))].sort() }] });
  }
  const reportedPlan = dependencyPlan ? { ...dependencyPlan, skippedRoots, rootCandidatesTruncated } : null;
  const stages = (['plan', 'investigate', 'implement', 'verify'] as const).flatMap(stage => {
    const skills = selected.filter(skill => skill.stage === stage).map(skill => skill.id);
    return skills.length ? [{ stage, skills }] : [];
  });
  const recommendations = selected.filter(skill => !verifiedRequiredIds.has(skill.id));
  return { task, harness, budget, estimatedTokens: selected.length ? estimatedTokens : 0, latencyMs: Math.round((performance.now() - started) * 100) / 100, candidates, candidatesTruncated, ambiguities, resolutionStatus: requirements.results.length ? requirements.results.every(item => item.status === 'exact-verified') ? 'exact-verified' : 'required-unavailable' : selected.length ? 'similar-only' : 'no-match', recommendationStatus: recommendations.length ? 'similar-only' : 'none', requirements: requirements.results, recommendations, skills: selected, stages, dependencyPlan: reportedPlan };
}

export function resolveSkills(task: string, options: ResolveOptions = {}): ReturnType<typeof resolveSkillsInternal> {
  return resolveSkillsInternal(task, options);
}

export function resolveSkillsForEvaluation(task: string, candidateIds: string[], options: ResolveOptions = {}): ReturnType<typeof resolveSkillsInternal> {
  if (!Array.isArray(candidateIds) || candidateIds.length > 5 || new Set(candidateIds).size !== candidateIds.length || candidateIds.some(id => !/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id))) throw new Error('Evaluation accepts up to five unique exact skill IDs.');
  return resolveSkillsInternal(task, options, candidateIds);
}
