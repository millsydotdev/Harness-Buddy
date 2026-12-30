import assert from 'node:assert/strict';
import { chmodSync, constants, copyFileSync, cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, delimiter } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { runRegistrationFixture, RegistrationFixtureRetirementError, stripHbFixtureControls } from './registration-cli-fixture-progress.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { readConsumerLock, assertInstalledProductionGraph, assertCanonicalProductionTree, verifyBundleReceipt, assertBundleManifest } from './consumer-lock.mjs';
import { assertPublicNpmLock,npmRegistryEgress,publicNpmRegistry,withoutRegistryEgress } from './npm-registry-egress.mjs';

const root = process.cwd();
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'harness-buddy-packed-')));
let retainedRegistrationFixture=false;
const npmCli = process.env.npm_execpath;
assert.ok(npmCli, 'run this verifier with npm run');
const egress=npmRegistryEgress(process.env);
const inheritedEnv = stripHbFixtureControls(withoutRegistryEgress(process.env));
for (const key of Object.keys(inheritedEnv)) if (/^npm_config_/i.test(key) || /(?:API_KEY|TOKEN|SECRET|CREDENTIAL)/i.test(key)) delete inheritedEnv[key];
const env = { ...inheritedEnv, HOME: temp, USERPROFILE: temp, APPDATA: join(temp,'appdata'), LOCALAPPDATA: join(temp,'localappdata'), XDG_CONFIG_HOME: join(temp,'xdg-config'), XDG_DATA_HOME: join(temp,'xdg-data'), HARNESS_BUDDY_HOME: join(temp, 'data'), HARNESS_BUDDY_SKILL_ROOTS: join(temp, 'empty-skills'), OPENAI_API_KEY: '', CODEX_API_KEY: '', CODEX_HOME: join(temp, 'no-codex'), PATH: join(temp, 'empty-path'), npm_config_userconfig: join(temp, 'npmrc'), npm_config_globalconfig: join(temp, 'global-npmrc') };
mkdirSync(env.PATH);
mkdirSync(env.HARNESS_BUDDY_SKILL_ROOTS);
mkdirSync(env.HARNESS_BUDDY_HOME, { recursive: true });
writeFileSync(env.npm_config_userconfig, '');
writeFileSync(env.npm_config_globalconfig, '');
const run = (args, options = {}, network = false) => {
  const result = spawnSync(process.execPath, [npmCli, ...args,...(network?['--registry='+publicNpmRegistry]:[])], { cwd: root, encoding: 'utf8', env:network?{...env,...egress}:env, timeout: 120_000, ...options });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${args.join(' ')} failed\n${result.stderr}`);
  return result.stdout.trim();
};

// Authored dependency-free native host fixture. On Win32 use npm's actual
// installed .cmd output, not a POSIX shebang mislabeled as a batch file.
const nativeHostFixture=(parent,name,body)=>{
  mkdirSync(parent,{recursive:true});
  if(process.platform!=='win32'){
    const entry=join(parent,name);
    writeFileSync(entry,`#!${process.execPath}\n${body}\n`,{mode:0o755});
    chmodSync(entry,0o755);
    return entry;
  }
  const scope=realpathSync(mkdtempSync(join(parent,'native-fixture-')));
  const source=join(scope,'source'),prefix=join(scope,'prefix');
  mkdirSync(source);mkdirSync(prefix);
  writeFileSync(join(source,'package.json'),JSON.stringify({name:'hb-native-host-fixture',version:'1.0.0',bin:{[name]:'entry.cjs'}}));
  writeFileSync(join(source,'entry.cjs'),`#!/usr/bin/env node\n${body}\n`);
  const packed=JSON.parse(run(['pack','--offline','--ignore-scripts','--json','--pack-destination',scope],{cwd:source}))[0];
  assert.equal(packed.filename,'hb-native-host-fixture-1.0.0.tgz');
  run(['install','--offline','--ignore-scripts','--no-audit','--no-fund','--prefix',prefix,join(scope,packed.filename)],{cwd:scope});
  return realpathSync(join(prefix,'node_modules','.bin',name+'.cmd'));
};
const fixtureEnv=(base,command)=>({...Object.fromEntries(Object.entries(base).filter(([key])=>key.toLowerCase()!=='path')),PATH:[dirname(command),dirname(process.execPath)].join(delimiter),CODEX_CLI_PATH:command});

const assertWorkerGuidance = (text) => {
  assert.match(text, /native discovery and activation tools first/);
  assert.match(text, /User-authorized or parent-authorized delegation/);
  assert.match(text, /Harness Buddy does not dispatch agents or grant delegation/);
  assert.match(text, /minimal non-sensitive technical categories/);
  assert.match(text, /never submit raw task prompts/);
  assert.match(text, /without duplicating native skill activation/);
  assert.doesNotMatch(text, /delegation and agent dispatch are disabled|resolve "<task>"/);
};
const packedProjectStatus = (cli, project, projectEnv, launchArgs = []) => {
  const input = [
    {jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',clientInfo:{name:'packed-project-registration-proof',version:'1'},capabilities:{}}},
    {jsonrpc:'2.0',method:'notifications/initialized'},
    {jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'project_status',arguments:{}}},
  ].map(value=>JSON.stringify(value)).join('\n')+'\n';
  const r = spawnSync(process.execPath,[cli,'mcp','serve',...launchArgs],{encoding:'utf8',env:projectEnv,cwd:project,input,timeout:10_000});
  assert.equal(r.status,0,r.stderr);
  const replies = r.stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line));
  const result = replies.find(row=>row.id===2)?.result;
  assert.ok(result && result.isError!==true);
  return JSON.parse(result.content[0].text);
};

