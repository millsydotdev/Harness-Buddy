import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { nativeHostProcess } from './native_host_process.js';
import { authoredNativeHostFixture } from './test_native_host_fixture.test-helper.js';
import { spawnSync } from 'node:child_process';
import { afterEach, test } from 'node:test';
import { inspectHbShortcut, installHbShortcut, removeHbShortcut, type ShortcutEnvironment } from './shortcuts.js';

const temporary: string[] = [];
function fixture(platform: 'linux' | 'darwin' | 'win32' = 'linux'): { environment: ShortcutEnvironment; bin: string; canonical: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-shortcut-')));
  temporary.push(root);
  const parent = join(root, 'bin');
  mkdirSync(parent);
  const canonical=platform==='win32'&&process.platform==='win32'
    ?authoredNativeHostFixture(parent,'harness-buddy','const args=process.argv.slice(2);console.log(JSON.stringify({args,cwd:process.cwd()}));if(args[0]==="--fixture-exit")process.exitCode=73;')
    :join(parent,platform==='win32'?'harness-buddy.cmd':'harness-buddy');
  const bin=dirname(canonical);
  if(platform!=='win32'||process.platform!=='win32'){
    writeFileSync(canonical,platform==='win32'?'@echo off\r\n':'#!/usr/bin/env node\nconsole.log(JSON.stringify({args:process.argv.slice(2),cwd:process.cwd()}));\n');
    if(platform!=='win32')chmodSync(canonical,0o755);
  }
  return { environment: { platform, path: `${bin}${platform === 'win32' ? ';' : delimiter}${join(root, 'other')}`, home: root, profileFiles: [], canonicalPath: canonical, ...(platform==='win32'&&process.platform==='win32'?{windowsFixtureEntryForTest:nativeHostProcess(canonical,[]).args[0]!}:{}) }, bin, canonical };
}

afterEach(() => {
  for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true });
});

const posixOnly={skip:process.platform==='win32'?'POSIX shell execution is qualified separately on POSIX; see Windows native counterpart.':false} as const;
const windowsOnly={skip:process.platform!=='win32'?'Requires actual Windows PowerShell/npm native launcher.':false} as const;
test('installs an optional POSIX hb launcher that forwards arguments and preserves project cwd', posixOnly, () => {
  const { environment, bin } = fixture();
  const project = join(temporary.at(-1)!, 'project');
  mkdirSync(project);
  const result = installHbShortcut(environment);
  assert.equal(result.status, 'installed');
  assert.equal(inspectHbShortcut(environment).installed, true);
  const defaultInvocation = spawnSync(join(bin, 'hb'), [], { cwd: project, encoding: 'utf8' });
  assert.equal(defaultInvocation.status, 0, defaultInvocation.stderr);
  assert.deepEqual(JSON.parse(defaultInvocation.stdout), { args: ['tui'], cwd: realpathSync(project) });
  const invoked = spawnSync(join(bin, 'hb'), ['tui', '--snapshot', 'two words'], { cwd: project, encoding: 'utf8' });
  assert.equal(invoked.status, 0, invoked.stderr);
  assert.deepEqual(JSON.parse(invoked.stdout), { args: ['tui', '--snapshot', 'two words'], cwd: realpathSync(project) });
  const alias = join(temporary.at(-1)!, 'project-alias');
  symlinkSync(project, alias, 'dir');
  const aliased = spawnSync(join(bin, 'hb'), ['tui', '--snapshot', 'two words'], { cwd: alias, encoding: 'utf8' });
  assert.equal(aliased.status, 0, aliased.stderr);
  assert.deepEqual(JSON.parse(aliased.stdout), { args: ['tui', '--snapshot', 'two words'], cwd: realpathSync(project) });
  assert.equal(installHbShortcut(environment).status, 'already-installed');
  assert.equal(removeHbShortcut(environment).status, 'removed');
  assert.equal(existsSync(join(bin, 'hb')), false);
});

