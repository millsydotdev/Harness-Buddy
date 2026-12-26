import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createAuthoredSkill, trustSkill, setSkillPermission } from '../dist/skills.js';
import { readRegistry } from '../dist/store.js';
import { importCapability, trustCapability } from '../dist/capabilities.js';
import { addContext } from '../dist/context.js';
import { addTask, setTaskGatePolicy } from '../dist/tasks.js';
import { createGoal, saveCheckpoint } from '../dist/goals.js';
import { setMemoryConsent, proposeMemory, approveMemory } from '../dist/memory.js';
import { upsertCollection } from '../dist/collections_lint.js';
import { createWorkspaceGroup } from '../dist/workspaces.js';
import { recordAuditEvent } from '../dist/security_guard.js';
import { registerTool, approveTool } from '../dist/tool_runner.js';
import { registerProxyServer, approveProxyServer } from '../dist/mcp_proxy.js';
import { registerLspServer, approveLspServer } from '../dist/lsp.js';
import { approveSource } from '../dist/approved_sources.js';
import { closeOwnedMcpPools,bindMcpProject } from '../dist/mcp.js';
import { runtimeToolNames, adminToolNames, dynamicToolNames } from '../dist/tool_catalog.js';
import { stdioClient, httpClient, fixtureEnv, call, textResult, jsonResult } from './mcp-fixture-client.mjs';

