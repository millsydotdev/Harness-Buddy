import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { parseDependencyDeclarations, resolveDependencyLock, type DependencyCandidate } from './dependencies.js';
import { nativeCatalogueDependencyLimits } from './native_catalogue.js';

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

test('dependency lock preserves canonical SemVer build metadata', () => {
  const build = candidate('engine', logical('2'), '2', '3.0.0+build.5');
  const plan = resolveDependencyLock([{ logicalId: build.logicalId }], [build]);
  assert.equal(plan.status, 'resolved');
  assert.equal(plan.packages[0]?.version, '3.0.0+build.5');
});

test('dependency lock resolves distinct versions that share identical package content', () => {
  const older = candidate('engine', logical('2'), '2', '1.0.0');
  const newer = { ...older, version: '1.1.0' };
  const plan = resolveDependencyLock([{ logicalId: older.logicalId, range: '1.x' }], [older, newer]);
  assert.equal(plan.status, 'resolved');
  assert.equal(plan.packages[0]?.contentId, older.contentId);
  assert.equal(plan.packages[0]?.version, '1.1.0');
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

  const boundedRoot = candidate('root', logical('7'), '7', null, [{ name: 'child' }]);
  const boundedChild = candidate('child', logical('8'), '8', '1.0.0');
  const bounded = resolveDependencyLock([{ logicalId: boundedRoot.logicalId }], [boundedRoot, boundedChild], { maxPackages: 1 });
  assert.equal(bounded.status, 'incomplete');
  assert.equal(bounded.reason?.reason, 'package-limit');
  const solo = candidate('solo', logical('6'), '6', '1.0.0');
  assert.equal(resolveDependencyLock([{ logicalId: solo.logicalId }], [solo], { maxCandidates: 1 }).status, 'resolved');
  assert.equal(resolveDependencyLock([{ logicalId: a.logicalId }], [a, b], { maxCandidates: 1 }).reason?.reason, 'candidate-limit');
  assert.equal(resolveDependencyLock([{ logicalId: boundedRoot.logicalId }], [boundedRoot, boundedChild], { maxManifestBytes: 1 }).reason?.reason, 'manifest-byte-limit');
  const leaf = candidate('leaf', logical('9'), '9', '1.0.0');
  const middle = candidate('middle', logical('8'), '8', null, [{ name: 'leaf' }]);
  const deep = candidate('deep', logical('7'), '7', null, [{ name: 'middle' }]);
  assert.equal(resolveDependencyLock([{ logicalId: deep.logicalId }], [deep, middle, leaf], { maxDepth: 1 }).reason?.reason, 'depth-limit');
  assert.equal(resolveDependencyLock([{ logicalId: deep.logicalId }], [deep, middle, leaf], { maxEdges: 1 }).reason?.reason, 'edge-limit');
  assert.equal(resolveDependencyLock([{ logicalId: solo.logicalId }], [{ ...solo, instructionTokens: 2 }], { maxInstructionTokens: 1 }).reason?.reason, 'instruction-token-limit');
});

test('dependency lock rejects incompatible constraints on one logical package', () => {
  const app = candidate('app', logical('1'), '1', null, [{ name: 'engine', range: '^1' }, { logicalId: logical('2'), range: '^2' }]);
  const engine = candidate('engine', logical('2'), '2', '2.1.0');
  const plan = resolveDependencyLock([{ logicalId: app.logicalId }], [app, engine]);
  assert.equal(plan.status, 'conflict');
  assert.equal(plan.conflicts[0]?.kind, 'incompatible');
  assert.equal(resolveDependencyLock([{ logicalId: engine.logicalId, range: '^3' }], [engine]).conflicts[0]?.kind, 'incompatible');
});

test('dependency lock backtracks from the highest version to satisfy transitive constraints', () => {
  const root = candidate('root', logical('1'), '1', null, [{ name: 'engine', range: '^1' }, { name: 'plugin' }]);
  const plugin = candidate('plugin', logical('3'), '3', '1.0.0', [{ logicalId: logical('2'), range: '<1.5.0' }]);
  const latest = candidate('engine', logical('2'), '4', '1.9.0');
  const compatible = candidate('engine', logical('2'), '5', '1.2.0');
  const plan = resolveDependencyLock([{ logicalId: root.logicalId }], [root, plugin, latest, compatible]);
  assert.equal(plan.status, 'resolved');
  assert.equal(plan.packages.find(item => item.logicalId === logical('2'))?.version, '1.2.0');
});

test('dependency locks keep independent byte budgets and reject conflicts and prereleases correctly', () => {
  const app = { ...candidate('app', logical('1'), '1', null, [{ name: 'engine', range: '^1.0.0' }]), packageBytes: 500, resourceBytes: 90, executableBytes: 10, instructionTokens: 20 };
  const stable = { ...candidate('engine', logical('2'), '2', '1.4.0'), packageBytes: 700, resourceBytes: 40, executableBytes: 5, instructionTokens: 30 };
  const prerelease = candidate('engine', logical('2'), '3', '2.0.0-beta.1');
  const plan = resolveDependencyLock([{ logicalId: app.logicalId }], [app, stable, prerelease]);
  assert.equal(plan.status, 'resolved');
  assert.equal(plan.packages.find(item => item.logicalId === logical('2'))?.version, '1.4.0');
  assert.deepEqual([plan.usage.manifestBytes, plan.usage.packageBytes, plan.usage.resourceBytes, plan.usage.executableBytes, plan.usage.instructionTokens], [200, 1200, 130, 15, 50]);
  const resourceLimited = resolveDependencyLock([{ logicalId: app.logicalId }], [app, stable], { maxResourceBytes: 100 });
  assert.equal(resourceLimited.reason?.reason, 'resource-byte-limit');
  assert.equal(resourceLimited.usage.resourceBytes, 130);
  const packageLimited = resolveDependencyLock([{ logicalId: app.logicalId }], [app, stable], { maxPackageBytes: 1000 });
  assert.equal(packageLimited.reason?.reason, 'package-byte-limit');
  assert.equal(packageLimited.usage.packageBytes, 1200);
  assert.throws(() => resolveDependencyLock([{ logicalId: app.logicalId }], [app, stable], { maxPackages: 501 }), /no greater than 500/);
  const conflict = resolveDependencyLock([{ logicalId: app.logicalId }], [app, { ...stable, conflicts: ['app'] }]);
  assert.equal(conflict.conflicts[0]?.kind, 'explicit-conflict');
  const prereleaseOnly = resolveDependencyLock([{ logicalId: app.logicalId }], [{ ...app, dependencies: [{ name: 'engine', range: '^2.0.0' }] }, prerelease]);
  assert.equal(prereleaseOnly.conflicts[0]?.kind, 'incompatible');
});

