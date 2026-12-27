import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  approveCapabilityActivation, importCapability, previewCapabilityWiring, readNativeDriftInventory,
  restoreWiring, trustCapability, wireCapability,
} from './capabilities.js';

function fixture(t: TestContext, scope: 'project' | 'global') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-codex-rule-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = join(root, 'base'), data = join(root, 'library'), source = join(root, 'source');
  const dir = scope === 'global' ? join(base, '.codex') : base;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  mkdirSync(source);
  writeFileSync(join(source, 'rule.md'), '# Authored test marker\n');
  const { id } = importCapability('rule', source, { home: data, name: 'codex-context' });
  trustCapability(id, data);
  approveCapabilityActivation(id, data, 'codex');
  const file = join(dir, 'AGENTS.md'), override = join(dir, 'AGENTS.override.md');
  const owner = Buffer.from('Original owner bytes.\r\n');
  writeFileSync(file, owner);
  return {
    base, data, file, override, owner,
    preview: () => previewCapabilityWiring(id, 'codex', base, data, scope),
    wire: () => wireCapability(id, 'codex', base, data, scope),
  };
}

test('Codex project override shadows AGENTS.md even when empty and leaves both files untouched', t => {
  const f = fixture(t, 'project');
  for (const contents of ['', ' \r\n', 'Project override']) {
    writeFileSync(f.override, contents);
    assert.throws(f.preview, /AGENTS\.override\.md/);
    assert.throws(f.wire, /AGENTS\.override\.md/);
    assert.deepEqual(readFileSync(f.file), f.owner);
    assert.equal(readFileSync(f.override, 'utf8'), contents);
  }
});

test('Codex global ignores whitespace but honors nonempty overrides, including a BOM', t => {
  const f = fixture(t, 'global');
  for (const contents of ['Global override', '\ufeff']) {
    writeFileSync(f.override, contents);
    assert.throws(f.preview, /AGENTS\.override\.md/);
    assert.throws(f.wire, /AGENTS\.override\.md/);
    assert.deepEqual(readFileSync(f.file), f.owner);
    assert.equal(readFileSync(f.override, 'utf8'), contents);
  }
  const blank = ' \t\r\n\u0085';
  writeFileSync(f.override, blank);
  assert.equal(f.preview().health.ok, true);
  const { transaction } = f.wire();
  assert.match(readFileSync(f.file, 'utf8'), /Authored test marker/);
  restoreWiring(transaction, f.data, f.base);
  assert.deepEqual(readFileSync(f.file), f.owner);
  assert.equal(readFileSync(f.override, 'utf8'), blank);
});

test('Codex global refuses linked override even if the linked bytes are blank', t => {
  const f = fixture(t, 'global');
  const other = join(f.base, 'other.md');
  writeFileSync(other, '');
  linkSync(other, f.override);
  assert.throws(f.preview, /AGENTS\.override\.md/);
  assert.throws(f.wire, /AGENTS\.override\.md/);
  assert.deepEqual(readFileSync(f.file), f.owner);
});

test('Codex detects a later project override during drift inspection and rollback', t => {
  const f = fixture(t, 'project');
  const { transaction } = f.wire();
  const published = readFileSync(f.file);
  const inventory = () => readNativeDriftInventory(f.data, { projectRoot: f.base });
  assert.equal(inventory().latest.length, 1);
  writeFileSync(f.override, '');
  const conflict = inventory();
  assert.equal(conflict.latest.length, 0);
  assert.deepEqual(conflict.conflicts.map(row => row.transaction), [transaction]);
  assert.throws(() => restoreWiring(transaction, f.data, f.base), /AGENTS\.override\.md/);
  assert.deepEqual(readFileSync(f.file), published);
  rmSync(f.override);
  restoreWiring(transaction, f.data, f.base);
  assert.deepEqual(readFileSync(f.file), f.owner);
});

test('Codex global rules refuse an unhandled custom CODEX_HOME', t => {
  const f = fixture(t, 'global');
  const oldHome = process.env.HOME, oldCodex = process.env.CODEX_HOME;
  try {
    process.env.HOME = f.base;
    process.env.CODEX_HOME = join(f.base, 'custom-codex');
    mkdirSync(process.env.CODEX_HOME);
    writeFileSync(join(process.env.CODEX_HOME, 'AGENTS.override.md'), 'Active override');
    assert.throws(f.preview, /CODEX_HOME/);
    assert.throws(f.wire, /CODEX_HOME/);
    assert.deepEqual(readFileSync(f.file), f.owner);
  } finally {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    if (oldCodex === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldCodex;
  }
});
