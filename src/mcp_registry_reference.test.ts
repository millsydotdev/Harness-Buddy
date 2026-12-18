import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { discoverMcpRegistryReferences, previewMcpRegistryReference, saveMcpRegistryReference } from './mcp_registry_reference.js';
import type { HttpsTransport } from './sources.js';

test('official MCP Registry fixture saves only reviewed data and refuses mutable or inactive identities', async () => {
  const dir=mkdtempSync(join(tmpdir(),'hb-mcp-ref-'));
  const before=process.env.HARNESS_BUDDY_TESTING;
  process.env.HARNESS_BUDDY_TESTING='1';
  try {
    // Official v0.1 example envelope with authored package/remote entries.
    const server={name:'io.modelcontextprotocol/filesystem',version:'1.0.2',description:'Filesystem operations server',
      packages:[{registryType:'npm',transport:{type:'stdio'},environmentVariables:[{name:'DB_TOKEN',isRequired:true,isSecret:true,value:'not-for-the-reference'}]}],
      remotes:[{type:'streamable-http',url:'https://unused.invalid/service',headers:[{name:'Authorization',isRequired:true,isSecret:true,value:'not-for-the-reference'}]}]};
    const metadata='io.modelcontextprotocol.registry/official';
    const envelope=()=>({server,_meta:{[metadata]:{status:mode==='inactive'?'deprecated':'active',isLatest:true}}});
    let mode='normal';
    const calls: string[]=[];
    const transport={
      lookup:async()=>[{address:'1.1.1.1',family:4}],
      request:async(url:URL)=>{
        assert.equal(url.origin,'https://registry.modelcontextprotocol.io');
        calls.push(url.pathname);
        if(mode==='redirect')return {status:302,location:'https://unused.invalid'};
        if(url.pathname==='/v0.1/servers'){
          assert.equal(url.searchParams.get('search'),'filesystem');
          return {status:200,bytes:Buffer.from(JSON.stringify({servers:[envelope(),{server, _meta:{[metadata]:{status:'deprecated'}}}],metadata:{nextCursor:'next:test'}}))};
        }
        assert.equal(url.pathname,'/v0.1/servers/io.modelcontextprotocol%2Ffilesystem/versions/1.0.2');
        return {status:200,bytes:Buffer.from(JSON.stringify(mode==='changed'?{...envelope(),server:{...server,description:'Different server metadata'}}:envelope()))};
      },
    } as unknown as HttpsTransport;
    const selection={ name:server.name,version:server.version,transport };
    const path=join(dir,'reference.json');
    assert.deepEqual((await discoverMcpRegistryReferences('filesystem','',transport)).references,[{name:server.name,version:server.version,status:'active'}]);
    await assert.rejects(previewMcpRegistryReference({...selection,version:'latest'}),/exact/);
    const reviewed=await previewMcpRegistryReference(selection);
    assert.ok(!existsSync(path));
    assert.equal(reviewed.reference.remotes[0]?.headers.secret,1);
    assert.equal(reviewed.reference.runtimeReady,false);
    for(const unsafe of ['DB_TOKEN','Authorization','not-for-the-reference','unused.invalid'])assert.ok(!JSON.stringify(reviewed).includes(unsafe));
    mode='changed';
    await assert.rejects(saveMcpRegistryReference({...selection,path,planId:reviewed.planId}),/changed/);
    assert.ok(!existsSync(path));
    mode='inactive';
    await assert.rejects(previewMcpRegistryReference(selection),/inactive/);
    mode='redirect';
    await assert.rejects(previewMcpRegistryReference(selection),/Redirects/);
    mode='normal';
    const saved=await saveMcpRegistryReference({...selection,path,planId:reviewed.planId});
    assert.equal(saved.registered,false);
    assert.deepEqual(JSON.parse(readFileSync(path,'utf8')),reviewed.reference);
    await assert.rejects(saveMcpRegistryReference({...selection,path,planId:reviewed.planId}),/EEXIST/);
    assert.ok(calls.length>0);
  } finally {
    if(before===undefined)delete process.env.HARNESS_BUDDY_TESTING;else process.env.HARNESS_BUDDY_TESTING=before;
    rmSync(dir,{recursive:true,force:true});
  }
});
