import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { Box, renderToString } from 'ink';
import { tuiLayoutMode, visibleRange } from './tui/layout.js';
import { detectTuiTerminalCapabilities } from './tui/terminal.js';
import { fuzzyMatch, fuzzyScore, rankedFuzzyMatches, initialTuiState, reduceTuiState, tuiRouteForQuickKey } from './tui/state.js';
import { buildTuiSearchIndex, managementActionsFor, rankTuiSearchResults, TuiApp } from './tui/app.js';
import { FileDraftDialog, HomeDashboard, LspNavigationDialog, ProjectReplaceDialog, ProjectSearchDialog, SelectableResourceList, ShortcutFooter, dashboardResourceKindCounts, filterTuiLibraryItems, localResourceMetadataItem } from './tui/components.js';
import { addContext } from './context.js';
import { listTuiLocalResourceMetadata, searchTuiLocalResourceMetadata } from './tui/local_resources.js';
import type { TuiDashboardModel } from './tui/model.js';
import { harnessStatusLabel, isUserFacingHarness } from './tui/model.js';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
  tasks: [],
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
  assert.match(snapshot, /3 Lib.*4 Find.*5 Tasks.*6 Files.*7 Issues/);
  assert.doesNotMatch(snapshot, /Internal adapter|Detection method/);
  assert.doesNotMatch(snapshot, /\u001b\[/);
});

test('Tasks route renders project scope and truthful empty and read-error states', () => {
  const empty = renderToString(createElement(TuiApp, { model: fixture, initialRoute: 'tasks' }), { columns: 100 });
  assert.match(empty, /Project tasks/);
  assert.match(empty, /No tasks tracked for this project yet/);
  assert.match(empty, /n New.*d Done.*b Block/);
  const failed = renderToString(createElement(TuiApp, { model: { ...fixture, tasksError: 'database is locked' }, initialRoute: 'tasks' }), { columns: 100 });
  assert.match(failed, /Tasks could not be read: database is locked/);
});

test('Files route lists actual project text files and labels previews read only', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-tui-files-render-')));
  try {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'main.ts'), 'export const answer = 42;\n');
    const snapshot = renderToString(createElement(TuiApp, { model: { ...fixture, projectPath: root }, initialRoute: 'files' }), { columns: 140 });
    assert.match(snapshot, /Project files/);
    if (process.platform === 'linux') {
      assert.match(snapshot, /src/);
      assert.doesNotMatch(snapshot, /Saving|Save/);
      const shortcuts = renderToString(createElement(ShortcutFooter, { columns: 140, mode: 'wide', unicode: true, focus: 'list', route: 'files', filesAvailable: true }), { columns: 140 });
      assert.match(shortcuts, /n New text file/);
    } else {
      assert.match(snapshot, /Files unavailable:/);
      assert.doesNotMatch(snapshot, /main\.ts/);
      const shortcuts = renderToString(createElement(ShortcutFooter, { columns: 140, mode: 'wide', unicode: true, focus: 'list', route: 'files', filesAvailable: false }), { columns: 140 });
      assert.match(shortcuts, /Esc Back/);
      assert.doesNotMatch(shortcuts, /New text file|Enter Preview|Edit draft/);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Problems is a navigable route with explicit approved-LSP refresh instructions', () => {
  assert.equal(tuiRouteForQuickKey('7'), 'problems');
  assert.equal(tuiRouteForQuickKey('8'), undefined);
  const output = renderToString(createElement(TuiApp, { model: fixture, initialRoute: 'problems' }), { columns: 120 });
  assert.match(output, /Problems/);
  assert.match(output, /Open a text file in Files, then press r/);
  const footer = renderToString(createElement(ShortcutFooter, { columns: 140, mode: 'wide', unicode: true, focus: 'list', route: 'problems' }), { columns: 140 });
  assert.match(footer, /r Refresh/);
  assert.match(footer, /Enter Open/);
});


