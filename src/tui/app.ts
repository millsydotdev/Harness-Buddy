import { createElement as h, useReducer, useState } from 'react';
import { Box, Text, useApp, useInput, useWindowSize } from 'ink';
import type { TuiDashboardModel } from './model.js';
import { buildTuiDashboardModel } from './model.js';
import { tuiLayoutMode, visibleRange } from './layout.js';
import { fuzzyMatch, initialTuiState, reduceTuiState, type TuiRoute } from './state.js';
import { tuiTheme as theme } from './theme.js';
import { detectTuiTerminalCapabilities } from './terminal.js';
import {
  AppHeader,
  ContextualInspector,
  doctorItems,
  ErrorState,
  FloatingDialog,
  goalItems,
  harnessItem,
  LoadingState,
  NavigationBar,
  Notification,
  replayItems,
  SearchInput,
  SelectableResourceList,
  ShortcutFooter,
  skillItem,
  StatusIndicator,
  type TuiItem,
  WorkspaceScope
} from './components.js';

export interface TuiAppProps {
  projectPath?: string;
  home?: string;
  model?: TuiDashboardModel;
  initialRoute?: TuiRoute;
}

const routes: TuiRoute[] = ['home', 'harnesses', 'library', 'doctor', 'goals', 'replay'];
const actions = [
  { label: 'Open Home', route: 'home' as const },
  { label: 'Inspect Harnesses', route: 'harnesses' as const },
  { label: 'Browse Library', route: 'library' as const },
  { label: 'Open Doctor', route: 'doctor' as const },
  { label: 'Review Goals & Audits', route: 'goals' as const },
  { label: 'Open Session Replay', route: 'replay' as const }
];

function routeTitle(route: TuiRoute): string {
  return route === 'home' ? 'Environment'
    : route === 'harnesses' ? 'Harnesses'
      : route === 'library' ? 'Resource library'
        : route === 'doctor' ? 'Configuration health'
          : route === 'goals' ? 'Goals & audits' : 'Session replay';
}

function routeItems(route: TuiRoute, model: TuiDashboardModel, unicode: boolean): TuiItem[] {
  if (route === 'library') return model.skills.map(skillItem);
  if (route === 'doctor') return doctorItems(model);
  if (route === 'goals') return goalItems(model);
  if (route === 'replay') return replayItems(model);
  return model.harnesses.map(row => harnessItem(row, unicode));
}

function statusSummary(model: TuiDashboardModel, unicode: boolean, compact: boolean): string {
  const detected = model.harnesses.filter(row => row.detected).length;
  const installed = model.harnesses.filter(row => row.installed).length;
  const verified = model.harnesses.filter(row => row.verified).length;
  if (compact) return `${detected} detected`;
  return `${detected} detected  ${unicode ? '·' : '/'}  ${installed} installed  ${unicode ? '·' : '/'}  ${verified} verified`;
}

function DialogContents(props: {
  overlay: 'search' | 'palette';
  query: string;
  items: TuiItem[];
  selected: number;
  columns: number;
  rows: number;
  unicode: boolean;
  mode: 'wide' | 'compact' | 'minimal';
}): ReturnType<typeof h> {
  if (props.overlay === 'search') {
    const matches = props.items.map((item, index) => ({ item, index })).filter(({ item }) => fuzzyMatch(props.query, `${item.title} ${item.subtitle} ${item.status}`));
    const range = visibleRange(matches.length, props.selected, 5);
    return h(FloatingDialog, { title: 'Search resources', hint: props.mode === 'wide' ? 'Type to filter · Enter inspect · Esc close' : 'Enter inspect / Esc close', columns: props.columns, rows: props.rows, unicode: props.unicode,
      children: [h(SearchInput, { key: 'input', query: props.query, unicode: props.unicode }), ...matches.slice(range.start, range.end).map(({ item }, visibleIndex) => {
        const active = range.start + visibleIndex === props.selected;
        return h(Text, { key: item.key, color: active ? theme.accent : theme.text, wrap: 'truncate' }, `${active ? '› ' : '  '}${item.title}  ${item.status}`);
      })] });
  }
  return h(FloatingDialog, { title: 'Command palette', hint: 'Up/Down Select / Enter open / Esc close', columns: props.columns, rows: props.rows, unicode: props.unicode,
    children: actions.map((action, index) => h(Text, { key: action.route, color: index === props.selected ? theme.accent : theme.text }, `${index === props.selected ? '› ' : '  '}${action.label}`)) });
}

