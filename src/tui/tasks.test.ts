import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listTasks, taskProjectKey, updateTask, type TrackedTask } from '../tasks.js';
import { taskDisplayText, taskEmptyMessage, taskItem, taskStatusFromKey, taskProjectPath, createProjectTask, updateProjectTaskStatus } from './tasks.js';
import { initialTuiState, reduceTuiState, tuiRouteForQuickKey } from './state.js';

test('Tasks route keys and reducer select a bounded route and preserve ordinary navigation state', () => {
  assert.equal(tuiRouteForQuickKey('5'), 'tasks');
  assert.equal(tuiRouteForQuickKey('0'), undefined);
  const state = reduceTuiState({ ...initialTuiState, selected: 4, overlay: 'search' }, { type: 'route', route: 'tasks' });
  assert.equal(state.route, 'tasks');
  assert.equal(state.selected, 0);
  assert.equal(state.overlay, null);
});

test('Tasks route uses the real project task store for create, scoped update, and complete', () => {
  const root = mkdtempSync(join(tmpdir(), 'hb-tui-tasks-'));
  const project = join(root, 'project');
  const otherProject = join(root, 'other-project');
  const home = join(root, 'home');
  mkdirSync(project); mkdirSync(otherProject); mkdirSync(home);
  try {
    assert.deepEqual(listTasks({ projectPath: project, home }), []);
    assert.equal(taskEmptyMessage(0), 'No tasks tracked for this project yet. Press n to add one.');
    assert.match(taskEmptyMessage(0, 'Task database unavailable.'), /Task database unavailable/);
    assert.throws(() => createProjectTask('   ', project, home), /Task title must be/);
    const created = createProjectTask('Ship TUI tasks', project, home);
    assert.equal(created.status, 'pending');
    assert.equal(listTasks({ projectPath: project, home }).some(row => row.id === created.id), true);
    assert.deepEqual(listTasks({ projectPath: otherProject, home }), []);
    const before = listTasks({ projectPath: project, home }).find(row => row.id === created.id)!;
    assert.equal(taskItem(before).key, created.id);
    assert.match(taskItem(before).detail, /Status: pending/);
    assert.throws(() => createProjectTask('password=correct-horse-battery-staple', project, home), /credential/);
    assert.throws(() => createProjectTask('spoof\u202e',project,home),/terminal control/);
    assert.throws(() => updateProjectTaskStatus(before, 'done', otherProject, home), /different project/);
    assert.throws(() => updateTask({id:created.id,projectKey:taskProjectKey(otherProject),status:'done',home}),/Unknown task ID/);
    assert.equal(listTasks({ projectPath: project, home }).find(row => row.id === created.id)?.status, 'pending');
    const done = updateProjectTaskStatus(before, 'done', project, home);
    assert.equal(done.status, 'done');
    const unchanged = updateProjectTaskStatus(done, 'done', project, home);
    assert.equal(unchanged.updatedAt, done.updatedAt, 'no-op must not mutate the persisted record');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Tasks route maps supported status keys without colliding with list navigation', () => {
  assert.equal(taskStatusFromKey('d'), 'done');
  assert.equal(taskStatusFromKey('b'), 'blocked');
  assert.equal(taskStatusFromKey('p'), 'pending');
  assert.equal(taskStatusFromKey('i'), 'in_progress');
  assert.equal(taskStatusFromKey('k'), undefined);
});

test('Tasks actions use the exact project displayed by the model before fallback paths',()=>{
  assert.equal(taskProjectPath('/shown/project','/prop/project','/cwd'),'/shown/project');
  assert.equal(taskProjectPath(undefined,'/prop/project','/cwd'),'/prop/project');
  assert.equal(taskProjectPath(undefined,undefined,'/cwd'),'/cwd');
});

test('Task item display escapes terminal and bidi controls from native synced text',()=>{
  const row={id:'task-\u001bfixture',projectKey:'p',title:'first\n\u001b[31mred\u001b[0m\u202ename',status:'pending\u009b31m',priority:'normal\u202e',required:true,sourceHarness:'native\u009b31m',sourceTool:'test',acceptanceCheck:'check\u2066hidden',createdAt:'now',updatedAt:'now\u202e'} as unknown as TrackedTask;
  const item=taskItem(row);
  const display=[item.title,item.subtitle,item.detail].join('\n');
  assert.doesNotMatch(display,/\u001b|\u009b|\u202e|\u2066|first\n/);
  assert.match(display,/U\+001B/);
  assert.match(display,/U\+202E/);
  assert.match(display,/Task ID: task-⟦U\+001B⟧fixture/);
  const draft=taskDisplayText('draft\u001b[2J\u202e');
  assert.doesNotMatch(draft,/\u001b|\u202e/);
  assert.match(taskEmptyMessage(0,'failure\u009b31m'),/U\+009B/);
});
