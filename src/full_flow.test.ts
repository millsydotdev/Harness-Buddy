import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { approveSource, installApprovedSkill, revokeSource, searchApprovedSources } from './approved_sources.js';
import { evaluateResolver } from './evaluation.js';
import { deleteSkillFeedback, recentSkillFeedback, recordSkillFeedback } from './feedback.js';
import { approveMemory, deleteMemory, listMemories, proposeMemory, searchMemories } from './memory.js';
import { createLocalBackup, restoreLocalBackup, verifyLocalBackup } from './maintenance.js';
import { reviewSkill } from './review.js';
import { readTrustedSkillResource, loadTrustedSkill, setSkillPermission, trustSkill, quarantineSkill } from './skills.js';

const temporary: string[] = [];
const temp = (): string => {
  const path = mkdtempSync(join(tmpdir(), 'harness-buddy-full-flow-'));
  temporary.push(path);
  return path;
};
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });

test('approved source flows through review and backup verification while unsafe in-place restore fails closed', async () => {
  const root = temp();
  const source = join(root, 'approved-source');
  const packageDir = join(source, 'release-notes');
  const home = join(root, 'private-library');
  mkdirSync(join(packageDir, 'references'), { recursive: true });
  writeFileSync(join(packageDir, 'SKILL.md'), '---\nname: release-notes\ndescription: Prepare engineering release notes from changes and risks.\n---\n\nSummarize the version, notable changes, and release risks.\n');
  writeFileSync(join(packageDir, 'references/checklist.md'), 'Check the version, changes, and known risks.\n');

  const approved = approveSource(source, home);
  const search = await searchApprovedSources('prepare engineering release notes', { home });
  assert.equal(search.candidates[0]?.name, 'release-notes');
  const candidate = search.candidates[0]!;
  const installed = await installApprovedSkill(approved.id, candidate.id, home);
  assert.equal(installed.sha256, candidate.sha256);
  assert.equal(installed.runtimeTrust, 'untrusted');
  const review = reviewSkill(installed.id, home);
  assert.equal(review.id, installed.id);
  assert.equal(review.runtimePermission, 'untrusted');
  assert.throws(() => loadTrustedSkill(installed.id, home), /not trusted/);

  trustSkill(installed.id, home);
  setSkillPermission(installed.id, 'supportingResources', true, home);
  const resolved = evaluateResolver([{ task: 'Prepare engineering release notes and summarize changes and risks', expected: 'release-notes' }], { home, top: 1 });
  assert.equal(resolved.top1, 1);
  const loaded = loadTrustedSkill(installed.id, home);
  assert.match(loaded.instructions, /release risks/);
  assert.deepEqual(loaded.resourcePaths, ['references/checklist.md']);
  assert.match(readTrustedSkillResource(installed.id, loaded.resourcePaths[0]!, home), /known risks/);

  const proposal = proposeMemory({ scope: 'user', title: 'Release note preference', body: 'Keep release notes concise and include known risks.', home });
  assert.deepEqual(searchMemories('release note preference', { scope: 'user', home }), []);
  approveMemory(proposal, home);
  assert.equal(searchMemories('release note preference', { scope: 'user', home })[0]?.body, 'Keep release notes concise and include known risks.');
  const feedback = recordSkillFeedback({ caseId: 'release-notes-01', harness: 'codex', outcome: 'pass', answerCheckStatus: 'pass', failedMustContainCount: 0, matchedMustNotContainCount: 0 }, home);

  const backup = createLocalBackup(home);
  quarantineSkill(installed.id, home);
  deleteMemory(listMemories({ scope: 'user', home })[0]!.id, home);
  deleteSkillFeedback(feedback.id, home);
  revokeSource(approved.id, home);
  assert.deepEqual(recentSkillFeedback(10, home), []);
  assert.deepEqual(searchMemories('release note preference', { scope: 'user', home }), []);

  assert.equal(verifyLocalBackup(backup.id, home).id, backup.id);
  assert.throws(() => restoreLocalBackup(backup.id, home), /In-place backup restore is disabled/);
  assert.throws(() => loadTrustedSkill(installed.id, home), /not trusted|quarantined/i);
  assert.deepEqual(recentSkillFeedback(10, home), []);
  assert.deepEqual(searchMemories('release note preference', { scope: 'user', home }), []);
  assert.equal((await searchApprovedSources('release notes', { home })).candidates.length, 0);
});
