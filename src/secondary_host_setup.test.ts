import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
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

test('guided Pi selects the override first-party gateway and binds exact existing target to its plan', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-pi-setup-')));
  try {
    const home = join(root, 'home');
    const pi = join(root, 'pi-agent');
    const project = join(root, 'project');
    const library = join(root, 'library');
    for (const dir of [home, pi, project]) mkdirSync(dir);
    const target = join(pi, 'skills/harness-buddy/SKILL.md');
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, HARNESS_BUDDY_HOME: library, PI_CODING_AGENT_DIR: pi };
    const cli = join(process.cwd(), 'dist/cli.js');
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, 'setup', '--guided', '--harness', 'pi', '--json', ...args], { cwd: project, env, encoding: 'utf8', timeout: 30000 });
    const preview = run();
    assert.equal(preview.status, 0, preview.stderr);
    const plan = JSON.parse(preview.stdout);
    assert.equal(plan.readyToApply, true);
    assert.equal(plan.proposed.integrations.nativeLinks.links[0].path, target);
    assert.equal(existsSync(target), false);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'Concurrent user file.');
    const stale = run('--apply', '--plan-id', plan.planId);
    assert.notEqual(stale.status, 0);
    assert.equal(readFileSync(target, 'utf8'), 'Concurrent user file.');
    assert.equal(existsSync(join(pi, 'mcp.json')), false);
    rmSync(target);
    const fresh = run();
    assert.equal(fresh.status, 0, fresh.stderr);
    const apply = run('--apply', '--plan-id', JSON.parse(fresh.stdout).planId);
    assert.equal(apply.status, 0, apply.stderr);
    assert.equal(JSON.parse(apply.stdout).hostHandshakesVerified, 0);
    assert.match(readFileSync(target, 'utf8'), /name: harness-buddy/);
    assert.equal(existsSync(join(pi, 'mcp.json')), true);
    assert.equal(existsSync(join(home, '.pi')), false);
    assert.equal(existsSync(join(pi, 'hooks.json')), false);
  } finally { rmSync(root, { force: true, recursive: true }); }
});
