import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtempSync,rmSync,realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { dispatchMcpRequest } from './mcp.js';
import { SkillSessions } from './skill_sessions.js';
import { writeRegistry } from './store.js';

const query='Check a locally requested absent skill';
const call=(id:number,required:boolean)=>({jsonrpc:'2.0',id,method:'tools/call',params:{name:'skill_resolve',
  arguments:{query,...(required?{requiredSkills:['nonexistent-local-fixture']}: {})}}});
type Reply={id?:number;error?:unknown;result?:{isError?:boolean;content?:{text?:string}[]}};
function parsed(reply:Reply,httpDispatch=false){
  assert.equal(reply.error,undefined);assert.ok(reply.result);
  // Stdio emits false explicitly; successful direct HTTP dispatch leaves the
  // optional MCP isError property absent. Neither shape permits an actual error.
  if(httpDispatch)assert.ok(reply.result.isError===undefined||reply.result.isError===false);
  else assert.equal(reply.result.isError,false);
  const body=reply.result.content?.[0]?.text;assert.equal(typeof body,'string');
  return JSON.parse(body!) as {harness:string;resolutionStatus?:string;requirements?:{status:string}[]};
}
// A real response, not process liveness or arbitrary output, advances a
// stage. Keep the original 15-second bound for each awaited response/exit.
const responseDeadlineMs=15_000;
async function within<T>(operation:Promise<T>,stage:string,deadline:number):Promise<T>{
  const remaining=deadline-performance.now();
  if(remaining<=0)throw new Error('Actual stdio attribution '+stage+' deadline expired');
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{
    const result=await Promise.race([operation,new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>reject(new Error('Actual stdio attribution '+stage+' timed out')),Math.ceil(remaining));
    })]);
    assert.ok(performance.now()<=deadline,'Actual stdio attribution '+stage+' completed after deadline');
    return result;
  }finally{clearTimeout(timer);}
}
class AttributionRetirementError extends AggregateError {
  constructor(primary:unknown,retirement:unknown){
    super(primary===undefined?[retirement]:[primary,retirement],
      'Actual stdio attribution child retirement unconfirmed; isolated fixture retained');
  }
}
async function requireAttributionClose<T>(close:Promise<T>,requestTermination:()=>void,primary:unknown,retireMs=responseDeadlineMs):Promise<void>{
  const deadline=performance.now()+retireMs;
  try{requestTermination();}
  catch(error){
    // Even a failed termination call must wait for the actual close receipt.
    try{await within(close,'failed child retirement',deadline);}
    catch(closeError){throw new AttributionRetirementError(primary,new AggregateError([error,closeError],'Termination and close failed'));}
    return;
  }
  try{await within(close,'failed child retirement',deadline);}
  catch(error){throw new AttributionRetirementError(primary,error);}
}
async function exerciseStdio(home:string,clientName?:string){
  writeRegistry({version:4,skills:[],capabilities:[],packageVersions:[]},home);
  const child=spawn(process.execPath,['--disable-warning=ExperimentalWarning','dist/cli.js','mcp','serve'],{
    env:{...process.env,HARNESS_BUDDY_HOME:home},stdio:['pipe','pipe','pipe'],shell:false});
  let childError:NodeJS.ErrnoException|undefined;
  child.on('error',error=>{childError=error;});
  child.stdin.on('error',error=>{childError=error;});
  child.stderr.resume();
  let closed=false;
  const exit=new Promise<{code:number|null;signal:NodeJS.Signals|null}>(resolve=>child.once('close',(code,signal)=>{closed=true;resolve({code,signal});}));
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity});
  const replies=lines[Symbol.asyncIterator]();
  const hardDeadline=performance.now()+4*responseDeadlineMs;
  const nextDeadline=()=>Math.min(hardDeadline,performance.now()+responseDeadlineMs);
  const send=(request:object)=>child.stdin.write(JSON.stringify(request)+'\n');
  async function exactReply(request:object,id:number,stage:string){
    const deadline=nextDeadline();
    send(request);
    const line=await within(replies.next(),stage,deadline);
    assert.equal(childError,undefined,'Actual stdio attribution child/pipe failed');
    assert.equal(line.done,false,'Actual stdio attribution child closed without '+stage);
    assert.ok(Buffer.byteLength(line.value)<=1024*1024,'Oversized attribution response');
    const reply=JSON.parse(line.value) as Reply;
    assert.equal(reply.id,id,'Unexpected/duplicate attribution reply');
    assert.equal(reply.error,undefined);
    return reply;
  }
  let primary:unknown;
  try{
    const initialize=await exactReply({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',
      ...(clientName?{clientInfo:{name:clientName,version:'0.0-fixture'}}:{})}},1,'initialize');
    assert.equal((initialize.result as {protocolVersion?:string}|undefined)?.protocolVersion,'2025-06-18');
    send({jsonrpc:'2.0',method:'notifications/initialized'});
    const ordinary=parsed(await exactReply(call(2,false),2,'ordinary resolution'));
    const required=parsed(await exactReply(call(3,true),3,'required resolution'));
    assert.equal(required.resolutionStatus,'required-unavailable');
    assert.equal(required.requirements?.[0]?.status,'required-unavailable');
    const deadline=nextDeadline();
    child.stdin.end();
    assert.equal((await within(replies.next(),'stdout EOF',deadline)).done,true,'Unexpected extra attribution response');
    const ended=await within(exit,'shutdown',deadline);
    assert.equal(childError,undefined,'Actual stdio attribution child/pipe failed');
    assert.equal(ended.signal,null,'Actual stdio attribution child was terminated');
    assert.equal(ended.code,0,'Actual stdio attribution child returned nonzero status');
    return [ordinary.harness,required.harness];
  }catch(error){primary=error;throw error;}
  finally{
    try{lines.close();}
    finally{
      if(!closed){
        try{await requireAttributionClose(exit,()=>{
          if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
        },primary);}
        catch(error){
          // Retain the private root and expose the failure; detaching these
          // handles after the deadline does not imply proved child retirement.
          child.stdin.destroy();child.stdout.destroy();child.stderr.destroy();child.unref();
          throw error;
        }
      }
    }

  }
}
test('generic stdio resolution never invents Codex; known declared host metadata remains attributed',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-mcp-attribution-')));
  let retained=false;
  try{
    assert.deepEqual(await exerciseStdio(join(root,'generic')),['unspecified','unspecified']);
    assert.deepEqual(await exerciseStdio(join(root,'unknown'),'unnamed-mcp-client'),['unspecified','unspecified']);
    assert.deepEqual(await exerciseStdio(join(root,'claude'),'claude-code'),['claude','claude']);
    // Aider is metadata attribution, not a promise of a native adapter or activation.
    assert.deepEqual(await exerciseStdio(join(root,'aider'),'aider'),['aider','aider']);
  }catch(error){retained=error instanceof AttributionRetirementError;throw error;}
  finally{if(!retained)rmSync(root,{recursive:true,force:true});}
});
test('stdio attribution stage deadline rejects expired or silent evidence',async()=>{
  await assert.rejects(within(Promise.resolve('late'),'expired',performance.now()-1),/deadline expired/);
  await assert.rejects(within(new Promise(()=>{}),'silent',performance.now()+10),/timed out/);
  assert.equal(await within(Promise.resolve('actual evidence'),'immediate',performance.now()+responseDeadlineMs),'actual evidence');
});
test('attribution retirement waits for actual close, preserves primary failure and refuses uncertain cleanup',async()=>{
  const primary=new Error('authored primary failure');
  let closed=false,terminationRequested=false;
  const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',shell:false});
  const close=new Promise<void>(resolve=>child.once('close',()=>{closed=true;resolve();}));
  await requireAttributionClose(close,()=>{terminationRequested=true;child.kill('SIGKILL');},primary);
  assert.equal(terminationRequested,true);assert.equal(closed,true);
  await assert.rejects(requireAttributionClose(new Promise(()=>{}),()=>{},primary,10),error=>{
    assert.ok(error instanceof AttributionRetirementError);
    assert.equal(error.errors[0],primary);
    assert.match(String(error.errors[1]),/retirement timed out/);
    return true;
  });
});
test('HTTP dispatch generic transport sentinel is not a harness and explicit trusted host metadata is preserved',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-http-attribution-')));
  try{
    for(const [provided,expected] of [[undefined,'unspecified'],['mcp-http','unspecified'],['opencode','opencode']] as const){
      const home=join(root,provided??'default');
      writeRegistry({version:4,skills:[],capabilities:[],packageVersions:[]},home);
      const skillSessions=new SkillSessions(Date.now,home);
      const options={home,skillSessions,...(provided?{harness:provided}:{})};
      const ordinary=parsed((await dispatchMcpRequest(call(2,false),options)) as Reply,true);
      const required=parsed((await dispatchMcpRequest(call(3,true),options)) as Reply,true);
      assert.equal(ordinary.harness,expected);assert.equal(required.harness,expected);
      assert.equal(required.resolutionStatus,'required-unavailable');
      assert.equal(required.requirements?.[0]?.status,'required-unavailable');
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});
