import assert from 'node:assert/strict';
import { assertHardTermination } from './test_hard_termination.test-helper.js';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
import { importSkills, quarantineSkill, scanSkills, setPreferredSkill, setSkillPermission, trustSkill, trustedSkill } from './skills.js';
import { readRegistry, searchIndex, writeRegistry } from './store.js';
import { applyPackageLifecycle, diffPackageVersions, packageLifecycleStatus, planPackageLifecycle, type LifecycleIntent } from './lifecycle.js';

const roots: string[] = [];
const temp = (): string => { const path = realpathSync(mkdtempSync(join(tmpdir(), 'harness-buddy-lifecycle-'))); roots.push(path); return path; };
afterEach(() => { for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true }); });

function addSkill(root: string, folder: string, name: string, body: string, resources: Record<string, string> = {}): void {
  const target = join(root, folder);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, 'SKILL.md'), body.startsWith('---\n') ? body : `---\nname: ${name}\ndescription: ${body.slice(0, 100)}\n---\n\n${body}\n`);
  for (const [path, content] of Object.entries(resources)) { const file = join(target, path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, content); }
}

function importRoot(root: string, home: string) {
  return importSkills(scanSkills(temp(), [{ path: root, harness: 'fixture' }]), home);
}

function commit(home: string, intent: LifecycleIntent) {
  const plan = planPackageLifecycle(intent, home);
  if (plan.blockers.length) throw new Error(plan.blockers.join(' '));
  return applyPackageLifecycle(intent, plan.planId, home);
}

test('registry v4 without lifecycle metadata keeps legacy trust-eligible behavior', () => {
  const home = temp(), root = temp();
  addSkill(root, 'legacy-skill', 'legacy-skill', 'A legacy trusted package.');
  importRoot(root, home);
  const id = readRegistry(home).skills[0]!.id;
  trustSkill(id, home);
  const registry = readRegistry(home);
  delete registry.packageLifecycle;
  writeRegistry(registry, home);
  assert.equal(trustedSkill(id, home).skill.id, id);
  assert.ok(searchIndex('legacy trusted package', 20, home, true).some(hit => hit.id === id));
});

test('explicit selection restricts a logical package and newly imported versions do not replace it', () => {
  const home = temp(), root = temp();
  addSkill(root, 'alpha', 'alpha', 'Alpha version one instructions.');
  importRoot(root, home);
  const first = readRegistry(home).skills[0]!;
  trustSkill(first.id, home);
  addSkill(root, 'alpha', 'alpha', 'Alpha version two instructions.');
  importRoot(root, home);
  const second = readRegistry(home).skills.find(record => record.id !== first.id)!;
  trustSkill(second.id, home);
  const logicalId = readRegistry(home).packageVersions[0]!.logicalId;
  commit(home, { operation: 'select', logicalId, contentId: first.id });
  assert.equal(trustedSkill(first.id, home).skill.id, first.id);
  assert.throws(() => trustedSkill(second.id, home), /not-selected-or-archived/);
  assert.ok(searchIndex('alpha', 20, home, true).some(hit => hit.id === first.id));
  assert.ok(!searchIndex('alpha', 20, home, true).some(hit => hit.id === second.id));
  addSkill(root, 'alpha', 'alpha', 'Alpha version three instructions.');
  importRoot(root, home);
  const third = readRegistry(home).skills.find(record => record.description.includes('three'))!;
  trustSkill(third.id, home);
  assert.equal(readRegistry(home).packageLifecycle?.packages[logicalId]?.selectedContentId, first.id);
  assert.throws(() => trustedSkill(third.id, home), /not-selected-or-archived/);
});

