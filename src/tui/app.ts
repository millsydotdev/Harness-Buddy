import { createElement as h, useEffect, useReducer, useState, type ReactElement } from 'react';
import { Box, Text, useApp, useInput, useWindowSize } from 'ink';
import type { TuiDashboardModel } from './model.js';
import { buildTuiDashboardModel } from './model.js';
import { tuiLayoutMode, visibleRange } from './layout.js';
import { fuzzyScore, initialTuiState, reduceTuiState, type RankedMatch, type TuiLibrarySort, type TuiRoute } from './state.js';
import { tuiTheme as theme } from './theme.js';
import { detectTuiTerminalCapabilities } from './terminal.js';
import {
  AppHeader,
  approvedSourceItem,
  ContextualInspector,
  doctorItems,
  ErrorState,
  FloatingDialog,
  goalItems,
  harnessItem,
  HomeEnvironment,
  LoadingState,
  NavigationBar,
  Notification,
  ManagementDialog,
  replayItems,
  resourceItem,
  packCatalogItem,
  filterTuiLibraryItems,
  SearchInput,
  SelectableResourceList,
  ShortcutFooter,
  type TuiItem,
  WorkspaceScope
} from './components.js';
import { searchTuiDiscovery } from './discovery.js';
import { trustSkill } from '../skills.js';
import { approveCapabilityActivation, previewCapabilityWiring, trustCapability, wireCapability, type NativeHarness, type WiringScope } from '../capabilities.js';
import { installApprovedSkill } from '../approved_sources.js';
import { installOnlinePack, previewOnlinePack } from '../packs.js';
import { dataHome } from '../store.js';

export interface TuiAppProps {
  projectPath?: string;
  home?: string;
  model?: TuiDashboardModel;
  initialRoute?: TuiRoute;
}

const routes: TuiRoute[] = ['home', 'harnesses', 'library', 'discover', 'doctor', 'goals', 'replay'];
const actions = [
  { label: 'Open Home', route: 'home' as const },
  { label: 'Inspect harnesses', route: 'harnesses' as const },
  { label: 'Browse resource library', route: 'library' as const },
  { label: 'Discover resources', route: 'discover' as const },
  { label: 'Open configuration health', route: 'doctor' as const },
  { label: 'Review goals and audits', route: 'goals' as const },
  { label: 'Open session replay', route: 'replay' as const },
  { label: 'Refresh local environment', route: 'refresh' as const }
];

type TuiManagementAction =
  | { kind: 'trust-skill'; id: string; sha256: string; label: string }
  | { kind: 'trust-capability'; id: string; sha256: string; label: string }
  | { kind: 'approve-activation'; id: string; sha256: string; label: string }
  | { kind: 'preview-wire'; id: string; harness: NativeHarness; scope: WiringScope; label: string }
  | { kind: 'install-approved-skill'; sourceId: string; candidateId: string; sha256: string; label: string }
  | { kind: 'preview-pack'; source: string; expectedDigest?: string; label: string }
  | { kind: 'install-pack'; source: string; expectedDigest: string; label: string };

export function managementActionsFor(item: TuiItem | undefined, model: TuiDashboardModel | undefined, contextHarness: string): TuiManagementAction[] {
  if (!item) return [];
  if (item.discoveryType === 'approved-skill' && item.sourceId && item.candidateId && item.sha256) {
    return [{ kind: 'install-approved-skill', sourceId: item.sourceId, candidateId: item.candidateId, sha256: item.sha256, label: `Install ${item.title} as untrusted` }];
  }
  if (item.discoveryType === 'signed-pack' && item.source) {
    return [{ kind: 'preview-pack', source: item.source, ...(item.expectedDigest ? { expectedDigest: item.expectedDigest } : {}), label: `Preview ${item.title}` }];
  }
  const resource = model?.resources.find(row => row.id === item.key);
  if (!resource) return [];
  const result: TuiManagementAction[] = [];
  if (resource.kind === 'skill' && resource.trust !== 'Trusted') {
    result.push({ kind: 'trust-skill', id: resource.id, sha256: resource.sha256, label: `Trust ${resource.name} for instruction loading` });
  } else if (resource.kind !== 'skill' && resource.trust !== 'Trusted') {
    result.push({ kind: 'trust-capability', id: resource.id, sha256: resource.sha256, label: `Trust ${resource.name}` });
  } else if (resource.kind !== 'skill' && resource.activation !== 'Approved') {
    result.push({ kind: 'approve-activation', id: resource.id, sha256: resource.sha256, label: `Approve ${resource.name} for activation` });
  } else if (contextHarness !== 'all') {
    const harness = model?.harnesses.find(row => row.id.toLowerCase() === contextHarness);
    const support = harness?.capabilities.find(row => row.kind === resource.kind);
    if (support?.global === 'native') result.push({ kind: 'preview-wire', id: resource.id, harness: contextHarness as NativeHarness, scope: 'global', label: `Preview global wiring to ${contextHarness}` });
    if (support?.project === 'native') result.push({ kind: 'preview-wire', id: resource.id, harness: contextHarness as NativeHarness, scope: 'project', label: `Preview project wiring to ${contextHarness}` });
  }
  return result;
}

