import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { importCapability, previewCapabilityWiring, projectVerifiedNativeDefinition, type NativeHarness } from './capabilities.js';
import { inspectCapability } from './capabilities.js';

const authoredRule='# Authored fixture rule\n\nUse small deterministic test cases.\n';
const antigravityRule='---\ntrigger: model_decision\ndescription: Check fixture behavior.\n---\nUse small deterministic test cases.\n';
const cursorRule='---\nalwaysApply: true\n---\nUse small deterministic test cases.\n';
const authoredAgent='---\nname: fixture-agent\ndescription: Inspect authored fixture notes.\nmode: primary\n---\nRead the fixture and report observations without changing files.\n';
const nativeMap=(harness:NativeHarness,path:string)=>({version:1 as const,byHarness:{[harness]:path}});

test('multi-file native rule packages project one explicit entrypoint while retaining the exact licensed package',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-native-entrypoint-rule-')));
  try{
    const library=join(root,'registry'),source=join(root,'source'),license='Synthetic MIT-style fixture license text.\n',sibling='Authored companion note retained in package.\n';
    mkdirSync(source);
    const cases:[NativeHarness,'global'|'project',string,string][]=[
      ['codex','project','rule.md',authoredRule],['claude','global','rule.md',authoredRule],['gemini','project','rule.md',authoredRule],
      ['opencode','project','rule.md',authoredRule],['antigravity','project','rule.md',antigravityRule],['pi','project','rule.md',authoredRule],
      ['cursor','project','rule.mdc',cursorRule],['goose','project','rule.md',authoredRule],['freebuff','project','rule.md',authoredRule]
    ];
    for(const [harness,scope,path,definition] of cases){
      const name='fixture-'+harness;
      writeFileSync(join(source,path),definition);writeFileSync(join(source,'LICENSE.txt'),license);writeFileSync(join(source,'companion.txt'),sibling);
      const entry=importCapability('rule',source,{home:library,name,nativeEntrypoints:nativeMap(harness,path)});
      const stored=inspectCapability(entry.id,library).capability;
      assert.deepEqual(stored.files.map(file=>file.path).sort(),['LICENSE.txt','companion.txt',path].sort());
      assert.equal(readFileSync(join(library,'library','capabilities',entry.id,name,'LICENSE.txt'),'utf8'),license);
      assert.equal(readFileSync(join(library,'library','capabilities',entry.id,name,'companion.txt'),'utf8'),sibling);
      const base=join(root,`${harness}-${scope}`);mkdirSync(base);
      const preview=previewCapabilityWiring(entry.id,harness,base,library,scope);
      assert.equal(preview.health.ok,true,`${harness} rule preview`);
      assert.equal(preview.destinations.length,1,`${harness} receives one logical rule`);
      assert.equal(existsSync(join(base,preview.target,preview.destinations[0]!.path)),false);
      rmSync(join(source,path));rmSync(join(source,'LICENSE.txt'));rmSync(join(source,'companion.txt'));
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('native agent paths project exact definitions from complete packages and reject ambiguous or linked definitions',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-native-entrypoint-agent-')));
  try{
    const library=join(root,'registry');
    const cases:[NativeHarness,'global'|'project', 'agent'|'subagent'][]=[
      ['codex','global','agent'],['claude','project','agent'],['opencode','project','agent'],['antigravity','project','agent'],['gemini','project','subagent']
    ];
    let previousPackageId:string|undefined,previousEntrypointHash:string|undefined;
    for(const [harness,scope,kind] of cases){
      const source=join(root,`${harness}-source`);mkdirSync(source);
      const definition=kind==='subagent'?'---\nname: fixture-agent\ndescription: Inspect authored fixture notes.\nkind: local\ntools: [read_file]\nmodel: inherit\nmax_turns: 2\ntimeout_mins: 1\n---\nRead notes and report without edits.\n':authoredAgent;
      writeFileSync(join(source,'definition.md'),definition);writeFileSync(join(source,'LICENSE.txt'),'Synthetic license companion.\n');writeFileSync(join(source,'notes.txt'),'Retained package companion.\n');
      const entry=importCapability(kind,source,{home:library,name:'fixture-agent',allowDeclarativeAgents:true,nativeEntrypoints:nativeMap(harness,'definition.md')});
      if(entry.id===previousPackageId)assert.notEqual(entry.nativeEntrypointsHash,previousEntrypointHash,'new per-harness projection metadata gets a fresh binding');
      previousPackageId=entry.id;previousEntrypointHash=entry.nativeEntrypointsHash;
      const base=join(root,`${harness}-${scope}`);mkdirSync(base);
      let preview:ReturnType<typeof previewCapabilityWiring>;
      try{preview=previewCapabilityWiring(entry.id,harness,base,library,scope,true);}catch(error){throw new Error(`${harness} ${kind}: ${String(error)}`);}
      assert.equal(preview.health.ok,true,`${harness} ${kind} preview`);
      assert.equal(preview.destinations.length,1);
      assert.equal(inspectCapability(entry.id,library).capability.files.length,3);
      assert.equal(existsSync(join(base,preview.target,preview.destinations[0]!.path)),false);
    }

    const bad=join(root,'ambiguous');mkdirSync(bad);
    writeFileSync(join(bad,'first.md'),authoredRule);writeFileSync(join(bad,'second.md'),authoredRule);writeFileSync(join(bad,'LICENSE.txt'),'Synthetic license.\n');
    const ambiguous=importCapability('rule',bad,{home:library,name:'ambiguous-rule'});
    assert.throws(()=>previewCapabilityWiring(ambiguous.id,'codex',join(root,'ambiguous-host'),library,'project'),/explicit per-harness entrypoint/);
    assert.throws(()=>importCapability('rule',bad,{home:library,name:'bad-version',nativeEntrypoints:{version:2,byHarness:{codex:'first.md'}} as never}),/version 1/);

    const executable=join(root,'executable');mkdirSync(executable);const modeFixture=join(executable,'rule.md');writeFileSync(modeFixture,authoredRule);chmodSync(modeFixture,0o700);
    const observedExecuteBits=statSync(modeFixture).mode&0o111;
    if(process.platform==='win32')assert.equal(observedExecuteBits,0,'Windows does not expose POSIX execute bits through chmod/stat; test native executable extensions separately.');
    else {
      assert.notEqual(observedExecuteBits,0,'POSIX must expose the executable mode set by chmod.');
      assert.throws(()=>importCapability('rule',executable,{home:library,name:'unsafe-entrypoint',nativeEntrypoints:nativeMap('codex','rule.md')}),/non-executable text file/);
    }

    const executableExtension=join(root,'executable-extension');mkdirSync(executableExtension);
    writeFileSync(join(executableExtension,'rule.exe'),Buffer.from('MZ\0Synthetic executable fixture; never launched.'));
    writeFileSync(join(executableExtension,'LICENSE.txt'),'Synthetic license.\n');
    assert.throws(()=>importCapability('rule',executableExtension,{home:library,name:'unsafe-extension',nativeEntrypoints:nativeMap('codex','rule.exe')}),/file extension does not match|non-executable text file/);

    const reparse=join(root,'reparse-package'),external=join(root,'external-package-files');mkdirSync(reparse);mkdirSync(external);
    writeFileSync(join(reparse,'rule.md'),authoredRule);writeFileSync(join(reparse,'LICENSE.txt'),'Synthetic license.\n');
    writeFileSync(join(external,'companion.txt'),'Outside the package root.\n');
    symlinkSync(external,join(reparse,'linked-directory'),'junction');
    assert.throws(()=>importCapability('rule',reparse,{home:library,name:'reparse-package',nativeEntrypoints:nativeMap('codex','rule.md')}),/symbolic links/);

    const linked=join(root,'linked');mkdirSync(linked);
    writeFileSync(join(linked,'rule.md'),'# Linked fixture\n\nSee [companion](companion.md).\n');writeFileSync(join(linked,'companion.md'),'Retain this linked sibling.\n');writeFileSync(join(linked,'LICENSE.txt'),'Synthetic license.\n');
    const linkedEntry=importCapability('rule',linked,{home:library,name:'linked-rule',nativeEntrypoints:nativeMap('codex','rule.md')});
    assert.throws(()=>previewCapabilityWiring(linkedEntry.id,'codex',join(root,'linked-host'),library,'project'),/references package siblings/);
    assert.equal(inspectCapability(linkedEntry.id,library).capability.files.length,3);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('native Markdown dependency forms are held instead of projecting a sibling reference',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-native-entrypoint-references-')));
  try{
    const library=join(root,'registry');
    const forms=[
      '# Reference definition\n\n[companion]: companion.md\n',
      '# HTML definition\n\n<a href="companion.md">notes</a>\n',
      '# Include definition\n\n!include companion.md\n'
    ];
    for(let i=0;i<forms.length;i++){
      const source=join(root,`package-${i}`);mkdirSync(source);
      writeFileSync(join(source,'rule.md'),forms[i]!);writeFileSync(join(source,'companion.md'),'Synthetic sibling.\n');writeFileSync(join(source,'LICENSE.txt'),'Synthetic license.\n');
      const capability=importCapability('rule',source,{home:library,name:`linked-${i}`,nativeEntrypoints:nativeMap('codex','rule.md')});
      assert.throws(()=>previewCapabilityWiring(capability.id,'codex',join(root,`host-${i}`),library,'project'),/references package siblings/);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('captured native definition survives an adversarial package-path swap without reopening it',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-native-entrypoint-swap-')));
  try{
    const library=join(root,'registry'),source=join(root,'package');mkdirSync(source);
    const original=Buffer.from(authoredRule),replacement=Buffer.from('# Unreviewed replacement\n');
    writeFileSync(join(source,'rule.md'),original);writeFileSync(join(source,'LICENSE.txt'),'Synthetic license.\n');
    const capability=importCapability('rule',source,{home:library,name:'swap-fixture',nativeEntrypoints:nativeMap('codex','rule.md')});
    const metadata=inspectCapability(capability.id,library).capability.files.find(file=>file.path==='rule.md')!;
    const verified=readFileSync(join(library,'library','capabilities',capability.id,'swap-fixture','rule.md'));
    const packagePath=join(library,'library','capabilities',capability.id,'swap-fixture','rule.md');
    const capturedPath=packagePath+'.captured',trapPath=packagePath+'.replacement';
    renameSync(packagePath,capturedPath);writeFileSync(packagePath,replacement);
    const projected=projectVerifiedNativeDefinition(metadata,verified);
    assert.deepEqual(projected,original);
    assert.deepEqual(readFileSync(packagePath),replacement,'test trap confirms path now resolves to different bytes');
    renameSync(packagePath,trapPath);renameSync(capturedPath,packagePath);
    assert.deepEqual(readFileSync(packagePath),original,'restore exact captured path after the deterministic swap');
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('Claude selected rules reject native @path memory imports and unquoted local HTML links in actual preview',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-claude-memory-import-')));
  try{
    const library=join(root,'registry'),host=join(root,'host');mkdirSync(host);
    const definitions=[
      '# Claude memory import\n\n@./companion.md\n',
      '# Same-directory memory import\n\n@companion.md\n',
      '# Same-directory README import\n\n@README.md\n',
      '# Home memory import\n\n@~/notes/companion.md\n',
      '# Absolute memory import\n\n@/tmp/companion.md\n',
      '# Claude HTML reference\n\n<a href=companion.md>local notes</a>\n',
      '# Claude HTML image\n\n<img src=./companion.png>\n'
    ];
    const unblocked:string[]=[];
    for(let i=0;i<definitions.length;i++){
      const source=join(root,`package-${i}`);mkdirSync(source);
      writeFileSync(join(source,'rule.md'),definitions[i]!);writeFileSync(join(source,'companion.md'),'Synthetic sibling.\n');writeFileSync(join(source,'README.md'),'Synthetic README sibling.\n');writeFileSync(join(source,'companion.png'),'Synthetic sibling marker.\n');writeFileSync(join(source,'LICENSE.txt'),'Synthetic license.\n');
      const cap=importCapability('rule',source,{home:library,name:`claude-memory-${i}`,nativeEntrypoints:nativeMap('claude','rule.md')});
      try{previewCapabilityWiring(cap.id,'claude',host,library,'project');unblocked.push(definitions[i]!);}catch(error){assert.match(String(error),/references package siblings/);}
    }
    assert.equal(unblocked.length,0,`Claude local memory references must be held: ${unblocked.join(' | ')}`);
    const external=join(root,'external-package');mkdirSync(external);
    writeFileSync(join(external,'rule.md'),'# Self-contained guidance\n\nEmail alice@example.test or mention @alice. Use [public reference](https://example.test/docs). Contact [support](mailto:support@example.test). <a href=https://example.test/guide>remote guide</a>.\n');
    const safe=importCapability('rule',external,{home:library,name:'claude-external-links',nativeEntrypoints:nativeMap('claude','rule.md')});
    assert.doesNotThrow(()=>previewCapabilityWiring(safe.id,'claude',host,library,'project'),'absolute external URLs remain valid');
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('actual previewCapabilityWiring renders selected rule and agent from captured bytes after close-time path swap',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-native-renderer-swap-')));
  const originalOpen=fs.openSync,originalClose=fs.closeSync,originalReadFile=fs.readFileSync;
  try{
    for(const kind of ['rule','agent'] as const){
      const library=join(root,`registry-${kind}`),source=join(root,`package-${kind}`),host=join(root,`host-${kind}`);mkdirSync(source);mkdirSync(host);
      const path='definition.md',original=kind==='rule'?authoredRule:authoredAgent,replacement='# Swapped after exact capture\n';
      writeFileSync(join(source,path),original);writeFileSync(join(source,'LICENSE.txt'),'Synthetic license fixture.\n');
      const cap=importCapability(kind,source,{home:library,name:`swap-${kind}`,allowDeclarativeAgents:kind==='agent',nativeEntrypoints:nativeMap('codex',path)});
      const exact=join(inspectCapability(cap.id,library).path,path);
      const expectedBytes=previewCapabilityWiring(cap.id,'codex',host,library,'project',kind==='agent').destinations[0]!.bytes;
      let opens=0,capturedFd:number|undefined,swapped=false,trapOpened=false;
      const replaceExact=(bytes:string)=>{const fd=originalOpen(exact,'w');try{fs.writeFileSync(fd,bytes);}finally{originalClose(fd);}};
      Object.assign(fs,{
        openSync:(...args:Parameters<typeof fs.openSync>)=>{
          if(args[0]===exact&&++opens===2){const fd=Reflect.apply(originalOpen,fs,args);capturedFd=fd;return fd;}
          return Reflect.apply(originalOpen,fs,args);
        },
        closeSync:(fd:number)=>{originalClose(fd);if(fd===capturedFd&&!swapped){replaceExact(replacement);swapped=true;}},
        readFileSync:(...args:Parameters<typeof fs.readFileSync>)=>{
          if(args[0]===exact&&swapped){trapOpened=true;throw new Error('raw selected-definition path was reopened after verified capture');}
          return Reflect.apply(originalReadFile,fs,args);
        }
      });syncBuiltinESMExports();
      try{
        const preview=previewCapabilityWiring(cap.id,'codex',host,library,'project',kind==='agent');
        assert.equal(preview.destinations[0]!.bytes,expectedBytes);
        assert.equal(swapped,true,'fixture swapped the source after exact capture');
        assert.equal(trapOpened,false,'selected renderer never reopens the path');
      }finally{
        Object.assign(fs,{openSync:originalOpen,closeSync:originalClose,readFileSync:originalReadFile});syncBuiltinESMExports();
        replaceExact(original);
        assert.deepEqual(readFileSync(exact,'utf8'),original,'restore exact registered bytes');
      }
    }
  }finally{Object.assign(fs,{openSync:originalOpen,closeSync:originalClose,readFileSync:originalReadFile});syncBuiltinESMExports();rmSync(root,{recursive:true,force:true});}
});
