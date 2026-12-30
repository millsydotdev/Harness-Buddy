import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, symlinkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseGeminiSubagent, renderGeminiSubagent } from './gemini_subagent.js';
import { importCapability, trustCapability, approveCapabilityActivation, capabilitySupport, previewCapabilityWiring, wireCapability, restoreWiring } from './capabilities.js';
import { windowsPrivateAcl } from './windows_acl.js';

const authored = '---\nname: read-only-helper\ndescription: Inspect authored notes.\nkind: local\ntools: [read_file, grep_search]\nmodel: inherit\nmax_turns: 8\ntimeout_mins: 2\n---\nReview notes and report, do not edit.\n';

test('Gemini explicit native subagent manifest is local, exact-name, bounded and never inherits wildcard tools', () => {
  const validated = parseGeminiSubagent(authored, 'read-only-helper');
  assert.deepEqual(validated.definition.tools, ['read_file', 'grep_search']);
  assert.deepEqual(parseGeminiSubagent(renderGeminiSubagent(authored, 'read-only-helper'), 'read-only-helper'), validated);
  for (const bad of [
    authored.replace('tools: [read_file, grep_search]\n', ''),
    authored.replace('tools: [read_file, grep_search]', 'tools: ["*"]'),
    authored.replace('tools: [read_file, grep_search]', 'tools: [run_shell_command]'),
    authored.replace('tools: [read_file, grep_search]', 'tools: [read_file, read_file]'),
    authored.replace('name: read-only-helper', 'name: another-agent'),
    authored.replace('kind: local', 'kind: remote'),
    authored.replace('model: inherit', 'model: provider-override'),
    authored.replace('max_turns: 8', 'max_turns: 999'),
    authored.replace('timeout_mins: 2', 'timeout_mins: 999'),
    authored.replace('kind: local', 'kind: local\nmcp_servers: { external: { command: node } }'),
    authored.replace('kind: local', 'kind: local\nkind: remote'),
  ]) assert.throws(() => parseGeminiSubagent(bad, 'read-only-helper'), /Gemini subagent/);
});

