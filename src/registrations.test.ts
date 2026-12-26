import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { registerScope, registrationStatus, removeRegistration, requireGlobalRegistration, requireRegisteredProject } from './registrations.js';
import { readRegistry, writeRegistry } from './store.js';
import { ensureWindowsPrivateDirectory } from './windows_acl.js';

function fixture() {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-registrations-')));
  const home=join(root,'library'),a=join(root,'project-a'),b=join(root,'project-b');
  for(const path of [home,a,b]) { ensureWindowsPrivateDirectory(path); if(!existsSync(path)) mkdirSync(path,{mode:0o700}); }
  writeRegistry(readRegistry(home),home);
  return {root,home,a,b,clean:()=>rmSync(root,{recursive:true,force:true})};
}
test('explicit registration persists across CLI process, inherits only shared catalogue, and grants no trust',()=>{
  const f=fixture();
  try{
    const before=readFileSync(join(f.home,'registry.json'));
    const cli=join(process.cwd(),'dist','cli.js');
    const run=(...args:string[])=>spawnSync(process.execPath,['--disable-warning=ExperimentalWarning',cli,'registrations',...args,'--json'],{encoding:'utf8',cwd:f.b,env:{...process.env,HARNESS_BUDDY_HOME:f.home}});
    const call=(...args:string[])=>{const r=run(...args);assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);};
    assert.equal(call('register','global','--dry-run').action,'would-register');
    assert.equal(existsSync(join(f.home,'registrations')),false);
    assert.equal(call('register','global','--apply').action,'registered');
    assert.equal(requireGlobalRegistration(f.home).id,'global');
    const ra=call('register','project','--path',f.a,'--apply'),rb=call('register','project','--path',f.b,'--apply');
    assert.notEqual(ra.id,rb.id);
    assert.equal(call('register','project','--path',f.a,'--apply').action,'unchanged');
    const state=call('status','--path',f.a);
    assert.equal(state.selectedProject,ra.id);assert.equal(state.projects.length,2);
    assert.deepEqual(state.effective,{catalogue:'selected-shared-library',projectContext:ra.id,globalRegistrationInherited:true});
    assert.equal(state.grantsTrust,false);assert.equal(state.grantsPermissions,false);assert.equal(state.hostConnection,'not-verified');
    assert.equal(requireRegisteredProject(f.b,f.home).id,rb.id);
    assert.equal(call('remove',ra.id,'--dry-run').action,'would-remove');
    assert.equal(requireRegisteredProject(f.a,f.home).id,ra.id);
    assert.equal(call('remove',ra.id,'--apply').action,'removed');
    assert.throws(()=>requireRegisteredProject(f.a,f.home),/missing or stale/);
    assert.equal(requireRegisteredProject(f.b,f.home).id,rb.id);
    assert.equal(call('remove','global','--apply').action,'removed');
    assert.equal(call('status','--path',f.b).effective.globalRegistrationInherited,false);
    assert.notEqual(run('register','global','--apply','--dry-run').status,0);
    assert.notEqual(run('register','project','--apply').status,0);
    assert.notEqual(run('register','global','--apply','--path',f.a).status,0);
    assert.deepEqual(readFileSync(join(f.home,'registry.json')),before);
    assert.equal(existsSync(join(f.a,'AGENTS.md')),false);assert.equal(existsSync(join(f.b,'AGENTS.md')),false);
  }finally{f.clean();}
});
test('uninitialized or invalid private storage refuses generically without creating registration or leaking the selected path',()=>{
  const f=fixture();try{
    const absent=join(f.root,'uninitialized-fixture');
    const invalid=join(f.root,'invalid-fixture');
    ensureWindowsPrivateDirectory(invalid);if(!existsSync(invalid))mkdirSync(invalid,{mode:0o700});
    mkdirSync(join(invalid,'registry.json'),{mode:0o700});
    for(const home of [absent,invalid]){
      const r=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning',join(process.cwd(),'dist','cli.js'),'registrations','register','global','--apply','--json'],{encoding:'utf8',env:{...process.env,HARNESS_BUDDY_HOME:home}});
      assert.equal(r.status,1);
      assert.deepEqual(JSON.parse(r.stdout),{schemaVersion:1,error:{code:'INVALID_INPUT',message:'Initialize this private Harness Buddy library first, or review its unavailable or invalid registry storage.'}});
      assert.equal(r.stderr,'');
      for(const value of [r.stdout,r.stderr]){assert.ok(!value.includes(home));assert.ok(!value.includes('uninitialized-fixture'));assert.ok(!value.includes('invalid-fixture'));}
      assert.equal(existsSync(join(home,'registrations')),false);
    }
    assert.equal(existsSync(absent),false);
  }finally{f.clean();}
});
test('replaced project stays stale without silently promoting replacement; exact removal and re-register required',()=>{
  const f=fixture();try{
    const row=registerScope('project',f.a,true,f.home);
    renameSync(f.a,join(f.root,'retired'));mkdirSync(f.a,{mode:0o700});
    assert.equal(registrationStatus(f.a,f.home).projects[0]?.status,'stale');
    assert.equal(registrationStatus(f.a,f.home).selectedProject,null);
    assert.throws(()=>requireRegisteredProject(f.a,f.home),/missing or stale/);
    assert.throws(()=>registerScope('project',f.a,true,f.home),/Stale or conflicting/);
    assert.throws(()=>registerScope('project',f.home,true,f.home),/contain/);
    assert.throws(()=>registerScope('project',f.root,true,f.home),/contain/);
    assert.throws(()=>registerScope('project','.',true,f.home),/absolute/);
    const alias=join(f.root,'alias');symlinkSync(f.b,alias,process.platform==='win32'?'junction':'dir');
    assert.throws(()=>registerScope('project',alias,true,f.home),/canonical/);
    removeRegistration(row.id,true,f.home);
    assert.equal(registerScope('project',f.a,true,f.home).action,'registered');
    assert.equal(requireRegisteredProject(f.a,f.home).root,f.a);
  }finally{f.clean();}
});
test('metadata tamper, linked records, incomplete restore and held writer refuse without changing owner bytes',()=>{
  const f=fixture();try{
    registerScope('global',undefined,true,f.home);
    const path=join(f.home,'registrations','global.json'),original=readFileSync(path),foreign=join(f.root,'foreign.json');
    writeFileSync(foreign,original,{mode:0o600});
    rmSync(path);linkSync(foreign,path);
    assert.throws(()=>registrationStatus(undefined,f.home),/bounded private ordinary/);
    assert.throws(()=>removeRegistration('global',true,f.home),/bounded private ordinary/);
    assert.deepEqual(readFileSync(foreign),original);
    rmSync(path);writeFileSync(path,original,{mode:0o600});
    const invalid=Buffer.from(original.toString().replace('"version":1','"version":1,"admin":true'));
    writeFileSync(path,invalid);
    assert.throws(()=>requireGlobalRegistration(f.home),/encoding/);
    assert.deepEqual(readFileSync(path),invalid);
    const privateSentinel='UNPRINTED authored malformed record';
    writeFileSync(path,privateSentinel);
    assert.throws(()=>requireGlobalRegistration(f.home),error=>error instanceof Error && error.message==='Invalid registration record encoding.');
    assert.equal(readFileSync(path,'utf8'),privateSentinel);
    writeFileSync(path,original);
    const marker=join(f.home,'restore-incomplete.json');writeFileSync(marker,'marker',{mode:0o600});
    assert.throws(()=>registerScope('project',f.a,true,f.home),/Incomplete isolated restore/);rmSync(marker);
    const lease=join(f.home,'.native-package-writer.lock');writeFileSync(lease,'foreign lease',{mode:0o600});
    assert.throws(()=>registerScope('project',f.a,true,f.home),/busy or requires/);
    assert.throws(()=>registrationStatus(undefined,f.home),/busy or requires/);
    assert.throws(()=>requireGlobalRegistration(f.home),/busy or requires/);
    assert.throws(()=>removeRegistration('global',true,f.home),/busy or requires/);
    assert.equal(readFileSync(lease,'utf8'),'foreign lease');
    assert.deepEqual(readFileSync(path),original);
  }finally{f.clean();}
});
