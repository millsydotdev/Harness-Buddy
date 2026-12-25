import assert from 'node:assert/strict';
import { chmodSync,mkdtempSync,mkdirSync,readFileSync,realpathSync,rmSync,statSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { getSkill,importSkills,scanSkills } from './skills.js';

test('read-only acquired skill stages owner-writable copies without altering original bytes or semantic execute bits',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-readonly-import-')));
  try{
    const source=join(root,'readonly-skill'),home=join(root,'data');
    mkdirSync(source);mkdirSync(join(source,'scripts'));
    const manifest=join(source,'SKILL.md'),license=join(source,'LICENSE.txt'),helper=join(source,'scripts','fixture.sh');
    const files=[
      {path:manifest,text:'---\nname: readonly-skill\ndescription: An authored inert fixture.\n---\n\nCheck formatting.\n',mode:process.platform==='win32'?0o444:0o400},
      {path:license,text:'Authored inert license fixture.\n',mode:process.platform==='win32'?0o444:0o400},
      {path:helper,text:'#!/bin/sh\n# Inert test resource, never execute.\n',mode:process.platform==='win32'?0o444:0o500},
    ];
    for(const f of files){writeFileSync(f.path,f.text);chmodSync(f.path,f.mode);}
    const before=files.map(f=>({bytes:readFileSync(f.path),mode:statSync(f.path).mode&0o777}));
    const scan=scanSkills(root,[{path:source,harness:'fixture'}]);
    assert.equal(scan.skills.length,1);assert.equal(scan.skills[0]!.valid,true);
    assert.equal(scan.skills[0]!.files.find(f=>f.path==='scripts/fixture.sh')?.mode,process.platform==='win32'?0:1);
    const receipt=importSkills(scan,home);
    assert.equal(receipt.imported,1);assert.equal(receipt.failed,0);
    const record=receipt.skills[0]!;
    assert.equal(record.runtimeTrust,'untrusted');assert.equal(record.trustHash,undefined);
    const verified=getSkill(record.id,home);
    assert.equal(verified.skill.sha256,scan.skills[0]!.sha256);
    for(let i=0;i<files.length;i++){
      const f=files[i]!,prior=before[i]!;
      assert.deepEqual(readFileSync(f.path),prior.bytes);
      assert.equal(statSync(f.path).mode&0o777,prior.mode,'original inert source mode unchanged');
      const dest=join(verified.path,i===0?'SKILL.md':i===1?'LICENSE.txt':'scripts/fixture.sh');
      assert.deepEqual(readFileSync(dest),prior.bytes);
      assert.equal(statSync(dest).mode&0o200,0o200,'staged file remains owner-writable for durable sync');
      if(process.platform!=='win32')assert.equal(statSync(dest).mode&0o777,i===2?0o700:0o600);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});
