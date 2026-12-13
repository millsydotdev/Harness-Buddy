import { createElement as h, type ReactElement } from 'react';
import { Box, Text } from 'ink';
import type { TuiCapabilityRow, TuiDashboardModel, TuiDiscoverySourceRow, TuiHarnessRow, TuiPackCatalogRow, TuiResourceRow, TuiSkillRow } from './model.js';
import type { TuiLayoutMode } from './layout.js';
import { visibleRange } from './layout.js';
import { harnessStatusLabel } from './model.js';
import { fuzzyScore } from './state.js';
import { tuiTheme as theme } from './theme.js';

export interface TuiItem {
  key: string;
  title: string;
  status: string;
  subtitle: string;
  detail: string;
  tone?: 'success' | 'warning' | 'error' | 'muted';
  kind?: string;
  compatibleHarnesses?: string[];
  sourceId?: string;
  candidateId?: string;
  sha256?: string;
  expectedDigest?: string;
  discoveryType?: 'approved-skill' | 'signed-pack' | 'source' | 'catalog';
  source?: string;
  sortKey?: string;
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
      `${row.installed ? 'Installed' : 'Not installed'} · ${row.detected ? 'Detected' : 'Not detected'}`,
      `Route ${row.connected === null ? 'unknown' : row.connected ? 'present' : 'not detected'} · MCP ${row.mcpConfigured === null ? 'unknown' : row.mcpConfigured ? 'configured' : 'not configured'}`,
      `Support: ${row.declaredSupport ?? 'unknown'} · ${row.verificationStatus ?? 'unobserved'}`,
      `Version: ${row.version ?? 'not observed'}${row.minimumVersion ? ` · minimum ${row.minimumVersion}` : ''}`,
      `Route: ${row.verified ? 'live verified' : 'not verified'} · via ${row.mechanism}`,
      `Resources: ${row.resources.length ? row.resources.map(resource => `${resource.kind} ${resource.count}`).join(' · ') : 'none attributed to this harness'}`,
      'Resource counts are discovery attribution, not a live session inventory.',
      'Capabilities · global / project',
      ...row.capabilities.map(capability => `${capability.kind}: ${capability.global} / ${capability.project}${capability.evidence ? ` · ${capability.evidence}` : ''}${capability.reason ? ` · ${capability.reason}` : ''}`),
      `Known global configuration locations: ${row.configurationLocations.join(' · ') || 'not declared'}`,
      `Project configuration targets: ${row.projectConfigurationLocations.join(' · ') || 'not declared'}`,
      'Missing dependency status: not reported by the current harness-status API.'
    ].join('\n'),
    tone: row.connected === true || row.verified ? 'success' : row.connected === false ? 'warning' : 'muted',
    kind: 'harness'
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

export function capabilityItem(row: TuiCapabilityRow): TuiItem {
  const status = row.trusted ? row.activationApproved ? 'Trusted · approved' : 'Trusted · not approved' : 'Needs review';
  const available = row.availableHarnesses.length
    ? `${row.availableHarnesses.slice(0, 4).join(', ')}${row.availableHarnesses.length > 4 ? ` +${row.availableHarnesses.length - 4}` : ''}`
    : 'No supported harness route';
  return {
    key: row.id,
    title: row.name,
    status,
    subtitle: `${row.kind} · ${row.description}`,
    detail: `Kind: ${row.kind}\nRuntime trust: ${row.trusted ? 'Trusted' : 'Not trusted'}\nActivation approval: ${row.activationApproved ? 'Approved' : 'Not approved'}\nSupported harnesses: ${available}`,
    tone: row.trusted ? 'success' : 'warning'
  };
}

export function resourceItem(row: TuiResourceRow): TuiItem {
  const support = Object.entries(row.supportByHarness).map(([harness, status]) => `${harness}: ${status}`).join('\n');
  const detail = [
    `Kind: ${row.kind} · Version: ${row.version ?? 'not declared'}`,
    `Installed scope: ${row.scope}`,
    `Trust: ${row.trust} · Activation: ${row.activation}`,
    `Source: ${row.provenance}`,
    `Files: ${row.fileCount} · SHA-256: ${row.sha256}`,
    `Permissions: ${row.permissions.join(', ') || 'none declared'}`,
    `Dependencies: not inspected by this list view`,
    'Harness support:', support || 'No declared harness routes'
  ].join('\n');
  return {
    key: row.id,
    title: row.name,
    status: `${row.trust} · ${row.activation}`,
    subtitle: `${row.kind} · ${row.version ?? 'unversioned'} · ${row.scope}`,
    detail,
    tone: row.trust === 'Trusted' ? 'success' : row.trust === 'Quarantined' ? 'error' : 'warning',
    kind: row.kind,
    compatibleHarnesses: row.compatibleHarnesses,
    sortKey: row.installedAt
  };
}

