import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { parsePiPrompt, renderPiPrompt } from './pi_prompt.js';
import { pathToFileURL } from 'node:url';
import { readNativeDriftInventory, importCapability, trustCapability, approveCapabilityActivation, capabilitySupport, previewCapabilityWiring, wireCapability, restoreWiring } from './capabilities.js';

test('Pi project prompt refuses an existing global name because the native loader selects global first', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-pi-prompt-shadow-')));
  const keys = ['HOME', 'USERPROFILE', 'PI_CODING_AGENT_DIR'] as const;
  const before = keys.map(key => process.env[key]);
  try {
    const home = join(root, 'home'), project = join(root, 'project'), agent = join(root, 'agent'), library = join(root, 'registry'), source = join(root, 'source');
    for (const dir of [home, project, agent, source]) mkdirSync(dir);
    process.env.HOME = process.env.USERPROFILE = home; process.env.PI_CODING_AGENT_DIR = agent;
    mkdirSync(join(agent, 'prompts'));
    const owner = join(agent, 'prompts', 'review.md');
    writeFileSync(owner, '---\ndescription: Global owner\n---\nUse global content.');
    writeFileSync(join(source, 'review.md'), 'Project content.');
    const record = importCapability('workflow', source, { home: library, name: 'review' });
    trustCapability(record.id, library); approveCapabilityActivation(record.id, library);
    assert.throws(() => previewCapabilityWiring(record.id, 'pi', project, library, 'project'), /Pi project prompt name is already loaded/);
    assert.throws(() => wireCapability(record.id, 'pi', project, library, 'project'), /Pi project prompt name is already loaded/);
    assert.equal(existsSync(join(project, '.pi', 'prompts', 'review.md')), false);
    assert.equal(readFileSync(owner, 'utf8'), '---\ndescription: Global owner\n---\nUse global content.');
  } finally {
    keys.forEach((key, i) => { if (before[i] === undefined) delete process.env[key]; else process.env[key] = before[i]; });
    rmSync(root, { recursive: true, force: true });
  }
});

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
  const keys = ['HOME', 'USERPROFILE', 'PI_CODING_AGENT_DIR'] as const;
  const before = keys.map(key => process.env[key]);
  try {
    const home = join(root, 'home');
    const project = join(root, 'project');
    const agent = join(root, 'outside-agent');
    const other = join(root, 'different-agent');
    const library = join(root, 'registry');
    for (const dir of [home, project, agent, other]) mkdirSync(dir);
    process.env.HOME = process.env.USERPROFILE = home;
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
        assert.throws(()=>restoreWiring(replaced.transaction,library,base),process.platform==='win32'?/Windows native file physical owner\/DACL or bytes changed after publication; explicit review required\./:/physical identity changed/);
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

test('Pi prompts use the native home and file URL directory across preview, apply, drift and rollback', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-pi-prompt-home-')));
  const home = join(root, 'user'), data = join(root, 'library'), source = join(root, 'source');
  const env = ['HOME', 'USERPROFILE', 'PI_CODING_AGENT_DIR'] as const;
  const before = env.map(key => process.env[key]);
  try {
    for (const path of [home, source]) mkdirSync(path, { mode: 0o700 });
    process.env.HOME = process.env.USERPROFILE = home;
    writeFileSync(join(source, 'note.md'), 'Review $1.');
    const custom = join(home, 'agent dir');
    for (const [kind, override, directory] of [
      ['prompt-command', '~', home],
      ['workflow', '~/agent dir', custom],
      ['prompt-command', pathToFileURL(custom).href, custom],
    ] as const) {
      const item = importCapability(kind, source, { home: data, name: 'scoped-note' });
      trustCapability(item.id, data);
      approveCapabilityActivation(item.id, data, 'pi');
      process.env.PI_CODING_AGENT_DIR = override;
      const target = join(directory, 'prompts'), file = join(target, 'scoped-note.md');
      assert.equal(previewCapabilityWiring(item.id, 'pi', home, data).target, target);
      assert.equal(existsSync(file), false);
      const receipt = wireCapability(item.id, 'pi', home, data);
      assert.equal(receipt.target, target);
      assert.equal(parsePiPrompt(readFileSync(file, 'utf8')).body, 'Review $1.');
      const inventory = () => readNativeDriftInventory(data, { globalHome: home });
      assert.ok(inventory().latest.some(row => row.transaction === receipt.transaction && row.destination === file));
      process.env.PI_CODING_AGENT_DIR = '~/different-agent';
      assert.ok(inventory().conflicts.some(row => row.transaction === receipt.transaction));
      assert.throws(() => restoreWiring(receipt.transaction, data, home), /Invalid wiring backup/);
      assert.equal(existsSync(file), true);
      process.env.PI_CODING_AGENT_DIR = directory;
      restoreWiring(receipt.transaction, data, home);
      assert.equal(existsSync(file), false);
    }
  } finally {
    env.forEach((key, i) => { if (before[i] === undefined) delete process.env[key]; else process.env[key] = before[i]; });
    rmSync(root, { recursive: true, force: true });
  }
});

