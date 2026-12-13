import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToString } from 'ink';
import { tuiLayoutMode, visibleRange } from './tui/layout.js';
import { detectTuiTerminalCapabilities } from './tui/terminal.js';
import { fuzzyMatch, initialTuiState, reduceTuiState } from './tui/state.js';
import { TuiApp } from './tui/app.js';
import { SelectableResourceList } from './tui/components.js';
import type { TuiDashboardModel } from './tui/model.js';
import { harnessStatusLabel } from './tui/model.js';

const fixture: TuiDashboardModel = {
  version: '1.0.0',
  buildId: 'test-build-1234567890',
  projectPath: '/tmp/project',
  scope: 'Project + global',
  harnesses: [
    { id: 'Codex', installed: true, detected: true, connected: null, mcpConfigured: true, verified: false, mechanism: 'MCP' },
    { id: 'Claude Code', installed: true, detected: true, connected: true, mcpConfigured: null, verified: true, mechanism: 'Hooks' }
  ],
  skills: [{ id: 'skill-1', name: 'test-skill', runtimeTrust: 'trusted', description: 'Synthetic test fixture', sha256: 'a'.repeat(64) }],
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
});

test('layout and virtualized list ranges adapt to terminal dimensions', () => {
  assert.equal(tuiLayoutMode({ columns: 120, rows: 32 }), 'wide');
  assert.equal(tuiLayoutMode({ columns: 80, rows: 24 }), 'compact');
  assert.equal(tuiLayoutMode({ columns: 52, rows: 14 }), 'minimal');
  assert.deepEqual(visibleRange(100, 50, 10), { start: 45, end: 55 });
  assert.deepEqual(visibleRange(2, 9, 10), { start: 0, end: 2 });
  assert.deepEqual(visibleRange(10, 3, 0), { start: 0, end: 0 });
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
  assert.equal(harnessStatusLabel({ id: 'Codex', installed: true, detected: false, connected: false, mcpConfigured: false, verified: false, mechanism: 'MCP' }), 'Installed · not detected');
  assert.equal(harnessStatusLabel({ id: 'Gemini CLI', installed: true, detected: true, connected: false, mcpConfigured: false, verified: false, mechanism: 'MCP' }), 'Detected · not connected');
});

test('Ink renders the real TUI shell from isolated fixture data', () => {
  const snapshot = renderToString(createElement(TuiApp, { model: fixture }), { columns: 100 });
  assert.match(snapshot, /Harness Buddy/);
  assert.match(snapshot, /1 Home/);
  assert.match(snapshot, /Codex/);
  assert.match(snapshot, /Claude Code/);
  assert.match(snapshot, /Project \+ global/);
  assert.doesNotMatch(snapshot, /\u001b\[/);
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
  assert.match(goals, /Goals & audits/);
  assert.match(goals, /Test goal/);
  assert.match(replay, /Session replay/);
  assert.match(replay, /prompt-hook/);
});
