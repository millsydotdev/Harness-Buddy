import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { connectFreebuff, runtimeLaunchDescriptor } from './harness.js';

test('Freebuff explicit fresh setup previews without mutation, writes both exact files, and is idempotent', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-freebuff-setup-')));
  try {
    const home = join(root, 'home');
    mkdirSync(home);
    const agents = join(home, '.agents');
    const config = join(agents, 'mcp.json');
    const skill = join(agents, 'skills/harness-buddy/SKILL.md');
    const preview = connectFreebuff(home, true);
    assert.equal(preview.mcp.action, 'would-add');
    assert.equal(preview.gatewaySkill.action, 'would-write');
    assert.equal(existsSync(agents), false);
    const actual = connectFreebuff(home);
    assert.equal(actual.mcp.action, 'added');
    assert.equal(actual.gatewaySkill.action, 'written');
    const descriptor = runtimeLaunchDescriptor();
    const configText = readFileSync(config, 'utf8');
    assert.deepEqual(JSON.parse(configText), { mcpServers: { 'harness-buddy': { command: descriptor.node, args: [descriptor.entryPoint, 'mcp', 'serve'], env: descriptor.env } } });
    const skillText = readFileSync(skill, 'utf8');
    assert.match(skillText, /name: harness-buddy/);
    const second = connectFreebuff(home);
    assert.equal(second.mcp.action, 'already-configured');
    assert.equal(second.gatewaySkill.action, 'unchanged');
    assert.equal(readFileSync(config, 'utf8'), configText);
    assert.equal(readFileSync(skill, 'utf8'), skillText);
    const conflicting = join(root, 'conflicting');
    mkdirSync(join(conflicting, '.agents'), { recursive: true });
    const bad = join(conflicting, '.agents/mcp.json');
    writeFileSync(bad, '{"mcpServers":null}');
    assert.equal(connectFreebuff(conflicting).mcp.action, 'error');
    assert.equal(readFileSync(bad, 'utf8'), '{"mcpServers":null}');
    assert.equal(existsSync(join(conflicting,'.agents/skills')), false);
    if (process.platform !== 'win32') {
      const linked = join(root, 'linked');
      mkdirSync(linked);
      symlinkSync(agents, join(linked, '.agents'));
      assert.equal(connectFreebuff(linked).mcp.action, 'error');
      assert.equal(readFileSync(config, 'utf8'), configText);
      assert.equal(readFileSync(skill, 'utf8'), skillText);
      const nested = join(root, 'nested');
      mkdirSync(join(nested, '.agents'), { recursive: true });
      symlinkSync(skillRootForTest(), join(nested, '.agents/skills'));
      assert.equal(connectFreebuff(nested, true).mcp.action, 'error');
      assert.equal(connectFreebuff(nested).mcp.action, 'error');
      assert.equal(existsSync(join(nested, '.agents/mcp.json')), false);
      assert.equal(readFileSync(skill, 'utf8'), skillText);
      function skillRootForTest() { return join(agents, 'skills'); }
    }
  } finally { rmSync(root, { force: true, recursive: true }); }
});

// Keep the original 30-second bound for each independently admitted
// synchronous setup phase, rather than summing five real native boundaries
// into the one phase allowance. A hard 150-second deadline cannot move.
// Only the exact authored begin/done sequence permits another phase budget;
// arbitrary stderr, partial lines, duplicates and a late receipt cannot.
const piSetupPhases = ['checked-preview', 'initialize data home', 'configure selected native gateways', 'configure selected native MCP clients', 'install native Harness Buddy skills'] as const;
const phaseBudgetMs = 30_000;
const hardBudgetMs = phaseBudgetMs * piSetupPhases.length;
function phaseAdmission(start: number) {
  let index = 0, begun = false, childStarted = 0, childLast = -1;
  let deadline = start + phaseBudgetMs;
  const hardDeadline = start + hardBudgetMs;
  return {
    deadline: () => Math.min(deadline, hardDeadline),
    complete: () => index === piSetupPhases.length && !begun,
    observe(line: string, now: number): boolean {
      if (!line.startsWith('HB_TEST_SETUP_PHASE')) return false;
      if (now >= Math.min(deadline, hardDeadline)) throw new Error('guided Pi phase receipt exceeded its deadline');
      const match = /^HB_TEST_SETUP_PHASE (begin|done|failed) ([a-zA-Z -]+) ([0-9]+)ms$/.exec(line);
      if (!match || match[2] !== piSetupPhases[index] || match[1] !== (begun ? 'done' : 'begin')) throw new Error('guided Pi phase receipt missing, out of order or failed');
      const elapsed = Number(match[3]);
      if (!Number.isSafeInteger(elapsed) || elapsed < childLast || elapsed >= hardBudgetMs) throw new Error('guided Pi phase receipt has invalid elapsed time');
      childLast = elapsed;
      if (begun) {
        if (elapsed - childStarted >= phaseBudgetMs) throw new Error('guided Pi child phase exceeded its deadline');
        begun = false;
        index++;
      } else {
        childStarted = elapsed;
        begun = true;
      }
      deadline = now + phaseBudgetMs;
      return true;
    }
  };
}