test('selection cannot grant trust, restore revoked permission, or activate quarantined content', () => {
  const home = temp(), root = temp();
  addSkill(root, 'draft-skill', 'draft-skill', 'Untrusted package contents.');
  importRoot(root, home);
  const draft = readRegistry(home).skills[0]!;
  const logical = readRegistry(home).packageVersions[0]!.logicalId;
  commit(home, { operation: 'select', logicalId: logical, contentId: draft.id });
  assert.throws(() => trustedSkill(draft.id, home), /not trusted for runtime use/);
  trustSkill(draft.id, home);
  assert.equal(trustedSkill(draft.id, home).skill.id, draft.id);
  setSkillPermission(draft.id, 'instructionLoading', false, home);
  assert.throws(() => trustedSkill(draft.id, home), /not trusted for runtime use/);
  setSkillPermission(draft.id, 'instructionLoading', true, home);
  quarantineSkill(draft.id, home);
  assert.throws(() => trustedSkill(draft.id, home), /quarantined/);
  const blocked = planPackageLifecycle({ operation: 'select', logicalId: logical, contentId: draft.id }, home);
  assert.match(blocked.blockers.join(' '), /Quarantined/);
  assert.throws(() => applyPackageLifecycle({ operation: 'select', logicalId: logical, contentId: draft.id }, blocked.planId, home), /Quarantined/);
});

test('pins block replacement until deliberate unpin and archived versions stay excluded', () => {
  const home = temp(), root = temp();
  addSkill(root, 'pin-skill', 'pin-skill', 'Pin version one.');
  importRoot(root, home);
  const first = readRegistry(home).skills[0]!;
  trustSkill(first.id, home);
  addSkill(root, 'pin-skill', 'pin-skill', 'Pin version two.');
  importRoot(root, home);
  const second = readRegistry(home).skills.find(record => record.id !== first.id)!;
  trustSkill(second.id, home);
  const registry = readRegistry(home), logical = registry.packageVersions[0]!.logicalId;
  commit(home, { operation: 'select', logicalId: logical, contentId: first.id });
  commit(home, { operation: 'pin', logicalId: logical, contentId: first.id });
  const blocked = planPackageLifecycle({ operation: 'select', logicalId: logical, contentId: second.id }, home);
  assert.match(blocked.blockers.join(' '), /pinned/);
  commit(home, { operation: 'unpin', logicalId: logical });
  commit(home, { operation: 'select', logicalId: logical, contentId: second.id });
  commit(home, { operation: 'archive', logicalId: logical, contentId: first.id });
  assert.throws(() => trustedSkill(first.id, home), /not-selected-or-archived/);
  commit(home, { operation: 'unarchive', logicalId: logical, contentId: first.id });
  assert.throws(() => trustedSkill(first.id, home), /not-selected-or-archived/);
  assert.equal(packageLifecycleStatus(logical, home).selectedContentId, second.id);
});

test('shared immutable content remains available through another selected identity and identity-specific loads stay scoped', () => {
  const home = temp(), rootA = temp(), rootB = temp();
  const body = 'Shared exact content used by independent source identities.';
  addSkill(rootA, 'shared-skill', 'shared-skill', body);
  addSkill(rootB, 'shared-skill', 'shared-skill', body);
  importRoot(rootA, home);
  const scanB = scanSkills(temp(), [{ path: rootB, harness: 'fixture' }]);
  scanB.skills[0]!.provenance = { sourceType: 'npm', canonicalSource: 'npm:@shared/shared-skill', declaredVersion: '1.0.0', contentHash: scanB.skills[0]!.sha256, acquiredAt: new Date().toISOString(), verification: 'content-hash' };
  importSkills(scanB, home);
  const registry = readRegistry(home), id = registry.skills[0]!.id;
  trustSkill(id, home);
  const logicalA = registry.packageVersions[0]!.logicalId;
  const logicalB = registry.packageVersions.find(row => row.logicalId !== logicalA)!.logicalId;
  commit(home, { operation: 'select', logicalId: logicalA, contentId: id });
  commit(home, { operation: 'select', logicalId: logicalB, contentId: id });
  commit(home, { operation: 'deselect', logicalId: logicalA });
  assert.throws(() => trustedSkill(id, home, logicalA), /not-selected-or-archived/);
  assert.equal(trustedSkill(id, home, logicalB).skill.id, id);
  assert.equal(trustedSkill(id, home).skill.id, id);
  const plan = planPackageLifecycle({ operation: 'uninstall', logicalId: logicalA, contentId: id }, home);
  assert.equal((plan.effects.sharedContentReferences as unknown[]).length, 1);
  assert.deepEqual(plan.effects.filesEligibleForRemoval, []);
  applyPackageLifecycle({ operation: 'uninstall', logicalId: logicalA, contentId: id }, plan.planId, home);
  assert.equal(existsSync(join(home, 'library', id, 'shared-skill', 'SKILL.md')), true);
  importRoot(rootA, home);
  assert.throws(() => trustedSkill(id, home, logicalA), /not-selected-or-archived/);
  assert.equal(trustedSkill(id, home, logicalB).skill.id, id);
});