test('updates an owned legacy launcher to open the TUI by default', posixOnly, () => {
  const { environment, bin } = fixture();
  installHbShortcut(environment);
  const shortcut = join(bin, 'hb');
  const current = readFileSync(shortcut, 'utf8');
  writeFileSync(shortcut, current.replace('if [ "$#" -eq 0 ]; then set -- tui; fi\n', ''));
  assert.equal(installHbShortcut(environment).status, 'updated');
  assert.equal(installHbShortcut(environment).status, 'already-installed');
  const invoked = spawnSync(shortcut, [], { encoding: 'utf8' });
  assert.equal(invoked.status, 0, invoked.stderr);
  assert.deepEqual(JSON.parse(invoked.stdout).args, ['tui']);
});

test('macOS uses the same removable POSIX launcher', () => {
  const { environment, bin } = fixture('darwin');
  assert.equal(installHbShortcut(environment).status, 'installed');
  assert.match(readFileSync(join(bin, 'hb'), 'utf8'), /^#!\/bin\/sh/);
  assert.equal(removeHbShortcut(environment).status, 'removed');
});

test('refuses PATH command conflicts without replacing the existing executable', () => {
  const windows=process.platform==='win32';
  const {environment,bin}=fixture(windows?'win32':'linux');
  const conflict=join(bin,windows?'hb.cmd':'hb');
  writeFileSync(conflict,windows?'@echo off\r\nexit /b 0\r\n':'#!/bin/sh\nexit 0\n');
  if(!windows)chmodSync(conflict,0o755);
  assert.throws(() => installHbShortcut(environment), /existing hb command is on PATH/);
  assert.match(readFileSync(conflict,'utf8'),/exit (?:\/b )?0/);
});

test('refuses aliases and functions declared in recognized shell profiles', () => {
  const { environment } = fixture();
  const profile = join(environment.home!, '.zshrc');
  writeFileSync(profile, 'hb() { echo another-tool; }\n');
  environment.profileFiles = [profile];
  assert.throws(() => installHbShortcut(environment), /shell alias or function named hb/);
  assert.equal(existsSync(join(environment.home!, 'bin', 'hb')), false);
});

test('actual Windows PowerShell hb forwards exact argv and cwd without a batch wrapper',windowsOnly,()=>{
  const {environment,bin}=fixture('win32');
  const project=join(environment.home!,'project with spaces');mkdirSync(project);
  const profile=join(environment.home!,'profile.ps1');writeFileSync(profile,'# unchanged profile\r\n');
  environment.profileFiles=[profile];
  const result=installHbShortcut(environment);
  assert.equal(result.status,'installed');
  assert.equal(result.path,join(bin,'hb.ps1'));
  assert.equal(existsSync(join(bin,'hb.cmd')),false);
  assert.equal(readFileSync(profile,'utf8'),'# unchanged profile\r\n');
  const command=readFileSync(result.path,'utf8');
  assert.match(command,/harness-buddy-owned-shortcut-v1-windows-powershell-v2/);
  assert.match(command,/UseShellExecute = \$false/);
  assert.doesNotMatch(command,/harness-buddy\.cmd|\bCALL\b|\bInvoke-Expression\b/);
  // The hosted native failure occurred in the unqualified JSON module probe,
  // before the installed launcher ran. Resolve actual machine modules directly
  // rather than letting PowerShell discover modules via per-user caches.
  const utility=String.raw`
$ErrorActionPreference='Stop'
$manifest=[IO.Path]::Combine($env:HB_SHORTCUT_MACHINE_MODULES,'Microsoft.PowerShell.Utility','Microsoft.PowerShell.Utility.psd1')
Import-Module -Name $manifest -ErrorAction Stop
`;
  const script=utility+String.raw`
$management=[IO.Path]::Combine($env:HB_SHORTCUT_MACHINE_MODULES,'Microsoft.PowerShell.Management','Microsoft.PowerShell.Management.psd1')
Import-Module -Name $management -ErrorAction Stop
$req=Microsoft.PowerShell.Utility\ConvertFrom-Json -InputObject $env:HB_SHORTCUT_FIXTURE
$argv=@($req.args)
& $req.script @argv
exit $LASTEXITCODE
`;
  const systemRoot=process.env.SystemRoot;assert.ok(systemRoot);
  const system=join(systemRoot,'System32');
  const powershell=join(system,'WindowsPowerShell','v1.0');
  const shell=join(powershell,'powershell.exe');
  // Use only machine PowerShell modules, not the runner's user module/profile
  // or account environment. The previous Node-only PATH/minimal environment
  // omitted the normal Win32 module and private writable-directory roots.
  const isolated=join(environment.home!,'windows-process-home');
  const roaming=join(isolated,'roaming'),local=join(isolated,'local'),temp=join(isolated,'temp');
  for(const directory of [isolated,roaming,local,temp])mkdirSync(directory);
  const processEnvironment:NodeJS.ProcessEnv={SystemRoot:systemRoot,WINDIR:systemRoot,PATH:[system,dirname(process.execPath)].join(delimiter),
    PSModulePath:join(powershell,'Modules'),HB_SHORTCUT_MACHINE_MODULES:join(powershell,'Modules'),HOME:isolated,USERPROFILE:isolated,APPDATA:roaming,LOCALAPPDATA:local,TEMP:temp,TMP:temp};
  const runPowerShell=(body:string,args:string[],cwd=project)=>spawnSync(shell,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(body,'utf16le').toString('base64')],{
    cwd,env:{...processEnvironment,HB_SHORTCUT_FIXTURE:JSON.stringify({script:result.path,args})},encoding:'utf8',timeout:30000,maxBuffer:128*1024,windowsHide:true,killSignal:'SIGKILL',shell:false});
  // Diagnose native PowerShell bootstrap/module availability separately from
  // the actual installed shortcut. Neither probe substitutes for execution.
  const bootstrap=runPowerShell("$ErrorActionPreference='Stop'; [Console]::WriteLine('native-powershell-ready')",[]);
  assert.equal(bootstrap.error,undefined,'Actual Windows PowerShell bootstrap failed: '+bootstrap.error?.message);
  assert.equal(bootstrap.status,0,bootstrap.stderr);
  assert.equal(bootstrap.stdout.trim(),'native-powershell-ready');
  const json=runPowerShell(utility+String.raw`$req=Microsoft.PowerShell.Utility\ConvertFrom-Json -InputObject $env:HB_SHORTCUT_FIXTURE; [Console]::WriteLine($req.args[0])`,['native-json-ready']);
  assert.equal(json.error,undefined,'Actual Windows PowerShell JSON module failed: '+json.error?.message);
  assert.equal(json.status,0,json.stderr);
  assert.equal(json.stdout.trim(),'native-json-ready');
  const invoke=(args:string[],cwd=project)=>runPowerShell(script,args,cwd);
  // Windows PowerShell/Node can expand a valid DOS 8.3 spelling of cwd
  // (the actual hosted runner returned runneradmin instead of RUNNER~1).
  // Require the same exact directory through the native filesystem, not
  // the same textual alias. Never normalize, omit or relax argv itself.
  const expectedCwd=realpathSync.native(project);
  const expectedDirectory=statSync(expectedCwd,{bigint:true});
  assert.ok(expectedDirectory.isDirectory()&&expectedDirectory.ino!==0n);
  const verifyForwarded=(output:string,expectedArgs:string[])=>{
    const received:unknown=JSON.parse(output);
    assert.ok(received&&typeof received==='object'&&!Array.isArray(received));
    const result=received as {args?:unknown;cwd?:unknown};
    assert.deepEqual(Object.keys(result).sort(),['args','cwd']);
    assert.deepEqual(result.args,expectedArgs,'native shortcut must preserve every argv element exactly');
    assert.ok(typeof result.cwd==='string'&&isAbsolute(result.cwd),'native shortcut must report an absolute cwd');
    const nativeCwd=realpathSync.native(result.cwd);
    const directory=statSync(nativeCwd,{bigint:true});
    assert.ok(directory.isDirectory()&&directory.ino!==0n);
    assert.equal(nativeCwd,expectedCwd,'actual native cwd differs from the selected project');
    assert.deepEqual([directory.dev,directory.ino,directory.birthtimeNs],
      [expectedDirectory.dev,expectedDirectory.ino,expectedDirectory.birthtimeNs],'actual native cwd physical identity differs');
  };
  const plain=invoke([]);if(plain.error)throw plain.error;
  assert.equal(plain.status,0,plain.stderr);verifyForwarded(plain.stdout,['tui']);
  const args=['tui','--snapshot','two words','','a"b','end\\','%PATH%','!EXAMPLE!','&','|','<','>','^','(x)','\"','C:\\directory with space\\'];
  const exact=invoke(args);if(exact.error)throw exact.error;
  assert.equal(exact.status,0,exact.stderr);verifyForwarded(exact.stdout,args);
  // Exercise an independently created real filesystem alias even when 8.3
  // names are disabled on the runner, plus prove the oracle rejects another
  // physical directory with the same leaf name. No synthetic launcher output.
  const alias=join(environment.home!,'project junction');symlinkSync(project,alias,'junction');
  const aliasIdentity=statSync(alias,{bigint:true});
  assert.equal(aliasIdentity.ino,expectedDirectory.ino);
  assert.equal(aliasIdentity.dev,expectedDirectory.dev);
  const aliased=invoke(args,alias);if(aliased.error)throw aliased.error;
  assert.equal(aliased.status,0,aliased.stderr);verifyForwarded(aliased.stdout,args);
  const foreignParent=join(environment.home!,'different project parent');mkdirSync(foreignParent);
  const foreign=join(foreignParent,'project with spaces');mkdirSync(foreign);
  const unrelated=invoke(args,foreign);if(unrelated.error)throw unrelated.error;
  assert.equal(unrelated.status,0,unrelated.stderr);
  assert.throws(()=>verifyForwarded(unrelated.stdout,args),/actual native cwd differs/);
  const failure=invoke(['--fixture-exit']);if(failure.error)throw failure.error;
  assert.equal(failure.status,73,failure.stderr);verifyForwarded(failure.stdout,['--fixture-exit']);
  assert.equal(inspectHbShortcut(environment).installed,true);
  const before=readFileSync(result.path),identity=lstatSync(result.path,{bigint:true});
  assert.equal(installHbShortcut(environment).status,'already-installed');
  assert.deepEqual(readFileSync(result.path),before);
  assert.equal(lstatSync(result.path,{bigint:true}).ctimeNs,identity.ctimeNs);
  assert.equal(lstatSync(result.path,{bigint:true}).ino,identity.ino);
  const other=join(environment.home!,'other');mkdirSync(other);
  const copy=join(other,'hb.ps1');writeFileSync(copy,before);
  assert.equal(inspectHbShortcut(environment).installed,false);
  assert.throws(()=>installHbShortcut(environment),/existing hb command is on PATH/);
  assert.deepEqual(readFileSync(copy),before);
  assert.deepEqual(removeHbShortcut(environment).removed,[join(bin,'hb.ps1')]);
  assert.equal(existsSync(result.path),false);
});

