import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request as httpRequest } from 'node:http';
import { approveProxyServer, callProxyTool, discoverProxyTools, listProxyServerMetadata, listProxyServers, registerProxyServer } from './mcp_proxy.js';
import { startMcpHttpServer } from './mcp_http.js';
import { listAuditEvents } from './security_guard.js';

const temp=()=>mkdtempSync(join(tmpdir(),'hb-proxy-security-'));

test('proxy registry revalidates digest, duplicate identities and exact approval, no auto launch',async()=>{
 const home=temp();try{
  assert.throws(()=>registerProxyServer({name:'unsafe',url:'https://user:password@example.com/mcp',home}),/endpoint/i);
  assert.throws(()=>registerProxyServer({name:'unsafe',url:'http://192.168.1.2/mcp',home}),/endpoint/i);
  assert.throws(()=>registerProxyServer({name:'unsafe',url:'https://example.com/mcp?token=secret',home}),/endpoint/i);
  assert.throws(()=>registerProxyServer({name:'unsafe',command:'python',args:['--token=opaque'],home}),/credentials/i);
  assert.throws(()=>registerProxyServer({name:'unsafe',command:'python',args:['--password','tiny'],home}),/credentials/i);
  assert.throws(()=>registerProxyServer({name:'unsafe',url:'https://example.test/mcp',headers:{authorization:'Bearer opaque-short'},home}),/credential/i);
  assert.throws(()=>registerProxyServer({name:'unsafe',url:'https://example.test/mcp',headers:{authorization:'Bearer secret://env/MCP_LOCAL_TOKEN trailing'},home}),/reference/i);
  const refRow=registerProxyServer({name:'reference-fixture',url:'https://example.test/mcp',headers:{authorization:'Bearer secret://env/MCP_LOCAL_TOKEN'},home});
  assert.equal(refRow.headers?.authorization,'Bearer secret://env/MCP_LOCAL_TOKEN');
  const row=registerProxyServer({name:'python-fixture',command:'python',args:['server.py'],allowedTools:['get'],toolPolicies:{get:{mode:'read-only'}},home});
  assert.equal(listProxyServerMetadata(home).find(item=>item.name===row.name)?.status,'configured');
  assert.throws(()=>approveProxyServer(row.name,undefined,home),/digest/i);
  approveProxyServer(row.name,row.sha256,home);
  assert.equal(listProxyServerMetadata(home).find(item=>item.name===row.name)?.status,'approved');
  const path=join(home,'mcp-proxy.json'),raw=JSON.parse(readFileSync(path,'utf8'));
  const edited=raw.servers.find((item:{name:string})=>item.name===row.name);edited.args=['different.py'];writeFileSync(path,JSON.stringify(raw));
  await assert.rejects(callProxyTool({serverName:row.name,toolName:'get',home}),/digest/i);
  edited.args=['server.py'];raw.servers.push(edited);writeFileSync(path,JSON.stringify(raw));
  assert.throws(()=>listProxyServers(home),/duplicate/i);
 }finally{rmSync(home,{recursive:true,force:true});}
});

