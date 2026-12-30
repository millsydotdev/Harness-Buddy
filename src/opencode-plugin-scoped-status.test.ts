import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { importCapability, inspectCapability, openCodePluginScopedStatus } from './capabilities.js';
import { handleGovernanceCliCommand } from './cli_governance.js';

function fixture(){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-opencode-scope-')));
  const source=join(root,'source');mkdirSync(source);writeFileSync(join(source,'index.ts'),'export const plugin = () => ({})\n');
  const home=join(root,'hb-home'),library=join(root,'library');mkdirSync(home);mkdirSync(library);
  const item=importCapability('plugin',source,{name:'scope-probe',home:library});
  const packageRoot=inspectCapability(item.id,library).path;
  return {root,home,library,item,packageRoot};
}

test('scoped OpenCode status resolves one selected project target and keeps config/host unobserved',()=>{
  const f=fixture();
  try{
    const project=join(f.root,'project');mkdirSync(project);
    const before=openCodePluginScopedStatus('project',project,f.library,{HOME:f.home});
    assert.equal(before.length,1);
    assert.equal(before[0]!.scope,'project');
    assert.equal(before[0]!.evidence.target.path,join(project,'.opencode','plugins','scope-probe'));
    assert.equal(before[0]!.evidence.registered,'confirmed');
    assert.equal(before[0]!.evidence.installed,'absent');
    assert.equal(before[0]!.evidence.configEnabled,'unobserved');
    assert.equal(before[0]!.evidence.hostLoaded,'unobserved');

    const installed=join(project,'.opencode','plugins','scope-probe');
    mkdirSync(join(project,'.opencode','plugins'),{recursive:true});
    cpSync(f.packageRoot,installed,{recursive:true,errorOnExist:true});
    const after=openCodePluginScopedStatus('project',project,f.library,{HOME:f.home})[0]!;
    assert.equal(after.evidence.installed,'confirmed');
    assert.equal(after.evidence.identityAssociation,'unverified');
    assert.equal(after.evidence.configEnabled,'unobserved');
    assert.equal(after.evidence.hostLoaded,'unobserved');
  }finally{rmSync(f.root,{recursive:true,force:true});}
});

test('global status uses the explicitly selected XDG config root and never falls back to project',()=>{
  const f=fixture();
  try{
    const xdg=join(f.root,'xdg');mkdirSync(xdg);
    const env={HOME:f.home,XDG_CONFIG_HOME:xdg};
    const before=openCodePluginScopedStatus('global',f.home,f.library,env)[0]!;
    assert.equal(before.evidence.target.path,join(xdg,'opencode','plugins','scope-probe'));
    assert.equal(before.evidence.installed,'absent');
    const installed=join(xdg,'opencode','plugins','scope-probe');
    mkdirSync(join(xdg,'opencode','plugins'),{recursive:true});
    cpSync(f.packageRoot,installed,{recursive:true,errorOnExist:true});
    const after=openCodePluginScopedStatus('global',f.home,f.library,env)[0]!;
    assert.equal(after.evidence.installed,'confirmed');
    assert.equal(after.evidence.configEnabled,'unobserved');
    assert.equal(after.evidence.hostLoaded,'unobserved');
    for(const override of [{OPENCODE_CONFIG:join(f.root,'custom.json')},{OPENCODE_CONFIG_DIR:join(f.root,'custom')},{OPENCODE_CONFIG_CONTENT:'{}'}])
      assert.throws(()=>openCodePluginScopedStatus('global',f.home,f.library,{HOME:f.home,...override}),/custom or inline configuration/);
  }finally{rmSync(f.root,{recursive:true,force:true});}
});

test('scoped status refuses linked project roots and does not follow a linked installed package',()=>{
  const f=fixture();
  try{
    const project=join(f.root,'project');mkdirSync(project);
    const outside=join(f.root,'outside');mkdirSync(outside);
    symlinkSync(outside,join(project,'.opencode'));
    assert.throws(()=>openCodePluginScopedStatus('project',project,f.library,{HOME:f.home}));
    rmSync(join(project,'.opencode'));
    const plugins=join(project,'.opencode','plugins');mkdirSync(plugins,{recursive:true});
    symlinkSync(f.packageRoot,join(plugins,'scope-probe'));
    assert.throws(()=>openCodePluginScopedStatus('project',project,f.library,{HOME:f.home}),/Refusing symlink/);
  }finally{rmSync(f.root,{recursive:true,force:true});}
});

test('CLI requires an explicit scope and refuses project activation before any configuration change',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-opencode-cli-scope-')));
  try{
    const home=join(root,'library'),project=join(root,'project');mkdirSync(home);mkdirSync(project);
    const run=(rest:string[],out:{value?:unknown}={})=>{
      const flagValue=(name:string,fallback:string)=>{const index=rest.indexOf(name);return index<0?fallback:rest[index+1]??fallback;};
      handleGovernanceCliCommand({command:'plugin',rest,home,json:true,flagValue,flagValues:()=>[],taskText:values=>values.join(' '),output:value=>{out.value=value;}});
      return out.value;
    };
    assert.throws(()=>run(['status','opencode']),/requires --scope/);
    const status=run(['status','opencode','--scope','project','--project',project]) as {scope:string}[];
    assert.deepEqual(status,[]);
    assert.throws(()=>run(['enable','fixture','opencode','--scope','project','--project',project]),/Project-scoped OpenCode plugin activation is unavailable/);
  }finally{rmSync(root,{recursive:true,force:true});}
});
