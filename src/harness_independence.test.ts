import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { detectActiveHarness } from './harness.js';
import { harnessAdapterEnabled, listHarnessAdapters, registerHarnessAdapter, setHarnessAdapterEnabled, unregisterHarnessAdapter } from './harness_adapters.js';
import { harnessCapabilityMatrix } from './harness.js';
import { resolveSkills } from './resolver.js';

const temp = (): string => mkdtempSync(join(tmpdir(), 'harness-independent-'));

test('active harness detection leaves unknown and multi-harness environments unselected', () => {
  assert.equal(detectActiveHarness({}), undefined);
  assert.equal(detectActiveHarness({ CODEX_HOME: '/tmp/codex-config' }), undefined);
  assert.equal(detectActiveHarness({ CLAUDECODE: '1' }), 'claude');
  assert.equal(detectActiveHarness({ FREEBUFF_APP_VERSION: '1', CLAUDECODE: '1' }), undefined);
  assert.equal(detectActiveHarness({ FREEBUFF_APP_VERSION: '1' }), 'freebuff');
});

test('the adapter registry supports independent registration, disablement, and discovery', () => {
  registerHarnessAdapter({ id: 'fixture-adapter', integration: 'mcp-only', capabilities: ['mcp'] });
  try {
    assert.equal(listHarnessAdapters().some(adapter => adapter.id === 'fixture-adapter'), true);
    setHarnessAdapterEnabled('fixture-adapter', false);
    assert.equal(listHarnessAdapters().some(adapter => adapter.id === 'fixture-adapter'), false);
    assert.equal(harnessAdapterEnabled('fixture-adapter'), false);
    setHarnessAdapterEnabled('fixture-adapter', true);
    assert.equal(harnessAdapterEnabled('codex', { HARNESS_BUDDY_DISABLED_ADAPTERS: 'codex' }), false);
  } finally {
    unregisterHarnessAdapter('fixture-adapter');
  }
});

test('every declared adapter has an independent capability entry, including MCP-only clients', () => {
  const adapters = listHarnessAdapters({ includeDisabled: true });
  const matrix = harnessCapabilityMatrix().harnesses;
  assert.deepEqual(adapters.map(item => item.id).sort(), matrix.map(item => item.id as string).filter(id => id !== 'custom').sort());
  for (const adapter of adapters) {
    const row = matrix.find(item => item.id === adapter.id);
    assert.ok(row, `missing capability matrix entry for ${adapter.id}`);
    const caps = row.capabilities as Record<string, string>;
    if (adapter.integration === 'mcp-only') {
      assert.equal(caps.mcp, 'partial');
      assert.equal(caps.skill, 'unsupported');
    } else assert.equal(caps.skill, 'native');
  }
});

test('removing the Codex adapter does not prevent shared core discovery', () => {
  const removed = unregisterHarnessAdapter('codex');
  assert.equal(removed, true);
  try {
    assert.equal(harnessAdapterEnabled('codex'), false);
    assert.equal(resolveSkills('local package discovery').harness, 'unspecified');
  } finally {
    registerHarnessAdapter({ id: 'codex', integration: 'native', capabilities: ['skills', 'mcp', 'hooks', 'native-config'] });
  }
});

