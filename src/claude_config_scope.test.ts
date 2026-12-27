import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approveCapabilityActivation, importCapability, nativeCapabilityTarget, previewCapabilityWiring, restoreWiring, trustCapability, wireCapability } from './capabilities.js';
import type { CapabilityKind } from './types.js';

test('Claude global file capabilities follow CLAUDE_CONFIG_DIR while project targets stay project-local', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-claude-config-scope-')));
  const home = join(root, 'home');
  const config = join(root, 'alternate-claude-config');
  const project = join(root, 'project');
  const library = join(root, 'library');
  const source = join(root, 'source');
  const keys = ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR'] as const;
  const before = keys.map(key => process.env[key]);
  try {
    for (const dir of [home, config, project, source]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    process.env.HOME = process.env.USERPROFILE = home;
    process.env.CLAUDE_CONFIG_DIR = config;
    for (const kind of ['rule', 'skill', 'agent', 'subagent', 'prompt-command', 'workflow'] as CapabilityKind[]) {
      const child = kind === 'rule' ? 'rules' : kind === 'skill' ? 'skills' : kind === 'agent' || kind === 'subagent' ? 'agents' : kind === 'workflow' ? 'workflows' : 'commands';
      const nativeRoot = nativeCapabilityTarget(kind, 'claude', home, 'global');
      assert.ok(nativeRoot, `${kind} has a native global target`);
      assert.equal(nativeRoot, join(config, child));
      assert.equal(nativeCapabilityTarget(kind, 'claude', project, 'project'), join(project, '.claude', child));
    }

    writeFileSync(join(source, 'review.md'), 'Review the authored fixture safely.\n');
    const item = importCapability('rule', source, { home: library, name: 'review-note' });
    trustCapability(item.id, library);
    approveCapabilityActivation(item.id, library, 'claude');

    const globalTarget = join(config, 'rules');
    const globalReceipt = wireCapability(item.id, 'claude', home, library, 'global');
    assert.equal(globalReceipt.target, globalTarget);
    assert.ok(existsSync(join(globalTarget, 'review-note.md')));
    assert.equal(existsSync(join(home, '.claude', 'rules', 'review-note.md')), false);

    process.env.CLAUDE_CONFIG_DIR = join(root, 'changed-config');
    assert.throws(() => restoreWiring(globalReceipt.transaction, library, home), /Invalid wiring backup/);
    assert.ok(existsSync(join(globalTarget, 'review-note.md')));
    process.env.CLAUDE_CONFIG_DIR = config;
    restoreWiring(globalReceipt.transaction, library, home);
    assert.equal(existsSync(join(globalTarget, 'review-note.md')), false);

    const projectReceipt = wireCapability(item.id, 'claude', project, library, 'project');
    assert.equal(projectReceipt.target, join(project, '.claude', 'rules'));
    assert.ok(existsSync(join(projectReceipt.target, 'review-note.md')));
    restoreWiring(projectReceipt.transaction, library, project);
    assert.equal(existsSync(join(projectReceipt.target, 'review-note.md')), false);

    process.env.CLAUDE_CONFIG_DIR = 'relative-config';
    assert.throws(() => previewCapabilityWiring(item.id, 'claude', home, library, 'global'), /absolute/);
    assert.ok(!existsSync(join(home, '.claude')));

    const realConfig = join(root, 'linked-target');
    mkdirSync(realConfig);
    const link = join(root, 'config-link');
    symlinkSync(realConfig, link, 'junction');
    process.env.CLAUDE_CONFIG_DIR = link;
    assert.throws(() => wireCapability(item.id, 'claude', home, library, 'global'), /ordinary, canonical directory/);
    assert.ok(!existsSync(join(home, '.claude')));
  } finally {
    keys.forEach((key, i) => { if (before[i] === undefined) delete process.env[key]; else process.env[key] = before[i]; });
    rmSync(root, { recursive: true, force: true });
  }
});
