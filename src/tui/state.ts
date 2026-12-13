export type TuiRoute = 'home' | 'harnesses' | 'library' | 'doctor' | 'goals' | 'replay';
export type TuiFocus = 'navigation' | 'list' | 'inspector';
export type TuiOverlay = 'search' | 'palette' | null;

export interface TuiState {
  route: TuiRoute;
  focus: TuiFocus;
  selected: number;
  overlay: TuiOverlay;
  query: string;
  paletteSelection: number;
  notice?: string | undefined;
}

export type TuiAction =
  | { type: 'route'; route: TuiRoute }
  | { type: 'focus'; focus: TuiFocus }
  | { type: 'select'; index: number }
  | { type: 'move'; delta: number; total: number }
  | { type: 'overlay'; overlay: TuiOverlay }
  | { type: 'query'; query: string }
  | { type: 'palette-move'; delta: number; total: number }
  | { type: 'notice'; notice?: string }
  | { type: 'reset-selection' };

export const initialTuiState: TuiState = {
  route: 'home',
  focus: 'list',
  selected: 0,
  overlay: null,
  query: '',
  paletteSelection: 0
};

export function reduceTuiState(state: TuiState, action: TuiAction): TuiState {
  switch (action.type) {
    case 'route':
      return { ...state, route: action.route, focus: 'list', selected: 0, overlay: null, query: '' };
    case 'focus':
      return { ...state, focus: action.focus };
    case 'select':
      return { ...state, selected: Math.max(0, Math.min(Math.max(0, action.index), Number.MAX_SAFE_INTEGER)), focus: 'list' };
    case 'move':
      return { ...state, selected: action.total > 0 ? Math.max(0, Math.min(action.total - 1, state.selected + action.delta)) : 0 };
    case 'overlay':
      return { ...state, overlay: action.overlay, query: '', paletteSelection: 0 };
    case 'query':
      return { ...state, query: action.query, paletteSelection: 0 };
    case 'palette-move':
      return { ...state, paletteSelection: action.total > 0 ? (state.paletteSelection + action.delta + action.total) % action.total : 0 };
    case 'notice':
      return action.notice === undefined ? { ...state, notice: undefined } : { ...state, notice: action.notice };
    case 'reset-selection':
      return { ...state, selected: 0 };
  }
}

export function fuzzyMatch(query: string, candidate: string): boolean {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return true;
  const haystack = candidate.toLocaleLowerCase();
  let cursor = 0;
  for (const character of needle) {
    cursor = haystack.indexOf(character, cursor);
    if (cursor < 0) return false;
    cursor++;
  }
  return true;
}
