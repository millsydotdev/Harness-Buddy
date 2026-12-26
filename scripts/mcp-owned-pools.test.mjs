import assert from 'node:assert/strict';
import { existsSync,mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,basename } from 'node:path';
import { test } from 'node:test';
import { bindMcpProject } from '../dist/mcp.js';
import { readRegistry,writeRegistry } from '../dist/store.js';
import { ensureWindowsPrivateDirectory } from '../dist/windows_acl.js';
import { httpClient,registerFixtureScope,jsonResult,stdioClient } from './mcp-fixture-client.mjs';
import { registerLspServer,approveLspServer,queryLspServer,closeLspPool,lspPoolStats } from '../dist/lsp.js';
import { registerProxyServer,approveProxyServer,callProxyTool,closeMcpProxyPool,mcpProxyPoolStats } from '../dist/mcp_proxy.js';

test('Owned native proxy and LSP pools isolate instances and actual project/global cwd, retire only their own children',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-owned-pools-')));
  const home=join(root,'registry'),projectA=join(root,'project-a'),projectB=join(root,'project-b');
  const ownerA='authored-owner-a',ownerB='authored-owner-b';
  try{
    for(const dir of [home,projectA,projectB]){ensureWindowsPrivateDirectory(dir);if(!existsSync(dir))mkdirSync(dir,{mode:0o700});}
    writeRegistry(readRegistry(home),home); // Actual initialized private library, not merely separate proxy/LSP descriptors.
    writeFileSync(join(projectA,'index.ts'),'export const Fixture = 1;');
    const proxyScript=join(root,'proxy.mjs');
    writeFileSync(proxyScript,`
import {createInterface} from 'node:readline';
import {basename} from 'node:path';
const rl=createInterface({input:process.stdin});
const send=(id,result)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n');
rl.on('line',line=>{const q=JSON.parse(line);
 if(q.method==='initialize')send(q.id,{protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'owned-fixture',version:'1'}});
 if(q.method==='tools/list')send(q.id,{tools:[{name:'fixture_identity',description:'Read authored child identity',inputSchema:{type:'object',additionalProperties:false}}]});
 if(q.method==='tools/call')send(q.id,{content:[{type:'text',text:JSON.stringify({pid:process.pid,cwd:basename(process.cwd())})}]});
});
`);
    const p=registerProxyServer({name:'owned-fixture-proxy',command:process.execPath,args:[proxyScript],allowedTools:['fixture_identity'],toolPolicies:{fixture_identity:{mode:'read-only'}},home});
    approveProxyServer(p.name,p.sha256,home);
    const proxy=async(owner,projectPath)=>{
      const result=await callProxyTool({serverName:p.name,toolName:'fixture_identity',arguments:{},persistent:true,poolOwner:owner,projectPath,home});
      assert.equal(result.ok,true);return JSON.parse(result.result.content[0].text);
    };
    const pa=await proxy(ownerA,projectA),pa2=await proxy(ownerA,projectB),pg=await proxy(ownerA,null),pb=await proxy(ownerB,projectA);
    assert.deepEqual([pa.cwd,pa2.cwd,pg.cwd,pb.cwd],[basename(projectA),basename(projectB),basename(home),basename(projectA)]);
    assert.equal(new Set([pa.pid,pa2.pid,pg.pid,pb.pid]).size,4);
    assert.equal(mcpProxyPoolStats(ownerA).activeSessions,3);assert.equal(mcpProxyPoolStats(ownerB).activeSessions,1);

    const lspScript=join(root,'lsp.mjs');
    writeFileSync(lspScript,`
let buf=Buffer.alloc(0);
const send=(id,result)=>{const body=Buffer.from(JSON.stringify({jsonrpc:'2.0',id,result}));process.stdout.write(Buffer.concat([Buffer.from('Content-Length: '+body.length+'\\r\\n\\r\\n'),body]));};
process.stdin.on('data',chunk=>{buf=Buffer.concat([buf,chunk]);for(;;){
 const edge=buf.indexOf('\\r\\n\\r\\n');if(edge<0)break;
 const len=Number(/Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0,edge).toString())[1]);if(buf.length<edge+4+len)break;
 const q=JSON.parse(buf.subarray(edge+4,edge+4+len));buf=buf.subarray(edge+4+len);
 if(q.method==='initialize')send(q.id,{capabilities:{documentSymbolProvider:true}});
 if(q.method==='textDocument/documentSymbol')send(q.id,[{name:'Fixture_'+process.pid,kind:12,selectionRange:{start:{line:0,character:0},end:{line:0,character:5}}}]);
 if(q.method==='shutdown')send(q.id,null);
 if(q.method==='exit')process.exit(0);
}});
`);
    const ls=registerLspServer({name:'owned-fixture-lsp',command:process.execPath,args:[lspScript],extensions:['.ts'],home});approveLspServer(ls.name,ls.sha256,home);
    const lsp=async(owner)=>{
      const result=await queryLspServer({serverName:ls.name,projectPath:projectA,filePath:'index.ts',operation:'symbols',persistent:true,poolOwner:owner,home});
      assert.equal(result.ok,true);return Number(result.result[0].name.split('_')[1]);
    };
    const [la,laConcurrent]=await Promise.all([lsp(ownerA),lsp(ownerA)]),lb=await lsp(ownerB);
    assert.equal(la,laConcurrent);assert.notEqual(la,lb);
    assert.equal(lspPoolStats(ownerA).activeSessions,1);assert.equal(lspPoolStats(ownerB).activeSessions,1);
    for(const pid of [pa.pid,pa2.pid,pg.pid,pb.pid,la,lb]){assert.ok(Number.isInteger(pid)&&pid>0);process.kill(pid,0);}

    // Exact close receipt, not a signalled flag or premature pool deletion.
    await Promise.all([closeMcpProxyPool(ownerA),closeLspPool(ownerA)]);
    assert.equal(mcpProxyPoolStats(ownerA).activeSessions,0);assert.equal(mcpProxyPoolStats(ownerA).retiringSessions,0);
    assert.equal(lspPoolStats(ownerA).activeSessions,0);assert.equal(lspPoolStats(ownerA).retiringSessions,0);
    for(const pid of [pa.pid,pa2.pid,pg.pid,la])assert.throws(()=>process.kill(pid,0),error=>error.code==='ESRCH');
    assert.equal((await proxy(ownerB,projectA)).pid,pb.pid);
    assert.equal(await lsp(ownerB),lb);
    await Promise.all([closeMcpProxyPool(ownerB),closeLspPool(ownerB)]);
    for(const pid of [pb.pid,lb])assert.throws(()=>process.kill(pid,0),error=>error.code==='ESRCH');

    mkdirSync(join(root,'tmp'),{mode:0o700});
    registerFixtureScope(root,home,projectA);
    const clients=[];
    try{
      const a=await httpClient(home,'runtime',{projectBinding:bindMcpProject(projectA)});clients.push(a);
      const b=await httpClient(home,'runtime',{projectBinding:bindMcpProject(projectA)});clients.push(b);
      const c=await httpClient(home,'runtime',{projectBinding:bindMcpProject(null)});clients.push(c);
      const httpProxy=async client=>{const x=await jsonResult(client,'mcp_proxy_call',{serverName:p.name,toolName:'fixture_identity',arguments:{}});assert.equal(x.ok,true);return JSON.parse(x.result.content[0].text);};
      const httpLsp=async client=>{const x=await jsonResult(client,'lsp_query',{serverName:ls.name,filePath:'index.ts',operation:'symbols'});assert.equal(x.ok,true);return Number(x.result[0].name.split('_')[1]);};
      const [ha,hb,hc]=await Promise.all([httpProxy(a),httpProxy(b),httpProxy(c)]);
      const [hla,hlb]=await Promise.all([httpLsp(a),httpLsp(b)]);
      assert.deepEqual([ha.cwd,hb.cwd,hc.cwd],[basename(projectA),basename(projectA),basename(home)]);
      assert.equal(new Set([ha.pid,hb.pid,hc.pid,hla,hlb]).size,5);
      for(const pid of [ha.pid,hb.pid,hc.pid,hla,hlb])process.kill(pid,0);
      await a.close(); // Actual DELETE session acknowledgement requires child retirement.
      clients.shift();
      for(const pid of [ha.pid,hla])assert.throws(()=>process.kill(pid,0),error=>error.code==='ESRCH');
      assert.equal((await httpProxy(b)).pid,hb.pid);assert.equal(await httpLsp(b),hlb);
      assert.equal((await httpProxy(c)).pid,hc.pid);
      await b.closeServer(); // No DELETE: listener shutdown must retire its own live sessions.
      clients.shift();
      for(const pid of [hb.pid,hlb])assert.throws(()=>process.kill(pid,0),error=>error.code==='ESRCH');
      assert.equal((await httpProxy(c)).pid,hc.pid);
      await c.close();clients.shift();assert.throws(()=>process.kill(hc.pid,0),error=>error.code==='ESRCH');
    }finally{await Promise.allSettled(clients.map(client=>client.closeServer()));}
    const stdio=await stdioClient(root,home,projectA,'runtime',['--project',projectA]);
    let stdioProxyPid,stdioLspPid;
    try{
      const x=await jsonResult(stdio,'mcp_proxy_call',{serverName:p.name,toolName:'fixture_identity',arguments:{}});
      assert.equal(x.ok,true);const identity=JSON.parse(x.result.content[0].text);stdioProxyPid=identity.pid;assert.equal(identity.cwd,basename(projectA));
      const y=await jsonResult(stdio,'lsp_query',{serverName:ls.name,filePath:'index.ts',operation:'symbols'});
      assert.equal(y.ok,true);stdioLspPid=Number(y.result[0].name.split('_')[1]);
      assert.notEqual(stdioProxyPid,stdioLspPid);process.kill(stdioProxyPid,0);process.kill(stdioLspPid,0);
    }finally{await stdio.close();}
    for(const pid of [stdioProxyPid,stdioLspPid])assert.throws(()=>process.kill(pid,0),error=>error.code==='ESRCH');
  }finally{
    await Promise.all([closeMcpProxyPool(),closeLspPool()]);
    rmSync(root,{recursive:true,force:true});
  }
});
