import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { approveMemory, exportMemoryStore, listMemoryConsent, proposeMemory, searchMemories, setMemoryConsent, setMemoryEnabled } from './memory.js';
import { createLocalBackup, pruneOrphanStages, restoreLocalBackupToDirectory } from './maintenance.js';
import { getSkill, importSkills, scanSkills, trustSkill, quarantineSkill, approveSkill } from './skills.js';
import { readRegistry, readRegistryReadOnly, writeRegistry, registryRevision, searchIndex, searchTrustedSkills, rebuildIndex } from './store.js';
import { SkillRetrievalService } from './retrieval_service.js';
import { SkillSessions } from './skill_sessions.js';
import { withNativeWriter } from './native_writer.js';
import { importCapability, trustCapability, approveCapabilityActivation } from './capabilities.js';
import { capabilityActivationCurrent } from './native_config.js';

test('isolated verified restore materializes actual memory FTS and pending/disabled/project state, without historical approvals or consent', () => {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-isolated-restore-')));
  try {
    const source=join(root,'source'), packageDir=join(source,'review'), home=join(root,'home'), project=join(root,'project');
    mkdirSync(packageDir,{recursive:true});mkdirSync(project);
    writeFileSync(join(packageDir,'SKILL.md'),'---\nname: review\ndescription: Authored review package.\n---\n\nReview authored fixtures.\n');
    const skill=importSkills(scanSkills(source,[{path:source,harness:'fixture'}]),home).skills[0]!;
    trustSkill(skill.id,home);approveSkill(skill.id,home);
    const workflowSource=join(root,'workflow');mkdirSync(workflowSource);
    writeFileSync(join(workflowSource,'definition.md'),'Review authored backup fixtures.\n');
    const workflow=importCapability('workflow',workflowSource,{home,name:'backup-approval-fixture'});
    trustCapability(workflow.id,home);
    const approved=approveCapabilityActivation(workflow.id,home,'goose');
    assert.ok(approved.activationPermissionsHash);
    assert.equal(capabilityActivationCurrent(approved,'goose'),true);

    const active=proposeMemory({scope:'user',title:'Verified preference',body:'Verified authored context.',home});
    approveMemory(active,home);
    const disabled=proposeMemory({scope:'user',title:'Disabled preference',body:'Disabled authored context.',home});
    approveMemory(disabled,home);setMemoryEnabled(disabled,false,home);
    const expired=proposeMemory({scope:'user',title:'Expired preference',body:'Expired authored context.',expiresAt:'2000-01-01T00:00:00.000Z',home});
    approveMemory(expired,home);
    const pending=proposeMemory({scope:'project',projectPath:project,title:'Pending proposal',body:'Pending authored context.',home});
    setMemoryConsent({scope:'user',optIn:true,allowedHarnesses:['codex'],home});
    const backed=exportMemoryStore(home);
    const backup=createLocalBackup(home);
    quarantineSkill(skill.id,home); // old trusted snapshot must never undo this.
    const liveRegistry=readFileSync(join(home,'registry.json'));
    const empty=join(root,'empty');mkdirSync(empty);
    assert.throws(()=>restoreLocalBackupToDirectory(backup.id,empty,home),/must not exist/);
    const destination=join(root,'restored');
    const result=restoreLocalBackupToDirectory(backup.id,destination,home);
    assert.equal(result.historicalApprovalsRestored,false);
    assert.equal(result.memoryConsentRestored,false);
    assert.equal(result.sourceApprovalsRestored,false);
    assert.equal(result.memories,3);assert.equal(result.proposals,1);
    assert.ok(existsSync(join(destination,'memory.sqlite')));
    const actual=exportMemoryStore(destination);
    assert.deepEqual(actual,backed);
    assert.equal(actual.proposals[0]?.id,pending);
    assert.ok(actual.memories.some(row=>row.id===disabled && row.enabled===false));
    assert.deepEqual(searchMemories('Verified',{home:destination}).map(row=>row.id),[active]);
    assert.deepEqual(searchMemories('Verified',{home:destination,requireConsent:true,harness:'codex'}),[]);
    assert.deepEqual(searchMemories('Disabled',{home:destination}),[]);
    assert.deepEqual(searchMemories('Expired',{home:destination}),[]);
    assert.ok(actual.memories.some(row=>row.id===expired && row.expiresAt==='2000-01-01T00:00:00.000Z'));
    assert.deepEqual(searchMemories('Pending',{home:destination,projectPath:project}),[]);
    assert.deepEqual(listMemoryConsent(destination),[]);
    const recovered=readRegistry(destination).skills[0]!;
    assert.equal(recovered.id,skill.id);assert.equal(recovered.sha256,skill.sha256);
    assert.equal(recovered.runtimeTrust,'untrusted');
    const recoveredWorkflow=readRegistry(destination).capabilities.find(row=>row.id===workflow.id)!;
    assert.equal(recoveredWorkflow.sha256,workflow.sha256);
    assert.equal(recoveredWorkflow.runtimeTrust,'untrusted');
    assert.equal(recoveredWorkflow.trustHash,undefined);
    assert.equal(recoveredWorkflow.activationHash,undefined);
    assert.equal(recoveredWorkflow.activationPermissionsHash,undefined);
    assert.equal(capabilityActivationCurrent(recoveredWorkflow,'goose'),false);

    // Inspect persisted FTS before any lookup can repair a stale signature.
    const index = new DatabaseSync(join(destination,'index.sqlite'),{readOnly:true});
    try {
      assert.equal((index.prepare("SELECT value FROM index_state WHERE key = 'registry_signature'").get() as {value:string}).value,registryRevision(destination));
      assert.equal(Number((index.prepare('SELECT count(*) AS count FROM skill_search').get() as {count:number}).count),1);
    } finally { index.close(); }
    const moduleUrl = new URL('./store.js',import.meta.url).href;
    const restart = spawnSync(process.execPath,['--input-type=module','-e',
      `import {searchIndex,searchTrustedSkills,registryRevision} from ${JSON.stringify(moduleUrl)}; const home=process.argv[1]; console.log(JSON.stringify({all:searchIndex('review',20,home).map(hit=>hit.id),trusted:searchTrustedSkills('review',20,home),signature:registryRevision(home)}));`,
      destination],{encoding:'utf8'});
    assert.equal(restart.status,0,restart.stderr);
    assert.deepEqual(JSON.parse(restart.stdout),{all:[skill.id],trusted:[],signature:registryRevision(destination)});
    assert.ok(searchIndex('review',20,destination).some(row=>row.id===skill.id));
    assert.deepEqual(searchIndex('review',20,destination,true),[]);
    assert.deepEqual(searchTrustedSkills('review',20,destination),[]);
    assert.equal(recovered.trustHash,undefined);assert.equal(recovered.syncApprovalHash,undefined);
    assert.equal(readRegistry(home).skills[0]?.runtimeTrust,'quarantined');
    assert.deepEqual(readFileSync(join(home,'registry.json')),liveRegistry);
    assert.equal(existsSync(join(destination,'memory-snapshot.json')),false);
    assert.throws(()=>restoreLocalBackupToDirectory(backup.id,destination,home),/must not exist/);
    assert.throws(()=>restoreLocalBackupToDirectory(backup.id,root,home),/overlap/);
    const partial=join(root,'partial');mkdirSync(partial);writeFileSync(join(partial,'restore-incomplete.json'),'{}');
    assert.throws(()=>readRegistry(partial),/incomplete isolated restore/i);
    assert.throws(()=>searchMemories('Verified',{home:partial}),/incomplete isolated restore/i);
    assert.throws(()=>proposeMemory({scope:'user',title:'No partial',body:'Must refuse.',home:partial}),/incomplete isolated restore/i);
    const link=join(root,'link');symlinkSync(project,link,'dir');
    assert.throws(()=>restoreLocalBackupToDirectory(backup.id,join(link,'unexpected'),home),/canonical real directory/);
    assert.equal(existsSync(join(project,'unexpected')),false);
    const snapshotFile=join(backup.path,'payload','memory-snapshot.json');writeFileSync(snapshotFile,'{}');
    const failed=join(root,'failed');
    assert.throws(()=>restoreLocalBackupToDirectory(backup.id,failed,home),/Backup integrity/);
    assert.equal(existsSync(failed),false);
    assert.deepEqual(readFileSync(join(home,'registry.json')),liveRegistry);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('stage diagnostics never delete a current pre-journal directory or follow a linked stage root',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-stage-authority-')));
  try {
    const home=join(root,'home'),stage=join(home,'transactions','transaction-active');
    mkdirSync(stage,{recursive:true});writeFileSync(join(stage,'owned.txt'),'Current writer bytes.');
    const planned=pruneOrphanStages({home});
    assert.equal(planned.applied,false);assert.deepEqual(planned.orphanDirectories,['transaction-active']);
    assert.throws(()=>pruneOrphanStages({home,apply:true}),/ownership|stage-owner/);
    assert.equal(readFileSync(join(stage,'owned.txt'),'utf8'),'Current writer bytes.');
    const another=join(root,'another'),outside=join(root,'outside');mkdirSync(another);mkdirSync(outside);
    symlinkSync(outside,join(another,'transactions'),'dir');
    assert.throws(()=>pruneOrphanStages({home:another}),/canonical real directory/);
    assert.throws(()=>pruneOrphanStages({home:another,apply:true}),/disabled/);
    assert.ok(existsSync(outside));
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('restore marker blocks cached dependencies and supplied-registry package reads until recovery is complete',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-restore-marker-')));
  try {
    const source=join(root,'source'),home=join(root,'home');
    mkdirSync(source);
    for(let i=0;i<12;i++){
      const name='marker-package-'+String(i).padStart(2,'0'), dir=join(source,name);
      mkdirSync(dir);writeFileSync(join(dir,'SKILL.md'),'---\nname: '+name+'\ndescription: Authored marker fixture.\n---\n\n'+name+'\n');
    }
    const skills=importSkills(scanSkills(source,[{path:source,harness:'fixture'}]),home).skills;
    skills.forEach(skill=>trustSkill(skill.id,home));
    const registry=readRegistry(home), roots=skills.map(skill=>({contentId:skill.id}));
    const sessions=new SkillSessions(), service=new SkillRetrievalService(home,sessions), session=sessions.start().sessionId;
    const dependency=service.resolveDependencies(roots,undefined,0,0,1200);
    const requirements=service.require(session,roots,1200);
    assert.ok(dependency.continuationId);assert.ok(requirements.plan.continuationId);
    const before=readFileSync(join(home,'registry.json'));
    writeFileSync(join(home,'restore-incomplete.json'),'{}',{flag:'wx'});
    const refused=/Incomplete isolated restore/;
    assert.throws(()=>readRegistry(home),refused);
    assert.throws(()=>readRegistryReadOnly(home),refused);
    assert.throws(()=>writeRegistry(registry,home),refused);
    assert.throws(()=>registryRevision(home),refused);
    assert.throws(()=>searchIndex('marker',20,home),refused);
    assert.throws(()=>searchTrustedSkills('marker',20,home),refused);
    assert.throws(()=>rebuildIndex(home),refused);
    assert.throws(()=>getSkill(skills[0]!.id,home,registry),refused);
    assert.throws(()=>service.resolveDependencies([],dependency.continuationId,dependency.nextPackageOffset??0,dependency.nextEdgeOffset??0,1200),refused);
    assert.throws(()=>service.require(session,undefined,1200,requirements.plan.continuationId,requirements.plan.nextPackageOffset??0,requirements.plan.nextEdgeOffset??0),refused);
    assert.throws(()=>service.status(session),refused);
    assert.deepEqual(readFileSync(join(home,'registry.json')),before);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('isolated publication refuses a destination appearing at reservation and retains incomplete marker on actual copy failure',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-restore-publish-fault-')));
  const originalWrite=fs.writeFileSync, originalMkdir=fs.mkdirSync, originalOpen=fs.openSync;
  try {
    const source=join(root,'source'),dir=join(source,'one'),home=join(root,'home');mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'SKILL.md'),'---\nname: one\ndescription: Authored restore fixture.\n---\n\nOne.\n');
    importSkills(scanSkills(source,[{path:source,harness:'fixture'}]),home);
    const backup=createLocalBackup(home), before=readFileSync(join(home,'registry.json'));
    const foreign=join(root,'foreign'), failed=join(root,'failed');
    let collision=0, faults=0;
    fs.mkdirSync=((...args:Parameters<typeof fs.mkdirSync>)=>{
      if(String(args[0])===foreign && collision===0){
        collision++;
        Reflect.apply(originalMkdir,fs,[foreign,{mode:0o700}]);
        Reflect.apply(originalWrite,fs,[join(foreign,'foreign.txt'),'Keep unrelated data.']);
      }
      return Reflect.apply(originalMkdir,fs,args);
    }) as typeof fs.mkdirSync;
    syncBuiltinESMExports();
    assert.throws(()=>restoreLocalBackupToDirectory(backup.id,foreign,home),/EEXIST/);
    assert.equal(collision,1);assert.equal(readFileSync(join(foreign,'foreign.txt'),'utf8'),'Keep unrelated data.');
    fs.mkdirSync=originalMkdir;
    fs.openSync=((...args:Parameters<typeof fs.openSync>)=>{
      if(String(args[0])===join(failed,'registry.json')){
        faults++;throw new Error('Injected registry-last copy refusal');
      }
      return Reflect.apply(originalOpen,fs,args);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    assert.throws(()=>restoreLocalBackupToDirectory(backup.id,failed,home),/Injected registry-last copy refusal/);
    assert.equal(faults,1);assert.ok(existsSync(join(failed,'restore-incomplete.json')));
    assert.equal(existsSync(join(failed,'registry.json')),false);
    assert.throws(()=>readRegistry(failed),/Incomplete isolated restore/);
    assert.throws(()=>registryRevision(failed),/Incomplete isolated restore/);
    assert.deepEqual(readFileSync(join(home,'registry.json')),before);
  } finally { fs.writeFileSync=originalWrite;fs.mkdirSync=originalMkdir;fs.openSync=originalOpen;syncBuiltinESMExports();rmSync(root,{recursive:true,force:true}); }
});

test('oversized sparse or unexpected backup files and oversized manifests refuse before file reads or restore targets',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-restore-size-')));
  const originalOpen=fs.openSync;
  try {
    const source=join(root,'source'),dir=join(source,'one'),home=join(root,'home');mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'SKILL.md'),'---\nname: one\ndescription: Authored restore limit fixture.\n---\n\nOne.\n');
    importSkills(scanSkills(source,[{path:source,harness:'fixture'}]),home);
    const backup=createLocalBackup(home), before=readFileSync(join(home,'registry.json'));
    const unknown=join(backup.path,'payload','unexpected-sparse.bin'), manifest=backup.manifestPath;
    writeFileSync(unknown,'');truncateSync(unknown,2_000_000_001);
    let unexpectedReads=0, manifestReads=0;
    fs.openSync=((...args:Parameters<typeof fs.openSync>)=>{
      if(String(args[0])===unknown){unexpectedReads++;throw new Error('Unexpected sparse file was opened');}
      if(String(args[0])===manifest && fs.lstatSync(manifest).size>64*1024*1024){manifestReads++;throw new Error('Oversized manifest was opened');}
      return Reflect.apply(originalOpen,fs,args);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    // Fixture preparation deliberately uses the captured original open and
    // real fd truncation. All product path opens remain instrumented; a setup
    // truncate must not count as an attempted product read.
    const resizeFixture=(file:string,size:number)=>{
      const fd=originalOpen(file,'r+');
      try{fs.ftruncateSync(fd,size);}finally{fs.closeSync(fd);}
      assert.equal(fs.lstatSync(file).size,size);
    };
    const failed=join(root,'failed');
    assert.throws(()=>restoreLocalBackupToDirectory(backup.id,failed,home),/Backup integrity check failed/);
    assert.equal(unexpectedReads,0);assert.equal(existsSync(failed),false);
    resizeFixture(unknown,1);
    assert.throws(()=>restoreLocalBackupToDirectory(backup.id,failed,home),/file set or size changed/);
    assert.equal(unexpectedReads,0);assert.equal(existsSync(failed),false);
    rmSync(unknown);
    resizeFixture(manifest,64*1024*1024+1);
    assert.throws(()=>restoreLocalBackupToDirectory(backup.id,failed,home),/JSON size or ordinary-file limit/);
    assert.equal(manifestReads,0);assert.equal(existsSync(failed),false);
    assert.deepEqual(readFileSync(join(home,'registry.json')),before);
  } finally {fs.openSync=originalOpen;syncBuiltinESMExports();rmSync(root,{recursive:true,force:true});}
});

test('listed oversized registry and memory JSON refuse before opening payload, and backup source registry is capped',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-restore-json-size-')));
  const originalOpen=fs.openSync;
  try {
    const source=join(root,'source'),dir=join(source,'one'),home=join(root,'home');mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'SKILL.md'),'---\nname: one\ndescription: Authored JSON cap fixture.\n---\n\nOne.\n');
    importSkills(scanSkills(source,[{path:source,harness:'fixture'}]),home);
    const backup=createLocalBackup(home), before=readFileSync(join(home,'registry.json'));
    const manifestBytes=readFileSync(backup.manifestPath);
    const liveRegistry=join(home,'registry.json');
    const registryLimit=16*1024*1024, memoryLimit=256*1024*1024;
    let blockedPath='',readAttempts=0;
    fs.openSync=((...args:Parameters<typeof fs.openSync>)=>{
      if(String(args[0])===blockedPath){readAttempts++;throw new Error('Oversized JSON was opened');}
      return Reflect.apply(originalOpen,fs,args);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    const target=join(root,'failed');
    for(const [name,cap] of [['registry.json',registryLimit],['memory-snapshot.json',memoryLimit]] as const){
      const path=join(backup.path,'payload',name), original=readFileSync(path);
      truncateSync(path,cap+1);
      blockedPath=path;
      // A changed actual size is refused even when the manifest's original,
      // smaller size is untouched, before opening any payload file.
      assert.throws(()=>restoreLocalBackupToDirectory(backup.id,target,home),/per-file JSON size limit/);
      assert.equal(readAttempts,0);assert.equal(existsSync(target),false);
      const manifest=JSON.parse(manifestBytes.toString('utf8')) as {files:{path:string;size:number}[]};
      manifest.files.find(file=>file.path===name)!.size=cap+1;
      writeFileSync(backup.manifestPath,JSON.stringify(manifest));
      blockedPath=path;
      assert.throws(()=>restoreLocalBackupToDirectory(backup.id,target,home),/invalid or oversized manifest/);
      assert.equal(readAttempts,0);assert.equal(existsSync(target),false);
      blockedPath='';writeFileSync(path,original);writeFileSync(backup.manifestPath,manifestBytes);
    }
    truncateSync(liveRegistry,registryLimit+1);blockedPath=liveRegistry;
    assert.throws(()=>createLocalBackup(home),/per-file JSON size limit/);
    assert.equal(readAttempts,0);
    blockedPath='';writeFileSync(liveRegistry,before);
    assert.deepEqual(readFileSync(liveRegistry),before);
    assert.deepEqual(readdirSync(join(home,'backups/snapshots')),[backup.id]);
  } finally {fs.openSync=originalOpen;syncBuiltinESMExports();rmSync(root,{recursive:true,force:true});}
});

test('backup staging refuses linked backups or snapshots root without touching the foreign directory',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-backup-root-links-')));
  try {
    const source=join(root,'source'),dir=join(source,'one'),home=join(root,'home'),foreign=join(root,'foreign');
    mkdirSync(dir,{recursive:true});mkdirSync(foreign);
    writeFileSync(join(dir,'SKILL.md'),'---\nname: one\ndescription: Authored backup root fixture.\n---\n\nOne.\n');
    importSkills(scanSkills(source,[{path:source,harness:'fixture'}]),home);
    const before=readFileSync(join(home,'registry.json')), sentinel=join(foreign,'sentinel');
    writeFileSync(sentinel,'Keep this exact foreign data.');
    symlinkSync(foreign,join(home,'backups'),'dir');
    assert.throws(()=>createLocalBackup(home),/ordinary canonical directory/);
    assert.deepEqual(readdirSync(foreign),['sentinel']);
    rmSync(join(home,'backups'));mkdirSync(join(home,'backups'));
    symlinkSync(foreign,join(home,'backups/snapshots'),'dir');
    assert.throws(()=>createLocalBackup(home),/ordinary canonical directory/);
    assert.deepEqual(readdirSync(foreign),['sentinel']);
    assert.equal(readFileSync(sentinel,'utf8'),'Keep this exact foreign data.');
    assert.deepEqual(readFileSync(join(home,'registry.json')),before);
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('backup honors the shared native writer lease and incomplete restore marker before live reads or staging',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-backup-writer-')));
  try {
    const source=join(root,'source'),dir=join(source,'one'),home=join(root,'home');
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'SKILL.md'),'---\nname: one\ndescription: Authored backup lease fixture.\n---\n\nOne.\n');
    importSkills(scanSkills(source,[{path:source,harness:'fixture'}]),home);
    const registry=readFileSync(join(home,'registry.json')), lock=join(home,'.native-package-writer.lock');
    withNativeWriter(home,undefined,'fixture-held-native-write',()=>{
      const receipt=readFileSync(lock);
      assert.throws(()=>createLocalBackup(home),/Native writer is busy|requires explicit interrupted-operation recovery/);
      assert.equal(existsSync(join(home,'backups')),false);
      assert.deepEqual(readFileSync(lock),receipt);
      assert.deepEqual(readFileSync(join(home,'registry.json')),registry);
    });
    assert.equal(existsSync(lock),false);
    const marker=join(home,'restore-incomplete.json');
    writeFileSync(marker,'{}',{flag:'wx'});
    assert.throws(()=>createLocalBackup(home),/Incomplete isolated restore/);
    assert.equal(existsSync(lock),false);
    assert.equal(existsSync(join(home,'backups')),false);
    rmSync(marker);
    // A real subsequent backup still takes/releases its own lease and retains the registry.
    const backup=createLocalBackup(home);
    assert.ok(existsSync(backup.manifestPath));assert.equal(existsSync(lock),false);
    assert.deepEqual(readFileSync(join(home,'registry.json')),registry);
  } finally {rmSync(root,{recursive:true,force:true});}
});
