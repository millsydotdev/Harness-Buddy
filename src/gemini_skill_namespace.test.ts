import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs,{chmodSync,existsSync,linkSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertGeminiSkillManifestName,assertGeminiSkillNamespace } from './gemini_skill_namespace.js';
import { nativeSkillLinked,previewCapabilityWiring,restoreWiring,unpublishNativeSkill,wireCapability } from './capabilities.js';
import { importSkills,scanSkills,setSkillPermission,trustSkill } from './skills.js';
import { readWindowsPrivateBytes,windowsPrivateAcl } from './windows_acl.js';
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
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-gemini-skill-permissions-'))),originalWrite=fs.writeFileSync,originalOpen=fs.openSync;
  let changed=false;
  try{
    const home=join(root,'home'),project=join(root,'project'),source=join(root,'marker');mkdirSync(project);mkdirSync(source);
    writeFileSync(join(source,'SKILL.md'),manifest('marker'));writeFileSync(join(source,'notes.txt'),'Authored supporting fixture.');
    const skill=importSkills(scanSkills(source,[{path:source,harness:'fixture'}]),home).skills[0]!;
    trustSkill(skill.id,home);setSkillPermission(skill.id,'supportingResources',true,home);
    // POSIX writes the backup by pathname; Windows uses an exclusive fd.
    // Trigger immediately before actual backup creation on either platform.
    const narrow=(path:unknown)=>{
      if(!changed&&typeof path==='string'&&path.startsWith(join(home,'backups','capability-wire-'))&&path.endsWith('.json')){
        changed=true;setSkillPermission(skill.id,'supportingResources',false,home);
      }
    };
    Object.assign(fs,{writeFileSync:(...args:Parameters<typeof fs.writeFileSync>)=>{
      if(process.platform!=='win32')narrow(args[0]);
      return Reflect.apply(originalWrite,fs,args);
    },openSync:(...args:Parameters<typeof fs.openSync>)=>{
      if(process.platform==='win32'&&args[1]==='wx')narrow(args[0]);
      return Reflect.apply(originalOpen,fs,args);
    }});syncBuiltinESMExports();
    assert.throws(()=>wireCapability(skill.id,'gemini',project,home,'project'),/approval changed before publication/);
    assert.equal(changed,true);assert.equal(existsSync(join(project,'.agents/skills/marker/SKILL.md')),false);assert.equal(existsSync(join(project,'.agents/skills/marker/notes.txt')),false);
    Object.assign(fs,{writeFileSync:originalWrite,openSync:originalOpen});syncBuiltinESMExports();
    const tx=wireCapability(skill.id,'gemini',project,home,'project');
    assert.equal(readFileSync(join(project,'.agents/skills/marker/SKILL.md'),'utf8'),manifest('marker'));
    assert.equal(existsSync(join(project,'.agents/skills/marker/notes.txt')),false);
    restoreWiring(tx.transaction,home,project);
  }finally{Object.assign(fs,{writeFileSync:originalWrite,openSync:originalOpen});syncBuiltinESMExports();rmSync(root,{recursive:true,force:true});}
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
    // Capture the actual Windows confirmed owner before the deliberate
    // external rename. Moving a file away and back need not preserve its
    // physical birth identity or inherited DACL, even with identical bytes.
    const windows=process.platform==='win32';
    const backup=join(home,'backups','capability-wire-'+tx.transaction+'.json');
    const confirmation=backup+'.confirmed';
    const hash=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex');
    const ownerReceipt=windows?JSON.parse(readWindowsPrivateBytes(confirmation,128*1024).toString('utf8')):undefined;
    const original=windows?ownerReceipt.files.find((row:{path:string})=>row.path==='marker/SKILL.md')?.authority:undefined;
    const nativeOwner=()=>{
      const stat=lstatSync(target,{bigint:true});
      const acl=windowsPrivateAcl(target);assert.ok(acl);
      const bytes=readWindowsPrivateBytes(target,128*1024,acl);
      return {dev:String(stat.dev),ino:String(stat.ino),birthtimeNs:String(stat.birthtimeNs),aclSha256:hash(acl),sha256:hash(bytes)};
    };
    const exactOwner=(actual:ReturnType<typeof nativeOwner>)=>actual.dev===original.identity.dev&&actual.ino===original.identity.ino&&actual.birthtimeNs===original.identity.birthtimeNs&&actual.aclSha256===original.aclSha256&&actual.sha256===original.sha256;
    if(windows){assert.ok(original&&ownerReceipt.publication);assert.equal(exactOwner(nativeOwner()),true);}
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
    if(!windows){chmodSync(target,0o644);assert.throws(()=>restoreWiring(tx.transaction,home,project),/mode changed/);chmodSync(target,0o600);}
    if(windows){
      const returned=nativeOwner();
      assert.equal(returned.sha256,original.sha256,'The returned authored file must retain identical bytes');
      const sameOwner=exactOwner(returned);
      const identityMatches={volume:returned.dev===original.identity.dev,file:returned.ino===original.identity.ino,birth:returned.birthtimeNs===original.identity.birthtimeNs,dacl:returned.aclSha256===original.aclSha256};
      // Report only comparison booleans, not actual SDDL or file identities.
      console.log('Gemini Windows rename-return owner equality',JSON.stringify(identityMatches));
      assert.equal(nativeSkillLinked(skill.id,'gemini',project,home,'project'),sameOwner);
      if(!sameOwner){
        // A changed physical receipt must refuse even if the original
        // pathname and bytes were restored. Do not repair/rebind authority
        // to make the fixture pass. The separate unmodified publication
        // test above proves normal successful rollback on every platform.
        const files=[backup,confirmation,ownerReceipt.publication.path,join(home,'registry.json')];
        const retained=files.map(file=>readWindowsPrivateBytes(file,128*1024));
        assert.throws(()=>restoreWiring(tx.transaction,home,project),/physical owner\/DACL or bytes changed after publication/);
        assert.deepEqual(nativeOwner(),returned);
        assert.equal(readFileSync(target,'utf8'),manifest('marker'));
        for(let i=0;i<files.length;i++)assert.deepEqual(readWindowsPrivateBytes(files[i]!,128*1024),retained[i]);
        assert.equal(readFileSync(owner,'utf8'),manifest('marker'));
        return;
      }
    }
    restoreWiring(tx.transaction,home,project);assert.equal(existsSync(target),false);assert.equal(readFileSync(owner,'utf8'),manifest('marker'));
  }finally{Object.assign(fs,{openSync:originalOpen});syncBuiltinESMExports();rmSync(root,{recursive:true,force:true});}
});
