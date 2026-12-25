import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync,existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname,join } from 'node:path';
import { test } from 'node:test';
import { applyReviewedCandidate,previewReviewedCandidate } from './reviewed_candidate_intake.js';
import { loadTrustedCapability } from './capabilities.js';
import { trustedSkill } from './skills.js';
import { readRegistry } from './store.js';
import type { CapabilityKind } from './types.js';

const hash=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
const license='MIT License\nCopyright (c) Fixture Author\nPermission is hereby granted, free of charge, to all recipients.\nTHE SOFTWARE IS PROVIDED "AS IS".\n';
function fixture(root:string,kind:CapabilityKind,options:{pass?:boolean;mode?:'100644'|'100755';file?:string}={}){
  const snapshot=join(root,'source'),home=join(root,'data'),manifest=join(root,'reviewed.json'),reviewReceipt=join(root,'review-receipt.json'),acquisitionReceipt=join(root,'acquisition-receipt.json');
  mkdirSync(home,{recursive:true,mode:0o700});
  const snapshotFileMode=process.platform==='win32'?'0444':'0400';
  const packagePath='samples/example',entryPath=packagePath+'/'+(options.file??(kind==='skill'?'SKILL.md':'example.md'));
  const payload=kind==='skill'?'---\nname: example\ndescription: An authored test skill.\n---\n\nCheck local formatting.\n':'---\ndescription: A local fixture.\n---\n\nCheck local formatting.\n';
  const rows=[{path:entryPath,content:payload,mode:options.mode??'100644'},{path:'LICENSE',content:license,mode:'100644'}];
  const files=rows.map(r=>{
    const b=Buffer.from(r.content),p=join(snapshot,r.path);
    mkdirSync(dirname(p),{recursive:true});writeFileSync(p,b);chmodSync(p,parseInt(snapshotFileMode,8));
    return {path:r.path,mode:r.mode,bytes:b.length,sha256:hash(b),gitBlob:createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex')};
  });
  const repo='example/fixtures',commit='a'.repeat(40),rootTree='b'.repeat(40);
  const reviewBytes=JSON.stringify({items:[{repo,commit,rootTree,kind,entryPath,sha256:files[0]!.sha256,verdict:options.pass===false?'REVIEW':'PASS',eligible:options.pass!==false,license:{spdx:'MIT'},reviewedManifestFiles:files.map(f=>({path:f.path,gitBlob:f.gitBlob,mode:f.mode,size:f.bytes}))}]});
  const acquisitionBytes=JSON.stringify(files.map(f=>({repo,commit,...f})));
  writeFileSync(reviewReceipt,reviewBytes);writeFileSync(acquisitionReceipt,acquisitionBytes);
  const m={schemaVersion:1,repository:repo,repositoryId:123,revision:commit,rootTree,
    packagePath,entryPath,kind,name:'example',snapshotFileMode,files,license:{path:'LICENSE',spdx:'MIT'},review:{verdict:options.pass===false?'REVIEW':'PASS',receiptSha256:hash(reviewBytes),acquisitionSha256:hash(acquisitionBytes)}};
  const bytes=JSON.stringify(m);writeFileSync(manifest,bytes);
  return {snapshot,manifest,manifestSha256:hash(bytes),reviewReceipt,acquisitionReceipt,home,m,entry:join(snapshot,entryPath)};
}
test('reviewed local skill and passive capability use exact existing untrusted importers and no load/activation',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-reviewed-intake-test-')));
  try{
    for(const kind of ['skill','rule','workflow','prompt-command','agent','subagent'] as const){
      const f=fixture(join(root,kind),kind),input={...f,allowDeclarativeAgents:true};
      const initial=previewReviewedCandidate(input);
      assert.equal(initial.plan.registrationEligible,true);
      assert.equal(existsSync(join(f.home,'registry.json')),false);
      assert.throws(()=>applyReviewedCandidate({...input,planId:'0'.repeat(64)}),/explicit exact preview/);
      const result=applyReviewedCandidate({...input,planId:initial.planId});
      assert.equal(result.registered,true);assert.ok('runtimeTrust' in result && 'id' in result);
      assert.equal(result.runtimeTrust,'untrusted');
      const id=result.id;
      const r=readRegistry(f.home);
      if(kind==='skill'){
        assert.equal(r.skills.length,1);assert.equal(r.skills[0]!.sources[0]!.path,initial.plan.sourceUrl);
        assert.throws(()=>trustedSkill(id,f.home),/trust|eligible|runtime/i);
      }else{
        assert.equal(r.capabilities.length,1);assert.equal(r.capabilities[0]!.sources[0]!.path,initial.plan.sourceUrl);
        assert.equal(r.capabilities[0]!.activationHash,undefined);assert.throws(()=>loadTrustedCapability(id,f.home,true),/runtime-trusted/);
      }
      const before=readFileSync(join(f.home,'registry.json'));
      assert.throws(()=>applyReviewedCandidate({...input,planId:initial.planId}),/plan differs/);
      const second=applyReviewedCandidate({...input,planId:previewReviewedCandidate(input).planId});
      assert.equal(second.registered,false);assert.ok('duplicate' in second);assert.equal(second.duplicate,true);
      assert.deepEqual(readFileSync(join(f.home,'registry.json')),before);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});
test('all runtime-bearing kinds and disabled agent declarations remain metadata-only',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-reviewed-intake-test-')));
  try{
    for(const kind of ['tool','mcp','lsp','shell-command','plugin','hook','agent','subagent'] as const){
      const f=fixture(join(root,kind),kind);
      const {plan,planId}=previewReviewedCandidate(f);
      assert.equal(plan.metadataOnly,true);
      const r=applyReviewedCandidate({...f,planId});
      assert.equal(r.registered,false);assert.equal(r.applied,false);
      assert.equal(existsSync(join(f.home,'registry.json')),false);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});
test('wrong manifest pin, incomplete/extra or modified bytes, wrong review, executable, symlink refuse before registry write',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-reviewed-intake-test-')));
  try{
    const a=fixture(join(root,'altered'),'skill');
    const preview=previewReviewedCandidate(a);
    assert.throws(()=>previewReviewedCandidate({...a,manifestSha256:'f'.repeat(64)}),/digest mismatch/);
    chmodSync(a.entry,0o600);writeFileSync(a.entry,'changed');chmodSync(a.entry,parseInt(a.m.snapshotFileMode,8));
    assert.throws(()=>applyReviewedCandidate({...a,planId:preview.planId}),/exact acquisition receipt/);
    assert.equal(existsSync(join(a.home,'registry.json')),false);
    const changedReview=fixture(join(root,'changed-review'),'rule');
    writeFileSync(changedReview.reviewReceipt,'{}');
    assert.throws(()=>previewReviewedCandidate(changedReview),/receipt digest mismatch/);
    const changedAcquisition=fixture(join(root,'changed-acquisition'),'rule');
    writeFileSync(changedAcquisition.acquisitionReceipt,'[]');
    assert.throws(()=>previewReviewedCandidate(changedAcquisition),/receipt digest mismatch/);
    const notice=fixture(join(root,'notice'),'rule');
    writeFileSync(join(notice.snapshot,'NOTICE'),'Not reviewed.');
    assert.throws(()=>previewReviewedCandidate(notice),/ancestor license or notice/);
    const extra=fixture(join(root,'extra'),'rule');
    writeFileSync(join(dirname(extra.entry),'not-reviewed.md'),'extra');
    assert.throws(()=>previewReviewedCandidate(extra),/additional files/);
    const bad=fixture(join(root,'bad'),'workflow',{pass:false});
    assert.throws(()=>previewReviewedCandidate(bad),/non-PASS/);
    const executable=fixture(join(root,'executable'),'skill',{mode:'100755'});
    assert.throws(()=>previewReviewedCandidate(executable),/refuses executable/);
    const absent=fixture(join(root,'absent'),'rule');
    rmSync(absent.entry);
    assert.throws(()=>previewReviewedCandidate(absent),/incomplete/);
    const changedMode=fixture(join(root,'changed-mode'),'rule');
    if(process.platform!=='win32'){chmodSync(changedMode.entry,0o700);assert.throws(()=>previewReviewedCandidate(changedMode),/physical inert mode/);}
    const wrongTarget=fixture(join(root,'wrong-target'),'rule');
    const oldPlan=previewReviewedCandidate(wrongTarget);
    const otherHome=join(root,'other-home');mkdirSync(otherHome);
    assert.throws(()=>applyReviewedCandidate({...wrongTarget,home:otherHome,planId:oldPlan.planId}),/plan differs/);
    assert.equal(existsSync(join(otherHome,'registry.json')),false);
    const pending=fixture(join(root,'pending'),'rule');
    const beforePending=previewReviewedCandidate(pending);
    const journal=join(pending.home,'registry-transaction.json');writeFileSync(journal,'authored pending receipt');
    assert.throws(()=>applyReviewedCandidate({...pending,planId:beforePending.planId}),/pending recovery/);
    assert.equal(readFileSync(journal,'utf8'),'authored pending receipt');
    assert.equal(existsSync(join(pending.home,'registry.json')),false);
    const linked=fixture(join(root,'linked'),'rule');
    const other=join(root,'outside');writeFileSync(other,'outside');
    rmSync(linked.entry);
    try { symlinkSync(other,linked.entry);assert.throws(()=>previewReviewedCandidate(linked),/symlink|special/); }
    catch(error){ if(process.platform!=='win32'||(error as NodeJS.ErrnoException).code!=='EPERM')throw error; }
    for(const f of [extra,bad,executable,absent,linked,changedReview,changedAcquisition,notice])assert.equal(existsSync(join(f.home,'registry.json')),false);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('reviewed/acquired reverse exact file equality refuses vanished resources and ancestor notices',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-reviewed-intake-test-')));
  try{
    for(const path of ['samples/example/support.md','NOTICE']){
      const f=fixture(join(root,path==='NOTICE'?'notice':'support'),'skill');
      const b=Buffer.from('Independently reviewed material omitted from the submitted package.');
      const file={path,gitBlob:createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex'),sha256:hash(b),bytes:b.length,mode:'100644'};
      const review=JSON.parse(readFileSync(f.reviewReceipt,'utf8'));
      const acquired=JSON.parse(readFileSync(f.acquisitionReceipt,'utf8'));
      review.items[0].reviewedManifestFiles.push({path,gitBlob:file.gitBlob,mode:file.mode,size:file.bytes});
      acquired.push({repo:f.m.repository,commit:f.m.revision,...file});
      const reviewBytes=JSON.stringify(review),acquisitionBytes=JSON.stringify(acquired);
      writeFileSync(f.reviewReceipt,reviewBytes);writeFileSync(f.acquisitionReceipt,acquisitionBytes);
      // Both independent receipts attest the extra file, but physical snapshot and
      // candidate manifest omit it. Forward-only checks would incorrectly pass.
      const m={...f.m,review:{...f.m.review,receiptSha256:hash(reviewBytes),acquisitionSha256:hash(acquisitionBytes)}};
      const manifestBytes=JSON.stringify(m);writeFileSync(f.manifest,manifestBytes);
      assert.throws(()=>previewReviewedCandidate({...f,manifestSha256:hash(manifestBytes)}),/complete file set differs/);
      assert.equal(existsSync(join(f.home,'registry.json')),false);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});
test('hardlinked mutable registry and SQLite files or unexpected sidecars are refused without touching alias',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-reviewed-intake-test-')));
  try{
    for(const kind of ['registry.json','registry-lock.sqlite','index.sqlite']){
      const f=fixture(join(root,kind),'rule'),outside=join(root,kind+'.outside');
      writeFileSync(outside,'unchanged external test bytes');
      linkSync(outside,join(f.home,kind));
      assert.throws(()=>previewReviewedCandidate(f),/hardlink alias/);
      assert.equal(readFileSync(outside,'utf8'),'unchanged external test bytes');
    }
    for(const name of ['index.sqlite-wal','index.sqlite-shm','registry-lock.sqlite-journal']){
      const f=fixture(join(root,name),'rule'),sidecar=join(f.home,name);
      const preview=previewReviewedCandidate(f);
      writeFileSync(sidecar,'owned sidecar marker');
      assert.throws(()=>applyReviewedCandidate({...f,planId:preview.planId}),/unexpected SQLite sidecar/);
      assert.equal(readFileSync(sidecar,'utf8'),'owned sidecar marker');
      assert.equal(existsSync(join(f.home,'registry.json')),false);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});
