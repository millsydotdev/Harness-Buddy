import { createElement as h, type ReactElement } from 'react';
import { Box, Text } from 'ink';
import type { TuiCapabilityRow, TuiDashboardModel, TuiDiscoverySourceRow, TuiHarnessRow, TuiPackCatalogRow, TuiResourceRow, TuiSkillRow } from './model.js';
import type { TuiLayoutMode } from './layout.js';
import { visibleRange } from './layout.js';
import { harnessDisplayName, harnessStatusLabel } from './model.js';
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
  advancedDetail?: string;
}

function toneColor(tone: TuiItem['tone']): string {
  if (tone === 'success') return theme.success;
  if (tone === 'warning') return theme.warning;
  if (tone === 'error') return theme.error;
  return theme.muted;
}

export function harnessItem(row: TuiHarnessRow, unicode = true): TuiItem {
  const name = harnessDisplayName(row.id) ?? row.id;
  const kinds = row.resources.map(resource => resourceKindLabel(resource.kind)).join(', ');
  const status = harnessStatusLabel(row).replaceAll(' · ', unicode ? ' · ' : ' - ');
  return {
    key: row.id,
    title: name,
    status,
    subtitle: kinds ? `Your resources: ${kinds}` : 'AI tool',
    detail: [
      `Installed: ${row.installed ? 'Yes' : 'No'}`,
      `Found on this device: ${row.detected ? 'Yes' : 'No'}`,
      `MCP setup: ${row.mcpConfigured === null ? 'Unknown' : row.mcpConfigured ? 'Configured' : 'Not configured'}`,
      ...((row.id==='qwen'||row.id==='kiro')?[`Ordinary skill candidate: ${row.nativeResourcesPresent===null?'Unresolved':row.nativeResourcesPresent?'Observed':'Not observed'}`,
        `Named MCP declaration candidate: ${row.mcpDeclarationCandidate===null?'Unresolved':row.mcpDeclarationCandidate?'Observed':'Not observed'} (not effective configuration)`]:[]),
      `Live check: ${row.verified ? 'Verified' : 'Not checked'}`,
      `Adapter evidence: ${row.connected === null ? 'Unknown' : row.connected ? 'Present' : 'Not present'}`,
      kinds ? `Resources associated here: ${row.resources.map(resource => `${resource.count} ${resourceKindLabel(resource.kind, true).toLowerCase()}`).join(', ')}` : 'No resources are associated with this tool yet.',
      'Press a for advanced setup details.'
    ].join('\n'),
    advancedDetail: [
      `Internal adapter: ${row.id}`,
      `${row.installed ? 'Installed' : 'Not installed'} · ${row.detected ? 'Detected' : 'Not detected'}`,
      `MCP setup: ${row.mcpConfigured === null ? 'Unknown' : row.mcpConfigured ? 'Configured' : 'Not configured'}`,
      ...((row.id==='qwen'||row.id==='kiro')?[`Ordinary skill candidate: ${row.nativeResourcesPresent===null?'Unresolved':row.nativeResourcesPresent?'Observed':'Not observed'}`,
        `Named MCP declaration candidate: ${row.mcpDeclarationCandidate===null?'Unresolved':row.mcpDeclarationCandidate?'Observed':'Not observed'} (not effective configuration)`]:[]),
      `Adapter evidence: ${row.connected === null ? 'Unknown' : row.connected ? 'Present' : 'Not present'}`,
      `Live check: ${row.verified ? 'Verified' : 'Not checked'}`,
      `Support record: ${row.declaredSupport ?? 'Unknown'} · ${row.verificationStatus ?? 'Not checked'}`,
      `Version: ${row.version ?? 'Not observed'}${row.minimumVersion ? ` · minimum ${row.minimumVersion}` : ''}`,
      `Detection method: ${row.mechanism}`,
      ...row.capabilities.map(capability => `${capability.kind}: ${capability.global} / ${capability.project} · ${capability.evidence}${capability.reason ? ` · ${capability.reason}` : ''}`),
      `Personal setup locations: ${row.configurationLocations.join(' · ') || 'Not listed'}`,
      `Workspace setup locations: ${row.projectConfigurationLocations.join(' · ') || 'Not listed'}`,
      'Resource totals come from library attribution, not a live session inventory.'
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
    : 'No supported AI tool';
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
  const support = Object.entries(row.supportByHarness).filter(([, status]) => status !== 'unsupported')
    .map(([harness]) => harnessDisplayName(harness) ?? harness).join(', ');
  const detail = [
    `Type: ${resourceKindLabel(row.kind)}`,
    `Location: ${row.scope.replaceAll('Global', 'Personal')}`,
    `Trust: ${row.trust}`,
    `Use: ${row.activation === 'Instruction loading only' ? 'Loads instructions only' : row.activation === 'Approved' ? 'Approved for use' : 'Not approved for use'}`,
    `Works with: ${support || 'No installed tools listed'}`,
    row.description || 'No description provided.',
    'Press a for package and permission details.'
  ].join('\n');
  const advancedDetail = [
    `Package ID: ${row.id}`,
    `Kind: ${row.kind} · Version: ${row.version ?? 'Not declared'}`,
    `Source: ${row.provenance}`,
    `Files: ${row.fileCount} · SHA-256: ${row.sha256}`,
    `Permissions: ${row.permissions.join(', ') || 'None declared'}`,
    'Dependency details are not loaded in this list view.',
    'Tool support · personal / workspace',
    ...Object.entries(row.supportByHarness).filter(([, value]) => value !== 'unsupported').map(([harness, value]) => `${harnessDisplayName(harness) ?? harness}: ${value}`)
  ].join('\n');
  const useState = row.kind === 'skill' ? '' : row.activation === 'Approved' ? 'Ready to use' : 'Approval needed';
  const trustLabel = row.trust === 'Trusted' ? 'Trusted' : row.trust === 'Quarantined' ? 'Quarantined' : 'Needs review';
  return {
    key: row.id,
    title: row.name,
    status: useState ? `${trustLabel} · ${useState}` : trustLabel,
    subtitle: `${resourceKindLabel(row.kind)} · ${row.scope.replaceAll('Global', 'Personal')}`,
    detail,
    advancedDetail,
    tone: row.trust === 'Trusted' ? 'success' : row.trust === 'Quarantined' ? 'error' : 'warning',
    kind: row.kind,
    compatibleHarnesses: row.compatibleHarnesses,
    sortKey: row.installedAt
  };
}

export function resourceKindLabel(kind: string, compact = false): string {
  const labels: Record<string, [string, string]> = {
    skill: ['Skills', 'Skills'], agent: ['Agents & subagents', 'Agents'],
    mcp: ['MCP servers', 'MCP'], plugin: ['Plugins', 'Plugins'],
    command: ['Commands', 'Commands'], rule: ['Rules & instructions', 'Rules'],
    hook: ['Hooks', 'Hooks'], workflow: ['Workflows', 'Workflows'],
    'prompt-command': ['Prompt commands', 'Prompt cmds'],
    tool: ['Tools', 'Tools'], lsp: ['Language tools', 'Language tools']
  };
  return labels[kind.toLocaleLowerCase()]?.[compact ? 1 : 0] ?? `${kind.slice(0, 1).toLocaleUpperCase()}${kind.slice(1)}s`;
}

export function dashboardResourceKindCounts(resources: readonly Pick<TuiResourceRow, 'kind'>[]): { kind: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const resource of resources) {
    const kind = resource.kind.toLocaleLowerCase();
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const order = ['skill', 'agent', 'mcp', 'plugin', 'rule', 'command', 'workflow', 'hook', 'prompt-command', 'tool', 'lsp'];
  return [...order.filter(kind => counts.has(kind)), ...[...counts.keys()].filter(kind => !order.includes(kind)).sort()]
    .map(kind => ({ kind, count: counts.get(kind)! }));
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
    key: `source:${row.id}`, title: row.label, status: 'Approved collection',
    subtitle: 'Available to search',
    detail: `Search this approved collection when you enter a query.`,
    advancedDetail: `Collection ID: ${row.id}\nType: ${row.type}\nConfiguration revision: ${row.configRevision}`,
    tone: 'muted', kind: 'source', sourceId: row.id, discoveryType: 'source'
  };
}

export function packCatalogItem(row: TuiPackCatalogRow): TuiItem {
  return {
    key: `catalog:${row.id}`, title: row.name, status: `${row.entryCount} signed entries`,
    subtitle: `Signed by ${row.publisher}`,
    detail: `Verified collection from ${row.publisher}. Search checks its ${row.entryCount} entries after you type a query.`,
    advancedDetail: `Catalogue ID: ${row.id}\nSigning key: ${row.keyId}\nSigned: ${row.signedAt}\nEntries: ${row.entryCount}`,
    tone: 'success', kind: 'catalog', discoveryType: 'catalog'
  };
}

export function doctorItems(model: TuiDashboardModel): TuiItem[] {
  return [
    {
      key: 'policy',
      title: 'Workspace safety',
      status: model.policyProfile,
      subtitle: 'Current project policy profile',
      detail: `Profile: ${model.policyProfile}`,
      tone: 'muted'
    },
    {
      key: 'native-drift',
      title: 'Setup files',
      status: model.nativeDrift.ok ? 'No changes found' : `${model.nativeDrift.driftedCount} changed · ${model.nativeDrift.missingCount} missing`,
      subtitle: `${model.nativeDrift.checkedFiles} setup files checked`,
      detail: `Setup files checked: ${model.nativeDrift.checkedFiles}\nChanged: ${model.nativeDrift.driftedCount}\nMissing: ${model.nativeDrift.missingCount}`,
      tone: model.nativeDrift.ok ? 'success' : 'warning'
    }
  ];
}

function activityLabel(title: string): string {
  const known: Record<string, string> = {
    'skill read resource': 'Read a resource',
    'skill load v1': 'Used a skill',
    'skill search': 'Searched your skills'
  };
  const normalized = title.toLocaleLowerCase().replaceAll(/[-_]/g, ' ');
  return known[normalized] ?? title.replaceAll(/[-_]/g, ' ');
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
    title: activityLabel(event.title),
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
    title: activityLabel(event.title),
    status: event.outcome,
    subtitle: event.timestamp,
    detail: event.detail,
    tone: event.outcome === 'ok' || event.outcome === 'verified' ? 'success' : event.outcome === 'error' ? 'error' : 'muted'
  }));
}

