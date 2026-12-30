import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  approveCapabilityActivation, importCapability, previewCapabilityWiring,
  restoreWiring, trustCapability, wireCapability,
} from './capabilities.js';

const command = { type: 'command', command: 'hb-nonexistent-hook-fixture' };
const filtered = { matcher: 'Bash', hooks: [command] };

function fixture(t: TestContext, config: unknown, scope: 'project' | 'global') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-codex-hook-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = join(root, 'base'), data = join(root, 'data'), source = join(root, 'source');
  mkdirSync(source);
  mkdirSync(join(base, '.codex'), { recursive: true, mode: 0o700 });
  const file = join(base, '.codex', 'hooks.json');
  const owner = Buffer.from('{"description":"Owner","hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"hb-inert-owner"}]}]}}\r\n');
  writeFileSync(file, owner);
  writeFileSync(join(source, 'hooks.json'), JSON.stringify(config));
  const { id } = importCapability('hook', source, { home: data, name: 'codex-hook' });
  trustCapability(id, data);
  approveCapabilityActivation(id, data, 'codex');
  return {
    base, data, file, owner,
    preview: () => previewCapabilityWiring(id, 'codex', base, data, scope),
    wire: () => wireCapability(id, 'codex', base, data, scope),
  };
}

test('Codex refuses filters the host would silently discard before any write', t => {
  for (const event of ['UserPromptSubmit', 'Interrupt', 'Stop']) {
    const f = fixture(t, { hooks: { PreToolUse: [filtered], [event]: [filtered] } }, 'project');
    assert.throws(f.preview, /Codex.*ignores.*matcher/);
    assert.throws(f.wire, /Codex.*ignores.*matcher/);
    assert.deepEqual(readFileSync(f.file), f.owner);
  }
});

test('Codex refuses ignored groups, unsupported handlers and invalid command options', t => {
  for (const input of [
    {}, { UnknownEvent: [filtered] }, { PreToolUse: [] }, { PreToolUse: [command] },
    { PreToolUse: [{ match: 'Bash', hooks: [command] }] },
    { PreToolUse: [{ matcher: 1, hooks: [command] }] }, { PreToolUse: [{ hooks: [] }] },
    ...[
      { type: 'agent' }, { type: 'prompt' }, { type: 'mcp_tool', server: 'fixture', tool: 'example' },
      { ...command, command: ' ' }, { ...command, commandWindows: ' ' }, { ...command, timeout: -1 },
      { ...command, matcher: 'Bash' }, { ...command, async: 'false' },
    ].map(handler => ({ PreToolUse: [{ hooks: [handler] }] })),
  ]) {
    const f = fixture(t, input, 'global');
    rmSync(f.file);
    assert.throws(f.preview, /Codex hook/);
    assert.throws(f.wire, /Codex hook/);
    assert.equal(existsSync(f.file), false);
  }
});

test('Codex global and project preserve meaningful filters, explicit match-all, owner bytes and rollback', t => {
  for (const scope of ['global', 'project'] as const) {
    const events = {
      PreToolUse: [filtered],
      Stop: [{ matcher: '*', hooks: [command] }],
      UserPromptSubmit: [{ matcher: '', hooks: [{ ...command, command_windows: 'hb-inert-windows' }] }],
      Interrupt: [{ hooks: [command] }],
    };
    const f = fixture(t, scope === 'global' ? { hooks: events } : events, scope);
    assert.equal(f.preview().health.ok, true);
    assert.deepEqual(readFileSync(f.file), f.owner);
    const first = f.wire();
    const merged = readFileSync(f.file);
    const publishedOwner = process.platform === 'win32' ? statSync(f.file, { bigint: true }) : undefined;
    const prior = JSON.parse(f.owner.toString());
    assert.deepEqual(JSON.parse(merged.toString()), { ...prior, hooks: { ...prior.hooks, ...events } });
    const again = f.wire();
    assert.deepEqual(readFileSync(f.file), merged);
    if (publishedOwner) {
      const repeatedOwner = statSync(f.file, { bigint: true });
      assert.equal(repeatedOwner.dev, publishedOwner.dev);
      assert.equal(repeatedOwner.ino, publishedOwner.ino);
      assert.equal(repeatedOwner.birthtimeNs, publishedOwner.birthtimeNs);
    }
    restoreWiring(again.transaction, f.data, f.base);
    restoreWiring(first.transaction, f.data, f.base);
    assert.deepEqual(readFileSync(f.file), f.owner);
  }
});
