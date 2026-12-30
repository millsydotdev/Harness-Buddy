import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approveCapabilityActivation, capabilitySupportInfo, importCapability, nativeCapabilityTarget, previewCapabilityWiring, restoreWiring, trustCapability, wireCapability } from './capabilities.js';
import { importSkills, scanSkills, trustSkill } from './skills.js';

test('Gemini CLI global named definitions follow GEMINI_CLI_HOME while project definitions stay project-local', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-gemini-cli-home-')));
  const home = join(root, 'home');
  const config = join(root, 'alternate-gemini-home');
  const project = join(root, 'project');
  const library = join(root, 'library');
  const source = join(root, 'source');
  const keys = ['HOME', 'USERPROFILE', 'GEMINI_CLI_HOME'] as const;
  const before = keys.map(key => process.env[key]);
  try {
    for (const dir of [home, config, project, source]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    process.env.HOME = process.env.USERPROFILE = home;
    process.env.GEMINI_CLI_HOME = config;
    assert.equal(nativeCapabilityTarget('workflow', 'gemini', home, 'global'), join(config, '.gemini', 'commands'));
    assert.equal(nativeCapabilityTarget('prompt-command', 'gemini', home, 'global'), join(config, '.gemini', 'commands'));
    assert.equal(nativeCapabilityTarget('subagent', 'gemini', home, 'global'), join(config, '.gemini', 'agents'));
    assert.equal(nativeCapabilityTarget('workflow', 'gemini', project, 'project'), join(project, '.gemini', 'commands'));
    assert.equal(nativeCapabilityTarget('subagent', 'gemini', project, 'project'), join(project, '.gemini', 'agents'));

    writeFileSync(join(source, 'release.md'), '# Verify release notes\n\nCheck the authored fixture and summarize missing evidence.\n');
    const item = importCapability('workflow', source, { home: library, name: 'release-check', description: 'Verify release notes.' });
    trustCapability(item.id, library);
    approveCapabilityActivation(item.id, library, 'gemini');

    const preview = previewCapabilityWiring(item.id, 'gemini', home, library, 'global');
    assert.equal(preview.target, join(config, '.gemini', 'commands'));
    const globalReceipt = wireCapability(item.id, 'gemini', home, library, 'global');
    assert.equal(globalReceipt.target, join(config, '.gemini', 'commands'));
    const globalFile = join(config, '.gemini', 'commands', 'release-check.toml');
    assert.ok(existsSync(globalFile));
    assert.equal(existsSync(join(home, '.gemini', 'commands', 'release-check.toml')), false);

    process.env.GEMINI_CLI_HOME = join(root, 'changed-gemini-home');
    assert.throws(() => restoreWiring(globalReceipt.transaction, library, home), /Invalid wiring backup/);
    assert.ok(existsSync(globalFile));
    process.env.GEMINI_CLI_HOME = config;
    restoreWiring(globalReceipt.transaction, library, home);
    assert.equal(existsSync(globalFile), false);

    const projectReceipt = wireCapability(item.id, 'gemini', project, library, 'project');
    assert.equal(projectReceipt.target, join(project, '.gemini', 'commands'));
    assert.ok(existsSync(join(projectReceipt.target, 'release-check.toml')));
    restoreWiring(projectReceipt.transaction, library, project);
    assert.equal(existsSync(join(projectReceipt.target, 'release-check.toml')), false);

    process.env.GEMINI_CLI_HOME = 'relative-config';
    assert.throws(() => previewCapabilityWiring(item.id, 'gemini', home, library, 'global'), /absolute/);
    assert.equal(existsSync(join(home, '.gemini')), false);

    const realConfig = join(root, 'linked-target');
    mkdirSync(realConfig);
    const configLink = join(root, 'config-link');
    symlinkSync(realConfig, configLink, 'junction');
    process.env.GEMINI_CLI_HOME = configLink;
    assert.throws(() => wireCapability(item.id, 'gemini', home, library, 'global'), /ordinary, canonical directory/);
    assert.equal(existsSync(join(home, '.gemini')), false);
  } finally {
    keys.forEach((key, i) => { if (before[i] === undefined) delete process.env[key]; else process.env[key] = before[i]; });
    rmSync(root, { recursive: true, force: true });
  }
});

