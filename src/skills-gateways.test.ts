import { activeGooseConfigDirectory } from './host_config_paths.js';
import assert from 'node:assert/strict';
import { windowsPrivateAcl } from './windows_acl.js';
import { authoredNativeHostFixture, fixtureHostPath } from './test_native_host_fixture.test-helper.js';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { getSkill, importSkills, scanSkills, setSkillPermission, trustSkill } from './skills.js';
import { resolveSkills } from './resolver.js';
import { codexConsolidationPlan, codexHome, codexPromptHookConnected } from './harness.js';
import { connectCodex, connectCodexMcp, disconnectCodex, disconnectCodexMcp, codexGatewayConnected, harnessStatus, recordHarnessVerification, runtimeLaunchDescriptor } from './harness.js';
import { wireCapability } from './capabilities.js';
import { tools } from './tool_catalog.js';
import { temp, createSkill } from './skills.test-helper.js';

test('Codex consolidation preserves native skills and plugin and project routes', () => {
  const root = temp();
  const source = createSkill(root, 'managed-copy', 'managed-copy', 'Managed package.');
  const home = join(temp(), 'data');
  const imported = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  const native = [
    { name: 'managed-copy', path: join(source, 'SKILL.md'), scope: 'user', enabled: true },
    { name: 'harness-buddy', path: '/home/user/.agents/skills/harness-buddy/SKILL.md', scope: 'user', enabled: true },
    { name: 'plugin-skill', path: '/plugins/cache/plugin/SKILL.md', scope: 'user', enabled: true, pluginId: 'plugin' },
    { name: 'project-skill', path: '/project/.agents/skills/project-skill/SKILL.md', scope: 'project', enabled: true }
  ];
  assert.equal(codexConsolidationPlan(native, '/project', home)[0]?.reason, 'Matching central package is not runtime-trusted.');
  trustSkill(imported.id, home);
  let plan = codexConsolidationPlan(native, '/project', home);
  assert.equal(plan[0]?.action, 'keep');
  assert.match(plan[0]?.reason ?? '', /preserved/);
  assert.equal(plan[1]?.reason, 'The Harness Buddy gateway is always kept.');
  assert.equal(plan[2]?.action, 'keep');
  assert.equal(plan[3]?.action, 'keep');
  // Native path separators and actual cwd boundaries, not simple slash
  // suffix/prefix checks; an unrelated sibling never becomes project-local.
  const isolatedProject = join(root, 'project');
  const classified = codexConsolidationPlan([
    { name: 'child', path: join(isolatedProject, '.agents', 'skills', 'child', 'SKILL.md'), scope: 'user', enabled: true },
    { name: 'sibling', path: join(root, 'project-sibling', '.agents', 'skills', 'child', 'SKILL.md'), scope: 'user', enabled: true },
  ], isolatedProject, home);
  assert.deepEqual(classified.map(item => [item.category,item.action]), [['project-local','keep'],['user-managed','keep']]);
  if (process.platform === 'win32') {
    const forwardSlashPath = native[0]!.path.replaceAll('\\','/');
    assert.match(codexConsolidationPlan([{...native[0]!,path:forwardSlashPath}],isolatedProject,home)[0]?.reason??'',/preserved/);
  }
  writeFileSync(join(source, 'SKILL.md'), '---\nname: managed-copy\ndescription: Changed native copy.\n---\n');
  plan = codexConsolidationPlan(native, '/project', home);
  assert.equal(plan[0]?.action, 'keep');
  assert.match(plan[0]?.reason ?? '', /does not exactly match/);
});

