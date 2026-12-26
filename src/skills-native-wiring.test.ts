import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { windowsPrivateAcl, writePrivateNewFile } from './windows_acl.js';
import { authoredNativeHostFixture, fixtureHostPath } from './test_native_host_fixture.test-helper.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { getSkill, importSkills, scanSkills, setSkillPermission, trustSkill } from './skills.js';
import { readRegistry, writeRegistry } from './store.js';
import { approveReviewGroup, reviewReport } from './review.js';
import { registerPortablePackage, restorePortablePackage, restorePortablePackages } from './remote.js';
import { approveCapabilityActivation, approveCapabilitySync, capabilitySupport, discoverPlugins, importCapability, nativeSkillLinked, knownNativeSkillPublications, pluginStatus, restoreWiring, setPluginEnabled, trustCapability, wireCapability } from './capabilities.js';
import { withNativeWriter } from './native_writer.js';
import { tools } from './tool_catalog.js';
import { temp, createSkill } from './skills.test-helper.js';

test('native skill publication omits resources without current supporting-resource approval', () => {
  const root = temp();
  createSkill(root, 'scoped-skill', 'scoped-skill', 'A skill with a supporting guide.', { 'references/guide.md': 'Private supporting material.' });
  const library = join(temp(), 'library');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), library).skills[0]!;
  trustSkill(skill.id, library);
  const harnessHome = temp();

  const first = wireCapability(skill.id, 'codex', harnessHome, library);
  assert.equal(existsSync(join(first.target, skill.name, 'references/guide.md')), false);
  assert.equal(nativeSkillLinked(skill.id, 'codex', harnessHome, library), true);
  restoreWiring(first.transaction, library, harnessHome);

  setSkillPermission(skill.id, 'supportingResources', true, library);
  const second = wireCapability(skill.id, 'codex', harnessHome, library);
  assert.equal(readFileSync(join(second.target, skill.name, 'references/guide.md'), 'utf8'), 'Private supporting material.');
  assert.equal(nativeSkillLinked(skill.id, 'codex', harnessHome, library), true);
  restoreWiring(second.transaction, library, harnessHome);
});

test('native skill republishing removes revoked managed resources and preserves exact rollback state', () => {
  const root = temp();
  createSkill(root, 'managed-skill', 'managed-skill', 'A managed package.', { 'references/guide.md': 'approved guide' });
  const library = join(temp(), 'library');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), library).skills[0]!;
  trustSkill(skill.id, library);
  setSkillPermission(skill.id, 'supportingResources', true, library);
  const harnessHome = temp();
  const guide = join(harnessHome, '.agents/skills', skill.name, 'references/guide.md');

  const first = wireCapability(skill.id, 'codex', harnessHome, library);
  assert.equal(readFileSync(guide, 'utf8'), 'approved guide');
  setSkillPermission(skill.id, 'supportingResources', false, library);
  const revoked = wireCapability(skill.id, 'codex', harnessHome, library);
  assert.equal(existsSync(guide), false);
  assert.equal(nativeSkillLinked(skill.id, 'codex', harnessHome, library), true);
  assert.deepEqual(knownNativeSkillPublications(skill.id, harnessHome, library), ['codex', 'gemini', 'goose', 'freebuff']);

  setSkillPermission(skill.id, 'supportingResources', true, library);
  const restored = wireCapability(skill.id, 'codex', harnessHome, library);
  assert.equal(readFileSync(guide, 'utf8'), 'approved guide');
  restoreWiring(restored.transaction, library, harnessHome);
  assert.equal(existsSync(guide), false);
  restoreWiring(revoked.transaction, library, harnessHome);
  assert.equal(readFileSync(guide, 'utf8'), 'approved guide');
  restoreWiring(first.transaction, library, harnessHome);
  assert.equal(existsSync(guide), false);
});

