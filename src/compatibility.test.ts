import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compatibilityReport } from './compatibility.js';
import { PRODUCT_VERSION } from './product.js';
import { readRegistry } from './store.js';

test('compatibility reports schema, migration and server mismatch without changing registry bytes', () => {
  const home = mkdtempSync(join(tmpdir(), 'harness-buddy-compat-'));
  try {
    const registry = join(home, 'registry.json');
    const original = '{"version":1,"skills":[]}\n';
    writeFileSync(registry, original);
    writeFileSync(join(home, 'approved-sources.json'), '{"version":8,"sources":[]}\n');
    writeFileSync(join(home, 'registry-transaction.json'), '{}');
    const report = compatibilityReport(home, '0.0.0', 'stale-build') as Record<string, unknown>;
    assert.equal(report.productVersion, PRODUCT_VERSION);
    assert.equal(report.detectedRegistrySchema, 1);
    assert.equal(report.migrationRequired, true);
    assert.equal(report.registryCompatible, true);
    assert.equal(report.sourceRegistryCompatible, false);
    assert.equal(report.sourceRegistryState, 'unsupported-newer');
    assert.equal(report.recoveryRequired, true);
    assert.equal(report.cliServerMismatch, true);
    assert.equal(report.buildIdMismatch, true);
    assert.equal(readFileSync(registry, 'utf8'), original);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('an unsupported schema inside a pending transaction is diagnosed and left for a compatible reader', () => {
  const home = mkdtempSync(join(tmpdir(), 'harness-buddy-journal-compat-'));
  try {
    const journal = JSON.stringify({ id: 'transaction-12345678-1234-1234-1234-123456789abc', expectedRevision: null, state: 'committing', before: null, after: JSON.stringify({ version: 99, skills: [] }), operations: [] });
    writeFileSync(join(home, 'registry-transaction.json'), journal);
    const report = compatibilityReport(home) as { detectedRegistrySchema: number; pendingRegistrySchema: number; registryCompatible: boolean; recoveryRequired: boolean };
    assert.equal(report.detectedRegistrySchema, 99);
    assert.equal(report.pendingRegistrySchema, 99);
    assert.equal(report.registryCompatible, false);
    assert.equal(report.recoveryRequired, true);
    assert.throws(() => readRegistry(home), /Unsupported skill registry version/);
    assert.equal(readFileSync(join(home, 'registry-transaction.json'), 'utf8'), journal);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('compatibility distinguishes unsupported and corrupt registry data', () => {
  const home = mkdtempSync(join(tmpdir(), 'harness-buddy-compat-'));
  try {
    const path = join(home, 'registry.json');
    writeFileSync(path, '{"version":99,"skills":[]}');
    assert.equal((compatibilityReport(home) as { registryCompatible: boolean }).registryCompatible, false);
    const original = readFileSync(path, 'utf8');
    writeFileSync(join(home, 'registry-transaction.json'), '{"pending":true}');
    assert.throws(() => readRegistry(home), /Unsupported skill registry version/);
    assert.equal(readFileSync(path, 'utf8'), original);
    assert.equal(readFileSync(join(home, 'registry-transaction.json'), 'utf8'), '{"pending":true}');
    writeFileSync(path, '{broken');
    const corrupt = compatibilityReport(home) as { registryState: string; detectedRegistrySchema: number | null };
    assert.equal(corrupt.registryState, 'invalid-or-corrupt');
    assert.equal(corrupt.detectedRegistrySchema, null);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('compatibility rejects oversized and linked metadata without following it', () => {
  const home = mkdtempSync(join(tmpdir(), 'harness-buddy-compat-bounds-'));
  const outside = mkdtempSync(join(tmpdir(), 'harness-buddy-compat-outside-'));
  try {
    const oversized = join(home, 'registry.json');
    writeFileSync(oversized, '');
    truncateSync(oversized, 16 * 1024 * 1024 + 1);
    assert.equal((compatibilityReport(home) as { registryState: string }).registryState, 'invalid-or-corrupt');
    const linked = join(home, 'registry.json');
    rmSync(linked);
    writeFileSync(join(outside, 'registry.json'), '{"version":4,"skills":[],"capabilities":[],"packageVersions":[]}');
    symlinkSync(join(outside, 'registry.json'), linked);
    const report = compatibilityReport(home) as { registryState: string; registryCompatible: boolean };
    assert.equal(report.registryState, 'invalid-or-corrupt');
    assert.equal(report.registryCompatible, false);
    assert.equal(readFileSync(join(outside, 'registry.json'), 'utf8').includes('version'), true);
  } finally { rmSync(home, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test('compatibility reports malformed journal structure without treating its payload as a pending registry', () => {
  const home = mkdtempSync(join(tmpdir(), 'harness-buddy-journal-shape-'));
  try {
    const path = join(home, 'registry-transaction.json');
    writeFileSync(path, JSON.stringify({ after: JSON.stringify({ version: 99, skills: [] }) }));
    let report = compatibilityReport(home) as { transactionJournalState: string; pendingRegistrySchema: number | null; recoveryRequired: boolean };
    assert.equal(report.transactionJournalState, 'invalid');
    assert.equal(report.pendingRegistrySchema, null);
    assert.equal(report.recoveryRequired, true);
    writeFileSync(path, JSON.stringify({ id: 'transaction-12345678-1234-1234-1234-123456789abc', expectedRevision: null, state: 'committing', before: null, after: JSON.stringify({ version: 99, skills: [] }), operations: [{}] }));
    report = compatibilityReport(home) as typeof report;
    assert.equal(report.transactionJournalState, 'invalid');
    assert.equal(report.pendingRegistrySchema, null);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