export function filterTuiLibraryItems(items: readonly TuiItem[], options: { query: string; kind: string; harness: string; sort: 'name' | 'kind' | 'recent' }): TuiItem[] {
  const query = options.query.trim();
  const rows = items.filter(item => (options.kind === 'all' || item.kind === options.kind)
    && (options.harness === 'all' || item.compatibleHarnesses?.includes(options.harness))
    && (!query || fuzzyScore(query, `${item.title} ${item.kind ?? ''} ${item.subtitle}`) > Number.NEGATIVE_INFINITY));
  return rows.sort((a, b) => options.sort === 'recent'
    ? (b.sortKey ?? '').localeCompare(a.sortKey ?? '') || a.title.localeCompare(b.title)
    : options.sort === 'kind'
      ? (a.kind ?? '').localeCompare(b.kind ?? '') || a.title.localeCompare(b.title)
      : a.title.localeCompare(b.title));
}

export function approvedSourceItem(row: TuiDiscoverySourceRow): TuiItem {
  return {
    key: `source:${row.id}`, title: row.label, status: 'Approved source',
    subtitle: `${row.type} · revision ${row.configRevision}`,
    detail: `Source ID: ${row.id}\nType: ${row.type}\nConfiguration revision: ${row.configRevision}\nSearch checks this approved source when you enter a query.`,
    tone: 'muted', kind: 'source', sourceId: row.id, discoveryType: 'source'
  };
}