test('uninstall blocks selected, pinned, dependency and preferred references and removes final trust on final uninstall', () => {
  const home = temp(), root = temp();
  addSkill(root, 'target-skill', 'target-skill', 'Target package used by dependent clients.');
  addSkill(root, 'dependent-skill', 'dependent-skill', '---\nname: dependent-skill\ndescription: Depends on target.\ndependencies: [target-skill]\n---\n\nA dependent.');
  importRoot(root, home);
  const registry = readRegistry(home), target = registry.skills.find(skill => skill.name === 'target-skill')!;
  const logical = registry.packageVersions.find(row => row.contentId === target.id)!.logicalId;
  const blocked = planPackageLifecycle({ operation: 'uninstall', logicalId: logical, contentId: target.id }, home);
  assert.match(blocked.blockers.join(' '), /dependency/);
  assert.ok(blocked.expectedRevision);
  assert.ok((blocked.effects.dependencyReferences as unknown[]).length > 0);
  const dependency = registry.skills.find(skill => skill.name === 'dependent-skill')!;
  const remaining = readRegistry(home);
  remaining.skills = remaining.skills.filter(skill => skill.id !== dependency.id);
  remaining.packageVersions = remaining.packageVersions.filter(row => row.contentId !== dependency.id);
  writeRegistry(remaining, home, undefined, { id: 'transaction-123e4567-e89b-42d3-a456-426614174000', operations: [{ kind: 'remove', target: `library/${dependency.id}/${dependency.name}`, rollback: `transactions/transaction-123e4567-e89b-42d3-a456-426614174000/rollback/${dependency.id}/${dependency.name}` }] });
  trustSkill(target.id, home);
  setPreferredSkill(target.id, true, home);
  assert.match(planPackageLifecycle({ operation: 'uninstall', logicalId: logical, contentId: target.id }, home).blockers.join(' '), /preferred/);
  const policy = readRegistry(home);
  policy.trustPolicy!.preferredSkills = [];
  writeRegistry(policy, home);
  commit(home, { operation: 'uninstall', logicalId: logical, contentId: target.id });
  assert.equal(readRegistry(home).skills.some(skill => skill.id === target.id), false);
  addSkill(root, 'target-skill', 'target-skill', 'Target package used by dependent clients.');
  importRoot(root, home);
  const reinstalled = readRegistry(home).skills.find(skill => skill.name === 'target-skill')!;
  assert.equal(reinstalled.id, target.id);
  assert.equal(reinstalled.runtimeTrust, 'untrusted');
  assert.equal(reinstalled.trustHash, undefined);
});

test('uninstall recognizes logical-ID dependency declarations', () => {
  const home = temp(), root = temp();
  addSkill(root, 'target-skill', 'target-skill', 'Target package for structured references.');
  importRoot(root, home);
  const target = readRegistry(home).skills[0]!;
  const logicalId = readRegistry(home).packageVersions.find(row => row.contentId === target.id)!.logicalId;
  addSkill(root, 'dependent-skill', 'dependent-skill', `---\nname: dependent-skill\ndescription: Uses a logical package dependency.\ndependencies:\n  - logicalId: ${logicalId}\n    range: ^1.0.0\n---\n\nA dependent.`);
  importRoot(root, home);
  const plan = planPackageLifecycle({ operation: 'uninstall', logicalId, contentId: target.id }, home);
  assert.match(plan.blockers.join(' '), /dependency/);
});

