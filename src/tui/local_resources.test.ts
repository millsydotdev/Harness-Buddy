import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addContext } from '../context.js';
import { listTuiLocalResourceMetadata, searchTuiLocalResourceMetadata } from './local_resources.js';

test('bounded local context metadata is scoped, opaque, and never returns saved titles or bodies', () => {
  const root = mkdtempSync(join(tmpdir(), 'hb-tui-local-resources-'));
  const home = join(root, 'home');
  const project = join(root, 'project');
  const sibling = join(root, 'sibling');
  mkdirSync(project); mkdirSync(sibling);
  try {
    addContext({ scope: 'global', kind: 'convention', title: 'personal-private-title', body: 'personal-private-body projectneedle', home });
    addContext({ scope: 'project', projectPath: project, kind: 'goal', title: 'project-private-title', body: 'project-private-body projectneedle', home });
    addContext({ scope: 'project', projectPath: sibling, kind: 'handoff', title: 'sibling-private-title', body: 'sibling-private-body projectneedle', home });

    const rows = listTuiLocalResourceMetadata(project, home);
    const serialized = JSON.stringify(rows);
    for (const secretText of ['personal-private-title', 'personal-private-body', 'project-private-title', 'project-private-body', 'sibling-private-title', 'sibling-private-body']) {
      assert.equal(serialized.includes(secretText), false, `metadata leaked ${secretText}`);
    }
    assert.equal(rows.some(row => row.key.includes('personal-private-title')), false, 'raw IDs and titles are not exposed');
    assert.equal(rows.some(row => row.token.length !== 10), false);
    assert.equal(rows.some(row => row.scope === 'Project' && row.kind === 'context'), true);
    assert.equal(rows.some(row => row.kind !== 'context'), false);

    const matches = searchTuiLocalResourceMetadata('projectneedle', project, home);
    assert.ok(matches.length >= 2);
    assert.equal(matches.some(row => row.scope === 'Project'), true);
    assert.equal(JSON.stringify(matches).includes('project-private-body'), false);
    assert.equal(JSON.stringify(matches).includes('sibling-private'), false);
    assert.equal(JSON.stringify(matches).includes('profile-private'), false);
    assert.deepEqual(searchTuiLocalResourceMetadata('memoryneedle', project, home), [], 'memory search is unavailable until consent lookup is bounded');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('local metadata search is bounded and empty queries do not scan or select records', () => {
  const root = mkdtempSync(join(tmpdir(), 'hb-tui-local-resource-empty-'));
  const home = join(root, 'home');
  const project = join(root, 'project');
  mkdirSync(project);
  try {
    assert.deepEqual(searchTuiLocalResourceMetadata('   ', project, home), []);
    assert.deepEqual(searchTuiLocalResourceMetadata('x'.repeat(121), project, home), []);
    assert.deepEqual(listTuiLocalResourceMetadata(project, home), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
