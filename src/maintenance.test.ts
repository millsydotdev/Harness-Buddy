import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { approveMemory, deleteMemory, listMemories, proposeMemory } from './memory.js';
import { deleteSkillFeedback, recentSkillFeedback, recordSkillFeedback } from './feedback.js';
import { createLocalBackup, restoreLocalBackup, verifyLocalBackup } from './maintenance.js';
import { importSkills, scanSkills, trustSkill, quarantineSkill } from './skills.js';
import { readRegistry } from './store.js';

const temporary: string[] = [];
const temp = (): string => { const path = mkdtempSync(join(tmpdir(), 'harness-buddy-maintenance-')); temporary.push(path); return path; };
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });

test('local backup verifies while unsafe in-place restore fails closed without changing live state', () => {
  const root = temp(); const skills = join(root, 'skills'); mkdirSync(skills);
  const packageDir = join(skills, 'review-checklist'); mkdirSync(packageDir);
  writeFileSync(join(packageDir, 'SKILL.md'), '---\nname: review-checklist\ndescription: Review changes safely.\n---\n\nCheck tests and risks.\n');
  const home = join(root, 'library');
  const skill = importSkills(scanSkills(skills, [{ path: skills, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  const proposal = proposeMemory({ scope: 'user', title: 'Review preference', body: 'Keep review findings concise.', home });
  approveMemory(proposal, home);
  const projectProposal = proposeMemory({ scope: 'project', title: 'Project convention', body: 'Use focused commits.', projectPath: root, home });
  approveMemory(projectProposal, home);
  const feedback = recordSkillFeedback({ caseId: 'review-case-01', harness: 'codex', outcome: 'pass', answerCheckStatus: 'not-evaluated', failedMustContainCount: 0, matchedMustNotContainCount: 0 }, home);
  const backup = createLocalBackup(home);
  quarantineSkill(skill.id, home);
  const memory = listMemories({ home })[0]!;
  deleteMemory(memory.id, home);
  assert.equal(deleteSkillFeedback(feedback.id, home), true);
  assert.deepEqual(recentSkillFeedback(10, home), []);

  assert.equal(verifyLocalBackup(backup.id, home).id, backup.id);
  const memoriesBeforeRestore = listMemories({ home }).map(item => item.id);
  assert.throws(() => restoreLocalBackup(backup.id, home), /In-place backup restore is disabled/);
  assert.equal(readRegistry(home).skills[0]?.runtimeTrust, 'quarantined');
  assert.deepEqual(listMemories({ home }).map(item => item.id), memoriesBeforeRestore);
  assert.deepEqual(recentSkillFeedback(10, home), []);
});

test('restore refuses a modified backup before changing the live library', () => {
  const root = temp(); const skills = join(root, 'skills'); mkdirSync(skills);
  const packageDir = join(skills, 'notes'); mkdirSync(packageDir);
  writeFileSync(join(packageDir, 'SKILL.md'), '---\nname: notes\ndescription: Capture notes.\n---\n\nKeep notes.\n');
  const home = join(root, 'library');
  importSkills(scanSkills(skills, [{ path: skills, harness: 'fixture' }]), home);
  const backup = createLocalBackup(home);
  const manifest = JSON.parse(readFileSync(backup.manifestPath, 'utf8')) as { files: { path: string }[] };
  const target = join(backup.path, 'payload', manifest.files.find(file => file.path === 'registry.json')!.path);
  writeFileSync(target, '{}');
  assert.throws(() => restoreLocalBackup(backup.id, home), /Backup integrity/);
  assert.equal(readRegistry(home).skills[0]?.name, 'notes');
});

test('maintenance CLI snapshots and verifies backups while in-place restore fails closed', () => {
  const root = temp(); const skills = join(root, 'skills'); mkdirSync(skills);
  const packageDir = join(skills, 'quickstart'); mkdirSync(packageDir);
  writeFileSync(join(packageDir, 'SKILL.md'), '---\nname: quickstart\ndescription: Set up a project.\n---\n\nCheck configuration.\n');
  const home = join(root, 'library');
  const skill = importSkills(scanSkills(skills, [{ path: skills, harness: 'fixture' }]), home).skills[0]!;
  const run = (...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', ...args, '--json'], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home } });
  const maintenance = run('maintenance', 'run');
  assert.equal(maintenance.status, 0, maintenance.stderr);
  const report = JSON.parse(maintenance.stdout) as { backup: { id: string }; validation: { valid: number }; index: { rebuilt: boolean } };
  assert.equal(report.validation.valid, 1);
  assert.equal(report.index.rebuilt, true);
  const repeated = run('maintenance', 'run');
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.equal((JSON.parse(repeated.stdout) as { backup: { id: string } }).backup.id, report.backup.id);
  const verified = run('maintenance', 'verify', report.backup.id);
  assert.equal(verified.status, 0, verified.stderr);
  const stages = run('maintenance', 'stages');
  assert.equal(stages.status, 0, stages.stderr);
  assert.deepEqual(JSON.parse(stages.stdout), { pendingRecovery: false, suspectedOrphanStages: [], truncated: false });
  quarantineSkill(skill.id, home);
  const restored = run('maintenance', 'restore', report.backup.id);
  assert.notEqual(restored.status, 0);
  assert.match(JSON.parse(restored.stdout).error.message, /In-place backup restore is disabled/);
  assert.equal(readRegistry(home).skills[0]?.runtimeTrust, 'quarantined');
});