test('Windows shortcut refuses exact legacy batch launcher until explicit removal, and protects marker-only foreign files',windowsOnly,()=>{
  const {environment,bin}=fixture('win32');
  const actualBinding={...environment};delete actualBinding.windowsFixtureEntryForTest;
  assert.throws(()=>installHbShortcut(actualBinding),/does not belong to this exact Harness Buddy CLI entrypoint/);
  assert.equal(existsSync(join(bin,'hb.ps1')),false);
  const cmd=join(bin,'hb.cmd');
  const legacy=['@rem harness-buddy-owned-shortcut-v1','@if "%~1"=="" goto tui','@call "%~dp0harness-buddy.cmd" %*','@exit /b %errorlevel%',':tui','@call "%~dp0harness-buddy.cmd" tui','@exit /b %errorlevel%',''].join('\r\n');
  writeFileSync(cmd,legacy);
  assert.throws(()=>installHbShortcut(environment),/existing hb command is on PATH/);
  assert.equal(readFileSync(cmd,'utf8'),legacy);
  assert.deepEqual(removeHbShortcut(environment).removed,[cmd]);
  assert.equal(existsSync(cmd),false);
  const foreign=join(bin,'hb.ps1'),foreignBytes='# harness-buddy-owned-shortcut-v1\r\nWrite-Output "another application"\r\n';
  writeFileSync(foreign,foreignBytes);
  assert.throws(()=>installHbShortcut(environment),/existing hb command is on PATH|refusing to overwrite/);
  assert.throws(()=>removeHbShortcut(environment),/refusing to remove unowned/);
  assert.equal(readFileSync(foreign,'utf8'),foreignBytes);
  rmSync(foreign);
  const current=installHbShortcut(environment).path;
  const linked=join(environment.home!,'linked-foreign.ps1');linkSync(current,linked);
  const bytes=readFileSync(linked);
  assert.throws(()=>installHbShortcut(environment),/existing hb command is on PATH/);
  assert.throws(()=>removeHbShortcut(environment),/bounded ordinary canonical file/);
  assert.deepEqual(readFileSync(linked),bytes);
  rmSync(linked);rmSync(current);
  const oversized=Buffer.alloc(16385,65);writeFileSync(current,oversized);
  assert.throws(()=>installHbShortcut(environment),/existing hb command is on PATH/);
  assert.throws(()=>removeHbShortcut(environment),/bounded ordinary canonical file/);
  assert.deepEqual(readFileSync(current),oversized);
});