export function AppHeader(props: { model?: TuiDashboardModel; columns: number; unicode: boolean }): ReactElement {
  const marker = props.unicode ? '◆' : '*';
  const name = 'Harness Buddy';
  const right = props.model ? `v${props.model.version}` : 'Local environment';
  return h(Box, { width: Math.max(1, props.columns), height: 1, justifyContent: 'space-between' },
    h(Text, { color: theme.accent, bold: true }, `${marker}  ${name}`),
    h(Text, { color: theme.subtle, wrap: 'truncate' }, right));
}

const routeLabels = [
  ['home', 'Home', 'Hm'],
  ['harnesses', 'AI tools', 'Tools'],
  ['library', 'Library', 'Lib'],
  ['discover', 'Discover', 'Find']
] as const;

export function NavigationBar(props: { route: string; focus: 'navigation' | 'list' | 'inspector'; mode: TuiLayoutMode; columns: number; unicode: boolean }): ReactElement {
  const content = routeLabels.map(([route, label, short], index) => {
    const active = route === props.route;
    const text = props.mode === 'minimal' ? `${index + 1} ${short}` : `${index + 1} ${label}`;
    return h(Text, { key: route, color: active ? theme.text : theme.muted, backgroundColor: active ? theme.accentSurface : theme.surfaceRaised, bold: active }, ` ${active ? '◆ ' : '  '}${text} `);
  });
  return h(Box, { width: Math.max(1, props.columns), height: 1, backgroundColor: theme.surfaceRaised, flexDirection: 'row', overflow: 'hidden' },
    ...content,
    props.mode === 'wide'
      ? h(Box, { flexGrow: 1, justifyContent: 'flex-end' }, h(Text, { color: theme.subtle }, '/ Search   Ctrl+P More'))
      : null);
}

