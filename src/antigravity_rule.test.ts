import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseAntigravityRule, renderAntigravityRule } from './antigravity_rule.js';
import { importCapability, trustCapability, approveCapabilityActivation, previewCapabilityWiring, wireCapability, restoreWiring } from './capabilities.js';
import { verifyNativeConfigHealth } from './native_config.js';
import { windowsPrivateAcl } from './windows_acl.js';

test('Antigravity named rules preserve documented activation modes, bound sizes, refuse file includes and invalid metadata', () => {
  const plain = 'Use clear variable names.\n';
  assert.deepEqual(parseAntigravityRule(renderAntigravityRule(plain, 'Naming advice.')), { trigger: 'model_decision', description: 'Naming advice.', body: plain });
  for (const raw of [
    '---\ntrigger: always_on\n---\nOwner-approved constant rule.\n',
    '---\ntrigger: glob\nglobs: "*.ts, **/*.tsx"\ndescription: Check typed sources.\n---\nPrefer explicit types.\n',
    '---\ntrigger: manual\ndescription: Manual review.\n---\nCheck the release.\n',
    '---\ntrigger: model_decision\ndescription: Naming advice.\n---\nCheck variable names.\n'
  ]) assert.deepEqual(parseAntigravityRule(renderAntigravityRule(raw, 'Unused')), parseAntigravityRule(raw));
  for (const bad of [
    '---\ntrigger: alwaysOn\n---\nCheck.',
    '---\ntrigger: model_decision\n---\nCheck.',
    '---\ntrigger: glob\nglobs: "../private/*"\n---\nCheck.',
    '---\ntrigger: manual\nglobs: "*.ts"\n---\nCheck.',
    '---\ntrigger: glob\nglob: "*.ts"\nglobs: "*.ts"\n---\nCheck.',
    '---\ntrigger: always_on\ntrigger: manual\n---\nCheck.',
    '---\ntrigger: always_on\ncommand: shell\n---\nCheck.',
    '---\ntrigger: always_on\n---\n@[private](../../private.txt)',
    '---\ntrigger: always_on\n---\n' + 'x'.repeat(24000)
  ]) assert.throws(() => renderAntigravityRule(bad, 'Unused'), /Antigravity/);
  assert.equal(verifyNativeConfigHealth('antigravity','rule',[{path:'rule.md',content:Buffer.from(plain)}]).ok,false);
});

