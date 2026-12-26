import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync,linkSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,readdirSync,rmSync,symlinkSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { approveCapabilityActivation,capabilitySupportInfo,importCapability,nativeCapabilityTarget,previewCapabilityWiring,restoreWiring,trustCapability,wireCapability } from './capabilities.js';
import { connectCodex,disconnectCodex,connectUserGateways } from './harness.js';
import { initializeProject } from './project.js';
import { editNativeInstruction,withNativeWriter } from './native_writer.js';
import { setHarnessAdapterEnabled } from './harness_adapters.js';
import { verifyNativeConfigHealth } from './native_config.js';
import { prepareWindowsAclReplacement,replaceWindowsAclFile,windowsPrivateAcl } from './windows_acl.js';

function physical(path:string){const row=lstatSync(path,{bigint:true});assert.ok(row.ino!==0n&&row.nlink===1n);return [row.dev,row.ino,row.birthtimeNs];}
const changedOwnerError=process.platform==='win32'?/Windows native file physical owner\/DACL or bytes changed after publication; explicit review required\./:/changed after activation/i;

function setup(){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-pi-context-rule-')));
  const home=join(root,'home'),data=join(root,'library'),project=join(root,'project'),source=join(root,'source');
  for(const path of [home,project,source])mkdirSync(path,{mode:0o700});
  const rule='# Authored context\n\nUse the exact fixture marker.\n';
  writeFileSync(join(source,'context.md'),rule);
  const item=importCapability('rule',source,{home:data,name:'authored-context'});
  trustCapability(item.id,data);approveCapabilityActivation(item.id,data,'pi');
  return {root,home,data,project,source,rule,item};
}