export function WorkspaceScope(props: { model: TuiDashboardModel; columns: number; mode: TuiLayoutMode; contextHarness?: string }): ReactElement {
  const name = props.model.projectPath.split(/[\\/]/).filter(Boolean).slice(-2).join('/');
  const label = props.mode === 'minimal' ? name || props.model.projectPath : `Workspace  ${name || props.model.projectPath}`;
  return h(Box, { width: Math.max(1, props.columns), height: 1, justifyContent: 'space-between' },
    h(Text, { color: theme.muted, wrap: 'truncate' }, label),
    props.mode === 'wide' ? h(Text, { color: theme.subtle, wrap: 'truncate' }, props.contextHarness && props.contextHarness !== 'all' ? `${harnessDisplayName(props.contextHarness) ?? props.contextHarness} · Workspace + personal` : 'Across your AI tools') : null);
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
    if (!current) {
      if (cellWidth(word) <= width) current = word;
      else {
        let chunk = '';
        for (const character of word) {
          if (cellWidth(chunk) + cellWidth(character) > width) { result.push(chunk); chunk = ''; }
          chunk += character;
        }
        if (chunk) result.push(chunk);
      }
    } else if (cellWidth(current) + cellWidth(word) + 1 <= width) current += ` ${word}`;
    else { result.push(current); current = ''; if (cellWidth(word) <= width) current = word; else { let chunk = ''; for (const character of word) { if (cellWidth(chunk) + cellWidth(character) > width) { result.push(chunk); chunk = ''; } chunk += character; } if (chunk) result.push(chunk); } }
  }
  if (current) result.push(current);
  return result.length ? result : [''];
}

