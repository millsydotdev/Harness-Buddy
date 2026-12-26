import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAuthoredSkill, setSkillPermission, trustSkill } from '../dist/skills.js';
import { readRegistry } from '../dist/store.js';
import { bindMcpProject } from '../dist/mcp.js';
import { runtimeToolNames, adminToolNames, dynamicToolNames } from '../dist/tool_catalog.js';

import { stdioClient, httpClient, call, textResult, jsonResult,registerFixtureScope } from './mcp-fixture-client.mjs';

test('Actual stdio and authenticated loopback MCP use the same validated dependency and optional receipt contracts',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-mcp-parity-'))),previous=process.cwd();
  try{
    const home=join(root,'registry'),project=join(root,'project');mkdirSync(project);mkdirSync(join(root,'tmp'));
    const draft=createAuthoredSkill('parity-skill','Check fixture parity.','Read the authored fixture only.',home,{'references/fixture.txt':'Exact reference fixture.'});
    assert.equal(draft.runtimeTrust,'untrusted');trustSkill(draft.id,home);setSkillPermission(draft.id,'supportingResources',true,home);
    const logicalId=readRegistry(home).packageVersions.find(row=>row.contentId===draft.id).logicalId;
    registerFixtureScope(root,home,project);registerFixtureScope(root,home,null);
    process.chdir(project);
    for(const start of [()=>stdioClient(root,home,project,'runtime',['--project',project]),()=>httpClient(home,'runtime',{projectBinding:bindMcpProject(project)})]){
      const client=await start();
      try{
        const listed=(await client.request('tools/list')).tools.map(row=>row.name).sort();
        assert.deepEqual(listed,[...runtimeToolNames].sort());
        assert.equal(listed.length,44);assert.equal(adminToolNames.length,53);assert.equal(dynamicToolNames.length,14);
        assert.deepEqual(await client.request('ping'),{});
        const invalid=await call(client,'skill_session_start',{unexpected:true});
        assert.equal(invalid.isError,true);assert.equal(invalid.structuredContent.error.code,'INVALID_ARGUMENTS');
        const blocked=await call(client,'source_install',{sourceId:'source--0000000000000000',candidateId:'fixture--0000000000000000'});
        assert.equal(blocked.isError,true);assert.match(blocked.content[0].text,/runtime mode/);
        const plan=await jsonResult(client,'dependency_resolve',{roots:[{logicalId,contentId:draft.id}]});
        assert.equal(plan.status,'resolved');assert.ok(plan.packages.some(item=>item.contentId===draft.id));
        const optional=await jsonResult(client,'skill_load_v1',{id:draft.id,logicalId});
        assert.equal(optional.id,draft.id);assert.match(optional.instructions,/Read the authored fixture only/);
        assert.equal(textResult(await call(client,'skill_read_resource',{id:draft.id,logicalId,path:'references/fixture.txt'})),'Exact reference fixture.');
        const session=await jsonResult(client,'skill_session_start');
        assert.equal(typeof session.sessionId,'string');
        const required=await jsonResult(client,'skill_session_require',{sessionId:session.sessionId,roots:[{logicalId,contentId:draft.id}]});
        assert.equal(required.plan.status,'resolved');assert.equal(required.requirements.registered,true);
        const pkg=await jsonResult(client,'skill_load_v1',{id:draft.id,logicalId,sessionId:session.sessionId});
        assert.equal(pkg.id,draft.id);
        assert.equal(textResult(await call(client,'skill_read_resource',{id:draft.id,logicalId,path:'references/fixture.txt',sessionId:session.sessionId})),'Exact reference fixture.');
        const receipt=await jsonResult(client,'skill_session_status',{sessionId:session.sessionId,section:'reads',offset:0,limit:1});
        assert.equal(receipt.readCount,2);assert.equal(receipt.allReadsComplete,true);assert.equal(receipt.reads.length,1);
        const page=await jsonResult(client,'skill_session_status',{sessionId:session.sessionId,section:'reads',offset:1,limit:1});
        assert.equal(page.reads.length,1);assert.notEqual(page.reads[0].kind,receipt.reads[0].kind);
        const requirements=await jsonResult(client,'skill_session_status',{sessionId:session.sessionId,section:'requirements',offset:0,limit:1});
        assert.equal(requirements.requirements.state,'complete-closure');
        assert.equal(requirements.requirementsComplete,true);
        assert.equal(requirements.packages.length,1);
        assert.equal(requirements.packages[0].contentId,draft.id);
        assert.deepEqual(await jsonResult(client,'skill_session_close',{sessionId:session.sessionId}),{closed:true});
        const stale=await call(client,'skill_load_v1',{id:draft.id,logicalId,sessionId:session.sessionId});
        assert.equal(stale.isError,true);assert.match(stale.content[0].text,/closed|expired/);
      }finally{await client.close();}
    }
  }finally{process.chdir(previous);rmSync(root,{recursive:true,force:true});}
});