test('Antigravity named rules publish only through exact activation and scope, preserve foreign bytes and rollback', () => {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-antigravity-rule-')));
  try {
    const home=join(root,'home'), project=join(root,'project'), library=join(root,'library'), source=join(root,'rule');
    for (const dir of [home,project,source]) mkdirSync(dir);
    writeFileSync(join(source,'rule.md'),'Use clear variable names.\n');
    const entry=importCapability('rule',source,{home:library,name:'naming',description:'Naming advice.'});
    assert.throws(()=>wireCapability(entry.id,'antigravity',home,library),/trust|approval/i);
    trustCapability(entry.id,library);approveCapabilityActivation(entry.id,library);
    for(const [base,scope,relative] of [[home,'global','.gemini/config/rules'],[project,'project','.agents/rules']] as const){
      const directory=join(base,relative);mkdirSync(directory,{recursive:true});
      const target=join(directory,'naming.md');
      writeFileSync(target,'User owned existing rule.');
      assert.throws(()=>previewCapabilityWiring(entry.id,'antigravity',base,library,scope),/overwrite/);
      assert.throws(()=>wireCapability(entry.id,'antigravity',base,library,scope),/overwrite/);
      assert.equal(readFileSync(target,'utf8'),'User owned existing rule.');
      rmSync(target);
      const preview=previewCapabilityWiring(entry.id,'antigravity',base,library,scope);
      assert.equal(preview.health.ok,true);assert.equal(existsSync(target),false);
      const tx=wireCapability(entry.id,'antigravity',base,library,scope);
      assert.equal(parseAntigravityRule(readFileSync(target,'utf8')).trigger,'model_decision');

      const installed = readFileSync(target);
      const beforeSame = fs.statSync(target);
      const repeated = wireCapability(entry.id,'antigravity',base,library,scope);
      const repeatedConfirmation = join(library,'backups','capability-wire-' + repeated.transaction + '.json.confirmed');
      assert.equal(existsSync(repeatedConfirmation), true);
      restoreWiring(repeated.transaction,library,base);
      const afterSame = fs.statSync(target);
      assert.equal(afterSame.ino,beforeSame.ino);
      assert.equal(afterSame.mtimeMs,beforeSame.mtimeMs);
      assert.deepEqual(readFileSync(target),installed);
      assert.equal(existsSync(repeatedConfirmation), false);
      const backup=join(library,'backups','capability-wire-'+tx.transaction+'.json'),confirmation=backup+'.confirmed';
      const backupBytes=readFileSync(backup),confirmationBytes=readFileSync(confirmation);
      const original=readFileSync(target,'utf8'),owner=fs.lstatSync(target,{bigint:true}),acl=process.platform==='win32'?windowsPrivateAcl(target):undefined;
      if(process.platform==='win32')assert.ok(acl);
      writeFileSync(target,'Owner changed rule.');
      assert.throws(()=>restoreWiring(tx.transaction,library,base),process.platform==='win32'
        ? /Windows native file physical owner\/DACL or bytes changed after publication; explicit review required\./
        : /rollback stopped/);
      assert.equal(readFileSync(target,'utf8'),'Owner changed rule.');
      assert.deepEqual(readFileSync(backup),backupBytes);assert.deepEqual(readFileSync(confirmation),confirmationBytes);
      writeFileSync(target,original);
      if(process.platform==='win32'){
        const restored=fs.lstatSync(target,{bigint:true});
        assert.equal(restored.dev,owner.dev);assert.equal(restored.ino,owner.ino);assert.equal(restored.birthtimeNs,owner.birthtimeNs);assert.equal(restored.size,owner.size);assert.equal(restored.mode,owner.mode);
        assert.equal(windowsPrivateAcl(target),acl);
        restoreWiring(tx.transaction,library,base);
        assert.equal(existsSync(target),false);assert.equal(existsSync(backup),false);assert.equal(existsSync(confirmation),false);
      }else{
        assert.throws(()=>restoreWiring(tx.transaction,library,base),/physical identity changed/);
        assert.deepEqual(readFileSync(target),installed);
        assert.deepEqual(readFileSync(backup),backupBytes);assert.deepEqual(readFileSync(confirmation),confirmationBytes);
        rmSync(target); // Explicit fixture-owner cleanup after the refused stale receipt.
      }
      const fresh = wireCapability(entry.id,'antigravity',base,library,scope);
      restoreWiring(fresh.transaction,library,base);
      assert.equal(existsSync(target),false);

      // A completed publication can later be replaced with byte-identical
      // owner content. Keep the original inode alive to make this a
      // deterministic different-file replacement, not a timing assumption.
      const replaced = wireCapability(entry.id,'antigravity',base,library,scope);
      const oldFile = target + '.retired-fixture';
      fs.renameSync(target,oldFile);
      writeFileSync(target,installed,{mode:0o600,flag:'wx'});
      const oldIdentity = fs.statSync(oldFile,{bigint:true});
      const replacementIdentity = fs.statSync(target,{bigint:true});
      assert.notEqual(replacementIdentity.ino,oldIdentity.ino);
      assert.throws(()=>restoreWiring(replaced.transaction,library,base),/physical identity changed/);
      assert.deepEqual(readFileSync(target),installed);
      assert.deepEqual(readFileSync(oldFile),installed);
      assert.equal(existsSync(join(library,'backups','capability-wire-' + replaced.transaction + '.json.confirmed')),true);
      rmSync(target);rmSync(oldFile); // Fixture owner, not HB rollback.

      // Deterministic competitor at the actual exclusive-open boundary. This
      // creates a real independent same-byte file, then the original wx fails.
      const originalOpen = fs.openSync;
      let competed = false;
      fs.openSync = (path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
        if (path === target && flags === 'wx' && !competed) {
          competed = true;
          const fd = originalOpen(path, 'wx', 0o600);
          try { fs.writeFileSync(fd, installed); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        }
        return originalOpen(path, flags, mode);
      };
      syncBuiltinESMExports();
      let pending = '';
      try {
        assert.throws(() => wireCapability(entry.id,'antigravity',base,library,scope), (error: unknown) => {
          assert.ok(error instanceof Error);
          pending = /Transaction: ([a-f0-9-]+)$/.exec(error.message)?.[1] ?? '';
          return Boolean(pending);
        });
      } finally { fs.openSync = originalOpen; syncBuiltinESMExports(); }
      assert.equal(competed, true);
      assert.ok(pending);
      const unconfirmedBackup = join(library,'backups','capability-wire-' + pending + '.json');
      assert.equal(existsSync(unconfirmedBackup), true);
      assert.equal(existsSync(unconfirmedBackup + '.confirmed'), false);
      assert.deepEqual(readFileSync(target), installed);
      assert.throws(() => restoreWiring(pending,library,base), /not confirmed/);
      assert.deepEqual(readFileSync(target), installed);
      rmSync(target); // Explicit fixture-owner cleanup, not HB rollback.
      assert.equal(existsSync(join(base,'.gemini/settings.json')),false);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});
