import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseClaudeWorkflow, inspectClaudePluginWorkflows } from './claude_workflow.js';
import { parseGooseRecipe } from './goose_recipe.js';
import { importCapability, trustCapability, approveCapabilityActivation, nativeCapabilityTarget, previewCapabilityWiring, wireCapability, restoreWiring } from './capabilities.js';
import { capabilityActivationCurrent, impliedPermissionsForKind, nativeWorkflowDefinitionPath, verifyNativeConfigHealth, workflowActivationPermissionsHash } from './native_config.js';
import { readRegistry,writeRegistry } from './store.js';
import { applyBundlePlan,previewBundlePlan } from './bundles.js';
import { checkNativeDrift } from './security_guard.js';
import { reconcileNativeDrift } from './companion.js';

const authoredWorkflow = (name:string): string => "export const meta = { name: '"+name+"', description: 'Authored native workflow fixture', };\nreturn 'HB_AUTHORED_NATIVE_WORKFLOW_MARKER';\n";
const authoredRecipe = "version: 1.0.0\ntitle: Authored recipe\ndescription: Check only the authored marker\ninstructions: Return the supplied marker verbatim.\nprompt: '{{marker}}'\nparameters:\n  - key: marker\n    input_type: string\n    requirement: optional\n    description: Authored inert marker\n    default: HB_AUTHORED_RECIPE_MARKER\n";

test('Claude literal workflow metadata preserves a native script without evaluating its body',()=>{
  const text = authoredWorkflow('fixture');
  assert.deepEqual(parseClaudeWorkflow(text,'fixture'),{name:'fixture',description:'Authored native workflow fixture'});
  assert.equal(parseClaudeWorkflow("export const meta = {'description':'Quoted',name:'fixture'}\nreturn 'marker'\n").name,'fixture');
  for (const invalid of [
    "export const meta = {name: identifier,description:'x'};\nreturn 'no';",
    "const x=1; export const meta={name:'fixture',description:'x'};\nreturn 'no';",
    "export const meta={name:'fixture',name:'duplicate',description:'x'};\nreturn 'no';",
    "export const meta={name:'fixture',description:'x',...dynamic};\nreturn 'no';",
    "export const meta={name:'fixture',description:'x'}\n+ dynamic;\nreturn 'no';",
    "export const meta={name:'fixture',description:'x'};",
  ]) assert.throws(()=>parseClaudeWorkflow(invalid),/Claude workflow/);
  for (const boundary of ['\r','\u2028','\u2029']) {
    assert.throws(()=>parseClaudeWorkflow('// comment'+boundary+"globalThis.HB_UNAPPROVED=1;\n"+text),/Claude workflow/);
    assert.deepEqual(parseClaudeWorkflow('// comment'+boundary+text),{name:'fixture',description:'Authored native workflow fixture'});
  }
  assert.throws(()=>parseClaudeWorkflow(text,'different'),/Claude workflow/);
  assert.equal(verifyNativeConfigHealth('claude','workflow',[{path:'fixture.md',content:Buffer.from(text)}]).ok,false);
  const health = verifyNativeConfigHealth('claude','workflow',[{path:'fixture.js',content:Buffer.from(text)}]);
  assert.equal(health.ok,true);
  assert.ok(health.checks.some(c=>c.detail.includes('execution and host discovery are unverified')));
});

test('Claude plugin workflow inventory uses namespace and custom paths replace default, not a claimed native load',()=>{
  const files = new Map([
    ['workflows/default.js',authoredWorkflow('default-fixture')],
    ['custom/alternate.js',authoredWorkflow('alternate-fixture')],
  ]);
  assert.deepEqual(inspectClaudePluginWorkflows({name:'hb-fixture'},files).map(x=>x.slashCommand),['/hb-fixture:default-fixture']);
  assert.deepEqual(inspectClaudePluginWorkflows({name:'hb-fixture',workflows:['./custom/']},files).map(x=>x.slashCommand),['/hb-fixture:alternate-fixture']);
  assert.throws(()=>inspectClaudePluginWorkflows({name:'hb-fixture',workflows:'../outside.js'},files),/invalid component path/);
  assert.throws(()=>inspectClaudePluginWorkflows({name:'hb-fixture',workflows:'custom/alternate.js'},files),/invalid component path/);
  assert.throws(()=>inspectClaudePluginWorkflows({name:'hb-fixture',workflows:'./missing/'},files),/missing/);
  assert.throws(()=>inspectClaudePluginWorkflows({name:'hb-fixture',workflows:['./custom/','./custom/alternate.js']},files),/duplicate/);
  const duplicate = new Map([['workflows/a.js',authoredWorkflow('duplicate')],['workflows/b.js',authoredWorkflow('duplicate')]]);
  assert.throws(()=>inspectClaudePluginWorkflows({name:'hb-fixture'},duplicate),/Duplicate/);
});