function piFixtureEntries(root: string, home: string): { path: string; kind: string; dev: string; ino: string; size: string; mode: string; birthtimeNs: string }[] {
  const rows: { path: string; kind: string; dev: string; ino: string; size: string; mode: string; birthtimeNs: string }[] = [];
  const visit = (directory: string, depth: number): void => {
    for (const name of fs.readdirSync(directory).sort()) {
      if (rows.length >= 256) throw new Error('Pi home fixture snapshot exceeded its entry limit.');
      const path = join(directory, name), stat = fs.lstatSync(path, { bigint: true });
      rows.push({ path: relative(root, path).split(sep).join('/'), kind: stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : stat.isSymbolicLink() ? 'link' : 'other', dev: String(stat.dev), ino: String(stat.ino), size: String(stat.size), mode: String(stat.mode), birthtimeNs: String(stat.birthtimeNs) });
      if (stat.isDirectory() && !stat.isSymbolicLink() && depth < 3) visit(path, depth + 1);
    }
  };
  visit(home, 0);
  return rows;
}

function isolatedProfileEnvShape(root: string): { APPDATA: { set: boolean; absolute: boolean; insideFixture: boolean }; LOCALAPPDATA: { set: boolean; absolute: boolean; insideFixture: boolean } } {
  const classify = (key: 'APPDATA' | 'LOCALAPPDATA') => {
    const value = process.env[key];
    if (value === undefined) return { set: false, absolute: false, insideFixture: false };
    if (!isAbsolute(value)) return { set: true, absolute: false, insideFixture: false };
    const rel = relative(resolve(root), resolve(value));
    return { set: true, absolute: true, insideFixture: rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)) };
  };
  return { APPDATA: classify('APPDATA'), LOCALAPPDATA: classify('LOCALAPPDATA') };
}

