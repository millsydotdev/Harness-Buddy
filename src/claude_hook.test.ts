import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { approveCapabilityActivation, importCapability, previewCapabilityWiring, restoreWiring, trustCapability, wireCapability } from './capabilities.js';

const inert = { type: 'command', command: 'hb-claude-inert-nonexistent' };
function fixture(t: TestContext, scope: 'project' | 'global', config: unknown) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-claude-hook-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = join(root, scope), data = join(root, 'data'), source = join(root, 'source');
  mkdirSync(base); mkdirSync(source);
  writeFileSync(join(source, 'hooks.json'), JSON.stringify(config));
  const path = join(base, '.claude', 'settings.json');
  mkdirSync(join(base, '.claude'));
  const original = Buffer.from('{"owner":true,"hooks":{"Stop":[{"hooks":[{"type":"command","command":"owner-inert"}]}]}}\r\n');
  writeFileSync(path, original);
  const { id } = importCapability('hook', source, { home: data, name: 'claude-hook' });
  trustCapability(id, data); approveCapabilityActivation(id, data, 'claude');
  return { base, data, path, original, preview: () => previewCapabilityWiring(id, 'claude', base, data, scope), wire: () => wireCapability(id, 'claude', base, data, scope) };
}

for (const scope of ['project', 'global'] as const) {
  test(`Claude ${scope} rejects undocumented event names before publication`, t => {
    const f = fixture(t, scope, { hooks: { UserPromptSubmt: [{ hooks: [inert] }] } });
    assert.throws(f.preview, /Unsupported Claude hook event/);
    assert.throws(f.wire, /Unsupported Claude hook event/);
    assert.deepEqual(readFileSync(f.path), f.original);
  });

  test(`Claude ${scope} retains documented event groups and owner hooks`, t => {
    const incoming = { hooks: { UserPromptSubmit: [{ matcher: 'Bash', hooks: [inert] }], Stop: [{ hooks: [{ ...inert, command: 'hb-stop-inert' }] }] } };
    const f = fixture(t, scope, incoming);
    assert.equal(f.preview().health.ok, true);
    const first = f.wire();
    const merged = JSON.parse(readFileSync(f.path, 'utf8'));
    assert.equal(merged.owner, true);
    assert.equal(merged.hooks.Stop.length, 2);
    assert.equal(merged.hooks.UserPromptSubmit.length, 1);
    restoreWiring(first.transaction, f.data, f.base);
    assert.deepEqual(readFileSync(f.path), f.original);
  });
}
