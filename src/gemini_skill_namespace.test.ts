import assert from 'node:assert/strict';
import fs,{chmodSync,existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertGeminiSkillManifestName,assertGeminiSkillNamespace } from './gemini_skill_namespace.js';
import { nativeSkillLinked,previewCapabilityWiring,restoreWiring,unpublishNativeSkill,wireCapability } from './capabilities.js';
import { importSkills,scanSkills,setSkillPermission,trustSkill } from './skills.js';
const manifest=(name:string)=>`---\nname: ${name}\ndescription: Authored static fixture\n---\nReview the local fixture only.\n`;
test('Gemini project/user skill namespace checks declared name across both native aliases and preserves exact owner rollback',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-gemini-skill-alias-')));
  try{
    const home=join(root,'home'),project=join(root,'project'),user=join(root,'user'),src=join(root,'src','marker');mkdirSync(project);mkdirSync(user);mkdirSync(src,{recursive:true});
    writeFileSync(join(src,'SKILL.md'),manifest('marker'));
    const skill=importSkills(scanSkills(src,[{path:src,harness:'fixture'}]),home).skills[0]!;
    assert.throws(()=>wireCapability(skill.id,'gemini',project,home,'project'),/runtime eligibility/);
    assert.equal(existsSync(join(project,'.agents')),false);
    trustSkill(skill.id,home);
    const foreignUser=join(user,'.gemini/skills','not-marker');mkdirSync(foreignUser,{recursive:true});writeFileSync(join(foreignUser,'SKILL.md'),manifest('marker'));
    assert.throws(()=>wireCapability(skill.id,'gemini',user,home,'global'),/namespace conflict/);
    const foreign=join(project,'.gemini/skills','different-dir');mkdirSync(foreign,{recursive:true});writeFileSync(join(foreign,'SKILL.md'),manifest('marker'));
    assert.throws(()=>previewCapabilityWiring(skill.id,'gemini',project,home,'project'),/namespace conflict/);
    assert.throws(()=>wireCapability(skill.id,'gemini',project,home,'project'),/namespace conflict/);
    assert.equal(readFileSync(join(foreign,'SKILL.md'),'utf8'),manifest('marker'));assert.equal(existsSync(join(project,'.agents')),false);
    writeFileSync(join(foreign,'SKILL.md'),manifest('unrelated'));
    const tx=wireCapability(skill.id,'gemini',project,home,'project');
    const target=join(project,'.agents/skills/marker/SKILL.md');
    assert.equal(readFileSync(target,'utf8'),manifest('marker'));assert.equal(nativeSkillLinked(skill.id,'gemini',project,home,'project'),true);
    // Name comes from exact frontmatter, not folder; Gemini getSkill
    // compares case-insensitively. A later alias is a real local conflict.
    const later=join(project,'.agents/skills','other-folder');mkdirSync(later);writeFileSync(join(later,'SKILL.md'),manifest('MARKER'));
    assert.equal(nativeSkillLinked(skill.id,'gemini',project,home,'project'),false);
    assert.throws(()=>wireCapability(skill.id,'gemini',project,home,'project'),/namespace conflict/);
    // An ambiguous discovery must not prevent restoring the existing exact
    // managed publication and handing the namespace back to the owner.
    restoreWiring(tx.transaction,home,project);
    assert.equal(existsSync(target),false);
    assert.equal(readFileSync(join(later,'SKILL.md'),'utf8'),manifest('MARKER'));
    assert.equal(readFileSync(join(foreign,'SKILL.md'),'utf8'),manifest('unrelated'));
    assert.equal(readFileSync(join(foreignUser,'SKILL.md'),'utf8'),manifest('marker'));
  }finally{rmSync(root,{recursive:true,force:true});}
});
test('Gemini local skill namespace fails closed on ambiguous, bounded or linked metadata without opening foreign file bytes',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-gemini-skill-metadata-'))),originalOpen=fs.openSync;
  try{
    const base=join(root,'base'),scope=join(base,'.gemini/skills'),foreign=join(scope,'different'),entry=join(foreign,'SKILL.md'),owner=join(root,'owner.md');
    mkdirSync(foreign,{recursive:true});
    for(const text of ['---\nname: other\ndescription: 2026-01-01\nmetadata:\n  name: marker\n---\nBody','---\nname: other\ndescription: 2026-01-01\n---\nBody','---\nname: other\ndescription: yes\n---\nBody','---\nname: other\ndescription: fixture\nName: marker\n---\nBody','---\nname: other\ndescription: fixture\nmetadata:\n  description: nested\n---\nBody','---\nname: marker\nname: other\ndescription: fixture\n---\nBody','---\nname: &x marker\ndescription: fixture\n---\nBody','---\nname: other\ndescription: '+ 'x'.repeat(17000)+'\n---\nBody','No frontmatter']){
      writeFileSync(entry,text);assert.throws(()=>assertGeminiSkillNamespace(base,'marker'));
      assert.throws(()=>assertGeminiSkillManifestName(Buffer.from(text),'marker'));
      assert.equal(readFileSync(entry,'utf8'),text);
    }
    for(const text of ['---\nname: marker\ndescription: 2026-01-01\nmetadata:\n  name: other\n---\nBody','---\nname: marker\ndescription: yes\n---\nBody','---\nname: marker\ndescription: 2026-01-01\n---\nBody'])assert.throws(()=>assertGeminiSkillManifestName(Buffer.from(text),'marker'));
    assert.doesNotThrow(()=>assertGeminiSkillManifestName(Buffer.from(manifest('marker')),'marker'));
    writeFileSync(entry,manifest('unrelated'));assert.doesNotThrow(()=>assertGeminiSkillNamespace(base,'marker'));rmSync(entry);
    writeFileSync(owner,manifest('marker'));linkSync(owner,entry);
    let opens=0;Object.assign(fs,{openSync:(...args:Parameters<typeof fs.openSync>)=>{if(args[0]===entry){opens++;throw new Error('Unexpected linked metadata open');}return Reflect.apply(originalOpen,fs,args);}});syncBuiltinESMExports();
    assert.throws(()=>assertGeminiSkillNamespace(base,'marker'),/uniquely linked/);assert.equal(opens,0);
    rmSync(entry);if(process.platform!=='win32'){symlinkSync(owner,entry);assert.throws(()=>assertGeminiSkillNamespace(base,'marker'));assert.equal(opens,0);rmSync(entry);}
    Object.assign(fs,{openSync:originalOpen});syncBuiltinESMExports();
    writeFileSync(join(scope,'SKILL.md'),manifest('marker'));assert.throws(()=>assertGeminiSkillNamespace(base,'marker'),/namespace conflict/);
    assert.equal(readFileSync(owner,'utf8'),manifest('marker'));
  }finally{Object.assign(fs,{openSync:originalOpen});syncBuiltinESMExports();rmSync(root,{recursive:true,force:true});}
});

