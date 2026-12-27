import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { detectActiveHarness } from './harness.js';
import { harnessAdapterEnabled, listHarnessAdapters, listNativeHarnessAdapters, registerHarnessAdapter, setHarnessAdapterEnabled, unregisterHarnessAdapter } from './harness_adapters.js';
import { harnessCapabilityMatrix } from './harness.js';
import { resolveSkills } from './resolver.js';
import { readRegistry, writeRegistry } from './store.js';

const temp = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'harness-independent-')));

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
  assert.equal(adapters.length, 14);
  assert.deepEqual(adapters.filter(item=>item.integration==='inventory-only').map(item=>item.id).sort(),['kiro','qwen']);
  assert.equal(adapters.some(item => item.id === 'openai-agents-sdk'), false);
  assert.deepEqual(adapters.map(item => item.id).sort(), matrix.map(item => item.id as string).filter(id => id !== 'custom').sort());
  for (const adapter of adapters) {
    const row = matrix.find(item => item.id === adapter.id);
    assert.ok(row, `missing capability matrix entry for ${adapter.id}`);
    const caps = row.capabilities as Record<string, string>;
    if (adapter.integration === 'mcp-only') {
      assert.equal(caps.mcp, 'partial');
      assert.equal(caps.skill, 'unsupported');
    } else if (adapter.integration === 'inventory-only') {
      assert.ok(['kiro','qwen'].includes(adapter.id));
      assert.deepEqual(adapter.capabilities, []);
      assert.equal(row.declaredSupport,'unsupported');
      assert.equal(row.verificationStatus,'inventory-only');
      assert.equal(row.connected,null);assert.equal(row.mcpConfigured,null);
      assert.equal(row.hostHandshake,'not-observed');
      assert.equal(caps.skill, 'unsupported');
      assert.equal(caps.mcp, 'unsupported');
      assert.ok(Object.values(caps).every(value => value === 'unsupported' || value === 'disabled-by-policy'));
    } else if (adapter.integration === 'manual-native') {
      assert.equal(adapter.id, 'aider');
      assert.equal(caps.rule, 'native');
      assert.equal(caps.mcp, 'unsupported');
      assert.equal(caps.skill, 'unsupported');
    } else assert.equal(caps.skill, 'native');
  }
});

test('Qwen and Kiro are listed as inventory-only and never enter native setup or detection', () => {
  for(const id of ['qwen','kiro']){
    const adapter=listHarnessAdapters({includeDisabled:true}).find(row=>row.id===id);
    assert.deepEqual(adapter,{id,integration:'inventory-only',capabilities:[]});
    assert.equal(listNativeHarnessAdapters().some(row=>row.id===id),false);
    assert.throws(()=>registerHarnessAdapter({id,integration:'native',capabilities:['skills']}),/Reserved inventory-only host/);
  }
  assert.equal(detectActiveHarness({ QWEN_CODE: '1' }), undefined);
  assert.equal(detectActiveHarness({ KIRO_CLI: '1' }), undefined);
  assert.throws(() => registerHarnessAdapter({ id: 'fixture-inventory', integration: 'inventory-only', capabilities: ['skills'] }), /cannot declare runtime capabilities/);
  const cli = readFileSync(join(process.cwd(), 'src/cli_main.ts'), 'utf8');
  assert.match(cli, /adapter\.integration === 'manual-native' \|\| adapter\.integration === 'mcp-only'/);
});

