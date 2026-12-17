import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToString } from 'ink';
import { tuiLayoutMode, visibleRange } from './tui/layout.js';
import { detectTuiTerminalCapabilities } from './tui/terminal.js';
import { fuzzyMatch, fuzzyScore, rankedFuzzyMatches, initialTuiState, reduceTuiState } from './tui/state.js';
import { buildTuiSearchIndex, managementActionsFor, rankTuiSearchResults, TuiApp } from './tui/app.js';
import { HomeDashboard, SelectableResourceList, dashboardResourceKindCounts, filterTuiLibraryItems } from './tui/components.js';
import type { TuiDashboardModel } from './tui/model.js';
import { harnessStatusLabel, isUserFacingHarness } from './tui/model.js';

const fixture: TuiDashboardModel = {
  version: '1.0.0',
  buildId: 'test-build-1234567890',
  projectPath: '/tmp/project',
  scope: 'Project + global',
  harnesses: [
    { id: 'Codex', installed: true, detected: true, connected: null, mcpConfigured: true, verified: false, mechanism: 'MCP', configurationLocations: [], projectConfigurationLocations: [], capabilities: [{ kind: 'skill', global: 'native', project: 'native', evidence: 'official-contract' }, { kind: 'rule', global: 'native', project: 'native', evidence: 'official-contract' }], resources: [] },
    { id: 'Claude Code', installed: true, detected: true, connected: true, mcpConfigured: null, verified: true, mechanism: 'Hooks', configurationLocations: [], projectConfigurationLocations: [], capabilities: [], resources: [] }
  ],
  skills: [{ id: 'skill-1', name: 'test-skill', runtimeTrust: 'trusted', description: 'Synthetic test fixture', sha256: 'a'.repeat(64) }],
  capabilities: [{ id: 'rule-1', name: 'safe-edits', kind: 'rule', trusted: true, activationApproved: false, description: 'Synthetic capability fixture', availableHarnesses: ['codex'] }],
  resources: [
    { id: 'skill-1', name: 'test-skill', kind: 'skill', description: 'Synthetic test fixture', version: '1.2.0', provenance: 'npm:fixture', compatibleHarnesses: ['codex'], supportByHarness: { codex: 'native', claude: 'unsupported' }, scope: 'Global', trust: 'Trusted', activation: 'Instruction loading only', permissions: ['instructionLoading: allowed'], fileCount: 2, sha256: 'a'.repeat(64), installedAt: '2026-12-12T00:00:00Z' },
    { id: 'rule-1', name: 'safe-edits', kind: 'rule', description: 'Synthetic capability fixture', version: null, provenance: 'local', compatibleHarnesses: ['codex'], supportByHarness: { codex: 'native' }, scope: 'Project', trust: 'Trusted', activation: 'Not approved', permissions: ['prompt-scope'], fileCount: 1, sha256: 'b'.repeat(64), installedAt: '2026-12-13T00:00:00Z' },
    ...['agent', 'mcp', 'plugin', 'command', 'workflow', 'hook', 'prompt-command'].map((kind, index) => ({
      id: `${kind}-1`, name: `fixture-${kind}`, kind, description: 'Synthetic capability fixture', version: null, provenance: 'local', compatibleHarnesses: ['codex'], supportByHarness: { codex: 'native' }, scope: 'Private library', trust: 'Needs review', activation: 'Not approved', permissions: [], fileCount: 1, sha256: String(index).repeat(64), installedAt: '2026-12-13T00:00:00Z'
    }))
  ],
  discoverySources: [{ id: 'source-1', label: 'team skills', type: 'git', configRevision: 1 }],
  packCatalogs: [{ id: 'catalog-1', name: 'Team packs', publisher: 'Team', keyId: 'key-1', entryCount: 4, signedAt: '2026-12-13T00:00:00Z' }],
  goals: [{ id: 'goal-1', title: 'Test goal', status: 'active', description: 'Preserved goal view fixture', requiredChecks: ['tests'] }],
  audits: [],
  replay: [{ id: 'replay-1', timestamp: '2026-12-13T00:00:00Z', source: 'hook', title: 'prompt-hook', outcome: 'ok', detail: 'Synthetic replay fixture' }],
  capabilityCount: 1,
  policyProfile: 'balanced',
  nativeDrift: { ok: true, checkedFiles: 3, driftedCount: 0, missingCount: 0 }
};

