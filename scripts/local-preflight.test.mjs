import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync,mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { affectedTests,exactCheckout,validateData,verifyPushRefs } from './local-preflight.mjs';
import { installLocalHooks } from './install-local-git-hooks.mjs';
import { sourceInventory, partition, WINDOWS_SHARD_COUNT } from './run-windows-ci-shard.mjs';

const all=sourceInventory(process.cwd()).map(row=>row.path);
test('Local preflight selects actual dependent tests and always verifies exact Windows aggregate planner and docs',()=>{
  const selected=affectedTests(['src/mcp.ts','src/windows_acl.ts','src/registrations.ts'],all);
  for(const name of ['scripts/mcp-tool-matrix.test.mjs','scripts/mcp-owned-pools.test.mjs','scripts/mcp-transport-parity.test.mjs','dist/windows_acl.test.js','dist/registrations.test.js','scripts/ci-windows-shards.test.mjs','scripts/tool-capability-docs.test.mjs'])assert.ok(selected.includes(name),name);
  assert.equal(new Set(selected).size,selected.length);
  assert.throws(()=>affectedTests([],all.filter(name=>name!=='scripts/ci-windows-shards.test.mjs')),/Missing required/);
  assert.doesNotThrow(()=>validateData('workflow.yml','name: CI\non: push\njobs: {}'));
  assert.throws(()=>validateData('workflow.yml','jobs: {}\njobs: {}'),/Invalid YAML/);
  assert.throws(()=>validateData('package.json','{broken'));
});
test('Local preflight uses the current exact Windows partition and covers every decomposed skills family',()=>{
  assert.equal(WINDOWS_SHARD_COUNT,12);
  const groups=partition(sourceInventory(process.cwd()),WINDOWS_SHARD_COUNT);
  assert.equal(groups.length,WINDOWS_SHARD_COUNT);
  assert.deepEqual(groups.flatMap(group=>group.files).sort(),[...all].sort());
  const families=all.filter(path=>/^dist\/skills(?:-[^.]+)?\.test\.js$/.test(path));
  assert.equal(families.length,12);
  for(const changed of ['src/skills.ts','src/skills.test-helper.ts','src/skills-native-wiring.test.ts']){
    const selected=affectedTests([changed],all);
    for(const family of families)assert.ok(selected.includes(family),family);
  }
  assert.throws(()=>affectedTests(['src/skills.test-helper.ts'],all.filter(path=>path!=='dist/skills-native-wiring.test.js')),/Missing required/);
  assert.ok(affectedTests(['scripts/verify-packed-install.mjs'],all).includes('dist/package.test.js'));
});
test('Pre-push exact ref admission rejects another commit, tag, and deletion',()=>{
  const head='a'.repeat(40),old='b'.repeat(40),zero='0'.repeat(40);
  assert.doesNotThrow(()=>verifyPushRefs('refs/heads/dev '+head+' refs/heads/dev '+old+'\n',head));
  assert.throws(()=>verifyPushRefs('refs/heads/dev '+old+' refs/heads/dev '+head,head),/exact branch HEAD/);
  assert.throws(()=>verifyPushRefs('refs/tags/v1 '+head+' refs/tags/v1 '+zero,head));
  assert.throws(()=>verifyPushRefs('(delete) '+zero+' refs/heads/dev '+old,head));
  assert.throws(()=>verifyPushRefs('',head));
});

test('Local hooks preserve the actual existing owner hook and refuse dirty/stale index checkout',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-hook-proof-')));
  const repo=join(root,'repo');mkdirSync(repo);
  const oldEnv={...process.env};
  try{
    // Do not consult a user's Git config or real hooks in the disposable fixture.
    for(const key of Object.keys(process.env))if(key.startsWith('GIT_'))delete process.env[key];
    Object.assign(process.env,{HOME:root,USERPROFILE:root,XDG_CONFIG_HOME:root,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(root,'absent-global-config')});
    function git(...args){const result=spawnSync('git',args,{cwd:repo,encoding:'utf8',timeout:10_000,killSignal:'SIGKILL',windowsHide:true,shell:false});assert.equal(result.status,0);return result.stdout.trim();}
    git('init','--template=');
    git('config','user.name','Local Authored Fixture');git('config','user.email','fixture@example.invalid');
    mkdirSync(join(repo,'.githooks'));mkdirSync(join(repo,'.git','hooks'));
    writeFileSync(join(repo,'sample.txt'),'original\n');
    for(const name of ['pre-commit','pre-push']){const file=join(repo,'.githooks',name);writeFileSync(file,'#!/bin/sh\nexit 0\n');if(process.platform!=='win32')chmodSync(file,0o755);}
    git('add','.');for(const name of ['pre-commit','pre-push'])git('update-index','--chmod=+x','.githooks/'+name);
    git('commit','-m','Authored isolated fixture');
    const before=exactCheckout(repo,'push');assert.equal(before.staged.length,0);
    // Hosted Windows TEMP can use an 8.3 parent spelling while Git reports the long name.
    // Both caller spellings must qualify only the same physical repository root.
    assert.deepEqual(exactCheckout(realpathSync.native(repo),'push'),before);
    assert.throws(()=>exactCheckout(join(repo,'.githooks'),'push'),/Run from exact repository root/);
    assert.throws(()=>installLocalHooks(join(repo,'.githooks'),false),/Run from exact repository root/);
    writeFileSync(join(repo,'sample.txt'),'changed\n');
    assert.throws(()=>exactCheckout(repo,'commit'),/Unstaged/);
    git('add','sample.txt');assert.ok(exactCheckout(repo,'commit').staged.includes('sample.txt'));
    assert.throws(()=>exactCheckout(repo,'push'),/clean HEAD/);
    git('commit','-m','Authored fixture change');
    writeFileSync(join(repo,'untracked.txt'),'untracked\n');
    assert.throws(()=>exactCheckout(repo,'commit'),/Untracked/);rmSync(join(repo,'untracked.txt'));
    git('update-index','--assume-unchanged','sample.txt');
    assert.throws(()=>exactCheckout(repo,'commit'),/hidden/);git('update-index','--no-assume-unchanged','sample.txt');
    writeFileSync(join(repo,'.git','hooks','pre-commit'),'#!/bin/sh\nexit 0\n');
    assert.throws(()=>installLocalHooks(repo,true),/Existing owner hooks retained/);
    rmSync(join(repo,'.git','hooks','pre-commit'));
    git('config','core.hooksPath','custom-owner-hooks');
    assert.throws(()=>installLocalHooks(repo,true),/Existing custom hook path retained/);
    assert.equal(git('config','core.hooksPath'),'custom-owner-hooks');
    git('config','--unset','core.hooksPath');
    assert.equal(installLocalHooks(repo,false).status,'preview');
    assert.equal(installLocalHooks(repo,true).status,'configured-local-only');
    assert.equal(git('config','core.hooksPath'),'.githooks');
    assert.equal(installLocalHooks(repo,true).status,'already-configured');
  }finally{
    for(const key of Object.keys(process.env))delete process.env[key];Object.assign(process.env,oldEnv);
    rmSync(root,{recursive:true,force:true});
  }
});