test('Goose native YAML retains declared safe scalar parameters and refuses unapproved executable or ambiguous components',()=>{
  const parsed = parseGooseRecipe(authoredRecipe);
  assert.equal(parsed.prompt,'{{marker}}');
  assert.equal(parsed.title,'Authored recipe');
  assert.equal(verifyNativeConfigHealth('goose','workflow',[{path:'fixture.yaml',content:Buffer.from(authoredRecipe)}]).ok,true);
  for (const unsafe of [
    authoredRecipe+'\nextensions: []\n',
    authoredRecipe+'\nsub_recipes: []\n',
    authoredRecipe+'\nsettings: {goose_provider: example}\n',
    authoredRecipe+'\nretry: {}\n',
    authoredRecipe.replace('input_type: string','input_type: file'),
    authoredRecipe.replace('input_type: string','input_type: [string]'),
    authoredRecipe.replace('input_type: string','input_type: true'),
    authoredRecipe.replace('requirement: optional','requirement: [optional]'),
    authoredRecipe.replace('requirement: optional','requirement: 1'),
    authoredRecipe+'\n# {{marker}}\n',
    authoredRecipe+'\n# {% include "file" %}\n',
    authoredRecipe+'\n# {# hidden comment #}\n',
    authoredRecipe.replace('description: Authored inert marker','description: "{{marker}}"'),
    authoredRecipe.replace('description: Authored inert marker','description: "{% include file %}"'),
    authoredRecipe.replace("prompt: '{{marker}}'",'prompt: "\\u007b\\u007bmarker}}"')+'\n# {{marker}}\n',
    authoredRecipe.replace("prompt: '{{marker}}'",'prompt: "\\x7b\\x7bmarker}}"'),
    authoredRecipe.replace("prompt: '{{marker}}'","prompt: '{{missing}}'"),
    authoredRecipe.replace("prompt: '{{marker}}'","prompt: '{% include \"file\" %} {{marker}}'"),
    authoredRecipe.replace('default: HB_AUTHORED_RECIPE_MARKER','default: &x marker')+'\nactivities: [*x]\n',
    authoredRecipe+'\ntitle: Another\n',
    'title: empty\ndescription: Missing body\n',
  ]) {
    assert.throws(()=>parseGooseRecipe(unsafe),/Goose YAML recipe/);
    assert.equal(verifyNativeConfigHealth('goose','workflow',[{path:'fixture.yaml',content:Buffer.from(unsafe)}]).ok,false);
  }
  const manyOptions=(counts:number[])=>"title: Multi select\ndescription: Check\nprompt: '"+counts.map((_,i)=>"{{p"+i+"}}").join(' ')+"'\nparameters:\n"+counts.map((size,i)=>'  - key: p'+i+'\n    input_type: select\n    requirement: optional\n    description: Choose an option\n    default: o0\n    options: ['+Array.from({length:size},(_,j)=>'o'+j).join(',')+']\n').join('');
  assert.ok(parseGooseRecipe(manyOptions([32,32,32,32,32,32,8])));
  assert.throws(()=>parseGooseRecipe(manyOptions([32,32,32,32,32,32,9])),/Goose YAML recipe/);
  assert.equal(verifyNativeConfigHealth('goose','workflow',[{path:'fixture.md',content:Buffer.from(authoredRecipe)}]).ok,false);
});