test('editor draft panel shows breadcrumb, tabs, selection and byte/line status across narrow and wide terminals', () => {
  for(const columns of [38,68,96,132]){
    const snapshot=renderToString(createElement(Box,{width:columns,height:24},createElement(FileDraftDialog,{phase:'content',name:'copy.ts',text:'const value = \"café\";\nsecond line',cursor:15,selectionAnchor:9,sourcePath:'src/deep/main.ts',kind:'existing',dirty:true,conflict:'The source changed; the draft is preserved.',tabs:[{id:'existing:src/deep/main.ts',label:'main.ts',dirty:true},{id:'new:2',label:'notes.md',dirty:false}],activeId:'existing:src/deep/main.ts',columns,rows:24,unicode:true})),{columns});
    assert.match(snapshot,/Workspace/);assert.match(snapshot,/main\.ts/);assert.match(snapshot,/EDIT/);assert.match(snapshot,/L1|Ln 1/);assert.match(snapshot,/C16|Col 16/);assert.match(snapshot,/source changed/);
    assert.match(snapshot,columns<96?/\^S SaveAs/:/Ctrl\+S Save As/);
    assert.match(snapshot,columns<96?/\^PgUp\/Dn Tabs/:/Ctrl\+PgUp\/Dn Tabs/);
    assert.match(snapshot,columns<96?/Shift\+Arrows Sel/:/Shift\+Arrows Select/);
    assert.match(snapshot,columns<96?/Sel6/:/Sel 6/);
    assert.doesNotMatch(snapshot,/Save existing file/);
  }
});

test('editor dialog keeps help rows visible in short terminals', () => {
  for(const rows of [12,16,24]){
    const snapshot=renderToString(createElement(Box,{width:38,height:rows},createElement(FileDraftDialog,{phase:'content',name:'draft.txt',text:'one\ntwo\nthree\nfour',cursor:4,selectionAnchor:null,kind:'new',dirty:true,conflict:'External change; draft preserved.',tabs:[{id:'new:1',label:'draft.txt',dirty:true}],activeId:'new:1',columns:38,rows,unicode:true})),{columns:38});
    assert.match(snapshot,/EDIT|NEW/);
    assert.match(snapshot,/\^S SaveAs/);
    if(rows>=13)assert.match(snapshot,/\^PgUp\/Dn Tabs/);
    if(rows>=18)assert.match(snapshot,/Shift\+Arrows Sel/);
    assert.match(snapshot,/External change/);
  }
});

test('editor keeps an end-of-line caret inside the code viewport at every supported width', () => {
  const text='x'.repeat(220);
  for(const columns of [38,68,96,132]){
    const snapshot=renderToString(createElement(Box,{width:columns,height:24},createElement(FileDraftDialog,{phase:'content',name:'long.ts',text,cursor:Array.from(text).length,selectionAnchor:null,kind:'new',dirty:true,tabs:[{id:'new:1',label:'long.ts',dirty:true}],activeId:'new:1',columns,rows:24,unicode:true})),{columns});
    assert.match(snapshot,/▏/);
    const caretLine=snapshot.split('\n').find(line=>line.includes('▏'));
    assert.ok(caretLine);
    assert.ok(caretLine.length<=columns,`caret row fits ${columns} terminal columns`);
  }
});

test('project search dialog labels disk and dirty-buffer results and keeps result locations visible', () => {
  const matches=[
    {key:'disk:src/main.ts:4:3',source:'disk' as const,path:'src/main.ts',line:4,column:3,matchedText:'needle',lineText:'const needle = 1;',version:'disk-version'},
    {key:'draft:existing:src/main.ts:5:2',source:'draft' as const,path:'src/main.ts',line:5,column:2,matchedText:'needle',lineText:'// needle in draft',bufferId:'existing:src/main.ts',dirty:true,version:'draft-version'}
  ];
  for(const columns of [38,68,96,132]){
    const output=renderToString(createElement(Box,{width:columns,height:24},createElement(ProjectSearchDialog,{query:'needle',caseSensitive:false,wholeWord:false,searching:false,summary:'8 files · 0.1 MiB · 1 disk + 1 buffer matches',matches,selected:1,columns,rows:24,unicode:true})),{columns});
    assert.match(output,/Project search/);assert.match(output,/needle/);assert.match(output,/draft\*/);assert.match(output,/disk/);assert.match(output,/src\/main\.ts:5:2/);
  }
});