test('Gemini same-hash supporting-resource permission narrowing before native mutation refuses stale payload',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-gemini-skill-permissions-'))),originalWrite=fs.writeFileSync;
  let changed=false;
  try{
    const home=join(root,'home'),project=join(root,'project'),source=join(root,'marker');mkdirSync(project);mkdirSync(source);
    writeFileSync(join(source,'SKILL.md'),manifest('marker'));writeFileSync(join(source,'notes.txt'),'Authored supporting fixture.');
    const skill=importSkills(scanSkills(source,[{path:source,harness:'fixture'}]),home).skills[0]!;
    trustSkill(skill.id,home);setSkillPermission(skill.id,'supportingResources',true,home);
    Object.assign(fs,{writeFileSync:(...args:Parameters<typeof fs.writeFileSync>)=>{
      if(!changed&&typeof args[0]==='string'&&args[0].startsWith(join(home,'backups','capability-wire-'))&&args[0].endsWith('.json')){
        changed=true;setSkillPermission(skill.id,'supportingResources',false,home);
      }
      return Reflect.apply(originalWrite,fs,args);
    }});syncBuiltinESMExports();
    assert.throws(()=>wireCapability(skill.id,'gemini',project,home,'project'),/approval changed before publication/);
    assert.equal(changed,true);assert.equal(existsSync(join(project,'.agents/skills/marker/SKILL.md')),false);assert.equal(existsSync(join(project,'.agents/skills/marker/notes.txt')),false);
    Object.assign(fs,{writeFileSync:originalWrite});syncBuiltinESMExports();
    const tx=wireCapability(skill.id,'gemini',project,home,'project');
    assert.equal(readFileSync(join(project,'.agents/skills/marker/SKILL.md'),'utf8'),manifest('marker'));
    assert.equal(existsSync(join(project,'.agents/skills/marker/notes.txt')),false);
    restoreWiring(tx.transaction,home,project);
  }finally{Object.assign(fs,{writeFileSync:originalWrite});syncBuiltinESMExports();rmSync(root,{recursive:true,force:true});}
});

