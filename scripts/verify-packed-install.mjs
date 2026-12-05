import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = process.cwd();
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'skill-manager-packed-')));
const npmCli = process.env.npm_execpath;
assert.ok(npmCli, 'run this verifier with npm run');
const inheritedEnv = { ...process.env };
for (const key of Object.keys(inheritedEnv)) if (/^npm_config_/i.test(key) || /(?:API_KEY|TOKEN|SECRET|CREDENTIAL)/i.test(key)) delete inheritedEnv[key];
const env = { ...inheritedEnv, HOME: temp, USERPROFILE: temp, SKILL_MANAGER_HOME: join(temp, 'data'), SKILL_MANAGER_SKILL_ROOTS: join(temp, 'empty-skills'), OPENAI_API_KEY: '', CODEX_API_KEY: '', CODEX_HOME: join(temp, 'no-codex'), PATH: join(temp, 'empty-path'), npm_config_userconfig: join(temp, 'npmrc'), npm_config_globalconfig: join(temp, 'global-npmrc') };
mkdirSync(env.PATH);
mkdirSync(env.SKILL_MANAGER_SKILL_ROOTS);
mkdirSync(env.SKILL_MANAGER_HOME, { recursive: true });
writeFileSync(env.npm_config_userconfig, '');
writeFileSync(env.npm_config_globalconfig, '');
const run = (args, options = {}) => {
  const result = spawnSync(process.execPath, [npmCli, ...args], { cwd: root, encoding: 'utf8', env, timeout: 120_000, ...options });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${args.join(' ')} failed\n${result.stderr}`);
  return result.stdout.trim();
};

try {
  const pack = JSON.parse(run(['pack', '--ignore-scripts', '--pack-destination', temp, '--json']))[0];
  const prefix = join(temp, 'prefix');
  mkdirSync(prefix);
  run(['install', '--prefix', prefix, '--no-audit', '--no-fund', join(temp, pack.filename)], { cwd: temp });
  const tree = JSON.parse(run(['ls', '--prefix', prefix, '--omit=dev', '--all', '--json'], { cwd: temp }));
  const serialized = JSON.stringify(tree);
  assert.equal(serialized.includes('@openai/codex-sdk'), false, 'core install unexpectedly contains the optional SDK');
  const cli = join(prefix, 'node_modules', 'skill-manager', 'dist', 'cli.js');
  assert.ok(existsSync(join(prefix, 'node_modules', '.bin', process.platform === 'win32' ? 'skill-manager.cmd' : 'skill-manager')));
  const initialized = spawnSync(process.execPath, [cli, 'init', '--json'], { encoding: 'utf8', env, timeout: 30_000 });
  assert.equal(initialized.status, 0, initialized.stderr);
  const version = spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8', env });
  assert.equal(version.status, 0, version.stderr);
  const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8', env });
  assert.equal(help.status, 0, help.stderr);
  const missingAdapter = spawnSync(process.execPath, [cli, 'codex', 'run', 'smoke task', '--json'], { encoding: 'utf8', env });
  assert.equal(missingAdapter.status, 1);
  assert.equal(JSON.parse(missingAdapter.stdout).error.code, 'OPTIONAL_ADAPTER_MISSING');
  const codexDiagnostic = spawnSync(process.execPath, [cli, 'codex', 'doctor', '--json'], { encoding: 'utf8', env, timeout: 30_000 });
  assert.equal(codexDiagnostic.status, 0, codexDiagnostic.stderr);
  assert.equal(JSON.parse(codexDiagnostic.stdout).sdk.available, false);
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e', "import * as core from 'skill-manager'; if (!core.runMcpServer || !core.resolveSkills || !core.resolveDependencyPlan) process.exit(2); core.resolveSkills('portable package smoke'); core.resolveDependencyPlan([{contentId:'missing--0000000000000000'}], process.env.SKILL_MANAGER_HOME); console.log(core.PRODUCT_VERSION)"], { cwd: prefix, encoding: 'utf8', env });
  assert.equal(imported.status, 0, imported.stderr);
  const compatibility = spawnSync(process.execPath, [cli, 'compatibility', '--json'], { encoding: 'utf8', env });
  assert.equal(compatibility.status, 0, compatibility.stderr);
  assert.equal(JSON.parse(compatibility.stdout).productVersion, version.stdout.trim());
  for (const command of [['search', 'portable package smoke', '--json'], ['resolve', 'portable package smoke', '--json'], ['dependencies', 'resolve', 'missing--0000000000000000', '--json'], ['sources', 'list', '--json']]) {
    const result = spawnSync(process.execPath, [cli, ...command], { encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
    JSON.parse(result.stdout);
  }
  for (const mode of ['runtime', 'admin']) {
    const args = [cli, 'mcp', 'serve', ...(mode === 'admin' ? ['--admin'] : [])];
    const input = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', clientInfo: { name: 'packed-install-smoke', version: '1' }, capabilities: {} } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'product_status', arguments: { clientVersion: '0.0.0' } } }
    ].map(value => JSON.stringify(value)).join('\n') + '\n';
    const server = spawnSync(process.execPath, args, { encoding: 'utf8', env, input, timeout: 30_000 });
    assert.equal(server.status, 0, server.stderr);
    const rows = server.stdout.trim().split(/\r?\n/).map(value => JSON.parse(value));
    const listed = rows.find(value => value.id === 2).result.tools.map(value => value.name);
    assert.ok(listed.includes('product_status'));
    assert.equal(listed.includes('skill_create'), mode === 'admin');
    const status = JSON.parse(rows.find(value => value.id === 3).result.content[0].text);
    assert.equal(status.productVersion, version.stdout.trim());
    assert.equal(status.cliServerMismatch, true);
  }
  const registryPath = join(env.SKILL_MANAGER_HOME, 'registry.json');
  const unsupported = '{"version":99,"skills":[]}\n';
  writeFileSync(registryPath, unsupported);
  const failedRead = spawnSync(process.execPath, [cli, 'search', 'smoke', '--json'], { encoding: 'utf8', env });
  assert.equal(failedRead.status, 1);
  assert.equal(JSON.parse(failedRead.stdout).error.code, 'UNSUPPORTED_SCHEMA');
  assert.equal(readFileSync(registryPath, 'utf8'), unsupported, 'unsupported schema was modified');
  const failedMcp = spawnSync(process.execPath, [cli, 'mcp', 'serve'], {
    encoding: 'utf8', env,
    input: [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'skill_search', arguments: { query: 'smoke' } } }
    ].map(value => JSON.stringify(value)).join('\n') + '\n'
  });
  assert.equal(failedMcp.status, 0, failedMcp.stderr);
  assert.equal(JSON.parse(failedMcp.stdout.trim().split(/\r?\n/).at(-1)).result.structuredContent.error.code, 'UNSUPPORTED_SCHEMA');
  assert.equal(readFileSync(registryPath, 'utf8'), unsupported, 'MCP changed unsupported schema');
  const sourcePath = join(env.SKILL_MANAGER_HOME, 'approved-sources.json');
  const unsupportedSource = '{"version":99,"sources":[]}\n';
  writeFileSync(sourcePath, unsupportedSource);
  const sourceCompatibility = spawnSync(process.execPath, [cli, 'compatibility', '--json'], { encoding: 'utf8', env });
  assert.equal(JSON.parse(sourceCompatibility.stdout).sourceRegistryState, 'unsupported-newer');
  const failedSourceRead = spawnSync(process.execPath, [cli, 'sources', 'list', '--json'], { encoding: 'utf8', env });
  assert.equal(failedSourceRead.status, 1);
  assert.equal(JSON.parse(failedSourceRead.stdout).error.code, 'UNSUPPORTED_SCHEMA');
  assert.equal(readFileSync(sourcePath, 'utf8'), unsupportedSource, 'unsupported source registry was modified');
  assert.ok(readFileSync(join(prefix, 'node_modules', 'skill-manager', 'dist', 'core.js'), 'utf8'));
  console.log(`Packed install verified: ${pack.filename}; core dependency tree has no Codex SDK.`);
} finally { rmSync(temp, { recursive: true, force: true }); }