test('dependency lock CLI resolves only integrity-checked runtime-eligible packages', () => {
  const home = temp(), root = temp();
  addSkill(root, 'target-skill', 'target-skill', 'Target package instructions.');
  importRoot(root, home);
  const target = readRegistry(home).skills[0]!;
  const logicalId = readRegistry(home).packageVersions.find(row => row.contentId === target.id)!.logicalId;
  addSkill(root, 'dependent-skill', 'dependent-skill', `---\nname: dependent-skill\ndescription: Uses the target package.\ndependencies:\n  - logicalId: ${logicalId}\n---\n\nA dependent.`);
  importRoot(root, home);
  const dependent = readRegistry(home).skills.find(skill => skill.name === 'dependent-skill')!;
  const dependentLogicalId = readRegistry(home).packageVersions.find(row => row.contentId === dependent.id)!.logicalId;
  trustSkill(target.id, home);
  trustSkill(dependent.id, home);
  const result = spawnSync(process.execPath, ['dist/cli.js', 'dependencies', 'resolve', dependentLogicalId, '--json'], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home } });
  assert.equal(result.status, 0, result.stderr);
  const lock = JSON.parse(result.stdout) as { status: string; packages: { contentId: string }[] };
  assert.equal(lock.status, 'resolved');
  assert.deepEqual(lock.packages.map(item => item.contentId).sort(), [target.id, dependent.id].sort());
});

test('deselect permits final uninstall and a stale plan cannot overwrite a trust change', () => {
  const home = temp(), root = temp();
  addSkill(root, 'solo-skill', 'solo-skill', 'A one-version selected package.');
  importRoot(root, home);
  const record = readRegistry(home).skills[0]!, logical = readRegistry(home).packageVersions[0]!.logicalId;
  trustSkill(record.id, home);
  commit(home, { operation: 'select', logicalId: logical, contentId: record.id });
  assert.match(planPackageLifecycle({ operation: 'uninstall', logicalId: logical, contentId: record.id }, home).blockers.join(' '), /selected/);
  commit(home, { operation: 'deselect', logicalId: logical });
  const stale = planPackageLifecycle({ operation: 'uninstall', logicalId: logical, contentId: record.id }, home);
  setSkillPermission(record.id, 'supportingResources', true, home);
  assert.throws(() => applyPackageLifecycle({ operation: 'uninstall', logicalId: logical, contentId: record.id }, stale.planId, home), /stale/);
  commit(home, { operation: 'uninstall', logicalId: logical, contentId: record.id });
  assert.equal(existsSync(join(home, 'library', record.id, record.name)), false);
  assert.equal(readRegistry(home).trustPolicy?.skills[record.id], undefined);
});

test('rollback requires a previous installed trusted version and never restores revoked approval', () => {
  const home = temp(), root = temp();
  addSkill(root, 'rollback-skill', 'rollback-skill', 'Older rollback instructions.');
  importRoot(root, home);
  const older = readRegistry(home).skills[0]!;
  addSkill(root, 'rollback-skill', 'rollback-skill', 'Newer rollback instructions.');
  importRoot(root, home);
  let registry = readRegistry(home);
  const newer = registry.skills.find(skill => skill.id !== older.id)!;
  const logical = registry.packageVersions[0]!.logicalId;
  registry.packageVersions.find(row => row.contentId === older.id)!.version = '1.0.0';
  registry.packageVersions.find(row => row.contentId === newer.id)!.version = '2.0.0';
  writeRegistry(registry, home);
  trustSkill(older.id, home); trustSkill(newer.id, home);
  commit(home, { operation: 'select', logicalId: logical, contentId: newer.id });
  commit(home, { operation: 'rollback', logicalId: logical, contentId: older.id });
  assert.equal(packageLifecycleStatus(logical, home).selectedContentId, older.id);
  setSkillPermission(newer.id, 'instructionLoading', false, home);
  const denied = planPackageLifecycle({ operation: 'rollback', logicalId: logical, contentId: newer.id }, home);
  assert.match(denied.blockers.join(' '), /trust and instruction permission|not trusted/i);
  assert.throws(() => trustedSkill(newer.id, home), /not trusted for runtime use/);
});

