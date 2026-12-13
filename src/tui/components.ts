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
    detail: [
      `Availability: ${row.installed ? 'Installed' : 'Not installed'}`,
      `Detection: ${row.detected ? 'Detected' : 'Not detected'}`,
      `Connection: ${row.connected === null ? 'Unknown' : row.connected ? 'Connected' : 'Not connected'}`,
      `MCP configuration: ${row.mcpConfigured === null ? 'Unknown' : row.mcpConfigured ? 'Configured' : 'Not configured'}`,
      `Verification: ${row.verified ? 'Verified' : 'Not verified'}`,
      `Integration: ${row.mechanism}`
    ].join('\n'),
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
      status: model.nativeDrift.ok ? 'No drift reported' : `${model.nativeDrift.driftedCount} drifted · ${model.nativeDrift.missingCount} missing`,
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

export function AppHeader(props: { model?: TuiDashboardModel; columns: number; unicode: boolean }): ReactElement {
  const marker = props.unicode ? '◆' : '*';
  const name = 'Harness Buddy';
  const right = props.model ? `${props.model.version} · ${props.model.buildId.slice(0, 12)}` : 'Local environment';
  return h(Box, { width: Math.max(1, props.columns), height: 1, justifyContent: 'space-between' },
    h(Text, { color: theme.accent, bold: true }, `${marker}  ${name}`),
    h(Text, { color: theme.subtle, wrap: 'truncate' }, right));
}

const routeLabels = [
  ['home', 'Home', 'Hm'],
  ['harnesses', 'Harnesses', 'Har'],
  ['library', 'Library', 'Lib'],
  ['doctor', 'Doctor', 'Doc'],
  ['goals', 'Goals', 'Go'],
  ['replay', 'Replay', 'Rep']
] as const;

export function NavigationBar(props: { route: string; focus: 'navigation' | 'list' | 'inspector'; mode: TuiLayoutMode; columns: number; unicode: boolean }): ReactElement {
  const content = routeLabels.map(([route, label, short], index) => {
    const active = route === props.route;
    const text = props.mode === 'minimal' ? `${index + 1} ${short.slice(0, 2)}` : `${index + 1} ${props.mode === 'compact' ? short : label}`;
    return h(Text, { key: route, color: active ? theme.text : theme.muted, backgroundColor: active ? theme.accentSurface : theme.surfaceRaised, bold: active }, ` ${text} `);
  });
  return h(Box, { width: Math.max(1, props.columns), height: 1, backgroundColor: theme.surfaceRaised, flexDirection: 'row', overflow: 'hidden' },
    ...content,
    props.mode === 'wide'
      ? h(Box, { flexGrow: 1, justifyContent: 'flex-end' }, h(Text, { color: props.focus === 'navigation' ? theme.text : theme.subtle }, props.focus === 'navigation' ? 'NAV' : ''))
      : null);
}

export function WorkspaceScope(props: { model: TuiDashboardModel; columns: number; mode: TuiLayoutMode }): ReactElement {
  const name = props.model.projectPath.split(/[\\/]/).filter(Boolean).slice(-2).join('/');
  const label = props.mode === 'minimal' ? name || props.model.projectPath : `Workspace  ${name || props.model.projectPath}`;
  return h(Box, { width: Math.max(1, props.columns), height: 1, justifyContent: 'space-between' },
    h(Text, { color: theme.muted, wrap: 'truncate' }, label),
    props.mode === 'wide' ? h(Text, { color: theme.subtle, wrap: 'truncate' }, `Scope: ${props.model.scope}`) : null);
}