test('Gemini linkage refuses historical shared receipt with ambiguous native own metadata, but original rollback remains exact',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-gemini-historical-name-')));
  try{
    const home=join(root,'home'),project=join(root,'project'),source=join(root,'marker');mkdirSync(project);mkdirSync(source);
    // Core YAML treats this date as a string, whereas pinned native
    // js-yaml DEFAULT_SCHEMA can fall back to the nested name.
    const historical='---\nname: marker\ndescription: 2026-01-01\nmetadata:\n  name: other\n---\nAuthored inert historical fixture.\n';
    writeFileSync(join(source,'SKILL.md'),historical);
    const skill=importSkills(scanSkills(source,[{path:source,harness:'fixture'}]),home).skills[0]!;
    trustSkill(skill.id,home);
    // Existing shared physical native publication, produced by the actual
    // Codex adapter with its current exact owner receipt.
    const tx=wireCapability(skill.id,'codex',project,home,'project');
    const target=join(project,'.agents/skills/marker/SKILL.md');
    assert.equal(readFileSync(target,'utf8'),historical);
    assert.equal(nativeSkillLinked(skill.id,'codex',project,home,'project'),true);
    assert.equal(nativeSkillLinked(skill.id,'gemini',project,home,'project'),false);
    assert.throws(()=>previewCapabilityWiring(skill.id,'gemini',project,home,'project'));
    assert.equal(readFileSync(target,'utf8'),historical);
    restoreWiring(tx.transaction,home,project);
    assert.equal(existsSync(target),false);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('Gemini approved executable SKILL.md cannot become a native instruction file',{skip:process.platform==='win32'},()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-gemini-executable-manifest-')));
  try{
    const home=join(root,'home'),project=join(root,'project'),source=join(root,'marker');mkdirSync(project);mkdirSync(source);
    writeFileSync(join(source,'SKILL.md'),manifest('marker'));chmodSync(join(source,'SKILL.md'),0o700);
    const skill=importSkills(scanSkills(source,[{path:source,harness:'fixture'}]),home).skills[0]!;
    trustSkill(skill.id,home);
    assert.throws(()=>previewCapabilityWiring(skill.id,'gemini',project,home,'project'),/non-executable/);
    assert.throws(()=>wireCapability(skill.id,'gemini',project,home,'project'),/non-executable/);
    assert.equal(existsSync(join(project,'.agents/skills/marker/SKILL.md')),false);
  }finally{rmSync(root,{recursive:true,force:true});}
});
test('Gemini managed republish, rollback and unpublish refuse a linked former owned file before opening it',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-gemini-owned-link-'))),originalOpen=fs.openSync;
  try{
    const home=join(root,'home'),project=join(root,'project'),source=join(root,'marker');mkdirSync(project);mkdirSync(source);
    writeFileSync(join(source,'SKILL.md'),manifest('marker'));
    const skill=importSkills(scanSkills(source,[{path:source,harness:'fixture'}]),home).skills[0]!;trustSkill(skill.id,home);
    const tx=wireCapability(skill.id,'gemini',project,home,'project');
    const target=join(project,'.agents/skills/marker/SKILL.md'),saved=join(root,'saved'),owner=join(root,'owner.md');
    writeFileSync(owner,manifest('marker'));renameSync(target,saved);linkSync(owner,target);
    let opens=0;Object.assign(fs,{openSync:(...args:Parameters<typeof fs.openSync>)=>{if(args[0]===target){opens++;throw new Error('Unexpected linked owner open');}return Reflect.apply(originalOpen,fs,args);}});syncBuiltinESMExports();
    assert.equal(nativeSkillLinked(skill.id,'gemini',project,home,'project'),false);
    assert.throws(()=>wireCapability(skill.id,'gemini',project,home,'project'),/uniquely linked/);
    assert.throws(()=>restoreWiring(tx.transaction,home,project),/uniquely linked/);
    assert.throws(()=>unpublishNativeSkill(skill.id,'gemini',project,home,'project',true),/uniquely linked/);
    assert.throws(()=>unpublishNativeSkill(skill.id,'gemini',project,home,'project'),/uniquely linked/);
    assert.equal(opens,0);assert.equal(readFileSync(owner,'utf8'),manifest('marker'));
    Object.assign(fs,{openSync:originalOpen});syncBuiltinESMExports();
    rmSync(target);renameSync(saved,target);
    if(process.platform!=='win32'){chmodSync(target,0o644);assert.throws(()=>restoreWiring(tx.transaction,home,project),/mode changed/);chmodSync(target,0o600);}
    restoreWiring(tx.transaction,home,project);assert.equal(existsSync(target),false);assert.equal(readFileSync(owner,'utf8'),manifest('marker'));
  }finally{Object.assign(fs,{openSync:originalOpen});syncBuiltinESMExports();rmSync(root,{recursive:true,force:true});}
});
