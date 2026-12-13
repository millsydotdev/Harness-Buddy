import { createElement as h, type ReactElement } from 'react';
import { Box, Text } from 'ink';
import type { TuiDashboardModel, TuiHarnessRow, TuiSkillRow } from './model.js';
import type { TuiLayoutMode } from './layout.js';
import { visibleRange } from './layout.js';
import { harnessStatusLabel } from './model.js';
import { tuiTheme as theme } from './theme.js';

export interface TuiItem {
  key: string;
  title: string;
  status: string;
  subtitle: string;
  detail: string;
  tone?: 'success' | 'warning' | 'error' | 'muted';
}

function toneColor(tone: TuiItem['tone']): string {
  if (tone === 'success') return theme.success;
  if (tone === 'warning') return theme.warning;
  if (tone === 'error') return theme.error;
  return theme.muted;
}

export function harnessItem(row: TuiHarnessRow, unicode = true): TuiItem {
  const status = harnessStatusLabel(row).replaceAll(' · ', unicode ? ' · ' : ' - ');
  return {
    key: row.id,
    title: row.id,
    status,
    subtitle: row.mechanism,
    detail: `Installed: ${row.installed ? 'yes' : 'no'}\nDetected: ${row.detected ? 'yes' : 'no'}\nConnected: ${row.connected === null ? 'unknown' : row.connected ? 'yes' : 'no'}\nMCP configured: ${row.mcpConfigured === null ? 'unknown' : row.mcpConfigured ? 'yes' : 'no'}\nVerified: ${row.verified ? 'yes' : 'no'}`,
    tone: row.connected === true || row.verified ? 'success' : row.connected === false ? 'warning' : 'muted'
  };
}

export function skillItem(row: TuiSkillRow): TuiItem {
  return {
    key: row.id,
    title: row.name,
    status: row.runtimeTrust,
    subtitle: row.description,
    detail: `Runtime trust: ${row.runtimeTrust}\nContent: ${row.sha256.slice(0, 16)}`,
    tone: row.runtimeTrust === 'trusted' ? 'success' : 'warning'
  };
}

export function doctorItems(model: TuiDashboardModel): TuiItem[] {
  return [
    {
      key: 'policy',
      title: 'Project security policy',
      status: model.policyProfile,
      subtitle: 'Current project policy profile',
      detail: `Profile: ${model.policyProfile}`,
      tone: 'muted'
    },
    {
      key: 'native-drift',
      title: 'Harness configuration drift',
      status: model.nativeDrift.ok ? 'Clean' : `${model.nativeDrift.driftedCount} drifted · ${model.nativeDrift.missingCount} missing`,
      subtitle: `${model.nativeDrift.checkedFiles} files checked`,
      detail: `Files checked: ${model.nativeDrift.checkedFiles}\nDrifted: ${model.nativeDrift.driftedCount}\nMissing: ${model.nativeDrift.missingCount}`,
      tone: model.nativeDrift.ok ? 'success' : 'warning'
    }
  ];
}

export function goalItems(model: TuiDashboardModel): TuiItem[] {
  const goals = model.goals.map(goal => ({
    key: `goal:${goal.id}`,
    title: goal.title,
    status: goal.status,
    subtitle: goal.requiredChecks.length ? `Checks: ${goal.requiredChecks.join(', ')}` : 'No required checks',
    detail: goal.description,
    tone: goal.status === 'completed' ? 'success' as const : 'muted' as const
  }));
  const audits = model.audits.map(event => ({
    key: `audit:${event.id}`,
    title: `${event.source} · ${event.title}`,
    status: event.outcome,
    subtitle: event.timestamp,
    detail: event.detail,
    tone: event.outcome === 'allow' ? 'success' as const : event.outcome === 'deny' || event.outcome === 'block' ? 'warning' as const : 'muted' as const
  }));
  return [...goals, ...audits];
}

export function replayItems(model: TuiDashboardModel): TuiItem[] {
  return model.replay.map(event => ({
    key: event.id,
    title: `${event.source} · ${event.title}`,
    status: event.outcome,
    subtitle: event.timestamp,
    detail: event.detail,
    tone: event.outcome === 'ok' || event.outcome === 'verified' ? 'success' : event.outcome === 'error' ? 'error' : 'muted'
  }));
}

