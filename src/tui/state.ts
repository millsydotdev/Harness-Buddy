export type TuiRoute = 'home' | 'harnesses' | 'library' | 'discover' | 'tasks' | 'files' | 'problems' | 'doctor' | 'goals' | 'replay';
export const tuiRoutes: readonly TuiRoute[] = ['home', 'harnesses', 'library', 'discover', 'tasks', 'files', 'problems'];
export function tuiRouteForQuickKey(input:string):TuiRoute|undefined{
  return /^[1-7]$/.test(input)?tuiRoutes[Number(input)-1]:undefined;
}
export type TuiFocus = 'navigation' | 'list' | 'inspector';
export type TuiOverlay = 'search' | 'palette' | null;
export type TuiLibrarySort = 'name' | 'kind' | 'recent';

export interface TuiState {
  route: TuiRoute;
  focus: TuiFocus;
  selected: number;
  overlay: TuiOverlay;
  query: string;
  paletteSelection: number;
  contextHarness: string;
  libraryQuery: string;
  libraryFiltering: boolean;
  libraryKind: string;
  libraryHarness: string;
  librarySort: TuiLibrarySort;
  discoveryQuery: string;
  inspectorOffset: number;
  inspectorAdvanced: boolean;
  notice?: string | undefined;
}

export interface RankedMatch<T> {
  item: T;
  index: number;
  score: number;
}

export type TuiAction =
  | { type: 'route'; route: TuiRoute }
  | { type: 'focus'; focus: TuiFocus }
  | { type: 'select'; index: number }
  | { type: 'move'; delta: number; total: number }
  | { type: 'overlay'; overlay: TuiOverlay }
  | { type: 'query'; query: string }
  | { type: 'context-harness'; harness: string }
  | { type: 'library-query'; query: string }
  | { type: 'library-filtering'; filtering: boolean }
  | { type: 'library-kind'; kind: string }
  | { type: 'library-harness'; harness: string }
  | { type: 'library-sort'; sort: TuiLibrarySort }
  | { type: 'reset-library-filters' }
  | { type: 'discovery-query'; query: string }
  | { type: 'inspector-scroll'; delta: number }
  | { type: 'inspector-advanced'; enabled: boolean }
  | { type: 'palette-move'; delta: number; total: number }
  | { type: 'notice'; notice?: string }
  | { type: 'reset-selection' };

export const initialTuiState: TuiState = {
  route: 'home',
  focus: 'list',
  selected: 0,
  overlay: null,
  query: '',
  paletteSelection: 0,
  contextHarness: 'all',
  libraryQuery: '',
  libraryFiltering: false,
  libraryKind: 'all',
  libraryHarness: 'all',
  librarySort: 'name',
  discoveryQuery: '',
  inspectorOffset: 0,
  inspectorAdvanced: false
};

export function reduceTuiState(state: TuiState, action: TuiAction): TuiState {
  switch (action.type) {
    case 'route':
      return { ...state, route: action.route, focus: 'list', selected: 0, overlay: null, query: '', inspectorOffset: 0, inspectorAdvanced: false };
    case 'focus':
      return { ...state, focus: action.focus };
    case 'select':
      return { ...state, selected: Math.max(0, Math.min(Math.max(0, action.index), Number.MAX_SAFE_INTEGER)), focus: 'list', inspectorOffset: 0 };
    case 'move':
      return { ...state, selected: action.total > 0 ? Math.max(0, Math.min(action.total - 1, state.selected + action.delta)) : 0, inspectorOffset: 0 };
    case 'overlay':
      return { ...state, overlay: action.overlay, query: '', paletteSelection: 0 };
    case 'query':
      return { ...state, query: action.query, paletteSelection: 0 };
    case 'context-harness':
      return { ...state, contextHarness: action.harness };
    case 'library-query':
      return { ...state, libraryQuery: action.query, selected: 0 };
    case 'library-filtering':
      return { ...state, libraryFiltering: action.filtering };
    case 'library-kind':
      return { ...state, libraryKind: action.kind, selected: 0 };
    case 'library-harness':
      return { ...state, libraryHarness: action.harness, selected: 0 };
    case 'library-sort':
      return { ...state, librarySort: action.sort, selected: 0 };
    case 'reset-library-filters':
      return { ...state, libraryQuery: '', libraryFiltering: false, libraryKind: 'all', libraryHarness: 'all', librarySort: 'name', selected: 0 };
    case 'discovery-query':
      return { ...state, discoveryQuery: action.query, selected: 0 };
    case 'inspector-scroll':
      return { ...state, inspectorOffset: Math.max(0, Math.min(100_000, state.inspectorOffset + action.delta)) };
    case 'inspector-advanced':
      return { ...state, inspectorAdvanced: action.enabled, inspectorOffset: 0 };
    case 'palette-move':
      return { ...state, paletteSelection: action.total > 0 ? (state.paletteSelection + action.delta + action.total) % action.total : 0 };
    case 'notice':
      return action.notice === undefined ? { ...state, notice: undefined } : { ...state, notice: action.notice };
    case 'reset-selection':
      return { ...state, selected: 0 };
  }
}

export function fuzzyMatch(query: string, candidate: string): boolean {
  return fuzzyScore(query, candidate) > Number.NEGATIVE_INFINITY;
}

export function fuzzyScore(query: string, candidate: string): number {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return 0;
  const haystack = candidate.toLocaleLowerCase();
  const exact = haystack.indexOf(needle);
  if (exact === 0) return 1000 - Math.min(needle.length, 100);
  if (exact > 0) return 800 - Math.min(exact, 100);
  const words = haystack.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const wordPrefix = words.findIndex(word => word.startsWith(needle));
  if (wordPrefix >= 0) return 700 - wordPrefix;

  let cursor = 0;
  let gaps = 0;
  let first = -1;
  let previous = -1;
  for (const character of needle) {
    cursor = haystack.indexOf(character, cursor);
    if (cursor < 0) return Number.NEGATIVE_INFINITY;
    if (first < 0) first = cursor;
    if (previous >= 0) gaps += cursor - previous - 1;
    previous = cursor;
    cursor++;
  }
  return 400 - Math.min(first, 100) - Math.min(gaps * 4, 250);
}

export function rankedFuzzyMatches<T>(query: string, items: readonly T[], candidate: (item: T) => string): RankedMatch<T>[] {
  return items.map((item, index) => ({ item, index, score: fuzzyScore(query, candidate(item)) }))
    .filter(match => match.score > Number.NEGATIVE_INFINITY)
    .sort((left, right) => right.score - left.score || left.index - right.index);
}