function managementConfirmation(action: TuiManagementAction): { title: string; details: string } {
  if (action.kind === 'trust-skill') return { title: action.label, details: `Exact package: ${action.id}\nSHA-256: ${action.sha256}\nThis grants runtime trust and instruction-loading permission for this content hash only. Supporting resources and executable files remain denied.` };
  if (action.kind === 'trust-capability') return { title: action.label, details: `Exact package: ${action.id}\nSHA-256: ${action.sha256}\nThis records runtime trust for the exact content hash. Activation still requires a separate approval.` };
  if (action.kind === 'approve-activation') return { title: action.label, details: `Exact package: ${action.id}\nSHA-256: ${action.sha256}\nThis separately approves native activation of this trusted content. Review its files and permissions before confirming.` };
  if (action.kind === 'install-approved-skill') return { title: action.label, details: `Approved source: ${action.sourceId}\nCandidate: ${action.candidateId}\nSHA-256: ${action.sha256}\nThe exact candidate is added to the private library as runtime-untrusted. This does not grant trust, sync approval, or harness wiring.` };
  if (action.kind === 'install-pack') return { title: action.label, details: `Source: ${action.source}\nReviewed pack digest: ${action.expectedDigest}\nOnly these components are imported. They remain untrusted and are not activated or wired automatically.` };
  if (action.kind === 'preview-wire') return { title: action.label, details: `${action.scope} scope · ${action.harness}\nReview the exact target paths and permissions before applying.` };
  return { title: action.label, details: `Source: ${action.source}\nReview the pack before installation. No trust or wiring is granted.` };
}

function routeTitle(route: TuiRoute): string {
  return route === 'home' ? 'Environment'
    : route === 'harnesses' ? 'Harnesses'
      : route === 'library' ? 'Resource library'
        : route === 'discover' ? 'Discovery'
          : route === 'doctor' ? 'Configuration health'
          : route === 'goals' ? 'Goals & audits' : 'Session replay';
}

function routeItems(route: TuiRoute, model: TuiDashboardModel, unicode: boolean): TuiItem[] {
  if (route === 'home' || route === 'harnesses') return model.harnesses.map(row => harnessItem(row, unicode));
  if (route === 'library') return model.resources.map(resourceItem);
  if (route === 'discover') return [...model.discoverySources.map(approvedSourceItem), ...model.packCatalogs.map(packCatalogItem)];
  if (route === 'doctor') return doctorItems(model);
  if (route === 'goals') return goalItems(model);
  return replayItems(model);
}

interface SearchResult {
  item: TuiItem;
  route: TuiRoute;
  index: number;
}

export function buildTuiSearchIndex(model: TuiDashboardModel, unicode = true): SearchResult[] {
  const result: SearchResult[] = [];
  const add = (route: TuiRoute, items: TuiItem[]): void => items.forEach((item, index) => result.push({ item, route, index }));
  add('harnesses', model.harnesses.map(row => harnessItem(row, unicode)));
  add('library', model.resources.map(resourceItem));
  add('discover', [...model.discoverySources.map(approvedSourceItem), ...model.packCatalogs.map(packCatalogItem)]);
  add('doctor', doctorItems(model));
  add('goals', goalItems(model));
  add('replay', replayItems(model));
  return result;
}

export function rankTuiSearchResults(query: string, results: readonly SearchResult[]): RankedMatch<SearchResult>[] {
  const fieldScore = (field: string): number => field.split(/[^\p{L}\p{N}]+/u).map(word => fuzzyScore(query, word))
    .reduce((best, score) => Math.max(best, score), Number.NEGATIVE_INFINITY);
  const literalFieldScore = (field: string): number => {
    const needle = query.trim().toLocaleLowerCase();
    const normalized = field.toLocaleLowerCase();
    const position = normalized.indexOf(needle);
    return position >= 0 ? 200 - Math.min(position, 100) : Number.NEGATIVE_INFINITY;
  };
  return results.map((item, index) => {
    const title = fieldScore(item.item.title);
    const status = literalFieldScore(item.item.status);
    const subtitle = literalFieldScore(item.item.subtitle);
    const section = literalFieldScore(routeTitle(item.route));
    const score = title > Number.NEGATIVE_INFINITY ? title + 500
      : status > Number.NEGATIVE_INFINITY ? status + 150
        : subtitle > Number.NEGATIVE_INFINITY ? subtitle + 50
          : section > Number.NEGATIVE_INFINITY ? section
            : Number.NEGATIVE_INFINITY;
    return { item, index, score };
  }).filter(row => row.score > Number.NEGATIVE_INFINITY)
    .sort((left, right) => right.score - left.score || left.index - right.index);
}