test('native publication refuses modified managed files and unmanaged legacy collisions', () => {
  const root = temp();
  createSkill(root, 'managed-skill', 'managed-skill', 'A managed package.', { 'references/guide.md': 'approved guide' });
  const library = join(temp(), 'library');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), library).skills[0]!;
  trustSkill(skill.id, library);
  setSkillPermission(skill.id, 'supportingResources', true, library);
  const harnessHome = temp();
  const wired = wireCapability(skill.id, 'codex', harnessHome, library);
  const guide = join(wired.target, skill.name, 'references/guide.md');
  writeFileSync(guide, 'foreign edit');
  setSkillPermission(skill.id, 'supportingResources', false, library);
  assert.throws(() => wireCapability(skill.id, 'codex', harnessHome, library), process.platform === 'win32' ? /Windows native file physical owner\/DACL or bytes changed/ : /modified; refusing/);
  assert.equal(readFileSync(guide, 'utf8'), 'foreign edit');

  const legacyHome = temp();
  const legacyRoot = join(legacyHome, '.agents/skills', skill.name);
  mkdirSync(legacyRoot, { recursive: true });
  writeFileSync(join(legacyRoot, 'SKILL.md'), getSkill(skill.id, library).content);
  assert.throws(() => wireCapability(skill.id, 'codex', legacyHome, library), /legacy or foreign native skill directory/);
});

test('legacy Gemini skill wiring backups restore on POSIX but Windows refuses unconfirmed owner receipts', () => {
  const root = temp();
  createSkill(root, 'portable-skill', 'portable-skill', 'A portable skill.');
  const library = join(temp(), 'library');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), library).skills[0]!;
  trustSkill(skill.id, library);
  const harnessHome = temp();
  const legacyTarget = join(harnessHome, '.gemini/skills');
  const destination = join(legacyTarget, skill.name, 'SKILL.md');
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, getSkill(skill.id, library).content);
  const transaction = '123e4567-e89b-12d3-a456-426614174000';
  const backupDir = join(library, 'backups');
  mkdirSync(backupDir, { recursive: true });
  const backupPath = join(backupDir, `capability-wire-${transaction}.json`);
  writePrivateNewFile(backupPath, JSON.stringify({
    version: 1, id: skill.id, kind: 'skill', harness: 'gemini', homeDir: harnessHome, target: legacyTarget,
    createdAt: new Date().toISOString(), files: [{ path: `${skill.name}/SKILL.md`, existed: false, afterSha256: createHash('sha256').update(getSkill(skill.id, library).content).digest('hex') }]
  }));
  if (process.platform === 'win32') {
    assert.ok(windowsPrivateAcl(backupPath));
    assert.equal(existsSync(backupPath + '.confirmed'), false);
    const before = readFileSync(destination);
    const savedSnapshot = readFileSync(backupPath);
    assert.throws(() => restoreWiring(transaction, library, harnessHome), { message: 'Windows native publication was not confirmed; explicit review required.' });
    assert.deepEqual(readFileSync(destination), before);
    assert.deepEqual(readFileSync(backupPath), savedSnapshot);
    assert.equal(existsSync(backupPath + '.confirmed'), false);
  } else {
    restoreWiring(transaction, library, harnessHome);
    assert.equal(existsSync(destination), false);
  }
});

