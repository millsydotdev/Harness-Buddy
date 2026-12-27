import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { harnessCapabilityMatrix, harnessStatus, runtimeLaunchDescriptor } from './harness.js';
import { writeRegistry } from './store.js';
import { harnessDisplayName } from './tui/model.js';

test('Qwen inventory is not a host handshake, effective MCP setup or supported adapter',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-qwen-status-')));
  try{
    const home=join(root,'home'),project=join(root,'project'),library=join(root,'library');
    mkdirSync(home);mkdirSync(project);
    writeRegistry({version:4,skills:[],capabilities:[],packageVersions:[]},library);
    const skill=join(home,'.qwen/skills/authored');mkdirSync(skill,{recursive:true});
    writeFileSync(join(skill,'SKILL.md'),'---\nname: authored\ndescription: Inert fixture.\n---\n');
    mkdirSync(join(project,'.qwen'));
    const launch=runtimeLaunchDescriptor(undefined,library);
    const cfg=join(project,'.qwen/settings.json'),bytes=JSON.stringify({mcpServers:{'harness-buddy':{command:launch.node,args:[launch.entryPoint,'mcp','serve'],env:launch.env}}});
    writeFileSync(cfg,bytes);
    const global=harnessStatus(home,null,library).find(row=>row.id==='qwen')!;
    const selected=harnessStatus(home,project,library).find(row=>row.id==='qwen')!;
    assert.equal(global.mcpDeclarationCandidate,false);assert.equal(selected.mcpDeclarationCandidate,true);
    for(const row of [global,selected]){
      assert.equal(row.nativeResourcesPresent,true);assert.equal(row.connected,null);assert.equal(row.mcpConfigured,null);
      assert.equal(row.verified,false);assert.equal(row.hostHandshake,'not-observed');
      assert.equal(harnessDisplayName(row.id),'Qwen Code');
    }
    assert.equal(readFileSync(cfg,'utf8'),bytes);
    const matrix=harnessCapabilityMatrix(home,project,library,true).harnesses.find(row=>row.id==='qwen')!;
    assert.equal(matrix.declaredSupport,'unsupported');assert.equal(matrix.verificationStatus,'inventory-only');
    assert.equal(matrix.mcpDeclarationCandidate,true);assert.equal(matrix.mcpConfigured,null);
    assert.equal((matrix.capabilities as Record<string,string>).skill,'unsupported');
    assert.equal((matrix.capabilities as Record<string,string>).mcp,'unsupported');
  }finally{rmSync(root,{recursive:true,force:true});}
});