function DialogContents(props: {
  overlay: 'search' | 'palette';
  query: string;
  results: SearchResult[];
  selected: number;
  columns: number;
  rows: number;
  unicode: boolean;
}): ReturnType<typeof h> {
  const capacity = Math.max(1, Math.min(6, props.rows - 7));
  if (props.overlay === 'search') {
    const matches = rankTuiSearchResults(props.query, props.results);
    const range = visibleRange(matches.length, props.selected, capacity);
    const children: ReactElement[] = [h(SearchInput, { key: 'input', query: props.query, unicode: props.unicode })];
    if (!matches.length) children.push(h(Text, { key: 'empty', color: theme.muted, wrap: 'truncate' }, props.query ? 'No matching resources' : 'Type to search harnesses, skills, health, goals and activity'));
    for (let index = range.start; index < range.end; index++) {
      const result = matches[index]!.item;
      const active = index === props.selected;
      children.push(h(Box, { key: `${result.route}:${result.item.key}`, height: 1, flexDirection: 'row', justifyContent: 'space-between', backgroundColor: active ? theme.accentSurface : undefined },
        h(Text, { color: active ? theme.text : theme.muted, bold: active, wrap: 'truncate' }, `${active ? props.unicode ? '›' : '>' : ' '} ${result.item.title}`),
        h(Text, { color: theme.subtle, wrap: 'truncate' }, routeTitle(result.route))));
    }
    return h(FloatingDialog, { title: 'Search workspace', hint: '↑↓ move   Enter inspect   Esc close', columns: props.columns, rows: props.rows, unicode: props.unicode, children });
  }
  const children = actions.map((action, index) => h(Box, { key: action.label, height: 1, backgroundColor: index === props.selected ? theme.accentSurface : undefined },
    h(Text, { color: index === props.selected ? theme.text : theme.muted, bold: index === props.selected, wrap: 'truncate' }, `${index === props.selected ? props.unicode ? '›' : '>' : ' '} ${action.label}`)));
  return h(FloatingDialog, { title: 'Actions', hint: '↑↓ move   Enter run   Esc close', columns: props.columns, rows: props.rows, unicode: props.unicode, children });
}

function statusSummary(model: TuiDashboardModel, columns: number): string {
  const detected = model.harnesses.filter(row => row.detected).length;
  const routePresent = model.harnesses.filter(row => row.connected === true).length;
  const verified = model.harnesses.filter(row => row.verified).length;
  const skills = model.skills.filter(skill => skill.runtimeTrust === 'trusted').length;
  if (columns < 68) return `${detected} detected · ${verified} verified`;
  if (columns < 140) return `${detected} detected · ${routePresent} routes · ${verified} verified`;
  return `${detected} detected   ·   ${routePresent} routes present   ·   ${verified} verified routes   ·   ${skills} trusted skills`;
}

function eraseLastCodePoint(value: string): string {
  return Array.from(value).slice(0, -1).join('');
}

function isControlLetter(input: string, control: boolean, letter: string): boolean {
  return control && (input.toLocaleLowerCase() === letter || input === String.fromCharCode(letter.charCodeAt(0) - 96));
}

