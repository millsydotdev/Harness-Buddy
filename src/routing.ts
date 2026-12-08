import { resolveSkills, type ResolveOptions } from './resolver.js';
import { searchIndex, type SearchHit } from './store.js';
import { trustedSkill } from './skills.js';

export type SkillRoute =
  | { mode: 'direct'; skill: ReturnType<typeof resolveSkills>['skills'][number]; resolved: ReturnType<typeof resolveSkills> }
  | { mode: 'semantic'; candidates: SearchHit[]; resolved: ReturnType<typeof resolveSkills> };

export function routeSkillTask(task: string, options: ResolveOptions = {}): SkillRoute {
  const resolved = resolveSkills(task, { ...options, budget: Number.MAX_SAFE_INTEGER, maxCandidates: 5 });
  const [only] = resolved.candidates;
  if (resolved.candidates.length === 1 && resolved.skills.length === 1 && only && only.runtimeEligible && only.reasons.some(reason => ['Exact skill name match.', 'Name matches:', 'Description matches:', 'Routing tags match:'].some(prefix => reason.startsWith(prefix)))) {
    const selected = resolved.skills.find(item => item.id === only.contentId && item.logicalId === only.logicalId);
    if (selected) return { mode: 'direct', skill: selected, resolved };
  }
  const cards: SearchHit[] = [];
  for (const candidate of resolved.candidates) {
    if (cards.length >= 5) break;
    if (!candidate.runtimeEligible) continue;
    try {
      const skill = trustedSkill(candidate.contentId, options.home, candidate.logicalId);
      cards.push({ id: candidate.contentId, logicalId: candidate.logicalId, namespace: candidate.namespace, version: candidate.version, contentHash: candidate.contentHash, selected: candidate.selected, pinned: candidate.pinned, archived: candidate.archived, runtimeEligible: candidate.runtimeEligible, name: skill.skill.name, description: skill.skill.description, sha256: skill.skill.sha256, score: candidate.score });
    } catch { /* Stale or revoked candidates stay out of runtime discovery. */ }
  }
  for (const item of resolved.skills) {
    if (cards.length >= 5) break;
    if (cards.some(card => card.id === item.id && card.logicalId === item.logicalId)) continue;
    try {
      const skill = trustedSkill(item.id, options.home, item.logicalId);
      cards.push({ id: item.id, ...(item.logicalId ? { logicalId: item.logicalId } : {}), ...(item.namespace ? { namespace: item.namespace } : {}), ...(item.version !== undefined ? { version: item.version } : {}), ...(item.contentHash ? { contentHash: item.contentHash } : {}), ...(item.selected !== undefined ? { selected: item.selected } : {}), ...(item.pinned !== undefined ? { pinned: item.pinned } : {}), runtimeEligible: true, name: item.name, description: skill.skill.description, sha256: skill.skill.sha256, score: item.score });
    } catch { /* Dependency closure cards require current exact trust. */ }
  }
  if (cards.length === 0) return { mode: 'semantic', candidates: [], resolved };
  return { mode: 'semantic', candidates: cards.slice(0, 5), resolved };
}

export function searchSkillBatch(queries: unknown, home?: string): { query: string; candidates: SearchHit[] }[] {
  if (!Array.isArray(queries) || queries.length < 1 || queries.length > 4 || queries.some(query => typeof query !== 'string' || query.trim().length < 1 || query.length > 500)) {
    throw new Error('Provide one to four focused queries, each 1 to 500 characters.');
  }
  return queries.map(query => ({ query: (query as string).trim(), candidates: searchIndex((query as string).trim(), 5, home, true) }));
}