test('Gemini CLI global skills, rule, and settings use the selected home; collisions and stale rollback fail closed', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-gemini-cli-home-all-')));
  const home = join(root, 'home');
  const config = join(root, 'alternate-gemini-home');
  const changedConfig = join(root, 'changed-gemini-home');
  const project = join(root, 'project');
  const library = join(root, 'library');
  const skillSource = join(root, 'skill-source');
  const ruleSource = join(root, 'rule-source');
  const mcpSource = join(root, 'mcp-source');
  const hookSource = join(root, 'hook-source');
  const keys = ['HOME', 'USERPROFILE', 'GEMINI_CLI_HOME'] as const;
  const before = keys.map(key => process.env[key]);
  try {
    for (const dir of [home, config, project, skillSource, ruleSource, mcpSource, hookSource]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    process.env.HOME = process.env.USERPROFILE = home;
    process.env.GEMINI_CLI_HOME = config;

    assert.equal(nativeCapabilityTarget('skill', 'gemini', home, 'global'), join(config, '.agents/skills'));
    assert.equal(nativeCapabilityTarget('rule', 'gemini', home, 'global'), config);
    for (const kind of ['hook', 'mcp'] as const) assert.equal(nativeCapabilityTarget(kind, 'gemini', home, 'global'), config);
    assert.equal(capabilitySupportInfo('lsp', 'gemini', 'global').support, 'preview-only');
    assert.equal(nativeCapabilityTarget('skill', 'gemini', project, 'project'), join(project, '.agents/skills'));
    assert.equal(nativeCapabilityTarget('rule', 'gemini', project, 'project'), project);
    for (const kind of ['hook', 'mcp'] as const) assert.equal(nativeCapabilityTarget(kind, 'gemini', project, 'project'), project);

    mkdirSync(join(skillSource, 'home-scope-skill'));
    writeFileSync(join(skillSource, 'home-scope-skill/SKILL.md'), '---\nname: home-scope-skill\ndescription: Authored home-scope fixture.\n---\nReview this local fixture only.\n');
    const skill = importSkills(scanSkills(skillSource, [{ path: skillSource, harness: 'fixture' }]), library).skills[0]!;
    trustSkill(skill.id, library);
    const geminiSkill = (dir: string) => {
      const packageDir = join(dir, 'foreign-skill');
      mkdirSync(packageDir, { recursive: true });
      writeFileSync(join(packageDir, 'SKILL.md'), '---\nname: home-scope-skill\ndescription: Foreign name collision.\n---\nStatic fixture.\n');
      return packageDir;
    };
    const geminiCollision = geminiSkill(join(config, '.gemini/skills'));
    assert.throws(() => previewCapabilityWiring(skill.id, 'gemini', home, library, 'global'), /namespace conflict/);
    rmSync(geminiCollision, { recursive: true, force: true });
    const agentsCollision = geminiSkill(join(config, '.agents/skills'));
    assert.throws(() => previewCapabilityWiring(skill.id, 'gemini', home, library, 'global'), /namespace conflict/);
    rmSync(agentsCollision, { recursive: true, force: true });

    const skillReceipt = wireCapability(skill.id, 'gemini', home, library, 'global');
    assert.equal(skillReceipt.target, join(config, '.agents/skills'));
    assert.ok(existsSync(join(config, '.agents/skills/home-scope-skill/SKILL.md')));
    assert.equal(existsSync(join(home, '.agents/skills/home-scope-skill/SKILL.md')), false);
    process.env.GEMINI_CLI_HOME = changedConfig;
    assert.throws(() => restoreWiring(skillReceipt.transaction, library, home), /Invalid wiring backup/);
    assert.ok(existsSync(join(config, '.agents/skills/home-scope-skill/SKILL.md')));
    process.env.GEMINI_CLI_HOME = config;
    restoreWiring(skillReceipt.transaction, library, home);
    assert.equal(existsSync(join(config, '.agents/skills/home-scope-skill/SKILL.md')), false);

    writeFileSync(join(ruleSource, 'rule.md'), 'Preserve this authored rule fixture.\n');
    const rule = importCapability('rule', ruleSource, { home: library, name: 'home-scope-rule' });
    trustCapability(rule.id, library);
    approveCapabilityActivation(rule.id, library, 'gemini');
    const defaultRuleOwner = '# Default Gemini home prose. Keep this exact text.\n\nDefault-only details: '+ 'd'.repeat(90)+'\n';
    const overrideRuleOwner = '# Selected Gemini override prose.\n';
    const defaultRulePath = join(home, '.gemini/GEMINI.md');
    const overrideRulePath = join(config, '.gemini/GEMINI.md');
    mkdirSync(join(home, '.gemini'), { recursive: true });
    mkdirSync(join(config, '.gemini'), { recursive: true });
    writeFileSync(defaultRulePath, defaultRuleOwner);
    writeFileSync(overrideRulePath, overrideRuleOwner);
    const rulePreview = previewCapabilityWiring(rule.id, 'gemini', home, library, 'global');
    assert.equal(rulePreview.target, config);
    assert.deepEqual(rulePreview.destinations.map(item => item.path), ['.gemini/GEMINI.md']);
    const ruleReceipt = wireCapability(rule.id, 'gemini', home, library, 'global');
    const overrideAfterWire = readFileSync(overrideRulePath, 'utf8');
    assert.ok(overrideAfterWire.startsWith(overrideRuleOwner));
    assert.match(overrideAfterWire, /harness-buddy-rule:home-scope-rule:begin/);
    assert.doesNotMatch(overrideAfterWire, /Default-only details/);
    assert.equal(readFileSync(defaultRulePath, 'utf8'), defaultRuleOwner);
    assert.equal(rulePreview.destinations[0]?.bytes, Buffer.byteLength(overrideAfterWire));
    process.env.GEMINI_CLI_HOME = changedConfig;
    assert.throws(() => restoreWiring(ruleReceipt.transaction, library, home), /Invalid wiring backup/);
    assert.equal(readFileSync(overrideRulePath, 'utf8'), overrideAfterWire);
    process.env.GEMINI_CLI_HOME = config;
    restoreWiring(ruleReceipt.transaction, library, home);
    assert.equal(readFileSync(overrideRulePath, 'utf8'), overrideRuleOwner);
    assert.equal(readFileSync(defaultRulePath, 'utf8'), defaultRuleOwner);

    delete process.env.GEMINI_CLI_HOME;
    const defaultRulePreview = previewCapabilityWiring(rule.id, 'gemini', home, library, 'global');
    assert.equal(defaultRulePreview.target, home);
    const defaultRuleReceipt = wireCapability(rule.id, 'gemini', home, library, 'global');
    const defaultAfterWire = readFileSync(defaultRulePath, 'utf8');
    assert.ok(defaultAfterWire.startsWith(defaultRuleOwner));
    assert.equal(readFileSync(overrideRulePath, 'utf8'), overrideRuleOwner);
    restoreWiring(defaultRuleReceipt.transaction, library, home);
    assert.equal(readFileSync(defaultRulePath, 'utf8'), defaultRuleOwner);
    process.env.GEMINI_CLI_HOME = config;
    const projectRulePreview = previewCapabilityWiring(rule.id, 'gemini', project, library, 'project');
    assert.equal(projectRulePreview.target, project);
    assert.deepEqual(projectRulePreview.destinations.map(item => item.path), ['GEMINI.md']);
    const projectRuleReceipt = wireCapability(rule.id, 'gemini', project, library, 'project');
    assert.ok(existsSync(join(project, 'GEMINI.md')));
    assert.equal(readFileSync(overrideRulePath, 'utf8'), overrideRuleOwner);
    restoreWiring(projectRuleReceipt.transaction, library, project);
    assert.equal(existsSync(join(project, 'GEMINI.md')), false);
    assert.equal(readFileSync(overrideRulePath, 'utf8'), overrideRuleOwner);

    writeFileSync(join(mcpSource, 'mcp.json'), JSON.stringify({ mcpServers: { fixture: { command: 'not-launched-fixture' } } }));
    writeFileSync(join(hookSource, 'hooks.json'), JSON.stringify({ hooks: { BeforeTool: [{ matcher: '^read_file$', hooks: [{ type: 'command', command: 'not-launched-fixture' }] }] } }));
    const mcp = importCapability('mcp', mcpSource, { home: library, name: 'home-scope-mcp' });
    trustCapability(mcp.id, library);
    approveCapabilityActivation(mcp.id, library, 'gemini');
    const mcpPreview = previewCapabilityWiring(mcp.id, 'gemini', home, library, 'global');
    assert.equal(mcpPreview.target, config);
    const mcpReceipt = wireCapability(mcp.id, 'gemini', home, library, 'global');
    const selectedSettings = join(config, '.gemini/settings.json');
    assert.deepEqual(mcpPreview.destinations.map(destination => destination.path), [join('.gemini','settings.json')]);
    assert.equal(JSON.parse(readFileSync(selectedSettings, 'utf8')).mcpServers.fixture.command, 'not-launched-fixture');
    assert.equal(existsSync(join(home, '.gemini/settings.json')), false);
    process.env.GEMINI_CLI_HOME = changedConfig;
    assert.throws(() => restoreWiring(mcpReceipt.transaction, library, home), /Invalid wiring backup/);
    assert.ok(existsSync(selectedSettings));
    process.env.GEMINI_CLI_HOME = config;
    restoreWiring(mcpReceipt.transaction, library, home);
    assert.equal(existsSync(selectedSettings), false);

    const hook = importCapability('hook', hookSource, { home: library, name: 'home-scope-hook' });
    const hookPreview = previewCapabilityWiring(hook.id, 'gemini', home, library, 'global');
    assert.equal(hookPreview.target, config);
    assert.deepEqual(hookPreview.destinations.map(destination => destination.path), [join('.gemini','settings.json')]);
    assert.equal(existsSync(join(home, '.gemini/settings.json')), false);

    const oldLegacyTarget = join(config, '.gemini/skills');
    const legacyTransaction = '523e4567-e89b-12d3-a456-426614174000';
    const backupDir = join(library, 'backups');
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(backupDir, `capability-wire-${legacyTransaction}.json`), JSON.stringify({
      version: 1, id: skill.id, kind: 'skill', harness: 'gemini', scope: 'global', homeDir: home, target: oldLegacyTarget,
      createdAt: new Date().toISOString(), files: [{ path: 'home-scope-skill/SKILL.md', existed: false, afterSha256: 'a'.repeat(64) }]
    }));
    process.env.GEMINI_CLI_HOME = changedConfig;
    assert.throws(() => restoreWiring(legacyTransaction, library, home), /Invalid wiring backup/);
    assert.equal(existsSync(join(changedConfig, '.gemini/skills/home-scope-skill/SKILL.md')), false);
    const legacyProjectTransaction = '623e4567-e89b-12d3-a456-426614174000';
    writeFileSync(join(backupDir, `capability-wire-${legacyProjectTransaction}.json`), JSON.stringify({
      version: 1, id: skill.id, kind: 'skill', harness: 'gemini', scope: 'project', homeDir: project, target: join(project, '.gemini/skills'),
      createdAt: new Date().toISOString(), files: [{ path: 'home-scope-skill/SKILL.md', existed: false, afterSha256: 'b'.repeat(64) }]
    }));
    assert.throws(() => restoreWiring(legacyProjectTransaction, library, project), /Invalid wiring backup/);
    assert.equal(existsSync(join(project, '.gemini/skills/home-scope-skill/SKILL.md')), false);

    delete process.env.HOME;
    process.env.USERPROFILE = home;
    process.env.GEMINI_CLI_HOME = config;
    assert.equal(nativeCapabilityTarget('skill', 'gemini'), join(config, '.agents/skills'));
  } finally {
    keys.forEach((key, i) => { if (before[i] === undefined) delete process.env[key]; else process.env[key] = before[i]; });
    rmSync(root, { recursive: true, force: true });
  }
});
