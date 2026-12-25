import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { registerPortablePackage, restorePortablePackages } from './remote.js';
import { readRegistry } from './store.js';
import type { Registry } from './types.js';

function fixture(kind: 'rule' | 'workflow') {
  const name = 'portable-smoke';
  const bytes = Buffer.from('# Portable smoke');
  const file = { path: 'README.md', sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, mode: 0 as const, classification: 'documentation' as const };
  const sha256 = createHash('sha256').update(`${file.path}\0${file.sha256}\0${file.size}\0${file.mode}\0${file.classification}`).digest('hex');
  return { kind, id: `${kind}--${name}--${sha256.slice(0, 16)}`, name, description: 'A portable test resource', sha256, files: [file], packageFormatVersion: 2 as const, bytes };
}

test('format-2 portable rules and workflows restore into isolated registry without authority', () => {
  const root = mkdtempSync(join(tmpdir(), 'portable-root-'));
  const home = mkdtempSync(join(tmpdir(), 'portable-home-'));
  try {
    const fixtures = (['rule', 'workflow'] as const).map(kind => {
      const { bytes, ...pkg } = fixture(kind);
      const folder = join(root, 'library', 'capabilities', pkg.id, pkg.name);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'README.md'), bytes, { mode: 0o600 });
      return pkg;
    });
    assert.deepEqual(restorePortablePackages(fixtures, root, home), { restored: 2, skipped: 0 });
    for (const item of readRegistry(home).capabilities) {
      assert.equal(item.runtimeTrust, 'untrusted');
      assert.equal(item.reviewRequired, true);
      assert.equal(item.trustHash, undefined);
      assert.equal(item.activationHash, undefined);
      assert.equal(item.syncApprovalHash, undefined);
      assert.equal(item.packageFormatVersion, 2);
    }
    assert.deepEqual(restorePortablePackages(fixtures, root, home), { restored: 0, skipped: 2 });
    assert.throws(() => restorePortablePackages([{ ...fixtures[0]!, description: 'Conflicting metadata' }], root, home), /Conflicting portable/);
    writeFileSync(join(root, 'library', 'capabilities', fixtures[0]!.id, fixtures[0]!.name, 'README.md'), 'tampered');
    assert.throws(() => restorePortablePackages([fixtures[0]!], root, home), /verification/);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
});

test('portable admission rejects unknown top-level and nested authority, tampered hash and unbound mode', () => {
  const { bytes: _bytes, ...pkg } = fixture('rule');
  const registry: Registry = { version: 4, skills: [], capabilities: [], packageVersions: [] };
  const { packageFormatVersion: _format, ...unboundFormat } = pkg;
  for (const poisoned of [
    { ...pkg, trustHash: pkg.sha256 },
    { ...pkg, activationHash: pkg.sha256 },
    { ...pkg, syncApprovalHash: pkg.sha256 },
    { ...pkg, permissions: { instructionLoading: true } },
    { ...pkg, files: [{ ...pkg.files[0]!, activationHash: pkg.sha256 }] },
    { ...pkg, files: [{ ...pkg.files[0]!, sha256: 'a'.repeat(64) }] },
    unboundFormat,
  ]) assert.throws(() => registerPortablePackage(registry, poisoned), /portable/i);
  assert.equal(registry.capabilities.length, 0);
});
