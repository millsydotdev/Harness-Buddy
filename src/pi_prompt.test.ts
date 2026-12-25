import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parsePiPrompt, renderPiPrompt } from './pi_prompt.js';
import { importCapability, trustCapability, approveCapabilityActivation, capabilitySupport, previewCapabilityWiring, wireCapability, restoreWiring } from './capabilities.js';

test('Pi prompt templates preserve native argument syntax and reject ambiguous metadata', () => {
  const raw = '---\ndescription: Review notes\nargument-hint: "[focus]"\n---\nReview ${1:-correctness}. $@ $ARGUMENTS';
  const parsed = parsePiPrompt(raw);
  assert.deepEqual(parsePiPrompt(renderPiPrompt(raw, 'Unused')), parsed);
  assert.equal(parsePiPrompt(renderPiPrompt('Check source $1', 'Check source')).body, 'Check source $1');
  for (const bad of ['---\ndescription: x\ndescription: y\n---\nReview', '---\ncommand: shell\n---\nReview', '---\ndescription: x\n', '---\ndescription: [a]\n---\nReview']) {
    assert.throws(() => parsePiPrompt(bad), /Pi prompt/);
  }
});

test('Pi explicit prompt/workflow wiring uses the selected global agent root or project path, never overwrites unrelated bytes, and rolls back only current authority', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-pi-prompt-')));
  const keys = ['HOME', 'PI_CODING_AGENT_DIR'] as const;
  const before = keys.map(key => process.env[key]);
  try {
    const home = join(root, 'home');
    const project = join(root, 'project');
    const agent = join(root, 'outside-agent');
    const other = join(root, 'different-agent');
    const library = join(root, 'registry');
    for (const dir of [home, project, agent, other]) mkdirSync(dir);
    process.env.HOME = home;
    process.env.PI_CODING_AGENT_DIR = agent;
    assert.equal(capabilitySupport('prompt-command', 'pi'), 'native');
    assert.equal(capabilitySupport('workflow', 'pi', 'project'), 'native');
    for (const [kind, base, scope, prompts] of [
      ['prompt-command', home, 'global', join(agent,'prompts')],
      ['workflow', project, 'project', join(project,'.pi/prompts')]
    ] as const) {
      const source = join(root, kind);
      mkdirSync(source);
      writeFileSync(join(source, 'template.md'), 'Review $1 ${@:-all notes}.');
      const entry = importCapability(kind, source, { home: library, name: 'review-notes', description: 'Review notes.' });
      assert.throws(() => wireCapability(entry.id,'pi',base,library,scope), /trust|approval/i);
      trustCapability(entry.id,library);
      approveCapabilityActivation(entry.id,library);
      const target = join(prompts, 'review-notes.md');
      mkdirSync(prompts, {recursive:true});
      writeFileSync(target, 'Existing user prompt.');
      assert.throws(() => previewCapabilityWiring(entry.id,'pi',base,library,scope), /overwrite/);
      assert.throws(() => wireCapability(entry.id,'pi',base,library,scope), /overwrite/);
      assert.equal(readFileSync(target,'utf8'),'Existing user prompt.');
      rmSync(target);
      const plan = previewCapabilityWiring(entry.id,'pi',base,library,scope);
      assert.equal(plan.target,prompts); assert.equal(plan.health.ok,true);
      assert.equal(existsSync(target),false);
      const receipt = wireCapability(entry.id,'pi',base,library,scope);
      assert.equal(parsePiPrompt(readFileSync(target,'utf8')).body,'Review $1 ${@:-all notes}.');

      const installed = readFileSync(target);
      const beforeSame = fs.statSync(target);
      const repeated = wireCapability(entry.id,'pi',base,library,scope);
      const repeatedConfirmation = join(library,'backups','capability-wire-' + repeated.transaction + '.json.confirmed');
      assert.equal(existsSync(repeatedConfirmation), true);
      restoreWiring(repeated.transaction,library,base);
      const afterSame = fs.statSync(target);
      assert.equal(afterSame.ino,beforeSame.ino);
      assert.equal(afterSame.mtimeMs,beforeSame.mtimeMs);
      assert.deepEqual(readFileSync(target),installed);
      assert.equal(existsSync(repeatedConfirmation), false);
      if(scope==='global') {
        process.env.PI_CODING_AGENT_DIR=other;
        assert.throws(() => restoreWiring(receipt.transaction,library,base), /Invalid wiring backup/);
        assert.equal(existsSync(target),true);
        process.env.PI_CODING_AGENT_DIR=agent;
      }
      restoreWiring(receipt.transaction,library,base);
      assert.equal(existsSync(target),false);

      // A completed publication can later be replaced with byte-identical
      // owner content. Keep the original inode alive to make this a
      // deterministic different-file replacement, not a timing assumption.
      const replaced = wireCapability(entry.id,'pi',base,library,scope);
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
        assert.throws(() => wireCapability(entry.id,'pi',base,library,scope), (error: unknown) => {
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
      if(scope==='project') assert.equal(existsSync(join(project,'.pi/settings.json')),false);
    }
    assert.equal(existsSync(join(home,'.pi')),false);
    if(process.platform!=='win32') {
      const linked=join(root,'linked-agent');
      symlinkSync(agent,linked);
      process.env.PI_CODING_AGENT_DIR=linked;
      const source=join(root,'linked-template');
      mkdirSync(source);writeFileSync(join(source,'template.md'),'Review.');
      const entry=importCapability('prompt-command',source,{home:library,name:'linked'});
      trustCapability(entry.id,library);approveCapabilityActivation(entry.id,library);
      assert.throws(()=>wireCapability(entry.id,'pi',home,library),/ordinary|alias|symlink/);
      assert.equal(existsSync(join(agent,'prompts/linked.md')),false);
    }
  } finally {
    keys.forEach((key,index)=>{const value=before[index];if(value===undefined)delete process.env[key];else process.env[key]=value;});
    rmSync(root,{recursive:true,force:true});
  }
});