const cli=resolve('dist/cli.js');
async function matrixStage(label,client,body){
  let primary;
  try{return await body();}
  catch(error){primary=error;throw new Error(label+': '+(error instanceof Error?error.message:'Unknown failure'));}
  finally{
    try{await client.close();}catch(error){if(!primary)throw new Error(label+' cleanup: '+(error instanceof Error?error.message:'Unknown failure'));}
  }
}
const adminOnly=adminToolNames.filter(name=>!runtimeToolNames.includes(name));
function localCli(root,home,cwd,args){
  const child=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning',cli,...args],{cwd,env:fixtureEnv(root,home),encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',shell:false});
  assert.equal(child.status,0,'Authored fixture local approval/registration failed: '+args[0]);
  assert.equal(child.signal,null);return JSON.parse(child.stdout);
}
function nativeFixtures(root,home){
  const helper=join(root,'read-fixture.mjs');
  writeFileSync(helper,"import {readFileSync} from 'node:fs';console.log(readFileSync(process.argv[2],'utf8'));\n");
  const tool=registerTool({name:'fixture-reader',command:process.execPath,baseArgs:[helper],allowFileArgs:true,maxExtraArgs:1,home});
  assert.equal(tool.approved,false);approveTool(tool.name,tool.sha256,home);
  const proxy=join(root,'fixture-mcp.mjs');
  writeFileSync(proxy,`
import {createInterface} from 'node:readline';
const rl=createInterface({input:process.stdin});
const send=(id,result)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n');
rl.on('line',line=>{const q=JSON.parse(line);
 if(q.method==='initialize')send(q.id,{protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'authored-fixture',version:'1'}});
 if(q.method==='tools/list')send(q.id,{tools:[{name:'fixture_echo',description:'Read only authored fixture echo',inputSchema:{type:'object',properties:{word:{type:'string'}},required:['word'],additionalProperties:false}},{name:'fixture_private',description:'Not allowlisted',inputSchema:{type:'object'}}]});
 if(q.method==='tools/call'&&q.params.name==='fixture_echo')send(q.id,{content:[{type:'text',text:'Echo '+q.params.arguments.word}]});
 if(q.method==='tools/call'&&q.params.name!=='fixture_echo')process.exit(79);
});
`);
  const proxyRecord=registerProxyServer({name:'fixture-proxy',command:process.execPath,args:[proxy],allowedTools:['fixture_echo'],toolPolicies:{fixture_echo:{mode:'read-only'}},home});
  assert.equal(proxyRecord.approved,false);approveProxyServer(proxyRecord.name,proxyRecord.sha256,home);
  const lsp=join(root,'fixture-lsp.mjs');
  writeFileSync(lsp,`
let buf=Buffer.alloc(0),text='';
const send=(id,result)=>{const body=Buffer.from(JSON.stringify({jsonrpc:'2.0',id,result}));process.stdout.write(Buffer.concat([Buffer.from('Content-Length: '+body.length+'\\r\\n\\r\\n'),body]));};
process.stdin.on('data',chunk=>{buf=Buffer.concat([buf,chunk]);for(;;){
 const edge=buf.indexOf('\\r\\n\\r\\n');if(edge<0)break;
 const len=Number(/Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0,edge).toString())[1]);if(buf.length<edge+4+len)break;
 const q=JSON.parse(buf.subarray(edge+4,edge+4+len));buf=buf.subarray(edge+4+len);
 if(q.method==='initialize')send(q.id,{capabilities:{documentSymbolProvider:true}});
 if(q.method==='textDocument/didOpen')text=q.params.textDocument.text;
 if(q.method==='textDocument/didChange')text=q.params.contentChanges[0].text;
 if(q.method==='textDocument/documentSymbol'){const name=/export const (\\w+)/.exec(text)?.[1];send(q.id,name?[{name,kind:12,selectionRange:{start:{line:0,character:0},end:{line:0,character:11}}}]:[]);}
 if(q.method==='shutdown')send(q.id,null);
 if(q.method==='exit')process.exit(0);
}});
`);
  const lspRecord=registerLspServer({name:'fixture-lsp',command:process.execPath,args:[lsp],extensions:['.ts'],home});
  assert.equal(lspRecord.approved,false);approveLspServer(lspRecord.name,lspRecord.sha256,home);
}
function fixture(root){
  const home=join(root,'registry'),a=join(root,'project-a'),b=join(root,'project-b');
  for(const path of [a,b])mkdirSync(path);
  const skill=createAuthoredSkill('matrix-fixture','Matrix fixture verification','Read the authored matrix fixture.',home,{'references/check.txt':'Exact matrix resource.'});
  trustSkill(skill.id,home);setSkillPermission(skill.id,'supportingResources',true,home);
  const logicalId=readRegistry(home).packageVersions.find(row=>row.contentId===skill.id).logicalId;
  const ruleDir=join(root,'rule');mkdirSync(ruleDir);writeFileSync(join(ruleDir,'rule.md'),'# Matrix fixture rule\n\nCheck the fixture owner.\n');
  const rule=importCapability('rule',ruleDir,{name:'matrix-fixture-rule',home});trustCapability(rule.id,home);
  upsertCollection({name:'matrix-fixtures',description:'Matrix fixture skills',itemIds:[skill.id],home});
  addContext({scope:'global',kind:'convention',title:'Matrix Global Context',body:'Shared authored convention.',pinned:true,home});
  setMemoryConsent({scope:'user',optIn:true,home});approveMemory(proposeMemory({scope:'user',title:'Matrix Global Memory',body:'Shared authored memory.',home}),home);
  for(const [project,label] of [[a,'Alpha'],[b,'Beta']]){
    writeFileSync(join(project,'index.ts'),'export const '+label+'Symbol = 1;\n');
    writeFileSync(join(project,'owned.txt'),'Owned '+label+' fixture.');
    addContext({scope:'project',projectPath:project,kind:'architecture',title:'Matrix '+label+' Context',body:'Owned '+label+' context.',pinned:true,home});
    setMemoryConsent({scope:'project',projectPath:project,optIn:true,home});
    approveMemory(proposeMemory({scope:'project',projectPath:project,title:'Matrix '+label+' Memory',body:'Owned '+label+' memory.',home}),home);
    addTask({projectPath:project,title:'Matrix '+label+' Task',required:true,home});
    setTaskGatePolicy(project,true,home);
    createGoal({projectPath:project,title:'Matrix '+label+' Goal',requiredChecks:['fixture-check'],home});
    saveCheckpoint({projectPath:project,summary:'Matrix '+label+' Checkpoint',nextAction:'Check authored fixture.',home});
    recordAuditEvent({projectPath:project,harness:'fixture',category:'policy',action:'Matrix '+label+' Audit',decision:'allow',reason:'Authored fixture.',home});
    createWorkspaceGroup({name:'matrix-'+label.toLowerCase(),repos:[{path:project,label}],home});
  }
  const sources=join(root,'source');mkdirSync(sources);const src=join(sources,'matrix-source');mkdirSync(src);
  writeFileSync(join(src,'SKILL.md'),'---\nname: matrix-source\ndescription: Matrix source fixture\n---\n\nRead this authored source only.\n');
  const source=approveSource(sources,home);
  nativeFixtures(root,home);
  for(const project of [a,b])localCli(root,home,project,['registrations','register','project','--path',project,'--apply','--json']);
  localCli(root,home,a,['registrations','register','global','--apply','--json']);
  return {home,a,b,skill,logicalId,rule,source};
}
function scoped(value,label,kind){
  const text=JSON.stringify(value),foreign=label==='Alpha'?'Beta':'Alpha';
  assert.ok(text.includes('Matrix '+label+' '+kind),'Missing own '+kind);
  assert.ok(!text.includes('Matrix '+foreign+' '+kind),'Foreign '+kind+' leaked');
}
async function runtimeMatrix(client,f,label,project,foreign){
  const seen=new Set(),mark=(name)=>{assert.ok(runtimeToolNames.includes(name));seen.add(name);};
  const json=async(name,args={})=>{mark(name);return jsonResult(client,name,args);};
  const txt=async(name,args={})=>{mark(name);return textResult(await call(client,name,args));};
  const deny=async(name,args,regex)=>{mark(name);const reply=await call(client,name,args);assert.equal(reply.isError,true);assert.match(reply.content[0].text,regex);};
  const listed=(await client.request('tools/list')).tools.map(row=>row.name).sort();assert.deepEqual(listed,[...runtimeToolNames].sort());
  for(const name of adminOnly){const blocked=await call(client,name,{});assert.equal(blocked.isError,true);assert.match(blocked.content[0].text,/runtime mode/);}
  const id=f.skill.id,logicalId=f.logicalId,roots=[{logicalId,contentId:id}];
  assert.ok((await json('skill_search',{query:'matrix fixture verification'})).some(row=>row.id===id));
  const resolveResult=await json('skill_resolve',{query:'matrix fixture',requiredSkills:[{logicalId,contentId:id}]});
  assert.equal(resolveResult.requirements[0].status,'exact-verified');
  assert.equal((await json('skill_discover',{requiredSkill:id,query:'matrix fixture'})).status,'already-available');
  assert.equal((await json('dependency_resolve',{roots})).status,'resolved');
  assert.match(await txt('skill_load',{id,logicalId}),/Read the authored matrix fixture/);
  const session=(await json('skill_session_start')).sessionId;
  assert.equal((await json('skill_session_require',{sessionId:session,roots})).requirements.registered,true);
  assert.equal((await json('skill_load_v1',{id,logicalId,sessionId:session})).id,id);
  assert.equal(await txt('skill_read_resource',{id,logicalId,sessionId:session,path:'references/check.txt'}),'Exact matrix resource.');
  assert.equal((await json('skill_session_status',{sessionId:session,section:'summary'})).requirementsComplete,true);
  assert.equal((await json('skill_session_close',{sessionId:session})).closed,true);
  const activity=await json('skill_activity',{limit:5});assert.ok(activity.results.some(row=>row.tool==='skill_load_v1'||row.tool==='skill_session_status'));
  assert.ok(activity.results.every(row=>!Object.hasOwn(row,'query')&&!Object.hasOwn(row,'content')));
  const memories=await json('memory_search',{query:'Matrix Memory'});
  scoped(memories,label,'Memory');assert.ok(JSON.stringify(memories).includes('Matrix Global Memory'));
  const cap=await json('capability_status',{query:'matrix-fixture-rule'});assert.ok(cap.results.some(row=>row.id===f.rule.id));
  assert.ok((await json('capability_resolve',{query:'matrix fixture rule',kind:'rule'})).results.some(row=>row.id===f.rule.id));
  assert.equal((await json('capability_load',{id:f.rule.id})).id,f.rule.id);
  const lspStatus=await json('lsp_status');assert.ok(lspStatus.registeredServers.some(row=>row.name==='fixture-lsp'&&row.approved));
  const symbols=await json('lsp_query',{operation:'symbols',serverName:'fixture-lsp',filePath:'index.ts'});assert.equal(symbols.ok,true);assert.equal(symbols.result[0].name,label+'Symbol');
  await deny('lsp_query',{operation:'symbols',serverName:'fixture-lsp',filePath:join(foreign,'index.ts')},/outside|escape|workspace|project/i);
  const discovered=await json('mcp_proxy_discover',{serverName:'fixture-proxy',refresh:true});assert.deepEqual(discovered.matchedTools.map(row=>row.tool),['fixture_echo']);
  assert.match(JSON.stringify((await json('mcp_proxy_call',{serverName:'fixture-proxy',toolName:'fixture_echo',arguments:{word:label}})).result),new RegExp('Echo '+label));
  await deny('mcp_proxy_call',{serverName:'fixture-proxy',toolName:'fixture_private'},/allowlist/i);
  assert.ok((await json('tool_list')).tools.some(row=>row.name==='fixture-reader'&&row.approved));
  const output=await json('tool_run',{name:'fixture-reader',args:['owned.txt']});assert.equal(output.ok,true);assert.match(output.stdout,new RegExp('Owned '+label+' fixture'));
  await deny('tool_run',{name:'fixture-reader',args:[join(foreign,'owned.txt')]},/outside|escape|workspace|project|not permitted/i);
  const bp=await json('blueprint_status');assert.equal(bp.present,false);assert.equal(bp.automaticTrust,false);
  assert.ok((await json('collection_search',{query:'matrix fixture',collection:'matrix-fixtures'})).results.some(row=>row.id===id));
  const goals=await json('goal_status');scoped(goals,label,'Goal');assert.equal(goals.gate.allowed,false);
  scoped(await json('checkpoint_latest'),label,'Checkpoint');
  scoped(await json('audit_recent'),label,'Audit');
  const doctor=await json('companion_doctor');assert.equal(doctor.schemaVersion,1);assert.equal(typeof doctor.ok,'boolean');
  const budget=await json('prompt_budget',{budgetTokens:6000});assert.equal(typeof budget.anyOverBudget,'boolean');
  const telemetry=await json('companion_telemetry');assert.equal(telemetry.schemaVersion,1);
  scoped(await json('task_list'),label,'Task');assert.equal((await json('task_gate_status')).allowed,false);
  const context=await json('context_search',{query:'*'});scoped(context,label,'Context');assert.ok(JSON.stringify(context).includes('Matrix Global Context'));
  scoped(await json('context_handoff'),label,'Context');
  const replay=await json('session_replay');assert.equal(replay.schemaVersion,1);scoped(replay,label,'Checkpoint');
  const workspace=await json('workspace_handoff');assert.equal(workspace.workspace,'matrix-'+label.toLowerCase());assert.equal(workspace.repoCount,1);
  await deny('workspace_handoff',{workspace:'matrix-'+(label==='Alpha'?'beta':'alpha')},/project|workspace|scope|member/i);
  assert.ok((await json('hybrid_skill_search',{query:'matrix fixture verification'})).results.some(row=>row.id===id));
  assert.ok((await json('harness_status')).some(row=>row.id==='codex'&&row.hostHandshake==='not-observed'));
  assert.ok((await json('harness_matrix')).harnesses.some(row=>row.id==='codex'));
  assert.deepEqual((await json('bundle_status')).transactions,[]);
  const companion=await json('companion_status');assert.ok(companion.library.skill.trusted>=1);assert.equal(companion.schemaVersion,1);
  assert.deepEqual((await json('pack_list')).packs,[]);
  const status=await json('project_status');assert.equal(typeof status.projectId,'string');
  const product=await json('product_status');assert.equal(product.mode,'runtime');assert.equal(product.toolAvailability.filter(row=>row.available).length,44);
  assert.deepEqual([...seen].sort(),[...runtimeToolNames].sort());
  assert.ok(dynamicToolNames.every(name=>seen.has(name)));
  return status.projectId;
}
async function adminMatrix(client,f,label,project){
  const seen=new Set(),j=async(name,args={})=>{assert.ok(adminOnly.includes(name));seen.add(name);return jsonResult(client,name,args);};
  assert.deepEqual((await client.request('tools/list')).tools.map(row=>row.name).sort(),[...adminToolNames].sort());
  const draft=await j('skill_create',{name:'matrix-draft-'+label.toLowerCase(),description:'Authored matrix draft',instructions:'Review the authored draft only.'});assert.equal(draft.runtimeTrust,'untrusted');
  assert.equal((await j('skill_review',{id:draft.id})).id,draft.id);
  const diff=await j('package_diff',{oldContentId:f.skill.id,newContentId:draft.id});assert.equal(diff.oldContentId,f.skill.id);assert.ok(diff.summary.changedInstructions>=1);
  const evaluation=await j('skill_evaluate',{candidateId:draft.id,cases:[{task:'Unrelated authored negative case',expected:null}]});assert.equal(evaluation.total,1);
  const feedback=await j('skill_feedback',{caseId:'fixture-'+label,outcome:'pass',answer:'authored fixture outcome',answerChecks:{mustContain:['fixture']}});assert.equal(feedback.answerCheckStatus,'pass');assert.equal(feedback.answerStored,false);
  const source=await j('source_search',{query:'Matrix source fixture'});const candidate=source.candidates.find(row=>row.sourceId===f.source.id);assert.ok(candidate);assert.ok(!JSON.stringify(source).includes(f.source.source));
  const imported=await j('source_install',{sourceId:f.source.id,candidateId:candidate.id});assert.equal(imported.runtimeTrust,'untrusted');
  const memory=await j('memory_propose',{scope:'project',title:'Pending '+label+' fixture',body:'Authored pending preference.'});assert.equal(memory.status,'pending');
  assert.equal((await jsonResult(client,'memory_search',{query:'Pending '+label})).some(row=>row.id===memory.id),false);
  const preview=await j('project_register');assert.equal(preview.applied,false);assert.equal(existsSync(join(project,'AGENTS.md')),false);
  const applied=await j('project_register',{apply:true});assert.equal(applied.applied,true);assert.equal(applied.registered,true);assert.match(readFileSync(join(project,'AGENTS.md'),'utf8'),/harness-buddy:begin/);
  assert.deepEqual([...seen].sort(),[...adminOnly].sort());
  assert.equal(readRegistry(f.home).skills.find(row=>row.id===draft.id).runtimeTrust,'untrusted');
}

