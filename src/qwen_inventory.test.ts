import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { qwenInventory } from './qwen_inventory.js';

function fixture(){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-qwen-inert-inventory-')));
  const home=join(root,'home'),project=join(root,'project'),outside=join(root,'foreign');
  for(const path of [home,project,outside])mkdirSync(path);
  const launch={node:process.execPath,entryPoint:join(root,'cli.js'),env:{HARNESS_BUDDY_HOME:join(root,'library')}};
  // A visible executable-shaped marker, never executed by inventory.
  writeFileSync(launch.entryPoint,'throw Error("must not execute");');
  const own={command:launch.node,args:[launch.entryPoint,'mcp','serve'],env:launch.env};
  const settings=(base:string,value:unknown)=>{const path=join(base,'.qwen');mkdirSync(path,{recursive:true});const file=join(path,'settings.json');const bytes=JSON.stringify(value);writeFileSync(file,bytes);return {file,bytes};};
  const skill=(base:string,relative:string,name='authored')=>{const dir=join(base,relative,name);mkdirSync(dir,{recursive:true});const file=join(dir,'SKILL.md');writeFileSync(file,`---\nname: ${name}\ndescription: Inert authored inventory fixture.\n---\nDo not execute.\n`);return file;};
  return {root,home,project,outside,launch,own,settings,skill};
}
test('ordinary user and project roots produce candidates, not merged native settings',()=>{
  const f=fixture();
  try{
    for(const [base,dir] of [[f.home,'.qwen/skills'],[f.home,'.agents/skills'],[f.project,'.qwen/skills'],[f.project,'.agents/skills']] as const){
      f.skill(base,dir);
      assert.equal(qwenInventory(f.home,f.project,f.launch).skillCandidate,true);
      rmSync(join(base,dir),{recursive:true,force:true});
    }
    const cfg=f.settings(f.project,{mcpServers:{'harness-buddy':f.own}});
    assert.equal(qwenInventory(f.home,null,f.launch).mcpDeclarationCandidate,false);
    assert.equal(qwenInventory(f.home,f.project,f.launch).mcpDeclarationCandidate,true);
    assert.equal(readFileSync(cfg.file,'utf8'),cfg.bytes);
    assert.equal(qwenInventory(f.home,f.project).mcpDeclarationCandidate,null);
    for(const raw of [{...f.own,command:'unrelated'}, {...f.own,args:['wrong','mcp','serve']},
       {...f.own,env:{HARNESS_BUDDY_HOME:f.outside}}, {...f.own,trust:true}, {...f.own,headers:{private:'not examined'}}]){
      f.settings(f.project,{mcpServers:{'harness-buddy':raw}});
      assert.equal(qwenInventory(f.home,f.project,f.launch).mcpDeclarationCandidate,false);
    }
    f.settings(f.project,{mcpServers:{other:f.own}});
    assert.equal(qwenInventory(f.home,f.project,f.launch).mcpDeclarationCandidate,false);
    for(const bytes of ['{','{"mcpServers":null}','{"mcpServers":{},"mcpServers":{}}']){
      writeFileSync(cfg.file,bytes);
      assert.equal(qwenInventory(f.home,f.project,f.launch).mcpDeclarationCandidate,null);
    }
  }finally{rmSync(f.root,{recursive:true,force:true});}
});
test('linked root, ancestor and package slots are held rather than adopted',()=>{
  const f=fixture();
  const junction=process.platform==='win32'?'junction':'dir';
  try{
    f.skill(f.outside,'.qwen/skills');
    f.settings(f.outside,{mcpServers:{'harness-buddy':f.own}});
    symlinkSync(join(f.outside,'.qwen'),join(f.home,'.qwen'),junction);
    assert.deepEqual(qwenInventory(f.home,null,f.launch),{configurationRootPresent:false,skillCandidate:null,mcpDeclarationCandidate:null});
    rmSync(join(f.home,'.qwen'));
    mkdirSync(join(f.home,'.agents'),{recursive:true});
    symlinkSync(join(f.outside,'.qwen/skills'),join(f.home,'.agents/skills'),junction);
    assert.equal(qwenInventory(f.home,null,f.launch).skillCandidate,null);
    rmSync(join(f.home,'.agents/skills'));
    mkdirSync(join(f.home,'.qwen/skills'),{recursive:true});
    symlinkSync(join(f.outside,'.qwen/skills/authored'),join(f.home,'.qwen/skills/authored'),junction);
    assert.equal(qwenInventory(f.home,null,f.launch).skillCandidate,null);
    rmSync(join(f.home,'.qwen/skills/authored'));
    const local=join(f.home,'.qwen/skills/authored');mkdirSync(local);
    linkSync(join(f.outside,'.qwen/skills/authored/SKILL.md'),join(local,'SKILL.md'));
    assert.equal(qwenInventory(f.home,null,f.launch).skillCandidate,null);
    linkSync(join(f.outside,'.qwen/settings.json'),join(f.home,'.qwen/settings.json'));
    assert.equal(qwenInventory(f.home,null,f.launch).mcpDeclarationCandidate,null);
    // POSIX supports actual file symlinks without a Windows symlink privilege.
    // Windows always covers real junctions and same-volume hardlink leaves.
    if(process.platform!=='win32'){
      rmSync(join(local,'SKILL.md'));rmSync(join(f.home,'.qwen/settings.json'));
      symlinkSync(join(f.outside,'.qwen/skills/authored/SKILL.md'),join(local,'SKILL.md'),'file');
      symlinkSync(join(f.outside,'.qwen/settings.json'),join(f.home,'.qwen/settings.json'),'file');
      assert.equal(qwenInventory(f.home,null,f.launch).skillCandidate,null);
      assert.equal(qwenInventory(f.home,null,f.launch).mcpDeclarationCandidate,null);
    }
    const linkedProject=join(f.root,'linked-project');symlinkSync(f.outside,linkedProject,junction);
    assert.deepEqual(qwenInventory(f.home,linkedProject,f.launch),{configurationRootPresent:false,skillCandidate:null,mcpDeclarationCandidate:null});
  }finally{rmSync(f.root,{recursive:true,force:true});}
});
test('bounded malformed manifests and oversized settings cannot become candidates',()=>{
  const f=fixture();
  try{
    const file=f.skill(f.home,'.qwen/skills');
    writeFileSync(file,'---\nname: authored\nname: other\ndescription: Duplicate\n---\n');
    assert.equal(qwenInventory(f.home,null,f.launch).skillCandidate,false);
    writeFileSync(file,'---\nname: authored\ndescription: '+ 'x'.repeat(17*1024)+'\n---\n');
    assert.equal(qwenInventory(f.home,null,f.launch).skillCandidate,false);
    writeFileSync(file,'x'.repeat(513*1024));
    assert.equal(qwenInventory(f.home,null,f.launch).skillCandidate,null);
    const cfg=f.settings(f.home,{mcpServers:{'harness-buddy':f.own}});
    writeFileSync(cfg.file,'x'.repeat(1024*1024+1));
    assert.equal(qwenInventory(f.home,null,f.launch).mcpDeclarationCandidate,null);
  }finally{rmSync(f.root,{recursive:true,force:true});}
});

