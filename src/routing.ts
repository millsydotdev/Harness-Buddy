import { resolveSkills, type ResolveOptions } from './resolver.js';
import { searchIndex, type SearchHit } from './store.js';
import { trustedSkill } from './skills.js';

export type SkillRoute =
  | { mode: 'direct'; skill: ReturnType<typeof resolveSkills>['skills'][number]; resolved: ReturnType<typeof resolveSkills> }
  | { mode: 'semantic'; candidates: SearchHit[]; resolved: ReturnType<typeof resolveSkills> };

export function routeSkillTask(task: string, options: ResolveOptions = {}): SkillRoute {
  const resolved = resolveSkills(task, { ...options, budget: Number.MAX_SAFE_INTEGER, maxCandidates: 5 });
  const candidates = resolved.skills.filter(item => !item.reasons.includes('Loaded as a declared dependency.'));
  const [only] = candidates;
  if (candidates.length === 1 && only && only.reasons.some(reason => ['Exact skill name match.', 'Name matches:', 'Description matches:', 'Routing tags match:'].some(prefix => reason.startsWith(prefix)))) {
    return { mode: 'direct', skill: only, resolved };
  }
  const cards: SearchHit[] = [];
  for (const item of candidates) {
    const skill = trustedSkill(item.id, options.home);
    cards.push({ id: item.id, name: skill.skill.name, description: skill.skill.description, sha256: skill.skill.sha256, score: item.score });
  }
  return { mode: 'semantic', candidates: cards.slice(0, 5), resolved };
}

export function searchSkillBatch(queries: unknown, home?: string): { query: string; candidates: SearchHit[] }[] {
  if (!Array.isArray(queries) || queries.length < 1 || queries.length > 4 || queries.some(query => typeof query !== 'string' || query.trim().length < 1 || query.length > 500)) {
    throw new Error('Provide one to four focused queries, each 1 to 500 characters.');
  }
  return queries.map(query => ({ query: (query as string).trim(), candidates: searchIndex((query as string).trim(), 5, home, true) }));
}