export function StatusIndicator(props: { label: string; value: string; tone?: TuiItem['tone'] }): ReactElement {
  return h(Box, { flexDirection: 'row' }, h(Text, { color: theme.subtle }, `${props.label}  `), h(Text, { color: toneColor(props.tone), bold: true }, props.value));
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
  const capacity = Math.max(1, Math.min(Math.floor(Math.max(1, props.rows - 5) / perItemLines), props.mode === 'wide' ? 18 : 14));
  const range = visibleRange(props.items.length, props.selected, capacity);
  const children: ReactElement[] = [h(Text, { key: 'title', color: theme.text, bold: true }, props.title)];
  if (!props.items.length) {
    children.push(h(Text, { key: 'empty', color: theme.muted }, 'Nothing to show yet.'));
  } else {
    for (let index = range.start; index < range.end; index++) {
      const item = props.items[index]!;
      const active = index === props.selected;
      const selected = props.focused && active;
      children.push(h(Box, { key: item.key, width: '100%', height: 1, backgroundColor: selected ? theme.accentSurface : undefined, flexDirection: 'row', justifyContent: 'space-between' },
        h(Text, { color: active ? theme.text : theme.muted, bold: active, wrap: 'truncate' }, `${selected ? props.unicode ? '›' : '>' : active ? props.unicode ? '·' : ':' : ' '} ${item.title}`),
        h(Text, { color: toneColor(item.tone), wrap: 'truncate' }, item.status)));
      if (props.mode === 'wide') children.push(h(Text, { key: `${item.key}-sub`, color: theme.subtle, wrap: 'truncate' }, `   ${item.subtitle}`));
    }
    if (range.start > 0 || range.end < props.items.length) children.push(h(Text, { key: 'scroll', color: theme.subtle }, `${range.start + 1}–${range.end} of ${props.items.length}  ·  use ↑↓ or PgUp/PgDn`));
  }
  return h(Box, { flexDirection: 'column', flexGrow: 1, borderStyle: props.unicode ? 'round' : 'classic', borderColor: props.focused ? theme.borderFocus : theme.border, paddingX: 1, paddingY: 0, overflow: 'hidden' }, ...children);
}

export function ContextualInspector(props: { title: string; item?: TuiItem | undefined; focused: boolean; unicode: boolean }): ReactElement {
  return h(Box, { flexDirection: 'column', flexGrow: 1, borderStyle: props.unicode ? 'round' : 'classic', borderColor: props.focused ? theme.accent : theme.border, paddingX: 1, paddingY: 0, overflow: 'hidden' },
    h(Text, { color: theme.subtle, bold: true }, props.title),
    props.item
      ? h(Box, { flexDirection: 'column', marginTop: 1 },
        h(Text, { color: theme.text, bold: true, wrap: 'truncate' }, props.item.title),
        h(Text, { color: toneColor(props.item.tone), wrap: 'truncate' }, props.item.status),
        h(Text, { color: theme.muted, wrap: 'wrap' }, props.item.detail))
      : h(Text, { color: theme.muted, wrap: 'wrap' }, 'Select a harness to inspect its detected configuration.'));
}

export function HomeEnvironment(props: { model: TuiDashboardModel; selectedHarness?: TuiHarnessRow }): ReactElement {
  const detected = props.model.harnesses.filter(row => row.detected).length;
  const installed = props.model.harnesses.filter(row => row.installed).length;
  const connected = props.model.harnesses.filter(row => row.connected === true).length;
  const verified = props.model.harnesses.filter(row => row.verified).length;
  const trustedSkills = props.model.skills.filter(skill => skill.runtimeTrust === 'trusted').length;
  const issues = props.model.harnesses.filter(row => row.detected && row.connected === false);
  const drift = props.model.nativeDrift;

  return h(Box, { flexDirection: 'column', paddingX: 1, overflow: 'hidden' },
    h(Text, { color: theme.subtle, bold: true }, 'Environment'),
    h(Box, { flexDirection: 'row', flexWrap: 'wrap' },
      h(StatusIndicator, { label: 'Detected', value: String(detected) }),
      h(Text, { color: theme.border }, '   '),
      h(StatusIndicator, { label: 'Installed', value: String(installed) }),
      h(Text, { color: theme.border }, '   '),
      h(StatusIndicator, { label: 'Connected', value: String(connected), tone: connected ? 'success' : 'muted' }),
      h(Text, { color: theme.border }, '   '),
      h(StatusIndicator, { label: 'Verified', value: String(verified), tone: verified ? 'success' : 'muted' })),
    h(Box, { marginTop: 1, flexDirection: 'column' },
      h(Text, { color: theme.subtle, bold: true }, 'Resources'),
      h(Text, { color: theme.muted, wrap: 'truncate' }, `${trustedSkills} trusted skills  ·  ${props.model.capabilityCount} capabilities`)),
    h(Box, { marginTop: 1, flexDirection: 'column' },
      h(Text, { color: theme.subtle, bold: true }, 'Configuration'),
      h(Text, { color: drift.ok ? theme.success : theme.warning, wrap: 'truncate' }, drift.ok
        ? `No drift reported · ${drift.checkedFiles} files checked`
        : `${drift.driftedCount} drifted · ${drift.missingCount} missing · ${drift.checkedFiles} checked`)),
    h(Box, { marginTop: 1, flexDirection: 'column' },
      h(Text, { color: theme.subtle, bold: true }, issues.length ? 'Connection attention' : 'Connection status'),
      issues.length
        ? h(Text, { color: theme.warning, wrap: 'truncate' }, issues.slice(0, 2).map(row => row.id).join(' · '))
        : h(Text, { color: theme.muted, wrap: 'truncate' }, 'No detected connection failures')),
    props.selectedHarness
      ? h(Box, { marginTop: 1 }, h(Text, { color: theme.subtle, wrap: 'truncate' }, `${props.selectedHarness.mechanism}${props.selectedHarness.mcpConfigured === true ? ' · MCP configured' : ''}`))
      : null);
}