// This test seam only schedules a real same-path rename/replacement between
// physical admission and the next traversal. All production fs operations
// continue through the real Node filesystem; the successor is never opened.
function substituteOnNextStat(path:string,replacement:()=>void,observe:()=>void):{intercepted:boolean;opened:string[]}{
  const originalReal=fs.realpathSync,originalStat=fs.lstatSync,originalOpen=fs.openSync;
  const receipt={intercepted:false,opened:[] as string[]};let admitted=false;
  try{
    Object.assign(fs,{
      realpathSync:(...args:Parameters<typeof fs.realpathSync>)=>{
        const result=Reflect.apply(originalReal,fs,args);
        if(args[0]===path)admitted=true;
        return result;
      },
      lstatSync:(...args:Parameters<typeof fs.lstatSync>)=>{
        if(admitted&&!receipt.intercepted&&args[0]===path){
          admitted=false;receipt.intercepted=true;replacement();
        }
        return Reflect.apply(originalStat,fs,args);
      },
      openSync:(...args:Parameters<typeof fs.openSync>)=>{
        if(receipt.intercepted&&typeof args[0]==='string')receipt.opened.push(args[0]);
        return Reflect.apply(originalOpen,fs,args);
      }
    });syncBuiltinESMExports();
    observe();
    return receipt;
  }finally{Object.assign(fs,{realpathSync:originalReal,lstatSync:originalStat,openSync:originalOpen});syncBuiltinESMExports();}
}
test('selected home and project replacement after initial admission cannot authorize a successor tree',()=>{
  for(const scope of ['home','project'] as const){
    const f=fixture();
    try{
      const target=f[scope],retired=target+'.retired',staged=join(f.root,'successor');
      mkdirSync(staged);
      f.skill(staged,'.qwen/skills');f.settings(staged,{mcpServers:{'harness-buddy':f.own}});
      const original=fs.statSync(target,{bigint:true}),next=fs.statSync(staged,{bigint:true});
      assert.notEqual(original.ino,next.ino);
      let actual:ReturnType<typeof qwenInventory>|undefined;
      const receipt=substituteOnNextStat(target,()=>{fs.renameSync(target,retired);fs.renameSync(staged,target);},()=>{
        actual=qwenInventory(f.home,f.project,f.launch);
      });
      assert.equal(receipt.intercepted,true);
      assert.equal(fs.statSync(target,{bigint:true}).ino,next.ino);
      assert.equal(fs.statSync(retired,{bigint:true}).ino,original.ino);
      assert.deepEqual(actual,{configurationRootPresent:false,skillCandidate:null,mcpDeclarationCandidate:null});
      assert.equal(receipt.opened.some(name=>name.startsWith(target+'/')||name.startsWith(target+'\\')),false);
    }finally{rmSync(f.root,{recursive:true,force:true});}
  }
});
test('a child directory exchanged after scan admission cannot supply the successor SKILL.md',()=>{
  const f=fixture();
  try{
    const target=join(f.home,'.qwen/skills/authored'),retired=join(f.root,'retired-child');
    mkdirSync(target,{recursive:true}); // admitted directory has no manifest
    const staged=join(f.outside,'authored');mkdirSync(staged);
    writeFileSync(join(staged,'SKILL.md'),'---\nname: authored\ndescription: Foreign successor.\n---\n');
    const original=fs.statSync(target,{bigint:true}),next=fs.statSync(staged,{bigint:true});
    assert.notEqual(original.ino,next.ino);
    let actual:ReturnType<typeof qwenInventory>|undefined;
    const receipt=substituteOnNextStat(target,()=>{fs.renameSync(target,retired);fs.renameSync(staged,target);},()=>{
      actual=qwenInventory(f.home,null,f.launch);
    });
    assert.equal(receipt.intercepted,true);
    assert.equal(fs.statSync(target,{bigint:true}).ino,next.ino);
    assert.equal(fs.statSync(retired,{bigint:true}).ino,original.ino);
    assert.equal(actual?.skillCandidate,null);
    assert.equal(receipt.opened.includes(join(target,'SKILL.md')),false);
  }finally{rmSync(f.root,{recursive:true,force:true});}
});