test('resolver caps selection at five and skips the Harness Buddy gateway package', () => {
  const root = temp();
  for (let index = 0; index < 7; index++) createSkill(root, `workflow-${index}`, `workflow-${index}`, 'Resolve a workflow task.');
  createSkill(root, 'harness-buddy', 'harness-buddy', 'The Harness Buddy gateway.');
  const home = join(temp(), 'data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  skills.forEach(skill => trustSkill(skill.id, home));
  const result = resolveSkills('workflow task', { home, maxCandidates: 99 });
  assert.equal(skills.some(skill => skill.name === 'harness-buddy'), false);
  assert.equal(result.skills.length, 5);
});

test('dependency and parent selection rolls back when their combined context exceeds budget', () => {
  const root = temp();
  const parent = createSkill(root, 'large-workflow', 'large-workflow', 'Run violet workflow tasks.');
  const dependency = createSkill(root, 'small-reference', 'small-reference', 'Reference material.', { 'references/guide.md': 'x'.repeat(800) });
  writeFileSync(join(parent, 'SKILL.md'), `---\nname: large-workflow\ndescription: Run violet workflow tasks.\ndependencies:\n  - small-reference\n---\n\n${'instructions '.repeat(500)}`);
  const home = join(temp(), 'data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  skills.forEach(skill => trustSkill(skill.id, home));
  const result = resolveSkills('violet workflow tasks', { home, budget: 100 });
  assert.deepEqual(result.skills, []);
  assert.equal(result.estimatedTokens, 0);
  assert.ok(dependency.endsWith('small-reference'));
});

test('dependency closures may exceed the root candidate limit within the package limit', () => {
  const root = temp();
  const skills = [] as string[];
  for (let index = 0; index < 6; index++) {
    const directory = `chain-${index}`;
    const name = `chain-${index}`;
    const description = index === 0 ? 'Run a violet deployment workflow.' : `Reference fragment ${index}.`;
    const skillPath = createSkill(root, directory, name, description);
    skills.push(skillPath);
    if (index < 5) writeFileSync(join(skillPath, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\ndependencies:\n  - chain-${index + 1}\n---\n\n# ${name}\n`);
  }
  const home = join(temp(), 'data');
  const imported = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  imported.forEach(skill => trustSkill(skill.id, home));
  const oneRoot = resolveSkills('violet deployment workflow', { home, maxCandidates: 1 });
  const fiveRoots = resolveSkills('violet deployment workflow', { home, maxCandidates: 5 });
  assert.equal(oneRoot.skills.length, 6);
  assert.equal(fiveRoots.skills.length, 6);
  assert.equal(oneRoot.dependencyPlan?.status, 'resolved');
  assert.equal(skills.length, 6);
});

test('gateway installation is idempotent and disconnect removes only its managed block', () => {
  const path = join(temp(), '.codex', 'AGENTS.md');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'Personal Codex instructions.\n');
  const hooksPath = join(dirname(path), 'hooks.json');
  writeFileSync(hooksPath, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'personal-hook' }] }], UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'personal-prompt-hook' }] }] } }));
  connectCodex(path); connectCodex(path);
  assert.equal(codexGatewayConnected(path), true);
  assert.equal(codexPromptHookConnected(hooksPath), true);
  assert.equal((readFileSync(path, 'utf8').match(/harness-buddy:begin/g) ?? []).length, 1);
  assert.match(readFileSync(path, 'utf8'), /native discovery and activation tools first/);
  assert.match(readFileSync(path, 'utf8'), /optional transfer diagnostics/);
  assert.doesNotMatch(readFileSync(path, 'utf8'), /memory_search/);
  assert.equal(JSON.parse(readFileSync(hooksPath, 'utf8')).hooks.UserPromptSubmit.length, 2);
  assert.ok(JSON.parse(readFileSync(hooksPath, 'utf8')).hooks.UserPromptSubmit[0].hooks.some((hook: { command: string }) => hook.command === 'personal-prompt-hook'));
  const configured=readFileSync(path,'utf8');
  const begin=configured.indexOf('<!-- harness-buddy:begin -->'),end=configured.indexOf('<!-- harness-buddy:end -->')+'<!-- harness-buddy:end -->'.length;
  disconnectCodex(path);
  // No preimage proves ownership of adjacent separators. Preserve every
  // exact outside byte rather than silently deleting user line endings.
  assert.equal(readFileSync(path, 'utf8'), configured.slice(0,begin)+configured.slice(end));
  assert.ok(readFileSync(path,'utf8').startsWith('Personal Codex instructions.\n'));
  assert.deepEqual(JSON.parse(readFileSync(hooksPath, 'utf8')).hooks, { SessionStart: [{ hooks: [{ type: 'command', command: 'personal-hook' }] }], UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'personal-prompt-hook' }] }] });
  assert.equal(codexGatewayConnected(path), false);
  assert.equal(codexPromptHookConnected(hooksPath), false);
});

