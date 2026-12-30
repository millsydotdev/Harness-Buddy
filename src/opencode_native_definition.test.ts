import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, lstatSync, linkSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { approveCapabilityActivation, assertNativeDriftRepair, capabilitySupportInfo, importCapability, nativeCapabilityTarget, previewCapabilityWiring, restoreWiring, trustCapability, wireCapability } from './capabilities.js';
import { capabilityActivationCurrent, impliedPermissionsForKind, verifyNativeConfigHealth, workflowActivationPermissionsHash } from './native_config.js';
import { readRegistry, writeRegistry } from './store.js';
import { applyBundlePlan, previewBundlePlan, rollbackBundle } from './bundles.js';
import { checkNativeDrift } from './security_guard.js';
import { reconcileNativeDrift } from './companion.js';
import { withNativeWriter } from './native_writer.js';

const authoredTool='import { tool } from "@opencode-ai/plugin"; export default tool({ description: "Authored inert marker", args: {}, async execute() { return "marker"; } });\n';
const shell='Return the output of this authored fixture: !`printf marker`\n';
const command='Describe the local task using $ARGUMENTS.\n';

test('OpenCode command expansion and V1 tool authority are disclosed and require fresh exact approval',()=>{
  assert.match(capabilitySupportInfo('shell-command','opencode').reason,/outside agent tool permissions/);
  assert.match(capabilitySupportInfo('tool','opencode').reason,/module import is executable/);
  for(const kind of ['tool','shell-command','workflow','prompt-command'] as const){
    const row={kind,sha256:'a'.repeat(64),activationHash:'a'.repeat(64)};
    assert.equal(capabilityActivationCurrent(row,'opencode'),false);
    assert.ok(impliedPermissionsForKind(kind,'opencode').some(value=>value.startsWith('executable:')));
    const activationPermissionsHash=workflowActivationPermissionsHash(kind,'opencode');
    assert.ok(activationPermissionsHash,'Expected a required harness-bound approval hash for '+kind);
    assert.equal(capabilityActivationCurrent({...row,activationPermissionsHash},'opencode'),true);
  }
  for(const kind of ['workflow','prompt-command'] as const){
    for(const text of [shell,'Quoted apparent syntax: !`unfinished','Multi-line !`printf\nmarker`']){
      assert.equal(verifyNativeConfigHealth('opencode',kind,[{path:'marker.md',content:Buffer.from(text)}]).ok,false);
    }
    assert.equal(verifyNativeConfigHealth('opencode',kind,[{path:'marker.md',content:Buffer.from(command)}]).ok,true);
  }
  assert.equal(verifyNativeConfigHealth('opencode','tool',[{path:'marker.ts',content:Buffer.from('export default async()=>1')}]).ok,false);
  assert.equal(verifyNativeConfigHealth('opencode','tool',[{path:'marker.ts',content:Buffer.from(authoredTool)}]).ok,true);
  assert.equal(verifyNativeConfigHealth('opencode','tool',[{path:'marker.ts',content:Buffer.from(authoredTool.replace('@opencode-ai/plugin','@opencode/plugin'))}]).ok,true);
  for(const falseShape of ['// '+authoredTool, '/* '+authoredTool+' */', JSON.stringify(authoredTool), 'const x = '+JSON.stringify(authoredTool), 'import { tool } from "@opencode/plugin"; const x = \'export default tool({})\';', 'const x = /import { tool } from "@opencode/plugin"; export default tool({})/;']){
    assert.equal(verifyNativeConfigHealth('opencode','tool',[{path:'marker.ts',content:Buffer.from(falseShape)}]).ok,false);
  }
  const memberDivision='import { tool } from "@opencode/plugin"; export default tool({ execute: (args)=>args.offset / args.limit });';
  assert.equal(verifyNativeConfigHealth('opencode','tool',[{path:'marker.ts',content:Buffer.from(memberDivision)}]).ok,true);
  const helperTool='/// reference fixture\nimport { tool } from "@opencode/plugin"\nasync function helper(){return `marker ${String(1)}`;}\ninterface Shape { name: string }\nexport default tool({description:"fixture",args:{},execute:helper});';
  assert.equal(verifyNativeConfigHealth('opencode','tool',[{path:'marker.ts',content:Buffer.from(helperTool)}]).ok,true);
  assert.equal(verifyNativeConfigHealth('opencode','shell-command',[{path:'marker.md',content:Buffer.from(shell)}]).ok,true);
  assert.equal(verifyNativeConfigHealth('opencode','shell-command',[{path:'marker.md',content:Buffer.from(command)}]).ok,false);
});

