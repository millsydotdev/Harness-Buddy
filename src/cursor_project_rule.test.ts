import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { chmodSync,existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { approveCapabilityActivation,capabilitySupportInfo,importCapability,inspectCapability,previewCapabilityWiring,restoreWiring,trustCapability,wireCapability } from './capabilities.js';
import { parseCursorMdcRule,renderCursorMdcRule,verifyNativeConfigHealth } from './native_config.js';
import { applyBundlePlan,previewBundlePlan,rollbackBundle } from './bundles.js';
import { applyCompanionSync,previewCompanionSync,setCompanionProfile } from './companion.js';
import { readRegistry } from './store.js';
import { withNativeWriter } from './native_writer.js';
const plain='Authored review-only fixture.\n';
const native='---\ndescription: "Authored fixture"\nglobs: "src/**/*.ts"\nalwaysApply: false\n---\n'+plain;
test('Cursor project rule literal MDC subset preserves declared activation and rejects foreign metadata',()=>{
  assert.equal(renderCursorMdcRule(native,'marker'),native);
  assert.match(renderCursorMdcRule(plain,'marker'),/alwaysApply: true/);
  const alwaysWithIgnoredFields='---\nalwaysApply: true\nglobs: src/**\ndescription: Ignored by Cursor when alwaysApply is true\n---\n'+plain;
  for(const valid of [native,alwaysWithIgnoredFields,'---\nalwaysApply: false\n---\n'+plain,'---\nalwaysApply: false\ndescription: Relevant fixture\n---\n'+plain])assert.doesNotThrow(()=>parseCursorMdcRule(valid));
  assert.equal(verifyNativeConfigHealth('cursor','rule',[{path:'always.mdc',content:Buffer.from(alwaysWithIgnoredFields)}]).ok,true);
  for(const metadata of ['alwaysApply: true\nalwaysApply: false','alwaysApply: &mode true','alwaysApply: !custom true','alwaysApply: false\napplyTo: "**"','alwaysApply: false\nexcludeAgent: coding-agent','alwaysApply: false\nglobs: [src/**]','alwaysApply: "true"','description: no explicit mode','alwaysApply: false\ndescription: *unknown']){
    const bad='---\n'+metadata+'\n---\n'+plain;
    assert.throws(()=>renderCursorMdcRule(bad,'marker'));
    assert.equal(verifyNativeConfigHealth('cursor','rule',[{path:'marker.mdc',content:Buffer.from(bad)}]).ok,false);
  }
  assert.throws(()=>parseCursorMdcRule('---\nalwaysApply: false\n---\n'));
  assert.throws(()=>parseCursorMdcRule('\uFEFF'+native));
});
test('Cursor project rule safely creates and restores only the exact physical owner',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-cursor-rule-')));
  try{
    const home=join(root,'home'),project=join(root,'project'),src=join(root,'source');mkdirSync(project);mkdirSync(src);
    writeFileSync(join(src,'marker.mdc'),native);
    const cap=importCapability('rule',src,{home,name:'marker'});
    assert.equal(capabilitySupportInfo('rule','cursor','global').support,'preview-only');
    assert.throws(()=>wireCapability(cap.id,'cursor',project,home,'project'),/exact-hash trust/);
    trustCapability(cap.id,home);assert.throws(()=>wireCapability(cap.id,'cursor',project,home,'project'),/current permission-contract/);
    approveCapabilityActivation(cap.id,home,'cursor');
    assert.throws(()=>wireCapability(cap.id,'cursor',project,home,'global'),/not implemented/);
    assert.equal(existsSync(join(project,'.cursor')),false);
    const dir=join(project,'.cursor/rules'),file=join(dir,'marker.mdc');
    assert.equal(previewCapabilityWiring(cap.id,'cursor',project,home,'project').destinations[0]!.path,'marker.mdc');
    if(process.platform!=='win32'){
      const outside=join(root,'outside');mkdirSync(outside);symlinkSync(outside,join(project,'.cursor'),'dir');
      assert.throws(()=>wireCapability(cap.id,'cursor',project,home,'project'));assert.equal(existsSync(join(outside,'rules')),false);rmSync(join(project,'.cursor'));
    }
    mkdirSync(dir,{recursive:true});const owner=join(root,'owner');writeFileSync(owner,native);
    linkSync(owner,file);assert.throws(()=>wireCapability(cap.id,'cursor',project,home,'project'));assert.equal(readFileSync(owner,'utf8'),native);rmSync(file);
    if(process.platform!=='win32'){symlinkSync(owner,file);assert.throws(()=>previewCapabilityWiring(cap.id,'cursor',project,home,'project'));rmSync(file);}
    writeFileSync(file,native);assert.throws(()=>wireCapability(cap.id,'cursor',project,home,'project'),/already exists/);assert.equal(readFileSync(file,'utf8'),native);rmSync(file);
    writeFileSync(join(dir,'foreign.mdc'),'Keep foreign bytes.');
    const other=join(root,'other');mkdirSync(other);
    withNativeWriter(other,dir,'authored-contender',()=>assert.throws(()=>wireCapability(cap.id,'cursor',project,home,'project')));
    const first=wireCapability(cap.id,'cursor',project,home,'project');assert.equal(readFileSync(file,'utf8'),native);
    restoreWiring(first.transaction,home,project);assert.equal(existsSync(file),false);assert.equal(readFileSync(join(dir,'foreign.mdc'),'utf8'),'Keep foreign bytes.');
    const next=wireCapability(cap.id,'cursor',project,home,'project');renameSync(file,file+'.retired');writeFileSync(file,native);
    const retainedBackup=join(home,'backups',`capability-wire-${next.transaction}.json`);
    assert.ok(existsSync(retainedBackup));
    assert.throws(()=>restoreWiring(next.transaction,home,project),process.platform==='win32'?/physical identity changed|Windows native file physical owner\/DACL or bytes changed after publication/i:/physical identity changed/);
    assert.equal(readFileSync(file,'utf8'),native);assert.equal(existsSync(retainedBackup),true,'a refused rollback must retain its recovery receipt');
  }finally{rmSync(root,{recursive:true,force:true});}
});
test('Cursor bundle preflight shares actual MDC namespace and current owner before import',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-cursor-bundle-')));
  try{
    const home=join(root,'home'),project=join(root,'project'),bundle=join(root,'bundle');mkdirSync(project);mkdirSync(bundle);
    for(const id of ['one','two'])mkdirSync(join(bundle,id));
    writeFileSync(join(bundle,'one','rule.md'),plain);writeFileSync(join(bundle,'two','rule.mdc'),native);
    const fixture=(twoName:string)=>{writeFileSync(join(bundle,'bundle.json'),JSON.stringify({schemaVersion:1,name:'cursor-rules',version:'1.0.0',description:'Authored rules',components:[{id:'one',kind:'rule',name:'marker',version:'1.0.0',path:'one'},{id:'two',kind:'rule',name:twoName,version:'1.0.0',path:'two'}]}));return previewBundlePlan(bundle,{harness:'cursor',scope:'project',homeDir:project,home});};
    const collision=fixture('marker');assert.equal(collision.valid,false);assert.ok(collision.blockers.some(issue=>issue.includes('Destination collision')));
    if(process.platform!=='win32'){
      const sourceFile=join(bundle,'one','rule.md');chmodSync(sourceFile,0o700);assert.equal(fixture('second').valid,false);chmodSync(sourceFile,0o600);
      const alias=join(root,'external-rule');writeFileSync(alias,plain);rmSync(sourceFile);linkSync(alias,sourceFile);assert.equal(fixture('second').valid,false);rmSync(sourceFile);writeFileSync(sourceFile,plain);
    }
    const good=fixture('second');assert.equal(good.valid,true);
    const approvals=Object.fromEntries(good.components.filter(item=>item.selected).map(item=>[item.id,item.sha256]));
    const dir=join(project,'.cursor/rules'),file=join(dir,'second.mdc');mkdirSync(dir,{recursive:true});writeFileSync(file,'Foreign bytes.');
    const before=JSON.stringify(readRegistry(home));
    assert.throws(()=>applyBundlePlan(good.planId,{home,homeDir:project,approveComponentHashes:approvals}));
    assert.equal(JSON.stringify(readRegistry(home)),before);assert.equal(readFileSync(file,'utf8'),'Foreign bytes.');assert.equal(existsSync(join(dir,'marker.mdc')),false);rmSync(file);
    const fresh=fixture('second');const tx=applyBundlePlan(fresh.planId,{home,homeDir:project,approveComponentHashes:approvals});
    assert.match(readFileSync(join(dir,'marker.mdc'),'utf8'),/alwaysApply: true/);assert.equal(readFileSync(file,'utf8'),native);
    rollbackBundle(tx.transactionId,{home,homeDir:project});assert.equal(existsSync(file),false);
  }finally{rmSync(root,{recursive:true,force:true});}
});
test('Cursor Companion rejects same destination and stale occupied saved plan before native write',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-cursor-companion-')));
  try{
    const home=join(root,'home'),project=join(root,'project');mkdirSync(project);
    const ids:string[]=[];
    for(const [id,body] of [['one',plain],['two',native]] as const){const dir=join(root,id);mkdirSync(dir);writeFileSync(join(dir,'rule.md'),body);const cap=importCapability('rule',dir,{home,name:'marker'});trustCapability(cap.id,home);approveCapabilityActivation(cap.id,home,'cursor');ids.push(cap.id);}
    setCompanionProfile({scope:'project',projectPath:project,harnesses:['cursor'],nativeProjections:ids,home});
    assert.equal(previewCompanionSync({scope:'project',projectPath:project,home}).valid,false);
    setCompanionProfile({scope:'project',projectPath:project,harnesses:['cursor'],nativeProjections:[ids[0]!],home});
    const plan=previewCompanionSync({scope:'project',projectPath:project,home});assert.equal(plan.valid,true);
    const other=join(root,'unreviewed-project');mkdirSync(other);
    const planFile=join(home,'companion','plans',plan.planId+'.json'),originalPlan=readFileSync(planFile);
    writeFileSync(planFile,JSON.stringify({...plan,targetRoot:other}));
    assert.throws(()=>applyCompanionSync(plan.planId,{home}),/altered Companion sync plan/);assert.equal(existsSync(join(other,'.cursor')),false);
    writeFileSync(planFile,originalPlan);
    const dir=join(project,'.cursor/rules'),file=join(dir,'marker.mdc');mkdirSync(dir,{recursive:true});writeFileSync(file,'Owner bytes.');
    assert.throws(()=>applyCompanionSync(plan.planId,{home}));assert.equal(readFileSync(file,'utf8'),'Owner bytes.');
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('Cursor verified package capture refuses a substituted valid MDC restored before registry recheck',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-cursor-source-capture-')));
  const originalOpen=fs.openSync,originalClose=fs.closeSync,originalReadFile=fs.readFileSync;
  let swappedFd:number|undefined,reads=0,restored=false;
  try{
    const home=join(root,'home'),project=join(root,'project'),source=join(root,'source');mkdirSync(project);mkdirSync(source);
    writeFileSync(join(source,'marker.mdc'),native);
    const cap=importCapability('rule',source,{home,name:'marker'});trustCapability(cap.id,home);approveCapabilityActivation(cap.id,home,'cursor');
    const exact=join(inspectCapability(cap.id,home).path,'marker.mdc');
    const replaceExact=(bytes:string)=>{const fd=originalOpen(exact,'w');try{fs.writeFileSync(fd,bytes);}finally{originalClose(fd);}};
    Object.assign(fs,{
      readFileSync:(...args:Parameters<typeof fs.readFileSync>)=>{
        if(args[0]===exact)throw new Error('Unbounded package read is forbidden in this fixture.');
        return Reflect.apply(originalReadFile,fs,args);
      },
      openSync:(...args:Parameters<typeof fs.openSync>)=>{
        if(args[0]===exact&&++reads===2){replaceExact(native.replace('Authored review-only fixture.','Substituted unapproved fixture.'));swappedFd=Reflect.apply(originalOpen,fs,args);return swappedFd;}
        return Reflect.apply(originalOpen,fs,args);
      },
      closeSync:(fd:number)=>{originalClose(fd);if(fd===swappedFd){swappedFd=undefined;replaceExact(native);restored=true;}}
    });syncBuiltinESMExports();
    assert.throws(()=>wireCapability(cap.id,'cursor',project,home,'project'),/integrity check failed/);
    assert.equal(restored,true);assert.equal(reads,2);assert.equal(existsSync(join(project,'.cursor/rules/marker.mdc')),false);
    Object.assign(fs,{openSync:originalOpen,closeSync:originalClose});syncBuiltinESMExports();
    // Exact verified captured bytes, not a second unbounded file read, drive both preview and publication.
    const tx=wireCapability(cap.id,'cursor',project,home,'project');
    assert.equal(readFileSync(join(project,'.cursor/rules/marker.mdc'),'utf8'),native);
    restoreWiring(tx.transaction,home,project);
  }finally{Object.assign(fs,{openSync:originalOpen,closeSync:originalClose,readFileSync:originalReadFile});syncBuiltinESMExports();rmSync(root,{recursive:true,force:true});}
});

test('Cursor bundle import refuses a same-byte hardlink or directory alias swapped after approved capture, before foreign byte opens',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-cursor-bundle-import-owner-')));
  const originalDir=fs.opendirSync,originalOpen=fs.openSync;
  try{
    const home=join(root,'home'),project=join(root,'project'),bundle=join(root,'bundle'),source=join(bundle,'rule'),file=join(source,'rule.md'),owner=join(root,'owner.md');
    mkdirSync(project);mkdirSync(source,{recursive:true});writeFileSync(file,plain);writeFileSync(owner,plain);
    writeFileSync(join(bundle,'bundle.json'),JSON.stringify({schemaVersion:1,name:'cursor-source-owner',version:'1.0.0',description:'Authored source owner fixture',components:[{id:'rule',kind:'rule',name:'marker',version:'1.0.0',path:'rule'}]}));
    for(const mode of (process.platform==='win32'?['hardlink']:['hardlink','alias'])){
      const plan=previewBundlePlan(bundle,{harness:'cursor',scope:'project',homeDir:project,home});assert.equal(plan.valid,true);
      const before=JSON.stringify(readRegistry(home)),saved=join(root,'saved-'+mode),outside=join(root,'outside');
      if(mode==='alias'){mkdirSync(outside);writeFileSync(join(outside,'rule.md'),plain);}
      let swapped=false,foreignOpens=0;
      try{
        Object.assign(fs,{
          opendirSync:(...args:Parameters<typeof fs.opendirSync>)=>{
            if(args[0]===source&&!swapped){
              if(mode==='hardlink'){renameSync(file,saved);linkSync(owner,file);}
              else {renameSync(source,saved);symlinkSync(outside,source,'dir');}
              swapped=true;
            }
            return Reflect.apply(originalDir,fs,args);
          },
          openSync:(...args:Parameters<typeof fs.openSync>)=>{
            if(swapped&&(args[0]===file||args[0]===join(outside,'rule.md'))){foreignOpens++;throw new Error('Unexpected foreign source open.');}
            return Reflect.apply(originalOpen,fs,args);
          }
        });syncBuiltinESMExports();
        assert.throws(()=>applyBundlePlan(plan.planId,{home,homeDir:project,approveComponentHashes:{rule:plan.components[0]!.sha256}}),/uniquely linked|root changed/);
        assert.equal(swapped,true);assert.equal(foreignOpens,0);
        assert.equal(JSON.stringify(readRegistry(home)),before);assert.equal(existsSync(join(project,'.cursor/rules/marker.mdc')),false);
      }finally{
        Object.assign(fs,{opendirSync:originalDir,openSync:originalOpen});syncBuiltinESMExports();
        if(swapped){if(mode==='hardlink'){rmSync(file);renameSync(saved,file);}else{rmSync(source);renameSync(saved,source);}}
      }
      assert.equal(readFileSync(file,'utf8'),plain);assert.equal(readFileSync(owner,'utf8'),plain);
    }
  }finally{Object.assign(fs,{opendirSync:originalDir,openSync:originalOpen});syncBuiltinESMExports();rmSync(root,{recursive:true,force:true});}
});