test('guided Pi phase admission cannot be extended by unrelated, duplicate, late or unordered receipts', () => {
  const start = 100;
  const valid = phaseAdmission(start);
  assert.equal(valid.observe('unrelated output', start + 5), false);
  assert.equal(valid.deadline(), start + phaseBudgetMs);
  for (const [index, phase] of piSetupPhases.entries()) {
    const elapsed = index * 25_000;
    assert.equal(valid.observe('HB_TEST_SETUP_PHASE begin ' + phase + ' ' + elapsed + 'ms', start + elapsed + 1), true);
    assert.equal(valid.observe('HB_TEST_SETUP_PHASE done ' + phase + ' ' + (elapsed + 24_000) + 'ms', start + elapsed + 24_001), true);
  }
  assert.equal(valid.complete(), true);
  assert.equal(valid.deadline(), start + hardBudgetMs);
  const duplicate = phaseAdmission(start);
  duplicate.observe('HB_TEST_SETUP_PHASE begin checked-preview 0ms', start + 1);
  assert.throws(() => duplicate.observe('HB_TEST_SETUP_PHASE begin checked-preview 1ms', start + 2), /out of order/);
  const late = phaseAdmission(start);
  late.observe('HB_TEST_SETUP_PHASE begin checked-preview 0ms', start + 1);
  assert.throws(() => late.observe('HB_TEST_SETUP_PHASE done checked-preview 1ms', start + phaseBudgetMs + 1), /deadline/);
  const childLate = phaseAdmission(start);
  childLate.observe('HB_TEST_SETUP_PHASE begin checked-preview 0ms', start + 1);
  assert.throws(() => childLate.observe('HB_TEST_SETUP_PHASE done checked-preview 30000ms', start + 2), /child phase exceeded/);
  const wrong = phaseAdmission(start);
  assert.throws(() => wrong.observe('HB_TEST_SETUP_PHASE begin initialize data home 0ms', start + 1), /out of order/);
});

function runGuidedPiApply(cli: string, project: string, env: NodeJS.ProcessEnv, planId: string, retainFixture: () => void): Promise<string> {
  const admission = phaseAdmission(performance.now());
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'setup', '--guided', '--harness', 'pi', '--json', '--apply', '--plan-id', planId], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '', stderr = '', stderrBytes = 0, failure: Error | undefined;
    const phases: string[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let forced: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    const fail = (error: Error) => {
      if (failure || closed) return;
      failure = error;
      clearTimeout(timer);
      // The actual guided process can own native helper descendants. An
      // abnormal parent exit cannot prove they have stopped touching the
      // disposable root. Preserve it, even if the parent later closes.
      retainFixture();
      try { child.kill('SIGKILL'); } catch { /* bounded close/refusal below */ }
      forced = setTimeout(() => {
        if (closed) return;
        closed = true;
        child.stdout.destroy(); child.stderr.destroy(); child.unref();
        reject(new Error(failure!.message + '; exact owned child close unconfirmed; disposable fixture retained.'));
      }, 2_000);
    };
    const watchdog = () => {
      if (timer) clearTimeout(timer);
      const remaining = admission.deadline() - performance.now();
      if (remaining <= 0) { fail(new Error('guided Pi apply exceeded native phase deadline')); return; }
      timer = setTimeout(watchdog, Math.ceil(remaining));
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (failure || closed) return;
      if (performance.now() >= admission.deadline()) { fail(new Error('guided Pi apply stdout exceeded native phase deadline')); return; }
      stdout += chunk;
      if (Buffer.byteLength(stdout) > 1024 * 1024) fail(new Error('guided Pi apply stdout exceeded its bound'));
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (failure || closed) return;
      stderrBytes += Buffer.byteLength(chunk);
      if (stderrBytes > 64 * 1024) { fail(new Error('guided Pi apply stderr exceeded its bound')); return; }
      stderr += chunk;
      for (let newline = stderr.indexOf('\n'); newline >= 0; newline = stderr.indexOf('\n')) {
        const line = stderr.slice(0, newline).replace(/\r$/, '');
        stderr = stderr.slice(newline + 1);
        try {
          if (admission.observe(line, performance.now())) { phases.push(line); watchdog(); }
        } catch (error) { fail(error instanceof Error ? error : new Error('guided Pi invalid phase receipt')); return; }
      }
    });
    child.stdout.on('error', () => fail(new Error('guided Pi apply stdout pipe failed')));
    child.stderr.on('error', () => fail(new Error('guided Pi apply stderr pipe failed')));
    child.once('error', error => fail(new Error('guided Pi apply spawn failed: ' + ((error as NodeJS.ErrnoException).code ?? 'unknown'))));
    child.once('close', (status, signal) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer); clearTimeout(forced);
      const diagnostic = ' status=' + String(status) + ' signal=' + String(signal) + ' phases=' + phases.join('; ');
      if (failure) { reject(new Error(failure.message + diagnostic + '; disposable fixture retained.')); return; }
      if (status !== 0 || signal !== null || !admission.complete() || performance.now() >= admission.deadline() || stderr.startsWith('HB_TEST_SETUP_PHASE')) {
        retainFixture();
        reject(new Error('guided Pi apply did not return a complete timely phase receipt' + diagnostic + '; disposable fixture retained.')); return;
      }
      resolve(stdout);
    });
    watchdog();
  });
}