test('package diff is integrity-checked, redacted and bounded with metadata and trust changes', () => {
  const home = temp(), root = temp();
  addSkill(root, 'diff-skill', 'diff-skill', 'First instructions line.', { 'references/api-notes.md': 'old text\n' });
  importRoot(root, home);
  const oldSkill = readRegistry(home).skills[0]!;
  addSkill(root, 'diff-skill', 'diff-skill', 'Second instructions line.', { 'references/api-notes.md': 'new text\n' });
  importRoot(root, home);
  const newSkill = readRegistry(home).skills.find(skill => skill.id !== oldSkill.id)!;
  trustSkill(oldSkill!.id, home);
  const diff = diffPackageVersions(oldSkill.id, newSkill.id, home, 0, 1) as { files: { path: string; textDiff?: unknown }[]; nextOffset: number | null; summary: { changedInstructions: number; changedSupportingResources: number }; metadata: { old: { trust: { runtimeTrust: string } } } };
  assert.equal(diff.files.length, 1);
  assert.equal(diff.nextOffset, 1);
  assert.ok(diff.summary.changedInstructions > 0);
  assert.ok(diff.summary.changedSupportingResources > 0);
  assert.ok(!JSON.stringify(diff).includes(root));
  const all = diffPackageVersions(oldSkill.id, newSkill.id, home, 0, 20) as { files: { path: string; textDiff?: unknown }[] };
  assert.ok(all.files.some(file => file.path === 'references/api-notes.md'));
  assert.ok(all.files.some(file => file.path === 'SKILL.md' && file.textDiff));
  const tamperedPath = join(home, 'library', oldSkill.id, oldSkill.name, 'SKILL.md');
  writeFileSync(tamperedPath, 'changed after registration');
  assert.throws(() => diffPackageVersions(oldSkill.id, newSkill.id, home), /integrity/);
});

test('CLI package inspection paginates and MCP keeps package diff out of runtime tools', () => {
  const home = temp(), root = temp(), harnessHome = temp();
  addSkill(root, 'page-skill', 'page-skill', 'Page one contents.');
  importRoot(root, home);
  addSkill(root, 'page-skill', 'page-skill', 'Page two contents.');
  importRoot(root, home);
  const registry = readRegistry(home), logical = registry.packageVersions[0]!.logicalId;
  commit(home, { operation: 'select', logicalId: logical, contentId: registry.skills[0]!.id });
  const run = (...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', ...args, '--json'], { encoding: 'utf8', env: { ...process.env, HOME: harnessHome, HARNESS_BUDDY_HOME: home } });
  const first = run('packages', 'versions', logical, '--limit', '1');
  assert.equal(first.status, 0, first.stderr);
  const firstPage = JSON.parse(first.stdout);
  assert.equal(firstPage.versions.length, 1);
  assert.equal(firstPage.nextOffset, 1);
  const historyPage = run('packages', 'history', logical, '--limit', '1');
  assert.equal(historyPage.status, 0, historyPage.stderr);
  assert.equal(JSON.parse(historyPage.stdout).events.length, 1);
  assert.ok(Number.isSafeInteger(JSON.parse(historyPage.stdout).total));
  const input = [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'package_diff', arguments: { oldContentId: registry.skills[0]!.id, newContentId: registry.skills[1]!.id } } }].map(message => JSON.stringify(message)).join('\n') + '\n';
  for (const [mode, admin] of [['runtime', false], ['admin', true]]) {
    const server = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve', ...(admin ? ['--admin'] : [])], { encoding: 'utf8', input, env: { ...process.env, HOME: harnessHome, HARNESS_BUDDY_HOME: home } });
    assert.equal(server.status, 0, server.stderr);
    const messages = server.stdout.trim().split('\n').map(message => JSON.parse(message));
    const listed = messages.find(message => message.id === 2).result.tools.map((tool: { name: string }) => tool.name);
    assert.equal(listed.includes('package_diff'), admin);
    if (!admin) assert.equal(messages.find(message => message.id === 3).result.isError, true);
  }
});

