import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approveMemory, listMemories, proposeMemory, rejectMemory, searchMemories } from './memory.js';

const temp = (): string => mkdtempSync(join(tmpdir(), 'harness-buddy-memory-'));

test('memory proposals remain private until approval and approved memories respect scope', () => {
  const home = temp(); const projectA = join(temp(), 'a'); const projectB = join(temp(), 'b');
  mkdirSync(projectA); mkdirSync(projectB);
  const user = proposeMemory({ scope: 'user', title: 'Writing preference', body: 'Prefer concise explanations.', home });
  const a = proposeMemory({ scope: 'project', title: 'Project convention', body: 'Use SQLite for persistence.', projectPath: projectA, home });
  assert.deepEqual(searchMemories('concise', { home }), []);
  assert.equal(listMemories({ pending: true, home }).length, 2);
  approveMemory(user, home); approveMemory(a, home);
  assert.equal(searchMemories('concise', { scope: 'user', home }).length, 1);
  assert.equal(searchMemories('SQLite', { scope: 'project', projectPath: projectA, home }).length, 1);
  assert.deepEqual(searchMemories('SQLite', { scope: 'project', projectPath: projectB, home }), []);
  assert.deepEqual(searchMemories('SQLite', { projectPath: projectB, home }), []);
  assert.equal(searchMemories('SQLite', { projectPath: projectA, home }).length, 1);
});

test('rejected proposals are removed and secret-like memory is refused', () => {
  const home = temp(); const id = proposeMemory({ scope: 'user', title: 'Temporary', body: 'A temporary proposal.', home });
  assert.equal(rejectMemory(id, home), true);
  assert.deepEqual(listMemories({ pending: true, home }), []);
  assert.throws(() => proposeMemory({ scope: 'user', title: 'Credential', body: 'api_key=abcd123456789', home }), /credential/);
});

test('memory CLI proposes, approves, searches, and deletes local entries', () => {
  const home = temp(); const env = { ...process.env, HARNESS_BUDDY_HOME: home };
  const run = (...args: string[]) => spawnSync(process.execPath, ['dist/cli.js', ...args, '--json'], { encoding: 'utf8', env });
  const proposed = run('memory', 'propose', 'Writing preference', '--body', 'Prefers concise output.');
  assert.equal(proposed.status, 0, proposed.stderr);
  const id = (JSON.parse(proposed.stdout) as {id:string}).id;
  assert.equal(run('memory', 'approve', id).status, 0);
  const found = run('memory', 'search', 'concise');
  assert.equal((JSON.parse(found.stdout) as unknown[]).length, 1);
  assert.equal(run('memory', 'delete', id).status, 0);
  assert.equal((JSON.parse(run('memory', 'search', 'concise').stdout) as unknown[]).length, 0);
});