test('project search dialog budgets result rows and keeps selected range and shortcuts visible', () => {
  const matches=Array.from({length:10},(_,index)=>({key:`disk:src/file-${index}.ts:${index+1}:3`,source:'disk' as const,path:`src/file-${index}.ts`,line:index+1,column:3,matchedText:'needle',lineText:`const needle${index} = ${index};`,version:`disk-version-${index}`}));
  for(const columns of [38,68,96,132])for(const rows of [12,16,24]){
    const output=renderToString(createElement(Box,{width:columns,height:rows},createElement(ProjectSearchDialog,{query:'needle',caseSensitive:false,wholeWord:false,searching:false,summary:'10 matches',matches,selected:9,columns,rows,unicode:true})),{columns});
    assert.match(output,/Project search/);
    assert.match(output,/10 of 10/);
    assert.match(output,/Enter/);
    assert.match(output,rows===12||columns<=68?/\^I Case/:/Ctrl\+I case/);
    assert.match(output,/src\/file-9\.ts:10:3/);
  }
});

test('replace preview labels the open buffer and shows before/after without implying disk writes', () => {
  const snapshot=renderToString(createElement(Box,{width:80,height:24},createElement(ProjectReplaceDialog,{phase:'preview',path:'src/main.ts',line:2,before:'const needle = 1;',after:'const token = 1;',replacement:'token',columns:80,rows:24,unicode:true})),{columns:80});
  assert.match(snapshot,/Replace one in-memory match/);assert.match(snapshot,/Open buffer/);assert.match(snapshot,/Before: const needle/);assert.match(snapshot,/After: const token/);assert.match(snapshot,/apply to draft/);
});

test('LSP navigation preview keeps exact locations and read-only controls visible at supported sizes',()=>{
  const result={operation:'definition' as const,projectPath:'/synthetic/project',sourceFile:'src/main.ts',sourceVersion:'snapshot-v1',server:'fixture-language-server',text:'',locations:Array.from({length:8},(_,index)=>({file:index===7?'src/target.ts':'src/ref.ts',line:index,character:3,version:`target-${index}`,name:`symbol-${index}`}))};
  for(const columns of [38,68,96,132])for(const rows of [12,16,24]){
    const output=renderToString(createElement(Box,{width:columns,height:rows},createElement(LspNavigationDialog,{operation:'definition',filePath:'src/main.ts',line:2,character:4,loading:false,result,locations:result.locations,selected:7,columns,rows,unicode:true})),{columns});
    assert.match(output,/Definitions/);assert.match(output,/src\/main\.ts:3:5/);assert.match(output,/snapshot OK/);assert.match(output,/src\/target\.ts:8:4/);assert.match(output,/Enter open/);
  }
  const loading=renderToString(createElement(Box,{width:38,height:12},createElement(LspNavigationDialog,{operation:'hover',filePath:'src/main.ts',line:0,character:0,loading:true,locations:[],selected:0,columns:38,rows:12,unicode:true})),{columns:38});
  assert.match(loading,/Querying approved server/);assert.match(loading,/Esc dismiss/);assert.match(loading,/bounded to 8s/);
  const preview=renderToString(createElement(Box,{width:96,height:24},createElement(LspNavigationDialog,{operation:'code_actions',filePath:'src/main.ts',line:0,character:0,loading:false,result:{...result,operation:'code_actions',text:'1. Extract constant · edit available (preview only)'},locations:[],selected:0,columns:96,rows:24,unicode:true})),{columns:96});
  assert.match(preview,/Code-action preview/);assert.match(preview,/preview only/);assert.match(preview,/no edits applied/);
  const longText=Array.from({length:15},(_,index)=>`Action ${index+1} · preview only`).join('\n');
  const narrowText=renderToString(createElement(Box,{width:38,height:12},createElement(LspNavigationDialog,{operation:'code_actions',filePath:'src/main.ts',line:0,character:0,loading:false,result:{...result,operation:'code_actions',text:longText},locations:[],selected:0,textOffset:10,columns:38,rows:12,unicode:true})),{columns:38});
  assert.match(narrowText,/Action 11/);assert.match(narrowText,/Lines 11–12 of 15/);assert.match(narrowText,/↑↓ scroll/);
  const wideText=renderToString(createElement(Box,{width:132,height:24},createElement(LspNavigationDialog,{operation:'hover',filePath:'src/main.ts',line:0,character:0,loading:false,result:{...result,operation:'hover',text:longText},locations:[],selected:0,textOffset:8,columns:132,rows:24,unicode:true})),{columns:132});
  assert.match(wideText,/Action 9/);assert.match(wideText,/Lines 9–12 of 15/);assert.match(wideText,/↑↓ scroll/);
});