test('MCP and hook wiring merges harness JSON and rollback preserves existing configuration', () => {
  const source = temp();
  const mcpDir = join(source, 'docs-server');
  mkdirSync(mcpDir);
  writeFileSync(join(mcpDir, 'mcp.json'), JSON.stringify({ mcpServers: { docs: { command: 'node', args: ['server.js'], env: { API_KEY: '${API_KEY}' } } } }));
  const hookDir = join(source, 'session-hook');
  mkdirSync(hookDir);
  writeFileSync(join(hookDir, 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [{ matcher: '', hooks: [{ type: 'command', command: 'harness-buddy hook prompt' }] }] } }));
  const data = join(temp(), 'config-wire-data');
  const home = temp();

  const mcp = importCapability('mcp', mcpDir, { home: data });
  trustCapability(mcp.id, data); approveCapabilityActivation(mcp.id, data);
  const claudeConfig = join(home, '.claude.json');
  const originalClaude = JSON.stringify({ unrelated: { keep: true }, mcpServers: { existing: { url: 'https://example.test/mcp' } } }, null, 2) + '\n';
  writeFileSync(claudeConfig, originalClaude);
  const mcpTransaction = wireCapability(mcp.id, 'claude', home, data);
  const changedClaude = JSON.parse(readFileSync(claudeConfig, 'utf8'));
  assert.equal(changedClaude.unrelated.keep, true);
  assert.equal(changedClaude.mcpServers.existing.url, 'https://example.test/mcp');
  assert.deepEqual(changedClaude.mcpServers.docs.env, { API_KEY: '${API_KEY}' });
  restoreWiring(mcpTransaction.transaction, data, home);
  assert.equal(readFileSync(claudeConfig, 'utf8'), originalClaude);

  const hook = importCapability('hook', hookDir, { home: data });
  trustCapability(hook.id, data); approveCapabilityActivation(hook.id, data);
  const geminiConfig = join(home, '.gemini', 'settings.json');
  mkdirSync(dirname(geminiConfig), { recursive: true });
  const originalGemini = JSON.stringify({ feature: 'preserved' }, null, 2) + '\n';
  writeFileSync(geminiConfig, originalGemini);
  const hookTransaction = wireCapability(hook.id, 'gemini', home, data);
  const changedGemini = JSON.parse(readFileSync(geminiConfig, 'utf8'));
  assert.equal(changedGemini.feature, 'preserved');
  assert.equal(changedGemini.hooks.SessionStart.length, 1);
  restoreWiring(hookTransaction.transaction, data, home);
  assert.equal(readFileSync(geminiConfig, 'utf8'), originalGemini);

  const pluginDir = join(source, 'opencode-plugin');
  mkdirSync(pluginDir);
  writeFileSync(join(pluginDir, 'index.ts'), 'export const plugin = () => ({})');
  const plugin = importCapability('plugin', pluginDir, { name: 'review-tools', home: data });
  trustCapability(plugin.id, data); approveCapabilityActivation(plugin.id, data);
  const pluginWiring = wireCapability(plugin.id, 'opencode', home, data);
  const pluginFile = join(pluginWiring.target, 'review-tools', 'index.ts');
  assert.equal(readFileSync(pluginFile, 'utf8'), 'export const plugin = () => ({})');
  assert.equal(pluginStatus(data, home)[0]?.integrity, 'valid');
  restoreWiring(pluginWiring.transaction, data, home);
  assert.equal(existsSync(pluginFile), false);
  assert.equal(pluginStatus(data, home)[0]?.integrity, 'not-installed');

  const geminiPluginDir = join(source, 'gemini-extension');
  mkdirSync(geminiPluginDir);
  writeFileSync(join(geminiPluginDir, 'gemini-extension.json'), JSON.stringify({ name: 'gemini-ext', version: '1.0.0' }));
  writeFileSync(join(geminiPluginDir, 'GEMINI.md'), 'Extension instructions.');
  const geminiPlugin = importCapability('plugin', geminiPluginDir, { name: 'gemini-ext', home: data });
  trustCapability(geminiPlugin.id, data); approveCapabilityActivation(geminiPlugin.id, data);
  const geminiInstall = wireCapability(geminiPlugin.id, 'gemini', home, data);
  assert.equal(pluginStatus(data, home).find(item => item.id === geminiPlugin.id)?.integrity, 'valid');
  assert.equal(readFileSync(join(geminiInstall.target, 'gemini-ext', 'gemini-extension.json'), 'utf8').includes('gemini-ext'), true);
  restoreWiring(geminiInstall.transaction, data, home);
});

test('agent and subagent capability support is disabled across native harnesses', () => {
  const source = temp();
  const home = join(temp(), 'agent-format-data');
  writeFileSync(join(source, 'agent.md'), '---\nname: researcher\ndescription: Research focused tasks\n---\nResearch carefully.');
  for (const harness of ['codex','claude','gemini','opencode'] as const) {
    assert.equal(capabilitySupport('agent', harness), 'unsupported');
    assert.equal(capabilitySupport('subagent', harness), 'unsupported');
  }
});

