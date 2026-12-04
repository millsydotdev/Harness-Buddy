import { dataHome, estimateTokens, findIndexedTrustedSkill, readRegistry, searchTrustedSkills } from './store.js';
import { getSkill, skillDependenciesFromContent, skillRoutingMetadataFromContent, trustedIndexedSkill, trustedSkillResourcePaths } from './skills.js';
import { performance } from 'node:perf_hooks';

export type ResolveOptions = { harness?: string; budget?: number; maxCandidates?: number; home?: string; preferredIds?: string[]; pack?: string };
export type ResolvedSkill = { id: string; name: string; score: number; estimatedTokens: number; reasons: string[]; dependencies: string[]; resourcePaths: string[]; stage?: 'plan' | 'investigate' | 'implement' | 'verify' };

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

function resolveSkillsInternal(task: string, options: ResolveOptions = {}, candidateIds: string[] = []): { task: string; harness: string; budget: number; estimatedTokens: number; latencyMs: number; skills: ResolvedSkill[]; stages: { stage: 'plan' | 'investigate' | 'implement' | 'verify'; skills: string[] }[] } {
  if (!task.trim()) throw new Error('Task description cannot be empty.');
  const started = performance.now();
  const home = options.home ?? dataHome();
  const harness = options.harness ?? 'codex';
  if (options.budget !== undefined && (!Number.isSafeInteger(options.budget) || options.budget < 1)) throw new Error('Context budget must be a positive integer.');
  if (options.maxCandidates !== undefined && (!Number.isSafeInteger(options.maxCandidates) || options.maxCandidates < 1)) throw new Error('Candidate limit must be a positive integer.');
  const budget = options.budget ?? 6000;
  const maxCandidates = options.maxCandidates === undefined ? 5 : Math.max(1, Math.min(Math.floor(options.maxCandidates), 5));
  const preferredIds = new Set((options.preferredIds ?? []).filter(id => /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id)));
  if (options.pack !== undefined && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(options.pack)) throw new Error('Pack names must be lowercase identifiers.');
  const registry = options.pack ? readRegistry(home) : undefined;
  const pack = options.pack ? registry?.trustPolicy?.preferredPacks?.[options.pack] : undefined;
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

  const selected: ResolvedSkill[] = [];
  const visiting = new Set<string>();
  const visitingNames = new Set<string>();
  const selectedMetadata = new Map<string, ReturnType<typeof skillRoutingMetadataFromContent>>();
  let estimatedTokens = estimateTokens(contextHeader);
  const loaded = new Map<string, ReturnType<typeof trustedIndexedSkill>>();
  const add = (id: string, score: number, reasons: string[], required = false): boolean => {
    const skill = loaded.has(id) ? loaded.get(id) : provisionalIds.has(id) ? getSkill(id, home) : trustedIndexedSkill(id, home);
    if (!skill) throw new Error(`Skill is not trusted for runtime use: ${id}`);
    loaded.set(id, skill);
    const sameName = selected.find(item => item.name === skill.skill.name);
    if (sameName) return sameName.id === id;
    if (visiting.has(id) || visitingNames.has(skill.skill.name) || selected.length >= maxCandidates) return false;
    const selectedBefore = selected.length;
    const costBefore = estimatedTokens;
    const rollback = (): void => { selected.length = selectedBefore; estimatedTokens = costBefore; };
    visiting.add(id);
    visitingNames.add(skill.skill.name);
    const dependencies = skillDependenciesFromContent(skill.content);
    const dependencyIds: string[] = [];
    for (const dependency of dependencies) {
      const exactId = /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(dependency);
      const target = exactId
        ? findIndexedTrustedSkill(dependency, home)
        : bestByName.get(dependency)?.skill ?? findIndexedTrustedSkill(dependency, home);
      if (!target || !add(target.id, 0, [`Declared dependency of ${skill.skill.name}.`], true)) { visiting.delete(id); visitingNames.delete(skill.skill.name); rollback(); return false; }
      dependencyIds.push(selected.find(item => item.name === target.name)?.id ?? target.id);
    }
    visiting.delete(id);
    visitingNames.delete(skill.skill.name);
    const routing = skillRoutingMetadataFromContent(skill.content);
    const selectedNames = new Set(selected.flatMap(item => [item.name, item.id]));
    if (routing.conflicts.some(conflict => selectedNames.has(conflict)) || selected.some(item => selectedMetadata.get(item.id)?.conflicts.some(conflict => conflict === skill.skill.name || conflict === skill.skill.id))) { rollback(); return false; }
    const cost = contextCost(skill);
    if (selected.length >= maxCandidates || estimatedTokens + cost > budget) { rollback(); return false; }
    estimatedTokens += cost;
    selectedMetadata.set(id, routing);
    selected.push({ id, name: skill.skill.name, score, estimatedTokens: cost, reasons: required ? [...reasons, 'Loaded as a declared dependency.'] : reasons, dependencies: dependencyIds, resourcePaths: trustedSkillResourcePaths(skill, home), ...(routing.stage ? { stage: routing.stage } : {}) });
    return true;
  };
  for (const candidate of bestByName.values()) {
    if (selected.length >= maxCandidates) break;
    try { add(candidate.skill.id, candidate.score, candidate.reasons); } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('Skill is not trusted for runtime use:')) throw error;
    }
  }
  const stages = (['plan', 'investigate', 'implement', 'verify'] as const).flatMap(stage => {
    const skills = selected.filter(skill => skill.stage === stage).map(skill => skill.id);
    return skills.length ? [{ stage, skills }] : [];
  });
  return { task, harness, budget, estimatedTokens: selected.length ? estimatedTokens : 0, latencyMs: Math.round((performance.now() - started) * 100) / 100, skills: selected, stages };
}

export function resolveSkills(task: string, options: ResolveOptions = {}): ReturnType<typeof resolveSkillsInternal> {
  return resolveSkillsInternal(task, options);
}

export function resolveSkillsForEvaluation(task: string, candidateIds: string[], options: ResolveOptions = {}): ReturnType<typeof resolveSkillsInternal> {
  if (!Array.isArray(candidateIds) || candidateIds.length > 5 || new Set(candidateIds).size !== candidateIds.length || candidateIds.some(id => !/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id))) throw new Error('Evaluation accepts up to five unique exact skill IDs.');
  return resolveSkillsInternal(task, options, candidateIds);
}