test('TUI state keeps routes, selection and overlays bounded', () => {
  let state = reduceTuiState(initialTuiState, { type: 'move', delta: -1, total: 2 });
  assert.equal(state.selected, 0);
  state = reduceTuiState(state, { type: 'move', delta: 1, total: 2 });
  assert.equal(state.selected, 1);
  state = reduceTuiState(state, { type: 'route', route: 'library' });
  assert.equal(state.selected, 0);
  assert.equal(state.route, 'library');
  state = reduceTuiState(state, { type: 'overlay', overlay: 'search' });
  state = reduceTuiState(state, { type: 'palette-move', delta: -1, total: 3 });
  assert.equal(state.paletteSelection, 2);
  state = reduceTuiState(state, { type: 'query', query: 'tst' });
  assert.equal(state.paletteSelection, 0);
});

test('fuzzy search matches ordered characters and rejects missing characters', () => {
  assert.equal(fuzzyMatch('cde', 'Claude Code'), true);
  assert.equal(fuzzyMatch('gem', 'Gemini CLI'), true);
  assert.equal(fuzzyMatch('xyz', 'Codex'), false);
  assert.equal(fuzzyMatch('  ', 'anything'), true);
  assert.ok(fuzzyScore('cod', 'Codex') > fuzzyScore('cod', 'Claude Code'));
  assert.deepEqual(rankedFuzzyMatches('cod', ['Claude Code', 'Codex'], value => value).map(row => row.item), ['Codex', 'Claude Code']);
});

test('global search indexes each existing view and preserves its destination', () => {
  const index = buildTuiSearchIndex(fixture);
  assert.equal(index.find(row => row.item.key === 'Codex')?.route, 'harnesses');
  assert.equal(index.find(row => row.item.key === 'skill-1')?.route, 'library');
  assert.equal(index.find(row => row.item.key === 'rule-1')?.route, 'library');
  assert.equal(index.find(row => row.item.key === 'policy')?.route, 'doctor');
  assert.equal(index.find(row => row.item.key === 'goal:goal-1')?.route, 'goals');
  assert.equal(index.find(row => row.item.key === 'replay-1')?.route, 'replay');
  assert.equal(index.find(row => row.item.key === 'catalog:catalog-1')?.route, 'discover');
  const matches = rankTuiSearchResults('cod', index).map(row => row.item.item.title);
  assert.deepEqual(matches, ['Codex', 'Claude Code', 'fixture-command', 'fixture-prompt-command']);
});

test('layout and virtualized list ranges adapt to terminal dimensions', () => {
  assert.equal(tuiLayoutMode({ columns: 160, rows: 50 }), 'wide');
  assert.equal(tuiLayoutMode({ columns: 120, rows: 40 }), 'wide');
  assert.equal(tuiLayoutMode({ columns: 100, rows: 30 }), 'wide');
  assert.equal(tuiLayoutMode({ columns: 80, rows: 24 }), 'compact');
  assert.equal(tuiLayoutMode({ columns: 62, rows: 18 }), 'minimal');
  assert.deepEqual(visibleRange(100, 50, 10), { start: 45, end: 55 });
  assert.deepEqual(visibleRange(2, 9, 10), { start: 0, end: 2 });
  assert.deepEqual(visibleRange(10, 3, 0), { start: 0, end: 0 });
});

test('resource library filters and sorts a 10,000 item catalogue', () => {
  const large = Array.from({ length: 10_000 }, (_, index) => ({
    key: `resource-${index}`, title: `Resource ${String(index).padStart(5, '0')}`,
    status: 'Trusted', subtitle: index % 4 ? 'skill · global' : 'mcp · project', detail: '',
    kind: index % 4 ? 'skill' : 'mcp', compatibleHarnesses: index % 2 ? ['codex'] : ['claude'],
    sortKey: new Date(Date.UTC(2026, 0, 1 + index % 28)).toISOString()
  }));
  const filtered = filterTuiLibraryItems(large, { query: 'Resource 0001', kind: 'skill', harness: 'codex', sort: 'name' });
  assert.ok(filtered.length > 0 && filtered.length < 100);
  assert.ok(filtered.every(item => item.kind === 'skill' && item.compatibleHarnesses?.includes('codex')));
  const recent = filterTuiLibraryItems(large.slice(0, 5), { query: '', kind: 'all', harness: 'all', sort: 'recent' });
  assert.ok(recent[0]!.sortKey! >= recent.at(-1)!.sortKey!);
});