test('guided Pi selects the override first-party gateway and binds exact existing target to its plan', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-pi-setup-')));
  let retirementUnconfirmed = false;
  const retainFixture = () => { retirementUnconfirmed = true; };
  try {
    const home = join(root, 'home');
    const pi = join(root, 'pi-agent');
    const project = join(root, 'project');
    const library = join(root, 'library');
    for (const dir of [home, pi, project]) mkdirSync(dir);
    const target = join(pi, 'skills/harness-buddy/SKILL.md');
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, HARNESS_BUDDY_HOME: library, PI_CODING_AGENT_DIR: pi, HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_SETUP_PROGRESS: '1' };
    const cli = join(process.cwd(), 'dist/cli.js');
    const run = (...args: string[]) => {
      const child = spawnSync(process.execPath, [cli, 'setup', '--guided', '--harness', 'pi', '--json', ...args], { cwd: project, env, encoding: 'utf8', timeout: 30000 });
      if (child.error || child.signal !== null || child.status === null) {
        retainFixture();
        throw new Error(`guided Pi synchronous setup process failed (exit=${child.status}, signal=${child.signal}, spawnError=${Boolean(child.error)}); disposable fixture retained.`);
      }
      return child;
    };
    const diagnostic = (label: string, child: ReturnType<typeof run>) => {
      // Only the authored fixed phase receipt and bounded spawn status, never
      // stdout/config paths/arguments or native diagnostic text.
      const phases = child.stderr?.split(/\r?\n/).filter(line => /^HB_TEST_SETUP_PHASE (begin|done|failed) [a-zA-Z -]+ [0-9]+ms$/.test(line)).slice(-16) ?? [];
      return label + ': spawn=' + (child.error && 'code' in child.error ? String(child.error.code) : 'none') + ' signal=' + String(child.signal) + ' phases=' + phases.join('; ');
    };
    const preview = run();
    if (preview.status !== 0) retainFixture();
    assert.equal(preview.status, 0, diagnostic('preview', preview));
    const plan = JSON.parse(preview.stdout);
    assert.equal(plan.readyToApply, true);
    assert.equal(plan.proposed.integrations.nativeLinks.links[0].path, target);
    assert.equal(existsSync(target), false);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'Concurrent user file.');
    const stale = run('--apply', '--plan-id', plan.planId);
    if (stale.status !== 1) retainFixture();
    assert.equal(stale.status, 1, diagnostic('stale preview refusal', stale));
    let staleCode: unknown;
    try { staleCode = JSON.parse(stale.stdout).error?.code; }
    catch { retainFixture(); throw new Error(diagnostic('stale preview invalid receipt', stale)); }
    if (staleCode !== 'STALE_PLAN') retainFixture();
    assert.equal(staleCode, 'STALE_PLAN');
    assert.equal(readFileSync(target, 'utf8'), 'Concurrent user file.');
    assert.equal(existsSync(join(pi, 'mcp.json')), false);
    rmSync(target);
    const fresh = run();
    if (fresh.status !== 0) retainFixture();
    assert.equal(fresh.status, 0, diagnostic('fresh preview', fresh));
    const applied = JSON.parse(await runGuidedPiApply(cli, project, env, JSON.parse(fresh.stdout).planId, retainFixture));
    assert.equal(applied.applied, true);
    assert.deepEqual(applied.completed, ['initialize data home', 'configure selected native gateways', 'configure selected native MCP clients', 'install native Harness Buddy skills']);
    assert.deepEqual(applied.incomplete, []);
    assert.equal(applied.hostHandshakesVerified, 0);
    assert.match(readFileSync(target, 'utf8'), /name: harness-buddy/);
    assert.equal(existsSync(join(pi, 'mcp.json')), true);
    assert.match(readFileSync(join(pi, 'AGENTS.md'), 'utf8'), /<!-- harness-buddy:begin -->/);
    const mcp = JSON.parse(readFileSync(join(pi, 'mcp.json'), 'utf8'));
    assert.equal(mcp.mcpServers['harness-buddy'].command, process.execPath);
    assert.deepEqual(mcp.mcpServers['harness-buddy'].args, [realpathSync(cli), 'mcp', 'serve']);
    assert.equal(mcp.mcpServers['harness-buddy'].env.HARNESS_BUDDY_HOME, library);
    assert.equal(existsSync(join(home, '.pi')), false);
    assert.equal(existsSync(join(pi, 'hooks.json')), false);
  } finally { if (!retirementUnconfirmed) rmSync(root, { force: true, recursive: true }); }
});