export function packCatalogItem(row: TuiPackCatalogRow): TuiItem {
  return {
    key: `catalog:${row.id}`, title: row.name, status: `${row.entryCount} signed entries`,
    subtitle: `Signed by ${row.publisher} · ${row.id}`,
    detail: `Catalogue: ${row.id}\nPublisher: ${row.publisher}\nTrusted signing key: ${row.keyId}\nSigned: ${row.signedAt}\nEntries: ${row.entryCount}\nSearch uses the locally verified catalogue.`,
    tone: 'success', kind: 'catalog', discoveryType: 'catalog'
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
  ['discover', 'Discover', 'Dis'],
  ['doctor', 'Doctor', 'Doc'],
  ['goals', 'Goals', 'Go'],
  ['replay', 'Replay', 'Rep']
] as const;

export function NavigationBar(props: { route: string; focus: 'navigation' | 'list' | 'inspector'; mode: TuiLayoutMode; columns: number; unicode: boolean }): ReactElement {
  const content = routeLabels.map(([route, label, short], index) => {
    const active = route === props.route;
    const text = props.mode === 'minimal' ? `${index + 1} ${short}` : `${index + 1} ${label}`;
    return h(Text, { key: route, color: active ? theme.text : theme.muted, backgroundColor: active ? theme.accentSurface : theme.surfaceRaised, bold: active }, ` ${text} `);
  });
  return h(Box, { width: Math.max(1, props.columns), height: 1, backgroundColor: theme.surfaceRaised, flexDirection: 'row', overflow: 'hidden' },
    ...content,
    props.mode === 'wide'
      ? h(Box, { flexGrow: 1, justifyContent: 'flex-end' }, h(Text, { color: props.focus === 'navigation' ? theme.text : theme.subtle }, props.focus === 'navigation' ? 'NAV' : ''))
      : null);
}

export function WorkspaceScope(props: { model: TuiDashboardModel; columns: number; mode: TuiLayoutMode; contextHarness?: string }): ReactElement {
  const name = props.model.projectPath.split(/[\\/]/).filter(Boolean).slice(-2).join('/');
  const label = props.mode === 'minimal' ? name || props.model.projectPath : `Workspace  ${name || props.model.projectPath}`;
  return h(Box, { width: Math.max(1, props.columns), height: 1, justifyContent: 'space-between' },
    h(Text, { color: theme.muted, wrap: 'truncate' }, label),
    props.mode === 'wide' ? h(Text, { color: theme.subtle, wrap: 'truncate' }, `Context: ${props.contextHarness && props.contextHarness !== 'all' ? props.contextHarness : 'all harnesses'} · ${props.model.scope}`) : null);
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
  emptyMessage?: string;
  subheading?: string;
}): ReactElement {
  const perItemLines = props.mode === 'wide' ? 2 : 1;
  const capacity = Math.max(1, Math.min(Math.floor(Math.max(1, props.rows - 5) / perItemLines), props.mode === 'wide' ? 18 : 14));
  const range = visibleRange(props.items.length, props.selected, capacity);
  const children: ReactElement[] = [h(Text, { key: 'title', color: theme.text, bold: true }, props.title)];
  if (props.subheading) children.push(h(Text, { key: 'subheading', color: theme.subtle, wrap: 'truncate' }, props.subheading));
  if (!props.items.length) {
    children.push(h(Text, { key: 'empty', color: theme.muted }, props.emptyMessage ?? 'Nothing to show yet.'));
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

function wrapCellLine(line: string, width: number): string[] {
  const result: string[] = [];
  let current = '';
  for (const word of line.split(/\s+/).filter(Boolean)) {
    if (!current) { current = word.slice(0, width); if (word.length > width) { result.push(current); current = ''; } continue; }
    if (current.length + word.length + 1 <= width) current += ` ${word}`;
    else { result.push(current); current = ''; if (word.length <= width) current = word; else { for (let i = 0; i < word.length; i += width) result.push(word.slice(i, i + width)); } }
  }
  if (current) result.push(current);
  return result.length ? result : [''];
}

export function ContextualInspector(props: { title: string; item?: TuiItem | undefined; focused: boolean; unicode: boolean; columns: number; rows: number; offset: number }): ReactElement {
  const width = Math.max(8, props.columns - 6);
  const details = (props.item?.detail ?? 'Select a harness or resource to inspect its detected configuration.')
    .split('\n').flatMap(line => wrapCellLine(line, width));
  const capacity = Math.max(1, props.rows - 6);
  const start = Math.max(0, Math.min(props.offset, Math.max(0, details.length - capacity)));
  const end = Math.min(details.length, start + capacity);
  const children: ReactElement[] = [
    h(Text, { key: 'name', color: theme.subtle, bold: true, wrap: 'truncate' }, props.title),
    ...(props.item ? [
      h(Text, { key: 'item', color: theme.text, bold: true, wrap: 'truncate' }, props.item.title),
      h(Text, { key: 'status', color: toneColor(props.item.tone), wrap: 'truncate' }, props.item.status)
    ] : [])
  ];
  for (let index = start; index < end; index++) children.push(h(Text, { key: `line-${index}`, color: theme.muted, wrap: 'truncate' }, details[index]!));
  if (details.length > capacity) children.push(h(Text, { key: 'scroll', color: theme.subtle }, `${start + 1}–${end} / ${details.length} · ↑↓ scroll`));
  return h(Box, { flexDirection: 'column', flexGrow: 1, borderStyle: props.unicode ? 'round' : 'classic', borderColor: props.focused ? theme.accent : theme.border, paddingX: 1, paddingY: 0, overflow: 'hidden' }, ...children);
}

export function HomeEnvironment(props: { model: TuiDashboardModel; compact?: boolean }): ReactElement {
  const detected = props.model.harnesses.filter(row => row.detected).length;
  const installed = props.model.harnesses.filter(row => row.installed).length;
  const routePresent = props.model.harnesses.filter(row => row.connected === true).length;
  const verified = props.model.harnesses.filter(row => row.verified).length;
  const trustedSkills = props.model.skills.filter(skill => skill.runtimeTrust === 'trusted').length;
  const recent = props.model.replay.at(-1);
  const issues = props.model.harnesses.filter(row => row.detected && row.connected === false);
  const drift = props.model.nativeDrift;

  return h(Box, { flexDirection: 'column', paddingX: 1, overflow: 'hidden' },
    h(Text, { color: theme.subtle, bold: true }, 'Environment'),
    props.compact
      ? h(Text, { color: theme.muted }, `${detected} detected · ${routePresent} routes present`)
      : h(Box, { flexDirection: 'row', flexWrap: 'wrap' },
        h(StatusIndicator, { label: 'Detected', value: String(detected) }),
        h(Text, { color: theme.border }, '   '),
        h(StatusIndicator, { label: 'Installed', value: String(installed) }),
        h(Text, { color: theme.border }, '   '),
        h(StatusIndicator, { label: 'Routes present', value: String(routePresent), tone: routePresent ? 'success' : 'muted' }),
        h(Text, { color: theme.border }, '   '),
        h(StatusIndicator, { label: 'Verified', value: String(verified), tone: verified ? 'success' : 'muted' })),
    h(Box, { marginTop: 1, flexDirection: 'column' },
      h(Text, { color: theme.subtle, bold: true }, 'Resources'),
      h(Text, { color: theme.muted, wrap: 'truncate' }, props.compact
        ? `${trustedSkills} trusted skills · ${props.model.capabilityCount} capabilities`
        : `${trustedSkills} trusted skills  ·  ${props.model.capabilityCount} capabilities`)),
    h(Box, { marginTop: 1, flexDirection: 'column' },
      h(Text, { color: theme.subtle, bold: true }, 'Configuration'),
      h(Text, { color: drift.ok ? theme.success : theme.warning, wrap: 'truncate' }, drift.ok
        ? props.compact ? `No drift · ${drift.checkedFiles} checked` : 'No drift reported'
        : `${drift.driftedCount} drifted · ${drift.missingCount} missing`),
      !props.compact ? h(Text, { color: theme.muted, wrap: 'truncate' }, `${drift.checkedFiles} files checked`) : null),
    h(Box, { marginTop: 1, flexDirection: 'column' },
      h(Text, { color: theme.subtle, bold: true }, issues.length ? 'Route attention' : 'Route status'),
      issues.length
        ? h(Text, { color: theme.warning, wrap: 'truncate' }, issues.slice(0, 2).map(row => row.id).join(' · '))
        : h(Text, { color: theme.muted, wrap: 'truncate' }, props.compact ? 'No route gaps' : 'No detected route gaps')),
    !props.compact && recent
      ? h(Box, { marginTop: 1, flexDirection: 'column' },
        h(Text, { color: theme.subtle, bold: true }, 'Recent activity'),
        h(Text, { color: theme.muted, wrap: 'truncate' }, `${recent.source} · ${recent.title}`))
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

export function ManagementDialog(props: { title: string; hint: string; options?: { label: string; detail: string }[]; selected?: number; details?: string; busy?: boolean; columns: number; rows: number; unicode: boolean }): ReactElement {
  const children: ReactElement[] = [];
  if (props.options) props.options.forEach((option, index) => {
    const active = index === props.selected;
    children.push(h(Box, { key: `option-${index}`, height: 1, flexDirection: 'row', justifyContent: 'space-between', backgroundColor: active ? theme.accentSurface : undefined },
      h(Text, { color: active ? theme.text : theme.muted, bold: active, wrap: 'truncate' }, `${active ? props.unicode ? '›' : '>' : ' '} ${option.label}`),
      h(Text, { color: theme.subtle, wrap: 'truncate' }, option.detail)));
  });
  if (props.details) children.push(h(Text, { key: 'details', color: theme.muted, wrap: 'wrap' }, props.details));
  if (props.busy) children.push(h(Text, { key: 'busy', color: theme.warning }, 'Working with the local manager…'));
  return h(FloatingDialog, { title: props.title, hint: props.hint, columns: props.columns, rows: props.rows, unicode: props.unicode, children });
}

export function Notification(props: { message?: string | undefined }): ReactElement | null {
  return props.message ? h(Text, { color: theme.success, wrap: 'truncate' }, `${props.message}`) : null;
}

export function ShortcutFooter(props: { columns: number; mode: TuiLayoutMode; unicode: boolean; focus: 'navigation' | 'list' | 'inspector'; route?: string; notice?: string }): ReactElement {
  const vertical = props.unicode ? '↑↓' : 'Up/Down';
  const focus = props.focus === 'navigation' ? 'Sections' : props.focus === 'inspector' ? 'Inspector' : 'List';
  const keys = props.mode === 'minimal'
    ? `${vertical} Move  Enter Inspect  / Search  ^P Actions  q Quit`
    : props.mode === 'compact'
      ? `${vertical} Move  Enter Inspect  Tab Focus  / Search  ^P Actions  q Quit`
      : props.columns < 118
        ? `${vertical} Move  Enter Inspect  Tab Focus  ←→ Sections  / Search  ^P Actions  q Quit`
        : `${vertical} Move  Enter Inspect  Tab Focus  ←→ Sections  / Search  Ctrl+P Actions  r Refresh  q Quit`;
  const viewKeys = props.route === 'library' ? 'f Filter  t Kind  c Harness  s Sort  m Manage'
    : props.route === 'discover' ? 'Type Search  Esc Clear/Back  / Workspace search  Ctrl+C Quit  m Manage'
      : props.route === 'harnesses' ? 'Enter Set context  c Compatibility filter' : '';
  return h(Box, { width: Math.max(1, props.columns - 2), height: 1, justifyContent: 'space-between' },
    h(Text, { color: theme.muted, wrap: 'truncate' }, props.notice ?? (viewKeys ? `${keys}  ·  ${viewKeys}` : keys)),
    props.columns >= 118 ? h(Text, { color: theme.subtle }, props.focus === 'navigation' ? 'NAV' : focus.toUpperCase()) : null);
}

export function LoadingState(): ReactElement {
  return h(Text, { color: theme.muted }, 'Reading local environment…');
}

export function ErrorState(): ReactElement {
  return h(Box, { flexDirection: 'column', alignItems: 'center' },
    h(Text, { color: theme.error, bold: true }, 'Local environment could not be read'),
    h(Text, { color: theme.muted }, 'Press r to retry the local read.'));
}