test('OpenCode tool modules and shell commands wire as harness-launched definitions with rollback', () => {
  const home = join(temp(), 'tool-data');
  const harnessHome = temp();
  const toolSource = temp();
  const toolDefinition = 'import { tool } from "@opencode-ai/plugin"; export default tool({ description: "Authored inert tool", args: {}, async execute() { return "search result"; } });';
  writeFileSync(join(toolSource, 'search.ts'), toolDefinition);
  const tool = importCapability('tool', toolSource, { home, name: 'search' });
  trustCapability(tool.id, home); approveCapabilityActivation(tool.id, home);
  const toolWire = wireCapability(tool.id, 'opencode', harnessHome, home);
  const toolFile = join(toolWire.target, 'search.ts');
  assert.equal(readFileSync(toolFile, 'utf8'), toolDefinition);
  restoreWiring(toolWire.transaction, home, harnessHome);
  assert.equal(existsSync(toolFile), false);

  const shellSource = temp();
  writeFileSync(join(shellSource, 'status.md'), 'Show repository status: !`git status --short`');
  const command = importCapability('shell-command', shellSource, { home, name: 'status' });
  trustCapability(command.id, home); approveCapabilityActivation(command.id, home);
  const commandWire = wireCapability(command.id, 'opencode', harnessHome, home);
  const commandFile = join(commandWire.target, 'status.md');
  assert.equal(readFileSync(commandFile, 'utf8').includes('!`git status --short`'), true);
  restoreWiring(commandWire.transaction, home, harnessHome);
  assert.equal(existsSync(commandFile), false);
});

test('Claude plugins are discovered, wired, and toggled only after hash approval through its CLI', () => {
  const source = temp();
  mkdirSync(join(source, '.claude-plugin'));
  writeFileSync(join(source, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'helper' }));
  writeFileSync(join(source, 'README.md'), 'Local plugin package.');
  const data = join(temp(), 'claude-plugin-data');
  const harnessHome = temp();
  const plugin = importCapability('plugin', source, { name: 'helper', home: data });
  trustCapability(plugin.id, data);
  approveCapabilityActivation(plugin.id, data);
  const transaction = wireCapability(plugin.id, 'claude', harnessHome, data);
  assert.equal(discoverPlugins(data, harnessHome).some(item => item.harness === 'claude' && item.name === 'helper' && item.registered), true);

  const bin = join(temp(), 'bin');
  mkdirSync(bin);
  const capture = join(temp(), 'args.txt');
  const cli=authoredNativeHostFixture(bin,'claude','require("node:fs").writeFileSync(process.env.PLUGIN_ARGS_CAPTURE,process.argv.slice(2).join(" ")+"\\n")');
  const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>key.toLowerCase()!=='path')),HOME:harnessHome,USERPROFILE:harnessHome,PATH:fixtureHostPath(cli,process.env.PATH??''),PLUGIN_ARGS_CAPTURE:capture};
  const disabledResult=setPluginEnabled(plugin.id,'claude',false,data,harnessHome,env,cli);
  assert.equal(disabledResult.enabled,false);assert.equal(disabledResult.runtimeObserved,false);
  assert.equal(readFileSync(capture, 'utf8').trim(), 'plugin disable helper@skills-dir --scope user');
  const enabledResult=setPluginEnabled(plugin.id,'claude',true,data,harnessHome,env,cli);
  assert.equal(enabledResult.enabled,true);assert.equal(enabledResult.runtimeObserved,false);
  assert.equal(readFileSync(capture, 'utf8').trim(), 'plugin enable helper@skills-dir --scope user');
  restoreWiring(transaction.transaction, data, harnessHome);
});