test('exact HTTP fixture: handshake, no redirects, bounded schema, allowlist/mutation and initialized-only invocation',async()=>{
 const home=temp();let calls=0;let unsafe=false;let redirect=false;let initialized=false;
 const server=createServer((req,res)=>{const parts:Buffer[]=[];req.on('data',(chunk:Buffer)=>parts.push(chunk));req.on('end',()=>{
  const msg=JSON.parse(Buffer.concat(parts).toString('utf8'));
  if(redirect){res.writeHead(302,{location:'http://127.0.0.1:1/'});res.end();return;}
  if(msg.method==='notifications/initialized'){initialized=true;res.writeHead(202);res.end();return;}
  if(msg.method==='initialize'){initialized=false;res.setHeader('content-type','application/json');res.end(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{protocolVersion:'2025-06-18',capabilities:{tools:{}}}}));return;}
  assert.ok(initialized);
  const result=msg.method==='tools/list'?{tools:[{name:'get',description:'Read only data',inputSchema:{type:'object',properties:{table:{type:'string'}},required:['table'],...(unsafe?{examples:[{token:'untrusted opaque data'}]}:{})}}]}:{ok:true,calls:++calls};
  res.setHeader('content-type','application/json');res.end(JSON.stringify({jsonrpc:'2.0',id:msg.id,result}));
 });});
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const port=(server.address() as {port:number}).port;
 try{
  const row=registerProxyServer({name:'fixture',url:`http://127.0.0.1:${port}/mcp`,allowedTools:['get','mutate'],toolPolicies:{get:{mode:'read-only'},mutate:{mode:'mutating'}},home});approveProxyServer(row.name,row.sha256,home);
  const good=await discoverProxyTools({home,serverName:row.name,refresh:true});assert.deepEqual(good.matchedTools[0]?.inputSchema?.required,['table']);assert.equal(listProxyServerMetadata(home)[0]?.status,'tool-discovery-observed');
  await assert.rejects(callProxyTool({home,serverName:row.name,toolName:'unknown'}),/allowlisted/i);
  await assert.rejects(callProxyTool({home,serverName:row.name,toolName:'mutate',mutationDigest:row.sha256,harness:'mcp-http'}),/local CLI/i);assert.equal(calls,0);
  assert.equal((await callProxyTool({home,serverName:row.name,toolName:'get'})).ok,true);assert.equal(calls,1);
  unsafe=true;const bad=await discoverProxyTools({home,serverName:row.name,refresh:true});assert.equal(bad.matchedTools.length,0);assert.equal(bad.errors.length,1);
  redirect=true;await assert.rejects(callProxyTool({home,serverName:row.name,toolName:'get'}),/failed or was refused/i);assert.equal(calls,1);
 }finally{await new Promise<void>(r=>server.close(()=>r()));rmSync(home,{recursive:true,force:true});}
});

