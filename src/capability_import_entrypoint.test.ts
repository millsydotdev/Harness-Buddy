import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { handleGovernanceCliCommand } from './cli_governance.js';
import { inspectCapability } from './capabilities.js';
import { importCapability, previewCapabilityWiring } from './capabilities.js';
import { previewBundlePlan } from './bundles.js';
import { readRegistry } from './store.js';

const nativeJson=JSON.stringify({version:1,byHarness:{codex:'rule.md',cursor:'rule.mdc'}});

test('CLI capability import accepts versioned native entrypoints and leaves complete package untrusted',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-cli-entrypoint-')));
  try{
    const home=join(root,'registry'),source=join(root,'package');mkdirSync(source);
    writeFileSync(join(source,'rule.md'),'# CLI authored rule\n\nUse deterministic fixtures.\n');
    writeFileSync(join(source,'rule.mdc'),'---\nalwaysApply: true\n---\nUse deterministic fixtures.\n');
    writeFileSync(join(source,'LICENSE.txt'),'Synthetic license fixture.\n');
    writeFileSync(join(source,'companion.txt'),'Synthetic package companion.\n');
    const rest=['import','rule',source,'--name','cli-fixture','--native-entrypoints',nativeJson];
    let output:unknown;
    const flagValue=(name:string,fallback:string)=>{const index=rest.indexOf(name);return index<0?fallback:rest[index+1]??fallback;};
    assert.equal(handleGovernanceCliCommand({command:'capability',rest,home,json:true,flagValue,flagValues:()=>[],taskText:values=>values.join(' '),output:value=>{output=value;}}),true);
    const imported=output as {id:string;runtimeTrust:string;nativeEntrypoints:{version:number;byHarness:Record<string,string>};sha256:string};
    assert.equal(imported.runtimeTrust,'untrusted');
    assert.deepEqual(imported.nativeEntrypoints,{version:1,byHarness:{codex:'rule.md',cursor:'rule.mdc'}});
    const exact=inspectCapability(imported.id,home).capability;
    assert.equal(exact.files.length,4);
    assert.equal(exact.sha256,imported.sha256);
    assert.equal(readFileSync(join(home,'library','capabilities',exact.id,exact.name,'LICENSE.txt'),'utf8'),'Synthetic license fixture.\n');
    assert.equal(readRegistry(home).capabilities[0]!.runtimeTrust,'untrusted');
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('CLI rejects unsupported native entrypoint metadata before creating a registry',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-cli-entrypoint-invalid-')));
  try{
    const home=join(root,'registry'),source=join(root,'package');mkdirSync(source);writeFileSync(join(source,'rule.md'),'# Synthetic rule\n');
    const rest=['import','rule',source,'--native-entrypoints','{"version":3,"byHarness":{"codex":"rule.md"}}'];
    const flagValue=(name:string,fallback:string)=>{const index=rest.indexOf(name);return index<0?fallback:rest[index+1]??fallback;};
    assert.throws(()=>handleGovernanceCliCommand({command:'capability',rest,home,json:true,flagValue,flagValues:()=>[],taskText:values=>values.join(' '),output:()=>undefined}),/version 1/);
    assert.equal(existsSync(join(home,'registry.json')),false);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('bundle preview carries versioned entrypoint metadata while hashing and retaining every package file',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-bundle-entrypoint-')));
  try{
    const home=join(root,'registry'),bundle=join(root,'bundle'),component=join(bundle,'rule-package'),host=join(root,'host');
    mkdirSync(component,{recursive:true});mkdirSync(host);
    writeFileSync(join(component,'rule.md'),'# Bundle authored rule\n\nUse a deterministic fixture.\n');
    writeFileSync(join(component,'LICENSE.txt'),'Synthetic bundle license.\n');
    writeFileSync(join(component,'notes.txt'),'Retained companion file.\n');
    writeFileSync(join(bundle,'bundle.json'),JSON.stringify({schemaVersion:1,name:'entrypoint-fixture',version:'1.0.0',description:'Synthetic fixture bundle',components:[{id:'rule',kind:'rule',name:'bundle-rule',version:'1.0.0',path:'rule-package',nativeEntrypoints:{version:1,byHarness:{codex:'rule.md'}}}]}));
    const plan=previewBundlePlan(bundle,{harness:'codex',scope:'project',homeDir:host,home});
    assert.equal(plan.valid,true,JSON.stringify(plan.blockers));
    assert.deepEqual(plan.components[0]!.nativeEntrypoints,{version:1,byHarness:{codex:'rule.md'}});
    assert.equal(plan.components[0]!.sha256.length,64);
    assert.equal(plan.components[0]!.support,'native');
    assert.equal(readFileSync(join(component,'LICENSE.txt'),'utf8'),'Synthetic bundle license.\n');
    assert.equal(readFileSync(join(component,'notes.txt'),'utf8'),'Retained companion file.\n');
    assert.equal(readRegistry(home).capabilities.length,0);
    assert.equal(existsSync(join(host,'.codex','AGENTS.md')),false);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('bundle preview rejects bad entrypoint metadata version before preparing a plan',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-bundle-entrypoint-invalid-')));
  try{
    const home=join(root,'registry'),bundle=join(root,'bundle'),component=join(bundle,'rule-package'),host=join(root,'host');
    mkdirSync(component,{recursive:true});mkdirSync(host);writeFileSync(join(component,'rule.md'),'# Synthetic rule\n');
    writeFileSync(join(bundle,'bundle.json'),JSON.stringify({schemaVersion:1,name:'entrypoint-invalid',version:'1.0.0',description:'Synthetic invalid metadata',components:[{id:'rule',kind:'rule',name:'fixture-rule',version:'1.0.0',path:'rule-package',nativeEntrypoints:{version:9,byHarness:{codex:'rule.md'}}}]}));
    assert.throws(()=>previewBundlePlan(bundle,{harness:'codex',scope:'project',homeDir:host,home}),/version 1/);
    assert.equal(existsSync(join(home,'bundles','plans')),false);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('Cursor bundle preserves strict singleton MDC preview with explicit entrypoint metadata',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-cursor-bundle-entrypoint-')));
  try{
    const home=join(root,'registry'),bundle=join(root,'bundle'),component=join(bundle,'rule-package'),host=join(root,'host');
    mkdirSync(component,{recursive:true});mkdirSync(host);
    writeFileSync(join(component,'rule.mdc'),'---\nalwaysApply: true\n---\nUse deterministic fixtures.\n');
    writeFileSync(join(bundle,'bundle.json'),JSON.stringify({schemaVersion:1,name:'cursor-entrypoint',version:'1.0.0',description:'Synthetic Cursor rule',components:[{id:'rule',kind:'rule',name:'cursor-rule',version:'1.0.0',path:'rule-package',nativeEntrypoints:{version:1,byHarness:{cursor:'rule.mdc'}}}]}));
    const plan=previewBundlePlan(bundle,{harness:'cursor',scope:'project',homeDir:host,home});
    assert.equal(plan.valid,true,JSON.stringify(plan.blockers));
    assert.equal(plan.components[0]!.support,'native');
    assert.deepEqual(plan.components[0]!.nativeEntrypoints,{version:1,byHarness:{cursor:'rule.mdc'}});
    assert.equal(readRegistry(home).capabilities.length,0);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('legacy prompt and shell command bundles still require one native definition file',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-command-singleton-')));
  try{
    const unblocked:string[]=[];
    for(const kind of ['prompt-command','shell-command'] as const){
      const home=join(root,`registry-${kind}`),bundle=join(root,`bundle-${kind}`),component=join(bundle,'command-package'),host=join(root,`host-${kind}`);
      mkdirSync(component,{recursive:true});mkdirSync(host);
      const first=kind==='shell-command'?'# Command\n\n!`printf safe-fixture`\n':'# Prompt\n\nSynthetic prompt fixture.\n';
      writeFileSync(join(component,'first.md'),first);writeFileSync(join(component,'second.md'),first);
      const registered=importCapability(kind,component,{home,name:'fixture-command'});
      const harness=kind==='prompt-command'?'claude':'opencode';
      try{previewCapabilityWiring(registered.id,harness,host,home,'project');unblocked.push(kind);}catch(error){assert.match(String(error),/one native definition file/);}
      assert.equal(readRegistry(home).capabilities.length,1);
      assert.equal(readRegistry(home).capabilities[0]!.runtimeTrust,'untrusted');
    }
    assert.deepEqual(unblocked,[],'both unchanged command kinds retain the singleton guard');
  }finally{rmSync(root,{recursive:true,force:true});}
});