test('Codex MCP setup is preflighted and disconnect removes only the exact manager-owned server', () => {
  const root = temp(); const bin = join(root, 'bin'); mkdirSync(bin);
  const state = join(root, 'servers.json'); writeFileSync(state, '[]');
  const fake=authoredNativeHostFixture(bin,'codex',`const fs=require('node:fs'); const p=process.env.CODEX_TEST_STATE; const a=process.argv.slice(2); let rows=JSON.parse(fs.readFileSync(p,'utf8')); if(a[0]==='mcp'&&a[1]==='list') process.stdout.write(JSON.stringify(rows)); else if(a[0]==='mcp'&&a[1]==='add') { const i=a.indexOf('--'); const e=a.indexOf('--env'); const pair=e>=0?a[e+1].split('='):[]; const env=pair.length>1?{[pair[0]]:pair.slice(1).join('=')}:{}; rows.push({name:a[2],enabled:true,transport:{type:'stdio',command:a[i+1],args:a.slice(i+2),env}}); fs.writeFileSync(p,JSON.stringify(rows)); if(process.env.CODEX_FAIL_ADD){process.stdout.write('AUTHORED-HOST-PRIVATE-SENTINEL');process.stderr.write('AUTHORED-HOST-PRIVATE-SENTINEL');process.exit(9);} } else if(a[0]==='mcp'&&a[1]==='remove') { rows=rows.filter(row=>row.name!==a[2]); fs.writeFileSync(p,JSON.stringify(rows)); } else process.exit(2);`);
  const oldPath = process.env.PATH; const oldState = process.env.CODEX_TEST_STATE; const oldFailure = process.env.CODEX_FAIL_ADD; const oldCli=process.env.CODEX_CLI_PATH;
  process.env.PATH=fixtureHostPath(fake,oldPath??''); process.env.CODEX_CLI_PATH=fake; process.env.CODEX_TEST_STATE=state;
  try {
    process.env.CODEX_FAIL_ADD = '1';
    assert.throws(() => connectCodexMcp(),error=>{assert.ok(error instanceof Error);assert.match(error.message,/exit 9/);assert.doesNotMatch(String(error),/AUTHORED-HOST-PRIVATE-SENTINEL/);assert.equal(error.cause,undefined);return true;});
    assert.deepEqual(JSON.parse(readFileSync(state, 'utf8')), []);
    delete process.env.CODEX_FAIL_ADD;
    writeFileSync(state, JSON.stringify([{name:'harness-buddy',enabled:true,transport:{type:'stdio',command:process.execPath,args:[runtimeLaunchDescriptor().entryPoint,'mcp','serve'],env:{HARNESS_BUDDY_HOME: runtimeLaunchDescriptor().env.HARNESS_BUDDY_HOME}}}]));
    assert.equal(connectCodexMcp().alreadyConfigured, true);
    writeFileSync(state, '[]');
    assert.equal(connectCodexMcp().alreadyConfigured, false);
    assert.equal(connectCodexMcp().alreadyConfigured, true);
    assert.equal(disconnectCodexMcp().disconnected, true);
    assert.deepEqual(JSON.parse(readFileSync(state, 'utf8')), []);
    writeFileSync(state, JSON.stringify([{name:'harness-buddy',enabled:true,transport:{type:'stdio',command:'/other',args:['mcp','serve']}}]));
    assert.throws(() => connectCodexMcp(), /different configuration/);
    assert.throws(() => disconnectCodexMcp(), /different configuration/);
    assert.equal((JSON.parse(readFileSync(state, 'utf8')) as {transport:{command:string}}[])[0]?.transport.command, '/other');
  } finally {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    if (oldState === undefined) delete process.env.CODEX_TEST_STATE; else process.env.CODEX_TEST_STATE = oldState;
    if (oldFailure === undefined) delete process.env.CODEX_FAIL_ADD; else process.env.CODEX_FAIL_ADD = oldFailure;
    if(oldCli===undefined)delete process.env.CODEX_CLI_PATH;else process.env.CODEX_CLI_PATH=oldCli;
  }
});