test('Pi v1 contextual rule writes exact global agent and project AGENTS.md with reversible owner bytes',()=>{
  const f=setup();
  try{
    assert.equal(capabilitySupportInfo('rule','pi','global').support,'native');
    assert.equal(capabilitySupportInfo('rule','pi','project').support,'native');
    const global=join(f.home,'.pi/agent'),globalFile=join(global,'AGENTS.md');
    mkdirSync(global,{recursive:true});
    const owner=Buffer.from('# Existing context\r\n\r\nOwner prose remains.\r\n');
    writeFileSync(globalFile,owner,{mode:0o640});
    const preview=previewCapabilityWiring(f.item.id,'pi',f.home,f.data);
    assert.equal(preview.target,global);assert.deepEqual(preview.destinations.map(x=>x.path),['AGENTS.md']);assert.equal(preview.health.ok,true);
    assert.deepEqual(readFileSync(globalFile),owner);
    const wired=wireCapability(f.item.id,'pi',f.home,f.data);
    const bytes=readFileSync(globalFile,'utf8');
    assert.ok(bytes.startsWith(owner.toString('utf8')));
    assert.match(bytes,/<!-- harness-buddy-rule:authored-context:begin -->\r\n# Authored context\r\n/);
    const publishedIdentity=physical(globalFile),publishedAcl=windowsPrivateAcl(globalFile);
    if(process.platform==='win32')assert.ok(publishedAcl);
    const same=wireCapability(f.item.id,'pi',f.home,f.data);
    assert.equal(readFileSync(globalFile,'utf8'),bytes);
    assert.deepEqual(physical(globalFile),publishedIdentity,'Identical rule rewire must not replace its file');
    assert.equal(windowsPrivateAcl(globalFile),publishedAcl);
    restoreWiring(same.transaction,f.data,f.home);
    assert.equal(readFileSync(globalFile,'utf8'),bytes);
    assert.deepEqual(physical(globalFile),publishedIdentity,'Idempotent rollback must preserve the earlier physical owner');
    assert.equal(windowsPrivateAcl(globalFile),publishedAcl);
    restoreWiring(wired.transaction,f.data,f.home);
    assert.deepEqual(readFileSync(globalFile),owner);
    const projectFile=join(f.project,'AGENTS.md');
    assert.equal(nativeCapabilityTarget('rule','pi',f.project,'project'),f.project);
    const projected=wireCapability(f.item.id,'pi',f.project,f.data,'project');
    assert.match(readFileSync(projectFile,'utf8'),/Use the exact fixture marker/);
    assert.equal(existsSync(join(f.project,'.pi/rules')),false);
    restoreWiring(projected.transaction,f.data,f.project);
    assert.equal(existsSync(projectFile),false);
  }finally{rmSync(f.root,{recursive:true,force:true});}
});

test('Pi rule refuses native override, fallback shadow, linked targets, frontmatter and changed owner bytes',()=>{
  const f=setup();
  try{
    const p=f.project,file=join(p,'AGENTS.md');
    for(const name of ['AGENTS.override.md','CLAUDE.md','CLAUDE.MD','AGENTS.MD']){
      const candidate=join(p,name);
      writeFileSync(candidate,'Owner fallback');
      // Case-insensitive hosts can expose AGENTS.MD under AGENTS.md. The
      // lower-priority same physical file must never be treated as a new one.
      if(name==='AGENTS.MD'&&existsSync(file)){rmSync(candidate);continue;}
      assert.throws(()=>previewCapabilityWiring(f.item.id,'pi',p,f.data,'project'),/override|shadow/i);
      assert.throws(()=>wireCapability(f.item.id,'pi',p,f.data,'project'),/override|shadow/i);
      assert.equal(readFileSync(candidate,'utf8'),'Owner fallback');
      assert.equal(existsSync(file),false);rmSync(candidate);
    }
    const outside=join(f.root,'outside.md');writeFileSync(outside,'Owner external');
    symlinkSync(outside,file);
    assert.throws(()=>previewCapabilityWiring(f.item.id,'pi',p,f.data,'project'),/linked|ambiguous/i);rmSync(file);
    linkSync(outside,file);
    assert.throws(()=>previewCapabilityWiring(f.item.id,'pi',p,f.data,'project'),/linked|ambiguous/i);rmSync(file);
    assert.equal(readFileSync(outside,'utf8'),'Owner external');
    writeFileSync(file,Buffer.from([0xef,0xbb,0xbf,0x41]));
    assert.throws(()=>previewCapabilityWiring(f.item.id,'pi',p,f.data,'project'),/encoding/);
    rmSync(file);
    const scoped=join(f.root,'scoped');mkdirSync(scoped);
    writeFileSync(join(scoped,'scoped.md'),'---\napplyTo: "**/*.ts"\n---\nNo scope translation.');
    const item=importCapability('rule',scoped,{home:f.data,name:'scoped'});
    trustCapability(item.id,f.data);approveCapabilityActivation(item.id,f.data,'pi');
    assert.throws(()=>previewCapabilityWiring(item.id,'pi',p,f.data,'project'),/plain Markdown|frontmatter/i);
    assert.equal(existsSync(file),false);
    const applied=wireCapability(f.item.id,'pi',p,f.data,'project');
    const managed=readFileSync(file,'utf8');
    writeFileSync(file,managed+'Owner edit\n');
    assert.throws(()=>restoreWiring(applied.transaction,f.data,p),changedOwnerError);
    assert.equal(readFileSync(file,'utf8'),managed+'Owner edit\n');
    writeFileSync(file,managed);
    const alt=join(p,'AGENTS.override.md');writeFileSync(alt,'New owner override');
    assert.throws(()=>restoreWiring(applied.transaction,f.data,p),/override/i);
    assert.equal(readFileSync(file,'utf8'),managed);rmSync(alt);
    restoreWiring(applied.transaction,f.data,p);
    assert.equal(existsSync(file),false);
  }finally{rmSync(f.root,{recursive:true,force:true});}
});

test('Pi context uses explicit active absolute agent directory and shared physical writer, no inferred host consumption',()=>{
  const f=setup(),oldHome=process.env.HOME,oldAgent=process.env.PI_CODING_AGENT_DIR;
  try{
    const active=join(f.root,'active-agent');mkdirSync(active);
    process.env.HOME=f.home;process.env.PI_CODING_AGENT_DIR=active;
    assert.equal(nativeCapabilityTarget('rule','pi',f.home),active);
    const file=join(active,'AGENTS.md'),other=join(f.root,'other-registry');mkdirSync(other);
    withNativeWriter(other,active,'fixture-foreign-lease',()=>{
      assert.throws(()=>wireCapability(f.item.id,'pi',f.home,f.data),/busy|recovery/i);
      assert.equal(existsSync(file),false);
    });
    const applied=wireCapability(f.item.id,'pi',f.home,f.data);
    assert.equal(applied.target,active);
    process.env.PI_CODING_AGENT_DIR=join(f.root,'other-agent');
    assert.throws(()=>restoreWiring(applied.transaction,f.data,f.home),/invalid wiring backup|changed/i);
    assert.ok(existsSync(file));
    process.env.PI_CODING_AGENT_DIR='~/unresolved-agent';
    assert.throws(()=>previewCapabilityWiring(f.item.id,'pi',f.home,f.data),/absolute path/i);
    process.env.PI_CODING_AGENT_DIR=active;
    restoreWiring(applied.transaction,f.data,f.home);
    assert.equal(existsSync(file),false);
    assert.equal(verifyNativeConfigHealth('pi','rule',[{path:'wrong.md',content:Buffer.from('No native context')}]).ok,false);
  }finally{
    if(oldHome===undefined)delete process.env.HOME;else process.env.HOME=oldHome;
    if(oldAgent===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=oldAgent;
    rmSync(f.root,{recursive:true,force:true});
  }
});

test('untrusted, unapproved and disabled Pi rule requests cannot create target parents or leases',()=>{
  const f=setup();
  try{
    const source=join(f.root,'untrusted');mkdirSync(source);
    writeFileSync(join(source,'plain.md'),'Authored not yet approved.');
    const item=importCapability('rule',source,{home:f.data,name:'unapproved'});
    const agentRoot=join(f.home,'.pi');
    assert.equal(existsSync(agentRoot),false);
    assert.throws(()=>wireCapability(item.id,'pi',f.home,f.data),/exact-hash trust|approval/i);
    assert.equal(existsSync(agentRoot),false);
    trustCapability(item.id,f.data);
    assert.throws(()=>wireCapability(item.id,'pi',f.home,f.data),/activation approval/i);
    assert.equal(existsSync(agentRoot),false);
    approveCapabilityActivation(item.id,f.data,'pi');
    setHarnessAdapterEnabled('pi',false);
    try{
      assert.throws(()=>wireCapability(item.id,'pi',f.home,f.data),/adapter is disabled/i);
      assert.equal(existsSync(agentRoot),false);
    }finally{setHarnessAdapterEnabled('pi',true);}
    assert.equal(existsSync(join(f.data,'.native-package-writer.lock')),false);
  }finally{rmSync(f.root,{recursive:true,force:true});}
});

test('Pi, Codex, OpenCode and Freebuff share one physical project instructions writer and exact rollback',()=>{
  const f=setup();
  try{
    const file=join(f.project,'AGENTS.md'),other=join(f.root,'other-registry');mkdirSync(other);
    const original=Buffer.from('# Owner context\n\nOwner prose remains.\n');
    writeFileSync(file,original,{mode:0o640});
    const hosts=['pi','codex','opencode','freebuff'] as const;
    const source=join(f.root,'conflict-source');mkdirSync(source);
    writeFileSync(join(source,'alternative.md'),'Distinct approved rule bytes with the same managed name.');
    const conflict=importCapability('rule',source,{home:f.data,name:f.item.name});
    trustCapability(conflict.id,f.data);approveCapabilityActivation(conflict.id,f.data,'pi');

    for(const host of hosts){
      assert.equal(nativeCapabilityTarget('rule',host,f.project,'project'),f.project);
      withNativeWriter(other,f.project,'fixture-foreign-lease',()=>{
        assert.throws(()=>wireCapability(f.item.id,host,f.project,f.data,'project'),/busy|recovery/i);
        assert.deepEqual(readFileSync(file),original);
      });
      const applied=wireCapability(f.item.id,host,f.project,f.data,'project');
      const managed=readFileSync(file);
      assert.ok(managed.toString('utf8').startsWith(original.toString('utf8')));
      assert.match(managed.toString('utf8'),/Use the exact fixture marker/);
      for(const otherHost of hosts){
        assert.throws(()=>wireCapability(conflict.id,otherHost,f.project,f.data,'project'),/different owner bytes/i);
        assert.deepEqual(readFileSync(file),managed);
      }
      withNativeWriter(other,f.project,'fixture-foreign-lease',()=>{
        assert.throws(()=>restoreWiring(applied.transaction,f.data,f.project),/busy|recovery/i);
        assert.deepEqual(readFileSync(file),managed);
      });
      const edit=Buffer.concat([managed,Buffer.from('Owner changed after apply.\n')]);
      writeFileSync(file,edit);
      assert.throws(()=>restoreWiring(applied.transaction,f.data,f.project),changedOwnerError);
      assert.deepEqual(readFileSync(file),edit);
      writeFileSync(file,managed);
      restoreWiring(applied.transaction,f.data,f.project);
      assert.deepEqual(readFileSync(file),original);
    }
  }finally{rmSync(f.root,{recursive:true,force:true});}
});

test('Project init and global gateway writes share exact physical native rule lease, no registry needed for dry run',()=>{
  const f=setup();
  try{
    const foreign=join(f.root,'foreign-registry');mkdirSync(foreign);
    for(const [harness,relative] of [['pi','.pi/agent'],['codex','.codex'],['opencode','.config/opencode']] as const){
      const directory=join(f.home,relative);mkdirSync(directory,{recursive:true});
      const file=join(directory,'AGENTS.md'),owner=Buffer.from('Owner exact bytes.\n');
      writeFileSync(file,owner);
      const configure=()=>harness==='codex'?connectCodex(file,false):connectUserGateways(f.home,false,[harness]);
      withNativeWriter(foreign,directory,'foreign-gateway-contention',()=>{
        assert.throws(configure,/busy|recovery/i);
        assert.throws(()=>wireCapability(f.item.id,harness,f.home,f.data),/busy|recovery/i);
        if(harness==='codex')assert.throws(()=>disconnectCodex(file),/busy|recovery/i);
        assert.deepEqual(readFileSync(file),owner);
      });
      const applied=wireCapability(f.item.id,harness,f.home,f.data);
      const rule=readFileSync(file),ruleIdentity=physical(file);
      assert.match(rule.toString('utf8'),/Use the exact fixture marker/);
      configure();
      if(process.platform==='win32')assert.notDeepEqual(physical(file),ruleIdentity,'Actual gateway replacement has a different physical file ID');
      const mixed=readFileSync(file);
      assert.ok(mixed.toString('utf8').startsWith(rule.toString('utf8')));
      assert.match(mixed.toString('utf8'),/harness-buddy:begin/);
      assert.throws(()=>restoreWiring(applied.transaction,f.data,f.home),changedOwnerError);
      assert.deepEqual(readFileSync(file),mixed);
      if(harness==='codex'){
        disconnectCodex(file);
        const original=mixed.toString('utf8');
        const begin=original.indexOf('<!-- harness-buddy:begin -->'),end=original.indexOf('<!-- harness-buddy:end -->')+'<!-- harness-buddy:end -->'.length;
        assert.equal(readFileSync(file,'utf8'),original.slice(0,begin)+original.slice(end));
      }
      writeFileSync(file,rule);
      withNativeWriter(foreign,directory,'foreign-gateway-rollback-contention',()=>{
        assert.throws(()=>restoreWiring(applied.transaction,f.data,f.home),/busy|recovery/i);
        assert.deepEqual(readFileSync(file),rule);
      });
      if(process.platform==='win32'){
        // The genuine gateway writer replaced the file. Writing its old
        // bytes back on the NEW inode cannot revive the earlier authority.
        const replacementIdentity=physical(file);
        assert.notDeepEqual(replacementIdentity,ruleIdentity);
        const backup=join(f.data,'backups','capability-wire-'+applied.transaction+'.json');
        const backupBytes=readFileSync(backup),confirmation=readFileSync(backup+'.confirmed');
        assert.throws(()=>restoreWiring(applied.transaction,f.data,f.home),changedOwnerError);
        assert.deepEqual(readFileSync(file),rule);
        assert.deepEqual(physical(file),replacementIdentity);
        assert.deepEqual(readFileSync(backup),backupBytes);
        assert.deepEqual(readFileSync(backup+'.confirmed'),confirmation);
        // Independent authored fixture reset and a fresh exact activation:
        // the normal current-owner rollback must still work, not be skipped.
        writeFileSync(file,owner);
        const fresh=wireCapability(f.item.id,harness,f.home,f.data);
        assert.match(readFileSync(file,'utf8'),/Use the exact fixture marker/);
        restoreWiring(fresh.transaction,f.data,f.home);
      }else restoreWiring(applied.transaction,f.data,f.home);
      assert.deepEqual(readFileSync(file),owner);
    }
    const projectFile=join(f.project,'AGENTS.md');
    withNativeWriter(foreign,f.project,'foreign-project-gateway-contention',()=>{
      assert.equal(initializeProject(f.project,true).action,'create');
      assert.deepEqual(readdirSync(f.project),[]);
      assert.throws(()=>initializeProject(f.project),/busy|recovery/i);
      assert.equal(existsSync(projectFile),false);
    });
    editNativeInstruction(projectFile,false,'fixture-registry-free-gateway',owner=>{
      assert.equal(owner,'');
      assert.throws(()=>wireCapability(f.item.id,'pi',f.project,f.data,'project'),/busy|recovery/i);
      assert.equal(existsSync(projectFile),false);
      return 'Gateway-only owner text.\n';
    });
    assert.equal(readFileSync(projectFile,'utf8'),'Gateway-only owner text.\n');
    const standalone=join(f.root,'standalone');mkdirSync(standalone);
    const before=readdirSync(f.root).sort();
    assert.equal(initializeProject(standalone,true).action,'create');
    assert.deepEqual(readdirSync(standalone),[]);
    assert.deepEqual(readdirSync(f.root).sort(),before);
    assert.equal(initializeProject(standalone).action,'create');
    assert.deepEqual(readdirSync(standalone),['AGENTS.md']);
    assert.deepEqual(readdirSync(f.root).sort(),before);
  }finally{rmSync(f.root,{recursive:true,force:true})}
});

test('All shared project rule renderers reject existing corrupt or nested markers and incoming reserved bodies',()=>{
  const f=setup();
  try{
    const file=join(f.project,'AGENTS.md');
    const invalid=[
      '<!-- harness-buddy-rule:other:begin -->\nUnterminated',
      '<!-- harness-buddy-rule:other:begin -->\n<!-- harness-buddy-rule:other:end -->\n<!-- harness-buddy-rule:other:begin -->\n<!-- harness-buddy-rule:other:end -->\n',
      '<!-- harness-buddy:begin -->\n<!-- harness-buddy-rule:other:begin -->\n<!-- harness-buddy:end -->\n<!-- harness-buddy-rule:other:end -->\n',
      'Owner <!-- harness-buddy-rule:other:begin'
    ];
    const bad=join(f.root,'bad-rule');mkdirSync(bad);
    writeFileSync(join(bad,'bad.md'),'Incoming body\n<!-- harness-buddy-rule:other:begin -->\nEmbedded\n<!-- harness-buddy-rule:other:end -->\n');
    const item=importCapability('rule',bad,{home:f.data,name:'bad-rule'});
    trustCapability(item.id,f.data);approveCapabilityActivation(item.id,f.data,'pi');
    for(const host of ['pi','codex','opencode','freebuff'] as const){
      for(const value of invalid){
        writeFileSync(file,value);
        assert.throws(()=>previewCapabilityWiring(f.item.id,host,f.project,f.data,'project'),/boundaries conflict/i);
        assert.throws(()=>wireCapability(f.item.id,host,f.project,f.data,'project'),/boundaries conflict/i);
        assert.equal(readFileSync(file,'utf8'),value);
        assert.throws(()=>initializeProject(f.project),/incomplete or duplicated/i);
        assert.equal(readFileSync(file,'utf8'),value);
      }
      const owner='Unchanged owner.\n';writeFileSync(file,owner);
      assert.throws(()=>wireCapability(item.id,host,f.project,f.data,'project'),/reserved managed markers|reserved managed markers and invalid text/i);
      assert.equal(readFileSync(file,'utf8'),owner);
    }
    const active=wireCapability(f.item.id,'pi',f.project,f.data,'project');
    const owner=readFileSync(file);
    const source=join(f.root,'different');mkdirSync(source);
    writeFileSync(join(source,'different.md'),'Different words.');
    const conflict=importCapability('rule',source,{home:f.data,name:f.item.name});trustCapability(conflict.id,f.data);approveCapabilityActivation(conflict.id,f.data,'pi');
    assert.throws(()=>previewCapabilityWiring(conflict.id,'opencode',f.project,f.data,'project'),/different owner bytes/i);
    assert.deepEqual(readFileSync(file),owner);
    restoreWiring(active.transaction,f.data,f.project);
  }finally{rmSync(f.root,{recursive:true,force:true})}
});

test('Gateway mutators refuse hard links, BOM, invalid UTF8 and malformed reserved rules without owner changes',()=>{
  const f=setup();
  try{
    const file=join(f.project,'AGENTS.md');
    for(const bad of [Buffer.from([0xef,0xbb,0xbf,0x41]),Buffer.from([0xff,0xfe]),Buffer.from('<!-- harness-buddy-rule:other:begin -->\n')]){
      writeFileSync(file,bad);
      assert.throws(()=>initializeProject(f.project));
      assert.throws(()=>connectCodex(file,false));
      assert.throws(()=>disconnectCodex(file));
      assert.deepEqual(readFileSync(file),bad);
    }
    if(process.platform!=='win32'){
      const owner=Buffer.from('Owner exact bytes.\n'),alias=join(f.root,'owner-link');
      writeFileSync(file,owner);linkSync(file,alias);
      assert.throws(()=>initializeProject(f.project),/single-link/i);
      assert.throws(()=>connectCodex(file,false),/single-link/i);
      assert.throws(()=>disconnectCodex(file),/single-link/i);
      assert.deepEqual(readFileSync(file),owner);assert.deepEqual(readFileSync(alias),owner);
    }
  }finally{rmSync(f.root,{recursive:true,force:true})}
});

test('Pi gateway follows actual first existing v1 context precedence and refuses override/ambiguous entries',()=>{
  const f=setup();
  try{
    const names=['AGENTS.override.md','AGENTS.md','AGENTS.MD','CLAUDE.md','CLAUDE.MD'] as const;
    for(const [index,name] of names.entries()){
      const host=join(f.root,'pi-priority-'+index),dir=join(host,'.pi/agent');mkdirSync(dir,{recursive:true});
      const path=join(dir,name),owner=Buffer.from('Original owner '+name+'\n\n');
      writeFileSync(path,owner);
      const later=join(dir,name.startsWith('AGENTS')?'CLAUDE.md':'later-note.md');
      writeFileSync(later,'Unselected context remains.\n');
      const before=readdirSync(dir).sort();
      const aliasOf=name==='AGENTS.MD'?'AGENTS.md':name==='CLAUDE.MD'?'CLAUDE.md':null;
      const refused=name==='AGENTS.override.md'||(aliasOf!==null&&existsSync(join(dir,aliasOf))&&!before.includes(aliasOf));
      if(refused){
        assert.throws(()=>connectUserGateways(host,true,['pi']),/override|ambiguous/i);
        assert.throws(()=>connectUserGateways(host,false,['pi']),/override|ambiguous/i);
        assert.deepEqual(readFileSync(path),owner);
      }else{
        const preview=connectUserGateways(host,true,['pi'])[0]!;
        assert.equal(preview.path,path,'Preview selects exact on-disk context entry spelling');
        assert.deepEqual(readFileSync(preview.path),owner);
        assert.equal(preview.action,'update');assert.deepEqual(readFileSync(path),owner);
        const applied=connectUserGateways(host,false,['pi'])[0]!;
        assert.equal(applied.action,'update');
        assert.equal(applied.path,path,'Publication preserves exact context entry spelling');
        assert.ok(readFileSync(path).subarray(0,owner.length).equals(owner));
        assert.match(readFileSync(path,'utf8'),/harness-buddy:begin/);
        assert.equal(connectUserGateways(host,false,['pi'])[0]?.action,'unchanged');
      }
      assert.equal(readFileSync(later,'utf8'),'Unselected context remains.\n');
      assert.deepEqual(readdirSync(dir).sort(),before);
    }
    const host=join(f.root,'pi-empty'),dir=join(host,'.pi/agent');mkdirSync(dir,{recursive:true});
    assert.equal(connectUserGateways(host,true,['pi'])[0]?.action,'create');
    assert.deepEqual(readdirSync(dir),[]);
    assert.equal(connectUserGateways(host,false,['pi'])[0]?.action,'create');
    assert.deepEqual(readdirSync(dir),['AGENTS.md']);
    if(process.platform!=='win32'){
      const linked=join(f.root,'pi-linked'),agent=join(linked,'.pi/agent');mkdirSync(agent,{recursive:true});
      const outside=join(f.root,'outside-context');writeFileSync(outside,'Owner external.\n');
      symlinkSync(outside,join(agent,'AGENTS.MD'));
      assert.throws(()=>connectUserGateways(linked,false,['pi']),/linked|ambiguous/i);
      assert.equal(readFileSync(outside,'utf8'),'Owner external.\n');
      assert.deepEqual(readdirSync(agent),['AGENTS.MD']);
    }
  }finally{rmSync(f.root,{recursive:true,force:true})}
});

test('excluded Pi/OpenCode adapters are not resolved or probed by a Gemini-only gateway request',()=>{
  const f=setup(),oldHome=process.env.HOME,oldPi=process.env.PI_CODING_AGENT_DIR,oldXdg=process.env.XDG_CONFIG_HOME;
  try{
    process.env.HOME=f.home;process.env.PI_CODING_AGENT_DIR='relative-forbidden';process.env.XDG_CONFIG_HOME='relative-forbidden';
    mkdirSync(join(f.home,'.gemini'));
    assert.equal(connectUserGateways(f.home,false,['gemini'])[0]?.action,'create');
    assert.equal(existsSync(join(f.home,'.pi')),false);
    assert.throws(()=>connectUserGateways(f.home,true,['pi']),/absolute/i);
    assert.throws(()=>connectUserGateways(f.home,true,['opencode']),/absolute/i);
    if(process.platform!=='win32'){
      delete process.env.PI_CODING_AGENT_DIR;delete process.env.XDG_CONFIG_HOME;
      mkdirSync(join(f.home,'.pi'));symlinkSync(join(f.home,'.pi/agent'),join(f.home,'.pi/agent'));
      assert.equal(connectUserGateways(f.home,false,['gemini'])[0]?.action,'unchanged');
    }
  }finally{
    for(const [key,value] of [['HOME',oldHome],['PI_CODING_AGENT_DIR',oldPi],['XDG_CONFIG_HOME',oldXdg]] as const){if(value===undefined)delete process.env[key];else process.env[key]=value}
    rmSync(f.root,{recursive:true,force:true});
  }
});

test('gateway mutation authority is rechecked after transform and before publication',()=>{
  const f=setup();
  try{
    const file=join(f.project,'AGENTS.md'),owner='Exact owner.\n';writeFileSync(file,owner);
    let authority=true;
    assert.throws(()=>editNativeInstruction(file,false,'fixture-selected-authority',content=>{
      authority=false;return content+'Unadmitted replacement.';
    },()=>{if(!authority)throw new Error('Fixture selected authority changed.')}),/selected authority changed/i);
    assert.equal(readFileSync(file,'utf8'),owner);
    assert.deepEqual(readdirSync(f.project),['AGENTS.md']);
    assert.equal(editNativeInstruction(file,false,'fixture-selected-authority-retry',content=>content,()=>{}),'unchanged');
  }finally{rmSync(f.root,{recursive:true,force:true})}
});

test('Codex disconnect removes exactly the managed marker block, never any owner line endings',()=>{
  const f=setup();
  try{
    for(let n=0;n<4;n++){
      const path=join(f.root,'codex-owner-'+n,'AGENTS.md');mkdirSync(join(f.root,'codex-owner-'+n));
      const owner='Owner exact.'+'\n'.repeat(n);writeFileSync(path,owner);
      connectCodex(path,false);
      const configured=readFileSync(path,'utf8');
      assert.ok(configured.startsWith(owner));
      const begin=configured.indexOf('<!-- harness-buddy:begin -->'),end=configured.indexOf('<!-- harness-buddy:end -->')+'<!-- harness-buddy:end -->'.length;
      assert.ok(begin>=owner.length);
      disconnectCodex(path);
      assert.equal(readFileSync(path,'utf8'),configured.slice(0,begin)+configured.slice(end));
      assert.ok(readFileSync(path,'utf8').startsWith(owner));
    }
  }finally{rmSync(f.root,{recursive:true,force:true})}
});


test('Windows managed rule refuses same-byte same-DACL replacement at actual no-op backup boundary',{skip:process.platform!=='win32'},()=>{
  const f=setup(),originalOpen=fs.openSync;
  try{
    const folder=join(f.home,'.pi','agent');mkdirSync(folder,{recursive:true});
    const file=join(folder,'AGENTS.md');
    const first=wireCapability(f.item.id,'pi',f.home,f.data);
    assert.equal(first.target,folder);
    const bytes=readFileSync(file),acl=windowsPrivateAcl(file),identity=physical(file);
    assert.ok(acl);
    const stage=join(folder,'.authored-independent-owner');
    fs.closeSync(originalOpen(stage,'wx',0o600));
    prepareWindowsAclReplacement(stage,acl);
    writeFileSync(stage,bytes);
    assert.equal(windowsPrivateAcl(stage),acl);
    const backups=join(f.data,'backups');
    const firstBackup=join(backups,'capability-wire-'+first.transaction+'.json');
    const firstBytes=readFileSync(firstBackup),firstConfirmation=readFileSync(firstBackup+'.confirmed');
    let competed=false,replacementBackup='';
    fs.openSync=(path:fs.PathLike,flags:fs.OpenMode,mode?:fs.Mode|null)=>{
      if(!competed&&typeof path==='string'&&path.startsWith(join(backups,'capability-wire-'))&&path.endsWith('.json')&&flags==='wx'){
        competed=true;replacementBackup=path;
        fs.openSync=originalOpen;syncBuiltinESMExports();
        // Real native same-parent replacement, exact unchanged bytes and DACL,
        // at the backup open after snapshot owner capture and before publication.
        replaceWindowsAclFile(stage,file,acl,bytes,bytes);
      }
      return originalOpen(path,flags,mode);
    };
    syncBuiltinESMExports();
    assert.throws(()=>wireCapability(f.item.id,'pi',f.home,f.data),(error:unknown)=>{
      assert.ok(error instanceof Error);assert.match(error.message,/Native checked publication did not complete/);
      assert.ok(error.cause instanceof Error);assert.match(error.cause.message,changedOwnerError);return true;
    });
    assert.equal(competed,true);
    assert.notDeepEqual(physical(file),identity);
    assert.equal(windowsPrivateAcl(file),acl);
    assert.deepEqual(readFileSync(file),bytes);
    assert.ok(existsSync(replacementBackup));
    assert.equal(existsSync(replacementBackup+'.confirmed'),false);
    // Mutation-boundary uncertainty keeps the shared native recovery fence.
    // Neither the failed new transaction nor the original confirmation is consumed.
    assert.throws(()=>restoreWiring(first.transaction,f.data,f.home),/busy|recovery/i);
    assert.deepEqual(readFileSync(file),bytes);
    assert.deepEqual(readFileSync(firstBackup),firstBytes);
    assert.deepEqual(readFileSync(firstBackup+'.confirmed'),firstConfirmation);
  }finally{fs.openSync=originalOpen;syncBuiltinESMExports();rmSync(f.root,{recursive:true,force:true});}
});
