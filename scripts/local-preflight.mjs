import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseDocument } from 'yaml';
import { inventory, partition, WINDOWS_SHARD_COUNT } from './run-windows-ci-shard.mjs';
import { assertPublicNpmLock,npmRegistryEgress,publicNpmRegistry } from './npm-registry-egress.mjs';

const MAX_CAPTURE=16*1024*1024;
const supportedNode=version=>/^(?:24\.(?:1[5-9]|[2-9]\d|\d{3,})\.\d+|26\.\d+\.\d+)$/.test(version);
function capture(command,args,options={}){
  const result=spawnSync(command,args,{encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',maxBuffer:MAX_CAPTURE,windowsHide:true,shell:false,...options});
  if(result.status!==0||result.signal||result.error)throw new Error('Local preflight command refused or failed: '+command.split(/[\\/]/).at(-1));
  return result.stdout;
}
const git=(args,cwd)=>capture('git',args,{cwd});
const nul=value=>value.split('\0').filter(Boolean);

export function exactCheckout(root,mode){
  assert.ok(['commit','push'].includes(mode),'Unsupported checkout gate');
  assert.equal(git(['rev-parse','--is-inside-work-tree'],root).trim(),'true');
  // Compare OS-canonical directory names, not the caller's Windows 8.3 spelling.
  // Native realpath expands short paths; both sides must resolve to the same exact root.
  const canonicalRoot=realpathSync.native(root);
  assert.equal(realpathSync.native(git(['rev-parse','--show-toplevel'],root).trim()),canonicalRoot,'Run from exact repository root');
  root=canonicalRoot;
  // Assume-unchanged or sparse/skip-worktree entries can hide edits from diff.
  assert.ok(nul(git(['ls-files','-v','-z'],root)).every(row=>row.startsWith('H ')),'Unsupported hidden, unmerged, or unqualified index state');
  assert.equal(git(['diff','--name-only','-z','--ignore-submodules=none','--'],root),'','Unstaged tracked edits: stage or isolate them before preflight');
  assert.equal(git(['ls-files','--others','--exclude-standard','-z'],root),'','Untracked nonignored files: isolate or stage them before preflight');
  if(mode==='push')assert.equal(git(['diff','--cached','--name-only','-z','--'],root),'','Pre-push requires exact clean HEAD');
  const staged=nul(git(['diff','--cached','--no-renames','--name-only','-z','--'],root));
  const present=new Set(nul(git(['ls-files','-z'],root)));
  // Changed files must actually equal their staged Git canonical blob, not
  // merely appear clean due to status cache. Git performs normal CRLF conversion.
  const qualified=mode==='push'?[...present]:staged;
  for(const path of qualified){
    if(!present.has(path))continue; // Deleted paths still select affected test groups.
    const row=git(['ls-files','--stage','--',path],root).trim();
    assert.match(row,/^100(?:644|755) [a-f0-9]{40} 0\t/,'Only ordinary staged files supported');
    assert.ok(lstatSync(join(root,path)).isFile(),'Staged file is not ordinary');
    const blob=git(['hash-object','--path='+path,'--',path],root).trim();
    assert.equal(blob,row.split(' ')[1],'Staged file bytes differ from checkout');
  }
  return {head:git(['rev-parse','HEAD'],root).trim(),tree:git(['write-tree'],root).trim(),staged};
}

export function verifyPushRefs(input,head){
  const rows=input.trim().split(/\r?\n/).filter(Boolean);
  assert.ok(rows.length>0,'Missing Git pre-push ref admission');
  for(const row of rows){
    const [local,oid,remote,old,...extra]=row.split(' ');
    assert.ok(local&&remote&&extra.length===0&&/^[a-f0-9]{40}$/.test(oid??'')&&/^[a-f0-9]{40}$/.test(old??''),'Invalid Git pre-push ref admission');
    assert.ok(local.startsWith('refs/heads/')&&remote.startsWith('refs/heads/')&&oid===head,'Pre-push only qualifies the checked-out exact branch HEAD; other refs/deletions/tags require a separately reviewed operation');
  }
}

const baseline=['scripts/ci-windows-shards.test.mjs','scripts/tool-capability-docs.test.mjs','scripts/consumer-lock.test.mjs','scripts/write-build-info.test.mjs','scripts/local-preflight.test.mjs','scripts/npm-registry-egress.test.mjs'];
const native=['dist/native_writer.test.js','dist/native_host_process.test.js','dist/windows_acl.test.js','dist/host_config_paths.test.js','dist/cross_os_audit.test.js'];
const skillFamilies=['dist/skills.test.js','dist/skills-evaluation.test.js','dist/skills-gateways.test.js','dist/skills-hooks.test.js','dist/skills-journal.test.js','dist/skills-mcp-retrieval.test.js','dist/skills-native-catalogue.test.js','dist/skills-native-wiring.test.js','dist/skills-package-identity.test.js','dist/skills-portable.test.js','dist/skills-receipts.test.js','dist/skills-trust-sources.test.js'];
const registration=['dist/registrations.test.js','dist/project.test.js','dist/project_inventory.test.js'];
const transport=['dist/mcp_project_binding.test.js','dist/mcp_project_reports.test.js','dist/mcp_global_reports.test.js','dist/mcp_proxy_security.test.js','dist/lsp_guard_goals.test.js','dist/phase1_proxy_pool.test.js','scripts/mcp-transport-parity.test.mjs','scripts/mcp-owned-pools.test.mjs','scripts/mcp-tool-matrix.test.mjs'];
export function affectedTests(paths,all){
  const selected=new Set(baseline);
  const add=values=>values.forEach(value=>selected.add(value));
  for(const path of paths){
    if(path.startsWith('src/')&&path.endsWith('.test.ts')){const compiled=path.replace(/^src\//,'dist/').replace(/\.ts$/,'.js');if(all.includes(compiled))selected.add(compiled);}
    if(path.startsWith('scripts/')&&path.endsWith('.test.mjs')&&all.includes(path))selected.add(path);
    if(/^(?:src\/(?:mcp|lsp|codex|skill_sessions|tool_catalog|retrieval|dependency|registrations|project|context|memory|tasks|goals|store|flight_recorder|telemetry|security_guard|harness|companion)|scripts\/mcp)/.test(path))add(transport);
    if(/^src\/(?:registrations|project|store|security_guard|mcp_project_binding|cli_main)/.test(path))add(registration);
    if(/^src\/(?:native|windows_acl|harness|host_config|capabilities|store|skills|shortcuts|archive|opencode)/.test(path))add(native);
    // Shared skills fixture or product changes must exercise all twelve exact decomposed families.
    if(/^src\/skills(?:[.-]|$)/.test(path))add(skillFamilies);
    if(/^scripts\/verify-packed-install\.mjs$/.test(path))add(['dist/package.test.js']);
    if(/^(?:package\.json|npm-shrinkwrap\.json|tsconfig\.json|\.github\/|scripts\/local-preflight|\.githooks\/)/.test(path))add([...native,...registration,...transport,'dist/package.test.js']);
  }
  for(const file of selected)assert.ok(all.includes(file),'Missing required preflight test file: '+file);
  return [...selected].sort();
}
export function validateData(path,source){
  if(path.endsWith('.json'))JSON.parse(source);
  if(/\.ya?ml$/.test(path)){
    const doc=parseDocument(source,{uniqueKeys:true});
    assert.equal(doc.errors.length,0,'Invalid YAML syntax: '+path);
  }
}
function run(command,args,cwd,env,timeout=900_000){
  console.log('Local gate: '+command.split(/[\\/]/).at(-1)+' '+args.filter(arg=>!isAbsolute(arg)).join(' '));
  const result=spawnSync(command,args,{cwd,env,stdio:'inherit',timeout,killSignal:'SIGKILL',windowsHide:true,shell:false});
  assert.ok(result.status===0&&!result.signal&&!result.error,'Local gate failed or did not complete');
}
function cleanEnv(){
  const temp=realpathSync(mkdtempSync(join(tmpdir(),'hb-local-preflight-')));
  // Deliberately do not use the person's active Harness Buddy registry or
  // native harness config. Native host live/model execution is not a local gate.
  for(const name of ['home','tmp','config','data','registry'])mkdirSync(join(temp,name),{mode:0o700});
  const env={PATH:process.env.PATH??'',HOME:join(temp,'home'),USERPROFILE:join(temp,'home'),APPDATA:join(temp,'config'),LOCALAPPDATA:join(temp,'data'),XDG_CONFIG_HOME:join(temp,'config'),XDG_DATA_HOME:join(temp,'data'),HARNESS_BUDDY_HOME:join(temp,'registry'),TMPDIR:join(temp,'tmp'),TMP:join(temp,'tmp'),TEMP:join(temp,'tmp'),LANG:'C',npm_config_engine_strict:'true'};
  if(process.platform==='win32'){env.SystemRoot=process.env.SystemRoot??'';env.WINDIR=process.env.WINDIR??env.SystemRoot;}
  return {temp,env};
}
function main(){
  const [mode,flag,...extra]=process.argv.slice(2);
  assert.ok(['commit','push'].includes(mode)&&(!flag||mode==='push'&&flag==='--git-hook')&&extra.length===0,'Usage: local-preflight commit | push [--git-hook]');
  assert.ok(supportedNode(process.versions.node),'Use supported Node 24.15+ or 26');
  const root=realpathSync(process.cwd()),snapshot=exactCheckout(root,mode);
  if(flag==='--git-hook')verifyPushRefs(readFileSync(0,'utf8'),snapshot.head);
  const npm=process.env.npm_execpath;
  assert.ok(npm&&isAbsolute(npm)&&lstatSync(realpathSync(npm)).isFile(),'Run via maintained npm script');
  const {temp,env}=cleanEnv();
  const node=(args,timeout)=>run(process.execPath,args,root,env,timeout);
  const npmRun=(args,timeout)=>node([npm,...args],timeout);
  try{
    if(mode==='commit')git(['diff','--cached','--check'],root);
    else git(['show','--format=','--check','HEAD'],root);
    const tracked=nul(git(['ls-files','-z'],root));
    const files=mode==='commit'?snapshot.staged:tracked;
    for(const path of files.filter(path=>tracked.includes(path))){
      if(/\.(?:json|ya?ml)$/.test(path))validateData(path,readFileSync(join(root,path),'utf8'));
      if(/\.(?:mjs|cjs|js)$/.test(path))node(['--check',path],30_000);
    }
    npmRun(['ls','--all','--json'],120_000);
    npmRun(['run','build']);
    const rows=inventory(root),all=rows.map(row=>row.path);partition(rows,WINDOWS_SHARD_COUNT);
    if(process.platform==='win32'){
      const output=capture(process.execPath,['--test','--test-reporter=tap','--test-name-pattern','^(Windows ACL operator actual private fixture and fixed nonsecret reason codes|Windows ACL inherited native replacement exact bytes and descriptor preflight)$','dist/windows_acl.test.js'],{cwd:root,env,timeout:300_000});
      assert.equal(output.split(/\r?\n/).filter(line=>line==='# pass 2').length,1,'Both native Windows preflight tests must pass');
    }
    // Native npm-shim fixtures require the exact validated npm CLI path; do not
    // inherit arbitrary npm configuration or the active user's registry.
    run(process.execPath,['--test','--test-reporter=tap','--test-concurrency=2',...(mode==='commit'?affectedTests(files,all):all)],root,{...env,npm_execpath:realpathSync(npm)},mode==='commit'?900_000:3_600_000);
    if(mode==='push'){
      node(['dist/cli.js','companion','ci-gate','--json']);
      assert.ok(!existsSync(join(root,'.npmrc')),'Project npm configuration requires explicit registry review before this gate');
      assertPublicNpmLock(JSON.parse(readFileSync(join(root,'npm-shrinkwrap.json'),'utf8')));
      const egress=npmRegistryEgress(process.env);
      // Only public-registry npm operations receive the validated egress.
      run(process.execPath,[npm,'audit','--audit-level=high','--registry='+publicNpmRegistry],root,{...env,...egress},300_000);
      node(['scripts/verify-bundle-source.mjs']);
      npmRun(['pack','--ignore-scripts','--dry-run','--json']);
      // Build already completed above. Run the exact package acceptance script
      // with its explicit npm CLI path; it strips egress from native fixtures.
      run(process.execPath,['scripts/verify-packed-install.mjs'],root,{...env,...egress,npm_execpath:npm},900_000);
    }
    const current=exactCheckout(root,mode);
    assert.deepEqual(current,snapshot,'Source/index changed during preflight; repeat on exact bytes');
    console.log(JSON.stringify({status:'passed-local-only',mode,head:snapshot.head,tree:snapshot.tree,platform:process.platform,node:process.version,hostedMatrix:'not-observed',windowsNative:process.platform==='win32'?'local-preflight-observed':'not-observed'}));
  }finally{rmSync(temp,{recursive:true,force:true});}
}
if(import.meta.main)main();