test('architectural regression guard rejects implicit Codex defaults and a core Codex import', () => {
  const cli = readFileSync(join(process.cwd(), 'src/cli_main.ts'), 'utf8');
  const resolver = readFileSync(join(process.cwd(), 'src/resolver.ts'), 'utf8');
  const core = readFileSync(join(process.cwd(), 'src/core.ts'), 'utf8');
  assert.doesNotMatch(cli, /otherwise uses Codex|detectActiveHarness\(\)\s*\?\?\s*['"]codex['"]/i);
  assert.doesNotMatch(resolver, /harness\s*=\s*['"]codex['"]/);
  assert.doesNotMatch(core, /from ['"].*\/codex(?:\.js)?['"]/);
});

test('init without an active or explicit harness initializes shared data without creating Codex configuration', () => {
  const root = temp();
  const home = join(root, 'user');
  const emptyPath = join(root, 'bin');
  const dataHome = join(root, 'data');
  const codexHome = join(root, 'codex');
  const cli = join(process.cwd(), 'dist/cli.js');
  const result = spawnSync(process.execPath, [cli, 'init', '--json'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, HOME: home, PATH: emptyPath, CODEX_HOME: codexHome, HARNESS_BUDDY_HOME: dataHome, SKILL_MANAGER_HOME: undefined }
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout) as { activeHarness: string | null; initialized: boolean; libraryInitialized: boolean };
  assert.equal(output.initialized, true);
  assert.equal(output.libraryInitialized, true);
  assert.equal(output.activeHarness, null);
  assert.equal(existsSync(join(dataHome, 'registry.json')), true);
  assert.equal(existsSync(codexHome), false);
});

test('the renamed home variable takes precedence while the old storage path remains the default', async () => {
  const { dataHome } = await import('./store.js');
  assert.equal(dataHome(), process.env.HARNESS_BUDDY_HOME ?? process.env.SKILL_MANAGER_HOME ?? join(process.env.HOME ?? '.', '.local', 'share', 'skill-manager'));
});

test('HARNESS_BUDDY_HOME takes precedence over the legacy home variable', () => {
  const root = temp();
  const current = join(root, 'new-home');
  const legacy = join(root, 'old-home');
  const cli = join(process.cwd(), 'dist/cli.js');
  const result = spawnSync(process.execPath, [cli, 'init', '--json'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, HOME: join(root, 'user'), PATH: '', HARNESS_BUDDY_HOME: current, SKILL_MANAGER_HOME: legacy }
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(current, 'registry.json')), true);
  assert.equal(existsSync(legacy), false);
});

test('Codex hooks reject omitted harness instead of silently choosing Codex', () => {
  const result = spawnSync(process.execPath, [join(process.cwd(), 'dist/cli.js'), 'hook', 'pre-tool'], {
    input: '{}\n', encoding: 'utf8', env: { ...process.env, SKILL_MANAGER_HOOK_DEBUG: '1' }
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /explicit --harness/);
});

test('guided setup configures only explicitly selected native adapters', () => {
  const root = temp();
  const home = join(root, 'user');
  const codexHome = join(root, 'codex');
  const dataHome = join(root, 'data');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(home, '.agents'), { recursive: true });
  const cli = join(process.cwd(), 'dist/cli.js');
  const env = { ...process.env, HOME: home, CODEX_HOME: codexHome, SKILL_MANAGER_HOME: dataHome };
  const args = [cli, 'setup', '--guided', '--harness', 'claude', '--harness', 'freebuff'];
  const preview = spawnSync(process.execPath, args, { encoding: 'utf8', env });
  assert.equal(preview.status, 0, preview.stderr);
  const plan = JSON.parse(preview.stdout) as { planId: string; harnesses: string[]; harnessChecks: Record<string, unknown> };
  assert.deepEqual(plan.harnesses, ['claude', 'freebuff']);
  assert.ok(plan.harnessChecks.claude);
  assert.ok(plan.harnessChecks.freebuff);
  const applied = spawnSync(process.execPath, [...args, '--apply', '--plan-id', plan.planId], { encoding: 'utf8', env });
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(existsSync(join(codexHome, 'AGENTS.md')), false);
  assert.equal(existsSync(join(home, '.gemini/settings.json')), false);
  assert.equal(existsSync(join(home, '.claude.json')), true);
  assert.equal(existsSync(join(home, '.agents/mcp.json')), true);
  assert.equal(readFileSync(join(home, '.agents/mcp.json'), 'utf8').includes('skill-manager'), true);
});

test('guided setup describes MCP-only clients without fabricating native setup', () => {
  const root = temp();
  const cli = join(process.cwd(), 'dist/cli.js');
  for (const harness of ['aider', 'openai-agents-sdk']) {
    const result = spawnSync(process.execPath, [cli, 'setup', '--guided', '--harness', harness], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, HOME: join(root, 'user'), HARNESS_BUDDY_HOME: join(root, 'data'), SKILL_MANAGER_HOME: undefined }
    });
    assert.equal(result.status, 0, result.stderr);
    const plan = JSON.parse(result.stdout) as { harnesses: string[]; harnessChecks: Record<string, { integration: string; automaticClientConfiguration: boolean; capabilities: Record<string, string> }> };
    assert.deepEqual(plan.harnesses, [harness]);
    assert.equal(plan.harnessChecks[harness]?.integration, 'mcp-only');
    assert.equal(plan.harnessChecks[harness]?.automaticClientConfiguration, false);
    assert.equal(plan.harnessChecks[harness]?.capabilities.mcp, 'partial');
    assert.equal(existsSync(join(root, 'data')), false);
  }
});

test('disabling Codex leaves core CLI operations available and blocks only its adapter commands', () => {
  const root = temp();
  const home = join(root, 'user');
  const codexHome = join(root, 'codex');
  const dataHome = join(root, 'data');
  const cli = join(process.cwd(), 'dist/cli.js');
  const env = { ...process.env, HOME: home, CODEX_HOME: codexHome, SKILL_MANAGER_HOME: dataHome, HARNESS_BUDDY_DISABLED_ADAPTERS: 'codex', PATH: '' };
  const init = spawnSync(process.execPath, [cli, 'init', '--json'], { encoding: 'utf8', env });
  assert.equal(init.status, 0, init.stderr);
  assert.equal(existsSync(join(dataHome, 'registry.json')), true);
  assert.equal(existsSync(codexHome), false);
  const codex = spawnSync(process.execPath, [cli, 'codex', 'doctor', '--json'], { encoding: 'utf8', env });
  assert.equal(codex.status, 1);
  assert.match(codex.stdout + codex.stderr, /adapter is disabled/);
});
