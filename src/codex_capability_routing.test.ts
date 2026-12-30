import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importCapability, trustCapability } from './capabilities.js';
import { loadCodexCapability, resolveCodexCapabilities } from './codex.js';

test('Codex capability routing preserves explicit declarative-agent opt-in without executing definitions', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-codex-agent-route-')));
  try {
    const home = join(root, 'data');
    const source = join(root, 'source');
    mkdirSync(source);
    writeFileSync(join(source, 'definition.md'), '# Reviewer\n\nRead-only review guidance.\n');
    const agent = importCapability('agent', source, { home, name: 'reviewer', description: 'A declarative review role.', allowDeclarativeAgents: true });
    assert.deepEqual(resolveCodexCapabilities('reviewer', { kind: 'agent', allowDeclarativeAgents: true }, home), []);
    assert.throws(() => loadCodexCapability(agent.id, { allowDeclarativeAgents: true }, home), /not runtime-trusted/);
    trustCapability(agent.id, home);

    assert.deepEqual(resolveCodexCapabilities('reviewer', { kind: 'agent', allowDeclarativeAgents: false }, home), []);
    assert.deepEqual(resolveCodexCapabilities('reviewer', { kind: 'agent', allowDeclarativeAgents: 'true' }, home), []);
    assert.throws(() => loadCodexCapability(agent.id, { allowDeclarativeAgents: false }, home), /disabled; delegation is not supported/);
    assert.throws(() => loadCodexCapability(agent.id, { allowDeclarativeAgents: 'true' }, home), /disabled; delegation is not supported/);

    const optedIn = resolveCodexCapabilities('reviewer', { kind: 'agent', allowDeclarativeAgents: true }, home);
    assert.equal(optedIn.length, 1);
    assert.equal(optedIn[0]?.id, agent.id);
    const loaded = loadCodexCapability(agent.id, { allowDeclarativeAgents: true }, home);
    assert.equal(loaded.id, agent.id);
    assert.match(loaded.files[0]?.content ?? '', /Read-only review guidance/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Codex capability routing keeps subagent definitions hidden unless explicitly opted in', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-codex-subagent-route-')));
  try {
    const home = join(root, 'data');
    const source = join(root, 'source');
    mkdirSync(source);
    writeFileSync(join(source, 'definition.md'), '# Test helper\n\nUse authored fixture content only.\n');
    const subagent = importCapability('subagent', source, { home, name: 'test-helper', description: 'A declarative test helper.', allowDeclarativeAgents: true });
    trustCapability(subagent.id, home);

    assert.deepEqual(resolveCodexCapabilities('test helper', { kind: 'subagent' }, home), []);
    assert.equal(resolveCodexCapabilities('test helper', { kind: 'subagent', allowDeclarativeAgents: true }, home)[0]?.id, subagent.id);
    assert.throws(() => loadCodexCapability(subagent.id, {}, home), /disabled; delegation is not supported/);
    assert.equal(loadCodexCapability(subagent.id, { allowDeclarativeAgents: true }, home).id, subagent.id);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
