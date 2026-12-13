import { approvedSources, searchApprovedSources } from '../approved_sources.js';
import { searchPackCatalogs } from '../pack_catalog.js';
import { dataHome } from '../store.js';
import type { TuiItem } from './components.js';

export interface TuiDiscoverySearch {
  items: TuiItem[];
  searchedSources: number;
  unavailableSources: number;
  error?: string;
}

export async function searchTuiDiscovery(query: string, home = dataHome()): Promise<TuiDiscoverySearch> {
  const text = query.trim();
  if (!text) return { items: [], searchedSources: 0, unavailableSources: 0 };
  const sources = approvedSources(home);
  const sourceLabels = new Map(sources.map(source => [source.id, source]));
  const localPacks = searchPackCatalogs(text, { home, limit: 20 });
  let searchedSources = 0;
  let unavailableSources = 0;
  const items: TuiItem[] = localPacks.map((entry, index) => ({
    key: `pack:${entry.catalogId}:${entry.name}:${index}`,
    title: entry.name,
    status: 'Signed catalogue · available',
    subtitle: `${entry.kinds.join(', ') || 'pack'} · ${entry.publisher}`,
    detail: [
      `Description: ${entry.description}`,
      `Kinds: ${entry.kinds.join(', ') || 'not declared'}`,
      `Tags: ${entry.tags.join(', ') || 'none'}`,
      `Publisher: ${entry.publisher} · catalogue ${entry.catalogId}`,
      `Source: ${entry.source}`,
      `Digest: ${entry.expectedDigest ?? 'not pinned by catalogue'}`,
      'Compatibility: not declared by the catalogue entry',
      'Dependencies: inspect with the pack preview before installation'
    ].join('\n'),
    tone: 'success', kind: entry.kinds.join(', ') || 'pack',
    discoveryType: 'signed-pack', source: entry.source,
    ...(entry.expectedDigest ? { expectedDigest: entry.expectedDigest } : {})
  }));

  try {
    const result = await searchApprovedSources(text, { home, limit: 20 });
    searchedSources = result.searchedSources;
    unavailableSources = result.failedSources.length;
    for (const candidate of result.candidates) {
      const source = sourceLabels.get(candidate.sourceId);
      items.push({
        key: `candidate:${candidate.sourceId}:${candidate.id}`,
        title: candidate.name,
        status: candidate.reviewReasons.length ? 'Available · review required' : 'Available · install remains untrusted',
        subtitle: `Agent Skill · ${source?.label ?? 'Approved source'}${candidate.declaredVersion ? ` · ${candidate.declaredVersion}` : ''}`,
        detail: [
          `Description: ${candidate.description}`,
          `Source: ${source?.label ?? 'approved source'} · ${source?.type ?? 'unknown'} · ${candidate.sourceId}`,
          `Version: ${candidate.declaredVersion ?? 'not declared'} · verification: ${candidate.verification ?? 'content hash'}`,
          `SHA-256: ${candidate.sha256}`,
          `Review: ${candidate.reviewReasons.length ? candidate.reviewReasons.join('; ') : 'no scan review flags'}`,
          'Compatibility: not declared by the source',
          'Dependencies: not inspected during search',
          'Install outcome: private library, runtime-untrusted; no approval is granted'
        ].join('\n'),
        tone: candidate.reviewReasons.length ? 'warning' : 'muted', kind: 'skill',
        discoveryType: 'approved-skill', sourceId: candidate.sourceId, candidateId: candidate.id, sha256: candidate.sha256
      });
    }
    for (const failure of result.failedSources) {
      const source = sourceLabels.get(failure.sourceId);
      items.push({
        key: `source-unavailable:${failure.sourceId}`, title: source?.label ?? 'Approved source',
        status: 'Search incomplete', subtitle: source?.type ?? 'Source unavailable',
        detail: failure.reason, tone: 'warning', kind: 'source'
      });
    }
  } catch (error) {
    return {
      items,
      searchedSources,
      unavailableSources: sources.length,
      error: error instanceof Error ? error.message : 'Approved source search failed.'
    };
  }
  return { items, searchedSources, unavailableSources };
}
