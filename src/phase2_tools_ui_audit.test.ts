import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkGoalAndVerificationGate, createGoal } from './goals.js';
import { createLocalBackup, pruneOrphanStages, restoreLocalBackupToDirectory } from './maintenance.js';
import { listAuditEvents } from './security_guard.js';
import { listCompletedSkillReceipts, SkillSessions } from './skill_sessions.js';
import { approveSkill, importSkills, quarantineSkill, scanSkills, trustSkill } from './skills.js';
import { approveTool, listTools, registerTool, removeTool, runApprovedTool } from './tool_runner.js';
import { runUiQaCheck } from './ui_qa.js';

test('Phase 2: Sandboxed CLI tool runner enforces digest approval, argument allowlists, workspace confinement, and secret redaction', () => {
  const root = mkdtempSync(join(tmpdir(), 'sm-toolrun-'));
  const home = join(root, 'sm-home');
  const project = join(root, 'proj');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'ok.txt'), 'hello\n');
  const outside = join(root, 'outside.txt');
  writeFileSync(outside, 'secret\n');
  symlinkSync(outside, join(project, 'escape.txt'));

  const helperScript = join(project, 'helper.mjs');
  writeFileSync(helperScript, 'console.log(process.argv.slice(2).join("|") + " ghp_123456789012345678901234567890");\n');

  try {
    const rec = registerTool({
      name: 'echo-node',
      command: process.execPath,
      baseArgs: [helperScript],
      allowedArgPatterns: ['^--check$'],
      allowFileArgs: true,
      maxExtraArgs: 2,
      home
    });
    assert.equal(rec.approved, false);
    assert.equal(listTools(home).length, 1);

    // Must fail closed before approval
    assert.throws(() => runApprovedTool({ name: 'echo-node', projectPath: project, home }), /not approved/i);

    approveTool('echo-node', rec.sha256, home);

    // Allowed flag + workspace file passes and redacts secret token
    const res = runApprovedTool({ name: 'echo-node', args: ['--check', 'ok.txt'], projectPath: project, home });
    assert.equal(res.ok, true);
    assert.match(res.stdout, /--check\|ok\.txt/);
    assert.doesNotMatch(res.stdout, /ghp_1234567890/);

    // Disallowed flag rejected
    assert.throws(() => runApprovedTool({ name: 'echo-node', args: ['--rm-rf'], projectPath: project, home }), /not permitted/i);

    // Symlink escaping workspace rejected
    assert.throws(() => runApprovedTool({ name: 'echo-node', args: ['escape.txt'], projectPath: project, home }), /escaping workspace/i);

    // Exceeding maxExtraArgs rejected
    assert.throws(() => runApprovedTool({ name: 'echo-node', args: ['--check', '--check', '--check'], projectPath: project, home }), /at most 2/i);

    assert.equal(removeTool('echo-node', home), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 2: Visual/UI QA gate checks live HTTP/HTML accessibility & viewport overflow and feeds SHA-bound goals gate', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sm-uiqa-'));
  const home = join(root, 'sm-home');
  const project = join(root, 'proj');
  mkdirSync(project, { recursive: true });

  let htmlBody = '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Clean App</title></head><body><img src="/a.png" alt="Logo"><button>Save</button></body></html>';
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(htmlBody);
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const url = `http://127.0.0.1:${addr.port}/`;

  try {
    createGoal({ projectPath: project, title: 'Ship UI', requiredChecks: ['ui-qa'], home });
    assert.equal(checkGoalAndVerificationGate(project, home).allowed, false);

    // Broken HTML (missing alt) fails gate
    htmlBody = '<html><body><img src="/bad.png"></body></html>';
    const failReport = await runUiQaCheck({ url, projectPath: project, home });
    assert.equal(failReport.passed, false);
    assert.ok(failReport.findings.some(f => f.code === 'img-missing-alt'));
    assert.equal(checkGoalAndVerificationGate(project, home).allowed, false);

    // Viewport overflow caught via custom Playwright-style runner
    const overflowReport = await runUiQaCheck({
      url,
      projectPath: project,
      runner: async () => ({
        engine: 'custom',
        httpStatus: 200,
        title: 'Demo',
        consoleErrors: ['TypeError: x is undefined'],
        failedRequests: [],
        viewports: [{ name: 'mobile', width: 390, height: 844, horizontalOverflowPx: 42 }],
        a11yFindings: []
      }),
      home
    });
    assert.equal(overflowReport.passed, false);
    assert.equal(overflowReport.overflowCount, 1);
    assert.equal(overflowReport.consoleErrorCount, 1);

    // Clean HTML passes and unlocks the goal gate
    htmlBody = '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Clean App</title></head><body><img src="/a.png" alt="Logo"><button>Save</button></body></html>';
    const passReport = await runUiQaCheck({ url, projectPath: project, home });
    assert.equal(passReport.passed, true);
    assert.equal(checkGoalAndVerificationGate(project, home).allowed, true);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 2: Persistent SQLite skill receipts enforce goal requiredSkills, trust/quarantine writes audit log, and isolated restore + orphan diagnostics remain safe', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sm-phase2-persist-')));
  const home = join(root, 'sm-home');
  const srcRoot = join(root, 'skills-src');
  const project = join(root, 'proj');
  const restoreTarget = join(root, 'restored-home');
  mkdirSync(join(srcRoot, 'sec-review'), { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(join(srcRoot, 'sec-review', 'SKILL.md'), '---\nname: sec-review\ndescription: Security checklist\n---\n\nCheck boundaries.\n');

  try {
    // 1. Trust/approve/quarantine audit trail
    const imported = importSkills(scanSkills(srcRoot, [{ path: srcRoot, harness: 'fixture' }]), home);
    const skillId = imported.skills[0]!.id;
    trustSkill(skillId, home);
    approveSkill(skillId, home);
    quarantineSkill(skillId, home);
    const events = listAuditEvents({ home, category: 'policy' });
    assert.ok(events.some(e => e.action === 'skill-trust'));
    assert.ok(events.some(e => e.action === 'skill-sync-approve'));
    assert.ok(events.some(e => e.action === 'skill-quarantine'));

    // 2. Persistent skill receipt satisfies goal requiredSkills across session instances
    createGoal({ projectPath: project, title: 'Harden auth', requiredSkills: ['sec-review'], home });
    const blocked = checkGoalAndVerificationGate(project, home);
    assert.equal(blocked.allowed, false);
    assert.deepEqual(blocked.missingRequiredSkills, ['sec-review']);

    const sessions = new SkillSessions(Date.now, home);
    const started = sessions.start('proj-1');
    sessions.record(started.sessionId, 'skill_load', { id: skillId }, 'Check boundaries.');
    assert.ok(listCompletedSkillReceipts({ home }).some(r => r.skillName === 'sec-review'));

    const unblocked = checkGoalAndVerificationGate(project, home);
    assert.equal(unblocked.allowed, true);
    assert.deepEqual(unblocked.missingRequiredSkills, []);

    // 3. Isolated backup restore + non-destructive orphan stage diagnostics
    const backup = createLocalBackup(home);
    const restored = restoreLocalBackupToDirectory(backup.id, restoreTarget, home);
    assert.equal(restored.skills, 1);
    assert.equal(restored.indexRebuilt, true);
    assert.equal(existsSync(join(restoreTarget, 'registry.json')), true);
    assert.equal(existsSync(join(restoreTarget, 'index.sqlite')), true);

    const orphanDir = join(home, 'transactions', 'transaction-leftover-demo');
    mkdirSync(orphanDir, { recursive: true });
    const dryPrune = pruneOrphanStages({ apply: false, home });
    assert.deepEqual(dryPrune.orphanDirectories, ['transaction-leftover-demo']);
    assert.equal(dryPrune.removedCount, 0);
    assert.equal(existsSync(orphanDir), true);

    assert.throws(() => pruneOrphanStages({ apply: true, home }), /Automatic orphan pruning is disabled/);
    assert.equal(existsSync(orphanDir), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