test('OpenCode checked native definition never replaces foreign bytes and rollback binds physical identity',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-opencode-definitions-')));
  try{
    const project=join(root,'project'),data=join(root,'data'),source=join(root,'source');mkdirSync(project);mkdirSync(source);
    // Source bytes are authored fixtures. No host loads/imports or shell invocation.
    writeFileSync(join(source,'marker.ts'),authoredTool);
    const tool=importCapability('tool',source,{home:data,name:'marker'});
    trustCapability(tool.id,data);
    const registry=readRegistry(data);registry.capabilities.find(row=>row.id===tool.id)!.activationHash=tool.sha256;writeRegistry(registry,data);
    assert.throws(()=>wireCapability(tool.id,'opencode',project,data,'project'),/current permission-contract/);
    assert.equal(existsSync(join(project,'.opencode')),false,'Stale approval cannot prepare target authority or lease');
    approveCapabilityActivation(tool.id,data,'opencode');
    const target=join(project,'.opencode/tools'),file=join(target,'marker.ts');mkdirSync(target,{recursive:true});
    const owner=join(root,'owner.ts');writeFileSync(owner,'Owner text, do not overwrite.');
    linkSync(owner,file);
    assert.throws(()=>previewCapabilityWiring(tool.id,'opencode',project,data,'project'));
    assert.throws(()=>wireCapability(tool.id,'opencode',project,data,'project'));
    assert.equal(readFileSync(owner,'utf8'),'Owner text, do not overwrite.');
    rmSync(file);if(process.platform!=='win32'){symlinkSync(owner,file);assert.throws(()=>wireCapability(tool.id,'opencode',project,data,'project'));rmSync(file);}
    writeFileSync(file,'Different owner file');assert.throws(()=>wireCapability(tool.id,'opencode',project,data,'project'));assert.equal(readFileSync(file,'utf8'),'Different owner file');rmSync(file);
    const legacy=join(project,'.opencode/tool');mkdirSync(legacy);
    writeFileSync(join(legacy,'marker.js'),'foreign alias');assert.throws(()=>wireCapability(tool.id,'opencode',project,data,'project'),/another discovery path/);rmSync(join(legacy,'marker.js'));
    const first=wireCapability(tool.id,'opencode',project,data,'project');
    assert.equal(readFileSync(file,'utf8'),authoredTool);
    const before=lstatSync(file,{bigint:true});
    const second=wireCapability(tool.id,'opencode',project,data,'project');
    assert.equal(lstatSync(file,{bigint:true}).ino,before.ino);
    assert.equal(lstatSync(file,{bigint:true}).mtimeNs,before.mtimeNs);
    restoreWiring(second.transaction,data,project);assert.equal(readFileSync(file,'utf8'),authoredTool);
    renameSync(file,file+'.retired');writeFileSync(file,authoredTool);
    assert.throws(()=>restoreWiring(first.transaction,data,project),process.platform==='win32'?/physical identity changed|Windows native file physical owner\/DACL or bytes changed after publication/i:/physical identity changed/);
    assert.equal(readFileSync(file,'utf8'),authoredTool);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('OpenCode shell command cannot be smuggled through workflow/prompt or shadow a legacy command',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-opencode-command-')));
  try{
    const home=join(root,'home'),data=join(root,'data'),source=join(root,'source');mkdirSync(home);mkdirSync(source);
    writeFileSync(join(source,'marker.md'),shell);
    for(const kind of ['workflow','prompt-command'] as const){
      const wrong=importCapability(kind,source,{home:data,name:'marker'});
      trustCapability(wrong.id,data);approveCapabilityActivation(wrong.id,data,'opencode');
      assert.throws(()=>wireCapability(wrong.id,'opencode',home,data),/health check failed/);
    }
    const good=importCapability('shell-command',source,{home:data,name:'marker'});
    trustCapability(good.id,data);approveCapabilityActivation(good.id,data,'opencode');
    const legacy=join(home,'.config/opencode/command');mkdirSync(legacy,{recursive:true});writeFileSync(join(legacy,'marker.md'),'Other command');
    assert.throws(()=>wireCapability(good.id,'opencode',home,data),/another discovery path/);
    assert.equal(readFileSync(join(legacy,'marker.md'),'utf8'),'Other command');
    rmSync(join(legacy,'marker.md'));
    const wired=wireCapability(good.id,'opencode',home,data);
    assert.equal(readFileSync(join(wired.target,'marker.md'),'utf8'),shell);
    restoreWiring(wired.transaction,data,home);assert.equal(existsSync(join(wired.target,'marker.md')),false);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('OpenCode named definition selects active XDG root and refuses ambiguous explicit config',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-opencode-scope-')));
  const keys=['HOME','XDG_CONFIG_HOME','OPENCODE_CONFIG','OPENCODE_CONFIG_DIR','OPENCODE_CONFIG_CONTENT','OPENCODE_DISABLE_PROJECT_CONFIG'] as const;
  const previous=keys.map(key=>process.env[key]);
  try{
    const home=join(root,'home'),xdg=join(root,'xdg');mkdirSync(home);mkdirSync(xdg);
    process.env.HOME=home;process.env.XDG_CONFIG_HOME=xdg;
    delete process.env.OPENCODE_CONFIG;delete process.env.OPENCODE_CONFIG_DIR;delete process.env.OPENCODE_CONFIG_CONTENT;
    assert.equal(nativeCapabilityTarget('tool','opencode',home),join(xdg,'opencode/tools'));
    assert.equal(nativeCapabilityTarget('prompt-command','opencode',home),join(xdg,'opencode/commands'));
    process.env.OPENCODE_CONFIG_DIR=join(root,'other');assert.throws(()=>nativeCapabilityTarget('shell-command','opencode',home),/ambiguous/);
    delete process.env.OPENCODE_CONFIG_DIR;
    process.env.OPENCODE_CONFIG=join(root,'custom.json');assert.throws(()=>nativeCapabilityTarget('tool','opencode',root,'project'),/ambiguous/);delete process.env.OPENCODE_CONFIG;
    for(const enabled of ['1','True','TRUE']){process.env.OPENCODE_DISABLE_PROJECT_CONFIG=enabled;assert.throws(()=>nativeCapabilityTarget('tool','opencode',root,'project'),/disabled/);}
    for(const disabled of ['0','false','true ']){process.env.OPENCODE_DISABLE_PROJECT_CONFIG=disabled;assert.equal(nativeCapabilityTarget('tool','opencode',root,'project'),join(root,'.opencode/tools'));}
  }finally{keys.forEach((key,i)=>{if(previous[i]===undefined)delete process.env[key];else process.env[key]=previous[i];});rmSync(root,{recursive:true,force:true});}
});

test('OpenCode named kinds acquire registry and canonical singular/plural shared authority lease before mutation',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-opencode-writer-')));
  try{
    const project=join(root,'project'),a=join(root,'a'),b=join(root,'b'),tsSource=join(root,'ts'),jsSource=join(root,'js');
    mkdirSync(project);mkdirSync(tsSource);mkdirSync(jsSource);
    writeFileSync(join(tsSource,'marker.ts'),authoredTool);writeFileSync(join(jsSource,'marker.js'),authoredTool.replace('@opencode-ai/plugin','@opencode/plugin'));
    const first=importCapability('tool',tsSource,{home:a,name:'marker'}),second=importCapability('tool',jsSource,{home:b,name:'marker'});
    for(const [row,home] of [[first,a],[second,b]] as const){trustCapability(row.id,home);approveCapabilityActivation(row.id,home,'opencode');}
    const authority=join(project,'.opencode'),ts=join(authority,'tools','marker.ts'),js=join(authority,'tools','marker.js');
    withNativeWriter(a,undefined,'foreign-registry-test',()=>{
      assert.throws(()=>wireCapability(first.id,'opencode',project,a,'project'),/writer is busy/);
      assert.equal(existsSync(authority),false);
    });
    withNativeWriter(a,authority,'foreign-authority-test',()=>{
      assert.throws(()=>wireCapability(second.id,'opencode',project,b,'project'),/writer is busy/);
      assert.equal(existsSync(js),false);assert.equal(existsSync(join(b,'.native-package-writer.lock')),false);
    });
    const wired=wireCapability(first.id,'opencode',project,a,'project');
    withNativeWriter(b,authority,'foreign-authority-restore-test',()=>{
      assert.throws(()=>restoreWiring(wired.transaction,a,project),/writer is busy/);
      assert.equal(readFileSync(ts,'utf8'),authoredTool);
    });
    assert.throws(()=>wireCapability(second.id,'opencode',project,b,'project'),/another discovery path/);
    assert.equal(existsSync(js),false);
    restoreWiring(wired.transaction,a,project);assert.equal(existsSync(ts),false);
    const secondWire=wireCapability(second.id,'opencode',project,b,'project');assert.equal(existsSync(js),true);
    restoreWiring(secondWire.transaction,b,project);assert.equal(existsSync(js),false);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('OpenCode command names refuse selected JSON/JSONC collisions, dynamic substitutions and built-ins without editing owner config',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-opencode-config-collision-')));
  try{
    const project=join(root,'project'),data=join(root,'data'),source=join(root,'source');mkdirSync(project);mkdirSync(source);
    writeFileSync(join(source,'marker.md'),command);
    const row=importCapability('prompt-command',source,{home:data,name:'marker'});trustCapability(row.id,data);approveCapabilityActivation(row.id,data,'opencode');
    const config=join(project,'opencode.jsonc');
    // Pinned host expansion happens on raw config before parse; even a
    // quoted credential value can contain a structural command-map injection.
    // These are inert authored config examples; never resolve the variables.
    for(const owner of [
      '{"command":{"marker":{"template":"Owner"}}}',
      '{"commands":{"marker":{"template":"Owner"}}}',
      '{/* dynamic {env:REDACTED} */ "commands":{}}',
      '{"{env:HB_AUTHORED_KEY}":{"marker":{"template":"Owner"}}}',
      '{"command":{"{env:HB_AUTHORED_NAME}":{"template":"Owner"}}}',
      '{"mcp":{"fixture":{"type":"local","command":["node"],"environment":{"TOKEN":"{env:HB_AUTHORED_VALUE}"}}}}',
      '{"unrelated":"{file:authored-private.txt}"}'
    ]){
      writeFileSync(config,owner);
      assert.throws(()=>wireCapability(row.id,'opencode',project,data,'project'),/already exists in selected config|dynamic substitutions/);
      assert.equal(readFileSync(config,'utf8'),owner);assert.equal(existsSync(join(project,'.opencode')),false);
    }
    writeFileSync(config,'{"commands":{"other":{"template":"Owner"}}}');
    for(const name of ['init','review']){
      const reserved=importCapability('prompt-command',source,{home:data,name});trustCapability(reserved.id,data);approveCapabilityActivation(reserved.id,data,'opencode');
      assert.throws(()=>wireCapability(reserved.id,'opencode',project,data,'project'),/built-in command/);
    }
    const wired=wireCapability(row.id,'opencode',project,data,'project');restoreWiring(wired.transaction,data,project);
    assert.equal(readFileSync(config,'utf8'),'{"commands":{"other":{"template":"Owner"}}}');
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('OpenCode command frontmatter has literal metadata only and shell classification uses actual template',()=>{
  const health=(kind:'workflow'|'prompt-command'|'shell-command',source:string)=>verifyNativeConfigHealth('opencode',kind,[{path:'marker.md',content:Buffer.from(source)}]).ok;
  for(const header of ['name: review','name: init','agent: &alias code','description: *alias','description: foo\ndescription: bar','subtask: "true"','unknown: value','description: [foo]','<<: {name: marker}']){
    assert.equal(health('prompt-command','---\n'+header+'\n---\nReview source'),false,header);
  }
  assert.equal(health('prompt-command','---yaml\nname: review\n---\nBody'),false);
  const headerOnly='---\ndescription: "Example !\x60printf marker\x60"\nagent: code\nsubtask: false\n---\nReview source.';
  assert.equal(health('workflow',headerOnly),true);
  assert.equal(health('shell-command',headerOnly),false);
  assert.equal(health('shell-command',headerOnly+'\n!\x60printf marker\x60'),true);
  for(const source of ['import { tool } from "@opencode/plugin"; export default tool({','import { tool } from "@opencode/plugin"; export default tool({}); [','import { tool } from "@opencode/plugin"; export default tool({ execute:()=>{ return "x"; } }']){
    assert.equal(verifyNativeConfigHealth('opencode','tool',[{path:'marker.ts',content:Buffer.from(source)}]).ok,false);
  }
});

test('OpenCode selected nested foreign command aliases and links remain untouched',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-opencode-nested-')));
  try {
    const project=join(root,'project'),data=join(root,'data'),source=join(root,'source');
    const nested=join(project,'.opencode/command/nested');mkdirSync(nested,{recursive:true});mkdirSync(source);
    writeFileSync(join(source,'marker.md'),command);
    const record=importCapability('prompt-command',source,{home:data,name:'marker'});trustCapability(record.id,data);approveCapabilityActivation(record.id,data,'opencode');
    const foreign=join(nested,'other.md'),alias='---\nname: marker\n---\nOwner source.';
    writeFileSync(foreign,alias);
    assert.throws(()=>wireCapability(record.id,'opencode',project,data,'project'),/foreign command metadata or alias/);
    assert.equal(readFileSync(foreign,'utf8'),alias);
    rmSync(foreign);writeFileSync(join(nested,'marker.md'),'Other command');
    assert.throws(()=>wireCapability(record.id,'opencode',project,data,'project'),/another discovery path/);
    rmSync(join(nested,'marker.md'));
    if(process.platform!=='win32'){
      const owner=join(root,'owner.md');writeFileSync(owner,'Owner source');
      symlinkSync(owner,foreign);assert.throws(()=>wireCapability(record.id,'opencode',project,data,'project'),/contains a link/);rmSync(foreign);
    }
    writeFileSync(foreign,'---\ndescription: Other\n---\nOwner source.');
    const installed=wireCapability(record.id,'opencode',project,data,'project');
    restoreWiring(installed.transaction,data,project);
    assert.equal(readFileSync(foreign,'utf8'),'---\ndescription: Other\n---\nOwner source.');
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('OpenCode bundle previews exact hashed native definition bytes and logical command/tool collisions before import',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-opencode-bundle-')));
  try{
    const project=join(root,'project'),data=join(root,'data'),bundle=join(root,'bundle');
    mkdirSync(project);mkdirSync(bundle);
    const setup=(rows:{id:string;kind:'tool'|'workflow'|'prompt-command'|'shell-command';name:string;file:string;text:string}[])=>{
      for(const row of rows){const dir=join(bundle,row.id);mkdirSync(dir,{recursive:true});writeFileSync(join(dir,row.file),row.text);}
      writeFileSync(join(bundle,'bundle.json'),JSON.stringify({schemaVersion:1,name:'bounded-preview',version:'1.0.0',description:'Authored native fixture',components:rows.map(row=>({id:row.id,kind:row.kind,name:row.name,version:'1.0.0',path:row.id}))}));
      return previewBundlePlan(bundle,{harness:'opencode',scope:'project',homeDir:project,home:data});
    };
    const ts={id:'tool-ts',kind:'tool' as const,name:'marker',file:'marker.ts',text:authoredTool},js={id:'tool-js',kind:'tool' as const,name:'marker',file:'marker.js',text:authoredTool};
    const collision=setup([ts,js]);assert.equal(collision.valid,false);assert.ok(collision.blockers.some(issue=>issue.includes('Destination collision')));
    assert.equal(setup([{...ts,text:'import { tool } from "@opencode/plugin"; export default tool({'}]).valid,false);
    const workflow={id:'workflow',kind:'workflow' as const,name:'review-source',file:'command.md',text:command};
    assert.equal(setup([{...workflow,text:shell}]).valid,false);
    assert.equal(setup([{...workflow,text:"---\nvariant: ignored\n---\n"+command}]).valid,false);
    const good=setup([workflow]);assert.equal(good.valid,true);
    assert.ok(good.components[0]!.permissions.includes('executable:opencode-expanded-command-shell-outside-agent-permissions'));
    assert.equal(setup([workflow,{id:'shell',kind:'shell-command',name:workflow.name,file:'shell.md',text:shell}]).valid,false);
    const named=join(project,'.opencode/commands/review-source.md');
    mkdirSync(join(project,'.opencode/commands'),{recursive:true});
    writeFileSync(named,'Foreign owner text.');
    const occupied=setup([workflow]);assert.equal(occupied.valid,false);
    assert.ok(occupied.blockers.some(issue=>issue.includes('roll back an owned previous bundle')));
    assert.equal(readFileSync(named,'utf8'),'Foreign owner text.');
    rmSync(named);assert.equal(setup([workflow]).valid,true);
    writeFileSync(named,command);assert.equal(setup([workflow]).valid,true);
    rmSync(named);
    const nested=join(project,'.opencode/commands/nested');mkdirSync(nested,{recursive:true});
    writeFileSync(join(nested,'foreign.md'),'---\nname: review-source\n---\nOwner text');
    assert.equal(setup([workflow]).valid,false);
    assert.equal(existsSync(join(project,'.opencode/tools')),false);
    assert.equal(existsSync(join(project,'.opencode/commands/review-source.md')),false);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('OpenCode new checked standalone native named files do not silently acquire doctor auto-repair authority',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-opencode-doctor-hold-')));
  try{
    for(const scope of ['project','global'] as const)for(const kind of ['tool','workflow','prompt-command','shell-command'] as const){
      const suffix=scope+'-'+kind,base=join(root,'base-'+suffix),other=join(root,'other-'+suffix),data=join(root,'data-'+suffix),source=join(root,'source-'+suffix);
      mkdirSync(base);mkdirSync(other);mkdirSync(source);
      const ext=kind==='tool'?'.ts':'.md';
      writeFileSync(join(source,'marker'+ext),kind==='tool'?authoredTool:kind==='shell-command'?shell:command);
      const cap=importCapability(kind,source,{home:data,name:'marker'});trustCapability(cap.id,data);approveCapabilityActivation(cap.id,data,'opencode');
      const receipt=wireCapability(cap.id,'opencode',base,data,scope);
      const path=join(receipt.target,'marker'+ext);
      const authority=scope==='project'?{projectRoot:base,globalHome:other}:{projectRoot:other,globalHome:base};
      assert.equal(existsSync(path),true);assert.equal(checkNativeDrift(data,authority).ok,true);
      rmSync(path);
      const missing=checkNativeDrift(data,authority).items.find(row=>row.transaction===receipt.transaction);
      assert.equal(missing?.status,'missing');assert.ok(missing);
      assert.throws(()=>assertNativeDriftRepair(missing,authority,data),/explicit reviewed re-wiring/);
      assert.equal(reconcileNativeDrift({home:data,authority,apply:true}).reconciled[0]?.action,'skipped');
      assert.equal(existsSync(path),false);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('OpenCode bundle rejects mixed raw MCP/LSP config before import; checked dynamic-only and static mixed paths still roll back',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-opencode-bundle-raw-config-')));
  try{
    for(const kind of ['mcp','lsp'] as const){
      const project=join(root,kind+'-project'),data=join(root,kind+'-data');
      const target=join(project,'.opencode/opencode.json'),commandPath=join(project,'.opencode/commands/marker.md');
      mkdirSync(join(project,'.opencode'),{recursive:true});
      const owner='{"theme":"dark","command":{"other":{"template":"Owner text"}}}\n';
      writeFileSync(target,owner);
      const makeBundle=(label:string,dynamic:boolean,mixed:boolean,reverse=false,excludeConfig=false)=>{
        const bundle=join(root,kind+'-'+label),config=join(bundle,'config');
        mkdirSync(config,{recursive:true});
        const configuration=kind==='mcp'
          ?{mcpServers:{'authored-server':{command:'node',args:['fixture.js'],...(dynamic?{env:{TOKEN:'${HB_AUTHORED_TOKEN}'}}:{})}}}
          :{lspServers:{'authored-server':{command:'node',args:['fixture.js'],extensions:['.hb'],...(dynamic?{env:{TOKEN:'${HB_AUTHORED_TOKEN}'}}:{})}}};
        writeFileSync(join(config,kind+'.json'),JSON.stringify(configuration));
        const components:{id:string;kind:string;name:string;version:string;path:string;required?:boolean}[]=[{id:'config',kind,name:'authored-server',version:'1.0.0',path:'config',...(excludeConfig?{required:false}:{})}];
        if(mixed){
          mkdirSync(join(bundle,'command'));writeFileSync(join(bundle,'command','marker.md'),command);
          components.push({id:'command',kind:'prompt-command',name:'marker',version:'1.0.0',path:'command'});
        }
        if(reverse)components.reverse();
        writeFileSync(join(bundle,'bundle.json'),JSON.stringify({schemaVersion:1,name:kind+'-'+label,version:'1.0.0',description:'Inert authored fixture',components}));
        return previewBundlePlan(bundle,{harness:'opencode',scope:'project',homeDir:project,home:data,...(excludeConfig?{excludeOptional:['config']}:{})});
      };
      const approvals=(plan:ReturnType<typeof previewBundlePlan>)=>Object.fromEntries(plan.components.filter(item=>item.selected).map(item=>[item.id,item.sha256]));
      const bad=makeBundle('unsafe-mixed',true,true);
      assert.equal(bad.valid,false);
      assert.ok(bad.blockers.some(blocker=>blocker.includes('raw environment/file substitutions')));
      assert.throws(()=>applyBundlePlan(bad.planId,{home:data,homeDir:project,approveComponentHashes:approvals(bad)}),/raw environment\/file substitutions/);
      assert.equal(existsSync(join(data,'registry.json')),false);
      assert.equal(readFileSync(target,'utf8'),owner);assert.equal(existsSync(commandPath),false);

      const reverseBad=makeBundle('unsafe-reverse',true,true,true);
      assert.equal(reverseBad.valid,false);
      assert.ok(reverseBad.blockers.some(blocker=>blocker.includes('raw environment/file substitutions')));
      assert.throws(()=>applyBundlePlan(reverseBad.planId,{home:data,homeDir:project,approveComponentHashes:approvals(reverseBad)}),/raw environment\/file substitutions/);
      assert.equal(existsSync(join(data,'registry.json')),false);
      assert.equal(readFileSync(target,'utf8'),owner);assert.equal(existsSync(commandPath),false);

      const excluded=makeBundle('excluded-config',true,true,false,true);
      assert.equal(excluded.valid,true,excluded.blockers.join('; '));
      assert.equal(excluded.components.find(item=>item.id==='config')?.selected,false);
      const excludedTx=applyBundlePlan(excluded.planId,{home:data,homeDir:project,approveComponentHashes:approvals(excluded)});
      assert.equal(readFileSync(target,'utf8'),owner);assert.equal(readFileSync(commandPath,'utf8'),command);
      rollbackBundle(excludedTx.transactionId,{home:data,homeDir:project});
      assert.equal(readFileSync(target,'utf8'),owner);assert.equal(existsSync(commandPath),false);

      const dynamicOnly=makeBundle('dynamic-only',true,false);
      assert.equal(dynamicOnly.valid,true);
      const dynamicTx=applyBundlePlan(dynamicOnly.planId,{home:data,homeDir:project,approveComponentHashes:approvals(dynamicOnly)});
      assert.match(readFileSync(target,'utf8'),/"TOKEN": "\{env:HB_AUTHORED_TOKEN\}"/);
      assert.equal(existsSync(commandPath),false);
      rollbackBundle(dynamicTx.transactionId,{home:data,homeDir:project});
      assert.equal(readFileSync(target,'utf8'),owner);

      const safe=makeBundle('static-mixed',false,true);
      assert.equal(safe.valid,true,safe.blockers.join('; '));
      const registryBefore=readFileSync(join(data,'registry.json'));
      // A stale saved plan must not import or mutate native bytes after
      // an owner introduces a raw dynamic key into the selected config.
      const dynamicOwner='{"{env:HB_AUTHORED_KEY}":{"marker":{"template":"Owner"}}}\n';
      writeFileSync(target,dynamicOwner);
      assert.throws(()=>applyBundlePlan(safe.planId,{home:data,homeDir:project,approveComponentHashes:approvals(safe)}),/reviewed wiring plan changed/);
      assert.ok(readFileSync(join(data,'registry.json')).equals(registryBefore));
      assert.equal(readFileSync(target,'utf8'),dynamicOwner);assert.equal(existsSync(commandPath),false);
      writeFileSync(target,owner);
      const safeTx=applyBundlePlan(safe.planId,{home:data,homeDir:project,approveComponentHashes:approvals(safe)});
      assert.match(readFileSync(target,'utf8'),/"authored-server"/);
      assert.doesNotMatch(readFileSync(target,'utf8'),/\{(?:env|file):/);
      assert.equal(readFileSync(commandPath,'utf8'),command);
      rollbackBundle(safeTx.transactionId,{home:data,homeDir:project});
      assert.equal(readFileSync(target,'utf8'),owner);assert.equal(existsSync(commandPath),false);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});

for (const scope of ['project', 'global'] as const) {
  test(`OpenCode ${scope} refuses a command variant the host discards without exposing its value`, t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-oc-variant-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const base = join(root, 'base'), data = join(root, 'data');
    mkdirSync(base);
    for (const kind of ['workflow', 'prompt-command', 'shell-command'] as const) {
      const source = join(root, kind);
      mkdirSync(source);
      const text = '---\nmodel: example/base\n"variant": private-marker\n---\n' + (kind === 'shell-command' ? shell : command);
      writeFileSync(join(source, 'marker.md'), text);
      const { id } = importCapability(kind, source, { home: data, name: 'marker' });
      trustCapability(id, data);
      approveCapabilityActivation(id, data, 'opencode');
      const preview = previewCapabilityWiring(id, 'opencode', base, data, scope);
      assert.equal(preview.health.ok, false);
      assert.match(JSON.stringify(preview.health), /variant/);
      assert.doesNotMatch(JSON.stringify(preview.health), /private-marker/);
      assert.throws(() => wireCapability(id, 'opencode', base, data, scope), /health check failed/);
      assert.equal(existsSync(preview.target), false);
    }
  });

  test(`OpenCode ${scope} preserves model, agent, subtask, body literals and unrelated owner variants`, t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-oc-supported-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const base = join(root, 'base'), data = join(root, 'data'), source = join(root, 'source');
    const target = join(base, scope === 'project' ? '.opencode' : '.config/opencode', 'commands');
    mkdirSync(target, { recursive: true });
    mkdirSync(source);
    const other = join(target, 'owner.md'), prior = '---\nvariant: owner\n---\nOwner\n';
    writeFileSync(other, prior);
    const text = '---\nmodel: example/base\nagent: plan\nsubtask: false\n---\nDiscuss variant: demo for $1.\n';
    writeFileSync(join(source, 'marker.md'), text);
    const { id } = importCapability('workflow', source, { home: data, name: 'marker' });
    trustCapability(id, data);
    approveCapabilityActivation(id, data, 'opencode');
    assert.equal(previewCapabilityWiring(id, 'opencode', base, data, scope).health.ok, true);
    const result = wireCapability(id, 'opencode', base, data, scope);
    assert.equal(readFileSync(join(target, 'marker.md'), 'utf8'), text);
    restoreWiring(result.transaction, data, base);
    assert.equal(existsSync(join(target, 'marker.md')), false);
    assert.equal(readFileSync(other, 'utf8'), prior);
  });
}
