import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readProjectBlueprint } from './blueprints.js';
import { autoRecordVerificationFromPostTool, checkGoalAndVerificationGate, createGoal, listVerifications } from './goals.js';
import { approveProxyServer, callProxyTool, closeMcpProxyPool, discoverProxyTools, mcpProxyPoolStats, registerProxyServer, removeProxyServer } from './mcp_proxy.js';
import { clearLoopBreaker, evaluatePreToolUse, listAuditEvents, recordToolAttemptOutcome, setProjectSecurityPolicy } from './security_guard.js';

const tempDir = (prefix: string): string => mkdtempSync(join(tmpdir(), `sm-p5-${prefix}-`));

test('Phase 5: auto-record verifications from PostToolUse satisfies Stop gate automatically', () => {
  const home = tempDir('auto-ver-home');
  const project = tempDir('auto-ver-proj');
  try {
    createGoal({
      projectPath: project,
      title: 'Ship API safely',
      requiredChecks: ['tests', 'build'],
      enforceGate: true,
      home
    });
    assert.equal(checkGoalAndVerificationGate(project, home).allowed, false);

    // Failing test run records failed verification and keeps gate blocked.
    const failRes = autoRecordVerificationFromPostTool({
      tool_name: 'Bash',
      tool_input: { command: 'npm test' },
      tool_response: { exitCode: 1, stdout: '1 test failed' },
      cwd: project
    }, 'claude', home);
    assert.equal(failRes.recorded, true);
    assert.equal(failRes.record?.checkName, 'tests');
    assert.equal(failRes.record?.passed, false);
    assert.equal(checkGoalAndVerificationGate(project, home).allowed, false);

    // Passing test + build runs satisfy the Stop gate without manual goal verify.
    const passTests = autoRecordVerificationFromPostTool({
      toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
      exitCode: 0,
      output: 'All 42 tests passed',
      cwd: project
    }, 'antigravity', home);
    assert.equal(passTests.recorded, true);
    assert.equal(passTests.record?.passed, true);

    const passBuild = autoRecordVerificationFromPostTool({
      tool_name: 'run_shell_command',
      tool_input: { command: 'npm run build' },
      exit_code: 0,
      cwd: project
    }, 'gemini', home);
    assert.equal(passBuild.recorded, true);
    assert.equal(passBuild.record?.checkName, 'build');
    assert.equal(passBuild.record?.passed, true);

    // Non-verification commands are ignored.
    const ignored = autoRecordVerificationFromPostTool({
      tool_name: 'Bash',
      tool_input: { command: 'git status' },
      exitCode: 0,
      cwd: project
    }, 'claude', home);
    assert.equal(ignored.recorded, false);

    assert.equal(listVerifications({ projectPath: project, home }).length, 3);
    assert.equal(checkGoalAndVerificationGate(project, home).allowed, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test('Phase 5: PreToolUse Loop-Breaker triggers after 3 consecutive failures and resets on success or clear', () => {
  const home = tempDir('loop-home');
  const project = tempDir('loop-proj');
  try {
    setProjectSecurityPolicy({ projectPath: project, profile: 'balanced', home });
    const payload = {
      tool_name: 'Bash',
      tool_input: { command: 'pytest tests/test_flaky.py' },
      cwd: project
    };

    // Allowed before failures reach threshold.
    assert.equal(evaluatePreToolUse('claude', payload, home).decision, 'allow');

    recordToolAttemptOutcome('claude', { ...payload, exitCode: 1 }, home);
    recordToolAttemptOutcome('claude', { ...payload, exitCode: 1 }, home);
    assert.equal(evaluatePreToolUse('claude', payload, home).decision, 'allow');

    const third = recordToolAttemptOutcome('claude', { ...payload, exitCode: 1 }, home);
    assert.equal(third.consecutiveFailures, 3);

    // 3rd consecutive failure triggers ask in balanced mode, deny in strict mode.
    const evalBalanced = evaluatePreToolUse('claude', payload, home);
    assert.equal(evalBalanced.decision, 'ask');
    assert.equal(evalBalanced.ruleId, 'loop-breaker');
    assert.match(evalBalanced.reason ?? '', /failed 3x in a row/);

    setProjectSecurityPolicy({ projectPath: project, profile: 'strict', home });
    const evalStrict = evaluatePreToolUse('claude', payload, home);
    assert.equal(evalStrict.decision, 'deny');
    assert.equal(evalStrict.ruleId, 'loop-breaker');

    // A passing attempt immediately resets the failure streak.
    const pass = recordToolAttemptOutcome('claude', { ...payload, exitCode: 0 }, home);
    assert.equal(pass.consecutiveFailures, 0);
    assert.equal(evaluatePreToolUse('claude', payload, home).decision, 'allow');

    // Manual clearLoopBreaker removes stored attempt history for the project.
    const cleared = clearLoopBreaker(project, home);
    assert.ok(cleared.cleared >= 4);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test('Phase 5: custom project policyRules and loopBreakerThreshold in companion.json are enforced', () => {
  const home = tempDir('policy-home');
  const project = tempDir('policy-proj');
  try {
    writeFileSync(join(project, 'companion.json'), JSON.stringify({
      schemaVersion: 1,
      name: 'payments-api',
      securityProfile: 'balanced',
      requiredChecks: ['tests'],
      requiredSkills: [],
      lspPresets: [],
      skills: [],
      capabilities: [],
      loopBreakerThreshold: 2,
      policyRules: [
        {
          id: 'protect-migrations',
          action: 'deny',
          pathPattern: '(?:^|/)migrations/',
          message: 'Database migrations are immutable; add a new migration file instead.'
        },
        {
          id: 'confirm-npm-publish',
          action: 'ask',
          commandPattern: '\\bnpm\\s+publish\\b',
          message: 'Publishing to npm requires explicit human sign-off.'
        }
      ]
    }, null, 2));

    const bp = readProjectBlueprint(project);
    assert.equal(bp?.policyRules?.length, 2);
    assert.equal(bp?.loopBreakerThreshold, 2);

    const migBlock = evaluatePreToolUse('claude', {
      tool_name: 'write_file',
      tool_input: { path: 'db/migrations/001_init.sql', content: 'ALTER TABLE users;' },
      cwd: project
    }, home);
    assert.equal(migBlock.decision, 'deny');
    assert.equal(migBlock.ruleId, 'project:protect-migrations');

    const pubAsk = evaluatePreToolUse('antigravity', {
      toolCall: { name: 'run_command', args: { CommandLine: 'npm publish --access public' } },
      cwd: project
    }, home);
    assert.equal(pubAsk.decision, 'ask');
    assert.equal(pubAsk.ruleId, 'project:confirm-npm-publish');

    // Custom threshold of 2 triggers loop-breaker after 2 failures instead of 3.
    const cmdPayload = { tool_name: 'Bash', tool_input: { command: 'cargo check' }, cwd: project };
    recordToolAttemptOutcome('claude', { ...cmdPayload, exitCode: 1 }, home);
    recordToolAttemptOutcome('claude', { ...cmdPayload, exitCode: 1 }, home);
    const loopHit = evaluatePreToolUse('claude', cmdPayload, home);
    assert.equal(loopHit.decision, 'ask');
    assert.equal(loopHit.ruleId, 'loop-breaker');

    const audits = listAuditEvents({ projectPath: project, category: 'pre-tool', home });
    assert.ok(audits.some(e => e.action.includes('project:protect-migrations')));
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test('Phase 5: warm idle-reaped connection pool reuses stdio downstream MCP server across chained calls', async () => {
  const home = tempDir('pool-home');
  const scriptDir = tempDir('pool-server');
  const serverScript = join(scriptDir, 'mock-mcp.mjs');
  writeFileSync(serverScript, `
import { createInterface } from 'node:readline';
const pid = process.pid;
let callCount = 0;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock-pooled', version: '1.0.0' } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'whoami', description: 'Return PID and call count' }] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    callCount++;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { pid, callCount, arg: msg.params?.arguments?.tag ?? null } }) + '\\n');
  }
});
`);
  try {
    const reg = registerProxyServer({
      name: 'mock-pooled',
      command: process.execPath,
      args: [serverScript],
      allowedTools: ['whoami'],
      toolPolicies:{whoami:{mode:'read-only'}},
      home
    });
    approveProxyServer('mock-pooled', reg.sha256, home);

    const disc = await discoverProxyTools({ serverName: 'mock-pooled', persistent: true, refresh: true, home });
    assert.equal(disc.matchedTools.length, 1);
    assert.equal(mcpProxyPoolStats().activeSessions, 1);

    const first = await callProxyTool({ serverName: 'mock-pooled', toolName: 'whoami', arguments: { tag: 'a' }, persistent: true, home });
    const second = await callProxyTool({ serverName: 'mock-pooled', toolName: 'whoami', arguments: { tag: 'b' }, persistent: true, home });
    const r1 = first.result as { pid: number; callCount: number };
    const r2 = second.result as { pid: number; callCount: number };
    // Exact same warm process PID handled both calls sequentially!
    assert.equal(r1.pid, r2.pid);
    assert.equal(r1.callCount, 1);
    assert.equal(r2.callCount, 2);

    const stats = mcpProxyPoolStats();
    assert.equal(stats.activeSessions, 1);
    assert.ok((stats.sessions[0]?.calls ?? 0) >= 3);

    assert.ok(Number.isSafeInteger(r1.pid)&&r1.pid>0&&r1.pid!==process.pid);
    assert.doesNotThrow(()=>process.kill(r1.pid,0));
    // Removing the registry admission retires the old process. Restore
    // this exact authored declaration to the same pool key while it closes.
    assert.equal(removeProxyServer('mock-pooled',home),true);
    assert.equal(mcpProxyPoolStats().activeSessions,0);
    assert.equal(mcpProxyPoolStats().retiringSessions,1);
    const replacement=registerProxyServer({name:'mock-pooled',command:process.execPath,args:[serverScript],
      allowedTools:['whoami'],toolPolicies:{whoami:{mode:'read-only'}},home});
    assert.equal(replacement.sha256,reg.sha256);
    approveProxyServer('mock-pooled',replacement.sha256,home);
    const third=await callProxyTool({serverName:'mock-pooled',toolName:'whoami',persistent:true,home});
    const r3=third.result as {pid:number;callCount:number};
    assert.notEqual(r3.pid,r1.pid);
    assert.equal(r3.callCount,1);
    const deadline=Date.now()+2000;
    while(mcpProxyPoolStats().retiringSessions&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(mcpProxyPoolStats().retiringSessions,0);
    assert.throws(()=>process.kill(r1.pid,0),{code:'ESRCH'});
    const fourth=await callProxyTool({serverName:'mock-pooled',toolName:'whoami',persistent:true,home});
    assert.equal((fourth.result as {pid:number;callCount:number}).pid,r3.pid);
    assert.equal((fourth.result as {pid:number;callCount:number}).callCount,2);
    const closing=closeMcpProxyPool();
    assert.equal(mcpProxyPoolStats().activeSessions,0);
    await closing;
    assert.equal(mcpProxyPoolStats().retiringSessions,0);
    assert.throws(()=>process.kill(r3.pid,0),{code:'ESRCH'});
    assert.equal(mcpProxyPoolStats().activeSessions, 0);
  } finally {
    await closeMcpProxyPool();
    rmSync(home, { recursive: true, force: true });
    rmSync(scriptDir, { recursive: true, force: true });
  }
});