test('guided setup refuses both inventory-only hosts before writes',()=>{
  const root=temp();
  try{
    const home=join(root,'home'),data=join(root,'data');mkdirSync(home);
    const env={...process.env,HOME:home,USERPROFILE:home,HARNESS_BUDDY_HOME:data,PATH:''};
    const cli=join(process.cwd(),'dist','cli.js');
    for(const id of ['qwen','kiro']){
      const result=spawnSync(process.execPath,[cli,'setup','--guided','--harness',id],{cwd:root,env,encoding:'utf8'});
      assert.notEqual(result.status,0);
      assert.match(result.stderr,/Unsupported or disabled harness adapter/);
      assert.equal(existsSync(data),false);
      assert.equal(existsSync(join(home,'.qwen')),false);
      assert.equal(existsSync(join(home,'.kiro')),false);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('removing the Codex adapter does not prevent shared core discovery', () => {
  const removed = unregisterHarnessAdapter('codex');
  assert.equal(removed, true);
  try {
    assert.equal(harnessAdapterEnabled('codex'), false);
    const home = temp();
    writeRegistry(readRegistry(home), home);
    assert.equal(resolveSkills('local package discovery', { home }).harness, 'unspecified');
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
    env: { ...process.env, HOME: home, PATH: emptyPath, CODEX_HOME: codexHome, HARNESS_BUDDY_HOME: dataHome }
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout) as { activeHarness: string | null; initialized: boolean; libraryInitialized: boolean };
  assert.equal(output.initialized, true);
  assert.equal(output.libraryInitialized, true);
  assert.equal(output.activeHarness, null);
  assert.equal(existsSync(join(dataHome, 'registry.json')), true);
  assert.equal(existsSync(codexHome), false);
});

test('the configured home is used for the library', () => {
  const root = temp();
  const current = join(root, 'new-home');
  const cli = join(process.cwd(), 'dist/cli.js');
  const result = spawnSync(process.execPath, [cli, 'init', '--json'], {
    cwd: root, encoding: 'utf8',
    env: { ...process.env, HOME: join(root, 'user'), PATH: '', HARNESS_BUDDY_HOME: current }
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(current, 'registry.json')), true);
});

test('Codex hooks reject omitted harness instead of silently choosing Codex', () => {
  const result = spawnSync(process.execPath, [join(process.cwd(), 'dist/cli.js'), 'hook', 'pre-tool'], {
    input: '{}\n', encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOOK_DEBUG: '1' }
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /explicit --harness/);
});

test('guided setup configures only explicitly selected native adapters', () => {
  // mkdtemp on macOS can return /var/folders although the physical path is /private/var/folders.
  // Use the ordinary directory we actually created; production must still refuse linked native parents.
  const root = realpathSync(temp());
  const home = join(root, 'user');
  const codexHome = join(root, 'codex');
  const dataHome = join(root, 'data');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(home, '.agents'), { recursive: true });
  const cli = join(process.cwd(), 'dist/cli.js');
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, CODEX_HOME: codexHome, HARNESS_BUDDY_HOME: dataHome };
  delete env.CLAUDE_CONFIG_DIR; // Do not use any inherited real host configuration.
  delete env.HARNESS_BUDDY_DISABLED_ADAPTERS;
  const args = [cli, 'setup', '--guided', '--harness', 'claude', '--harness', 'freebuff'];
  const preview = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', env });
  assert.equal(preview.status, 0, preview.stderr);
  const plan = JSON.parse(preview.stdout) as { planId: string; harnesses: string[]; harnessChecks: Record<string, unknown> };
  assert.deepEqual(plan.harnesses, ['claude', 'freebuff']);
  assert.ok(plan.harnessChecks.claude);
  assert.ok(plan.harnessChecks.freebuff);
  const applied = spawnSync(process.execPath, [...args, '--apply', '--plan-id', plan.planId], { cwd: root, encoding: 'utf8', env });
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(existsSync(join(codexHome, 'AGENTS.md')), false);
  assert.equal(existsSync(join(home, '.gemini/settings.json')), false);
  assert.equal(existsSync(join(home, '.claude.json')), true);
  assert.equal(existsSync(join(home, '.agents/mcp.json')), true);
  assert.equal(readFileSync(join(home, '.agents/mcp.json'), 'utf8').includes('harness-buddy'), true);
});

test('guided setup refuses a linked native configuration parent without changing its target', () => {
  const root = realpathSync(temp());
  const home = join(root, 'user');
  const foreign = join(root, 'foreign');
  mkdirSync(home);
  mkdirSync(foreign);
  mkdirSync(join(home, '.claude'));
  symlinkSync(foreign, join(home, '.agents'), 'dir');
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, CODEX_HOME: join(root, 'codex'), HARNESS_BUDDY_HOME: join(root, 'data') };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.HARNESS_BUDDY_DISABLED_ADAPTERS;
  const args = [join(process.cwd(), 'dist/cli.js'), 'setup', '--guided', '--harness', 'claude', '--harness', 'freebuff'];
  const preview = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', env });
  assert.equal(preview.status, 0, preview.stderr);
  const plan = JSON.parse(preview.stdout) as { planId: string };
  const applied = spawnSync(process.execPath, [...args, '--apply', '--plan-id', plan.planId], { cwd: root, encoding: 'utf8', env });
  assert.notEqual(applied.status, 0);
  assert.match(applied.stderr, /Selected integration preflight incomplete/);
  assert.equal(existsSync(join(foreign, 'mcp.json')), false);
  assert.equal(existsSync(join(foreign, 'skills')), false);
  assert.equal(existsSync(join(home, '.claude.json')), false);
  assert.equal(existsSync(join(home, '.claude/CLAUDE.md')), false);
});

test('guided setup describes manual native clients without fabricating automatic setup', () => {
  const root = temp();
  const cli = join(process.cwd(), 'dist/cli.js');
  for (const harness of ['aider']) {
    const result = spawnSync(process.execPath, [cli, 'setup', '--guided', '--harness', harness], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, HOME: join(root, 'user'), HARNESS_BUDDY_HOME: join(root, 'data') }
    });
    assert.equal(result.status, 0, result.stderr);
    const plan = JSON.parse(result.stdout) as { harnesses: string[]; harnessChecks: Record<string, { integration: string; automaticClientConfiguration: boolean; capabilities: Record<string, string> }> };
    assert.deepEqual(plan.harnesses, [harness]);
    assert.equal(plan.harnessChecks[harness]?.integration, 'manual-native');
    assert.equal(plan.harnessChecks[harness]?.automaticClientConfiguration, false);
    assert.equal(plan.harnessChecks[harness]?.capabilities.rule, 'native');
    assert.equal(plan.harnessChecks[harness]?.capabilities.mcp, 'unsupported');
    assert.equal(existsSync(join(root, 'data')), false);
  }
});

