import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkGoalAndVerificationGate, createGoal, goalProjectKey, recordUiQaVerificationResult, recordVerificationResult, runVerificationCheck } from './goals.js';
import { createLocalBackup, pruneOrphanStages, restoreLocalBackupToDirectory } from './maintenance.js';
import { listAuditEvents } from './security_guard.js';
import { listCompletedSkillReceipts, SkillSessions } from './skill_sessions.js';
import { approveSkill, importSkills, quarantineSkill, scanSkills, trustSkill } from './skills.js';
import { approveTool, listTools, registerTool, removeTool, runApprovedTool } from './tool_runner.js';
import { encodePngRgba, listUiBaselines, loadOptionalPlaywright, resolveOptionalModule, runUiQaCheck, tryPlaywrightCheck, uiQaBaselineName } from './ui_qa.js';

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

test('optional UI browser fallback is limited to genuinely absent modules or exact missing Chromium revision executables', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sm-uiqa-browser-')));
  try {
    // Actual Node resolver paths: a unique absent package, a present package
    // with broken main, and a resolved entry with a missing nested import.
    const req = createRequire(join(root, 'resolver.cjs'));
    const mod = 'hb-uiqa-authored-optional-test-missing-entry';
    assert.equal(resolveOptionalModule(req, mod), null);
    const moduleDir = join(root, 'node_modules', mod);
    mkdirSync(moduleDir, { recursive: true });
    writeFileSync(join(moduleDir, 'package.json'), JSON.stringify({ name: mod, main: 'missing.cjs' }));
    assert.throws(() => resolveOptionalModule(req, mod), /Cannot find module/);
    writeFileSync(join(moduleDir, 'missing.cjs'), 'require("hb-uiqa-authored-nested-dependency-absent");');
    assert.ok(resolveOptionalModule(req, mod));
    assert.deepEqual(await tryPlaywrightCheck('http://127.0.0.1:1/', [], 2000, false, () => loadOptionalPlaywright(req, [mod])),
      { kind: 'failed', reason: 'module-load-failed' });
    const directory = join(root, 'chromium_headless_shell-1234', 'chrome-headless-shell-linux64');
    const executable = join(directory, 'chrome-headless-shell');
    const missing = new Error(`browserType.launch: Executable doesn't exist at ${executable}\nPlaywright diagnostic`);
    const attempt = (error: Error) => tryPlaywrightCheck('http://127.0.0.1:1/', [], 2000, false,
      () => ({ chromium: { launch: async opts => { assert.deepEqual(opts, { headless: true, chromiumSandbox: true }); throw error; } } }));
    assert.deepEqual(await tryPlaywrightCheck('http://127.0.0.1:1/', [], 2000, false, () => null),
      { kind: 'unavailable', reason: 'module-missing' });
    assert.deepEqual(await attempt(missing), { kind: 'unavailable', reason: 'browser-binary-missing' });
    mkdirSync(directory, { recursive: true });
    writeFileSync(executable, 'authored ordinary file, not a real executable');
    assert.deepEqual(await attempt(missing), { kind: 'failed', reason: 'browser-launch-failed' });
    assert.deepEqual(await attempt(new Error('browserType.launch: EACCES or sandbox failure')), { kind: 'failed', reason: 'browser-launch-failed' });
    assert.deepEqual(await tryPlaywrightCheck('http://127.0.0.1:1/', [], 2000, false, () => { throw new Error('broken dependency'); }),
      { kind: 'failed', reason: 'module-load-failed' });
    let closed = false;
    assert.deepEqual(await tryPlaywrightCheck('http://127.0.0.1:1/', [], 2000, false,
      () => ({ chromium: { launch: async () => ({ newPage: async () => { throw new Error('runtime failure'); }, close: async () => { closed = true; } }) } })),
      { kind: 'failed', reason: 'browser-check-failed' });
    assert.equal(closed, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Phase 2: Visual/UI QA gate checks live HTTP/HTML accessibility & viewport overflow and feeds SHA-bound goals gate', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sm-uiqa-')));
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
    if (passReport.engine === 'http-static') {
      assert.ok(['module-missing', 'browser-binary-missing'].includes(passReport.browserStatus));
      assert.equal(passReport.browserEvidence, false);
      assert.equal(passReport.visualEvidence, false);
      assert.ok(passReport.findings.some(f => f.code === 'browser-unavailable'));
      assert.match(passReport.verification.summary ?? '', /no browser, viewport or visual evidence/);
      const actualStrict = await runUiQaCheck({ url, projectPath: project, home, requireBrowser: true });
      assert.equal(actualStrict.engine, 'http-static');
      assert.equal(actualStrict.passed, false);
      assert.equal(actualStrict.verification.checkName, 'ui-qa-browser');
      assert.ok(actualStrict.findings.some(f => f.code === 'browser-required'));
    }
    assert.equal(checkGoalAndVerificationGate(project, home).allowed, true);

    // A strict named browser check cannot be satisfied by a custom runner,
    // even if it labels itself a browser and reports clean viewport content.
    createGoal({ projectPath: project, title: 'Ship real browser UI', requiredChecks: ['ui-qa-browser'], home });
    const strict = await runUiQaCheck({ url, projectPath: project, home, checkName: 'ui-qa-browser',
      runner: async () => ({ engine: 'playwright', httpStatus: 200, title: 'Custom fixture',
        consoleErrors: [], failedRequests: [], viewports: [{ name: 'desktop', width: 1280, height: 800, horizontalOverflowPx: 0 }], a11yFindings: [] })
    });
    assert.equal(strict.engine, 'custom');
    assert.equal(strict.passed, false);
    assert.ok(strict.findings.some(f => f.code === 'browser-required'));
    assert.equal(checkGoalAndVerificationGate(project, home).allowed, false);
    // Generic CLI/manual/run paths cannot forge reserved evidence. Reject
    // the executable before running it, including normalized aliases.
    assert.throws(() => recordVerificationResult({ projectPath: project, home, checkName: ' UI-QA-BROWSER ',
      command: 'fake', passed: true, harness: 'ui-qa:playwright' }), /Reserved UI evidence/);
    const marker = join(root, 'reserved-run-must-not-start');
    assert.throws(() => runVerificationCheck({ projectPath: project, home, checkName: 'ui-qa-visual',
      argv: [process.execPath, '-e', `require("fs").writeFileSync(${JSON.stringify(marker)}, "unexpected")`] }), /Reserved UI evidence/);
    assert.equal(existsSync(marker), false);
    assert.throws(() => recordUiQaVerificationResult({ projectPath: project, home, checkName: 'ui-qa-browser',
      command: 'fake', passed: true, gitSha: null, harness: 'ui-qa:playwright' }, {}), /receipt is missing/);
    // Reproduce a legacy passed row lacking typed browser authority, even
    // with a plausible producer string and recent timestamp.
    const db = new DatabaseSync(join(home, 'goals.sqlite'));
    try {
      db.prepare(`INSERT INTO verifications(id,project_key,check_name,command,passed,git_sha,harness,summary,recorded_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run('legacy-unqualified-ui', goalProjectKey(project), 'ui-qa-browser', 'old manual claim', 1, null,
        'ui-qa:playwright', 'claimed actual browser', '9999-12-31T00:00:00.000Z');
    } finally { db.close(); }
    assert.equal(checkGoalAndVerificationGate(project, home).allowed, false);
    // Default structural verification has a distinct name and cannot unlock
    // the reserved browser gate by recording a clean ordinary check.
    const ordinary = await runUiQaCheck({ url, projectPath: project, home, runner: async () => ({
      engine: 'custom', httpStatus: 200, title: 'Clean custom fixture', consoleErrors: [], failedRequests: [], viewports: [], a11yFindings: []
    }) });
    assert.equal(ordinary.passed, true);
    assert.equal(ordinary.verification.checkName, 'ui-qa');
    assert.equal(checkGoalAndVerificationGate(project, home).allowed, false);

    const visualProject = join(root, 'strict-visual-project');
    mkdirSync(visualProject);
    const screenshot = encodePngRgba(1, 1, new Uint8Array([0, 0, 0, 255]));
    const customVisual = () => Promise.resolve({
      engine: 'playwright' as const, httpStatus: 200, title: 'Custom fixture', consoleErrors: [], failedRequests: [],
      viewports: [{ name: 'desktop', width: 1280, height: 800, horizontalOverflowPx: 0, screenshotPng: screenshot }], a11yFindings: []
    });
    await assert.rejects(runUiQaCheck({ url, projectPath: visualProject, home, checkName: 'arbitrary-visual',
      requireVisual: true, runner: customVisual }), /reserved ui-qa-browser or ui-qa-visual/);
    const strictVisual = await runUiQaCheck({ url, projectPath: visualProject, home, checkName: 'ui-qa-visual',
      updateBaselines: true, runner: customVisual });
    assert.equal(strictVisual.passed, false);
    assert.equal(strictVisual.visualEvidence, false);
    assert.ok(strictVisual.findings.some(f => f.code === 'visual-required'));
    assert.deepEqual(strictVisual.visualDiffs, []);
    assert.deepEqual(listUiBaselines(visualProject, home), []);
    // Actual authored custom baseline writes cannot seed a real browser
    // reference even with the same origin, route and requested viewport.
    const ordinaryVisual = await runUiQaCheck({ url, projectPath: visualProject, home, runner: customVisual });
    const viewport = {name:'desktop', width:1280, height:800};
    const customName = uiQaBaselineName('custom', new URL(url), viewport);
    const browserName = uiQaBaselineName('playwright', new URL(url), viewport);
    assert.equal(ordinaryVisual.visualDiffs[0]?.baselinePath, customName);
    assert.notEqual(customName, browserName);
    const otherOrigin = new URL(url);
    otherOrigin.port = otherOrigin.port === '4321' ? '4322' : '4321';
    assert.notEqual(browserName, uiQaBaselineName('playwright', otherOrigin, viewport));
    assert.notEqual(browserName, uiQaBaselineName('playwright', new URL(url), {...viewport, width:390}));
    const baselineDir = join(home, 'ui-baselines', goalProjectKey(visualProject));
    assert.equal(existsSync(join(baselineDir, browserName)), false);
    writeFileSync(join(baselineDir, 'old-unqualified.png'), screenshot, { mode: 0o600 });
    const inventory = listUiBaselines(visualProject, home);
    assert.equal(inventory.find(item => item.file === customName)?.provenance, 'custom');
    assert.equal(inventory.find(item => item.file === 'old-unqualified.png')?.provenance, 'legacy-unqualified');
    await assert.rejects(runUiQaCheck({ url, projectPath: visualProject, home, maxDiffPct: Number.NaN, runner: customVisual }),
      /threshold must be a finite number/);
    assert.deepEqual(listUiBaselines(visualProject, home), inventory);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('UI baseline comparison and update refuse linked or oversized owner files and linked directories', async () => {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'sm-uiqa-linked-')));
  const home=join(root,'home'),project=join(root,'project'),foreign=join(root,'foreign.png');
  mkdirSync(home);mkdirSync(project);
  const png=encodePngRgba(1,1,new Uint8Array([0,0,0,255]));
  const other=encodePngRgba(1,1,new Uint8Array([255,0,0,255]));
  const url='http://127.0.0.1:4173/authored';
  const viewport={name:'desktop',width:1,height:1};
  const run=(updateBaselines=false)=>runUiQaCheck({url,projectPath:project,home,updateBaselines,runner:async()=>({
    engine:'custom',httpStatus:200,title:'Fixture',consoleErrors:[],failedRequests:[],a11yFindings:[],viewports:[{...viewport,horizontalOverflowPx:0,screenshotPng:png}]
  })});
  try{
    await run();
    const dir=join(home,'ui-baselines',goalProjectKey(project));
    const baseline=join(dir,uiQaBaselineName('custom',new URL(url),viewport));
    writeFileSync(foreign,other,{mode:0o600});
    rmSync(baseline);linkSync(foreign,baseline);
    await assert.rejects(run(),/ordinary canonical single-link/);
    await assert.rejects(run(true),/ordinary canonical single-link/);
    assert.deepEqual(readFileSync(foreign),other);
    rmSync(baseline);symlinkSync(foreign,baseline,'file');
    await assert.rejects(run(true),/ordinary canonical single-link/);
    assert.deepEqual(readFileSync(foreign),other);
    rmSync(baseline);writeFileSync(baseline,png,{mode:0o600});
    if(process.platform!=='win32'){
      chmodSync(baseline,0o644);
      await assert.rejects(run(true),/not private to the current owner/);
      assert.deepEqual(readFileSync(baseline),png);
      chmodSync(baseline,0o600);
    }
    truncateSync(baseline,64*1024*1024+1);
    await assert.rejects(run(true),/bounded size/);
    rmSync(dir,{recursive:true});
    const outside=join(root,'outside');mkdirSync(outside);
    symlinkSync(outside,dir,process.platform==='win32'?'junction':'dir');
    await assert.rejects(run(true),/directory is not ordinary and canonical/);
    assert.equal(existsSync(join(outside,uiQaBaselineName('custom',new URL(url),viewport))),false);
  }finally{rmSync(root,{recursive:true,force:true});}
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