test('runtime launch descriptor resolves symlinks and preserves paths with spaces and explicit data home', () => {
  const root = temp();
  const target = join(root, 'current runtime', 'cli.js');
  const link = join(root, 'harness-buddy');
  const home = join(root, 'private library');
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, '#!/usr/bin/env node\n');
  symlinkSync(target, link);
  const launch = runtimeLaunchDescriptor(link, home);
  assert.equal(launch.entryPoint, realpathSync(target));
  assert.equal(launch.node, process.execPath);
  assert.deepEqual(launch.env, { HARNESS_BUDDY_HOME: resolve(home) });
  assert.equal(launch.mode, 'runtime');
  assert.ok(launch.version && launch.buildId);
});

test('harness inventory separates native detection, unknown MCP connections, and live verification', () => {
  const root = temp();
  const rows = harnessStatus(root, process.cwd(), join(root, 'library'));
  for (const id of ['codex','claude','gemini','opencode','antigravity','pi','cursor','goose','freebuff','aider']) {
    const row = rows.find(item => item.id === id);
    assert.ok(row, `missing ${id}`);
    assert.equal(typeof row.installed, 'boolean');
    assert.equal(typeof row.detected, 'boolean');
    assert.ok(typeof row.connected === 'boolean' || row.connected === null);
    assert.equal(row.verified, false);
  }
  assert.equal(rows.some(row => row.id === 'openai-agents-sdk'), false);
  const sharedSkill = join(root, '.agents/skills/harness-buddy');
  mkdirSync(sharedSkill, { recursive: true });
  writeFileSync(join(sharedSkill, 'SKILL.md'), '---\nname: harness-buddy\ndescription: Shared native skill route.\n---\n');
  assert.equal(harnessStatus(root, process.cwd(), join(root, 'library')).find(item => item.id === 'goose')?.connected, true);
});

test('manual host observations require exact trusted content and never fabricate a live handshake', () => {
  const root = temp(); const library = join(root, 'library'); const home = join(root, 'home'); const project = join(root, 'project');
  mkdirSync(home); mkdirSync(project);
  const inputRoot = join(root, 'input'); mkdirSync(inputRoot);
  createSkill(inputRoot, 'test-probe', 'test-probe', 'First-party qualification fixture; no execution.');
  const skill = importSkills(scanSkills(inputRoot, [{ path: inputRoot, harness: 'fixture' }]), library).skills[0]!;
  const input = { harness: 'claude', route: 'native-skills', version: '2.1.311', skillId: skill.id, sha256: skill.sha256, observed: true };
  assert.throws(() => recordHarnessVerification({ ...input, observed: false }, library), /--observed/);
  assert.throws(() => recordHarnessVerification({ ...input, sha256: 'b'.repeat(64) }, library), /matching SHA-256/);
  assert.throws(() => recordHarnessVerification(input, library), /currently trusted/);
  trustSkill(skill.id, library);
  const record = recordHarnessVerification(input, library);
  assert.equal(record.evidence, 'self-reported');
  assert.equal(record.permissionsVerified, false);
  const row = () => harnessStatus(home, project, library).find(item => item.id === 'claude')!;
  assert.equal(row().verified, false);
  assert.equal(row().verification?.currentPackage, true);
  assert.equal(row().verification?.routeConfigurationPresent, false);
  const unrelated = join(home, '.claude/skills/unrelated');
  mkdirSync(unrelated, { recursive: true });
  writeFileSync(join(unrelated, 'SKILL.md'), '---\nname: unrelated\ndescription: Unrelated native route.\n---\n');
  assert.equal(row().nativeResourcesPresent, true);
  assert.equal(row().verified, false);
  assert.equal(row().verification?.routeConfigurationPresent, false);
  const wired = wireCapability(skill.id, 'claude', home, library);
  assert.equal(row().verification?.routeConfigurationPresent, true);
  assert.equal(row().verification?.currentBuild, true);
  assert.equal(row().verification?.active, false);
  assert.equal(row().hostHandshake, 'not-observed');
  assert.equal(row().verified, false);
  const nativeFile = join(wired.target, skill.name, 'SKILL.md');
  writeFileSync(nativeFile, 'changed');
  assert.equal(row().verification?.routeConfigurationPresent, false);
  writeFileSync(nativeFile, getSkill(skill.id, library).content);
  const disabled = process.env.HARNESS_BUDDY_DISABLED_ADAPTERS;
  process.env.HARNESS_BUDDY_DISABLED_ADAPTERS = 'claude';
  try {
    assert.equal(row().verification?.adapterEnabled, false);
    assert.equal(row().verification?.routeConfigurationPresent, false);
    assert.equal(row().verified, false);
  } finally { if (disabled === undefined) delete process.env.HARNESS_BUDDY_DISABLED_ADAPTERS; else process.env.HARNESS_BUDDY_DISABLED_ADAPTERS = disabled; }
  setSkillPermission(skill.id, 'instructionLoading', false, library);
  assert.equal(row().verification?.currentPackage, false);
  assert.equal(row().verified, false);
  trustSkill(skill.id, library);
  const receiptPath = join(library, 'harness-verifications.json');
  if(process.platform==='win32')assert.ok(windowsPrivateAcl(receiptPath),'actual Windows receipt DACL must be private');
  else assert.equal(statSync(receiptPath).mode & 0o777, 0o600);
  writeFileSync(receiptPath, JSON.stringify({ version: 1, records: [{ ...record, recordedBuildId: 'stale-build' }] }));
  assert.equal(row().verification?.currentBuild, false);
  assert.equal(row().verified, false);
  // A legacy manual receipt with no manager identity remains historical.
  writeFileSync(receiptPath, JSON.stringify({ version: 1, records: [{ harness: input.harness, route: input.route, version: input.version, skillId: input.skillId, sha256: input.sha256, verifiedAt: record.verifiedAt, permissionsVerified: true }] }));
  assert.equal(row().verification?.currentBuild, false);
  assert.equal(row().hostHandshake, 'not-observed');
  assert.equal(row().verified, false);
});

