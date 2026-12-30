import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { nativeHostProcess, runNativeHostText, runNativeHostMutation } from './native_host_process.js';
import { authoredNativeHostFixture, fixtureHostPath } from './test_native_host_fixture.test-helper.js';
import { readRegistry, rebuildIndex, writeRegistry } from './store.js';

test('authored native npm host receives an exact argument vector without shell evaluation',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb native host ')));
  try{
    const fixture=authoredNativeHostFixture(root,'codex','process.stdout.write(JSON.stringify(process.argv.slice(2)))');
    if(process.platform!=='win32')assert.ok(fixture.endsWith('.cjs'),'authored CommonJS host fixtures use an explicit CommonJS extension');
    const env={PATH:fixtureHostPath(fixture),PATHEXT:'.EXE;.CMD',...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{})};
    const args=['value with spaces','%PATH%','!EXAMPLE!','&','a"b','end\\','file:literal'];
    assert.deepEqual(JSON.parse(runNativeHostText(fixture,args,env)),args);
    if(process.platform==='win32'){
      const selected=nativeHostProcess('codex',args,env);
      assert.equal(selected.command,realpathSync(process.execPath));
      assert.ok(selected.args[0]?.endsWith('entry.cjs'));
      assert.deepEqual(selected.args.slice(1),args);
      const original=readFileSync(fixture);
      const text=original.toString('utf8').replace(/\r\n/g,'\n');
      const branch='  SET PATHEXT=%PATHEXT:;.JS;=;%\n';
      const tail='endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & ';
      const newTail=tail+'set PATHEXT=%PATHEXT:;.JS;=;% & ';
      const legacy=text.includes(branch)?text:text.replace(newTail,tail).replace('  SET "_prog=node"\n','  SET "_prog=node"\n'+branch);
      const current=text.includes(branch)?text.replace(branch,'').replace(tail,newTail):text;
      assert.ok(legacy!==current&&legacy.includes(branch)&&current.includes(newTail));
      const marker=join(root,'untrusted-command-marker');
      for(const variant of [legacy,current]){
        writeFileSync(fixture,variant.replace(/\n/g,'\r\n'));
        assert.deepEqual(JSON.parse(runNativeHostText(fixture,args,env)),args);
        writeFileSync(fixture,variant+'\n@echo unsafe>"'+marker+'"\n');
        assert.throws(()=>runNativeHostText(fixture,args,env),/Unsupported Windows command shim/);
        assert.equal(existsSync(marker),false);
      }
      writeFileSync(fixture,original);
      const entry=selected.args[0]!;
      const manifest=join(dirname(entry),'package.json');
      const manifestBytes=readFileSync(manifest);
      writeFileSync(manifest,JSON.stringify({name:'hb-native-host-fixture',bin:{codex:'wrong.cjs'}}));
      assert.throws(()=>runNativeHostText(fixture,args,env),/declared package bin entrypoint/);
      writeFileSync(manifest,manifestBytes);
      const custom=join(root,'custom.cmd');writeFileSync(custom,`@echo unsafe>"${marker}"\r\n`);
      assert.throws(()=>runNativeHostText(custom,args,env),/Unsupported Windows command shim/);
      assert.equal(existsSync(marker),false);
      assert.deepEqual(JSON.parse(runNativeHostText(fixture,args,env)),args);
    }else{
      const selected=nativeHostProcess(fixture,args,env);
      assert.deepEqual(selected,{command:fixture,args});
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('native host failure diagnostics do not reveal vendor output, arguments or cause',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb native private error ')));
  try{
    const sentinel='AUTHORED-HOST-PRIVATE-SENTINEL';
    const fixture=authoredNativeHostFixture(root,'codex','process.stdout.write('+JSON.stringify(sentinel)+');process.stderr.write('+JSON.stringify(sentinel)+');process.exit(73);');
    const env={PATH:fixtureHostPath(fixture),PATHEXT:'.EXE;.CMD',...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{})};
    for(const run of [runNativeHostText,runNativeHostMutation])assert.throws(()=>run(fixture,[sentinel],env),error=>{
      assert.ok(error instanceof Error);assert.match(error.message,/exit 73/);assert.ok(!String(error).includes(sentinel));
      assert.equal(error.cause,undefined);assert.equal('stdout' in error,false);assert.equal('stderr' in error,false);return true;
    });
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('authored Codex App Server failed-turn and transport exit never relay private vendor messages',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb codex private failure ')));
  const sentinel='AUTHORED-APP-SERVER-PRIVATE-SENTINEL';
  try{
    for(const [name,expected,expectedMethods] of [
      ['failed-turn',/Codex App Server turn failed/,['initialize','initialized','thread/start','turn/start']],
      ['transport-exit',/Codex App Server exited|Codex App Server transport failed/,['initialize']]
    ] as const){
      // A real empty manager registry/index, not a mocked database or a
      // generic failure before the authored host ever starts.
      const store=join(root,'store-'+name);
      mkdirSync(store,{mode:0o700});
      writeRegistry(readRegistry(store,true),store,null);
      rebuildIndex(store);
      assert.equal(readRegistry(store,true).skills.length,0);
      assert.ok(existsSync(join(store,'index.sqlite')));
      const trace=join(root,name+'-methods.jsonl');
      // Record only the RPC method names to prove the actual host boundary;
      // never capture request params, user task text or vendor diagnostics.
      const prefix='const fs=require("node:fs");const record=r=>fs.appendFileSync('+JSON.stringify(trace)+',JSON.stringify(r.method)+"\\n");const rl=require("node:readline").createInterface({input:process.stdin});';
      const body=name==='failed-turn'
        ?prefix+'const send=v=>process.stdout.write(JSON.stringify(v)+"\\n");rl.on("line",line=>{const r=JSON.parse(line);record(r);if(r.method==="initialize")send({id:r.id,result:{}});else if(r.method==="thread/start")send({id:r.id,result:{thread:{id:"fixture-thread"}}});else if(r.method==="turn/start"){send({id:r.id,result:{}});send({method:"turn/completed",params:{threadId:"fixture-thread",turn:{id:"fixture-turn",status:"failed",error:{message:'+JSON.stringify(sentinel)+'}}}});}});'
        :prefix+'rl.once("line",line=>{record(JSON.parse(line));process.stderr.write('+JSON.stringify(sentinel)+');process.exit(73);});';
      const host=authoredNativeHostFixture(join(root,name),'codex',body);
      const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>key.toLowerCase()!=='path'&&!/(?:API_KEY|TOKEN|SECRET|CREDENTIAL)/i.test(key)&&!/^(?:NODE_OPTIONS|NODE_PATH)$/i.test(key))),HOME:root,USERPROFILE:root,APPDATA:root,LOCALAPPDATA:root,CODEX_HOME:join(root,'codex-'+name),HARNESS_BUDDY_HOME:store,CODEX_CLI_PATH:host,PATH:fixtureHostPath(host)};
      const script='import {CodexAdapter} from '+JSON.stringify(new URL('./codex.js',import.meta.url).href)+';try{await new CodexAdapter().runWithDynamicTools("Authored private failure fixture");process.exitCode=2}catch(error){process.stdout.write(JSON.stringify({message:error.message,cause:error.cause??null}));process.exitCode=1}';
      const result=spawnSync(process.execPath,['--input-type=module','-e',script],{env,cwd:root,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL'});
      if(result.error)throw result.error;
      assert.equal(result.status,1,result.stderr);
      assert.deepEqual(readFileSync(trace,'utf8').trim().split(/\r?\n/).map(line=>JSON.parse(line)),[...expectedMethods]);
      assert.doesNotMatch(result.stdout+result.stderr,new RegExp(sentinel));
      const failure=JSON.parse(result.stdout);assert.match(failure.message,expected);assert.equal(failure.cause,null);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});