export function TuiApp(props: TuiAppProps): ReturnType<typeof h> {
  const { columns, rows } = useWindowSize();
  const mode = tuiLayoutMode({ columns, rows });
  const capabilities = detectTuiTerminalCapabilities({ columns, rows });
  const { exit } = useApp();
  const [state, dispatch] = useReducer(reduceTuiState, props.initialRoute ?? 'home', route => ({ ...initialTuiState, route }));
  const [model, setModel] = useState<TuiDashboardModel | undefined>(() => props.model);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [discoveryItems, setDiscoveryItems] = useState<TuiItem[]>([]);
  const [discoveryLoading, setDiscoveryLoading] = useState(false);
  const [discoveryError, setDiscoveryError] = useState<string | undefined>();
  const [discoverySearchedSources, setDiscoverySearchedSources] = useState(0);
  const [managementOpen, setManagementOpen] = useState(false);
  const [managementIndex, setManagementIndex] = useState(0);
  const [managementBusy, setManagementBusy] = useState(false);
  const [pendingManagement, setPendingManagement] = useState<{ action: TuiManagementAction; title: string; details: string; expectedPreview?: string } | undefined>();

  useEffect(() => {
    if (props.model && refreshNonce === 0) {
      setModel(props.model);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      try {
        const next = buildTuiDashboardModel(props);
        if (!cancelled) {
          setModel(next);
          if (refreshNonce > 0) dispatch({ type: 'notice', notice: 'Environment refreshed' });
        }
      } catch (error) {
        if (!cancelled) setModel({
          version: 'unknown', buildId: 'unknown', projectPath: props.projectPath ?? process.cwd(), scope: 'Project + global',
          harnesses: [], skills: [], capabilities: [], resources: [], discoverySources: [], packCatalogs: [], goals: [], audits: [], replay: [], capabilityCount: 0, policyProfile: 'Unknown',
          nativeDrift: { ok: false, checkedFiles: 0, driftedCount: 0, missingCount: 0 },
          error: error instanceof Error ? error.message : 'Unable to read the current environment.'
        });
      }
    }, 10);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [props.model, props.projectPath, props.home, refreshNonce]);

  useEffect(() => {
    const query = state.discoveryQuery.trim();
    if (state.route !== 'discover' || !query) {
      setDiscoveryLoading(false);
      setDiscoveryError(undefined);
      setDiscoveryItems([]);
      setDiscoverySearchedSources(0);
      return;
    }
    let cancelled = false;
    setDiscoveryLoading(true);
    const timer = setTimeout(() => {
      void searchTuiDiscovery(query, props.home).then(result => {
        if (cancelled) return;
        setDiscoveryItems(result.items);
        setDiscoveryError(result.error);
        setDiscoverySearchedSources(result.searchedSources);
        setDiscoveryLoading(false);
      }).catch(error => {
        if (cancelled) return;
        setDiscoveryError(error instanceof Error ? error.message : 'Discovery search failed.');
        setDiscoveryItems([]);
        setDiscoveryLoading(false);
      });
    }, 400);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [state.route, state.discoveryQuery, props.home]);

  useEffect(() => {
    if (!state.notice) return;
    const timer = setTimeout(() => dispatch({ type: 'notice' }), 2200);
    return () => clearTimeout(timer);
  }, [state.notice]);

  const items = model ? routeItems(state.route, model, capabilities.unicode) : [];
  const libraryItems = filterTuiLibraryItems(items, { query: state.libraryQuery, kind: state.libraryKind, harness: state.libraryHarness, sort: state.librarySort });
  const discoveredItems = state.discoveryQuery.trim()
    ? discoveryLoading ? [{ key: 'discovery-loading', title: 'Searching approved sources', status: 'In progress', subtitle: 'Search runs only against registered sources and verified catalogues', detail: '', tone: 'muted' as const }]
      : [...discoveryItems, ...(discoveryError ? [{ key: 'discovery-error', title: 'Some search results are unavailable', status: 'Partial results', subtitle: 'Other returned results remain inspectable', detail: discoveryError, tone: 'warning' as const }] : [])]
    : items;
  const contentItems = state.route === 'home' ? (model?.harnesses ?? []).map(row => harnessItem(row, capabilities.unicode))
    : state.route === 'library' ? libraryItems
      : state.route === 'discover' ? discoveredItems : items;
  const searchResults = model ? buildTuiSearchIndex(model, capabilities.unicode) : [];
  const rankedSearch = rankTuiSearchResults(state.query, searchResults);
  const total = state.overlay === 'palette' ? actions.length : rankedSearch.length;
  const currentIndex = Math.min(state.selected, Math.max(0, contentItems.length - 1));
  const current = contentItems[currentIndex];
  const managementActions = managementActionsFor(current, model, state.contextHarness);

  const refresh = (): void => {
    setModel(undefined);
    setRefreshNonce(value => value + 1);
    dispatch({ type: 'notice' });
  };

  const previewSignature = (preview: ReturnType<typeof previewCapabilityWiring>): string => JSON.stringify({
    target: preview.target, destinations: preview.destinations, permissions: preview.permissions,
    health: preview.health
  });

  const chooseManagementAction = async (action: TuiManagementAction): Promise<void> => {
    setManagementBusy(true);
    try {
      if (action.kind === 'preview-wire') {
        const baseDir = action.scope === 'project' ? props.projectPath ?? process.cwd() : process.env.HOME ?? process.cwd();
        const preview = previewCapabilityWiring(action.id, action.harness, baseDir, props.home ?? dataHome(), action.scope);
        if (!preview.health.ok) throw new Error(`Configuration health rejected this operation: ${preview.health.checks.filter(check => !check.passed).map(check => `${check.check}: ${check.detail}`).join('; ')}`);
        const details = [
          `Exact resource: ${action.id}`,
          `Harness: ${action.harness} · ${action.scope} scope`,
          `Target: ${preview.target}`,
          `Writes: ${preview.destinations.map(destination => `${destination.path} (${destination.existed ? 'replace' : 'create'}, ${destination.bytes} bytes)`).join(' · ')}`,
          `Permissions: ${preview.permissions.join(', ')}`,
          `Configuration health: ${preview.health.ok ? 'passed' : 'failed'}`
        ].join('\n');
        setPendingManagement({ action, title: action.label, details, expectedPreview: previewSignature(preview) });
      } else if (action.kind === 'preview-pack') {
        const preview = await previewOnlinePack(action.source, { home: props.home ?? dataHome() });
        if (action.expectedDigest && preview.packDigest !== action.expectedDigest) throw new Error('The pack content does not match the signed catalogue digest; installation is blocked.');
        const byKind = Object.entries(preview.byKind).map(([kind, count]) => `${kind} ${count}`).join(' · ');
        const components = preview.components.slice(0, 10).map(component => `${component.kind} · ${component.name} · ${component.sha256.slice(0, 12)}`).join('\n');
        setPendingManagement({
          action: { kind: 'install-pack', source: action.source, expectedDigest: preview.packDigest, label: `Install reviewed pack ${preview.packName}` },
          title: `Install reviewed pack ${preview.packName}`,
          details: `Pack: ${preview.packName} · ${preview.sourceType}\nComponents: ${preview.componentCount}${byKind ? ` · ${byKind}` : ''}\nDigest: ${preview.packDigest}${preview.signature ? `\nSignature: ${preview.signature.verified ? 'verified' : 'not verified'} · ${preview.signature.reason}` : ''}\nAutomatic trust: ${preview.automaticTrust ? 'yes' : 'no'} · automatic wiring: ${preview.automaticWiring ? 'yes' : 'no'}\n${components}${preview.components.length > 10 ? `\n… ${preview.components.length - 10} more components` : ''}\nInstall creates untrusted records only; later review and activation remain separate.`,
        });
      } else {
        setPendingManagement({ action, ...managementConfirmation(action) });
      }
      setManagementOpen(false);
    } catch (error) {
      dispatch({ type: 'notice', notice: error instanceof Error ? error.message : 'The operation could not be previewed.' });
    } finally {
      setManagementBusy(false);
    }
  };

  const confirmManagementAction = async (): Promise<void> => {
    if (!pendingManagement || managementBusy) return;
    const { action } = pendingManagement;
    setManagementBusy(true);
    try {
      let notice = 'Operation complete';
      if (action.kind === 'trust-skill') { trustSkill(action.id, props.home); notice = `Trusted ${action.label.replace(/^Trust /, '')} for instruction loading`; }
      else if (action.kind === 'trust-capability') { trustCapability(action.id, props.home); notice = 'Exact content hash trusted'; }
      else if (action.kind === 'approve-activation') { approveCapabilityActivation(action.id, props.home); notice = 'Activation approved for exact content hash'; }
      else if (action.kind === 'install-approved-skill') {
        const installed = await installApprovedSkill(action.sourceId, action.candidateId, props.home);
        if (installed.sha256 !== action.sha256) throw new Error(`Installed candidate hash differed from the reviewed result (${installed.sha256.slice(0, 16)}). The package remains untrusted; inspect library state before any further action.`);
        notice = `${installed.name} installed as runtime-untrusted`;
      } else if (action.kind === 'install-pack') {
        const installed = await installOnlinePack(action.source, { home: props.home ?? dataHome(), expectedDigest: action.expectedDigest });
        notice = `${installed.packName} installed · ${installed.components.length} components remain untrusted`;
      } else if (action.kind === 'preview-wire') {
        const baseDir = action.scope === 'project' ? props.projectPath ?? process.cwd() : process.env.HOME ?? process.cwd();
        const fresh = previewCapabilityWiring(action.id, action.harness, baseDir, props.home ?? dataHome(), action.scope);
        if (previewSignature(fresh) !== pendingManagement.expectedPreview) throw new Error('The target configuration changed since preview. Reopen the action and review a fresh preview.');
        wireCapability(action.id, action.harness, baseDir, props.home, action.scope);
        notice = `Wired to ${action.harness} · ${action.scope}`;
      }
      setPendingManagement(undefined);
      refresh();
      dispatch({ type: 'notice', notice });
    } catch (error) {
      setPendingManagement(undefined);
      refresh();
      dispatch({ type: 'notice', notice: error instanceof Error ? error.message : 'The operation failed.' });
    } finally {
      setManagementBusy(false);
    }
  };

  useInput((input, key) => {
    if (pendingManagement) {
      if (key.escape || input.toLowerCase() === 'n') { setPendingManagement(undefined); return; }
      if (input.toLowerCase() === 'y') { void confirmManagementAction(); return; }
      return;
    }
    if (managementOpen) {
      if (key.escape) { setManagementOpen(false); return; }
      if (key.upArrow) { setManagementIndex(value => managementActions.length ? (value - 1 + managementActions.length) % managementActions.length : 0); return; }
      if (key.downArrow) { setManagementIndex(value => managementActions.length ? (value + 1) % managementActions.length : 0); return; }
      if (key.return && managementActions[managementIndex]) { void chooseManagementAction(managementActions[managementIndex]!); return; }
      return;
    }
    if (state.overlay) {
      if (key.escape) { dispatch({ type: 'overlay', overlay: null }); return; }
      if (state.overlay === 'palette') {
        if (key.upArrow) { dispatch({ type: 'palette-move', delta: -1, total: actions.length }); return; }
        if (key.downArrow) { dispatch({ type: 'palette-move', delta: 1, total: actions.length }); return; }
        if (key.return) {
          const action = actions[state.paletteSelection];
          if (action?.route === 'refresh') { refresh(); dispatch({ type: 'overlay', overlay: null }); }
          else if (action) dispatch({ type: 'route', route: action.route });
          return;
        }
        return;
      }
      if (key.backspace || key.delete) { dispatch({ type: 'query', query: eraseLastCodePoint(state.query) }); return; }
      if (key.upArrow) { dispatch({ type: 'palette-move', delta: -1, total }); return; }
      if (key.downArrow) { dispatch({ type: 'palette-move', delta: 1, total }); return; }
      if (key.pageUp) { dispatch({ type: 'palette-move', delta: -5, total }); return; }
      if (key.pageDown) { dispatch({ type: 'palette-move', delta: 5, total }); return; }
      if (key.return) {
        const picked = rankedSearch[state.paletteSelection]?.item;
        if (picked) {
          if (picked.route === 'library') dispatch({ type: 'reset-library-filters' });
          if (picked.route === 'discover') dispatch({ type: 'discovery-query', query: '' });
          dispatch({ type: 'route', route: picked.route });
          const targetItems = model ? routeItems(picked.route, model, capabilities.unicode) : [];
          const targetIndex = targetItems.findIndex(item => item.key === picked.item.key);
          dispatch({ type: 'select', index: Math.max(0, targetIndex) });
          dispatch({ type: 'focus', focus: 'inspector' });
          if (picked.route === 'harnesses' && picked.item.kind === 'harness') dispatch({ type: 'context-harness', harness: picked.item.title.toLowerCase() });
        }
        return;
      }
      if (!key.ctrl && !key.meta && input && !key.tab) dispatch({ type: 'query', query: `${state.query}${input}` });
      return;
    }

    if (state.route === 'discover' && state.focus !== 'navigation') {
      if (key.backspace || key.delete) { dispatch({ type: 'discovery-query', query: eraseLastCodePoint(state.discoveryQuery) }); return; }
      if (input === '/') { dispatch({ type: 'overlay', overlay: 'search' }); return; }
      if (key.escape) {
        if (state.discoveryQuery) dispatch({ type: 'discovery-query', query: '' });
        else dispatch({ type: 'route', route: 'home' });
        return;
      }
      if (key.return) { dispatch({ type: 'focus', focus: state.focus === 'inspector' ? 'list' : 'inspector' }); return; }
      if (!key.ctrl && !key.meta && input && !key.tab && !key.upArrow && !key.downArrow) {
        dispatch({ type: 'discovery-query', query: `${state.discoveryQuery}${input}` });
        return;
      }
    }

    if (state.route === 'library' && state.libraryFiltering) {
      if (key.escape) { dispatch({ type: 'library-filtering', filtering: false }); dispatch({ type: 'library-query', query: '' }); return; }
      if (key.backspace || key.delete) { dispatch({ type: 'library-query', query: eraseLastCodePoint(state.libraryQuery) }); return; }
      if (key.return) { dispatch({ type: 'library-filtering', filtering: false }); dispatch({ type: 'focus', focus: 'list' }); return; }
      if (!key.ctrl && !key.meta && input && !key.tab && !key.upArrow && !key.downArrow) {
        dispatch({ type: 'library-query', query: `${state.libraryQuery}${input}` });
        return;
      }
    }

    if (isControlLetter(input, key.ctrl, 'c') || input === 'q' || input === 'Q') { exit(); return; }
    if (isControlLetter(input, key.ctrl, 'p')) { dispatch({ type: 'overlay', overlay: 'palette' }); return; }
    if (input === '/') { dispatch({ type: 'overlay', overlay: 'search' }); return; }
    if (input === 'r' || input === 'R') { refresh(); return; }
    if (/^[1-7]$/.test(input)) { dispatch({ type: 'route', route: routes[Number(input) - 1]! }); return; }
    if (state.route === 'library') {
      if (input === 'm' || input === 'M') { setManagementIndex(0); setManagementOpen(true); return; }
      if (input === 'f' || input === 'F') { dispatch({ type: 'library-filtering', filtering: true }); dispatch({ type: 'focus', focus: 'list' }); return; }
      if (input === 't' || input === 'T') {
        const kinds = ['all', ...new Set(model?.resources.map(resource => resource.kind) ?? [])];
        const index = kinds.indexOf(state.libraryKind);
        dispatch({ type: 'library-kind', kind: kinds[(index + 1) % kinds.length]! });
        return;
      }
      if (input === 'c' || input === 'C') {
        const harnesses = ['all', ...(model?.harnesses.map(row => row.id.toLowerCase()) ?? [])];
        const index = harnesses.indexOf(state.libraryHarness);
        dispatch({ type: 'library-harness', harness: harnesses[(index + 1) % harnesses.length]! });
        return;
      }
      if (input === 's' || input === 'S') {
        const sorts: TuiLibrarySort[] = ['name', 'kind', 'recent'];
        dispatch({ type: 'library-sort', sort: sorts[(sorts.indexOf(state.librarySort) + 1) % sorts.length]! });
        return;
      }
    }
    if (state.route === 'harnesses' && (input === 'c' || input === 'C')) {
      dispatch({ type: 'context-harness', harness: current?.kind === 'harness' ? current.title.toLowerCase() : 'all' });
      return;
    }
    if (state.route === 'discover' && (input === 'm' || input === 'M')) {
      setManagementIndex(0);
      setManagementOpen(true);
      return;
    }
    if (key.tab) {
      const sequence = ['navigation', 'list', 'inspector'] as const;
      const index = sequence.indexOf(state.focus);
      dispatch({ type: 'focus', focus: sequence[(index + (key.shift ? sequence.length - 1 : 1)) % sequence.length]! });
      return;
    }
    if (key.leftArrow || key.rightArrow) {
      const index = routes.indexOf(state.route);
      const offset = key.leftArrow ? -1 : 1;
      dispatch({ type: 'route', route: routes[(index + offset + routes.length) % routes.length]! });
      return;
    }
    if (key.home) { if (state.focus === 'inspector') dispatch({ type: 'inspector-scroll', delta: -100_000 }); else dispatch({ type: 'select', index: 0 }); return; }
    if (key.end) { if (state.focus === 'inspector') dispatch({ type: 'inspector-scroll', delta: 100_000 }); else dispatch({ type: 'select', index: contentItems.length - 1 }); return; }
    if (key.pageUp || key.pageDown) {
      if (state.focus === 'inspector') { dispatch({ type: 'inspector-scroll', delta: key.pageUp ? -10 : 10 }); return; }
      const step = Math.max(1, Math.floor((rows - 9) / (mode === 'wide' ? 2 : 1)) - 1);
      dispatch({ type: 'move', delta: key.pageUp ? -step : step, total: contentItems.length });
      return;
    }
    if (key.upArrow || input === 'k') {
      if (state.focus === 'inspector') { dispatch({ type: 'inspector-scroll', delta: -1 }); return; }
      if (state.focus === 'navigation') {
        const index = routes.indexOf(state.route);
        dispatch({ type: 'route', route: routes[(index - 1 + routes.length) % routes.length]! });
      } else dispatch({ type: 'move', delta: -1, total: contentItems.length });
      return;
    }
    if (key.downArrow || input === 'j') {
      if (state.focus === 'inspector') { dispatch({ type: 'inspector-scroll', delta: 1 }); return; }
      if (state.focus === 'navigation') {
        const index = routes.indexOf(state.route);
        dispatch({ type: 'route', route: routes[(index + 1) % routes.length]! });
      } else dispatch({ type: 'move', delta: 1, total: contentItems.length });
      return;
    }
    if (key.return) {
      if (state.route === 'harnesses' && current?.kind === 'harness') dispatch({ type: 'context-harness', harness: current.title.toLowerCase() });
      dispatch({ type: 'focus', focus: state.focus === 'inspector' ? 'list' : 'inspector' });
    }
  });

  const listRows = Math.max(1, rows - (mode === 'minimal' ? 5 : 9));
  const inspectorColumns = Math.max(30, Math.floor(Math.max(1, columns - 2) * 0.38));
  const summary = model ? state.route === 'discover'
    ? `${model.discoverySources.length} approved sources · ${model.packCatalogs.length} signed catalogues${state.discoveryQuery ? ` · ${discoverySearchedSources} searched` : ''}`
    : statusSummary(model, columns) : 'Discovering local integrations';

  return h(Box, { width: Math.max(1, columns), height: Math.max(1, rows), flexDirection: 'column', backgroundColor: theme.background, paddingX: columns > 4 ? 1 : 0, overflow: 'hidden' },
    h(AppHeader, { ...(model ? { model } : {}), columns: Math.max(1, columns - 2), unicode: capabilities.unicode }),
    h(NavigationBar, { route: state.route, focus: state.focus, mode, columns: Math.max(1, columns - 2), unicode: capabilities.unicode }),
    model && mode !== 'minimal' ? h(WorkspaceScope, { model, columns: Math.max(1, columns - 2), mode, contextHarness: state.contextHarness }) : null,
    h(Box, { height: 1, flexDirection: 'row', justifyContent: 'space-between', marginTop: mode === 'minimal' ? 0 : 1 },
      h(Text, { color: theme.text, bold: true, wrap: 'truncate' }, state.route === 'home' ? columns < 120 ? 'Environment' : 'Development environment' : routeTitle(state.route)),
      h(Text, { color: theme.muted, wrap: 'truncate' }, summary)),
    !model || model.error
      ? h(Box, { flexGrow: 1, height: listRows, marginTop: 1, justifyContent: 'center', alignItems: 'center' }, model?.error ? h(ErrorState) : h(LoadingState))
      : h(Box, { flexDirection: mode === 'wide' ? 'row' : 'column', flexGrow: 1, height: listRows, marginTop: 1, overflow: 'hidden' },
      mode === 'wide' || state.focus !== 'inspector'
        ? h(SelectableResourceList, {
          title: state.route === 'home' || state.route === 'harnesses' ? `Harnesses · ${model?.harnesses.length ?? 0}` : state.route === 'library' ? `Resources · ${libraryItems.length} / ${model?.resources.length ?? 0}` : state.route === 'discover' ? `Discovery · ${discoveredItems.length} results` : state.route === 'doctor' ? 'Health checks' : state.route === 'goals' ? 'Goals and recent audits' : 'Session events',
          items: contentItems,
          selected: currentIndex,
          mode,
          rows: listRows,
          focused: state.focus === 'list',
          unicode: capabilities.unicode,
          ...(state.route === 'library'
            ? { subheading: `${state.libraryKind} · ${state.libraryHarness} · ${state.librarySort}${state.libraryFiltering ? ` · filter: ${state.libraryQuery}_` : state.libraryQuery ? ` · ${state.libraryQuery}` : ''}` }
            : state.route === 'discover'
              ? { subheading: state.discoveryQuery ? `Search: ${state.discoveryQuery}${discoveryLoading ? ' · searching…' : ''}` : 'Type a query to search registered sources and locally verified pack catalogues.' }
              : {}),
          emptyMessage: state.route === 'home' || state.route === 'harnesses' ? 'No harnesses detected here.'
            : state.route === 'library' ? 'No resources match these filters.'
              : state.route === 'discover' ? model?.discoveryError ?? 'No matches. Search only checks registered sources and signed catalogues.'
              : state.route === 'goals' ? 'No goals or audit events recorded.'
                : state.route === 'replay' ? 'No replay events recorded.' : 'No health checks available.'
        })
        : null,
      state.route === 'home' && model
        ? mode === 'wide'
          ? h(Box, { width: inspectorColumns, flexShrink: 0, marginLeft: 1, flexDirection: 'column', overflow: 'hidden' },
            h(ContextualInspector, { title: 'Selected harness', item: current, focused: state.focus === 'inspector', unicode: capabilities.unicode, columns: inspectorColumns, rows: Math.max(8, Math.floor(listRows * 0.68)), offset: state.inspectorOffset }),
            h(Box, { marginTop: 1 }, h(HomeEnvironment, { model, compact: columns < 120 || rows < 32 })))
          : state.focus === 'inspector'
            ? h(ContextualInspector, { title: 'Selected harness', item: current, focused: true, unicode: capabilities.unicode, columns: Math.max(1, columns - 2), rows: listRows, offset: state.inspectorOffset })
            : null
        : mode === 'wide' || state.focus === 'inspector'
          ? h(Box, { width: mode === 'wide' ? inspectorColumns : '100%', flexShrink: 0, marginLeft: mode === 'wide' ? 1 : 0 }, h(ContextualInspector, { title: state.contextHarness === 'all' ? 'Inspector' : `Inspector · ${state.contextHarness}`, item: current, focused: state.focus === 'inspector', unicode: capabilities.unicode, columns: inspectorColumns, rows: listRows, offset: state.inspectorOffset }))
          : null),
    h(Box, { height: 1, marginTop: mode === 'minimal' ? 0 : 1 }, h(Notification, { message: state.notice })),
    h(ShortcutFooter, { columns: Math.max(1, columns - 2), mode, unicode: capabilities.unicode, focus: state.focus, route: state.route, ...(state.notice ? { notice: state.notice } : {}) }),
    state.overlay ? h(DialogContents, { overlay: state.overlay, query: state.query, results: searchResults, selected: state.paletteSelection, columns, rows, unicode: capabilities.unicode }) : null,
    managementOpen ? h(ManagementDialog, {
      title: 'Contextual management',
      hint: '↑↓ choose   Enter review   Esc close',
      options: managementActions.map(action => ({ label: action.label, detail: action.kind === 'preview-wire' ? `${action.harness} · ${action.scope}` : action.kind === 'install-approved-skill' ? `SHA ${action.sha256.slice(0, 12)}` : action.kind === 'install-pack' || action.kind === 'preview-pack' ? 'Review before install' : 'Explicit confirmation required' })),
      selected: managementIndex,
      ...(managementActions.length ? {} : { details: 'No management operation is supported for this selection and current harness context.' }),
      busy: managementBusy, columns, rows, unicode: capabilities.unicode
    }) : null,
    pendingManagement ? h(ManagementDialog, {
      title: pendingManagement.title,
      hint: managementBusy ? 'Working…' : 'y Confirm   n / Esc Cancel',
      details: pendingManagement.details,
      busy: managementBusy, columns, rows, unicode: capabilities.unicode
    }) : null);
}