test('harness connect --all installs the canonical gateway and is idempotent', () => {
  const home = temp(); const bin = join(home, 'bin'); mkdirSync(bin);
  const harnessHome = join(home, 'user-home'); mkdirSync(harnessHome);
  const codexHome = join(harnessHome, '.codex'); mkdirSync(codexHome);
  writeFileSync(join(codexHome, 'AGENTS.md'), 'Personal guidance.\n\n<!-- harness-buddy:begin -->\nOld stale gateway prompt.\n<!-- harness-buddy:end -->\n');
  writeFileSync(join(codexHome, 'hooks.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: '/some/path/harness-buddy hook prompt' }] }] } }));
  const state = join(home, 'mcp.json'); writeFileSync(state, '[]');
  const fakeCodex=authoredNativeHostFixture(bin,'codex',`const fs=require('node:fs'); const p=process.env.CODEX_TEST_STATE; const a=process.argv.slice(2); let rows=JSON.parse(fs.readFileSync(p,'utf8')); if(a[0]==='mcp'&&a[1]==='list') process.stdout.write(JSON.stringify(rows)); else if(a[0]==='mcp'&&a[1]==='add') { const i=a.indexOf('--'); const e=a.indexOf('--env'); const pair=e>=0?a[e+1].split('='):[]; const env=pair.length>1?{[pair[0]]:pair.slice(1).join('=')}:{}; rows.push({name:a[2],enabled:true,transport:{type:'stdio',command:a[i+1],args:a.slice(i+2),env}}); fs.writeFileSync(p,JSON.stringify(rows)); } else if(a[0]==='mcp'&&a[1]==='remove') { rows=rows.filter(row=>row.name!==a[2]); fs.writeFileSync(p,JSON.stringify(rows)); } else process.exit(2);`);
  const library = join(home, 'library');
  const env = { ...process.env, HOME: harnessHome, USERPROFILE:harnessHome, CODEX_HOME: join(harnessHome, '.codex'), CODEX_CLI_PATH:fakeCodex,HARNESS_BUDDY_HOME: library,
    XDG_CONFIG_HOME: join(harnessHome, '.config'), APPDATA:join(harnessHome,'AppData','Roaming'), GOOSE_PATH_ROOT: undefined, PI_CODING_AGENT_DIR: join(harnessHome, '.pi/agent'), CLAUDE_CONFIG_DIR: join(harnessHome, '.claude'),
    OPENCODE_CONFIG: undefined, OPENCODE_CONFIG_DIR: undefined, OPENCODE_CONFIG_CONTENT: undefined, CODEX_TEST_STATE: state, PATH:fixtureHostPath(fakeCodex,process.env.PATH??'') };
  const run = () => spawnSync(process.execPath, ['dist/cli.js', 'harness', 'connect', '--all', '--json'], { encoding: 'utf8', env });
  const first = run(); assert.equal(first.status, 0, first.stderr);
  const firstResult = JSON.parse(first.stdout) as {nativeLinks:{id:string;links:{harness:string;state:string}[]}};
  assert.equal(firstResult.nativeLinks.links.length, 9);
  assert.equal(firstResult.nativeLinks.id, 'harness-buddy');
  assert.ok(firstResult.nativeLinks.links.some(link => link.state === 'linked'));
  assert.deepEqual(firstResult.nativeLinks.links.filter(link => link.state === 'skipped-not-native').map(link => link.harness), []);
  assert.ok(readFileSync(join(harnessHome, '.agents/skills/harness-buddy/SKILL.md'), 'utf8').includes('name: harness-buddy'));
  assert.match(readFileSync(join(codexHome, 'AGENTS.md'), 'utf8'), /native discovery and activation tools first/);
  assert.match(readFileSync(join(codexHome, 'AGENTS.md'), 'utf8'), /optional transfer diagnostics/);
  assert.doesNotMatch(readFileSync(join(codexHome, 'AGENTS.md'), 'utf8'), /memory_search/);
  const second = run(); assert.equal(second.status, 0, second.stderr);
  const secondResult = JSON.parse(second.stdout) as {nativeLinks:{links:{state:string}[]}};
  assert.ok(secondResult.nativeLinks.links.every(link => ['already-linked', 'skipped-not-native'].includes(link.state)));
  assert.equal((JSON.parse(readFileSync(state, 'utf8')) as unknown[]).length, 1);
});

test('harness inventory requires exact managed MCP declaration and refuses ambiguous overrides', () => {
  const root = temp(); const home = join(root, 'home'); const project = join(root, 'project'); const library = join(root, 'library');
  mkdirSync(home); mkdirSync(project);
  const oldConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home;
  try {
    const row = (id: string) => harnessStatus(home, project, library).find(item => item.id === id)!;
    assert.equal(row('claude').mcpConfigured, false);
    assert.equal(row('gemini').mcpConfigured, false);
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'personal-tools': { command: '/tools/harness-buddy', args: ['mcp', 'serve'], env: { API_KEY: 'hidden' } }, other: { command: 'other' } } }));
    mkdirSync(join(project, '.gemini'), { recursive: true });
    writeFileSync(join(project, '.gemini/settings.json'), JSON.stringify({ mcpServers: { 'harness-buddy': { command: 'harness-buddy' } } }));
    assert.equal(row('claude').mcpConfigured, false);
    assert.equal(row('gemini').mcpConfigured, false);
    const launch = runtimeLaunchDescriptor(undefined, library);
    const exact = { command: launch.node, args: [launch.entryPoint, 'mcp', 'serve'], env: launch.env };
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'harness-buddy': exact } }));
    writeFileSync(join(project, '.gemini/settings.json'), JSON.stringify({ mcpServers: { 'harness-buddy': exact } }));
    assert.equal(row('claude').mcpConfigured, true);
    assert.equal(row('gemini').mcpConfigured, true);
    assert.equal(row('claude').verified, false);
    const local = { type: 'stdio', ...exact };
    const exactProject = realpathSync(project);
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [join(root, 'unrelated')]: { mcpServers: { 'harness-buddy': local } } } }));
    assert.equal(row('claude').mcpConfigured, false);
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [exactProject]: { mcpServers: { 'harness-buddy': local } } } }));
    assert.equal(row('claude').mcpConfigured, true);
    assert.equal(row('claude').verified, false);
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'harness-buddy': exact }, projects: { [exactProject]: { mcpServers: { 'harness-buddy': { ...local, env: {} } } } } }));
    assert.equal(row('claude').mcpConfigured, false);
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'harness-buddy': exact } }));
    assert.equal(row('claude').mcpConfigured, true);
    writeFileSync(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { 'harness-buddy': { ...exact, enabled: false } } }));
    assert.equal(row('claude').mcpConfigured, false);
    writeFileSync(join(project, '.mcp.json'), '{');
    assert.equal(row('claude').mcpConfigured, null);
    writeFileSync(join(project, '.mcp.json'), '{"mcpServers":{"harness-buddy":{},"harness-buddy":{}}}');
    assert.equal(row('claude').mcpConfigured, null);
    rmSync(join(project, '.mcp.json'));
    assert.equal(row('claude').mcpConfigured, true);
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'harness-buddy': { ...exact, env: { HARNESS_BUDDY_HOME: join(root, 'wrong') } } } }));
    assert.equal(row('claude').mcpConfigured, false);
  } finally { if (oldConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = oldConfigDir; }
});