try {
  const {raw: canonicalShrinkwrap, lock: canonicalLock} = readConsumerLock(root);
  assert.ok(!existsSync(join(root,'.npmrc')),'Project npm configuration requires explicit registry review before package acceptance');
  assertPublicNpmLock(canonicalLock);
  const stage = join(temp,'pack-source');
  mkdirSync(stage);
  const manifest = JSON.parse(readFileSync(join(root,'package.json'),'utf8'));
  assertBundleManifest(manifest,canonicalLock);
  // Always build the actual acceptance tarball from an independently clean
  // production-only npm-ci tree. Never copy developer node_modules or SDK.
  const staged = new Set(['package.json','npm-shrinkwrap.json',...manifest.files.filter(name=>!name.startsWith('!'))]);
  for (const name of ['LICENSE','LICENSE.md','LICENSE.txt','COPYING','NOTICE']) if(existsSync(join(root,name))) staged.add(name);
  for(const name of staged){
    assert.ok(name && !name.split('/').includes('..') && !name.startsWith('/'),'Unsafe package staging path');
    mkdirSync(dirname(join(stage,name)),{recursive:true});
    cpSync(join(root,name),join(stage,name),{recursive:true});
  }
  run(['ci','--omit=dev','--ignore-scripts','--no-audit','--no-fund'],{cwd:stage},true);
  assert.deepEqual(readFileSync(join(stage,'npm-shrinkwrap.json')),canonicalShrinkwrap);
  assertCanonicalProductionTree(canonicalLock,JSON.parse(readFileSync(join(stage,'node_modules','.package-lock.json'),'utf8')));
  const canonicalBundle=verifyBundleReceipt(canonicalLock,canonicalShrinkwrap,stage);
  const pack = JSON.parse(run(['pack', '--ignore-scripts', '--pack-destination', temp, '--json'],{cwd:stage}))[0];
  const testOnlyHelpers=['dist/test_hard_termination.test-helper.js','dist/test_native_host_fixture.test-helper.js','dist/skills.test-helper.js'];
  for(const helper of testOnlyHelpers)assert.ok(!pack.files.some(file=>file.path===helper),'packed archive included test-only helper: '+helper);
  assert.ok(pack.files.some(file => file.path === 'npm-shrinkwrap.json'), 'packed archive omitted canonical npm-shrinkwrap');
  assert.ok(pack.files.some(file => file.path === 'dist/native_writer.js'), 'packed archive omitted native writer authority implementation');
  assert.ok(pack.files.some(file => file.path === 'dist/native_host_process.js'), 'packed archive omitted native host process authority implementation');
  assert.ok(pack.files.some(file=>file.path==='dist/windows_acl.js'),'packed archive omitted Windows ACL authority');
  assert.ok(pack.files.some(file => file.path === 'dist/gemini_skill_namespace.js'), 'packed archive omitted Gemini skill namespace authority implementation');
  const inventoryModules=['qwen_inventory.js','kiro_inventory.js','ordinary_native_inventory.js'];
  for(const module of inventoryModules)assert.ok(pack.files.some(file=>file.path==='dist/'+module),'packed archive omitted an inventory runtime module: '+module);
  for(const test of ['qwen_inventory.test.js','kiro_inventory.test.js','qwen_status.test.js','kiro_status.test.js'])
    assert.ok(!pack.files.some(file=>file.path==='dist/'+test),'packed archive included an inventory test: '+test);
  assert.ok(pack.files.some(file=>file.path==='scripts/verify-native-host-discovery.mjs'),'packed archive omitted explicit native host qualification operator');
  assert.ok(pack.files.some(file=>file.path==='licenses/third-party/yoga-layout-3.2.1-LICENSE.txt'),'packed archive omitted supplemental Yoga notice');
  assert.ok(pack.files.some(file=>file.path==='licenses/third-party/production-bundle.json'),'packed archive omitted production receipt');
  assert.deepEqual(pack.files.filter(file=>file.path.startsWith('skills/')).map(file=>file.path),['skills/harness-buddy/SKILL.md'],'Packed archive included unexpected skill content.');
  const prefix = join(temp, 'prefix');
  mkdirSync(prefix);
  const workflowStarted = Date.now();
  const timings = {};
  let timingStart = Date.now();
  run(['install', '--ignore-scripts', '--prefix', prefix, '--no-audit', '--no-fund', join(temp, pack.filename)], { cwd: temp },true);
  timings.installationMs = Date.now() - timingStart;
  const tree = JSON.parse(run(['ls', '--prefix', prefix, '--omit=dev', '--all', '--json'], { cwd: temp }));
  const serialized = JSON.stringify(tree);
  const installedShrinkwrap=join(prefix,'node_modules','harness-buddy','npm-shrinkwrap.json');
  assert.deepEqual(readFileSync(installedShrinkwrap),canonicalShrinkwrap,'installed shrinkwrap bytes differ');
  const dependencyGraph=assertInstalledProductionGraph(canonicalLock,JSON.parse(readFileSync(join(prefix,'node_modules','.package-lock.json'),'utf8')),'harness-buddy');
  const bundledRoot=join(prefix,'node_modules','harness-buddy');
  const installedManifest=JSON.parse(readFileSync(join(bundledRoot,'package.json'),'utf8'));
  for(const field of ['name','version','private','license','repository','homepage','bugs','exports','bin','engines'])assert.deepEqual(installedManifest[field],manifest[field],'Installed package metadata differs: '+field);
  assert.equal(installedManifest.private,true,'Packed installation must retain the current npm publication fence.');
  for(const helper of testOnlyHelpers)assert.ok(!existsSync(join(bundledRoot,helper)),'installed archive included test-only helper: '+helper);
  assert.deepEqual(readFileSync(join(bundledRoot,'dist','native_writer.js')),readFileSync(join(root,'dist','native_writer.js')),'installed native writer bytes differ from the qualified build');
  assert.deepEqual(readFileSync(join(bundledRoot,'dist','native_host_process.js')),readFileSync(join(root,'dist','native_host_process.js')),'installed native host process bytes differ from the qualified build');
  assert.deepEqual(readFileSync(join(bundledRoot,'dist','windows_acl.js')),readFileSync(join(root,'dist','windows_acl.js')),'installed Windows ACL authority bytes differ');
  assert.deepEqual(readFileSync(join(bundledRoot,'dist','gemini_skill_namespace.js')),readFileSync(join(root,'dist','gemini_skill_namespace.js')),'installed Gemini skill namespace bytes differ from the qualified build');
  for(const module of inventoryModules)assert.deepEqual(readFileSync(join(bundledRoot,'dist',module)),readFileSync(join(root,'dist',module)),'installed inventory runtime bytes differ: '+module);
  assert.deepEqual(readFileSync(join(bundledRoot,'dist','registrations.js')),readFileSync(join(root,'dist','registrations.js')),'installed registration authority bytes differ');
  assert.deepEqual(readFileSync(join(bundledRoot,'dist','mcp_project_binding.js')),readFileSync(join(root,'dist','mcp_project_binding.js')),'installed MCP project binding authority bytes differ');
  const nativeOperator=join(bundledRoot,'scripts','verify-native-host-discovery.mjs');
  assert.deepEqual(readFileSync(nativeOperator),readFileSync(join(root,'scripts','verify-native-host-discovery.mjs')),'installed native host operator bytes differ');
  const noHost=spawnSync(process.execPath,[nativeOperator],{cwd:temp,env,encoding:'utf8',timeout:10_000});
  assert.equal(noHost.status,1,'native host operator must refuse without explicit manifest');
  assert.match(noHost.stderr,/usage-native-host-verification-manifest-required/);
  const installedBundle=verifyBundleReceipt(canonicalLock,canonicalShrinkwrap,bundledRoot);
  assert.deepEqual(installedBundle,canonicalBundle,'Installed bundled bytes differ from independently clean canonical package tree.');
  assert.deepEqual(readFileSync(join(bundledRoot,'licenses','third-party','production-bundle.json')),readFileSync(join(root,'licenses','third-party','production-bundle.json')));
  const packageReceipt={ consumerDependencyGraph:dependencyGraph, bundledFiles:installedBundle.totalFiles, packBytes:pack.size, unpackedBytes:pack.unpackedSize, packEntries:pack.entryCount, packIntegrity:pack.integrity, packSha256:createHash('sha256').update(readFileSync(join(temp,pack.filename))).digest('hex'), shrinkwrapSha256:createHash('sha256').update(canonicalShrinkwrap).digest('hex') };
  console.log(JSON.stringify(packageReceipt));
  assert.equal(serialized.includes('@openai/codex-sdk'), false, 'core install unexpectedly contains the optional SDK');
  const cli = join(prefix, 'node_modules', 'harness-buddy', 'dist', 'cli.js');
  assert.ok(existsSync(join(prefix, 'node_modules', '.bin', process.platform === 'win32' ? 'harness-buddy.cmd' : 'harness-buddy')));
  const installedSkill = join(prefix, 'node_modules', 'harness-buddy', 'skills', 'harness-buddy', 'SKILL.md');
  assert.ok(existsSync(installedSkill), 'packed runtime is missing the Harness Buddy skill');
  assertWorkerGuidance(readFileSync(installedSkill,'utf8'));
  const tuiRenderer = join(prefix, 'node_modules', 'harness-buddy', 'dist', 'tui', 'renderer.js');
  assert.ok(existsSync(join(prefix, 'node_modules', 'harness-buddy', 'dist', 'tui', 'discovery.js')), 'packed TUI is missing its discovery module');
  const tuiImport = spawnSync(process.execPath, [tuiRenderer], { encoding: 'utf8', env });
  assert.equal(tuiImport.status, 0, `packed TUI module graph failed to load\n${tuiImport.stderr}`);
  timingStart = Date.now();
  const initEnv={...env,HARNESS_BUDDY_TESTING:'1',HARNESS_BUDDY_TEST_INIT_PROGRESS:'1'};
  const initialized = spawnSync(process.execPath, [cli, 'init', '--json'], { encoding: 'utf8', env:initEnv, timeout: 30_000 });
  const firstCoreOperationMs = Date.now() - timingStart;
  const initPhases=[...String(initialized.stderr??'').matchAll(/^HB_TEST_INIT_PHASE (begin|done|failed) ([a-z-]+) (\d+)ms$/gm)].map(match=>({state:match[1],phase:match[2],elapsedMs:Number(match[3])}));
  assert.equal(initialized.status, 0, JSON.stringify({
    event: 'packed-init-spawn-failed',
    status: initialized.status,
    signal: initialized.signal ?? null,
    errorCode: initialized.error?.code ?? null,
    elapsedMs: firstCoreOperationMs,
    stdoutBytes: Buffer.byteLength(initialized.stdout ?? ''),
    stderrBytes: Buffer.byteLength(initialized.stderr ?? ''),
    phases: initPhases,
    output: 'redacted',
  }));
  assert.deepEqual(initPhases.filter(item=>item.state==='done').map(item=>item.phase),['cli-ready','scan-skills','initialize-library','import-skills','native-links','user-gateways','harness-mcp','emit-result'],'packed init must complete each instrumented bounded first-run phase');
  timings.initializationPhases=initPhases;
  timings.firstCoreOperationMs = firstCoreOperationMs;
  timingStart = Date.now();
  const version = spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8', env });
  assert.equal(version.status, 0, version.stderr);
  const versionJson = spawnSync(process.execPath, [cli, '--version', '--json'], { encoding: 'utf8', env });
  assert.equal(versionJson.status, 0, versionJson.stderr);
  const packedVersion = JSON.parse(versionJson.stdout);
  assert.equal(typeof packedVersion.buildId, 'string');
  let windowsNativeLaunchers;
  const commandName = 'harness-buddy';
  const commandPath = join(prefix, 'node_modules', '.bin', process.platform === 'win32' ? `${commandName}.cmd` : commandName);
  if (process.platform === 'win32') {
    // Execute the actual npm-installed native launchers, not cli.js in their
    // place. Fixed relative names/flags from the disposable .bin directory;
    // no user data is interpolated into a shell command.
    const windowsRoot = process.env.SystemRoot;
    assert.ok(windowsRoot && /^([a-z]:[\\/])/i.test(windowsRoot), 'Missing native Windows system root');
    const system = join(windowsRoot, 'System32');
    const commandEnv = Object.fromEntries(Object.entries(env).filter(([key]) => key.toLowerCase() !== 'path'));
    commandEnv.PATH = dirname(process.execPath);
    const launchers = [
      { name: 'Command Prompt', program: join(system, 'cmd.exe'), args: ['/d', '/v:off', '/s', '/c', '.\\harness-buddy.cmd --version --json'] },
      { name: 'PowerShell', program: join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', '.\\harness-buddy.ps1', '--version', '--json'] },
    ];
    assert.ok(existsSync(join(dirname(commandPath), 'harness-buddy.ps1')), 'npm omitted native PowerShell launcher');
    for (const launcher of launchers) {
      const result = spawnSync(launcher.program, launcher.args, { cwd: dirname(commandPath), encoding: 'utf8', env: commandEnv, windowsHide: true, timeout: 30_000, killSignal: 'SIGKILL', shell: false });
      if (result.error) throw result.error;
      assert.equal(result.status, 0, `${launcher.name} installed launcher failed\n${result.stderr}`);
      assert.equal(JSON.parse(result.stdout).buildId, packedVersion.buildId, `${launcher.name} resolved a different build`);
    }
    windowsNativeLaunchers = { commandPrompt: true, powershell: true };
  } else {
    const result = spawnSync(commandPath, ['--version', '--json'], { encoding: 'utf8', env: { ...env, PATH: dirname(process.execPath) }, timeout: 30_000 });
    assert.equal(result.status, 0, `${commandName} executable failed\n${result.stderr}`);
    assert.equal(JSON.parse(result.stdout).buildId, packedVersion.buildId, `${commandName} executable resolved a different build`);
  }
  const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8', env });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Getting started/);
  const contextualHelp = spawnSync(process.execPath, [cli, 'packages', '--help', '--json'], { encoding: 'utf8', env });
  assert.equal(contextualHelp.status, 0, contextualHelp.stderr);
  assert.match(JSON.parse(contextualHelp.stdout), /immutable package versions/);
  const missingAdapter = spawnSync(process.execPath, [cli, 'codex', 'run', 'smoke task', '--json'], { encoding: 'utf8', env });
  assert.equal(missingAdapter.status, 1);
  assert.equal(JSON.parse(missingAdapter.stdout).error.code, 'OPTIONAL_ADAPTER_MISSING');
  const codexDiagnostic = spawnSync(process.execPath, [cli, 'codex', 'doctor', '--json'], { encoding: 'utf8', env, timeout: 30_000 });
  assert.equal(codexDiagnostic.status, 0, codexDiagnostic.stderr);
  assert.equal(JSON.parse(codexDiagnostic.stdout).sdk.available, false);
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e', "import * as core from 'harness-buddy'; if (!core.runMcpServer || !core.resolveSkills || !core.resolveDependencyPlan) process.exit(2); core.resolveSkills('portable package smoke'); core.resolveDependencyPlan([{contentId:'missing--0000000000000000'}], process.env.HARNESS_BUDDY_HOME); console.log(core.PRODUCT_VERSION)"], { cwd: prefix, encoding: 'utf8', env });
  assert.equal(imported.status, 0, imported.stderr);
  const compatibility = spawnSync(process.execPath, [cli, 'compatibility', '--json'], { encoding: 'utf8', env });
  assert.equal(compatibility.status, 0, compatibility.stderr);
  assert.equal(JSON.parse(compatibility.stdout).productVersion, JSON.parse(versionJson.stdout).version);
  assert.equal(JSON.parse(compatibility.stdout).buildId, JSON.parse(versionJson.stdout).buildId);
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
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'product_status', arguments: { clientVersion: '0.0.0', clientBuildId: 'stale-build' } } }
    ].map(value => JSON.stringify(value)).join('\n') + '\n';
    const server = spawnSync(process.execPath, args, { encoding: 'utf8', env, input, timeout: 30_000 });
    assert.equal(server.status, 0, server.stderr);
    const rows = server.stdout.trim().split(/\r?\n/).map(value => JSON.parse(value));
    assertWorkerGuidance(rows.find(value=>value.id===1).result.instructions);
    const listed = rows.find(value => value.id === 2).result.tools.map(value => value.name);
    assert.ok(listed.includes('product_status'));
    assert.equal(listed.includes('skill_create'), mode === 'admin');
    const status = JSON.parse(rows.find(value => value.id === 3).result.content[0].text);
    assert.equal(status.productVersion, JSON.parse(versionJson.stdout).version);
    assert.equal(status.cliServerMismatch, true);
    assert.equal(typeof status.buildId, 'string');
    assert.equal(status.cliServerBuildMismatch, true);
  }
  // Additional actual installed CLI Streamable HTTP acceptance, all loopback.
  const ephemeralToken=randomBytes(32).toString('hex');
  const http=spawn(process.execPath,[cli,'mcp','serve','--http','--port','0','--host','127.0.0.1','--token-env','HB_TEST_BEARER'],{env:{...env,HB_TEST_BEARER:ephemeralToken},stdio:['ignore','pipe','pipe']});
  let endpoint;
  try {
    endpoint=await new Promise((resolveReady,reject)=>{
      let text='';const timer=setTimeout(()=>reject(Error('Packed HTTP endpoint did not start')),10000);
      const done=(error,url)=>{clearTimeout(timer);error?reject(error):resolveReady(url);};
      http.stderr.on('data',chunk=>{text+=String(chunk);const match=/listening on (http:\/\/127\.0\.0\.1:\d+\/mcp)/.exec(text);if(match)done(null,match[1]);});
      http.once('error',err=>done(err));http.once('exit',code=>done(Error('Packed HTTP endpoint exited before startup: '+code)));
    });
    const send=(method,payload,headers={})=>fetch(endpoint,{method,headers:{'content-type':'application/json','accept':'application/json, text/event-stream',...headers},...(payload===undefined?{}:{body:JSON.stringify(payload)}),redirect:'error',signal:AbortSignal.timeout(5000)});
    const init={jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',clientInfo:{name:'packed-http-fixture',version:'1'},capabilities:{}}};
    assert.equal((await send('POST',init)).status,401);
    const auth={authorization:'Bearer '+ephemeralToken};
    assert.equal((await send('POST',init,{...auth,origin:'https://invalid.test'})).status,403);
    const initialized=await send('POST',init,auth);assert.equal(initialized.status,200);
    const sid=initialized.headers.get('mcp-session-id');assert.ok(sid);
    const initReply=await initialized.json();const protocol=initReply.result.protocolVersion;
    const session={...auth,'mcp-session-id':sid,'mcp-protocol-version':protocol};
    const list={jsonrpc:'2.0',id:2,method:'tools/list',params:{}};
    assert.equal((await send('POST',list,session)).status,409);
    assert.equal((await send('POST',{jsonrpc:'2.0',method:'notifications/initialized'},session)).status,202);
    const listed=await send('POST',list,session);assert.equal(listed.status,200);
    const tools=(await listed.json()).result.tools.map(t=>t.name);assert.ok(tools.includes('product_status'));assert.ok(!tools.includes('skill_create'));
    const stream=await send('GET',undefined,session);assert.equal(stream.status,200);
    const reader=stream.body.getReader();const chunk=await reader.read();assert.match(new TextDecoder().decode(chunk.value),/event: ready/);await reader.cancel();
    const status=await send('POST',{jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'product_status',arguments:{clientVersion:packedVersion.version,clientBuildId:packedVersion.buildId}}},session);
    assert.equal(status.status,200);const statusPayload=JSON.parse((await status.json()).result.content[0].text);
    assert.equal(statusPayload.buildId,packedVersion.buildId);assert.equal(statusPayload.cliServerBuildMismatch,false);
    assert.equal((await send('DELETE',undefined,session)).status,200);
    assert.equal((await send('POST',list,session)).status,404);
    console.log(JSON.stringify({packedHttp:'passed',tools:tools.length,credential:'ephemeral authored fixture only',cleanup:'DELETE and rejected replay',hostHandshake:'not third-party host'}));
  } finally {
    http.kill('SIGTERM');
    await new Promise(resolve=>{if(http.exitCode!==null||http.signalCode!==null){resolve();return;}const timer=setTimeout(()=>{http.kill('SIGKILL');resolve();},5000);http.once('exit',()=>{clearTimeout(timer);resolve();});});
  }
  const coreOnlyHome = join(temp, 'core-only-data');
  const coreOnlyEnv = { ...env, HARNESS_BUDDY_HOME: coreOnlyHome };
  const coreOnlyPreview = spawnSync(process.execPath, [cli, 'setup', '--guided', '--core-only'], { encoding: 'utf8', env: coreOnlyEnv });
  assert.equal(coreOnlyPreview.status, 0, coreOnlyPreview.stderr);
  const coreOnlyPlan = JSON.parse(coreOnlyPreview.stdout);
  const coreOnlyApply = spawnSync(process.execPath, [cli, 'setup', '--guided', '--core-only', '--apply', '--plan-id', coreOnlyPlan.planId], { encoding: 'utf8', env: coreOnlyEnv });
  assert.equal(coreOnlyApply.status, 0, coreOnlyApply.stderr);
  assert.equal(JSON.parse(coreOnlyApply.stdout).applied, true);
  const enrollmentProject=join(temp,'registered-project');
  mkdirSync(enrollmentProject,{mode:0o700});
  const enrollmentBefore=readFileSync(join(coreOnlyHome,'registry.json'));
  const enrollmentCall=(...args)=>runRegistrationFixture(cli,[...args,'--json'],{env:coreOnlyEnv,stageMs:10_000});
  assert.equal((await enrollmentCall('register','global','--dry-run')).action,'would-register');
  assert.equal(existsSync(join(coreOnlyHome,'registrations')),false);
  assert.equal((await enrollmentCall('register','global','--apply')).action,'registered');
  const enrolledProjectId=createHash('sha256').update(realpathSync(enrollmentProject)).digest('hex').slice(0,24);
  assert.deepEqual(packedProjectStatus(cli,enrollmentProject,coreOnlyEnv,['--project',enrollmentProject]),{projectId:enrolledProjectId,registered:false,action:'create',scope:'project',registration:'unverified'});
  const enrollment=await enrollmentCall('register','project','--path',enrollmentProject,'--apply');
  assert.equal(enrollment.action,'registered');
  assert.deepEqual(packedProjectStatus(cli,enrollmentProject,coreOnlyEnv,['--project',enrollmentProject]),{projectId:enrolledProjectId,registered:false,action:'create',scope:'project',registration:'registered'});
  assert.deepEqual(packedProjectStatus(cli,enrollmentProject,coreOnlyEnv,['--global']),{scope:'global',registered:false,projectId:null});
  assert.equal((await enrollmentCall('status','--path',enrollmentProject)).selectedProject,enrollment.id);
  assert.equal((await enrollmentCall('status','--path',enrollmentProject)).effective.globalRegistrationInherited,true);
  assert.equal((await enrollmentCall('remove',enrollment.id,'--apply')).action,'removed');
  assert.equal((await enrollmentCall('status','--path',enrollmentProject)).selectedProject,null);
  assert.deepEqual(packedProjectStatus(cli,enrollmentProject,coreOnlyEnv,['--project',enrollmentProject]),{projectId:enrolledProjectId,registered:false,action:'create',scope:'project',registration:'unverified'});
  assert.deepEqual(readFileSync(join(coreOnlyHome,'registry.json')),enrollmentBefore);
  assert.equal(existsSync(join(enrollmentProject,'AGENTS.md')),false);
  const guidedHome = join(temp, 'guided-data');
  const guidedEnv = { ...env, HARNESS_BUDDY_HOME: guidedHome };
  const library = join(temp, 'library-root');
  const dependencyNames = Array.from({ length: 6 }, (_, index) => `portable-dep${index + 1}`);
  mkdirSync(join(library, 'portable-smoke', 'references'), { recursive: true });
  mkdirSync(join(library, 'portable-smoke', 'scripts'), { recursive: true });
  mkdirSync(join(library, 'portable-conflict'), { recursive: true });
  writeFileSync(join(library, 'portable-smoke', 'SKILL.md'), `---\nname: portable-smoke\ndescription: A synthetic package for packed CLI acceptance.\ndependencies: [${dependencyNames.join(', ')}]\n---\n\nUse this package only as a local install fixture.\n`);
  writeFileSync(join(library, 'portable-smoke', 'references', 'guide.md'), 'Synthetic supporting resource.\n');
  const metadataResource = JSON.stringify({ resourceSha256: 'a'.repeat(64), packageSha256: 'b'.repeat(64), offset: 0, complete: true });
  writeFileSync(join(library, 'portable-smoke', 'references', 'metadata.json'), metadataResource);
  const largeUnicodeResource = '🧪'.repeat(20_000);
  writeFileSync(join(library, 'portable-smoke', 'references', 'large-unicode.md'), largeUnicodeResource);
  writeFileSync(join(library, 'portable-smoke', 'scripts', 'check.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  for (const [index, name] of dependencyNames.entries()) {
    mkdirSync(join(library, name), { recursive: true });
    const shared = index < 2 ? '\ndependencies: [portable-shared]' : '';
    writeFileSync(join(library, name, 'SKILL.md'), `---\nname: ${name}\ndescription: A synthetic local dependency.${shared}\n---\n\nUse only in the packed test fixture.\n`);
  }
  mkdirSync(join(library, 'portable-shared'), { recursive: true });
  writeFileSync(join(library, 'portable-shared', 'SKILL.md'), '---\nname: portable-shared\ndescription: A shared synthetic transitive dependency.\n---\n\nUse only in the packed test fixture.\n');
  writeFileSync(join(library, 'portable-conflict', 'SKILL.md'), '---\nname: portable-conflict\ndescription: A synthetic package with an impossible dependency range.\ndependencies:\n  - name: portable-dep1\n    range: ^2.0.0\n---\n\nUse only in the packed test fixture.\n');
  for (let index = 1; index <= 25; index++) {
    const name = `portable-root-${String(index).padStart(2, '0')}`;
    mkdirSync(join(library, name), { recursive: true });
    writeFileSync(join(library, name, 'SKILL.md'), `---\nname: ${name}\ndescription: An independent native catalogue root for packed acceptance.\n---\n\nUse only in the packed test fixture.\n`);
  }
  timingStart = Date.now();
  const setupPreviewCall = spawnSync(process.execPath, [cli, 'setup', '--guided', '--library', library], { encoding: 'utf8', env: guidedEnv });
  assert.equal(setupPreviewCall.status, 0, setupPreviewCall.stderr);
  const setupPreview = JSON.parse(setupPreviewCall.stdout);
  assert.equal(setupPreview.discovery.valid, 34);
  assert.equal(existsSync(join(guidedHome, 'registry.json')), false, 'setup preview changed the data home');
  const setupApply = spawnSync(process.execPath, [cli, 'setup', '--guided', '--library', library, '--apply', '--plan-id', setupPreview.planId], { encoding: 'utf8', env: guidedEnv });
  assert.equal(setupApply.status, 0, setupApply.stderr);
  timings.initialLibrarySetupMs = Date.now() - timingStart;
  const importedCall = spawnSync(process.execPath, [cli, 'packages', 'list', '--json'], { encoding: 'utf8', env: guidedEnv });
  assert.equal(importedCall.status, 0, importedCall.stderr);
  const importedPackages = JSON.parse(importedCall.stdout);
  assert.equal(importedPackages.packages.length, 34);
  timingStart = Date.now();
  const search = spawnSync(process.execPath, [cli, 'search', 'portable', '--json'], { encoding: 'utf8', env: guidedEnv });
  assert.equal(search.status, 0, search.stderr);
  assert.ok(JSON.parse(search.stdout).some(result => result.name === 'portable-smoke'), search.stdout);
  const contentIds = new Map();
  for (const item of importedPackages.packages) {
    const versionsCall = spawnSync(process.execPath, [cli, 'packages', 'versions', item.logicalId, '--json'], { encoding: 'utf8', env: guidedEnv });
    assert.equal(versionsCall.status, 0, versionsCall.stderr);
    const contentId = JSON.parse(versionsCall.stdout).versions[0].contentId;
    contentIds.set(item.name, contentId);
    const review = spawnSync(process.execPath, [cli, 'review', contentId, '--trust', '--json'], { encoding: 'utf8', env: guidedEnv });
    assert.equal(review.status, 0, review.stderr);
  }
  const permissions = JSON.parse(spawnSync(process.execPath, [cli, 'policy', 'show', contentIds.get('portable-smoke'), '--json'], { encoding: 'utf8', env: guidedEnv }).stdout).permissions;
  assert.equal(permissions.instructionLoading, true);
  assert.equal(permissions.supportingResources, false);
  assert.equal(permissions.executableResources, false);
  const rootId = importedPackages.packages.find(item => item.name === 'portable-smoke').logicalId;
  const packageShow = spawnSync(process.execPath, [cli, 'packages', 'show', rootId, '--json'], { encoding: 'utf8', env: guidedEnv });
  assert.equal(packageShow.status, 0, packageShow.stderr);
  assert.equal(JSON.parse(packageShow.stdout).logicalId, rootId);
  timings.discoveryAndInspectionMs = Date.now() - timingStart;
  timingStart = Date.now();
  const dependencyPlan = spawnSync(process.execPath, [cli, 'dependencies', 'resolve', rootId, '--json'], { encoding: 'utf8', env: guidedEnv });
  assert.equal(dependencyPlan.status, 0, dependencyPlan.stderr);
  const resolved = JSON.parse(dependencyPlan.stdout);
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.packages.length, 8);
  assert.ok(resolved.usage.packages >= 8);
  timings.dependencyResolutionMs = Date.now() - timingStart;
  const rootPackage = importedPackages.packages.find(item => item.name === 'portable-smoke');
  const dependencyPackage = importedPackages.packages.find(item => item.name === 'portable-dep1');
  const rootContentId = contentIds.get('portable-smoke');
  const dependencyContentId = contentIds.get('portable-dep1');
  const allowResources = spawnSync(process.execPath, [cli, 'policy', 'set', rootContentId, 'supportingResources', 'allow', '--json'], { encoding: 'utf8', env: guidedEnv });
  assert.equal(allowResources.status, 0, allowResources.stderr);
  const nativeProject = join(temp, 'native-project');
  mkdirSync(join(nativeProject, '.agents', 'skills', 'unrelated-native'), { recursive: true });
  writeFileSync(join(nativeProject, '.agents', 'skills', 'unrelated-native', 'SKILL.md'), '---\nname: unrelated-native\ndescription: Keep this foreign native package.\n---\n\nUnmanaged fixture.\n');
  const nativeSelect = spawnSync(process.execPath, [cli, 'catalogue', 'select', rootPackage.logicalId, rootContentId, '--project', nativeProject, '--required', '--json'], { encoding: 'utf8', env: guidedEnv });
  assert.equal(nativeSelect.status, 0, nativeSelect.stderr);
  for (const item of importedPackages.packages.filter(item => item.name !== 'portable-conflict' && item.logicalId !== rootPackage.logicalId)) {
    const selected = spawnSync(process.execPath, [cli, 'catalogue', 'select', item.logicalId, contentIds.get(item.name), '--project', nativeProject, '--json'], { encoding: 'utf8', env: guidedEnv });
    assert.equal(selected.status, 0, selected.stderr);
  }
  const nativePlan = spawnSync(process.execPath, [cli, 'catalogue', 'plan', 'codex', '--project', nativeProject, '--save', '--json'], { encoding: 'utf8', env: guidedEnv });
  assert.equal(nativePlan.status, 0, nativePlan.stderr);
  const savedNativePlan = JSON.parse(nativePlan.stdout);
  assert.equal(savedNativePlan.plan.status, 'resolved');
  assert.equal(savedNativePlan.plan.roots.length, 33);
  assert.equal(savedNativePlan.plan.packages.length, 33);
  const nativeApply = spawnSync(process.execPath, [cli, 'catalogue', 'publish', 'codex', '--project', nativeProject, '--plan', savedNativePlan.planId, '--apply', '--json'], { encoding: 'utf8', env: guidedEnv });
  assert.equal(nativeApply.status, 0, nativeApply.stderr);
  assert.match(readFileSync(join(nativeProject, '.agents/skills/portable-smoke/SKILL.md'), 'utf8'), /local install fixture/);
  assert.equal(readFileSync(join(nativeProject, '.agents/skills/portable-smoke/references/guide.md'), 'utf8'), 'Synthetic supporting resource.\n');
  assert.equal(existsSync(join(nativeProject, '.agents/skills/portable-smoke/scripts/check.sh')), false);
  assert.equal(existsSync(join(nativeProject, '.agents/skills/unrelated-native/SKILL.md')), true);
  const stalePlanCall = spawnSync(process.execPath, [cli, 'catalogue', 'plan', 'codex', '--project', nativeProject, '--save', '--json'], { encoding: 'utf8', env: guidedEnv });
  assert.equal(stalePlanCall.status, 0, stalePlanCall.stderr);
  const staleNativePlan = JSON.parse(stalePlanCall.stdout);
  const revokeResources = spawnSync(process.execPath, [cli, 'policy', 'set', rootContentId, 'supportingResources', 'deny', '--json'], { encoding: 'utf8', env: guidedEnv });
  assert.equal(revokeResources.status, 0, revokeResources.stderr);
  const staleNativeApply = spawnSync(process.execPath, [cli, 'catalogue', 'publish', 'codex', '--project', nativeProject, '--plan', staleNativePlan.planId, '--apply', '--json'], { encoding: 'utf8', env: guidedEnv });
  assert.equal(staleNativeApply.status, 1);
  assert.match(staleNativeApply.stdout + staleNativeApply.stderr, /stale/);
  const reconciledPlanCall = spawnSync(process.execPath, [cli, 'catalogue', 'plan', 'codex', '--project', nativeProject, '--save', '--json'], { encoding: 'utf8', env: guidedEnv });
  assert.equal(reconciledPlanCall.status, 0, reconciledPlanCall.stderr);
  const reconciledNativePlan = JSON.parse(reconciledPlanCall.stdout);
  const nativeReconcile = spawnSync(process.execPath, [cli, 'catalogue', 'publish', 'codex', '--project', nativeProject, '--plan', reconciledNativePlan.planId, '--apply', '--json'], { encoding: 'utf8', env: guidedEnv });
  assert.equal(nativeReconcile.status, 0, `${nativeReconcile.stderr}\n${nativeReconcile.stdout}`);
  assert.equal(existsSync(join(nativeProject, '.agents/skills/portable-smoke/references/guide.md')), false);
  assert.equal(existsSync(join(nativeProject, '.agents/skills/unrelated-native/SKILL.md')), true);
  const restoreResources = spawnSync(process.execPath, [cli, 'policy', 'set', rootContentId, 'supportingResources', 'allow', '--json'], { encoding: 'utf8', env: guidedEnv });
  assert.equal(restoreResources.status, 0, restoreResources.stderr);
  const cliScopedGet = spawnSync(process.execPath, [cli, 'get', rootContentId, '--logical-id', rootPackage.logicalId, '--json'], { encoding: 'utf8', env: guidedEnv });
  assert.equal(cliScopedGet.status, 0, cliScopedGet.stderr);
  const cliScopedResource = spawnSync(process.execPath, [cli, 'resource', rootContentId, 'references/guide.md', '--logical-id', rootPackage.logicalId, '--json'], { encoding: 'utf8', env: guidedEnv });
  assert.equal(cliScopedResource.status, 0, cliScopedResource.stderr);

  const managedRetrievalWorkflow = { packedCliScopedReads: true, mcpExactRequirement: true, dependencyCount: resolved.packages.length, rootOnlyLeavesClosureIncomplete: true, allPagesVerified: true, jsonResourceRecordedAsBytes: true, executableResourceDenied: true, revocationRechecked: true, sessionClosed: true, nativeCatalogueRoots: 33, reviewedCataloguePlanApplied: true, staleCataloguePlanRejected: true, permissionRevocationReconciled: true };
  const mcp = spawn(process.execPath, [cli, 'mcp', 'serve'], { stdio: ['pipe', 'pipe', 'pipe'], env: guidedEnv });
  const outputLines = createInterface({ input: mcp.stdout });
  const lineIterator = outputLines[Symbol.asyncIterator]();
  let requestId = 1;
  const mcpRequest = async (method, params = {}) => {
    const id = requestId++;
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const line = await lineIterator.next();
    assert.equal(line.done, false, `packed MCP server closed before replying to ${method}`);
    const reply = JSON.parse(line.value);
    assert.equal(reply.id, id);
    return reply.result;
  };
  try {
    await mcpRequest('initialize', { protocolVersion: '2025-06-18' });
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const discovered = JSON.parse((await mcpRequest('tools/call', { name: 'skill_resolve', arguments: { query: 'portable package smoke' } })).content[0].text);
    assert.ok(discovered.candidates.some(item => item.logicalId === rootPackage.logicalId && item.contentId === rootContentId));
    const receiptFreeRead = JSON.parse((await mcpRequest('tools/call', { name: 'skill_load_v1', arguments: { id: rootContentId, logicalId: rootPackage.logicalId } })).content[0].text);
    assert.equal(receiptFreeRead.name, 'portable-smoke');
    const receiptFreeActivity = JSON.parse((await mcpRequest('tools/call', { name: 'skill_activity', arguments: { limit: 5 } })).content[0].text);
    assert.ok(receiptFreeActivity.results.some(item => item.event === 'instructions-completely-delivered' && item.activityVersion === 2));
    const receiptId = '123e4567-e89b-42d3-a456-426614174111';
    const started = JSON.parse((await mcpRequest('tools/call', { name: 'skill_session_start', arguments: { sessionId: receiptId } })).content[0].text);
    assert.equal(started.sessionId, receiptId);
    const requirement = JSON.parse((await mcpRequest('tools/call', { name: 'skill_session_require', arguments: { sessionId: receiptId, roots: [{ logicalId: rootPackage.logicalId, contentId: rootContentId }] } })).content[0].text);
    assert.equal(requirement.plan.status, 'resolved');
    assert.equal(requirement.requirements.registered, true);
    assert.equal(requirement.plan.packageTotal, 8);
    const rootRead = JSON.parse((await mcpRequest('tools/call', { name: 'skill_load_v1', arguments: { id: rootContentId, logicalId: rootPackage.logicalId, sessionId: receiptId } })).content[0].text);
    assert.equal(rootRead.name, 'portable-smoke');
    const partialStatus = JSON.parse((await mcpRequest('tools/call', { name: 'skill_session_status', arguments: { sessionId: receiptId, section: 'summary' } })).content[0].text);
    assert.equal(partialStatus.requirementsComplete, false);
    assert.equal(partialStatus.requirements.completePackageCount, 1);
    const dependencyRead = JSON.parse((await mcpRequest('tools/call', { name: 'skill_load_v1', arguments: { id: dependencyContentId, logicalId: dependencyPackage.logicalId, sessionId: receiptId } })).content[0].text);
    assert.equal(dependencyRead.name, 'portable-dep1');
    for (const required of resolved.packages.filter(item => item.logicalId !== rootPackage.logicalId && item.logicalId !== dependencyPackage.logicalId)) {
      const packageRead = JSON.parse((await mcpRequest('tools/call', { name: 'skill_load_v1', arguments: { id: required.contentId, logicalId: required.logicalId, sessionId: receiptId } })).content[0].text);
      assert.equal(packageRead.id, required.contentId);
    }
    const metadataReply = await mcpRequest('tools/call', { name: 'skill_read_resource', arguments: { id: rootContentId, logicalId: rootPackage.logicalId, path: 'references/metadata.json', sessionId: receiptId } });
    assert.equal(metadataReply.content[0].text, metadataResource);
    let resourcePage = JSON.parse((await mcpRequest('tools/call', { name: 'skill_read_resource', arguments: { id: rootContentId, logicalId: rootPackage.logicalId, path: 'references/large-unicode.md', sessionId: receiptId } })).content[0].text);
    assert.equal(resourcePage.complete, false);
    let resourceText = resourcePage.chunk;
    while (!resourcePage.complete) {
      resourcePage = JSON.parse((await mcpRequest('tools/call', { name: 'skill_read_resource', arguments: { id: rootContentId, logicalId: rootPackage.logicalId, path: 'references/large-unicode.md', sessionId: receiptId, offset: resourcePage.nextOffset } })).content[0].text);
      resourceText += resourcePage.chunk;
    }
    assert.equal(resourceText, largeUnicodeResource);
    const deniedExecutable = await mcpRequest('tools/call', { name: 'skill_read_resource', arguments: { id: rootContentId, logicalId: rootPackage.logicalId, path: 'scripts/check.sh', sessionId: receiptId } });
    assert.equal(deniedExecutable.isError, true);
    assert.equal(deniedExecutable.structuredContent.error.code, 'PERMISSION_DENIED');
    const completeStatus = JSON.parse((await mcpRequest('tools/call', { name: 'skill_session_status', arguments: { sessionId: receiptId, section: 'summary' } })).content[0].text);
    assert.equal(completeStatus.requirementsComplete, true);
    assert.equal(completeStatus.allReadsComplete, true);
    const readStatus = JSON.parse((await mcpRequest('tools/call', { name: 'skill_session_status', arguments: { sessionId: receiptId, section: 'reads' } })).content[0].text);
    const metadataRead = readStatus.reads.find(item => item.path === 'references/metadata.json');
    assert.equal(metadataRead.sha256, createHash('sha256').update(metadataResource).digest('hex'));
    assert.equal(metadataRead.totalCharacters, metadataResource.length);
    const revoke = spawnSync(process.execPath, [cli, 'policy', 'set', dependencyContentId, 'instructionLoading', 'deny', '--json'], { encoding: 'utf8', env: guidedEnv });
    assert.equal(revoke.status, 0, revoke.stderr);
    const revokedRead = await mcpRequest('tools/call', { name: 'skill_load_v1', arguments: { id: dependencyContentId, logicalId: dependencyPackage.logicalId, sessionId: receiptId } });
    assert.equal(revokedRead.isError, true);
    assert.equal(revokedRead.structuredContent.error.code, 'RUNTIME_TRUST_REQUIRED');
    const revokedStatus = JSON.parse((await mcpRequest('tools/call', { name: 'skill_session_status', arguments: { sessionId: receiptId, section: 'summary' } })).content[0].text);
    assert.equal(revokedStatus.requirements.state, 'permission-revoked');
    await mcpRequest('tools/call', { name: 'skill_session_close', arguments: { sessionId: receiptId } });
    const closedStatus = JSON.parse((await mcpRequest('tools/call', { name: 'skill_session_status', arguments: { sessionId: receiptId, section: 'summary' } })).content[0].text);
    assert.equal(closedStatus.state, 'closed');
  } finally {
    mcp.stdin.end();
    outputLines.close();
    if (mcp.exitCode === null) mcp.kill('SIGTERM');
  }
  const alternativesHome = join(temp, 'alternatives-data');
  const alternativesEnv = { ...env, HARNESS_BUDDY_HOME: alternativesHome };
  const alternativeIds = [];
  for (const [namespace, instruction] of [['source-alpha', 'Use alpha-specific guidance.'], ['source-beta', 'Use beta-specific guidance.']]) {
    const sourceRoot = join(temp, namespace);
    const packageRoot = join(sourceRoot, 'shared-skill');
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(join(packageRoot, 'SKILL.md'), `---\nname: shared-skill\ndescription: Relevant guidance for the same-name source identity acceptance task.\n---\n\n${instruction}\n`);
    const addedSource = spawnSync(process.execPath, [cli, 'sources', 'add', sourceRoot, '--json'], { encoding: 'utf8', env: alternativesEnv });
    assert.equal(addedSource.status, 0, addedSource.stderr);
    const sourceId = JSON.parse(addedSource.stdout).id;
    const sourceSearch = spawnSync(process.execPath, [cli, 'sources', 'search', 'same-name source identity guidance', '--json'], { encoding: 'utf8', env: alternativesEnv });
    assert.equal(sourceSearch.status, 0, sourceSearch.stderr);
    const candidate = JSON.parse(sourceSearch.stdout).candidates.find(item => item.sourceId === sourceId);
    assert.ok(candidate, `missing candidate from ${namespace}`);
    const installed = spawnSync(process.execPath, [cli, 'sources', 'install', sourceId, candidate.id, '--json'], { encoding: 'utf8', env: alternativesEnv });
    assert.equal(installed.status, 0, installed.stderr);
    const id = JSON.parse(installed.stdout).id;
    const trusted = spawnSync(process.execPath, [cli, 'review', id, '--trust', '--json'], { encoding: 'utf8', env: alternativesEnv });
    assert.equal(trusted.status, 0, trusted.stderr);
    alternativeIds.push(id);
  }
  const alternativeResolve = spawnSync(process.execPath, [cli, 'resolve', 'use the shared-skill source identity guidance', '--json'], { encoding: 'utf8', env: alternativesEnv });
  assert.equal(alternativeResolve.status, 0, alternativeResolve.stderr);
  const alternativeResult = JSON.parse(alternativeResolve.stdout);
  const sameNameCandidates = alternativeResult.candidates.filter(item => item.name === 'shared-skill');
  assert.equal(sameNameCandidates.length, 2);
  assert.equal(new Set(sameNameCandidates.map(item => item.logicalId)).size, 2);
  assert.equal(new Set(sameNameCandidates.map(item => item.namespace)).size, 2);
  assert.equal(sameNameCandidates.every(item => item.runtimeEligible), true);
  assert.equal(alternativeResult.skills.some(item => alternativeIds.includes(item.id)), false, 'same-name alternatives must remain choices, not be auto-loaded');
  const exactAlternative = spawnSync(process.execPath, [cli, 'get', alternativeIds[0], '--logical-id', sameNameCandidates.find(item => item.contentId === alternativeIds[0]).logicalId, '--json'], { encoding: 'utf8', env: alternativesEnv });
  assert.equal(exactAlternative.status, 0, exactAlternative.stderr);
  assert.match(JSON.parse(exactAlternative.stdout).content, /alpha-specific guidance/);
  const expectedIdentities = JSON.stringify(sameNameCandidates.map(item => ({ logicalId: item.logicalId, contentId: item.contentId, namespace: item.namespace })).sort((a, b) => a.logicalId.localeCompare(b.logicalId)));
  const fakeAppServer=nativeHostFixture(join(temp,'app-server-fixture'),'codex',`const expected = ${JSON.stringify(expectedIdentities)};
let buffer = '', turnStartId;
const reply = value => process.stdout.write(JSON.stringify(value) + '\\n');
process.stdin.setEncoding('utf8').on('data', chunk => {
  buffer += chunk;
  for (let index; (index = buffer.indexOf('\\n')) >= 0;) {
    const line = buffer.slice(0, index); buffer = buffer.slice(index + 1); if (!line) continue;
    const request = JSON.parse(line);
    if (request.method === 'initialize') reply({ id: request.id, result: {} });
    else if (request.method === 'thread/start') reply({ id: request.id, result: { thread: { id: 'fixture-thread' } } });
    else if (request.method === 'turn/start') {
      turnStartId = request.id;
      reply({ id: 91, method: 'item/tool/call', params: { threadId: 'fixture-thread', tool: 'skill_resolve', arguments: { query: 'same name source identity guidance' } } });
    } else if (request.method === 'thread/turns/list') reply({ id: request.id, result: { data: [{ id: 'fixture-turn', items: [{ type: 'dynamicToolCall', tool: 'skill_resolve' }, { type: 'dynamicToolCall', tool: 'skill_load_v1' }, { type: 'agentMessage', text: 'fixture response' }] }] } });
    else if (request.id === 91) {
      const value = JSON.parse(request.result.contentItems[0].text);
      const actual = JSON.stringify(value.candidates.filter(item => item.name === 'shared-skill').map(item => ({ logicalId: item.logicalId, contentId: item.contentId, namespace: item.namespace })).sort((a, b) => a.logicalId.localeCompare(b.logicalId)));
      if (!request.result.success || actual !== expected || value.skills.some(item => item.name === 'shared-skill')) { process.stderr.write('Codex dynamic handler returned a different identity shortlist.'); process.exitCode = 1; }
      const selected = value.candidates[0];
      reply({ id: 92, method: 'item/tool/call', params: { threadId: 'fixture-thread', tool: 'skill_load_v1', arguments: { id: selected.contentId, logicalId: selected.logicalId } } });
    } else if (request.id === 92) {
      const result = JSON.parse(request.result.contentItems[0].text);
      if (!request.result.success || typeof result.instructions !== 'string' || result.instructions.length === 0) { process.stderr.write('Receipt-free Codex dynamic read failed.'); process.exitCode = 1; }
      reply({ id: turnStartId, result: {} });
      reply({ method: 'turn/completed', params: { threadId: 'fixture-thread', turn: { id: 'fixture-turn', status: 'completed' } } });
    }
  }
});
`);
  const codexDynamic = spawnSync(process.execPath, ['--input-type=module', '-e', `import { CodexAdapter } from ${JSON.stringify(pathToFileURL(join(prefix, 'node_modules/harness-buddy/dist/codex.js')).href)}; const result = await new CodexAdapter().runWithDynamicTools('Find the same name source identity guidance.'); console.log(JSON.stringify({ response: result.response, toolCalls: result.toolCalls, successfulCalls: result.toolTrace.filter(item => item.success).length }));`], { encoding: 'utf8', env: fixtureEnv(alternativesEnv,fakeAppServer), timeout: 30_000 });
  assert.equal(codexDynamic.status, 0, codexDynamic.stderr);
  assert.deepEqual(JSON.parse(codexDynamic.stdout), { response: 'fixture response', toolCalls: ['skill_resolve', 'skill_load_v1'], successfulCalls: 2 });
  managedRetrievalWorkflow.sameNameAlternatives = sameNameCandidates.length;
  managedRetrievalWorkflow.alternativesNotAutoLoaded = true;
  managedRetrievalWorkflow.exactScopedAlternativeSelected = true;
  managedRetrievalWorkflow.packedCodexDynamicHandler = true;
  managedRetrievalWorkflow.receiptFreeCodexDynamicRead = true;
  const largeHome = join(temp, 'large-plan-data');
  const largeEnv = { ...env, HARNESS_BUDDY_HOME: largeHome };
  const largeLibrary = join(temp, 'large-plan-library');
  const largeDependencyNames = Array.from({ length: 36 }, (_, index) => `large-dependency-${String(index + 1).padStart(2, '0')}`);
  mkdirSync(join(largeLibrary, 'large-root'), { recursive: true });
  writeFileSync(join(largeLibrary, 'large-root', 'SKILL.md'), `---\nname: large-root\ndescription: A synthetic large dependency plan root.\ndependencies: [${largeDependencyNames.join(', ')}]\n---\n\nUse only in the packed continuation fixture.\n`);
  for (const name of largeDependencyNames) {
    mkdirSync(join(largeLibrary, name), { recursive: true });
    writeFileSync(join(largeLibrary, name, 'SKILL.md'), `---\nname: ${name}\ndescription: A synthetic dependency for bounded plan continuation.\n---\n\nUse only in the packed continuation fixture.\n`);
  }
  const largePreviewCall = spawnSync(process.execPath, [cli, 'setup', '--guided', '--library', largeLibrary], { encoding: 'utf8', env: largeEnv });
  assert.equal(largePreviewCall.status, 0, largePreviewCall.stderr);
  const largePreview = JSON.parse(largePreviewCall.stdout);
  assert.equal(largePreview.discovery.valid, 37);
  const largeApply = spawnSync(process.execPath, [cli, 'setup', '--guided', '--library', largeLibrary, '--apply', '--plan-id', largePreview.planId], { encoding: 'utf8', env: largeEnv });
  assert.equal(largeApply.status, 0, largeApply.stderr);
  const largePackages = JSON.parse(spawnSync(process.execPath, [cli, 'packages', 'list', '--json'], { encoding: 'utf8', env: largeEnv }).stdout).packages;
  for (const item of largePackages) {
    const version = spawnSync(process.execPath, [cli, 'packages', 'versions', item.logicalId, '--json'], { encoding: 'utf8', env: largeEnv });
    assert.equal(version.status, 0, version.stderr);
    const contentId = JSON.parse(version.stdout).versions[0].contentId;
    const trust = spawnSync(process.execPath, [cli, 'review', contentId, '--trust', '--json'], { encoding: 'utf8', env: largeEnv });
    assert.equal(trust.status, 0, trust.stderr);
  }
  const largeRoot = largePackages.find(item => item.name === 'large-root');
  const largeContentId = JSON.parse(spawnSync(process.execPath, [cli, 'packages', 'versions', largeRoot.logicalId, '--json'], { encoding: 'utf8', env: largeEnv }).stdout).versions[0].contentId;
  const largeMcp = spawn(process.execPath, [cli, 'mcp', 'serve'], { stdio: ['pipe', 'pipe', 'pipe'], env: largeEnv });
  const largeOutput = createInterface({ input: largeMcp.stdout });
  const largeLines = largeOutput[Symbol.asyncIterator]();
  let largeRequestId = 1;
  const largeRequest = async (method, params = {}) => {
    const id = largeRequestId++;
    largeMcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const line = await largeLines.next();
    assert.equal(line.done, false, `packed MCP server closed before ${method}`);
    const reply = JSON.parse(line.value);
    assert.equal(reply.id, id);
    return reply.result;
  };
  try {
    await largeRequest('initialize', { protocolVersion: '2025-06-18' });
    const largeSessionId = '123e4567-e89b-42d3-a456-426614174112';
    await largeRequest('tools/call', { name: 'skill_session_start', arguments: { sessionId: largeSessionId } });
    const firstPlan = JSON.parse((await largeRequest('tools/call', { name: 'skill_session_require', arguments: { sessionId: largeSessionId, roots: [{ logicalId: largeRoot.logicalId, contentId: largeContentId }] } })).content[0].text);
    assert.equal(firstPlan.plan.complete, false, 'large exact plan must require continuation');
    assert.ok(firstPlan.plan.continuationId);
    let requirementPage = firstPlan.plan;
    let requiredPackageCount = requirementPage.packages.length;
    let requiredEdgeCount = requirementPage.edges.length;
    while (!requirementPage.complete) {
      const next = JSON.parse((await largeRequest('tools/call', { name: 'skill_session_require', arguments: { sessionId: largeSessionId, continuationId: requirementPage.continuationId, packageOffset: requirementPage.nextPackageOffset, edgeOffset: requirementPage.nextEdgeOffset } })).content[0].text);
      requirementPage = next.plan;
      requiredPackageCount += requirementPage.packages.length;
      requiredEdgeCount += requirementPage.edges.length;
    }
    assert.equal(requiredPackageCount, 37);
    assert.equal(requiredEdgeCount, 36);
    assert.equal(requirementPage.complete, true);
    assert.equal(requirementPage.continuationId, undefined);
    const stalePlan = JSON.parse((await largeRequest('tools/call', { name: 'dependency_resolve', arguments: { roots: [{ logicalId: largeRoot.logicalId, contentId: largeContentId }] } })).content[0].text);
    assert.equal(stalePlan.complete, false);
    assert.ok(stalePlan.continuationId);
    const changed = spawnSync(process.execPath, [cli, 'policy', 'set', largeContentId, 'supportingResources', 'allow', '--json'], { encoding: 'utf8', env: largeEnv });
    assert.equal(changed.status, 0, changed.stderr);
    const stale = await largeRequest('tools/call', { name: 'dependency_resolve', arguments: { continuationId: stalePlan.continuationId, packageOffset: stalePlan.nextPackageOffset, edgeOffset: stalePlan.nextEdgeOffset } });
    assert.equal(stale.isError, true);
    assert.equal(stale.structuredContent.error.code, 'STALE_PLAN');
    const staleReceipt = JSON.parse((await largeRequest('tools/call', { name: 'skill_session_status', arguments: { sessionId: largeSessionId, section: 'summary' } })).content[0].text);
    assert.equal(staleReceipt.requirements.state, 'stale-plan');
    await largeRequest('tools/call', { name: 'skill_session_close', arguments: { sessionId: largeSessionId } });
  } finally {
    largeMcp.stdin.end();
    largeOutput.close();
    if (largeMcp.exitCode === null) largeMcp.kill('SIGTERM');
  }
  managedRetrievalWorkflow.largePlanContinuedAndStaleRevisionRejected = true;
  const conflictId = importedPackages.packages.find(item => item.name === 'portable-conflict').logicalId;
  const conflict = spawnSync(process.execPath, [cli, 'dependencies', 'resolve', conflictId, '--json'], { encoding: 'utf8', env: guidedEnv });
  assert.equal(JSON.parse(conflict.stdout).status, 'conflict');
  const updateHome = join(temp, 'update-data');
  const updateEnv = { ...env, HARNESS_BUDDY_HOME: updateHome };
  const updateSource = join(temp, 'update-source', 'update-demo');
  mkdirSync(updateSource, { recursive: true });
  const skillFile = join(updateSource, 'SKILL.md');
  writeFileSync(skillFile, '---\nname: update-demo\ndescription: Synthetic package for update acceptance.\n---\n\nRevision one instructions.\n');
  const runUpdate = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: updateEnv });
  timingStart = Date.now();
  const sourceAdd = runUpdate('sources', 'add', dirname(updateSource), '--json');
  assert.equal(sourceAdd.status, 0, sourceAdd.stderr);
  const sourceId = JSON.parse(sourceAdd.stdout).id;
  const firstSearch = runUpdate('sources', 'search', 'update demo', '--json');
  const firstCandidate = JSON.parse(firstSearch.stdout).candidates[0].id;
  const firstInstall = runUpdate('sources', 'install', sourceId, firstCandidate, '--json');
  assert.equal(firstInstall.status, 0, firstInstall.stderr);
  const firstContentId = JSON.parse(firstInstall.stdout).id;
  timingStart = Date.now();
  const firstTrust = runUpdate('review', firstContentId, '--trust', '--json');
  assert.equal(firstTrust.status, 0, firstTrust.stderr);
  timings.reviewApprovalMs = Date.now() - timingStart;
  timingStart = Date.now();
  const packagesBefore = JSON.parse(runUpdate('packages', 'list', '--json').stdout).packages;
  const logicalId = packagesBefore[0].logicalId;
  const selectPreview = JSON.parse(runUpdate('packages', 'select', logicalId, firstContentId, '--dry-run', '--json').stdout);
  const selected = runUpdate('packages', 'select', logicalId, firstContentId, '--apply', '--plan-id', selectPreview.planId, '--json');
  assert.equal(selected.status, 0, selected.stderr);
  writeFileSync(skillFile, '---\nname: update-demo\ndescription: Synthetic package for update acceptance.\n---\n\nRevision two instructions with a changed workflow.\n');
  const refresh = runUpdate('sources', 'refresh', sourceId, '--json');
  assert.equal(refresh.status, 0, refresh.stderr);
  const updateSearch = runUpdate('sources', 'search', 'update demo', '--json');
  const nextCandidate = JSON.parse(updateSearch.stdout).candidates.find(candidate => candidate.id !== firstCandidate).id;
  const outdated = runUpdate('packages', 'outdated', '--source', sourceId, '--json');
  assert.equal(outdated.status, 0, outdated.stderr);
  assert.ok(outdated.stdout.includes(nextCandidate));
  const updatePreview = runUpdate('packages', 'update', logicalId, '--source', sourceId, '--candidate', nextCandidate, '--dry-run', '--json');
  assert.equal(updatePreview.status, 0, updatePreview.stderr);
  const updatePlan = JSON.parse(updatePreview.stdout);
  assert.equal(runUpdate('packages', 'update-plan', updatePlan.planId, '--json').status, 0);
  assert.equal(runUpdate('packages', 'update-diff', '--plan-id', updatePlan.planId, '--json').status, 0);
  const appliedUpdate = runUpdate('packages', 'update', logicalId, '--source', sourceId, '--apply', '--plan-id', updatePlan.planId, '--json');
  assert.equal(appliedUpdate.status, 0, appliedUpdate.stderr);
  timings.updateAcquisitionMs = Date.now() - timingStart;
  const versionsAfterAcquisition = JSON.parse(runUpdate('packages', 'versions', logicalId, '--json').stdout).versions;
  assert.equal(versionsAfterAcquisition.find(version => version.contentId === firstContentId).selected, true);
  assert.equal(versionsAfterAcquisition.find(version => version.contentId === nextCandidate).selected, false);
  assert.equal(versionsAfterAcquisition.find(version => version.contentId === firstContentId).runtimeTrust, 'trusted');
  assert.equal(versionsAfterAcquisition.find(version => version.contentId === nextCandidate).runtimeTrust, 'untrusted');
  const pendingReview = runUpdate('review', 'report', '--details', '--json');
  assert.equal(pendingReview.status, 0, pendingReview.stderr);
  assert.ok(pendingReview.stdout.includes(nextCandidate));
  timingStart = Date.now();
  const newTrust = runUpdate('review', nextCandidate, '--trust', '--json');
  assert.equal(newTrust.status, 0, newTrust.stderr);
  timings.reviewApprovalMs += Date.now() - timingStart;
  const newPermissions = JSON.parse(runUpdate('policy', 'show', nextCandidate, '--json').stdout).permissions;
  assert.equal(newPermissions.instructionLoading, true);
  assert.equal(newPermissions.supportingResources, false);
  assert.equal(newPermissions.executableResources, false);
  const nextSelectionPreview = JSON.parse(runUpdate('packages', 'select', logicalId, nextCandidate, '--dry-run', '--json').stdout);
  const nextSelection = runUpdate('packages', 'select', logicalId, nextCandidate, '--apply', '--plan-id', nextSelectionPreview.planId, '--json');
  assert.equal(nextSelection.status, 0, nextSelection.stderr);
  const selectedAfter = JSON.parse(runUpdate('packages', 'versions', logicalId, '--json').stdout).versions;
  assert.equal(selectedAfter.find(version => version.contentId === nextCandidate).selected, true);
  assert.equal(selectedAfter.find(version => version.contentId === firstContentId).selected, false);
  const resolvedUpdate = JSON.parse(runUpdate('resolve', 'update demo', '--json').stdout);
  assert.ok(resolvedUpdate.skills.some(skill => skill.id === nextCandidate), 'runtime resolution should choose the selected trusted version');
  const rollbackPreview = JSON.parse(runUpdate('packages', 'rollback', logicalId, firstContentId, '--dry-run', '--json').stdout);
  const rolledBack = runUpdate('packages', 'rollback', logicalId, firstContentId, '--apply', '--plan-id', rollbackPreview.planId, '--json');
  assert.equal(rolledBack.status, 0, rolledBack.stderr);
  const versionsAfter = JSON.parse(runUpdate('packages', 'versions', logicalId, '--json').stdout).versions;
  assert.equal(versionsAfter.find(version => version.contentId === firstContentId).selected, true);
  assert.equal(versionsAfter.find(version => version.contentId === nextCandidate).selected, false);
  assert.equal(versionsAfter.find(version => version.contentId === firstContentId).runtimeTrust, 'trusted');
  assert.equal(versionsAfter.find(version => version.contentId === nextCandidate).runtimeTrust, 'trusted');
  timings.selectionAndRollbackMs = Date.now() - timingStart;
  timingStart = Date.now();
  const codexHome = join(temp, 'selected-codex-home');
  const codexBin = join(temp, 'selected-codex-bin');
  mkdirSync(codexHome);
  mkdirSync(codexBin);
  writeFileSync(join(codexHome, 'config.toml'), 'theme = "synthetic"\n');
  const codexState = join(temp, 'selected-codex-servers.json');
  const noopHost=nativeHostFixture(codexBin,'codex','const a=process.argv.slice(2);if(a[0]==="mcp"&&a[1]==="list")process.stdout.write("[]");');
  let codexEnv=fixtureEnv({...env,HOME:temp,CODEX_HOME:codexHome},noopHost);
  // Authored process fixture, not evidence that a third-party host connected.
  // A no-op executable must not make guided setup falsely report a connection.
  const noopPreview = spawnSync(process.execPath, [cli, 'setup', '--guided', '--harness', 'codex'], { encoding: 'utf8', env: codexEnv });
  assert.equal(noopPreview.status, 0, noopPreview.stderr);
  const noopApply = spawnSync(process.execPath, [cli, 'setup', '--guided', '--harness', 'codex', '--apply', '--plan-id', JSON.parse(noopPreview.stdout).planId], { encoding: 'utf8', env: codexEnv });
  assert.equal(noopApply.status, 1, `${noopApply.stderr}\n${noopApply.stdout}`);
  assert.equal(JSON.parse(noopApply.stdout).failedOperation, 'configure Codex MCP');
  assert.equal(existsSync(join(codexHome, 'hooks.json')), false);
  writeFileSync(codexState, '[]');
  const fakeCodex=nativeHostFixture(codexBin,'codex',`const fs=require('node:fs');const p=${JSON.stringify(codexState)};const a=process.argv.slice(2);let rows=JSON.parse(fs.readFileSync(p,'utf8'));if(a[0]==='mcp'&&a[1]==='list'){process.stdout.write(JSON.stringify(rows));}else if(a[0]==='mcp'&&a[1]==='add'){const i=a.indexOf('--'), pair=a[a.indexOf('--env')+1].split('=');rows.push({name:a[2],enabled:true,transport:{type:'stdio',command:a[i+1],args:a.slice(i+2),env:{[pair[0]]:pair.slice(1).join('=')}}});fs.writeFileSync(p,JSON.stringify(rows));}else if(a[0]==='mcp'&&a[1]==='remove'){fs.writeFileSync(p,JSON.stringify(rows.filter(row=>row.name!==a[2])));}else process.exit(2);`);
  codexEnv=fixtureEnv({...env,HOME:temp,CODEX_HOME:codexHome},fakeCodex);
  const codexPreview = spawnSync(process.execPath, [cli, 'setup', '--guided', '--harness', 'codex'], { encoding: 'utf8', env: codexEnv });
  assert.equal(codexPreview.status, 0, codexPreview.stderr);
  const codexPlan = JSON.parse(codexPreview.stdout);
  assert.equal(codexPlan.hooksRequested, false);
  const codexApply = spawnSync(process.execPath, [cli, 'setup', '--guided', '--harness', 'codex', '--apply', '--plan-id', codexPlan.planId], { encoding: 'utf8', env: codexEnv });
  assert.equal(codexApply.status, 0, `${codexApply.stderr}\n${codexApply.stdout}`);
  const appliedCodex = JSON.parse(codexApply.stdout);
  assert.equal(appliedCodex.applied, true);
  assert.equal(appliedCodex.hostHandshakesVerified, 0);
  assert.equal(appliedCodex.hooksRequested, false);
  assert.equal(existsSync(join(codexHome, 'AGENTS.md')), true);
  assertWorkerGuidance(readFileSync(join(codexHome, 'AGENTS.md'),'utf8'));
  assert.equal(existsSync(join(codexHome, 'hooks.json')), false);
  const registered = JSON.parse(readFileSync(codexState, 'utf8'));
  assert.deepEqual(registered, [{name:'harness-buddy',enabled:true,transport:{type:'stdio',command:process.execPath,args:[realpathSync(cli),'mcp','serve'],env:{HARNESS_BUDDY_HOME:realpathSync(codexEnv.HARNESS_BUDDY_HOME)}}}]);
  const hooksPreview = spawnSync(process.execPath,[cli,'setup','--guided','--harness','codex','--enable-hooks'],{encoding:'utf8',env:codexEnv});
  assert.equal(hooksPreview.status,0, hooksPreview.stderr);
  const hooksPlan = JSON.parse(hooksPreview.stdout);
  assert.equal(hooksPlan.hooksRequested,true);
  const hooksApply = spawnSync(process.execPath,[cli,'setup','--guided','--harness','codex','--enable-hooks','--apply','--plan-id',hooksPlan.planId],{encoding:'utf8',env:codexEnv});
  assert.equal(hooksApply.status,0,`${hooksApply.stderr}\n${hooksApply.stdout}`);
  assert.equal(existsSync(join(codexHome, 'hooks.json')), true);
  assert.deepEqual(JSON.parse(readFileSync(codexState, 'utf8')), registered);
  assert.equal(readFileSync(join(codexHome, 'config.toml'), 'utf8'), 'theme = "synthetic"\n');
  timings.codexConfigurationMs = Date.now() - timingStart;
  const selectedProject = join(temp, 'selected-project');
  mkdirSync(selectedProject);
  const originalProject = '# Synthetic project instructions\n\nKeep this guidance.\n';
  const projectGuidanceFile = join(selectedProject,'AGENTS.md');
  writeFileSync(projectGuidanceFile, originalProject);
  const expectedProjectId = createHash('sha256').update(realpathSync(selectedProject)).digest('hex').slice(0,24);
  assert.deepEqual(packedProjectStatus(cli,selectedProject,guidedEnv),{projectId:expectedProjectId,registered:false,action:'update',scope:'project',registration:'legacy-cwd'});
  timingStart = Date.now();
  const projectPreview = spawnSync(process.execPath, [cli, 'setup', '--guided', '--project', selectedProject], { encoding: 'utf8', env: guidedEnv });
  assert.equal(projectPreview.status, 0, projectPreview.stderr);
  const projectPlan = JSON.parse(projectPreview.stdout);
  assert.equal(projectPlan.project.action,'update');
  assert.equal(readFileSync(projectGuidanceFile,'utf8'),originalProject);
  const projectApply = spawnSync(process.execPath, [cli, 'setup', '--guided', '--project', selectedProject, '--apply', '--plan-id', projectPlan.planId], { encoding: 'utf8', env: guidedEnv });
  assert.equal(projectApply.status, 0, projectApply.stderr);
  const configuredProject = readFileSync(projectGuidanceFile,'utf8');
  assert.ok(configuredProject.startsWith(originalProject));
  assertWorkerGuidance(configuredProject);
  assert.deepEqual(packedProjectStatus(cli,selectedProject,guidedEnv),{projectId:expectedProjectId,registered:true,action:'unchanged',scope:'project',registration:'legacy-cwd'});
  const repeatProjectPreview=spawnSync(process.execPath,[cli,'setup','--guided','--project',selectedProject],{encoding:'utf8',env:guidedEnv,timeout:10_000});
  assert.equal(repeatProjectPreview.status,0,repeatProjectPreview.stderr);
  assert.equal(JSON.parse(repeatProjectPreview.stdout).project.action,'unchanged');
  assert.equal(readFileSync(projectGuidanceFile,'utf8'),configuredProject);
  const workerGuidance={packedSkill:true,liveRuntimeAndAdminInstructions:true,packedCodexGuidance:true,projectRegistration:true,unrelatedProjectBytesPreserved:true,idempotentProjectPreview:true,explicitAuthorizedDelegation:true,noAutonomousDispatch:true,minimalCategoryNoRawPrompt:true};
  timings.projectConfigurationMs = Date.now() - timingStart;
  timingStart = Date.now();
  const status = spawnSync(process.execPath, [cli, 'status', '--json'], { encoding: 'utf8', env: guidedEnv });
  assert.equal(JSON.parse(status.stdout).contentCount, 34);
  timings.diagnosticsMs = Date.now() - timingStart;
  const registryPath = join(env.HARNESS_BUDDY_HOME, 'registry.json');
  const unsupported = '{"version":99,"skills":[]}\n';
  writeFileSync(registryPath, unsupported);
  const failedRead = spawnSync(process.execPath, [cli, 'search', 'smoke', '--json'], { encoding: 'utf8', env });
  assert.equal(failedRead.status, 1);
  assert.equal(JSON.parse(failedRead.stdout).error.code, 'UNSUPPORTED_SCHEMA', failedRead.stdout);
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
  const sourcePath = join(env.HARNESS_BUDDY_HOME, 'approved-sources.json');
  const unsupportedSource = '{"version":99,"sources":[]}\n';
  writeFileSync(sourcePath, unsupportedSource);
  const sourceCompatibility = spawnSync(process.execPath, [cli, 'compatibility', '--json'], { encoding: 'utf8', env });
  assert.equal(JSON.parse(sourceCompatibility.stdout).sourceRegistryState, 'unsupported-newer');
  const pendingJournal = '{"state":"committing"}\n';
  writeFileSync(join(env.HARNESS_BUDDY_HOME, 'registry-transaction.json'), pendingJournal);
  const recoveryDoctor = spawnSync(process.execPath, [cli, 'doctor', '--json'], { encoding: 'utf8', env });
  assert.equal(JSON.parse(recoveryDoctor.stdout).recoveryRequired, true);
  assert.equal(JSON.parse(recoveryDoctor.stdout).findings.some(item => item.problem.includes('transaction journal') && item.modifiesState), true);
  assert.equal(readFileSync(join(env.HARNESS_BUDDY_HOME, 'registry-transaction.json'), 'utf8'), pendingJournal);
  const failedSourceRead = spawnSync(process.execPath, [cli, 'sources', 'list', '--json'], { encoding: 'utf8', env });
  assert.equal(failedSourceRead.status, 1);
  assert.equal(JSON.parse(failedSourceRead.stdout).error.code, 'UNSUPPORTED_SCHEMA');
  assert.equal(readFileSync(sourcePath, 'utf8'), unsupportedSource, 'unsupported source registry was modified');
  assert.ok(readFileSync(join(prefix, 'node_modules', 'harness-buddy', 'dist', 'core.js'), 'utf8'));
  // Retain only the exact archive that completed every installed-package assertion.
  // The caller chooses a private path; never overwrite a previously approved archive.
  const retainedPath = process.env.HB_VERIFIED_PACKAGE_PATH;
  if (retainedPath) {
    copyFileSync(join(temp,pack.filename),retainedPath,constants.COPYFILE_EXCL);
    assert.equal(createHash('sha256').update(readFileSync(retainedPath)).digest('hex'),packageReceipt.packSha256,'Retained verified archive differs from installed package.');
  }
  console.log(JSON.stringify({ packedInstall: pack.filename, buildId: JSON.parse(versionJson.stdout).buildId, ...packageReceipt, productionDependencyContainsCodexSdk: serialized.includes('@openai/codex-sdk'), packageCount: importedPackages.packages.length, dependencyClosure: resolved.packages.length, managedRetrievalWorkflow, workerGuidance, ...(windowsNativeLaunchers ? { windowsNativeLaunchers } : {}), updateVersions: versionsAfter.length, recoveryJournalPreserved: true, referenceRuntime: process.version, environment: `${process.platform}-${process.arch}`, timings, workflowElapsedMs: Date.now() - workflowStarted }));
} catch(error) { retainedRegistrationFixture=error instanceof RegistrationFixtureRetirementError;throw error; }
finally { if(!retainedRegistrationFixture)rmSync(temp, { recursive: true, force: true }); }