test('OpenCode V1 local plugin configuration uses the exact module, rollback, and no inferred runtime', () => {
  const source=temp();
  writeFileSync(join(source,'index.ts'),'export const plugin = () => ({})');
  const data=join(temp(),'opencode-plugin-data');
  const harnessHome=temp();
  const plugin=importCapability('plugin',source,{name:'review-tools',home:data});
  trustCapability(plugin.id,data);
  assert.ok(approveCapabilityActivation(plugin.id,data).activationPermissions.includes('executable:opencode-native-plugin-module-on-host-start'));
  const env={HOME:harnessHome,HARNESS_BUDDY_OPENCODE_SCHEMA:'v1'};
  const configPath=join(harnessHome,'.config/opencode/opencode.json');
  mkdirSync(dirname(configPath),{recursive:true});
  const original=JSON.stringify({model:'keep-me',plugin:['unrelated-package@1.2.3',['other',{keep:true}]]},null,2)+'\n';
  writeFileSync(configPath,original);
  assert.throws(()=>setPluginEnabled(plugin.id,'opencode',true,data,harnessHome,env),/exact host/);
  const staged=wireCapability(plugin.id,'opencode',harnessHome,data);
  const target=staged.target;
  const lockOwner=temp();
  withNativeWriter(lockOwner,dirname(configPath),'held-foreign-registry',()=>{
    assert.throws(()=>wireCapability(plugin.id,'opencode',harnessHome,data),/busy|recovery/i);
    assert.throws(()=>setPluginEnabled(plugin.id,'opencode',true,data,harnessHome,env),/busy|recovery/i);
    assert.throws(()=>restoreWiring(staged.transaction,data,harnessHome),/busy|recovery/i);
    assert.equal(readFileSync(configPath,'utf8'),original);
    assert.equal(readFileSync(join(target,'review-tools','index.ts'),'utf8'),'export const plugin = () => ({})');
  });
  const legacy=readRegistry(data);delete legacy.capabilities.find(item=>item.id===plugin.id)!.activationPermissionsHash;writeRegistry(legacy,data);
  assert.throws(()=>setPluginEnabled(plugin.id,'opencode',true,data,harnessHome,env),/activation approval/);
  approveCapabilityActivation(plugin.id,data);
  const entry=pathToFileURL(join(target,'review-tools','index.ts')).href;
  assert.equal(pluginStatus(data,harnessHome,env)[0]?.hostStates.opencode.registration,'not-configured');
  assert.equal(pluginStatus(data,harnessHome,env)[0]?.hostStates.opencode.runtimeObserved,false);
  assert.throws(()=>setPluginEnabled(plugin.id,'opencode',true,data,harnessHome,{HOME:harnessHome}),/explicit V1/);
  assert.throws(()=>setPluginEnabled(plugin.id,'claude',true,data,harnessHome,env),/exact host/);
  assert.equal(readFileSync(configPath,'utf8'),original);
  let enabled=setPluginEnabled(plugin.id,'opencode',true,data,harnessHome,env);
  assert.equal(enabled.configurationStatus,'configured');
  assert.equal(enabled.runtimeObserved,false);
  assert.deepEqual(JSON.parse(readFileSync(configPath,'utf8')).plugin,['unrelated-package@1.2.3',['other',{keep:true}],entry]);
  assert.equal(pluginStatus(data,harnessHome,env)[0]?.hostStates.opencode.registration,'configured');
  assert.throws(()=>restoreWiring(staged.transaction,data,harnessHome),/still configured/);
  assert.ok(existsSync(join(target,'review-tools','index.ts')));
  if (process.platform === 'win32') {
    // Genuine positive rollback of an enable operation while its exact named
    // publication owner is still current. Later disable/undo recreates the
    // enabled bytes, but it must not resurrect this physical owner receipt.
    assert.equal(restoreWiring(enabled.transaction!,data,harnessHome).restored,1);
    assert.equal(readFileSync(configPath,'utf8'),original);
    assert.equal(pluginStatus(data,harnessHome,env)[0]?.hostStates.opencode.registration,'not-configured');
    enabled=setPluginEnabled(plugin.id,'opencode',true,data,harnessHome,env);
    assert.equal(enabled.configurationStatus,'configured');
    assert.equal(enabled.runtimeObserved,false);
  }
  const physicalIdentity=()=>{const row=lstatSync(configPath,{bigint:true});return {dev:row.dev,ino:row.ino,birthtimeNs:row.birthtimeNs};};
  const enabledIdentity=process.platform==='win32'?physicalIdentity():undefined;
  const enabledBytes=readFileSync(configPath);
  const disabled=setPluginEnabled(plugin.id,'opencode',false,data,harnessHome,env);
  assert.equal(disabled.configurationStatus,'not-configured');
  assert.deepEqual(JSON.parse(readFileSync(configPath,'utf8')).plugin,['unrelated-package@1.2.3',['other',{keep:true}]]);
  const beforeDynamicRollback=readFileSync(configPath,'utf8');
  const dynamicRollback=JSON.stringify({plugin:[],unrelated:'{env:HB_PLUGIN_REF}'});
  if (process.platform !== 'win32') {
    writeFileSync(configPath,dynamicRollback);
    assert.throws(()=>restoreWiring(disabled.transaction!,data,harnessHome),/dynamic configuration/);
    assert.equal(readFileSync(configPath,'utf8'),dynamicRollback);
    writeFileSync(configPath,beforeDynamicRollback);
  }
  const revoked=readRegistry(data);revoked.capabilities.find(item=>item.id===plugin.id)!.runtimeTrust='untrusted';writeRegistry(revoked,data);
  const disabledBytes=readFileSync(configPath,'utf8');
  assert.throws(()=>restoreWiring(disabled.transaction!,data,harnessHome),/current exact trust/);
  assert.equal(readFileSync(configPath,'utf8'),disabledBytes);
  trustCapability(plugin.id,data);approveCapabilityActivation(plugin.id,data);
  const oldHome=process.env.HOME, oldSchema=process.env.HARNESS_BUDDY_OPENCODE_SCHEMA;
  try {
    process.env.HOME=harnessHome;process.env.HARNESS_BUDDY_OPENCODE_SCHEMA='v2';
    assert.throws(()=>restoreWiring(disabled.transaction!,data,harnessHome),/schema conflicts/);
    assert.equal(readFileSync(configPath,'utf8'),disabledBytes);
  } finally {
    if(oldHome===undefined) delete process.env.HOME; else process.env.HOME=oldHome;
    if(oldSchema===undefined) delete process.env.HARNESS_BUDDY_OPENCODE_SCHEMA; else process.env.HARNESS_BUDDY_OPENCODE_SCHEMA=oldSchema;
  }
  assert.equal(restoreWiring(disabled.transaction!,data,harnessHome).restored,1);
  assert.equal(pluginStatus(data,harnessHome,env)[0]?.hostStates.opencode.registration,'configured');
  if (process.platform === 'win32') {
    // The current bytes match the earlier enabled configuration, but actual
    // checked File.Replace during rollback published a different named owner.
    assert.deepEqual(readFileSync(configPath),enabledBytes);
    assert.notDeepEqual(physicalIdentity(),enabledIdentity);
    const staleBackup=join(data,'backups',`capability-wire-${enabled.transaction}.json`);
    const staleBackupBytes=readFileSync(staleBackup);
    const staleConfirmation=readFileSync(staleBackup+'.confirmed');
    const currentIdentity=physicalIdentity();
    assert.throws(()=>restoreWiring(enabled.transaction!,data,harnessHome), {
      message:'Windows native file physical owner/DACL or bytes changed after publication; explicit review required.'
    });
    assert.deepEqual(physicalIdentity(),currentIdentity);
    assert.deepEqual(readFileSync(configPath),enabledBytes);
    assert.deepEqual(readFileSync(staleBackup),staleBackupBytes);
    assert.deepEqual(readFileSync(staleBackup+'.confirmed'),staleConfirmation);
    // A fresh explicitly authorized current-owner operation is the safe way
    // to disable the plugin. Preserve the real original unrelated bytes.
    const freshDisable=setPluginEnabled(plugin.id,'opencode',false,data,harnessHome,env);
    assert.equal(freshDisable.configurationStatus,'not-configured');
    assert.equal(freshDisable.runtimeObserved,false);
    assert.equal(readFileSync(configPath,'utf8'),original);
    // Retain the original primary-file dynamic-substitution rollback
    // negative on this separate receipt, without reusing it after a raw edit.
    writeFileSync(configPath,dynamicRollback);
    assert.throws(()=>restoreWiring(freshDisable.transaction!,data,harnessHome),/dynamic configuration/);
    assert.equal(readFileSync(configPath,'utf8'),dynamicRollback);
    writeFileSync(configPath,original);
  } else {
    restoreWiring(enabled.transaction!,data,harnessHome);
    assert.equal(readFileSync(configPath,'utf8'),original);
  }
  const alias=join(harnessHome,'alias.ts');
  symlinkSync(join(target,'review-tools','index.ts'),alias);
  for(const other of [{'{env:HB_PLUGIN_KEY}':[entry]},{model:'{env:HB_UNRELATED}',plugin:[]},{unrelated:'{file:authored-private.txt}',plugin:[]},{plugin:['{env:HB_PLUGIN_REF}']},{plugin:['{file:authored-private.txt}']},{plugin:[pathToFileURL(alias).href]},{plugins:['old']},{plugin:[[entry,{owner:true}]]},{plugin:[entry,entry]},{mcp:{servers:{}},plugin:[]}]) {
    const bytes=JSON.stringify(other);writeFileSync(configPath,bytes);
    assert.throws(()=>setPluginEnabled(plugin.id,'opencode',true,data,harnessHome,env),/legacy|reference|duplicated|V2|dynamic|linked/);
    assert.equal(readFileSync(configPath,'utf8'),bytes);
    if(!Object.hasOwn(other,'mcp')) {
      assert.throws(()=>restoreWiring(staged.transaction,data,harnessHome),/plugin|reference|configuration/i);
      assert.equal(readFileSync(configPath,'utf8'),bytes);
      assert.equal(readFileSync(join(target,'review-tools','index.ts'),'utf8'),'export const plugin = () => ({})');
    }
  }
  writeFileSync(configPath,original);
  const jsonc=join(dirname(configPath),'opencode.jsonc');
  const comment='// {env:HB_PLUGIN_COMMENT}\n{}\n';
  writeFileSync(jsonc,comment);
  assert.throws(()=>restoreWiring(staged.transaction,data,harnessHome),/dynamic configuration/);
  assert.equal(readFileSync(jsonc,'utf8'),comment);
  assert.equal(readFileSync(configPath,'utf8'),original);
  rmSync(jsonc);
  writeFileSync(join(target,'review-tools','index.ts'),'changed');
  assert.throws(()=>setPluginEnabled(plugin.id,'opencode',true,data,harnessHome,env),/exact host/);
  assert.equal(readFileSync(configPath,'utf8'),original);
});