test('native catalogue dependency limits scale to 500 roots without applying a task token budget', () => {
  const rows = Array.from({ length: 500 }, (_, index) => candidate(`skill-${index}`, logical(String(index + 1)), String(index + 1), '1.0.0', [], 100));
  rows.forEach(row => { row.instructionTokens = 20_000; });
  for (const size of [1, 32, 33, 100, 500]) {
    const roots = rows.slice(0, size).map(row => ({ logicalId: row.logicalId }));
    const started = performance.now();
    const plan = resolveDependencyLock(roots, rows, nativeCatalogueDependencyLimits);
    assert.equal(plan.status, 'resolved', `${size} roots; ${JSON.stringify(plan.reason)}`);
    assert.equal(plan.packages.length, size);
    assert.ok(performance.now() - started < 5_000, `${size} root planning exceeded five seconds`);
  }
  assert.throws(() => resolveDependencyLock(rows.map(row => ({ logicalId: row.logicalId })).concat({ logicalId: logical('501') }), rows, nativeCatalogueDependencyLimits), /between 1 and 500 root packages/);
});

test('dependency identities stay scoped and exhaustion never claims an unsatisfied graph', () => {
  const sharedA = candidate('notes', logical('2'), '2', '1.0.0');
  const sharedB = { ...sharedA, logicalId: logical('3') };
  const app = candidate('app', logical('1'), '1', null, [{ logicalId: sharedB.logicalId }]);
  const scoped = resolveDependencyLock([{ logicalId: app.logicalId }], [app, sharedA, sharedB]);
  assert.equal(scoped.status, 'resolved');
  assert.equal(scoped.packages.find(item => item.name === 'notes')?.logicalId, sharedB.logicalId);
  const ambiguous = resolveDependencyLock([{ contentId: sharedA.contentId }], [sharedA, sharedB]);
  assert.equal(ambiguous.conflicts[0]?.kind, 'ambiguous');
  assert.deepEqual(ambiguous.roots, [{ contentId: sharedA.contentId }]);
  const missing = resolveDependencyLock([{ contentId: content('missing', '6') }], []);
  assert.deepEqual(missing.roots, [{ contentId: content('missing', '6') }]);
  const unavailable = resolveDependencyLock([{ logicalId: sharedA.logicalId }], [{ ...sharedA, eligible: false, unavailableReason: 'permission-denied' }]);
  assert.equal(unavailable.conflicts[0]?.kind, 'unavailable');
  const complex = candidate('complex', logical('4'), '4', null, [{ name: 'leaf' }]);
  const bounded = resolveDependencyLock([{ logicalId: complex.logicalId }], [complex, candidate('leaf', logical('5'), '5', '1.0.0')], { maxSolverSteps: 1 });
  assert.equal(bounded.status, 'incomplete');
  assert.equal(bounded.reason?.reason, 'solver-limit');
});

test('catalogue planning preserves shared-content budgets and deterministic late directed conflicts', () => {
  const a = { ...candidate('shared-a', logical('1'), '1', '1.0.0'), manifestBytes: 20, packageBytes: 30, resourceBytes: 4, executableBytes: 1, instructionTokens: 10 };
  const b = { ...a, logicalId: logical('2'), manifestBytes: 40, packageBytes: 60, resourceBytes: 8, executableBytes: 2, instructionTokens: 20 };
  const c = { ...candidate('last', logical('3'), '3', '1.0.0'), manifestBytes: 50, packageBytes: 70, resourceBytes: 9, executableBytes: 3, instructionTokens: 30 };
  const roots = [a,b,c].map(row => ({logicalId:row.logicalId}));
  const plan = resolveDependencyLock(roots,[a,b,c]);
  assert.equal(plan.status,'resolved');
  assert.deepEqual([plan.usage.packages,plan.usage.depth,plan.usage.edges,plan.usage.manifestBytes,plan.usage.packageBytes,plan.usage.resourceBytes,plan.usage.executableBytes,plan.usage.instructionTokens],[3,0,0,90,130,17,5,50]);
  const late = resolveDependencyLock(roots,[a,b,{...c,conflicts:[a.logicalId,b.logicalId]}]);
  assert.equal(late.status,'conflict');
  // Both earlier declarations match, but the originally sorted first pair
  // remains authoritative, including a reverse-direction conflict.
  assert.deepEqual(late.conflicts[0],{kind:'explicit-conflict',dependency:c.logicalId,logicalId:c.logicalId,candidates:[c.contentId,a.contentId]});
});