test('Gemini native subagent publication needs existing opt-in, exact trust and activation, preserves scope and rollback', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-gemini-subagent-')));
  try {
    const source = join(root, 'source');
    const library = join(root, 'library');
    const home = join(root, 'home');
    const project = join(root, 'project');
    for (const dir of [source, home, project]) mkdirSync(dir);
    writeFileSync(join(source, 'definition.md'), authored);
    assert.equal(capabilitySupport('subagent', 'gemini'), 'unsupported');
    assert.equal(capabilitySupport('subagent', 'gemini', 'project', true), 'native');
    assert.equal(capabilitySupport('agent', 'gemini', 'project', true), 'preview-only');
    assert.throws(() => importCapability('subagent', source, { home: library, name: 'read-only-helper' }), /disabled/);
    const entry = importCapability('subagent', source, { home: library, name: 'read-only-helper', allowDeclarativeAgents: true });
    assert.throws(() => wireCapability(entry.id, 'gemini', home, library, 'global', true), /trust|approval/i);
    trustCapability(entry.id, library);
    approveCapabilityActivation(entry.id, library);
    assert.throws(() => wireCapability(entry.id, 'gemini', home, library), /disabled/);
    for (const [location, scope] of [[home, 'global'], [project, 'project']] as const) {
      const target = join(location, '.gemini/agents/read-only-helper.md');
      const owner = join(location, 'owner.md');
      const original = Buffer.from('Owner-authored independent subagent.\n');
      mkdirSync(join(location, '.gemini/agents'), { recursive: true });
      writeFileSync(target, original);
      assert.throws(() => previewCapabilityWiring(entry.id, 'gemini', location, library, scope, true), /refusing to overwrite/);
      assert.throws(() => wireCapability(entry.id, 'gemini', location, library, scope, true), /refusing to overwrite/);
      assert.deepEqual(readFileSync(target), original);
      rmSync(target);
      if (process.platform !== 'win32') {
        writeFileSync(owner, original);
        for (const create of [linkSync, symlinkSync]) {
          create(owner, target);
          assert.throws(() => previewCapabilityWiring(entry.id, 'gemini', location, library, scope, true), /refusing to overwrite|symlink/);
          assert.throws(() => wireCapability(entry.id, 'gemini', location, library, scope, true), /refusing to overwrite|symlink/);
          assert.deepEqual(readFileSync(owner), original);
          assert.deepEqual(readFileSync(target), original);
          rmSync(target);
        }
      }
      const preview = previewCapabilityWiring(entry.id, 'gemini', location, library, scope, true);
      assert.equal(preview.health.ok, true);
      assert.equal(existsSync(target), false);
      const receipt = wireCapability(entry.id, 'gemini', location, library, scope, true);
      const installed = parseGeminiSubagent(readFileSync(target, 'utf8'), entry.name);
      assert.deepEqual(installed.definition.tools, ['read_file','grep_search']);
      const bytes = readFileSync(target);
      const repeated = wireCapability(entry.id, 'gemini', location, library, scope, true);
      restoreWiring(repeated.transaction, library, location);
      assert.deepEqual(readFileSync(target), bytes);
      const backup=join(library,'backups','capability-wire-'+receipt.transaction+'.json'),confirmation=backup+'.confirmed';
      const backupBytes=readFileSync(backup),confirmationBytes=readFileSync(confirmation);
      const targetIdentity=process.platform==='win32'?lstatSync(target,{bigint:true}):undefined,acl=process.platform==='win32'?windowsPrivateAcl(target):undefined;
      if(process.platform==='win32')assert.ok(acl);
      writeFileSync(target, original);
      assert.throws(() => restoreWiring(receipt.transaction, library, location), process.platform==='win32'
        ? /Windows native file physical owner\/DACL or bytes changed after publication; explicit review required\./
        : /changed after activation/);
      assert.deepEqual(readFileSync(target), original);
      assert.deepEqual(readFileSync(backup),backupBytes);assert.deepEqual(readFileSync(confirmation),confirmationBytes);
      writeFileSync(target, bytes);
      if(targetIdentity){
        const restored=lstatSync(target,{bigint:true});
        assert.equal(restored.dev,targetIdentity.dev);assert.equal(restored.ino,targetIdentity.ino);assert.equal(restored.birthtimeNs,targetIdentity.birthtimeNs);assert.equal(restored.size,targetIdentity.size);assert.equal(restored.mode,targetIdentity.mode);
        assert.equal(windowsPrivateAcl(target),acl);
        restoreWiring(receipt.transaction,library,location);
        assert.equal(existsSync(target),false);assert.equal(existsSync(backup),false);assert.equal(existsSync(confirmation),false);
      }else{
        assert.throws(() => restoreWiring(receipt.transaction, library, location), /physical identity changed/);
        assert.deepEqual(readFileSync(target), bytes);
        assert.deepEqual(readFileSync(backup),backupBytes);assert.deepEqual(readFileSync(confirmation),confirmationBytes);
        rmSync(target); // Explicit fixture-owner cleanup after the refused stale receipt.
      }
      const fresh = wireCapability(entry.id, 'gemini', location, library, scope, true);
      restoreWiring(fresh.transaction, library, location);
      assert.equal(existsSync(target), false);
    }
    const unsafe = join(root, 'unsafe');
    mkdirSync(unsafe);
    writeFileSync(join(unsafe,'definition.md'), authored.replace('tools: [read_file, grep_search]\n',''));
    const bad = importCapability('subagent', unsafe, { home: library, name: 'read-only-helper', allowDeclarativeAgents: true });
    trustCapability(bad.id, library);
    approveCapabilityActivation(bad.id, library);
    assert.throws(() => wireCapability(bad.id, 'gemini', home, library, 'global', true), /explicitly declare/);
    assert.equal(existsSync(join(home,'.gemini/agents/read-only-helper.md')), false);
  } finally { rmSync(root, { force: true, recursive: true }); }
});