test('All 44 runtime tools and 9 admin-only tools on actual isolated transport and explicit project registrations',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-mcp-toolmatrix-'))),previous=process.cwd(),oldEnv={...process.env};
  try{
    mkdirSync(join(root,'tmp'));
    const env=fixtureEnv(root,join(root,'registry'));
    for(const key of Object.keys(process.env))delete process.env[key];
    Object.assign(process.env,env);
    const f=fixture(root);
    let aIdentity,bIdentity;
    process.chdir(f.a);
    let client=await stdioClient(root,f.home,f.a,'runtime',['--project',f.a]);
    aIdentity=await matrixStage('stdio runtime Alpha',client,()=>runtimeMatrix(client,f,'Alpha',f.a,f.b));
    process.chdir(f.b);
    client=await httpClient(f.home,'runtime',{projectBinding:bindMcpProject(f.b)});
    bIdentity=await matrixStage('HTTP runtime Beta',client,()=>runtimeMatrix(client,f,'Beta',f.b,f.a));
    assert.notEqual(aIdentity,bIdentity);
    process.chdir(f.a);
    client=await stdioClient(root,f.home,f.a,'admin',['--project',f.a]);
    await matrixStage('stdio admin Alpha',client,()=>adminMatrix(client,f,'Alpha',f.a));
    process.chdir(f.b);
    client=await httpClient(f.home,'admin',{projectBinding:bindMcpProject(f.b)});
    await matrixStage('HTTP admin Beta',client,()=>adminMatrix(client,f,'Beta',f.b));
    // The global registration is an explicit distinct launch, not cwd
    // impersonation. Global library access is inherited by both projects.
    client=await stdioClient(root,f.home,f.a,'runtime',['--global']);
    try{
      assert.ok((await jsonResult(client,'skill_search',{query:'matrix fixture verification'})).some(row=>row.id===f.skill.id));
      const globalContext=await jsonResult(client,'context_search',{query:'*',scope:'global'});assert.match(JSON.stringify(globalContext),/Matrix Global Context/);assert.doesNotMatch(JSON.stringify(globalContext),/Matrix (Alpha|Beta) Context/);
      const globalMemory=await jsonResult(client,'memory_search',{query:'Matrix Memory',scope:'user'});assert.match(JSON.stringify(globalMemory),/Matrix Global Memory/);assert.doesNotMatch(JSON.stringify(globalMemory),/Matrix (Alpha|Beta) Memory/);
      assert.equal((await jsonResult(client,'product_status')).mode,'runtime');
      assert.ok((await jsonResult(client,'harness_status')).some(row=>row.id==='codex'));
      for(const [name,args] of [['task_list',{}],['lsp_query',{operation:'symbols',filePath:'index.ts'}],['tool_run',{name:'fixture-reader',args:['owned.txt']}],['workspace_handoff',{workspace:'matrix-alpha'}]]){
        const denied=await call(client,name,args);assert.equal(denied.isError,true,'Global transport unexpectedly admitted '+name);
      }
    }finally{await client.close();}
  }finally{
    try{await closeOwnedMcpPools();}
    finally{process.chdir(previous);for(const key of Object.keys(process.env))delete process.env[key];Object.assign(process.env,oldEnv);}
    rmSync(root,{recursive:true,force:true});
  }
});