function cellWidth(value: string): number {
  let width = 0;
  for (const character of value) {
    if (/\p{Mark}|\p{Cf}/u.test(character)) continue;
    const point = character.codePointAt(0) ?? 0;
    width += point >= 0x1100 && (point <= 0x115f || point === 0x2329 || point === 0x232a || (point >= 0x2e80 && point <= 0xa4cf) || (point >= 0xac00 && point <= 0xd7a3) || (point >= 0xf900 && point <= 0xfaff) || (point >= 0xfe10 && point <= 0xfe6f) || (point >= 0xff00 && point <= 0xff60) || (point >= 0x1f300 && point <= 0x1faff) || (point >= 0x20000 && point <= 0x3fffd)) ? 2 : 1;
  }
  return width;
}

function takeCells(value: string, width: number): string {
  let used = 0;
  let result = '';
  for (const character of value) {
    const next = cellWidth(character);
    if (used + next > width) break;
    used += next;
    result += character;
  }
  return result;
}

export function ContextualInspector(props: { title: string; item?: TuiItem | undefined; focused: boolean; advanced?: boolean; unicode: boolean; columns: number; rows: number; offset: number }): ReactElement {
  const width = Math.max(8, props.columns - 6);
  const selectedDetails = props.advanced ? props.item?.advancedDetail ?? props.item?.detail : props.item?.detail;
  const details = (selectedDetails ?? 'Select an item to see its details.')
    .split('\n').flatMap(line => wrapCellLine(line, width));
  const capacity = Math.max(1, props.rows - 6);
  const start = Math.max(0, Math.min(props.offset, Math.max(0, details.length - capacity)));
  const end = Math.min(details.length, start + capacity);
  const children: ReactElement[] = [
    h(Text, { key: 'name', color: theme.subtle, bold: true, wrap: 'truncate' }, `${props.title}${props.advanced ? ' · Advanced' : ''}`),
    ...(props.item ? [
      h(Text, { key: 'item', color: theme.text, bold: true, wrap: 'truncate' }, props.item.title),
      h(Text, { key: 'status', color: toneColor(props.item.tone), wrap: 'truncate' }, props.item.status)
    ] : [])
  ];
  for (let index = start; index < end; index++) children.push(h(Text, { key: `line-${index}`, color: theme.muted, wrap: 'truncate' }, takeCells(details[index]!, width)));
  if (props.item?.advancedDetail) children.push(h(Text, { key: 'advanced-hint', color: theme.accent }, props.advanced ? 'a  Hide advanced details' : 'a  Advanced details'));
  if (details.length > capacity) children.push(h(Text, { key: 'scroll', color: theme.subtle }, `${start + 1}–${end} / ${details.length} · ↑↓ scroll`));
  return h(Box, { flexDirection: 'column', flexGrow: 1, borderStyle: props.unicode ? 'round' : 'classic', borderColor: props.focused ? theme.accent : theme.border, paddingX: 1, paddingY: 0, overflow: 'hidden' }, ...children);
}