test('authored native workflows wire only exact independently approved files in both scopes and retain physical rollback authority',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-native-workflows-')));
  try {
    const home=join(root,'home'),project=join(root,'project'),library=join(root,'registry');
    mkdirSync(home);mkdirSync(project);
    for (const harness of ['claude','goose'] as const) for (const scope of ['global','project'] as const) {
      const base=scope==='global'?home:project;
      const name=harness+'-'+scope+'-fixture';
      const source=join(root,name);
      mkdirSync(source);
      const suffix=harness==='claude'?'.js':'.yaml';
      const raw=harness==='claude'?authoredWorkflow(name):authoredRecipe;
      writeFileSync(join(source,'definition'+suffix),raw);
      const row=importCapability('workflow',source,{home:library,name});
      const dir=nativeCapabilityTarget('workflow',harness,base,scope)!;
      if (harness==='claude') assert.equal(dir,join(base,'.claude/workflows'));
      if (scope==='project' && harness==='goose') assert.equal(dir,join(base,'.goose/recipes'));
      const destination=join(dir,name+suffix);
      const plan=previewCapabilityWiring(row.id,harness,base,library,scope);
      assert.equal(plan.health.ok,true);
      assert.ok(plan.permissions.includes(harness==='claude'?'executable:claude-workflow-script-and-subagents':'host:model-and-agent-recipe-execution'));
      assert.equal(existsSync(destination),false);
      assert.throws(()=>wireCapability(row.id,harness,base,library,scope),/trust|approval/i);
      trustCapability(row.id,library);
      assert.throws(()=>wireCapability(row.id,harness,base,library,scope),/approval/i);
      // Previously approved generic prompt authority cannot enable a newly
      // supported native script/recipe execution surface.
      const legacy=readRegistry(library);
      legacy.capabilities.find(item=>item.id===row.id)!.activationHash=row.sha256;
      writeRegistry(legacy,library);
      assert.throws(()=>wireCapability(row.id,harness,base,library,scope),/current permission-contract activation approval/i);
      const approval=approveCapabilityActivation(row.id,library);
      assert.equal(approval.activationPermissionsHash,workflowActivationPermissionsHash(row.kind));
      assert.ok(approval.activationPermissions.includes(harness==='claude'?'executable:claude-workflow-script-and-subagents':'host:model-and-agent-recipe-execution'));
      assert.equal(capabilityActivationCurrent(approval,harness),true);
      mkdirSync(dir,{recursive:true});
      const foreign=join(root,name+'-foreign');
      writeFileSync(foreign,'Existing owner bytes');
      writeFileSync(destination,'Existing owner bytes');
      assert.throws(()=>previewCapabilityWiring(row.id,harness,base,library,scope),/refusing to overwrite/i);
      assert.throws(()=>wireCapability(row.id,harness,base,library,scope),/refusing to overwrite/i);
      assert.equal(readFileSync(destination,'utf8'),'Existing owner bytes'); rmSync(destination);
      if (process.platform !== 'win32') {
        for (const create of [linkSync,symlinkSync]) {
          create(foreign,destination);
          assert.throws(()=>previewCapabilityWiring(row.id,harness,base,library,scope),/refusing to overwrite|linked|symlink/i);
          assert.throws(()=>wireCapability(row.id,harness,base,library,scope),/refusing to overwrite|linked|symlink/i);
          assert.equal(readFileSync(foreign,'utf8'),'Existing owner bytes');
          rmSync(destination);
        }
      }
      const receipt=wireCapability(row.id,harness,base,library,scope);
      assert.equal(receipt.health.ok,true); assert.equal(readFileSync(destination,'utf8'),raw);
      const repeat=wireCapability(row.id,harness,base,library,scope);
      restoreWiring(repeat.transaction,library,base); assert.equal(readFileSync(destination,'utf8'),raw);
      rmSync(destination); writeFileSync(destination,raw);
      const retainedBackup=join(library,'backups',`capability-wire-${receipt.transaction}.json`);
      assert.ok(existsSync(retainedBackup));
      assert.throws(()=>restoreWiring(receipt.transaction,library,base),process.platform==='win32'?/physical identity changed|Windows native file physical owner\/DACL or bytes changed after publication/i:/physical identity changed/i);
      assert.equal(readFileSync(destination,'utf8'),raw);
      assert.equal(existsSync(retainedBackup),true,'a refused rollback must retain its recovery receipt');
      rmSync(destination); const fresh=wireCapability(row.id,harness,base,library,scope);
      restoreWiring(fresh.transaction,library,base); assert.equal(existsSync(destination),false);
    }
    const source=join(root,'plugin');mkdirSync(join(source,'.claude-plugin'),{recursive:true});mkdirSync(join(source,'workflows'));
    writeFileSync(join(source,'.claude-plugin/plugin.json'),JSON.stringify({name:'hb-namespaced-fixture',version:'1.0.0'}));
    writeFileSync(join(source,'workflows/fixture.js'),authoredWorkflow('fixture'));
    const plugin=importCapability('plugin',source,{home:library,name:'hb-namespaced-fixture'});
    trustCapability(plugin.id,library);approveCapabilityActivation(plugin.id,library);
    assert.throws(()=>previewCapabilityWiring(plugin.id,'claude',home,library),/needs native plugin loading/);
    assert.throws(()=>wireCapability(plugin.id,'claude',home,library),/needs native plugin loading/);
    assert.equal(existsSync(join(home,'.claude/skills/hb-namespaced-fixture')),false);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('native workflow authority uses only the selected real host config overrides',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-workflow-paths-')));
  const previous = {...process.env};
  try {
    const home=join(root,'actual-home'),isolated=join(root,'isolated'),claude=join(root,'claude-config'),goose=join(root,'goose-root');
    mkdirSync(home);mkdirSync(isolated);
    process.env.HOME=home;process.env.CLAUDE_CONFIG_DIR=claude;process.env.GOOSE_PATH_ROOT=goose;
    assert.equal(nativeCapabilityTarget('workflow','claude',home),join(claude,'workflows'));
    assert.equal(nativeCapabilityTarget('workflow','goose',home),join(goose,'config','recipes'));
    assert.equal(nativeCapabilityTarget('workflow','claude',isolated),join(isolated,'.claude/workflows'));
    assert.notEqual(nativeCapabilityTarget('workflow','goose',isolated),join(goose,'config','recipes'));
    assert.equal(nativeCapabilityTarget('workflow','goose',isolated,'project'),join(isolated,'.goose/recipes'));
    process.env.CLAUDE_CONFIG_DIR='relative';
    assert.throws(()=>nativeCapabilityTarget('workflow','claude',home),/must be absolute/);
  } finally {
    for(const key of ['HOME','CLAUDE_CONFIG_DIR','GOOSE_PATH_ROOT']) {
      if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];
    }
    rmSync(root,{recursive:true,force:true});
  }
});

