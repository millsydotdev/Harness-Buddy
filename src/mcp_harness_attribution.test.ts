import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
function exerciseStdio(home:string,clientName?:string){
  writeRegistry({version:4,skills:[],capabilities:[],packageVersions:[]},home);
  const requests=[
    {jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',...(clientName?{clientInfo:{name:clientName,version:'0.0-fixture'}}:{})}},
    {jsonrpc:'2.0',method:'notifications/initialized'},
    call(2,false),call(3,true)
  ];
  const child=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning','dist/cli.js','mcp','serve'],{
    encoding:'utf8',input:requests.map(x=>JSON.stringify(x)).join('\n')+'\n',
    env:{...process.env,HARNESS_BUDDY_HOME:home},timeout:15_000});
  assert.equal(child.error,undefined,`Actual stdio attribution child failed: ${(child.error as NodeJS.ErrnoException|undefined)?.code??'unknown'}`);
  assert.equal(child.signal,null,'Actual stdio attribution child was terminated');
  assert.equal(child.status,0,'Actual stdio attribution child returned nonzero status');
  const replies=child.stdout.trim().split('\n').map(line=>JSON.parse(line) as Reply);
  const ordinary=parsed(replies.find(x=>x.id===2)!);
  const required=parsed(replies.find(x=>x.id===3)!);
  assert.equal(required.resolutionStatus,'required-unavailable');
  assert.equal(required.requirements?.[0]?.status,'required-unavailable');
  return [ordinary.harness,required.harness];
}
test('generic stdio resolution never invents Codex; known declared host metadata remains attributed',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-mcp-attribution-')));
  try{
    assert.deepEqual(exerciseStdio(join(root,'generic')),['unspecified','unspecified']);
    assert.deepEqual(exerciseStdio(join(root,'unknown'),'unnamed-mcp-client'),['unspecified','unspecified']);
    assert.deepEqual(exerciseStdio(join(root,'claude'),'claude-code'),['claude','claude']);
    // Aider is metadata attribution, not a promise of a native adapter or activation.
    assert.deepEqual(exerciseStdio(join(root,'aider'),'aider'),['aider','aider']);
  }finally{rmSync(root,{recursive:true,force:true});}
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