test('Pi refuses ambiguous global prompt roots without redirecting project or isolated-home prompts', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-pi-prompt-scope-')));
  const home = join(root, 'user'), other = join(root, 'other'), project = join(root, 'project');
  const data = join(root, 'library'), source = join(root, 'source');
  const env = ['HOME', 'USERPROFILE', 'PI_CODING_AGENT_DIR'] as const;
  const before = env.map(key => process.env[key]);
  let homeEntriesBefore: string[] = [];
  const stageSnapshots: { stage: string; entries: ReturnType<typeof piFixtureEntries> }[] = [];
  const snapshot = (stage: string) => stageSnapshots.push({ stage, entries: piFixtureEntries(root, home) });
  let profileEnvShape: ReturnType<typeof isolatedProfileEnvShape> | undefined;
  let homeTreeBefore: ReturnType<typeof piFixtureEntries> = [];
  try {
    for (const path of [home, other, project, source]) mkdirSync(path, { mode: 0o700 });
    process.env.HOME = process.env.USERPROFILE = home;
    homeEntriesBefore = fs.readdirSync(home).sort();
    profileEnvShape = isolatedProfileEnvShape(root);
    homeTreeBefore = piFixtureEntries(root, home);
    assert.deepEqual(homeTreeBefore, [], 'isolated user-home fixture must begin empty');
    snapshot('after-profile-env-setup');
    writeFileSync(join(source, 'note.md'), 'Project note.');
    const item = importCapability('workflow', source, { home: data, name: 'scoped-workflow' });
    trustCapability(item.id, data);
    approveCapabilityActivation(item.id, data, 'pi');
    for (const [index, bad] of ['relative', '~someone/agent', '~/../outside', 'file://remote/agent',
      'file:///broken%ZZ', 'file:///tmp/agent?extra', 'file:///tmp/agent%00'].entries()) {
      process.env.PI_CODING_AGENT_DIR = bad;
      assert.throws(() => previewCapabilityWiring(item.id, 'pi', home, data), /Pi prompt/);
      snapshot(`before-invalid-global-wire-${index}`);
      assert.throws(() => wireCapability(item.id, 'pi', home, data), /Pi prompt/);
      snapshot(`after-invalid-global-wire-${index}`);
      assert.equal(previewCapabilityWiring(item.id, 'pi', other, data).target, join(other, '.pi/agent/prompts'));
    }
    snapshot('before-invalid-project-wire');
    assert.throws(() => wireCapability(item.id, 'pi', project, data, 'project'), /Pi prompt/);
    snapshot('after-invalid-project-wire');
    delete process.env.PI_CODING_AGENT_DIR;
    snapshot('before-valid-project-wire');
    const receipt = wireCapability(item.id, 'pi', project, data, 'project');
    snapshot('after-valid-project-wire');
    assert.equal(receipt.target, join(project, '.pi/prompts'));
    assert.ok(existsSync(join(receipt.target, 'scoped-workflow.md')));
    snapshot('before-project-rollback');
    restoreWiring(receipt.transaction, data, project);
    snapshot('after-project-rollback');
    assert.equal(existsSync(join(receipt.target, 'scoped-workflow.md')), false);
    for (const row of stageSnapshots) {
      assert.deepEqual(row.entries, homeTreeBefore, 'project operation changed isolated home tree; redacted attribution=' + JSON.stringify({ stage: row.stage, profileEnvShape }));
    }
    assert.deepEqual(fs.readdirSync(home).sort(), homeEntriesBefore, 'project wiring must not create or remove user-home entries; redacted attribution=' + JSON.stringify({ profileEnvShape, stageSnapshots }));
    assert.deepEqual(fs.readdirSync(other), []);
  } finally {
    env.forEach((key, i) => { if (before[i] === undefined) delete process.env[key]; else process.env[key] = before[i]; });
    rmSync(root, { recursive: true, force: true });
  }
});

test('Pi project prompts reject global shadows with normalized agent directory overrides', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-pi-shadow-normalized-')));
  const keys = ['HOME', 'USERPROFILE', 'PI_CODING_AGENT_DIR'] as const;
  const before = keys.map(key => process.env[key]);
  try {
    const home = join(root, 'home'), project = join(root, 'project'), agent = join(home, 'agent'), library = join(root, 'data'), source = join(root, 'source');
    for (const dir of [home, project, source, join(agent, 'prompts')]) mkdirSync(dir, { recursive: true });
    process.env.HOME = process.env.USERPROFILE = home;
    writeFileSync(join(agent, 'prompts', 'review.md'), 'Global owner');
    writeFileSync(join(source, 'review.md'), 'Project content');
    const record = importCapability('workflow', source, { home: library, name: 'review' });
    trustCapability(record.id, library); approveCapabilityActivation(record.id, library);
    for (const override of [agent, '~/agent', pathToFileURL(agent).href]) {
      process.env.PI_CODING_AGENT_DIR = override;
      assert.throws(() => previewCapabilityWiring(record.id, 'pi', project, library, 'project'), /already loaded/);
      assert.throws(() => wireCapability(record.id, 'pi', project, library, 'project'), /already loaded/);
    }
  } finally {
    keys.forEach((key, i) => { if (before[i] === undefined) delete process.env[key]; else process.env[key] = before[i]; });
    rmSync(root, { recursive: true, force: true });
  }
});