export function AppHeader(props: { model: TuiDashboardModel; columns: number; unicode: boolean }): ReactElement {
  const name = 'Harness Buddy';
  const build = props.model.buildId.length > 16 ? props.model.buildId.slice(0, 12) : props.model.buildId;
  return h(Box, { width: Math.max(1, props.columns), height: 1, justifyContent: 'space-between' },
    h(Text, { color: theme.accent, bold: true }, `${props.unicode ? '◆' : '*'}  ${name}`),
    h(Text, { color: theme.muted, wrap: 'truncate' }, `${props.model.version} · ${build}`));
}

const routeLabels = [
  ['home', 'Home'],
  ['harnesses', 'Harnesses'],
  ['library', 'Library'],
  ['doctor', 'Doctor'],
  ['goals', 'Goals'],
  ['replay', 'Replay']
] as const;

export function NavigationBar(props: { route: string; mode: TuiLayoutMode; columns: number }): ReactElement {
  const content = routeLabels.map(([route, label], index) => {
    const active = route === props.route;
    const short = route === 'harnesses' ? 'Har' : route === 'library' ? 'Lib' : route === 'doctor' ? 'Doc' : label;
    const text = props.mode === 'minimal' ? `${index + 1} ${short.slice(0, 2)}` : `${index + 1} ${props.mode === 'compact' ? short : label}`;
    return h(Text, { key: route, color: active ? theme.text : theme.muted, backgroundColor: active ? theme.accentSurface : theme.surfaceRaised, bold: active }, ` ${text} `);
  });
  return h(Box, { width: Math.max(1, props.columns), height: 1, backgroundColor: theme.surfaceRaised, flexDirection: 'row', overflow: 'hidden' }, ...content);
}

export function WorkspaceScope(props: { model: TuiDashboardModel; columns: number }): ReactElement {
  const name = props.model.projectPath.split(/[\\/]/).filter(Boolean).slice(-2).join('/');
  return h(Box, { width: Math.max(1, props.columns), height: 1, justifyContent: 'space-between' },
    h(Text, { color: theme.muted, wrap: 'truncate' }, `Workspace  ${name || props.model.projectPath}`),
    h(Text, { color: theme.muted, wrap: 'truncate' }, `Scope: ${props.model.scope}`));
}

export function StatusIndicator(props: { label: string; value: string; tone?: TuiItem['tone'] }): ReactElement {
  return h(Box, { flexDirection: 'row' }, h(Text, { color: theme.muted }, `${props.label}  `), h(Text, { color: toneColor(props.tone), bold: true }, props.value));
}

export function SelectableResourceList(props: {
  title: string;
  items: TuiItem[];
  selected: number;
  mode: TuiLayoutMode;
  rows: number;
  focused: boolean;
  unicode: boolean;
}): ReactElement {
  const perItemLines = props.mode === 'wide' ? 2 : 1;
  const capacity = Math.max(1, Math.min(Math.floor(Math.max(1, props.rows - 7) / perItemLines), props.mode === 'wide' ? 8 : 10));
  const range = visibleRange(props.items.length, props.selected, capacity);
  const children: ReactElement[] = [h(Text, { key: 'title', color: theme.text, bold: true }, props.title)];
  if (!props.items.length) {
    children.push(h(Text, { key: 'empty', color: theme.muted }, 'Nothing to show yet.'));
  } else {
    for (let index = range.start; index < range.end; index++) {
      const item = props.items[index]!;
      const active = props.focused && index === props.selected;
      children.push(h(Box, { key: item.key, width: '100%', height: 1, backgroundColor: active ? theme.accentSurface : undefined, flexDirection: 'row', justifyContent: 'space-between' },
        h(Text, { color: active ? theme.text : theme.muted, bold: active, wrap: 'truncate' }, `${active ? props.unicode ? '›' : '>' : ' '} ${item.title}`),
        h(Text, { color: toneColor(item.tone), wrap: 'truncate' }, item.status)));
      if (props.mode === 'wide') children.push(h(Text, { key: `${item.key}-sub`, color: theme.subtle, wrap: 'truncate' }, `   ${item.subtitle}`));
    }
    if (range.start > 0 || range.end < props.items.length) children.push(h(Text, { key: 'scroll', color: theme.subtle }, `Showing ${range.start + 1}–${range.end} of ${props.items.length}`));
  }
  return h(Box, { flexDirection: 'column', flexGrow: 1, borderStyle: props.unicode ? 'round' : 'classic', borderColor: theme.border, paddingX: 1, paddingY: 0, overflow: 'hidden' }, ...children);
}