test('resource management actions follow trust, activation and harness capability state', () => {
  const skill = { key: 'skill-1', title: 'test-skill', status: 'Trusted', subtitle: 'skill', detail: '' };
  const capability = { key: 'rule-1', title: 'safe-edits', status: 'Trusted', subtitle: 'rule', detail: '' };
  assert.deepEqual(managementActionsFor(skill, fixture, 'codex').map(action => action.kind), ['preview-wire', 'preview-wire']);
  assert.deepEqual(managementActionsFor(capability, fixture, 'codex').map(action => action.kind), ['approve-activation']);
  const untrustedModel = { ...fixture, resources: fixture.resources.map(resource => resource.id === 'rule-1' ? { ...resource, trust: 'Needs review' } : resource) };
  assert.deepEqual(managementActionsFor(capability, untrustedModel, 'codex').map(action => action.kind), ['trust-capability']);
  assert.deepEqual(managementActionsFor(skill, fixture, 'all'), []);
});

test('terminal capability detection respects TTY, TERM, color and Unicode environment', () => {
  const noColor = detectTuiTerminalCapabilities({ stdinIsTTY: true, stdoutIsTTY: true, columns: 60, rows: 18, env: { TERM: 'xterm-256color', NO_COLOR: '1', LANG: 'en_GB.UTF-8' } });
  assert.equal(noColor.colorDepth, 'none');
  assert.equal(noColor.interactive, true);
  assert.equal(noColor.mouse, false);
  assert.equal(noColor.unicode, true);
  assert.deepEqual([noColor.columns, noColor.rows], [60, 18]);
  const trueColor = detectTuiTerminalCapabilities({ stdinIsTTY: false, stdoutIsTTY: true, env: { TERM: 'xterm-256color', COLORTERM: 'truecolor' } });
  assert.equal(trueColor.colorDepth, 'truecolor');
  assert.equal(trueColor.interactive, false);
  assert.equal(detectTuiTerminalCapabilities({ env: { TERM: 'dumb', LANG: 'C' } }).unicode, false);
});

test('harness status labels do not claim detection when only installed state is known', () => {
  assert.equal(harnessStatusLabel({ id: 'Codex', installed: true, detected: false, connected: false, mcpConfigured: false, verified: false, mechanism: 'MCP', configurationLocations: [], projectConfigurationLocations: [], capabilities: [], resources: [] }), 'Installed');
  assert.equal(harnessStatusLabel({ id: 'Gemini CLI', installed: true, detected: true, connected: false, mcpConfigured: false, verified: false, mechanism: 'MCP', configurationLocations: [], projectConfigurationLocations: [], capabilities: [], resources: [] }), 'Detected');
  assert.equal(harnessStatusLabel({ id: 'Goose', installed: true, detected: true, connected: true, mcpConfigured: false, verified: false, mechanism: 'MCP', configurationLocations: [], projectConfigurationLocations: [], capabilities: [], resources: [] }), 'Resources found');
  assert.equal(harnessStatusLabel({ id: 'Claude Code', installed: true, detected: true, connected: false, mcpConfigured: true, verified: false, mechanism: 'MCP', configurationLocations: [], projectConfigurationLocations: [], capabilities: [], resources: [] }), 'MCP configured');
  assert.equal(harnessStatusLabel({ id: 'Claude Code', installed: true, detected: true, connected: true, mcpConfigured: null, verified: true, mechanism: 'Hooks', configurationLocations: [], projectConfigurationLocations: [], capabilities: [], resources: [] }), 'Verified');
});

test('explorer hides SDK and MCP availability rows without user configuration evidence', () => {
  const base = { installed: false, detected: true, connected: false, mcpConfigured: false };
  assert.equal(isUserFacingHarness({ ...base, declaredSupport: 'mcp-only' }), false);
  assert.equal(isUserFacingHarness({ ...base, declaredSupport: 'unsupported' }), false);
  assert.equal(isUserFacingHarness({ ...base, declaredSupport: 'supported' }), true);
  assert.equal(isUserFacingHarness({ ...base, detected: false, mcpConfigured: true, declaredSupport: 'mcp-only' }), true);
  assert.equal(isUserFacingHarness({ ...base, connected: true, declaredSupport: 'mcp-only' }), true);
});