test('harness inventory reads OpenCode, Pi, Cursor, Antigravity, and Goose configs without exposing values', () => {
  const root = temp(); const home = join(root, 'home'); const project = join(root, 'project');
  mkdirSync(home); mkdirSync(project);
  const oldHome = process.env.HOME; const oldXdg = process.env.XDG_CONFIG_HOME; const oldGoose = process.env.GOOSE_PATH_ROOT;
  const oldPiDir = process.env.PI_CODING_AGENT_DIR; const oldOpenCodeConfig = process.env.OPENCODE_CONFIG;
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = join(home, '.config');
  delete process.env.GOOSE_PATH_ROOT;
  process.env.PI_CODING_AGENT_DIR = join(home, '.pi/agent');
  delete process.env.OPENCODE_CONFIG;
  try {
    mkdirSync(join(home, '.config/opencode'), { recursive: true });
    writeFileSync(join(home, '.config/opencode/opencode.jsonc'), '{\n  // comment should be ignored\n  "mcp": { "servers": { "personal-tools": { "command": ["harness-buddy", "mcp", "serve"], "url": "https://example.test/mcp" } } },\n}\n');
    mkdirSync(join(home, '.pi/agent'), { recursive: true });
    writeFileSync(join(home, '.pi/agent/mcp.json'), JSON.stringify({ mcpServers: { personal: { command: 'node', args: ['/tools/harness-buddy', 'mcp', 'serve'] } } }));
    mkdirSync(join(project, '.cursor'), { recursive: true });
    writeFileSync(join(project, '.cursor/mcp.json'), JSON.stringify({ mcpServers: { 'harness-buddy': { command: 'harness-buddy', args: ['mcp', 'serve'] } } }));
    mkdirSync(join(home, '.gemini/config'), { recursive: true });
    writeFileSync(join(home, '.gemini/config/mcp_config.json'), JSON.stringify({ mcpServers: { personal: { command: 'harness-buddy', args: ['mcp', 'serve'] } } }));
    mkdirSync(activeGooseConfigDirectory(home), { recursive: true });
    writeFileSync(join(activeGooseConfigDirectory(home), 'config.yaml'), 'extensions:\n  personal:\n    name: Harness Buddy\n    cmd: harness-buddy\n    args: [mcp, serve]\n    type: stdio\n    enabled: true\n');
    const rows = harnessStatus(home, project);
    for (const id of ['opencode', 'pi', 'cursor', 'antigravity', 'goose']) assert.equal(rows.find(item => item.id === id)?.mcpConfigured, false, id);
    assert.equal(rows.find(item => item.id === 'aider')?.mcpConfigured, null);
  } finally {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = oldXdg;
    if (oldGoose === undefined) delete process.env.GOOSE_PATH_ROOT; else process.env.GOOSE_PATH_ROOT = oldGoose;
    if (oldPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldPiDir;
    if (oldOpenCodeConfig === undefined) delete process.env.OPENCODE_CONFIG; else process.env.OPENCODE_CONFIG = oldOpenCodeConfig;
  }
});

test('Codex home override is used for the native user configuration root', () => {
  const previous = process.env.CODEX_HOME;
  const root = temp();
  process.env.CODEX_HOME = root;
  try { assert.equal(codexHome(), root); }
  finally { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; }
});
