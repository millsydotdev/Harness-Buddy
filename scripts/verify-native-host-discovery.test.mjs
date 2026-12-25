import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync, rmSync, chmodSync, linkSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseHostManifest,hostTreeIdentity,parseNativeDiscovery,summarizeNativeHostResults } from './verify-native-host-discovery.mjs';

const hostRoot='/tmp/hb-approved-hosts-fixture';
const pin={harness:'goose',version:'1.64.0',root:hostRoot+'/goose-1.64.0',entry:'goose',treeSha256:'a'.repeat(64),entrySha256:'b'.repeat(64)};
test('host qualification requires exact reviewed host/version, canonical explicit directory, no arbitrary argument overrides',{skip:process.platform!=='linux'},()=>{
  assert.deepEqual(parseHostManifest({schemaVersion:1,hostRoot,hosts:[pin]}),{schemaVersion:1,hostRoot,hosts:[pin]});
  for(const candidate of [
    {...pin,version:'latest'},{...pin,harness:'unknown'},{...pin,entry:'../goose'},{...pin,root:'/tmp/x/../y'},
    {...pin,entrySha256:'x'.repeat(64)},{...pin,treeSha256:[pin.treeSha256]},{...pin,args:['run','anything']},{...pin,root:'/'}
  ])assert.throws(()=>parseHostManifest({schemaVersion:1,hostRoot,hosts:[candidate]}),/invalid-or-unreviewed/);
  assert.throws(()=>parseHostManifest({schemaVersion:1,hostRoot,hosts:[pin,pin]}),/invalid-or-unreviewed/);
  for(const root of ['/home/owner/.config','/root/credentials','/usr/lib','/tmp',process.cwd()])assert.throws(()=>parseHostManifest({schemaVersion:1,hostRoot:root,hosts:[{...pin,root:join(root,'goose-1.64.0')}]}),/invalid-host-manifest/);
});
test('native host package inventory is exact, names/modes/bytes are counted, linked files refuse',{skip:process.platform!=='linux'},()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-pin-')));
  try{
    const exe=join(root,'exe');writeFileSync(exe,'authored inert test bytes',{mode:0o700});
    const first=hostTreeIdentity(root,'exe');
    assert.equal(first.files,1);
    assert.deepEqual(first,hostTreeIdentity(root,'exe'));
    writeFileSync(exe,'different inert bytes',{mode:0o700});
    const changed=hostTreeIdentity(root,'exe');assert.notEqual(changed.treeSha256,first.treeSha256);
    chmodSync(exe,0o500);assert.notEqual(hostTreeIdentity(root,'exe').treeSha256,changed.treeSha256);
    const link=join(root,'other');
    linkSync(exe,link);assert.throws(()=>hostTreeIdentity(root,'exe'),/unsafe-host-file/);rmSync(link);
    if(process.platform!=='win32'){symlinkSync(exe,link);assert.throws(()=>hostTreeIdentity(root,'exe'),/unsafe-host-tree-entry/);}
  }finally{rmSync(root,{recursive:true,force:true});}
});
test('native discovery parsing requires exact owner and does not infer rollback from malformed or duplicate rows',()=>{
  const name='hb-native-marker',path='/tmp/fixture/SKILL.md';
  const cases=[
    ['codex',JSON.stringify({data:[{skills:[{name,path,enabled:true}]}]}),JSON.stringify({data:[{skills:[]}]}),'skill'],
    ['gemini','Discovered Agent Skills:\n\n'+name+' [Enabled]\n  Description: Inert\n  Location:    '+path+'\n\n','No skills discovered.\n','skill'],
    ['opencode',JSON.stringify([{name,location:path}]),'[]','skill'],
    ['pi',JSON.stringify({type:'response',command:'get_commands',success:true,data:{commands:[{name:'skill:'+name,source:'skill',sourceInfo:{path}}]}}),JSON.stringify({type:'response',command:'get_commands',success:true,data:{commands:[]}}),'skill'],
    ['goose','Name | Description | Description tokens | Content tokens | Location\n'+name+' | Inert | 2 | 4 | '+path+'\n','Name | Description | Description tokens | Content tokens | Location\n','skill'],
    ['goose',JSON.stringify([{name,path,source:'Local',title:name,description:'Authored inert marker'}]),'[]','recipe']
  ];
  for(const [harness,found,empty,resource] of cases){
    assert.equal(parseNativeDiscovery(harness,found,name,path,resource),true);
    assert.equal(parseNativeDiscovery(harness,empty,name,path,resource),false);
    assert.throws(()=>parseNativeDiscovery(harness,found,name,'/wrong/path',resource),/wrong-or-ambiguous/);
  }
  assert.throws(()=>parseNativeDiscovery('opencode',JSON.stringify([{name,location:path},{name,location:path}]),name,path),/wrong-or-ambiguous/);
  assert.throws(()=>parseNativeDiscovery('gemini','No skills discovered.\n'+name+' [changed-format]\n',name,path),/unparsed-native-fixture-marker/);
  assert.throws(()=>parseNativeDiscovery('goose',JSON.stringify([{name,path,source:'GitHub',title:name,description:'Authored inert marker'}]),name,path,'recipe'),/wrong-or-ambiguous/);
  assert.throws(()=>parseNativeDiscovery('goose',JSON.stringify([{name,path,source:'Local',title:'Wrong title',description:'Authored inert marker'}]),name,path,'recipe'),/native-recipe-metadata-mismatch/);
});

test('native qualification reports scoped successes without promoting known unqualified routes or failed probes',()=>{
  const passed={resource:'skill',status:'passed-scoped-probe',execution:'not-observed'};
  const unqualified={resource:'workflow',status:'not-qualified',execution:'not-observed'};
  const held={resource:'recipe',status:'held',execution:'not-observed'};
  assert.deepEqual(summarizeNativeHostResults([{harness:'claude',receipts:[passed,passed,unqualified]}]),{hosts:1,hostsHeld:0,scopedProbePasses:2,attemptedProbeHolds:0,routesNotQualified:1,outcome:'partial-known-unqualified',productionReadinessNotAssessed:true});
  assert.equal(summarizeNativeHostResults([{harness:'codex',receipts:[passed]}]).outcome,'scoped-probes-passed');
  assert.equal(summarizeNativeHostResults([{harness:'goose',receipts:[passed,held]}]).outcome,'held');
  assert.equal(summarizeNativeHostResults([{harness:'pi',status:'held'}]).outcome,'held');
  assert.equal(summarizeNativeHostResults([{harness:'pi',receipts:[{resource:'unknown'}]}]).outcome,'held');
  assert.equal(summarizeNativeHostResults([]).outcome,'held');
});