test('native workflow authority is shared by direct health and exact bundle projection, never generic prompt-only approval',()=>{
  assert.deepEqual(impliedPermissionsForKind('workflow','claude'),['prompt-scope:invoked-workflow-template','executable:claude-workflow-script-and-subagents']);
  assert.deepEqual(impliedPermissionsForKind('prompt-command','goose'),['prompt-scope:invoked-workflow-template','host:model-and-agent-recipe-execution']);
  assert.ok(impliedPermissionsForKind('workflow').includes('executable:claude-workflow-script-and-subagents'));
  assert.ok(impliedPermissionsForKind('workflow').includes('host:model-and-agent-recipe-execution'));
  assert.deepEqual(impliedPermissionsForKind('workflow','opencode'),['prompt-scope:invoked-workflow-template','executable:opencode-expanded-command-shell-outside-agent-permissions']);
  assert.equal(verifyNativeConfigHealth('claude','workflow',[{path:'fixture.js',content:Buffer.from(authoredWorkflow('fixture'))}]).impliedPermissions.join(','),impliedPermissionsForKind('workflow','claude').join(','));
  assert.equal(nativeWorkflowDefinitionPath('workflow','same','goose'),'same.yaml');
  assert.equal(nativeWorkflowDefinitionPath('prompt-command','same','goose'),'same.yaml');
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-goose-bundle-collision-')));
  try {
    const bundle=join(root,'bundle'),project=join(root,'project'),library=join(root,'registry');
    mkdirSync(join(bundle,'first'),{recursive:true});mkdirSync(join(bundle,'second'));mkdirSync(project);
    writeFileSync(join(bundle,'first','definition.md'),'# Authored example\n\nReturn an inert marker.\n');
    writeFileSync(join(bundle,'second','definition.yml'),authoredRecipe);
    writeFileSync(join(bundle,'bundle.json'),JSON.stringify({schemaVersion:1,name:'recipe-fixture',version:'1.0.0',description:'Authored collision fixture',components:[
      {id:'first',kind:'workflow',name:'same',version:'1.0.0',path:'first'},
      {id:'second',kind:'prompt-command',name:'same',version:'1.0.0',path:'second'}
    ]}));
    const plan=previewBundlePlan(bundle,{harness:'goose',scope:'project',homeDir:project,home:library});
    assert.equal(plan.valid,false);
    assert.ok(plan.components.every(c=>c.permissions.includes('host:model-and-agent-recipe-execution')&&c.issues.some(issue=>issue.includes('Destination collision')&&issue.includes('same.yaml'))));
    assert.equal(existsSync(join(project,'.goose/recipes/same.yaml')),false);
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('an exact OpenCode bundle approval cannot authorize the same Markdown workflow as a Goose recipe',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-workflow-host-approval-')));
  try {
    const bundle=join(root,'bundle'),project=join(root,'project'),library=join(root,'registry');
    mkdirSync(join(bundle,'workflow'),{recursive:true});mkdirSync(project);
    writeFileSync(join(bundle,'workflow','definition.md'),'# Authored example\n\nReturn an inert marker.\n');
    writeFileSync(join(bundle,'bundle.json'),JSON.stringify({schemaVersion:1,name:'scoped-fixture',version:'1.0.0',description:'Authored host authority fixture',components:[
      {id:'workflow',kind:'workflow',name:'scoped-fixture',version:'1.0.0',path:'workflow'}
    ]}));
    const plan=previewBundlePlan(bundle,{harness:'opencode',scope:'project',homeDir:project,home:library});
    assert.equal(plan.valid,true);
    assert.deepEqual(plan.components[0]!.permissions,impliedPermissionsForKind('workflow','opencode'));
    assert.ok(!plan.components[0]!.permissions.includes('host:model-and-agent-recipe-execution'));
    const applied=applyBundlePlan(plan.planId,{home:library,homeDir:project,approveComponentHashes:{workflow:plan.components[0]!.sha256}});
    const id=applied.components[0]!.registryId;
    const scoped=readRegistry(library).capabilities.find(item=>item.id===id)!;
    assert.equal(scoped.activationPermissionsHash,workflowActivationPermissionsHash('workflow','opencode'));
    assert.equal(capabilityActivationCurrent(scoped,'opencode'),true);
    assert.equal(capabilityActivationCurrent(scoped,'goose'),false);
    assert.equal(capabilityActivationCurrent(scoped),false);
    const target=join(nativeCapabilityTarget('workflow','goose',project,'project')!,'scoped-fixture.yaml');
    assert.throws(()=>wireCapability(id,'goose',project,library,'project'),/current permission-contract activation approval/i);
    assert.equal(existsSync(target),false);
    assert.equal(readRegistry(library).capabilities.find(item=>item.id===id)!.activationPermissionsHash,scoped.activationPermissionsHash);
    // A separate exact, all-harness approval explicitly discloses Goose
    // execution authority; copying a recipe still does not execute it.
    const all=approveCapabilityActivation(id,library);
    assert.ok(all.activationPermissions.includes('host:model-and-agent-recipe-execution'));
    assert.equal(capabilityActivationCurrent(all,'goose'),true);
    const receipt=wireCapability(id,'goose',project,library,'project');
    assert.ok(parseGooseRecipe(readFileSync(target,'utf8')));
    restoreWiring(receipt.transaction,library,project);
    assert.equal(existsSync(target),false);
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('doctor admits exact Claude and Goose workflow routes and requires the current scoped execution approval before missing-only repair',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-workflow-doctor-')));
  try {
    const home=join(root,'home'),project=join(root,'project'),library=join(root,'registry');
    mkdirSync(home);mkdirSync(project);
    const authority={globalHome:home,projectRoot:project};
    for (const harness of ['claude','goose'] as const) {
      const name=harness+'-doctor-fixture',source=join(root,name);
      mkdirSync(source);
      const suffix=harness==='claude'?'.js':'.yaml';
      const raw=harness==='claude'?authoredWorkflow(name):authoredRecipe;
      writeFileSync(join(source,'definition'+suffix),raw);
      const row=importCapability('workflow',source,{home:library,name});
      trustCapability(row.id,library);approveCapabilityActivation(row.id,library,harness);
      const target=join(nativeCapabilityTarget('workflow',harness,project,'project')!,name+suffix);
      const receipt=wireCapability(row.id,harness,project,library,'project');
      const clean=checkNativeDrift(library,authority).items.find(item=>item.transaction===receipt.transaction);
      assert.equal(clean?.status,'clean');
      rmSync(target);
      assert.equal(checkNativeDrift(library,authority).items.find(item=>item.transaction===receipt.transaction)?.status,'missing');
      const legacy=readRegistry(library);delete legacy.capabilities.find(item=>item.id===row.id)!.activationPermissionsHash;writeRegistry(legacy,library);
      assert.equal(reconcileNativeDrift({home:library,authority}).reconciled.find(item=>item.capabilityId===row.id)?.action,'skipped');
      assert.equal(reconcileNativeDrift({home:library,authority,apply:true}).reconciled.find(item=>item.capabilityId===row.id)?.action,'skipped');
      assert.equal(existsSync(target),false);
      approveCapabilityActivation(row.id,library,harness);
      assert.equal(reconcileNativeDrift({home:library,authority}).reconciled.find(item=>item.capabilityId===row.id)?.action,'would-reconcile');
      assert.equal(reconcileNativeDrift({home:library,authority,apply:true}).reconciled.find(item=>item.capabilityId===row.id)?.action,'reconciled');
      assert.equal(readFileSync(target,'utf8'),raw);
      assert.equal(checkNativeDrift(library,authority).items.find(item=>item.capabilityId===row.id)?.status,'clean');
    }
  } finally { rmSync(root,{recursive:true,force:true}); }
});
