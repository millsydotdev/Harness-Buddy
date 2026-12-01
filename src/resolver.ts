import { readRegistry, searchIndex, dataHome, readTrustPolicy, skillPermissions } from './store.js';
import { skillDependencies, trustedSkill } from './skills.js';
import { performance } from 'node:perf_hooks';

export type ResolveOptions = { harness?: string; budget?: number; maxCandidates?: number; home?: string; preferredIds?: string[] };
export type ResolvedSkill = { id: string; name: string; score: number; estimatedTokens: number; reasons: string[]; dependencies: string[]; resourcePaths: string[] };

const tokens = (value: string): string[] => [...new Set((value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(word => word.length > 1))];
const lowSignal = new Set('a an and are as at be been being by can could did do does for from had has have how i if in into is it its may might no not of on or our please should that the their them then there these this those to we what when where which who why will with would you your review draft plan create write writes writing written design test audit analyze analyse compare implement debug refactor explain summarize summarise research investigate outline build document secure improve suggest recommend check add continue extend finish fix update code small identify concise checklist cases reviewed command line data flow local reduce user brief'.split(' '));
const matches = (left: string, right: string): boolean => left === right || (left.length >= 4 && right.length >= 4 && (left.startsWith(right) || right.startsWith(left)));
const taskTerms = (task: string): string[] => {
  const terms = tokens(task).filter(term => !lowSignal.has(term));
  if (/\b(?:accessible|accessibility|a11y|wcag|screen reader|keyboard navigation)\b/i.test(task)) terms.push('accessibility', 'accessible', 'a11y', 'wcag', 'keyboard', 'screen', 'reader');
  if (/\b(?:front[ -]?end|landing page|website|user interface|ui design)\b/i.test(task)) terms.push('frontend', 'landing', 'website', 'interface');
  return [...new Set(terms)];
};
const negativeTerms = (task: string): Set<string> => new Set([...(task.matchAll(/\b(?:not\s+(?:(?:use|using|choose|select|apply|perform)\s+){0,2}|without\s+|except\s+|avoid\s+|exclude\s+|instead of\s+)(?:the\s+)?([\p{L}\p{N}-]+)/giu))].flatMap(match => tokens(match[1] ?? '')));
const contextCost = (skill: ReturnType<typeof trustedSkill>): number => Math.max(1, Math.ceil(skill.skill.files.reduce((sum, file) => sum + (file.path === 'SKILL.md' ? file.size : 0), 0) / 4));

export function resolveSkills(task: string, options: ResolveOptions = {}): { task: string; harness: string; budget: number; estimatedTokens: number; latencyMs: number; skills: ResolvedSkill[] } {
  if (!task.trim()) throw new Error('Task description cannot be empty.');
  const started = performance.now();
  const home = options.home ?? dataHome();
  const harness = options.harness ?? 'codex';
  if (options.budget !== undefined && (!Number.isSafeInteger(options.budget) || options.budget < 1)) throw new Error('Context budget must be a positive integer.');
  if (options.maxCandidates !== undefined && (!Number.isSafeInteger(options.maxCandidates) || options.maxCandidates < 1)) throw new Error('Candidate limit must be a positive integer.');
  const budget = options.budget ?? 6000;
  const maxCandidates = options.maxCandidates === undefined ? 5 : Math.max(1, Math.min(Math.floor(options.maxCandidates), 5));
  const preferredIds = new Set((options.preferredIds ?? []).filter(id => /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id)));
  const negatives = negativeTerms(task);
  const terms = taskTerms(task).filter(term => !negatives.has(term));
  const indexed = new Set(terms.length ? searchIndex(terms.join(' '), 100, home).map(hit => hit.id) : []);
  const records = readRegistry(home).skills;
  const policy = readTrustPolicy(home);
  const preferredSkills = new Set([...(policy.preferredSkills ?? []), ...Object.values(policy.preferredPacks ?? {}).flat()]);
  const scored = records.filter(skill => skill.name !== 'skill-manager' && skill.runtimeTrust === 'trusted' && skill.trustHash === skill.sha256 && skillPermissions(skill, home, policy).instructionLoading)
    .map(skill => {
      const nameTokens = tokens(skill.name);
      const descriptionTokens = tokens(skill.description);
      const overlapName = terms.filter(term => nameTokens.some(value => matches(value, term)));
      const overlapDescription = terms.filter(term => descriptionTokens.some(value => matches(value, term)));
      const mentioned = task.toLowerCase().includes(skill.name.replaceAll('-', ' ')) || task.toLowerCase().includes(skill.name);
      const exact = mentioned && !nameTokens.every(term => negatives.has(term));
      const relevance = (exact ? 100 : 0) + overlapName.length * 12 + overlapDescription.length * 10;
      const continued = preferredIds.has(skill.id);
      const preferred = preferredSkills.has(skill.id) && relevance > 0;
      const score = relevance + (continued ? 100 : 0) + (preferred ? 20 : 0) + (indexed.has(skill.id) ? 3 : 0) + (relevance > 0 && skill.sources.some(source => source.harness.toLowerCase().includes(harness.toLowerCase())) ? 2 : 0);
      const reasons = [...(exact ? ['Exact skill name match.'] : []), ...(overlapName.length ? [`Name matches: ${overlapName.join(', ')}.`] : []), ...(overlapDescription.length ? [`Description matches: ${overlapDescription.join(', ')}.`] : []), ...(indexed.has(skill.id) ? ['Full package text matches the task.'] : []), ...(continued ? ['Carried forward from the active session for a short follow-up.'] : []), ...(preferred ? ['Preferred skill or pack member.'] : [])];
      return { skill, score, relevance, reasons };
    }).filter(item => item.relevance >= 10 || preferredIds.has(item.skill.id)).sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name) || a.skill.id.localeCompare(b.skill.id));
  // shortcut: candidates below 30% of the strongest match are dropped; change this only if measured false negatives justify it.
  const minimumScore = (scored[0]?.score ?? 0) * 0.3;
  const bestByName = new Map<string, typeof scored[number]>();
  for (const item of scored) if (item.score >= minimumScore && !bestByName.has(item.skill.name)) bestByName.set(item.skill.name, item);

  const selected: ResolvedSkill[] = [];
  const visiting = new Set<string>();
  const visitingNames = new Set<string>();
  let estimatedTokens = 0;
  const add = (id: string, score: number, reasons: string[], required = false): boolean => {
    const skill = trustedSkill(id, home);
    const sameName = selected.find(item => item.name === skill.skill.name);
    if (sameName) return sameName.id === id;
    if (visiting.has(id) || visitingNames.has(skill.skill.name) || selected.length >= maxCandidates) return false;
    const selectedBefore = selected.length;
    const costBefore = estimatedTokens;
    const rollback = (): void => { selected.length = selectedBefore; estimatedTokens = costBefore; };
    visiting.add(id);
    visitingNames.add(skill.skill.name);
    const dependencies = skillDependencies(id, home);
    const dependencyIds: string[] = [];
    for (const dependency of dependencies) {
      const trusted = (record: typeof records[number]): boolean => record.runtimeTrust === 'trusted' && record.trustHash === record.sha256 && skillPermissions(record, home, policy).instructionLoading;
      const target = records.find(record => record.id === dependency && trusted(record)) ?? bestByName.get(dependency)?.skill ?? records.find(record => record.name === dependency && trusted(record));
      if (!target || !add(target.id, 0, [`Declared dependency of ${skill.skill.name}.`], true)) { visiting.delete(id); visitingNames.delete(skill.skill.name); rollback(); return false; }
      dependencyIds.push(selected.find(item => item.name === target.name)?.id ?? target.id);
    }
    visiting.delete(id);
    visitingNames.delete(skill.skill.name);
    const cost = contextCost(skill);
    if (selected.length >= maxCandidates || estimatedTokens + cost > budget) { rollback(); return false; }
    estimatedTokens += cost;
    selected.push({ id, name: skill.skill.name, score, estimatedTokens: cost, reasons: required ? [...reasons, 'Loaded as a declared dependency.'] : reasons, dependencies: dependencyIds, resourcePaths: skill.resources });
    return true;
  };
  for (const candidate of bestByName.values()) {
    if (selected.length >= maxCandidates) break;
    try { add(candidate.skill.id, candidate.score, candidate.reasons); } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('Skill is not trusted for runtime use:')) throw error;
    }
  }
  return { task, harness, budget, estimatedTokens, latencyMs: Math.round((performance.now() - started) * 100) / 100, skills: selected };
}