test('non-Windows cannot claim a Windows PowerShell shortcut installation',posixOnly,()=>{
  const {environment,bin}=fixture('win32');
  assert.throws(()=>installHbShortcut(environment),/requires actual Windows/);
  assert.equal(existsSync(join(bin,'hb.ps1')),false);
  assert.equal(existsSync(join(bin,'hb.cmd')),false);
});

test('Windows shortcut refuses deterministic selected-parent replacement before publication or removal',windowsOnly,()=>{
  for(const action of ['install','remove'] as const){
    const {environment,bin}=fixture('win32');
    if(action==='remove')installHbShortcut(environment);
    const displaced=bin+'-displaced';
    const foreign=join(environment.home!,'foreign');mkdirSync(foreign);
    const sentinel=join(foreign,'hb.ps1'),owned=action==='remove'?readFileSync(join(bin,'hb.ps1')):Buffer.from('foreign sentinel');
    if(action==='remove')writeFileSync(sentinel,owned);
    let swapped=false;
    const swap=()=>{
      renameSync(bin,displaced);
      symlinkSync(foreign,bin,'junction');
      swapped=true;
    };
    if(action==='install'){
      // Inspect runs after initial launcher and original parent qualification.
      Object.defineProperty(environment,'profileFiles',{enumerable:true,get(){if(!swapped)swap();return [];}});
      assert.throws(()=>installHbShortcut(environment),/parent|authority|CLI identity/);
      assert.equal(existsSync(sentinel),false);
      assert.equal(existsSync(join(displaced,'hb.ps1')),false);
    }else{
      const fixtureEntry=environment.windowsFixtureEntryForTest;let reads=0;
      Object.defineProperty(environment,'windowsFixtureEntryForTest',{get(){if(++reads===3)swap();return fixtureEntry;}});
      assert.throws(()=>removeHbShortcut(environment),/parent|authority|CLI identity/);
      assert.deepEqual(readFileSync(sentinel),owned);
      assert.deepEqual(readFileSync(join(displaced,'hb.ps1')),owned);
    }
    assert.equal(swapped,true);
    rmSync(bin);renameSync(displaced,bin);
  }
});
