import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mergeGooseHintsRule } from './goose_rule.js';
import { importCapability, trustCapability, approveCapabilityActivation, capabilitySupport, previewCapabilityWiring, wireCapability, restoreWiring } from './capabilities.js';
import { windowsPrivateAcl } from './windows_acl.js';

test('Goose hints rule merge preserves exact owner bytes and other rules, rejects duplicate or malformed managed boundaries', ()=>{
  const owner='Owner notes.\r\n\r\n<!-- harness-buddy-rule:other:begin -->\r\nOther rule.\r\n<!-- harness-buddy-rule:other:end -->\r\n';
  const first=mergeGooseHintsRule(owner,'naming','Use readable names.');
  assert.ok(first.startsWith(owner));
  const updated=mergeGooseHintsRule(first,'naming','Use descriptive names.');
  assert.ok(updated.startsWith(owner));assert.ok(updated.includes('Use descriptive names.'));assert.ok(!updated.includes('Use readable names.'));
  assert.equal(mergeGooseHintsRule(updated,'naming','Use descriptive names.'),updated);
  assert.throws(()=>mergeGooseHintsRule(first+first,'naming','Replace.'),/boundaries/);
  assert.throws(()=>mergeGooseHintsRule('Owner text <!-- harness-buddy-rule:naming:begin -->\n','naming','Replace.'),/boundaries/);
  assert.throws(()=>mergeGooseHintsRule(owner,'naming','<!-- harness-buddy-rule:other:begin -->'),/reserved/);
  assert.throws(()=>mergeGooseHintsRule(owner,'naming','---\ntrigger: glob\n---\nNo.'),/frontmatter/);
});

test('Goose rules use active global .goosehints and project root, preserve owner changes, no config or trust mutations', ()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-goose-rule-')));
  const keys=['HOME','GOOSE_PATH_ROOT'] as const;const before=keys.map(key=>process.env[key]);
  try{
    const home=join(root,'home'), project=join(root,'project'), outside=join(root,'goose-root'), other=join(root,'other-root'), library=join(root,'library'), source=join(root,'source');
    for(const dir of [home,project,outside,other,source])mkdirSync(dir);
    process.env.HOME=home;process.env.GOOSE_PATH_ROOT=outside;
    const config=join(outside,'config');mkdirSync(config);
    assert.equal(capabilitySupport('rule','goose'),'native');
    writeFileSync(join(source,'rule.md'),'Use clear variable names.\n');
    const entry=importCapability('rule',source,{home:library,name:'naming',description:'Authored naming rule.'});
    assert.throws(()=>wireCapability(entry.id,'goose',home,library),/trust|approval/i);
    trustCapability(entry.id,library);approveCapabilityActivation(entry.id,library);
    const original='Owner preferences.\r\n\r\n';
    for(const [base,scope,targetDir] of [[home,'global',config],[project,'project',project]] as const){
      const target=join(targetDir,'.goosehints');
      writeFileSync(target,original);
      const plan=previewCapabilityWiring(entry.id,'goose',base,library,scope);
      assert.equal(plan.target,targetDir);assert.equal(plan.health.ok,true);assert.equal(readFileSync(target,'utf8'),original);
      const receipt=wireCapability(entry.id,'goose',base,library,scope);
      const written=readFileSync(target,'utf8');
      assert.ok(written.startsWith(original));assert.ok(written.includes('Use clear variable names.'));
      if(scope==='global'){
        process.env.GOOSE_PATH_ROOT=other;
        assert.throws(()=>restoreWiring(receipt.transaction,library,base),/Invalid wiring backup/);
        assert.equal(readFileSync(target,'utf8'),written);
        process.env.GOOSE_PATH_ROOT=outside;
      }
      const backup=join(library,'backups','capability-wire-'+receipt.transaction+'.json');
      const backupBytes=readFileSync(backup),confirmationBytes=readFileSync(backup+'.confirmed');
      const physical=()=>{const row=lstatSync(target,{bigint:true});assert.ok(row.ino!==0n&&row.nlink===1n);return [row.dev,row.ino,row.birthtimeNs];};
      const owner=physical(),acl=windowsPrivateAcl(target);
      writeFileSync(target,written+'Owner later edit.');
      assert.throws(()=>restoreWiring(receipt.transaction,library,base),process.platform==='win32'?/Windows native file physical owner\/DACL or bytes changed after publication; explicit review required\./:/rollback stopped/);
      assert.equal(readFileSync(target,'utf8'),written+'Owner later edit.');
      assert.deepEqual(physical(),owner);
      assert.equal(windowsPrivateAcl(target),acl);
      assert.deepEqual(readFileSync(backup),backupBytes);
      assert.deepEqual(readFileSync(backup+'.confirmed'),confirmationBytes);
      // A same-inode owner edit restored to the exact admitted bytes may
      // still use the original receipt; a physical replacement may not.
      writeFileSync(target,written);
      assert.deepEqual(physical(),owner);
      assert.equal(windowsPrivateAcl(target),acl);
      restoreWiring(receipt.transaction,library,base);
      assert.equal(readFileSync(target,'utf8'),original);
    }
    assert.equal(existsSync(join(config,'config.yaml')),false);
    assert.equal(existsSync(join(home,'.config/goose')),false);
    assert.equal(existsSync(join(project,'.goose')),false);
    if(process.platform!=='win32'){
      const linked=join(root,'linked-root');symlinkSync(outside,linked);
      process.env.GOOSE_PATH_ROOT=linked;
      assert.throws(()=>wireCapability(entry.id,'goose',home,library),/ordinary|alias|symlink/);
      assert.equal(readFileSync(join(config,'.goosehints'),'utf8'),original);
    }
  }finally{keys.forEach((key,index)=>{const value=before[index];if(value===undefined)delete process.env[key];else process.env[key]=value;});rmSync(root,{recursive:true,force:true});}
});

test('Goose pinned GitHub rule snapshot rechecks the exact instruction, not license or provenance', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-goose-pinned-rule-')));
  try {
    const home = join(root, 'registry'), project = join(root, 'project'), source = join(root, 'source');
    mkdirSync(project); mkdirSync(source);
    writeFileSync(join(source, 'GITHUB-PROVENANCE.json'), JSON.stringify({ fixture: true }));
    writeFileSync(join(source, 'LICENSE'), 'Authored fixture license.\n');
    writeFileSync(join(source, 'pinned-rule.instructions.md'), 'Use the exact authored instruction.\n');
    const cap = importCapability('rule', source, { name: 'pinned-rule', home, pinnedSourceUrl: 'https://github.com/hb-fixture/inert-rules/blob/' + 'a'.repeat(40) + '/instructions/pinned-rule.instructions.md' });
    trustCapability(cap.id, home); approveCapabilityActivation(cap.id, home);
    const target = join(project, '.goosehints');
    const preview = previewCapabilityWiring(cap.id, 'goose', project, home, 'project');
    assert.equal(preview.health.ok, true);
    assert.equal(existsSync(target), false);
    const receipt = wireCapability(cap.id, 'goose', project, home, 'project');
    const written = readFileSync(target, 'utf8');
    assert.match(written, /Use the exact authored instruction/);
    assert.doesNotMatch(written, /Authored fixture license|fixture.*true/);
    restoreWiring(receipt.transaction, home, project);
    assert.equal(existsSync(target), false);
  } finally { rmSync(root, { force: true, recursive: true }); }
});