test('disabling Codex leaves core CLI operations available and blocks only its adapter commands', () => {
  const root = temp();
  const home = join(root, 'user');
  const codexHome = join(root, 'codex');
  const dataHome = join(root, 'data');
  const cli = join(process.cwd(), 'dist/cli.js');
  const env = { ...process.env, HOME: home, CODEX_HOME: codexHome, HARNESS_BUDDY_HOME: dataHome, HARNESS_BUDDY_DISABLED_ADAPTERS: 'codex', PATH: '' };
  const init = spawnSync(process.execPath, [cli, 'init', '--json'], { encoding: 'utf8', env });
  assert.equal(init.status, 0, init.stderr);
  assert.equal(existsSync(join(dataHome, 'registry.json')), true);
  assert.equal(existsSync(codexHome), false);
  const codex = spawnSync(process.execPath, [cli, 'codex', 'doctor', '--json'], { encoding: 'utf8', env });
  assert.equal(codex.status, 1);
  assert.match(codex.stdout + codex.stderr, /adapter is disabled/);
});

test('scoped matrix distinguishes wiring contracts from observed component loading', () => {
  const home = temp();
  const baseline = harnessCapabilityMatrix(home, home, home).harnesses;
  const scoped = harnessCapabilityMatrix(home, home, home, true).harnesses;
  type Scope = { support: Record<string, string>; evidence: Record<string, string> };
  for (const row of scoped) {
    const matrix = row.capabilityScopes as { global: Scope; project: Scope };
    const legacy = baseline.find(item => item.id === row.id);
    assert.deepEqual(matrix.global.support, legacy?.capabilities);
    assert.deepEqual(matrix.global.evidence, legacy?.capabilityEvidence);
    assert.equal(legacy?.capabilityScopes, undefined);
    assert.ok(Object.values(row.componentHostVerification as Record<string, string>).every(item => item === 'unobserved'));
    assert.equal(matrix.project.support.agent, 'disabled-by-policy');
    if (row.id === 'freebuff') {
      assert.equal(matrix.global.support.rule, 'unsupported');
      assert.equal(matrix.project.support.rule, 'native');
    }
    if (row.id === 'codex') {
      assert.equal(matrix.global.support.workflow, 'partial');
      assert.equal(matrix.project.support.workflow, 'preview-only');
    }
  }
});

test('guided unrelated manual setup remains available when unselected Codex has a linked authority',()=>{
  if(process.platform==='win32')return;
  const root=temp();
  try{
  const home=join(root,'user'),actual=join(root,'actual-codex'),alias=join(root,'linked-codex'),data=join(root,'data');
  mkdirSync(home);mkdirSync(actual);symlinkSync(actual,alias);
  const owner=join(actual,'AGENTS.override.md');
  const bytes='Authored linked owner bytes.\n';writeFileSync(owner,bytes);
  const cli=join(process.cwd(),'dist/cli.js');
  const env={...process.env,HOME:home,USERPROFILE:home,CODEX_HOME:alias,CODEX_CLI_PATH:join(root,'absent-codex'),HARNESS_BUDDY_HOME:data,PATH:''};
  const preview=spawnSync(process.execPath,[cli,'setup','--guided','--harness','aider','--json'],{cwd:root,env,encoding:'utf8'});
  assert.equal(preview.status,0,preview.stderr+preview.stdout);
  const plan=JSON.parse(preview.stdout);
  assert.deepEqual(plan.harnesses,['aider']);assert.equal(plan.harnessChecks.aider.automaticClientConfiguration,false);
  const refused=spawnSync(process.execPath,[cli,'setup','--guided','--harness','codex','--json'],{cwd:root,env,encoding:'utf8'});
  assert.notEqual(refused.status,0);
  assert.match(refused.stdout+refused.stderr,/canonical directory/);
  assert.equal(existsSync(data),false);
  assert.equal(readFileSync(owner,'utf8'),bytes);
  assert.equal(existsSync(join(actual,'AGENTS.md')),false);
  }finally{rmSync(root,{recursive:true,force:true})}
});
