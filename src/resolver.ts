import { readRegistry, searchIndex, dataHome } from './store.js';
import { skillDependencies, trustedSkill } from './skills.js';
import { performance } from 'node:perf_hooks';

export type ResolveOptions = { harness?: string; budget?: number; maxCandidates?: number; home?: string };
export type ResolvedSkill = { id: string; name: string; score: number; estimatedTokens: number; reasons: string[]; dependencies: string[]; resourcePaths: string[] };

const tokens = (value: string): string[] => [...new Set((value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(word => word.length > 1))];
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
  const terms = tokens(task);
  const indexed = new Set(searchIndex(task, 100, home).map(hit => hit.id));
  const records = readRegistry(home).skills;
  const scored = records.filter(skill => skill.name !== 'skill-manager' && skill.runtimeTrust === 'trusted' && skill.trustHash === skill.sha256)
    .map(skill => {
      const nameTokens = tokens(skill.name);
      const descriptionTokens = tokens(skill.description);
      const overlapName = terms.filter(term => nameTokens.some(value => value === term || value.includes(term) || term.includes(value)));
      const overlapDescription = terms.filter(term => descriptionTokens.some(value => value === term || value.includes(term) || term.includes(value)));
      const exact = task.toLowerCase().includes(skill.name.replaceAll('-', ' ')) || task.toLowerCase().includes(skill.name);
      const score = (exact ? 100 : 0) + overlapName.length * 12 + overlapDescription.length * 5 + (indexed.has(skill.id) ? 8 : 0) + (skill.sources.some(source => source.harness.toLowerCase().includes(harness.toLowerCase())) ? 2 : 0);
      const reasons = [...(exact ? ['Exact skill name match.'] : []), ...(overlapName.length ? [`Name matches: ${overlapName.join(', ')}.`] : []), ...(overlapDescription.length ? [`Description matches: ${overlapDescription.join(', ')}.`] : []), ...(indexed.has(skill.id) ? ['Full package text matches the task.'] : [])];
      return { skill, score, reasons };
    }).filter(item => item.score > 0).sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name) || a.skill.id.localeCompare(b.skill.id));
  const bestByName = new Map<string, typeof scored[number]>();
  for (const item of scored) if (!bestByName.has(item.skill.name)) bestByName.set(item.skill.name, item);

  const selected: ResolvedSkill[] = [];
  const visiting = new Set<string>();
  let estimatedTokens = 0;
  const add = (id: string, score: number, reasons: string[], required = false): boolean => {
    if (selected.some(item => item.id === id)) return true;
    if (visiting.has(id) || selected.length >= maxCandidates) return false;
    const selectedBefore = selected.length;
    const costBefore = estimatedTokens;
    const rollback = (): void => { selected.length = selectedBefore; estimatedTokens = costBefore; };
    visiting.add(id);
    const skill = trustedSkill(id, home);
    const dependencies = skillDependencies(id, home);
    const dependencyIds: string[] = [];
    for (const dependency of dependencies) {
      const target = records.find(record => (record.id === dependency || record.name === dependency) && record.runtimeTrust === 'trusted' && record.trustHash === record.sha256);
      if (!target || !add(target.id, 0, [`Declared dependency of ${skill.skill.name}.`], true)) { visiting.delete(id); rollback(); return false; }
      dependencyIds.push(target.id);
    }
    visiting.delete(id);
    const cost = contextCost(skill);
    if (estimatedTokens + cost > budget) { rollback(); return false; }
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