test('Ink renders the real TUI shell from isolated fixture data', () => {
  const snapshot = renderToString(createElement(TuiApp, { model: fixture }), { columns: 100 });
  assert.match(snapshot, /Harness Buddy/);
  assert.match(snapshot, /1 Home/);
  assert.match(snapshot, /Your AI workspace/);
  assert.match(snapshot, /Your AI tools/);
  assert.match(snapshot, /Your resources/);
  assert.doesNotMatch(snapshot, /3 Library.*4 Discover.*5/);
  assert.doesNotMatch(snapshot, /Internal adapter|Detection method/);
  assert.doesNotMatch(snapshot, /\u001b\[/);
});

test('wide dashboard sizes panels to their content and lists every represented resource kind', () => {
  assert.deepEqual(dashboardResourceKindCounts(fixture.resources).map(row => row.kind), ['skill', 'agent', 'mcp', 'plugin', 'rule', 'command', 'workflow', 'hook', 'prompt-command']);
  const snapshot = renderToString(createElement(HomeDashboard, { model: fixture, columns: 156, rows: 44, mode: 'wide', unicode: true }), { columns: 160 });
  for (const label of ['Skills', 'Agents', 'MCP', 'Plugins', 'Rules', 'Commands', 'Workflows', 'Hooks', 'Prompt cmds']) assert.match(snapshot, new RegExp(label));
  assert.match(snapshot, /prompt hook · hook · ok/);
});

test('home panels share the available width and keep one column and row gap', () => {
  const model = {
    ...fixture,
    harnesses: Array.from({ length: 9 }, (_, index) => ({ ...fixture.harnesses[index % 2]!, id: `Tool ${index}` }))
  };
  for (const [columns, rows] of [[78, 16], [96, 22], [119, 29], [120, 29], [160, 42]] as const) {
    const snapshot = renderToString(createElement(HomeDashboard, {
      model, columns, rows, mode: columns < 96 ? 'compact' : 'wide', unicode: true
    }), { columns });
    const lines = snapshot.split('\n');
    const tops = lines.filter(line => line.startsWith('╭'));
    const bottoms = lines.filter(line => line.startsWith('╰'));
    assert.equal(tops.length, 2);
    assert.equal(bottoms.length, 2);
    for (const line of [...tops, ...bottoms]) {
      assert.equal(line.length, columns);
      assert.equal(line.split(' ').length, 2);
    }
    const firstBottom = lines.findIndex(line => line.startsWith('╰'));
    assert.equal(lines[firstBottom + 1], '');
    assert.ok(lines[firstBottom + 2]?.startsWith('╭'));
    assert.match(snapshot, /Needs your attention/);
    assert.match(snapshot, /Recent activity/);
    assert.doesNotMatch(snapshot, /3 Library · t Type/);
  }
});

test('home shell keeps shortcuts close to the panels without repeating navigation', () => {
  const dimensions = { columns: process.stdout.columns, rows: process.stdout.rows };
  try {
    Object.assign(process.stdout, { columns: 120, rows: 34 });
    const snapshot = renderToString(createElement(TuiApp, { model: fixture }), { columns: 120 });
    const lines = snapshot.split('\n');
    const lastPanel = lines.findLastIndex(line => /^\s*[╰+]([─-]+)/u.test(line));
    const footer = lines.findIndex(line => line.includes('Move') && line.includes('Inspect'));
    assert.ok(lastPanel >= 0 && footer > lastPanel && footer - lastPanel <= 2, snapshot);
    assert.doesNotMatch(snapshot, /3 Library · t Type/);
  } finally {
    Object.assign(process.stdout, dimensions);
  }
});

test('Ink preserves wide Unicode resources in character-cell output', () => {
  const snapshot = renderToString(createElement(SelectableResourceList, {
    title: 'Resources',
    items: [{ key: 'wide', title: '東京-🧠', status: 'trusted', subtitle: 'Wide text fixture', detail: 'wide cell fixture', tone: 'success' }],
    selected: 0,
    mode: 'wide',
    rows: 20,
    focused: true,
    unicode: true
  }), { columns: 60 });
  assert.match(snapshot, /東京-🧠/);
});

test('existing goals/audit and replay views remain available through the new shell', () => {
  const goals = renderToString(createElement(TuiApp, { model: fixture, initialRoute: 'goals' }), { columns: 100 });
  const replay = renderToString(createElement(TuiApp, { model: fixture, initialRoute: 'replay' }), { columns: 100 });
  const library = renderToString(createElement(TuiApp, { model: fixture, initialRoute: 'library' }), { columns: 100 });
  const discover = renderToString(createElement(TuiApp, { model: fixture, initialRoute: 'discover' }), { columns: 100 });
  assert.match(goals, /Goals and reviews/);
  assert.match(goals, /Test goal/);
  assert.match(replay, /Recent activity/);
  assert.match(replay, /prompt hook/);
  assert.match(library, /safe-edits/);
  assert.match(library, /Trusted · Approval needed/);
  assert.doesNotMatch(library, /Package ID|SHA-256/);
  assert.match(discover, /Discover resources/);
  assert.match(discover, /team skills/);
  assert.match(discover, /Team packs/);
});