export function FloatingDialog(props: { title: string; hint: string; columns: number; rows: number; children: ReactElement[]; unicode: boolean }): ReactElement {
  const width = Math.max(18, Math.min(Math.max(18, props.columns - 2), Math.min(72, Math.max(38, Math.floor(props.columns * 0.66)))));
  const height = Math.max(5, Math.min(Math.max(5, props.rows - 2), 12));
  return h(Box, { position: 'absolute', top: Math.max(0, Math.floor((props.rows - height) / 2)), left: Math.max(0, Math.floor((props.columns - width) / 2)), width, height, flexDirection: 'column', borderStyle: props.unicode ? 'round' : 'classic', borderColor: theme.borderFocus, backgroundColor: theme.surface, paddingX: 1, overflow: 'hidden' },
    h(Text, { color: theme.accent, bold: true, wrap: 'truncate' }, props.title),
    ...props.children,
    h(Box, { flexGrow: 1 }),
    h(Text, { color: theme.subtle, wrap: 'truncate' }, props.hint));
}

export function SearchInput(props: { query: string; unicode: boolean }): ReactElement {
  return h(Box, { marginTop: 1, height: 1, backgroundColor: theme.surfaceRaised, paddingX: 1 },
    h(Text, { color: theme.accent, bold: true }, props.unicode ? '⌕ ' : '/ '),
    h(Text, { color: theme.text }, props.query),
    h(Text, { color: theme.accent, bold: true }, props.unicode ? '▏' : '|'));
}

export function Notification(props: { message?: string | undefined }): ReactElement | null {
  return props.message ? h(Text, { color: theme.success, wrap: 'truncate' }, `${props.message}`) : null;
}

export function ShortcutFooter(props: { columns: number; mode: TuiLayoutMode; unicode: boolean; focus: 'navigation' | 'list' | 'inspector'; notice?: string }): ReactElement {
  const vertical = props.unicode ? '↑↓' : 'Up/Down';
  const focus = props.focus === 'navigation' ? 'Sections' : props.focus === 'inspector' ? 'Inspector' : 'Harnesses';
  const keys = props.mode === 'minimal'
    ? `${vertical} Move  Enter Inspect  / Search  q Quit`
    : props.mode === 'compact'
      ? `${vertical} Move  Enter Inspect  Tab Focus  / Search  Ctrl+P Actions  q Quit`
      : `${vertical} Move  Enter Inspect  Tab Focus  ←→ Sections  / Search  Ctrl+P Actions  r Refresh  q Quit`;
  return h(Box, { width: Math.max(1, props.columns - 2), height: 1, justifyContent: 'space-between' },
    h(Text, { color: theme.muted, wrap: 'truncate' }, props.notice ?? keys),
    props.mode === 'wide' ? h(Text, { color: theme.subtle }, props.focus === 'navigation' ? 'NAV' : focus.toUpperCase()) : null);
}

export function LoadingState(): ReactElement {
  return h(Text, { color: theme.muted }, 'Reading local environment…');
}

export function ErrorState(props: { message: string }): ReactElement {
  return h(Text, { color: theme.error, wrap: 'wrap' }, `Could not read environment: ${props.message}`);
}
