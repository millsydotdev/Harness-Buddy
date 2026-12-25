import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { approveTool, listTools, registerTool, runApprovedTool } from './tool_runner.js';
import { approveCapabilityActivation, importCapability, inspectCapability, loadTrustedCapability, resolveTrustedCapabilities, trustCapability } from './capabilities.js';
import { readRegistry } from './store.js';
import { formatPreToolHookOutput } from './security_guard.js';

test('vetted execution binds exact executable/script/arguments, refuses stale approval and regex path escape',()=>{
  const root=mkdtempSync(join(tmpdir(),'hb-exec-integrity-'));
  const home=join(root,'home'),project=join(root,'work');
  mkdirSync(project);
  const script=join(project,'entry.mjs');
  const outside=join(root,'outside.txt');
  writeFileSync(script,'console.log(process.argv.slice(2).join(" "));');
  writeFileSync(outside,'outside');
  writeFileSync(join(project,'inside.txt'),'inside');
  try{
    const rec=registerTool({name:'fixture',command:process.execPath,baseArgs:[realpathSync(script)],allowFileArgs:true,allowedArgPatterns:['.*'],maxExtraArgs:1,home});
    assert.throws(()=>approveTool(rec.name,undefined,home),/exact expected/i);
    approveTool(rec.name,rec.sha256,home);
    assert.equal(runApprovedTool({name:rec.name,args:['inside.txt'],projectPath:project,home}).ok,true);
    assert.throws(()=>runApprovedTool({name:rec.name,args:[outside],projectPath:project,home}),/escaping workspace/i);
    assert.throws(()=>runApprovedTool({name:rec.name,args:['--input='+outside],projectPath:project,home}),/escaping workspace/i);
    if(process.platform!=='win32'){
      symlinkSync(outside,join(project,'alias.txt'));
      assert.throws(()=>runApprovedTool({name:rec.name,args:['alias.txt'],projectPath:project,home}),/escaping workspace/i);
    }
    writeFileSync(script,'console.log("replaced");');
    assert.throws(()=>runApprovedTool({name:rec.name,projectPath:project,home}),/artifact digest changed/i);
    assert.throws(()=>approveTool(rec.name,rec.sha256,home),/artifact digest changed/i);
    const path=join(home,'tools.json');
    const registry=JSON.parse(readFileSync(path,'utf8')) as {tools:Array<Record<string,unknown>>};
    registry.tools[0]!.baseArgs=['-e','console.log("tamper")'];writeFileSync(path,JSON.stringify(registry));
    assert.equal(listTools(home)[0]?.approved,false);
    assert.throws(()=>runApprovedTool({name:rec.name,projectPath:project,home}),/digest is invalid/i);
    assert.throws(()=>registerTool({name:'eval',command:process.execPath,baseArgs:['-e','console.log(1)'],home}),/explicitly pinned/i);
    assert.throws(()=>registerTool({name:'unsafe-pattern',command:process.execPath,baseArgs:[realpathSync(script)],allowedArgPatterns:['(a+)+'],home}),/unsafe argument pattern/i);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('capability v2 hash binds executable mode, blocks changed trust and oversized/deep import without partial registry',()=>{
  const root=mkdtempSync(join(tmpdir(),'hb-capability-integrity-'));
  const home=join(root,'home'),source=join(root,'source');mkdirSync(source);
  const file=join(source,'rule.md');writeFileSync(file,'# Authored rule');
  try{
    const cap=importCapability('rule',source,{name:'fixture',home});
    assert.equal(cap.packageFormatVersion,2);
    assert.equal(cap.files[0]?.classification,'documentation');
    trustCapability(cap.id,home);approveCapabilityActivation(cap.id,home);
    assert.equal(loadTrustedCapability(cap.id,home).id,cap.id);
    if(process.platform!=='win32'){
      chmodSync(join(inspectCapability(cap.id,home).path,'rule.md'),0o700);
      assert.throws(()=>loadTrustedCapability(cap.id,home),/integrity/i);
      assert.equal(resolveTrustedCapabilities('fixture',{home}).length,0);
      chmodSync(file,0o700);
      const changed=importCapability('rule',source,{name:'fixture',home});
      assert.notEqual(changed.sha256,cap.sha256);
      assert.equal(changed.runtimeTrust,'untrusted');
    }
    const count=readRegistry(home).capabilities.length;
    const deep=join(root,'deep');mkdirSync(join(deep,...Array(19).fill('nested')),{recursive:true});
    writeFileSync(join(deep,...Array(19).fill('nested'),'file.md'),'deep');
    assert.throws(()=>importCapability('rule',deep,{name:'deep',home}),/depth limit/i);
    const oversized=join(root,'large');mkdirSync(oversized);writeFileSync(join(oversized,'file.md'),Buffer.alloc(8*1024*1024+1));
    assert.throws(()=>importCapability('rule',oversized,{name:'large',home}),/size limit/i);
    assert.equal(readRegistry(home).capabilities.length,count);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('malformed pre-tool hooks fail closed in native protocol, while valid read-only commands still allow',()=>{
  const root=mkdtempSync(join(tmpdir(),'hb-hook-integrity-'));
  const cli=fileURLToPath(new URL('./cli.js',import.meta.url));
  try{
    const env={...process.env,HARNESS_BUDDY_HOME:root,HARNESS_BUDDY_SKIP_PROMPT_HOOK:'1'};
    for(const harness of ['antigravity','cursor','claude','gemini']){
      const raw=execFileSync(process.execPath,[cli,'hook','pre-tool','--harness',harness],{env,cwd:root,input:'{broken',encoding:'utf8'});
      const out=JSON.parse(raw);
      assert.equal(harness==='cursor'?out.permission:harness==='claude'?out.hookSpecificOutput.permissionDecision:out.decision,'deny');
    }
    assert.throws(()=>formatPreToolHookOutput('cursor',{},root),/invocation identity/i);
    assert.throws(()=>formatPreToolHookOutput('claude',{tool_name:'Bash'},root),/missing shell/i);
    assert.deepEqual(formatPreToolHookOutput('cursor',{command:'git status',cwd:root},root),{permission:'allow'});
  }finally{rmSync(root,{recursive:true,force:true});}
});