export function HomeDashboard(props: { model: TuiDashboardModel; columns: number; rows: number; mode: TuiLayoutMode; unicode: boolean }): ReactElement {
  if (props.mode === 'minimal') {
    const resourceTotal = props.model.resources.length.toLocaleString();
    const ready = props.model.harnesses.filter(row => row.verified).length;
    const reviewCount = props.model.resources.filter(resource => resource.trust === 'Needs review').length;
    return h(Box, { flexDirection: 'column', width: props.columns, height: props.rows, overflow: 'hidden' },
      h(Text, { color: theme.text, bold: true, wrap: 'truncate' }, 'Your AI workspace'),
      h(Text, { color: theme.muted, wrap: 'truncate' }, `${props.model.harnesses.length} AI tools · ${resourceTotal} resources`),
      h(Text, { color: theme.success, wrap: 'truncate' }, `${ready} tools verified`),
      h(Text, { color: reviewCount ? theme.warning : theme.muted, wrap: 'truncate' }, reviewCount ? `${reviewCount.toLocaleString()} resources need review` : 'Your library is up to date'),
      h(Text, { color: theme.subtle, wrap: 'truncate' }, props.model.harnesses.slice(0, 2).map(row => harnessDisplayName(row.id) ?? row.id).join(' · ')),
      h(Text, { color: theme.subtle, wrap: 'truncate' }, `${props.model.resources.length.toLocaleString()} resources in your library`));
  }
  const leftWidth = Math.max(1, Math.floor((props.columns - 1) / 2));
  const rightWidth = Math.max(1, props.columns - 1 - leftWidth);
  const panelRows = Math.max(0, props.rows - 3);
  const topCapacity = Math.max(1, panelRows - 9);
  const visibleTools = props.model.harnesses.slice(0, props.model.harnesses.length > topCapacity ? Math.max(0, topCapacity - 1) : topCapacity);
  const tools = visibleTools.length < props.model.harnesses.length
    ? [...visibleTools, { id: `more-${visibleTools.length}`, remaining: props.model.harnesses.length - visibleTools.length }]
    : visibleTools;
  const kinds = dashboardResourceKindCounts(props.model.resources);
  const reviewCount = props.model.resources.filter(resource => resource.trust === 'Needs review').length;
  const setupCount = props.model.harnesses.filter(row => row.detected && row.connected === false).length;
  const latest = [...props.model.audits, ...props.model.replay]
    .sort((left, right) => right.timestamp.localeCompare(left.timestamp)).slice(0, 3);
  const panel = (title: string, trailing: string, children: ReactElement[], width: number, height: number): ReactElement => h(Box, {
    width, height, flexShrink: 0, flexDirection: 'column', backgroundColor: theme.surface,
    borderStyle: props.unicode ? 'round' : 'classic', borderColor: theme.border,
    paddingX: 1, overflow: 'hidden'
  }, h(Box, { height: 1, flexDirection: 'row', justifyContent: 'space-between' },
    h(Box, { flexGrow: 1, flexShrink: 1, overflow: 'hidden' }, h(Text, { color: theme.text, bold: true, wrap: 'truncate' }, title)),
    trailing ? h(Box, { flexShrink: 0, marginLeft: 1 }, h(Text, { color: theme.accent, bold: true }, trailing)) : null), ...children);
  const toolLines = tools.length
    ? tools.map(row => 'remaining' in row
      ? h(Text, { key: row.id, color: theme.muted, wrap: 'truncate' }, `${row.remaining} more AI tools`)
      : h(Box, { key: row.id, width: '100%', height: 1, flexDirection: 'row', justifyContent: 'space-between' },
        h(Box, { flexGrow: 1, flexShrink: 1, overflow: 'hidden' }, h(Text, { color: theme.text, wrap: 'truncate' }, harnessDisplayName(row.id) ?? row.id)),
        h(Box, { flexShrink: 0 }, h(Text, { color: row.verified ? theme.success : row.connected === false ? theme.warning : theme.muted, wrap: 'truncate' }, harnessStatusLabel(row)))))
    : [h(Text, { key: 'none', color: theme.muted, wrap: 'truncate' }, 'No supported AI tools found yet.')];
  const visibleKinds = kinds.slice(0, kinds.length > topCapacity ? Math.max(0, topCapacity - 1) : topCapacity);
  const resourceLines: ReactElement[] = visibleKinds.map(row => h(Box, { key: row.kind, width: '100%', height: 1, flexDirection: 'row', justifyContent: 'space-between' },
    h(Box, { flexGrow: 1, flexShrink: 1, overflow: 'hidden' }, h(Text, { color: theme.muted, wrap: 'truncate' }, resourceKindLabel(row.kind, true))),
    h(Box, { flexShrink: 0 }, h(Text, { color: theme.text, bold: true }, row.count.toLocaleString()))));
  if (visibleKinds.length < kinds.length) resourceLines.push(h(Text, { key: 'more-kinds', color: theme.muted, wrap: 'truncate' }, `${kinds.length - visibleKinds.length} more resource types`));
  const reviewLines: ReactElement[] = [
    h(Text, { key: 'review', color: reviewCount ? theme.warning : theme.success, wrap: 'truncate' }, reviewCount ? `${reviewCount.toLocaleString()} items need review` : 'Your library is up to date'),
    h(Text, { key: 'setup', color: setupCount ? theme.warning : theme.muted, wrap: 'truncate' }, setupCount ? `${setupCount} AI tools need setup` : `${props.model.harnesses.filter(row => row.verified).length} tools verified`),
    ...(!props.model.nativeDrift.ok ? [h(Text, { key: 'files', color: theme.warning, wrap: 'truncate' }, 'Some setup files changed')] : [])
  ];
  const activityLines: ReactElement[] = latest.map((event, index) => h(Box, { key: `${event.id}-${index}`, height: 1 },
    h(Text, { color: theme.muted, wrap: 'truncate' }, `${activityLabel(event.title)} · ${event.source} · ${event.outcome}`)));
  if (!activityLines.length) activityLines.push(h(Text, { key: 'empty', color: theme.muted, wrap: 'truncate' }, 'Your recent changes will appear here.'));
  if (!resourceLines.length) resourceLines.push(h(Text, { key: 'empty', color: theme.muted, wrap: 'truncate' }, 'Your resources will appear here.'));
  const topHeight = Math.max(toolLines.length, resourceLines.length) + 3;
  const bottomHeight = Math.max(reviewLines.length, activityLines.length) + 3;
  const spare = Math.max(0, panelRows - topHeight - bottomHeight);
  const extra = Math.min(spare, 10);
  const topSize = topHeight + Math.ceil(extra / 2);
  const bottomSize = bottomHeight + Math.floor(extra / 2);
  const panelRow = (left: ReactElement, right: ReactElement): ReactElement => h(Box, { width: props.columns, flexDirection: 'row', columnGap: 1, flexShrink: 0 }, left, right);
  return h(Box, { flexDirection: 'column', width: Math.max(1, props.columns), height: Math.max(1, props.rows), overflow: 'hidden' },
    h(Box, { height: 1, flexDirection: 'row', justifyContent: 'space-between', marginBottom: 1 },
      h(Text, { color: theme.text, bold: true }, 'Your AI workspace'),
      h(Text, { color: theme.subtle, wrap: 'truncate' }, `${props.model.harnesses.length} tools · ${props.model.resources.length.toLocaleString()} resources`)),
    panelRow(
      panel('Your AI tools', String(props.model.harnesses.length), toolLines, leftWidth, topSize),
      panel('Your resources', props.model.resources.length.toLocaleString(), resourceLines, rightWidth, topSize)),
    h(Box, { marginTop: 1 }, panelRow(
      panel('Needs your attention', reviewCount || setupCount ? String(reviewCount + setupCount) : '✓', reviewLines, leftWidth, bottomSize),
      panel('Recent activity', '', activityLines, rightWidth, bottomSize))));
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
  const viewKeys = props.route === 'library' ? 'f Filter  t Type  c AI tool  s Sort  m Manage'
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