test('inbound HTTP requires exact Host/Origin, bearer, initialized session and protocol',async()=>{
 const home=temp(),srv=await startMcpHttpServer({home});
 try{
  const auth={authorization:`Bearer ${srv.token}`,'content-type':'application/json'};
  const send=(method:string,headers:Record<string,string>=auth,id:number|null=1)=>fetch(srv.url,{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',...(id===null?{}:{id}),method,params:{protocolVersion:'2025-06-18'}})});
  assert.equal((await send('initialize',{...auth,origin:'https://evil.example'})).status,403);
  // fetch normalizes forbidden Host overrides; exercise the actual raw wire header.
  const rawHostStatus=await new Promise<number>((resolve,reject)=>{
   const body=JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18'}});
   const req=httpRequest(srv.url,{method:'POST',headers:{...auth,host:'evil.example','content-length':String(Buffer.byteLength(body))}},response=>{response.resume();resolve(response.statusCode??0);});
   req.on('error',reject);req.end(body);
  });assert.equal(rawHostStatus,403);
  assert.equal((await send('initialize',{...auth,authorization:'Bearer wrong'})).status,401);
  assert.equal((await send('tools/list')).status,404);
  const init=await send('initialize');assert.equal(init.status,200);const id=init.headers.get('mcp-session-id');assert.ok(id);
  const headers={...auth,'mcp-session-id':id,'mcp-protocol-version':'2025-06-18'};
  assert.equal((await send('tools/list',headers)).status,409);
  assert.equal((await send('notifications/initialized',headers,null)).status,202);
  assert.equal((await send('tools/list',{...headers,'mcp-protocol-version':'wrong'})).status,400);
  assert.equal((await send('tools/list',headers)).status,200);
 }finally{await srv.close();rmSync(home,{recursive:true,force:true});}
});


// Real product loopback server keeps a bounded stateful session table.
// A separately initialized session must survive 70 proxy operations.
test('stateful product HTTP proxy releases every session without retiring an unrelated session',async()=>{
 const home=temp(),serverHome=temp(),envKey='HB_TEST_SESSION_TOKEN';
 const prior=process.env[envKey];const srv=await startMcpHttpServer({home:serverHome});
 try{
  process.env[envKey]=srv.token;
  const auth={authorization:`Bearer ${srv.token}`,'content-type':'application/json'};
  const send=(method:string,headers:Record<string,string>=auth,id:number|null=1)=>fetch(srv.url,{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',...(id===null?{}:{id}),method,params:{protocolVersion:'2025-06-18'}})});
  const held=await send('initialize');assert.equal(held.status,200);await held.text();
  const sid=held.headers.get('mcp-session-id');assert.ok(sid);
  const heldHeaders={...auth,'mcp-session-id':sid,'mcp-protocol-version':'2025-06-18'};
  assert.equal((await send('notifications/initialized',heldHeaders,null)).status,202);
  const approved=registerProxyServer({name:'product-loopback',url:srv.url,headers:{authorization:`Bearer secret://env/${envKey}`},allowedTools:['product_status'],toolPolicies:{product_status:{mode:'read-only'}},home});
  approveProxyServer(approved.name,approved.sha256,home);
  for(let i=0;i<70;i++){
    const result=await callProxyTool({home,serverName:approved.name,toolName:'product_status',timeoutMs:5000});
    assert.equal(result.ok,true);
    assert.ok(JSON.stringify(result.result).includes('productVersion'));
  }
  const stillHeld=await send('tools/list',heldHeaders);assert.equal(stillHeld.status,200);await stillHeld.text();
  assert.equal((await fetch(srv.url,{method:'DELETE',headers:heldHeaders})).status,200);
 }finally{if(prior===undefined)delete process.env[envKey];else process.env[envKey]=prior;await srv.close();rmSync(home,{recursive:true,force:true});rmSync(serverHome,{recursive:true,force:true});}
});

test('stateful proxy closes original SID on malformed, mismatched and timed-out responses without replay or redirects',async()=>{
 const home=temp();
 const envKey='HB_TEST_CLEANUP_TOKEN',prior=process.env[envKey],token='authored-local-test-token';
 process.env[envKey]=token;
 let initialized=0,tools=0,deletes=0,trapRequests=0;
 let mode:'normal'|'stateless'|'bad-init'|'wrong-notification'|'wrong-result'|'tool-timeout'|'delete-405'|'delete-redirect'|'delete-timeout'='normal';
 const active=new Set<string>();const deletionIds:string[]=[];const wrongIds:string[]=[];
 const trap=createServer((_req,res)=>{trapRequests++;res.end();});
 await new Promise<void>(r=>trap.listen(0,'127.0.0.1',r));
 const trapPort=(trap.address() as {port:number}).port;
 const server=createServer((req,res)=>{
  if(req.url!=='/mcp'||req.headers.authorization!==`Bearer ${token}`){res.writeHead(403);res.end();return;}
  if(req.method==='DELETE'){
   deletes++;const sid=String(req.headers['mcp-session-id']??'');deletionIds.push(sid);
   if(req.headers['mcp-protocol-version']!=='2025-06-18'||!active.has(sid)){res.writeHead(404);res.end();return;}
   if(mode==='delete-405'){res.writeHead(405);res.end();return;}
   if(mode==='delete-redirect'){res.writeHead(302,{location:`http://127.0.0.1:${trapPort}/trap`});res.end();return;}
   if(mode==='delete-timeout')return;
   active.delete(sid);res.writeHead(204);res.end();return;
  }
  const parts:Buffer[]=[];req.on('data',(chunk:Buffer)=>parts.push(chunk));req.on('end',()=>{
   const msg=JSON.parse(Buffer.concat(parts).toString('utf8'));const sid=String(req.headers['mcp-session-id']??'');
   const reply=(result:unknown,returnedSid?:string)=>{res.setHeader('content-type','application/json');if(returnedSid)res.setHeader('mcp-session-id',returnedSid);res.end(JSON.stringify({jsonrpc:'2.0',id:msg.id,result}));};
   if(msg.method==='initialize'){
    const issued=`own-${++initialized}`;
    if(mode!=='stateless')active.add(issued);
    if(mode==='bad-init'){res.setHeader('mcp-session-id',issued);res.setHeader('content-type','application/json');res.end('{broken');return;}
    reply({protocolVersion:'2025-06-18',capabilities:{tools:{}}},mode==='stateless'?undefined:issued);return;
   }
   if(mode!=='stateless'&&(!active.has(sid)||req.headers['mcp-protocol-version']!=='2025-06-18')){res.writeHead(409);res.end();return;}
   if(msg.method==='notifications/initialized'){
    if(mode==='wrong-notification'){wrongIds.push('foreign-notification');res.setHeader('mcp-session-id','foreign-notification');}
    res.writeHead(202);res.end();return;
   }
   if(msg.method==='tools/call'){
    tools++;
    if(mode==='tool-timeout'){res.writeHead(200,{'content-type':'text/event-stream','mcp-session-id':sid});res.write(': waiting\n\n');return;}
    if(mode==='wrong-result')wrongIds.push('foreign-result');
    reply({ok:true},mode==='wrong-result'?'foreign-result':undefined);return;
   }
   res.writeHead(400);res.end();
  });
 });
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const port=(server.address() as {port:number}).port;
 try{
  const row=registerProxyServer({name:'stateful-fixture',url:`http://127.0.0.1:${port}/mcp`,headers:{authorization:`Bearer secret://env/${envKey}`},allowedTools:['get'],toolPolicies:{get:{mode:'read-only'}},home});
  approveProxyServer(row.name,row.sha256,home);
  const call=()=>callProxyTool({home,serverName:row.name,toolName:'get',timeoutMs:1000});
  assert.equal((await call()).ok,true);assert.equal(deletes,1);assert.equal(active.size,0);
  mode='stateless';assert.equal((await call()).ok,true);assert.equal(deletes,1);
  for(const failure of ['bad-init','wrong-notification','wrong-result','tool-timeout'] as const){
   mode=failure;const before:number=tools;const beforeDeletes:number=deletes;
   await assert.rejects(call(),/failed or was refused/i);
   assert.equal(tools-before,failure==='wrong-result'||failure==='tool-timeout'?1:0);
   assert.equal(deletes-beforeDeletes,1);assert.equal(active.size,0);
  }
  for(const refused of ['delete-405','delete-redirect','delete-timeout'] as const){
   mode=refused;const before:number=tools;const beforeDeletes:number=deletes;
   assert.equal((await call()).ok,true);assert.equal(tools-before,1);assert.equal(deletes-beforeDeletes,1);
  }
  assert.equal(trapRequests,0);assert.ok(wrongIds.every(id=>!deletionIds.includes(id)));
  const audits=listAuditEvents({home,limit:50}).filter(row=>row.action==='mcp-proxy-session-cleanup');
  assert.deepEqual(audits.map(row=>row.decision).sort(),['unconfirmed','unconfirmed','unsupported']);
  assert.ok(!JSON.stringify(audits).includes(token));assert.ok(deletionIds.every(id=>id.startsWith('own-')));
 }finally{
  if(prior===undefined)delete process.env[envKey];else process.env[envKey]=prior;
  server.closeAllConnections();trap.closeAllConnections();
  await Promise.all([new Promise<void>(r=>server.close(()=>r())),new Promise<void>(r=>trap.close(()=>r()))]);
  rmSync(home,{recursive:true,force:true});
 }
});
