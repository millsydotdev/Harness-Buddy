import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDependencyDeclarations, resolveDependencyLock, type DependencyCandidate } from './dependencies.js';

const logical = (tail: string): string => `pkg--${tail.padStart(32, '0')}`;
const content = (name: string, tail: string): string => `${name}--${tail.padStart(16, '0')}`;
const hash = (tail: string): string => tail.padStart(64, '0');
const candidate = (name: string, logicalId: string, tail: string, version: string | null, dependencies: DependencyCandidate['dependencies'] = [], manifestBytes = 100): DependencyCandidate => ({
  logicalId, name, contentId: content(name, tail), contentHash: hash(tail), version, dependencies, manifestBytes
});

test('dependency manifests preserve legacy names and parse explicit ranges and package identities', () => {
  const declarations = parseDependencyDeclarations(`---\nname: app\ndescription: App\ndependencies:\n  - notes\n  - name: engine\n    version: ^2.1.0\n  - logicalId: ${logical('1')}\n    version: ~1.4\n---\nInstructions`);
  assert.deepEqual(declarations, [
    { name: 'notes' },
    { name: 'engine', range: '^2.1.0' },
    { logicalId: logical('1'), range: '~1.4' }
  ]);
});

test('dependency lock chooses the highest compatible versions and has deterministic package order', () => {
  const app = candidate('app', logical('1'), '1', null, [{ name: 'engine', range: '^2.0.0' }, { name: 'notes', range: '>=1' }]);
  const engine1 = candidate('engine', logical('2'), '2', '2.1.0');
  const engine2 = candidate('engine', logical('2'), '3', '2.8.0');
  const notes = candidate('notes', logical('3'), '4', '1.2.0');
  const plan = resolveDependencyLock([{ logicalId: app.logicalId }], [app, engine1, notes, engine2]);
  assert.equal(plan.status, 'resolved');
  assert.deepEqual(plan.packages.map(item => [item.name, item.version]), [['app', null], ['engine', '2.8.0'], ['notes', '1.2.0']]);
  assert.deepEqual(plan.packages[0]?.dependencies.map(item => item.logicalId), [logical('2'), logical('3')]);
  assert.deepEqual(plan, resolveDependencyLock([{ logicalId: app.logicalId }], [notes, engine2, app, engine1]));
});

test('dependency lock reports missing, incompatible, ambiguous, cyclic, and bounded plans', () => {
  const app = candidate('app', logical('1'), '1', null, [{ name: 'missing' }]);
  const missing = resolveDependencyLock([{ logicalId: app.logicalId }], [app]);
  assert.equal(missing.status, 'conflict');
  assert.equal(missing.conflicts[0]?.kind, 'missing');

  const incompatibleApp = { ...app, dependencies: [{ name: 'engine', range: '^3.0.0' }] };
  const incompatible = resolveDependencyLock([{ logicalId: app.logicalId }], [incompatibleApp, candidate('engine', logical('2'), '2', '2.0.0')]);
  assert.equal(incompatible.conflicts[0]?.kind, 'incompatible');

  const ambiguousApp = { ...app, dependencies: [{ name: 'shared' }] };
  const ambiguous = resolveDependencyLock([{ logicalId: app.logicalId }], [ambiguousApp, candidate('shared', logical('2'), '2', '1.0.0'), candidate('shared', logical('3'), '3', '1.0.0')]);
  assert.equal(ambiguous.conflicts[0]?.kind, 'ambiguous');

  const a = candidate('a', logical('4'), '4', '1.0.0', [{ name: 'b' }]);
  const b = candidate('b', logical('5'), '5', '1.0.0', [{ name: 'a' }]);
  const cycle = resolveDependencyLock([{ logicalId: a.logicalId }], [a, b]);
  assert.equal(cycle.conflicts[0]?.kind, 'cycle');
  assert.equal(cycle.conflicts[0]?.candidates?.length, 3);

  assert.deepEqual(resolveDependencyLock([{ logicalId: a.logicalId }], [a, b], { maxPackages: 1 }), {
    schemaVersion: 1, status: 'incomplete', roots: [], packages: [], conflicts: [], reason: { reason: 'package-limit', maximum: 1 }
  });
  assert.equal(resolveDependencyLock([{ logicalId: a.logicalId }], [a], { maxBytes: 1 }).reason?.reason, 'byte-limit');
  const solo = candidate('solo', logical('6'), '6', '1.0.0');
  assert.equal(resolveDependencyLock([{ logicalId: solo.logicalId }], [solo], { maxCandidates: 1 }).status, 'resolved');
  assert.equal(resolveDependencyLock([{ logicalId: a.logicalId }], [a, b], { maxCandidates: 1 }).reason?.reason, 'candidate-limit');
});

test('dependency lock rejects incompatible constraints on one logical package', () => {
  const app = candidate('app', logical('1'), '1', null, [{ name: 'engine', range: '^1' }, { logicalId: logical('2'), range: '^2' }]);
  const engine = candidate('engine', logical('2'), '2', '2.1.0');
  const plan = resolveDependencyLock([{ logicalId: app.logicalId }], [app, engine]);
  assert.equal(plan.status, 'conflict');
  assert.equal(plan.conflicts[0]?.kind, 'incompatible');
  assert.equal(resolveDependencyLock([{ logicalId: engine.logicalId, range: '^3' }], [engine]).conflicts[0]?.kind, 'incompatible');
});
