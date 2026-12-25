import assert from 'node:assert/strict';
import { assertHardTermination } from './test_hard_termination.test-helper.js';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
import { applyPackageLifecycle, applyUntrustedRemoval, planPackageLifecycle, planUntrustedRemoval, type LifecycleIntent } from './lifecycle.js';
import { importSkills, scanSkills, setPreferredSkill, trustSkill } from './skills.js';
import { readRegistry, writeRegistry } from './store.js';

const roots: string[] = [];
const temp = (): string => { const path = realpathSync(mkdtempSync(join(tmpdir(), 'harness-buddy-purge-'))); roots.push(path); return path; };
afterEach(() => { for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true }); });

function addSkill(root: string, folder: string, name: string, body: string): void {
  const target = join(root, folder);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, 'SKILL.md'), body.startsWith('---\n') ? body : `---\nname: ${name}\ndescription: ${body.slice(0, 100)}\n---\n\n${body}\n`);
}

function importRoot(root: string, home: string) {
  return importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home);
}

function commit(home: string, intent: LifecycleIntent) {
  const plan = planPackageLifecycle(intent, home);
  if (plan.blockers.length) throw new Error(plan.blockers.join(' '));
  return applyPackageLifecycle(intent, plan.planId, home);
}

test('untrusted purge preview is hash-bound and CLI apply removes corrupt packages only after a fresh preview', () => {
  const home = temp(), root = temp(), cliHome = temp();
  addSkill(root, 'purge-target', 'purge-target', 'Untrusted purge target.');
  importRoot(root, home);
  const target = readRegistry(home).skills[0]!;
  writeFileSync(join(home, 'library', target.id, target.name, 'SKILL.md'), 'tampered untrusted instructions');
  const initial = planUntrustedRemoval(home);
  assert.deepEqual(initial.blockers, []);
  assert.equal(initial.packages[0]?.integrity, 'invalid');

  const run = (...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', ...args, '--json'], { encoding: 'utf8', env: { ...process.env, HOME: cliHome, HARNESS_BUDDY_HOME: home } });
  const preview = run('packages', 'purge-untrusted', '--dry-run');
  assert.equal(preview.status, 0, preview.stderr);
  const previewResult = JSON.parse(preview.stdout);
  assert.equal(previewResult.action, 'dry-run');
  assert.equal(previewResult.packages[0]?.integrity, 'invalid');
  assert.equal(readRegistry(home).skills.length, 1);

  addSkill(root, 'second-target', 'second-target', 'Second untrusted package.');
  importRoot(root, home);
  const stale = run('packages', 'purge-untrusted', '--apply', '--plan-id', initial.planId);
  assert.notEqual(stale.status, 0);
  assert.equal(JSON.parse(stale.stdout).error.code, 'STALE_PLAN');

  const fresh = planUntrustedRemoval(home);
  const applied = run('packages', 'purge-untrusted', '--apply', '--plan-id', fresh.planId);
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(JSON.parse(applied.stdout).removedPackages, 2);
  assert.equal(readRegistry(home).skills.length, 0);
  assert.equal(existsSync(join(home, 'library', target.id, target.name)), false);
});

test('untrusted purge blocks selected, pinned, preferred, and trusted-dependent packages', () => {
  const home = temp(), root = temp();
  addSkill(root, 'purge-target', 'purge-target', 'Untrusted purge target.');
  addSkill(root, 'trusted-dependent', 'trusted-dependent', '---\nname: trusted-dependent\ndescription: Depends on purge target.\ndependencies: [purge-target]\n---\n\nA trusted dependent.');
  importRoot(root, home);
  const registry = readRegistry(home), target = registry.skills.find(skill => skill.name === 'purge-target')!, dependent = registry.skills.find(skill => skill.name === 'trusted-dependent')!;
  const logicalId = registry.packageVersions.find(version => version.contentId === target.id)!.logicalId;
  trustSkill(target.id, home);
  setPreferredSkill(target.id, true, home);
  trustSkill(dependent.id, home);
  commit(home, { operation: 'select', logicalId, contentId: target.id });
  commit(home, { operation: 'pin', logicalId, contentId: target.id });
  const revoked = readRegistry(home);
  const revokedTarget = revoked.skills.find(skill => skill.id === target.id)!;
  revokedTarget.runtimeTrust = 'untrusted';
  delete revokedTarget.trustHash;
  writeRegistry(revoked, home);
  const plan = planUntrustedRemoval(home);
  assert.ok(plan.blockers.some(blocker => /selected or pinned/.test(blocker)));
  assert.ok(plan.blockers.some(blocker => /preferred skill list/.test(blocker)));
  assert.ok(plan.blockers.some(blocker => /depends on an untrusted package/.test(blocker)));
  assert.throws(() => applyUntrustedRemoval(plan.planId, home), /selected or pinned|preferred|depends/);
  assert.equal(readRegistry(home).skills.length, 2);
});

test('real child termination during corrupt untrusted purge recovers the committed removal', () => {
  const home = temp(), root = temp();
  addSkill(root, 'purge-crash', 'purge-crash', 'Corrupt crash recovery target.');
  importRoot(root, home);
  const record = readRegistry(home).skills[0]!;
  const packagePath = join(home, 'library', record.id, record.name);
  writeFileSync(join(packagePath, 'SKILL.md'), 'corrupt but untrusted');
  const plan = planUntrustedRemoval(home);
  assert.equal(plan.packages[0]?.integrity, 'invalid');
  const lifecycleUrl = JSON.stringify(new URL('./lifecycle.js', import.meta.url).href);
  const code = `import {applyUntrustedRemoval} from ${lifecycleUrl}; applyUntrustedRemoval(${JSON.stringify(plan.planId)},process.env.HARNESS_BUDDY_HOME);`;
  const killed = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home, HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_FAULT: 'after-original-moved', HARNESS_BUDDY_TEST_FAULT_MODE: 'kill' } });
  assertHardTermination(killed, 'after-original-moved');
  const recovered = readRegistry(home);
  assert.equal(recovered.skills.some(item => item.id === record.id), false);
  assert.equal(recovered.packageVersions.some(item => item.contentId === record.id), false);
  assert.equal(existsSync(packagePath), false);
  assert.equal(existsSync(join(home, 'registry-transaction.json')), false);
});