export function ContextualInspector(props: { title: string; item?: TuiItem | undefined; focused: boolean; unicode: boolean }): ReactElement {
  return h(Box, { flexDirection: 'column', flexGrow: 1, borderStyle: props.unicode ? 'round' : 'classic', borderColor: props.focused ? theme.accent : theme.border, paddingX: 1, overflow: 'hidden' },
    h(Text, { color: theme.text, bold: true }, props.title),
    props.item
      ? h(Box, { flexDirection: 'column', marginTop: 1 },
        h(Text, { color: theme.text, bold: true, wrap: 'truncate' }, props.item.title),
        h(Text, { color: toneColor(props.item.tone), wrap: 'truncate' }, props.item.status),
        h(Text, { color: theme.muted, wrap: 'wrap' }, props.item.detail))
      : h(Text, { color: theme.muted }, 'Select an item to inspect it.'));
}

export function FloatingDialog(props: { title: string; hint: string; columns: number; rows: number; children: ReactElement[]; unicode: boolean }): ReactElement {
  const width = Math.max(24, Math.min(props.columns - 4, Math.floor(props.columns * 0.68)));
  const height = Math.max(5, Math.min(props.rows - 2, 10));
  return h(Box, { position: 'absolute', top: Math.max(0, Math.floor((props.rows - height) / 2)), left: Math.max(0, Math.floor((props.columns - width) / 2)), width, height, flexDirection: 'column', borderStyle: props.unicode ? 'round' : 'classic', borderColor: theme.accent, backgroundColor: theme.surface, paddingX: 1, overflow: 'hidden' },
    h(Text, { color: theme.accent, bold: true, wrap: 'truncate' }, props.title),
    ...props.children,
    h(Box, { flexGrow: 1 }),
    h(Text, { color: theme.subtle, wrap: 'truncate' }, props.hint));
}

export function SearchInput(props: { query: string; unicode: boolean }): ReactElement {
  return h(Box, { marginTop: 1 }, h(Text, { color: theme.muted }, '/ '), h(Text, { color: theme.text }, props.query), h(Text, { color: theme.accent, bold: true }, props.unicode ? '▏' : '|'));
}

export function Notification(props: { message?: string | undefined }): ReactElement | null {
  return props.message ? h(Text, { color: theme.warning, wrap: 'truncate' }, `! ${props.message}`) : null;
}

export function ShortcutFooter(props: { columns: number; mode: TuiLayoutMode; unicode: boolean; notice?: string }): ReactElement {
  const vertical = props.unicode ? '↑↓' : 'Up/Down';
  const horizontal = props.unicode ? '←→' : 'Left/Right';
  const keys = props.mode === 'minimal'
    ? `${vertical} Move  Enter Open  / Search  q Quit`
    : props.mode === 'compact'
      ? `${vertical} Move  Enter Inspect  / Search  Ctrl+P  q Quit`
      : `${vertical} Navigate  Enter Inspect  ${horizontal} Sections  / Search  Ctrl+P Actions  q Quit`;
  return h(Box, { width: Math.max(1, props.columns - 2), height: 1, justifyContent: 'space-between' },
    h(Text, { color: theme.muted, wrap: 'truncate' }, props.notice ?? keys),
    props.mode === 'wide' ? h(Text, { color: theme.subtle }, 'Keyboard first') : null);
}

export function LoadingState(): ReactElement {
  return h(Text, { color: theme.muted }, 'Loading local environment…');
}

export function ErrorState(props: { message: string }): ReactElement {
  return h(Text, { color: theme.error, wrap: 'wrap' }, `Could not read environment: ${props.message}`);
}