test('real child termination during last-reference uninstall recovers the package and registry atomically', () => {
  const home = temp(), root = temp();
  addSkill(root, 'crash-skill', 'crash-skill', 'Crash recovery target.');
  importRoot(root, home);
  const registry = readRegistry(home), skill = registry.skills[0]!, logicalId = registry.packageVersions[0]!.logicalId;
  const intent: LifecycleIntent = { operation: 'uninstall', logicalId, contentId: skill.id };
  const plan = planPackageLifecycle(intent, home);
  const code = `import {applyPackageLifecycle} from ${JSON.stringify(new URL('./lifecycle.js', import.meta.url).href)}; applyPackageLifecycle(${JSON.stringify(intent)},${JSON.stringify(plan.planId)},process.env.HARNESS_BUDDY_HOME);`;
  const killed = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home, HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_FAULT: 'after-original-moved', HARNESS_BUDDY_TEST_FAULT_MODE: 'kill' } });
  assertHardTermination(killed, 'after-original-moved');
  const recovered = readRegistry(home);
  assert.equal(recovered.skills.some(item => item.id === skill.id), false);
  assert.equal(recovered.packageVersions.some(row => row.contentId === skill.id), false);
  assert.equal(existsSync(join(home, 'library', skill.id, skill.name)), false);
  assert.equal(JSON.parse(readFileSync(join(home, 'registry.json'), 'utf8')).packageLifecycle.history.at(-1).operation, 'uninstall');
});

test('competing child-process trust and selection changes preserve both state or reject the stale selection', async () => {
  const home = temp(), root = temp();
  addSkill(root, 'race-skill', 'race-skill', 'Competing state target.');
  importRoot(root, home);
  const record = readRegistry(home).skills[0]!, logicalId = readRegistry(home).packageVersions[0]!.logicalId;
  const intent: LifecycleIntent = { operation: 'select', logicalId, contentId: record.id };
  const plan = planPackageLifecycle(intent, home);
  const lifecycleUrl = JSON.stringify(new URL('./lifecycle.js', import.meta.url).href);
  const skillsUrl = JSON.stringify(new URL('./skills.js', import.meta.url).href);
  const children = [
    { code: `import {applyPackageLifecycle} from ${lifecycleUrl}; try { applyPackageLifecycle(${JSON.stringify(intent)},${JSON.stringify(plan.planId)},process.env.HARNESS_BUDDY_HOME); process.exit(0); } catch (error) { process.stderr.write(String(error)); process.exit(2); }` },
    { code: `import {quarantineSkill} from ${skillsUrl}; try { quarantineSkill(${JSON.stringify(record.id)},process.env.HARNESS_BUDDY_HOME); process.exit(0); } catch (error) { process.stderr.write(String(error)); process.exit(2); }` }
  ].map(({ code }) => spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, HARNESS_BUDDY_HOME: home } }));
  const results = await Promise.all(children.map(child => new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>(resolve => {
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.on('close', (code, signal) => resolve({ code, signal, stderr }));
  })));
  assert.ok(results.every(result => result.signal === null && (result.code === 0 || result.code === 2)), JSON.stringify(results));
  for (const result of results) if (result.code === 2) assert.match(result.stderr, /stale|registry changed|pending recovery|database is locked|busy/i);
  const codes = results.map(result => result.code);
  const final = readRegistry(home);
  assert.equal(final.skills.find(item => item.id === record.id)?.runtimeTrust, codes[1] === 0 ? 'quarantined' : 'untrusted');
  if (codes[0] === 0) assert.equal(final.packageLifecycle?.packages[logicalId]?.selectedContentId, record.id);
  else assert.equal(final.packageLifecycle?.packages[logicalId]?.selectedContentId, undefined);
  assert.throws(() => trustedSkill(record.id, home), /quarantined|not trusted for runtime use/);
});