test('generic capability sync approval is separate from runtime trust and is not inherited by portable restoration', () => {
  const source = temp();
  const bytes = Buffer.from(JSON.stringify({ mcpServers: { docs: { command: 'node', args: ['server.js'] } } }));
  writeFileSync(join(source, 'mcp.json'), bytes);
  const sourceHome = join(temp(), 'source-data');
  const capability = importCapability('mcp', source, { home: sourceHome, name: 'docs' });
  const approved = approveCapabilitySync(capability.id, sourceHome);
  assert.equal(approved.syncApprovalHash, capability.sha256);
  assert.equal(approved.runtimeTrust, 'untrusted');
  assert.equal(approved.trustHash, undefined);
  const portable = { id: capability.id, kind: 'mcp' as const, name: capability.name, description: capability.description, sha256: capability.sha256, files: capability.files, packageFormatVersion: 2 as const };
  const repository = temp();
  const target = join(repository, 'library', 'capabilities', capability.id, capability.name, 'mcp.json');
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes);
  const localHome = join(temp(), 'pulled-data');
  assert.deepEqual(restorePortablePackages([portable], repository, localHome), { restored: 1, skipped: 0 });
  const registry = readRegistry(localHome);
  assert.equal(registerPortablePackage(registry, portable), false);
  assert.equal(registry.capabilities[0]?.runtimeTrust, 'untrusted');
  assert.equal(registry.capabilities[0]?.syncApprovalHash, undefined);
  assert.equal(registry.capabilities[0]?.reviewRequired, true);
  assert.deepEqual(registry.capabilities[0]?.sources, []);
  assert.equal(restorePortablePackage(portable, repository, localHome), false);
});

