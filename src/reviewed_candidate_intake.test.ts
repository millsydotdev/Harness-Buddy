import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync,existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname,join } from 'node:path';
import { test } from 'node:test';
import { applyReviewedCandidate,previewReviewedCandidate } from './reviewed_candidate_intake.js';
import { approveCapabilityActivation,approveCapabilitySync,capabilityStatus,importCapability,inspectCapability,loadTrustedCapability,previewCapabilityWiring,resolveTrustedCapabilities,trustCapability,wireCapability } from './capabilities.js';
import { resolvePromptCapabilities } from './capability_routing.js';
import { trustedSkill } from './skills.js';
import { readRegistry,writeRegistry } from './store.js';
import { registerPortablePackage } from './remote.js';
import type { CapabilityKind, CapabilityNativeEntrypoints } from './types.js';

const hash=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
const license='MIT License\nCopyright (c) Fixture Author\nPermission is hereby granted, free of charge, to all recipients.\nTHE SOFTWARE IS PROVIDED "AS IS".\n';
function fixture(root:string,kind:CapabilityKind,options:{pass?:boolean;mode?:'100644'|'100755';file?:string;nativeEntrypoints?:CapabilityNativeEntrypoints;reviewedEntrypoints?:CapabilityNativeEntrypoints|null}={}){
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
  const reviewedEntrypoints=options.reviewedEntrypoints===null?undefined:options.reviewedEntrypoints??options.nativeEntrypoints;
  const reviewBytes=JSON.stringify({items:[{repo,commit,rootTree,kind,entryPath,sha256:files[0]!.sha256,verdict:options.pass===false?'REVIEW':'PASS',eligible:options.pass!==false,license:{spdx:'MIT'},...(reviewedEntrypoints?{nativeEntrypoints:reviewedEntrypoints}:{}),reviewedManifestFiles:files.map(f=>({path:f.path,gitBlob:f.gitBlob,mode:f.mode,size:f.bytes}))}]});
  const acquisitionBytes=JSON.stringify(files.map(f=>({repo,commit,...f})));
  writeFileSync(reviewReceipt,reviewBytes);writeFileSync(acquisitionReceipt,acquisitionBytes);
  const m={schemaVersion:1,repository:repo,repositoryId:123,revision:commit,rootTree,
    packagePath,entryPath,kind,name:'example',snapshotFileMode,files,...(options.nativeEntrypoints?{nativeEntrypoints:options.nativeEntrypoints}:{}),license:{path:'LICENSE',spdx:'MIT'},review:{verdict:options.pass===false?'REVIEW':'PASS',receiptSha256:hash(reviewBytes),acquisitionSha256:hash(acquisitionBytes)}};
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
test('reviewed capability intake requires independent receipt binding and registers explicit native map untrusted',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-reviewed-entrypoint-')));
  try{
    const map:CapabilityNativeEntrypoints={version:1,byHarness:{codex:'example.md'}};
    const f=fixture(join(root,'qualified'),'rule',{nativeEntrypoints:map}),input={...f,allowDeclarativeAgents:true};
    const preview=previewReviewedCandidate(input);
    assert.deepEqual(preview.plan.nativeEntrypoints,map);
    assert.equal(existsSync(join(f.home,'registry.json')),false);
    const applied=applyReviewedCandidate({...input,planId:preview.planId});
    assert.equal(applied.registered,true);assert.ok('id' in applied&&'runtimeTrust' in applied);if(!('id' in applied&&'runtimeTrust' in applied))throw new Error('Synthetic reviewed import did not register a capability.');assert.equal(applied.runtimeTrust,'untrusted');
    const record=inspectCapability(applied.id,f.home).capability;
    assert.deepEqual(record.nativeEntrypoints,map);
    assert.equal(record.activationHash,undefined);
    const host=join(root,'host');mkdirSync(host);
    const native=previewCapabilityWiring(record.id,'codex',host,f.home,'project');
    assert.equal(native.health.ok,true);assert.equal(existsSync(join(host,'.codex','AGENTS.md')),false);

    const mismatch=fixture(join(root,'mismatch'),'rule',{nativeEntrypoints:map,reviewedEntrypoints:null});
    assert.throws(()=>previewReviewedCandidate(mismatch),/does not bind the exact native entrypoint metadata/);
    assert.equal(existsSync(join(mismatch.home,'registry.json')),false);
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


function standaloneFixture(root:string,options:{body?:string;reviewVerdict?:string;reviewApplicability?:unknown;parentTree?:string}={}){
  const f=fixture(root,'rule',{file:'example.instructions.md'});
  const body=options.body??'---\napplyTo: "**/*.md"\nexcludeAgent: ["coding-agent"]\n---\nAuthored standalone reference.\n';
  const entryBytes=Buffer.from(body);
  chmodSync(f.entry,0o600);writeFileSync(f.entry,entryBytes);chmodSync(f.entry,parseInt(f.m.snapshotFileMode,8));
  const entry={path:f.m.entryPath,mode:'100644',bytes:entryBytes.length,sha256:hash(entryBytes),gitBlob:createHash('sha1').update('blob '+entryBytes.length+'\0').update(entryBytes).digest('hex')};
  const files=[entry,f.m.files[1]!],parentTree='c'.repeat(40);
  // Move the authored fixture to the explicit standalone source directory.
  const path='instructions/example.instructions.md';
  mkdirSync(join(f.snapshot,'instructions'),{mode:0o700});
  const destination=join(f.snapshot,path);writeFileSync(destination,entryBytes);chmodSync(destination,parseInt(f.m.snapshotFileMode,8));
  rmSync(join(f.snapshot,'samples'),{recursive:true});
  entry.path=path;
  writeFileSync(join(f.snapshot,'instructions','unrelated.instructions.md'),'Unreviewed sibling is never acquired or read.');
  const applicability={format:'copilot-instructions',applyTo:'**/*.md',excludeAgent:['coding-agent'],interpretation:'source-declared-only'};
  const review=JSON.stringify({items:[{repo:f.m.repository,commit:f.m.revision,rootTree:f.m.rootTree,parentTree:options.parentTree??parentTree,sourceScope:'standalone-rule-reference',kind:'rule',entryPath:path,sha256:entry.sha256,verdict:options.reviewVerdict??'PASS-UNTRUSTED-RULE-REFERENCE',eligible:true,registrationEligible:true,runtimeEligible:false,applicability:options.reviewApplicability??applicability,license:{spdx:'MIT'},reviewedManifestFiles:files.map(row=>({path:row.path,gitBlob:row.gitBlob,mode:row.mode,size:row.bytes}))}]});
  const acquired=JSON.stringify(files.map(row=>({repo:f.m.repository,commit:f.m.revision,rootTree:f.m.rootTree,parentTree,...row})));
  writeFileSync(f.reviewReceipt,review);writeFileSync(f.acquisitionReceipt,acquired);
  const manifest={...f.m,schemaVersion:2,sourceScope:'standalone-rule-reference',parentTree,packagePath:'instructions',entryPath:path,files,applicability,review:{verdict:'PASS-UNTRUSTED-RULE-REFERENCE',receiptSha256:hash(review),acquisitionSha256:hash(acquired)}};
  const bytes=JSON.stringify(manifest);writeFileSync(f.manifest,bytes);
  return {...f,manifestSha256:hash(bytes),entry:destination};
}
test('reviewed standalone rule reference admits exact file only, preserves applicability and refuses every runtime route',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-standalone-rule-')));
  try{
    const f=standaloneFixture(root);
    const preview=previewReviewedCandidate(f);
    assert.equal(preview.plan.registrationEligible,true);
    assert.equal(preview.plan.referenceOnly,true);
    assert.equal(preview.plan.runtimeEligible,false);
    assert.equal(preview.plan.nativeWiringEligible,false);
    assert.equal(existsSync(join(f.home,'registry.json')),false);
    const result=applyReviewedCandidate({...f,planId:preview.planId});
    assert.ok(result.registered&&'id' in result);
    const id=result.id;
    const verified=inspectCapability(id,f.home,true);
    assert.equal(verified.capability.runtimeTrust,'untrusted');
    assert.equal(verified.capability.sources[0]?.harness,'reviewed standalone rule reference');
    assert.deepEqual(verified.capability.files.map(file=>file.path).sort(),['LICENSE','REVIEWED-RULE-REFERENCE.json','example.instructions.md']);
    assert.equal(readFileSync(join(verified.path,'example.instructions.md'),'utf8'),readFileSync(f.entry,'utf8'));
    const marker=JSON.parse(readFileSync(join(verified.path,'REVIEWED-RULE-REFERENCE.json'),'utf8'));
    assert.equal(marker.applicability.applyTo,'**/*.md');assert.deepEqual(marker.applicability.excludeAgent,['coding-agent']);assert.equal(marker.applicability.interpretation,'source-declared-only');
    assert.equal(marker.runtimeEligible,false);
    for(const kind of ['rule','workflow','prompt-command'] as const)assert.throws(()=>importCapability(kind,verified.path,{home:f.home,name:'counterfeit'}),/reserved standalone rule marker/i);
    const counterfeit=join(root,'counterfeit');mkdirSync(counterfeit);writeFileSync(join(counterfeit,'REVIEWED-RULE-REFERENCE.json'),'{}');writeFileSync(join(counterfeit,'example.instructions.md'),'Authored counterfeit marker.');
    assert.throws(()=>importCapability('rule',counterfeit,{home:f.home,name:'counterfeit'}),/reserved standalone rule marker/i);
    assert.throws(()=>importCapability('rule',verified.path,{home:f.home,name:verified.capability.name,reviewedSource:{url:verified.capability.sources[0]!.path,manifestSha256:f.manifestSha256},expectedPackageSha256:verified.capability.sha256,expectedRevision:null,refuseRegistryRecovery:true}),/exact reviewed intake admission/);
    const portable={id:'workflow--'+verified.capability.name+'--'+verified.capability.sha256.slice(0,16),kind:'workflow' as const,name:verified.capability.name,description:verified.capability.description,sha256:verified.capability.sha256,files:verified.capability.files,packageFormatVersion:2 as const};
    assert.throws(()=>registerPortablePackage(readRegistry(f.home),portable),/reserved standalone rule/i);
    const altered=readRegistry(f.home);altered.capabilities[0]!.runtimeTrust='trusted';altered.capabilities[0]!.trustHash=altered.capabilities[0]!.sha256;
    const beforeAltered=readFileSync(join(f.home,'registry.json'));
    assert.throws(()=>writeRegistry(altered,f.home),/invalid reserved marker|runtime authority/i);
    assert.deepEqual(readFileSync(join(f.home,'registry.json')),beforeAltered);
    const stripped=readRegistry(f.home);stripped.capabilities[0]!.files=stripped.capabilities[0]!.files.filter(file=>file.path!=='REVIEWED-RULE-REFERENCE.json');stripped.capabilities[0]!.sources[0]!.harness='local import';
    assert.throws(()=>writeRegistry(stripped,f.home),/immutable/);
    assert.deepEqual(readFileSync(join(f.home,'registry.json')),beforeAltered);
    const duplicateReferenceRegistry=readRegistry(f.home);duplicateReferenceRegistry.capabilities.push(structuredClone(duplicateReferenceRegistry.capabilities[0]!));
    assert.throws(()=>writeRegistry(duplicateReferenceRegistry,f.home),/duplicate capability registry id/i);
    assert.deepEqual(readFileSync(join(f.home,'registry.json')),beforeAltered);
    // External corruption cannot be normalized away or silently repaired by a writer.
    writeFileSync(join(f.home,'registry.json'),JSON.stringify(duplicateReferenceRegistry));
    assert.throws(()=>readRegistry(f.home),/duplicate capability registry id/i);
    assert.equal(readFileSync(join(f.home,'registry.json'),'utf8'),JSON.stringify(duplicateReferenceRegistry));
    writeFileSync(join(f.home,'registry.json'),beforeAltered);
    const forged=readRegistry(f.home);forged.capabilities.push({...verified.capability,id:'rule--fake--'+verified.capability.sha256.slice(0,16),name:'fake'});
    assert.throws(()=>writeRegistry(forged,f.home),/duplicate reserved standalone rule marker source path/i);
    assert.deepEqual(readFileSync(join(f.home,'registry.json')),beforeAltered);
    writeFileSync(join(f.home,'registry.json'),JSON.stringify(forged));
    assert.throws(()=>readRegistry(f.home),/duplicate reserved standalone rule marker source path/i);
    assert.equal(readFileSync(join(f.home,'registry.json'),'utf8'),JSON.stringify(forged));
    writeFileSync(join(f.home,'registry.json'),beforeAltered);

    const freshPiHome=join(root,'reference-pi-home');mkdirSync(freshPiHome);
    const before=readFileSync(join(f.home,'registry.json'));
    assert.throws(()=>wireCapability(id,'pi',freshPiHome,f.home),/reference-only/);
    assert.equal(existsSync(join(freshPiHome,'.pi')),false);
    assert.equal(existsSync(join(f.home,'.native-package-writer.lock')),false);
    assert.deepEqual(readFileSync(join(f.home,'registry.json')),before);
    for(const action of [()=>trustCapability(id,f.home),()=>approveCapabilityActivation(id,f.home,'codex'),()=>approveCapabilitySync(id,f.home),()=>previewCapabilityWiring(id,'codex',root,f.home),()=>wireCapability(id,'codex',root,f.home),()=>loadTrustedCapability(id,f.home)]) assert.throws(action,/reference-only/);
    assert.deepEqual(resolveTrustedCapabilities('example',{home:f.home}),[]);
    assert.deepEqual(resolvePromptCapabilities('example',f.home),[]);
    assert.equal(capabilityStatus(readRegistry(f.home))[0]?.targets.codex,'reference-only');
    assert.deepEqual(readFileSync(join(f.home,'registry.json')),before);
    assert.equal(existsSync(join(root,'AGENTS.md')),false);
    const newer=JSON.parse(readFileSync(f.reviewReceipt,'utf8'));
    newer.items[0].inspectionNote='Independent repeat review of the identical authored reference.';
    const reviewBytes=JSON.stringify(newer);writeFileSync(f.reviewReceipt,reviewBytes);
    const newManifest=JSON.parse(readFileSync(f.manifest,'utf8'));
    newManifest.review.receiptSha256=hash(reviewBytes);
    const manifestBytes=JSON.stringify(newManifest);writeFileSync(f.manifest,manifestBytes);
    const reReviewed={...f,manifestSha256:hash(manifestBytes)};
    const again=previewReviewedCandidate(reReviewed);
    assert.notEqual(again.plan.packageSha256,preview.plan.packageSha256);
    const duplicate=applyReviewedCandidate({...reReviewed,planId:again.planId});
    assert.ok('duplicate' in duplicate&&duplicate.duplicate);assert.equal(duplicate.registered,false);
    assert.equal(readRegistry(f.home).capabilities.length,1);
    assert.deepEqual(readFileSync(join(f.home,'registry.json')),before);
    const conflicting=standaloneFixture(join(root,'conflict'),{body:'---\napplyTo: "**/*.md"\nexcludeAgent: ["coding-agent"]\n---\nContradictory bytes at same immutable revision.\n'});
    const sameOwner={...conflicting,home:f.home};
    assert.throws(()=>applyReviewedCandidate({...sameOwner,planId:previewReviewedCandidate(sameOwner).planId}),/immutable source differs/);
    assert.deepEqual(readFileSync(join(f.home,'registry.json')),before);

  }finally{rmSync(root,{recursive:true,force:true});}
});
test('standalone reference refuses existing generic rule with exact source bytes without changing its trust',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-standalone-rule-conflict-')));
  try{
    const f=standaloneFixture(root);
    const source=join(root,'local-rule');mkdirSync(source);
    writeFileSync(join(source,'example.instructions.md'),readFileSync(f.entry));
    const generic=importCapability('rule',source,{home:f.home,name:'existing-rule'});
    trustCapability(generic.id,f.home);
    const before=readFileSync(join(f.home,'registry.json'));
    const duplicate=readRegistry(f.home);duplicate.capabilities.push(structuredClone(duplicate.capabilities[0]!));
    assert.throws(()=>writeRegistry(duplicate,f.home),/duplicate capability registry id/i);
    assert.deepEqual(readFileSync(join(f.home,'registry.json')),before);
    writeFileSync(join(f.home,'registry.json'),JSON.stringify(duplicate));
    assert.throws(()=>readRegistry(f.home),/duplicate capability registry id/i);
    assert.equal(readFileSync(join(f.home,'registry.json'),'utf8'),JSON.stringify(duplicate));
    writeFileSync(join(f.home,'registry.json'),before);
    const plan=previewReviewedCandidate(f);
    assert.throws(()=>applyReviewedCandidate({...f,planId:plan.planId}),/already exists as a generic rule/);
    assert.deepEqual(readFileSync(join(f.home,'registry.json')),before);
    assert.equal(inspectCapability(generic.id,f.home,true).capability.runtimeTrust,'trusted');
  }finally{rmSync(root,{recursive:true,force:true});}
});
test('standalone reference refuses old catalogue-only review, scope substitution and malformed or changed selectors',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-standalone-rule-')));
  try{
    for(const options of [{reviewVerdict:'PASS-CATALOGUE-ONLY'},{parentTree:'d'.repeat(40)},{reviewApplicability:{format:'copilot-instructions',applyTo:'**',interpretation:'source-declared-only'}},{body:'---\napplyTo: "**"\napplyTo: "**/*.md"\n---\nAuthored example.\n'},{body:'---\napplyTo: "**"\n---\nAuthored example.\n'}]){
      const f=standaloneFixture(join(root,String(options.reviewVerdict??options.parentTree??options.body?.length??'scope')),options);
      assert.throws(()=>previewReviewedCandidate(f),/review|approval|applicability|frontmatter/i);
      assert.equal(existsSync(join(f.home,'registry.json')),false);
    }
    const notice=standaloneFixture(join(root,'notice'));
    writeFileSync(join(notice.snapshot,'instructions','NOTICE'),'Authored unreviewed notice.');
    assert.throws(()=>previewReviewedCandidate(notice),/ancestor license or notice/);
    assert.equal(existsSync(join(notice.home,'registry.json')),false);
  }finally{rmSync(root,{recursive:true,force:true});}
});
