import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { harnessCapabilityMatrix, harnessStatus, runtimeLaunchDescriptor } from './harness.js';
import { writeRegistry } from './store.js';
import { harnessDisplayName } from './tui/model.js';
import { getHarnessAdapter, listNativeHarnessAdapters } from './harness_adapters.js';
import { discoverMcpConfigurations } from './mcp_discovery.js';

test('Kiro inventory is not a host handshake, effective MCP setup or supported adapter',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-kiro-status-')));
  try{
    const home=join(root,'home'),project=join(root,'project'),library=join(root,'library');
    mkdirSync(home);mkdirSync(project);
    writeRegistry({version:4,skills:[],capabilities:[],packageVersions:[]},library);
    const skill=join(home,'.kiro/skills/authored');mkdirSync(skill,{recursive:true});
    writeFileSync(join(skill,'SKILL.md'),'---\nname: authored\ndescription: Inert fixture.\n---\n');
    mkdirSync(join(project,'.kiro/settings'),{recursive:true});
    const launch=runtimeLaunchDescriptor(undefined,library);
    const cfg=join(project,'.kiro/settings/mcp.json'),bytes=JSON.stringify({mcpServers:{'harness-buddy':{command:launch.node,args:[launch.entryPoint,'mcp','serve'],env:launch.env}}});
    writeFileSync(cfg,bytes);
    const global=harnessStatus(home,null,library).find(row=>row.id==='kiro')!;
    const selected=harnessStatus(home,project,library).find(row=>row.id==='kiro')!;
    assert.equal(global.mcpDeclarationCandidate,false);assert.equal(selected.mcpDeclarationCandidate,true);
    for(const row of [global,selected]){
      assert.equal(row.nativeResourcesPresent,true);assert.equal(row.connected,null);assert.equal(row.mcpConfigured,null);
      assert.equal(row.verified,false);assert.equal(row.hostHandshake,'not-observed');
      assert.equal(harnessDisplayName(row.id),'Kiro CLI');
    }
    assert.equal(readFileSync(cfg,'utf8'),bytes);
    const matrix=harnessCapabilityMatrix(home,project,library,true).harnesses.find(row=>row.id==='kiro')!;
    assert.equal(matrix.declaredSupport,'unsupported');assert.equal(matrix.verificationStatus,'inventory-only');
    assert.equal(matrix.mcpDeclarationCandidate,true);assert.equal(matrix.mcpConfigured,null);
    assert.equal((matrix.capabilities as Record<string,string>).skill,'unsupported');
    assert.equal((matrix.capabilities as Record<string,string>).mcp,'unsupported');
    assert.equal((matrix.capabilities as Record<string,string>).workflow,'unsupported');
    assert.match(selected.mechanism,/3\.7\.1\+/);
    assert.equal(matrix.minimumVersion,null);
    assert.deepEqual(getHarnessAdapter('kiro'),{id:'kiro',integration:'inventory-only',capabilities:[]});
    assert.equal(listNativeHarnessAdapters().some(row=>row.id==='kiro'),false);
    assert.throws(()=>discoverMcpConfigurations({home,project,harness:'kiro'}),/Unsupported MCP discovery harness/);

  }finally{rmSync(root,{recursive:true,force:true});}
});
