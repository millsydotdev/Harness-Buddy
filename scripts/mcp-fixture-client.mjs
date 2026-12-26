import assert from 'node:assert/strict';
import { spawn,spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { Agent,request as httpRequest } from 'node:http';
import { createConnection } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { startMcpHttpServer } from '../dist/mcp_http.js';
const cli=resolve('dist/cli.js');
const protocol='2025-06-18';
const timeoutMs=30_000;
const safeSocketCode=error=>{
  const code=error?.code;
  return typeof code==='string'&&/^(?:E[A-Z0-9_]{2,30}|ABORT_ERR)$/.test(code)?code:'UNCLASSIFIED';
};
// The authored fixture must reach the actual in-process loopback server,
// never an ambient HTTP(S)_PROXY or Node's startup global fetch dispatcher.
// Retain a dedicated keep-alive agent per real listener, with literal loopback
// socket creation and no redirects/proxy negotiation.
function loopbackClient(port){
  assert.ok(Number.isInteger(port)&&port>0&&port<=65535);
  const agent=new Agent({keepAlive:true,proxyEnv:{}});
  agent.createConnection=()=>createConnection({host:'127.0.0.1',port});
  const send=(options,step)=>new Promise((resolve,reject)=>{
    const body=options.body===undefined?undefined:Buffer.from(options.body,'utf8');
    const headers={...options.headers,...(body===undefined?{}:{'content-length':String(body.length)})};
    const fail=error=>reject(new Error('Loopback MCP '+step+' failed ('+safeSocketCode(error)+').'));
    const req=httpRequest({protocol:'http:',hostname:'127.0.0.1',port,path:'/mcp',method:options.method,headers,agent,signal:options.signal,maxHeaderSize:16384},response=>{
      if(response.socket?.remoteAddress!=='127.0.0.1'||response.socket?.remotePort!==port){response.destroy();fail({code:'ELOOPBACK'});return;}
      const chunks=[];let total=0;
      response.on('data',chunk=>{
        total+=chunk.length;
        if(total>1024*1024){response.destroy();fail({code:'EMSGSIZE'});return;}
        chunks.push(chunk);
      });
      response.once('aborted',()=>fail({code:'ECONNRESET'}));response.once('error',fail);
      response.once('end',()=>{
        if(!response.complete){fail({code:'ECONNRESET'});return;}
        const text=Buffer.concat(chunks).toString('utf8');
        resolve({status:response.statusCode,headers:{get:name=>response.headers[name.toLowerCase()]??null},json:()=>JSON.parse(text)});
      });
    });
    req.once('error',fail);
    req.end(body);
  });
  return {send,close:()=>agent.destroy()};
}
async function bounded(promise,label){
  let timer;
  try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(label+' timed out')),timeoutMs);})]);}
  finally{clearTimeout(timer);}
}
export function fixtureEnv(root,home){
  const env={PATH:dirname(process.execPath),TMPDIR:join(root,'tmp'),TMP:join(root,'tmp'),TEMP:join(root,'tmp'),HOME:root,USERPROFILE:root,APPDATA:join(root,'appdata'),LOCALAPPDATA:join(root,'localappdata'),XDG_CONFIG_HOME:join(root,'config'),XDG_DATA_HOME:join(root,'data'),HARNESS_BUDDY_HOME:home,LANG:'C'};
  if(process.platform==='win32'){
    // The verified native ACL operator requires real Windows system location.
    env.SystemRoot=process.env.SystemRoot;
    env.WINDIR=process.env.WINDIR??process.env.SystemRoot;
    env.PATH+= ';'+join(env.SystemRoot,'System32');
  }
  return env;
}
export function registerFixtureScope(root,home,project){
  const args=project?['registrations','register','project','--path',project,'--apply','--json']:['registrations','register','global','--apply','--json'];
  const child=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning',cli,...args],{cwd:project??root,env:fixtureEnv(root,home),encoding:'utf8',timeout:timeoutMs,killSignal:'SIGKILL',shell:false});
  assert.equal(child.status,0,'Authored fixture local registration failed');assert.equal(child.signal,null);return JSON.parse(child.stdout);
}
export async function stdioClient(root,home,project,mode,launchArgs=[]){
  const child=spawn(process.execPath,['--disable-warning=ExperimentalWarning',cli,'mcp','serve',...(mode==='admin'?['--admin']:[]),...launchArgs],{cwd:project,env:fixtureEnv(root,home),stdio:['pipe','pipe','pipe'],shell:false});
  const exit=once(child,'close');
  // Child exit remains authoritative; a broken input pipe is not a success.
  child.stdin.on('error',()=>{});
  child.stderr.resume(); // No raw fixture output or any bearer value is logged.
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity});
  const replies=lines[Symbol.asyncIterator]();
  let id=0;
  const request=async(method,params={})=>{
    const current=++id;
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:current,method,params})+'\n');
    const step=method==='tools/call'&&typeof params.name==='string'&&/^[a-z][a-z0-9_]{0,63}$/.test(params.name)?method+' '+params.name:method;
    const line=await bounded(replies.next(),'Stdio MCP response '+step);
    assert.equal(line.done,false);
    const reply=JSON.parse(line.value);assert.equal(reply.id,current);assert.equal(reply.error,undefined);
    return reply.result;
  };
  const close=async()=>{
    child.stdin.end();
    try{const [code,signal]=await bounded(exit,'Owned MCP child shutdown');assert.equal(code,0);assert.equal(signal,null);}
    catch(error){child.kill('SIGKILL');await bounded(exit,'Owned MCP child retirement');throw error;}
    finally{lines.close();}
  };
  try{
    assert.equal((await request('initialize',{protocolVersion:protocol})).protocolVersion,protocol);
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
    return {request,close};
  }catch(error){await close();throw error;}
}
export async function httpClient(home,mode,transportOptions={}){
  const server=await startMcpHttpServer({...transportOptions,host:'127.0.0.1',port:0,home,mode});
  const transport=loopbackClient(server.port);
  const auth={authorization:'Bearer '+server.token,'content-type':'application/json'};
  let id=0,sessionHeaders;
  const post=(body,headers=auth)=>transport.send({method:'POST',headers,body:JSON.stringify(body),signal:AbortSignal.timeout(timeoutMs)},body.method==='tools/call'?'tools/call '+body.params.name:body.method);
  const request=async(method,params={})=>{
    const current=++id,res=await post({jsonrpc:'2.0',id:current,method,params},sessionHeaders);
    assert.equal(res.status,200);const reply=await res.json();assert.equal(reply.id,current);assert.equal(reply.error,undefined);return reply.result;
  };
  const close=async()=>{
    try{if(sessionHeaders){const response=await transport.send({method:'DELETE',headers:sessionHeaders,signal:AbortSignal.timeout(timeoutMs)},'DELETE session');assert.equal(response.status,200);assert.equal((await response.json()).closed,true);}}
    finally{transport.close();await bounded(server.close(),'Loopback MCP shutdown');}
  };
  try{
    const unauthorized=await post({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:protocol}},{'content-type':'application/json'});
    assert.equal(unauthorized.status,401);
    assert.equal(unauthorized.headers.get('connection'),'close');
    assert.equal((await unauthorized.json()).error,'Unauthorized: valid Bearer token required.');
    const init=await post({jsonrpc:'2.0',id:++id,method:'initialize',params:{protocolVersion:protocol}});
    assert.equal(init.status,200);const session=init.headers.get('mcp-session-id');assert.ok(session);
    assert.equal((await init.json()).result.protocolVersion,protocol);
    sessionHeaders={...auth,'mcp-session-id':session,'mcp-protocol-version':protocol};
    assert.equal((await post({jsonrpc:'2.0',method:'notifications/initialized'},sessionHeaders)).status,202);
    return {request,close,closeServer:()=>{transport.close();return bounded(server.close(),'Loopback MCP shutdown');}};
  }catch(error){await close();throw error;}
}

export const call=async(client,name,args={})=>client.request('tools/call',{name,arguments:args});
export const textResult=(result)=>{assert.equal(result.isError,false,result.content?.[0]?.text);assert.equal(typeof result.content?.[0]?.text,'string');return result.content[0].text;};
export const jsonResult=async(client,name,args={})=>JSON.parse(textResult(await call(client,name,args)));
