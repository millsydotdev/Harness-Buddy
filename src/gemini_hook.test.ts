import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  approveCapabilityActivation, importCapability, previewCapabilityWiring,
  restoreWiring, trustCapability, wireCapability,
} from './capabilities.js';

const command = { type: 'command', command: 'hb-inert-gemini-fixture' };
const tool = { matcher: '^read_file$', sequential: true, hooks: [command] };

function fixture(t: TestContext, scope: 'project' | 'global', config: unknown, hooksConfig: unknown = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-gemini-hook-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = join(root, scope), data = join(root, 'data'), source = join(root, 'source');
  mkdirSync(source);
  mkdirSync(join(base, '.gemini'), { recursive: true, mode: 0o700 });
  const file = join(base, '.gemini', 'settings.json');
  const prior = { owner: true, hooksConfig, hooks: { BeforeTool: [{ hooks: [{ ...command, command: 'hb-owner' }] }] } };
  const original = Buffer.from(JSON.stringify(prior) + '\r\n');
  writeFileSync(file, original);
  writeFileSync(join(source, 'hooks.json'), JSON.stringify(config));
  const { id } = importCapability('hook', source, { home: data, name: 'gemini-hook' });
  trustCapability(id, data);
  approveCapabilityActivation(id, data, 'gemini');
  return {
    data, base, file, original, prior,
    preview: () => previewCapabilityWiring(id, 'gemini', base, data, scope),
    wire: () => wireCapability(id, 'gemini', base, data, scope),
  };
}

for (const scope of ['project', 'global'] as const) {
  test(`Gemini ${scope} refuses the entire package if the planner ignores a filter`, t => {
    for (const event of ['BeforeAgent', 'AfterAgent', 'Notification', 'BeforeModel', 'AfterModel', 'BeforeToolSelection']) {
      const f = fixture(t, scope, { hooks: { BeforeTool: [tool], [event]: [tool] } });
      assert.throws(f.preview, /Gemini hook.*ignores.*matcher/);
      assert.throws(f.wire, /Gemini hook.*ignores.*matcher/);
      assert.deepEqual(readFileSync(f.file), f.original);
    }
  });

  test(`Gemini ${scope} respects same-file disabled hooks by name or command`, t => {
    for (const [handler, settings] of [
      [command, { enabled: false }], [command, { disabled: [command.command] }],
      [{ ...command, name: 'example' }, { disabled: ['example'] }],
    ]) {
      const f = fixture(t, scope, { BeforeTool: [{ hooks: [handler] }] }, settings);
      assert.throws(f.preview, /Gemini hook.*disabled/);
      assert.throws(f.wire, /Gemini hook.*disabled/);
      assert.deepEqual(readFileSync(f.file), f.original);
    }
  });

  test(`Gemini ${scope} preserves tool filters, literal triggers, explicit match-all and owner settings`, t => {
    const events = {
      BeforeTool: [tool], AfterTool: [{ ...tool, matcher: '^write_file$' }],
      SessionStart: [{ ...tool, matcher: 'startup' }], SessionEnd: [{ ...tool, matcher: 'prompt_input_exit' }],
      PreCompress: [{ ...tool, matcher: 'manual' }], BeforeModel: [{ matcher: '*', hooks: [command] }],
      Notification: [{ matcher: '', hooks: [command] }], AfterAgent: [{ hooks: [command] }],
    };
    const f = fixture(t, scope, scope === 'global' ? { hooks: events } : events, { disabled: ['unrelated'] });
    assert.equal(f.preview().health.ok, true);
    assert.deepEqual(readFileSync(f.file), f.original);
    const first = f.wire();
    const merged = readFileSync(f.file);
    assert.deepEqual(JSON.parse(merged.toString()), { ...f.prior, hooks: { ...events, BeforeTool: [...f.prior.hooks.BeforeTool, tool] } });
    const again = f.wire();
    assert.deepEqual(readFileSync(f.file), merged);
    restoreWiring(again.transaction, f.data, f.base);
    restoreWiring(first.transaction, f.data, f.base);
    assert.deepEqual(readFileSync(f.file), f.original);
  });
}

test('Gemini refuses ineffective triggers, malformed groups, runtime actions and misplaced filters before creation', t => {
  for (const config of [
    {}, { Unknown: [tool] }, { BeforeTool: [] }, { BeforeTool: [command] },
    { hooks: { BeforeTool: [tool] }, hooksConfig: { enabled: false } },
    { SessionStart: [{ ...tool, matcher: 'startup|resume' }] },
    { SessionEnd: [{ ...tool, matcher: 'startup' }] }, { PreCompress: [{ ...tool, matcher: 'exit' }] },
    { AfterTool: [{ hooks: [] }] }, { BeforeTool: [{ ...tool, matcher: false }] },
    { BeforeTool: [{ ...tool, sequential: 'false' }] }, { BeforeTool: [{ match: 'read_file', hooks: [command] }] },
    ...[
      { type: 'runtime', name: 'not-declarative' }, { type: 'plugin' }, { ...command, command: ' ' },
      { ...command, matcher: 'read_file' }, { ...command, env: { X: 1 } }, { ...command, timeout: -2 },
    ].map(handler => ({ BeforeTool: [{ hooks: [handler] }] })),
  ]) {
    const f = fixture(t, 'global', config);
    rmSync(f.file);
    assert.throws(f.preview, /Gemini hook/);
    assert.throws(f.wire, /Gemini hook/);
    assert.equal(existsSync(f.file), false);
  }
});