export function TuiApp(props: TuiAppProps): ReturnType<typeof h> {
  const { columns, rows } = useWindowSize();
  const mode = tuiLayoutMode({ columns, rows });
  const capabilities = detectTuiTerminalCapabilities({ columns, rows });
  const { exit } = useApp();
  const [state, dispatch] = useReducer(reduceTuiState, props.initialRoute ?? 'home', route => ({ ...initialTuiState, route }));
  const [model, setModel] = useState<TuiDashboardModel>(() => props.model ?? buildTuiDashboardModel(props));
  const items = routeItems(state.route, model, capabilities.unicode);
  const allSearchItems = [...model.harnesses.map(row => harnessItem(row, capabilities.unicode)), ...model.skills.map(skillItem)];
  const paletteRows = state.overlay === 'search' ? allSearchItems : [];
  const total = state.overlay === 'palette' ? actions.length : state.overlay === 'search' ? paletteRows.filter(item => fuzzyMatch(state.query, `${item.title} ${item.subtitle} ${item.status}`)).length : items.length;

  useInput((input, key) => {
    if (state.overlay) {
      if (key.escape) { dispatch({ type: 'overlay', overlay: null }); return; }
      if (state.overlay === 'palette') {
        if (key.upArrow) { dispatch({ type: 'palette-move', delta: -1, total: actions.length }); return; }
        if (key.downArrow) { dispatch({ type: 'palette-move', delta: 1, total: actions.length }); return; }
        if (key.return) {
          const action = actions[state.paletteSelection];
          if (action) dispatch({ type: 'route', route: action.route });
          return;
        }
        return;
      }
      if (key.backspace || key.delete) { dispatch({ type: 'query', query: state.query.slice(0, -1) }); dispatch({ type: 'palette-move', delta: 0, total }); return; }
      if (key.upArrow) { dispatch({ type: 'palette-move', delta: -1, total }); return; }
      if (key.downArrow) { dispatch({ type: 'palette-move', delta: 1, total }); return; }
      if (key.return) {
        const matches = paletteRows.map((item, index) => ({ item, index })).filter(({ item }) => fuzzyMatch(state.query, `${item.title} ${item.subtitle} ${item.status}`));
        const picked = matches[state.paletteSelection];
        if (picked) {
          const route: TuiRoute = model.skills.some(skill => skill.id === picked.item.key) ? 'library' : 'harnesses';
          dispatch({ type: 'route', route });
          dispatch({ type: 'select', index: picked.index - (route === 'library' ? model.harnesses.length : 0) });
        }
        return;
      }
      if (!key.ctrl && !key.meta && input) { dispatch({ type: 'query', query: `${state.query}${input}` }); dispatch({ type: 'select', index: 0 }); }
      return;
    }

    if (key.ctrl && input.toLocaleLowerCase() === 'c' || input === 'q' || input === 'Q') { exit(); return; }
    if (key.ctrl && input.toLocaleLowerCase() === 'p') { dispatch({ type: 'overlay', overlay: 'palette' }); return; }
    if (input === '/') { dispatch({ type: 'overlay', overlay: 'search' }); return; }
    if (input === 'r' || input === 'R') {
      setModel(buildTuiDashboardModel(props));
      dispatch({ type: 'notice', notice: 'Environment refreshed' });
      return;
    }
    if (/^[1-4]$/.test(input)) { dispatch({ type: 'route', route: routes[Number(input) - 1]! }); return; }
    if (key.tab) {
      const focus = state.focus === 'list' ? 'inspector' : state.focus === 'inspector' ? 'navigation' : 'list';
      dispatch({ type: 'focus', focus });
      return;
    }
    if (key.leftArrow || key.rightArrow) {
      const index = routes.indexOf(state.route);
      const offset = key.leftArrow ? -1 : 1;
      dispatch({ type: 'route', route: routes[(index + offset + routes.length) % routes.length]! });
      return;
    }
    if (key.upArrow || input === 'k') {
      if (state.focus === 'navigation') {
        const index = routes.indexOf(state.route);
        dispatch({ type: 'route', route: routes[(index - 1 + routes.length) % routes.length]! });
      } else dispatch({ type: 'move', delta: -1, total: items.length });
      return;
    }
    if (key.downArrow || input === 'j') {
      if (state.focus === 'navigation') {
        const index = routes.indexOf(state.route);
        dispatch({ type: 'route', route: routes[(index + 1) % routes.length]! });
      } else dispatch({ type: 'move', delta: 1, total: items.length });
      return;
    }
    if (key.return) dispatch({ type: 'focus', focus: state.focus === 'inspector' ? 'list' : 'inspector' });
  });

  const split = mode === 'wide';
  const listRows = Math.max(1, rows - (mode === 'minimal' ? 5 : 9));
  const homeCount = statusSummary(model, capabilities.unicode, mode !== 'wide');
  const contentItems = state.route === 'home' ? model.harnesses.map(row => harnessItem(row, capabilities.unicode)) : items;
  const current = contentItems[state.selected];

  return h(Box, { width: Math.max(1, columns), height: Math.max(1, rows), flexDirection: 'column', backgroundColor: theme.background, paddingX: columns > 4 ? 1 : 0, overflow: 'hidden' },
    h(AppHeader, { model, columns: Math.max(1, columns - 2), unicode: capabilities.unicode }),
    h(NavigationBar, { route: state.route, mode, columns: Math.max(1, columns - 2) }),
    mode === 'minimal' ? null : h(WorkspaceScope, { model, columns: Math.max(1, columns - 2) }),
    h(Box, { height: 1, flexDirection: 'row', marginTop: mode === 'minimal' ? 0 : 1 },
      h(Text, { color: theme.text, bold: true }, state.route === 'home' ? 'Your environment' : routeTitle(state.route)),
      h(Text, { color: theme.muted, wrap: 'truncate' }, `  ${homeCount}`)),
    model.error ? h(ErrorState, { message: model.error }) : null,
    state.route === 'home' && !model.harnesses.length && !model.error ? h(LoadingState) : null,
    h(Box, { flexDirection: split ? 'row' : 'column', flexGrow: 1, height: listRows, marginTop: 1, overflow: 'hidden' },
      mode === 'wide' || state.focus !== 'inspector'
        ? h(SelectableResourceList, { title: state.route === 'library' ? `Resource library · ${model.skills.length} skills` : state.route === 'doctor' ? 'Health checks' : state.route === 'goals' ? 'Goals and recent audits' : state.route === 'replay' ? 'Session events' : 'Harnesses', items: contentItems, selected: state.selected, mode, rows: listRows, focused: state.focus === 'list', unicode: capabilities.unicode })
        : null,
      split || state.focus === 'inspector'
        ? h(Box, { width: split ? '38%' : '100%', marginLeft: split ? 1 : 0, flexGrow: 1 }, h(ContextualInspector, { title: 'Inspector', item: current, focused: state.focus === 'inspector', unicode: capabilities.unicode }))
        : null),
    h(Box, { height: 1, marginTop: 1 }, h(Notification, { message: state.notice })),
    h(ShortcutFooter, { columns: Math.max(1, columns - 2), mode, unicode: capabilities.unicode }),
    state.overlay ? h(DialogContents, { overlay: state.overlay, query: state.query, items: paletteRows, selected: state.paletteSelection, columns, rows, unicode: capabilities.unicode, mode }) : null);
}