test('Files footer hides filesystem actions when the safe platform backend is unavailable', () => {
  const view=renderToString(createElement(ShortcutFooter,{columns:132,mode:'wide',unicode:true,focus:'list',route:'files',filesAvailable:false}),{columns:132});
  assert.match(view,/Esc Back/);
  assert.doesNotMatch(view,/New text file|Enter Preview|Edit draft/);
});

test('Files preview shortcut footer exposes only explicit read-only language navigation',()=>{
  const view=renderToString(createElement(ShortcutFooter,{columns:132,mode:'wide',unicode:true,focus:'inspector',route:'files',filePreview:true}),{columns:132});
  for(const key of ['h Hover','d Definition','u References','s Symbols','a Actions','n Rename'])assert.match(view,new RegExp(key));
  assert.doesNotMatch(view,/Completion|Apply edit|Save source/);
  const narrow=renderToString(createElement(ShortcutFooter,{columns:38,mode:'minimal',unicode:true,focus:'inspector',route:'files',filePreview:true}),{columns:38});
  for(const key of ['↑↓L','←→C','hH','dD','uR','sS','aA','nN'])assert.match(narrow,new RegExp(key));
});


test('package allowlist ships the TUI modules imported at runtime', () => {
  const manifest=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')) as {files?:string[]};
  assert.ok(manifest.files?.includes('dist/tui/editor.js'));
  assert.ok(manifest.files?.includes('dist/tui/files.js'));
  assert.ok(manifest.files?.includes('dist/tui/problems.js'));
  assert.ok(manifest.files?.includes('dist/tui/search.js'));
  assert.ok(manifest.files?.includes('dist/tui/lsp_navigation.js'));
  assert.ok(manifest.files?.includes('dist/tui/local_resources.js'));
  assert.ok(manifest.files?.includes('dist/tui/tasks.js'));
});

test('Library presents bounded scoped context metadata and discloses unavailable memory search', () => {
  const root=mkdtempSync(join(tmpdir(),'hb-tui-local-library-'));
  const home=join(root,'home');const project=join(root,'project');mkdirSync(project);
  try {
    addContext({scope:'global',kind:'convention',title:'private-context-title',body:'private-context-body searchable-context-marker',home});
    addContext({scope:'project',projectPath:project,kind:'goal',title:'private-project-title',body:'private-project-body searchable-context-marker',home});
    const rows=listTuiLocalResourceMetadata(project,home);
    assert.equal(rows.length,2,'initial view only enumerates bounded context metadata');
    const rendered=rows.map(localResourceMetadataItem);
    assert.ok(rendered.some(item=>item.kind==='context'&&item.subtitle.includes('Personal')));
    assert.ok(rendered.some(item=>item.kind==='context'&&item.subtitle.includes('Current project')));
    const displayed=JSON.stringify(rendered);
    for(const value of ['private-context-title','private-context-body','private-project-title','private-project-body'])assert.equal(displayed.includes(value),false);
    assert.deepEqual(searchTuiLocalResourceMetadata('searchable-memory-marker',project,home),[]);
    assert.equal(searchTuiLocalResourceMetadata('searchable-context-marker',project,home).filter(item=>item.kind==='context').length,2);
    const library=renderToString(createElement(TuiApp,{model:fixture,initialRoute:'library'}),{columns:220});
    assert.match(library,/memory search unavailable/);
  } finally { rmSync(root,{recursive:true,force:true}); }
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