test('capability CLI rejects delegated agents and still imports typed MCP records as JSON', () => {
  const source = temp();
  writeFileSync(join(source, 'mcp.json'), '{"mcpServers":{}}');
  const home = join(temp(), 'capability-cli-data');
  const env = { ...process.env, HARNESS_BUDDY_HOME: home };
  const blocked = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'capability', 'import', 'subagent', source, '--name', 'auditor', '--description', 'Review code', '--json'], { encoding: 'utf8', env });
  assert.notEqual(blocked.status, 0);
  assert.match(JSON.parse(blocked.stdout).error.message, /delegation is not supported/);
  const imported = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'capability', 'import', 'mcp', source, '--name', 'auditor', '--description', 'Review code', '--json'], { encoding: 'utf8', env });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(JSON.parse(imported.stdout).kind, 'mcp');
  const listed = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'capability', 'search', 'review', '--json'], { encoding: 'utf8', env });
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(JSON.parse(listed.stdout)[0]?.name, 'auditor');
});

test('static review groups recommend but do not approve, and group approval is content-hash bound', () => {
  const root = temp();
  createSkill(root, 'review-target', 'review-target', 'Review a task.');
  const home = join(temp(), 'data');
  const item = importSkills(scanSkills(root, [{ path: root, harness: 'Codex / shared Agent Skills' }]), home).skills[0]!;
  const report = reviewReport(home);
  const group = report.groups.find(row => row.skills.some(skill => skill.id === item.id))!;
  assert.equal(group.runtimeTrusted, 0);
  approveReviewGroup(group.id, 'runtime', home);
  assert.equal(reviewReport(home).groups.find(row => row.id === group.id)?.runtimeTrusted, 1);
  const registry = readRegistry(home);
  assert.equal(registry.skills[0]?.syncApprovalHash, undefined);
  const unknown = join(temp(), 'unknown');
  createSkill(unknown, 'unknown-source', 'unknown-source', 'An unknown-source package.');
  const unknownSkill = importSkills(scanSkills(unknown, [{ path: unknown, harness: 'fixture' }]), home).skills.at(-1)!;
  const unknownGroup = reviewReport(home).groups.find(row => row.skills.some(skill => skill.id === unknownSkill.id))!;
  assert.throws(() => approveReviewGroup(unknownGroup.id, 'runtime', home), /not eligible for batch runtime trust/);
});

test('static review orders higher-risk groups first', () => {
  const root = temp();
  const low = createSkill(root, 'low-risk', 'low-risk', 'A low-risk package.');
  const medium = createSkill(root, 'medium-risk', 'medium-risk', 'A medium-risk package.');
  writeFileSync(join(medium, 'LICENSE'), 'GPL-3.0');
  const project = join(root, 'project');
  mkdirSync(project);
  execFileSync('git', ['init', '--quiet', project], { stdio: 'pipe' });
  createSkill(project, 'high-risk', 'high-risk', 'A high-risk package.');
  const home = join(temp(), 'review-order-data');
  importSkills(scanSkills(root, [{ path: low, harness: 'fixture' }, { path: medium, harness: 'fixture' }, { path: project, harness: 'fixture' }]), home);
  const ranks = { low: 0, medium: 1, high: 2, critical: 3 } as const;
  const risks = reviewReport(home).groups.map(group => group.risk);
  assert.deepEqual(risks, [...risks].sort((a, b) => ranks[b] - ranks[a]));
  assert.deepEqual(risks.slice(0, 3), ['high', 'medium', 'low']);
});
