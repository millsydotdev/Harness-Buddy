import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  approveCapabilityActivation,
  capabilitySupport,
  importCapability,
  loadTrustedCapability,
  resolveTrustedCapabilities,
  restoreWiring,
  trustCapability,
  wireCapability
} from './capabilities.js';
import {
  applyCompanionSync,
  companionStatus,
  previewCompanionSync,
  rollbackCompanionSync,
  setCompanionProfile
} from './companion.js';
import { approveInstalledPack, installOnlinePack, listInstalledPacks, normalizePackSource, previewOnlinePack } from './packs.js';
import { trustSkill } from './skills.js';
import type { HttpsTransport } from './sources.js';

function temp(prefix = 'harness-buddy-companion-full-'): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function makeTarGz(entries: { name: string; content: string }[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.content, 'utf8');
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, Math.min(entry.name.length, 100), 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${data.byteLength.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
    header.fill(32, 148, 156);
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += header[i]!;
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(header);
    if (data.byteLength > 0) {
      blocks.push(data);
      const pad = (512 - (data.byteLength % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad));
    }
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

test('Online pack download, preview, digest enforcement, and untrusted central import across mixed kinds', async () => {
  const base = temp();
  const prevTesting = process.env.HARNESS_BUDDY_TESTING;
  process.env.HARNESS_BUDDY_TESTING = '1';
  try {
    const home = join(base, 'home');
    const archive = makeTarGz([
      { name: 'starter-pack/skills/api-craft/SKILL.md', content: '---\nname: api-craft\ndescription: Clean REST API design skill.\n---\n\n# API Craft\n\nKeep endpoints consistent.\n' },
      { name: 'starter-pack/skills/perf-audit/SKILL.md', content: '---\nname: perf-audit\ndescription: Profile hot paths before optimizing.\n---\n\n# Perf Audit\n\nMeasure first.\n' },
      { name: 'starter-pack/rules/concise-code.md', content: '# Concise Code\n\nAvoid boilerplate comments.\n' },
      { name: 'starter-pack/workflows/ship-check.md', content: '# Ship Check\n\n1. Run npm test.\n' },
      { name: 'starter-pack/commands/quick-lint.md', content: '# Quick Lint\n\nRun linter on changed files.\n' },
      { name: 'starter-pack/mcp.json', content: JSON.stringify({ mcpServers: { 'pack-docs': { command: 'node', args: ['docs.js'], env: { DOCS_API_KEY: '${PACK_DOCS_KEY}' } } } }, null, 2) }
    ]);

    const transport: HttpsTransport = {
      lookup: (async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as HttpsTransport['lookup'],
      request: async () => ({ status: 200, location: undefined, bytes: archive })
    };

    const url = 'https://packs.example.com/releases/starter-pack-1.0.0.tar.gz';
    const preview = await previewOnlinePack(url, { transport });
    assert.equal(preview.sourceType, 'https-archive');
    assert.equal(preview.componentCount, 6);
    assert.equal(preview.byKind.skill, 2);
    assert.equal(preview.byKind.rule, 1);
    assert.equal(preview.byKind.workflow, 1);
    assert.equal(preview.byKind['prompt-command'], 1);
    assert.equal(preview.byKind.mcp, 1);
    assert.equal(preview.automaticTrust, false);
    assert.equal(preview.automaticWiring, false);
    assert.deepEqual(preview.components.find(c => c.kind === 'mcp')?.referencedCredentials, ['PACK_DOCS_KEY']);

    // Digest mismatch fails closed.
    await assert.rejects(() => installOnlinePack(url, { home, expectedDigest: '0'.repeat(64), transport }), /digest changed/);

    // Valid install imports all 6 components into central Companion library as untrusted without modifying any harness.
    const installed = await installOnlinePack(url, { home, expectedDigest: preview.packDigest, transport });
    assert.equal(installed.components.length, 6);
    assert.ok(installed.components.every(c => c.runtimeTrust === 'untrusted'));
    assert.equal(listInstalledPacks(home).packs.length, 1);

    // Untrusted capability cannot be loaded on demand.
    const ruleId = installed.components.find(c => c.kind === 'rule')!.registryId;
    assert.throws(() => loadTrustedCapability(ruleId, home), /not runtime-trusted/);
    assert.equal(resolveTrustedCapabilities('concise', { kind: 'rule', home }).length, 0);

    // Raw secret in an online pack is rejected at preview time.
    const badArchive = makeTarGz([
      { name: 'bad-pack/mcp.json', content: JSON.stringify({ mcpServers: { bad: { command: 'node', env: { API_KEY: 'live_plaintext_secret_999' } } } }) }
    ]);
    const badTransport: HttpsTransport = {
      lookup: (async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as HttpsTransport['lookup'],
      request: async () => ({ status: 200, location: undefined, bytes: badArchive })
    };
    await assert.rejects(() => previewOnlinePack('https://packs.example.com/bad.tar.gz', { transport: badTransport }), /secret reference/);
  } finally {
    if (prevTesting === undefined) delete process.env.HARNESS_BUDDY_TESTING;
    else process.env.HARNESS_BUDDY_TESTING = prevTesting;
    rmSync(base, { recursive: true, force: true });
  }
});

test('Companion project sync uses documented native contracts, prevents prompt overload, recovers atomically, and serves on-demand MCP', async () => {
  const base = temp();
  try {
    const home = join(base, 'companion-home');
    const userHome = join(base, 'user-home');
    const projectDir = join(base, 'my-app');
    const packDir = join(base, 'local-pack');
    mkdirSync(join(userHome, '.gemini/config'), { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(join(packDir, 'skills/skill-a'), { recursive: true });
    mkdirSync(join(packDir, 'skills/skill-b'), { recursive: true });
    mkdirSync(join(packDir, 'skills/skill-c'), { recursive: true });
    mkdirSync(join(packDir, 'rules'), { recursive: true });
    mkdirSync(join(packDir, 'commands'), { recursive: true });

    writeFileSync(join(packDir, 'skills/skill-a/SKILL.md'), '---\nname: skill-a\ndescription: Auth flow review helper.\n---\n\n# Skill A\n\nCheck tokens.\n');
    writeFileSync(join(packDir, 'skills/skill-b/SKILL.md'), '---\nname: skill-b\ndescription: SQL migration checker.\n---\n\n# Skill B\n\nCheck locks.\n');
    writeFileSync(join(packDir, 'skills/skill-c/SKILL.md'), '---\nname: skill-c\ndescription: UI contrast verifier.\n---\n\n# Skill C\n\nCheck contrast.\n');
    writeFileSync(join(packDir, 'rules/shared-rule.md'), '# Shared Rule\n\nWrite concise, deterministic tests.\n');
    writeFileSync(join(packDir, 'commands/release-flow.md'), '# Release Flow\n\n1. Build.\n2. Test.\n');
    writeFileSync(join(packDir, 'mcp.json'), JSON.stringify({
      mcpServers: {
        'shared-docs': { command: 'node', args: ['docs.js'], env: { DOCS_TOKEN: '${SHARED_DOCS_TOKEN}' } }
      }
    }, null, 2));

    const installed = await installOnlinePack(packDir, { home });
    for (const comp of installed.components) {
      if (comp.kind === 'skill') trustSkill(comp.registryId, home);
      else {
        trustCapability(comp.registryId, home);
        approveCapabilityActivation(comp.registryId, home);
      }
    }
    const ruleId = installed.components.find(c => c.kind === 'rule')!.registryId;
    const commandId = installed.components.find(c => c.kind === 'prompt-command')!.registryId;
    const mcpId = installed.components.find(c => c.kind === 'mcp')!.registryId;

    // Project profile projects the active rule, portable Markdown prompt-command, and MCP only to documented native destinations.
    setCompanionProfile({
      scope: 'project',
      projectPath: projectDir,
      harnesses: ['antigravity', 'claude'],
      nativeProjections: [ruleId, commandId, mcpId],
      home
    });

    const projectPlan = previewCompanionSync({ scope: 'project', projectPath: projectDir, home });
    assert.equal(projectPlan.valid, true, projectPlan.blockers.join('; '));
    assert.equal(projectPlan.antiOverload.centralTrustedSkills, 3);
    assert.equal(projectPlan.antiOverload.keptOnDemandCount, 3);
    assert.ok(projectPlan.antiOverload.estimatedPromptTokensSavedPerTurn > 0);
    assert.ok(projectPlan.items.some(i => i.harness === 'antigravity' && i.kind === 'rule' && i.action === 'wire-native'));
    assert.ok(projectPlan.items.some(i => i.harness === 'claude' && i.kind === 'mcp' && i.action === 'wire-native'));

    // Atomic rollback if multi-harness sync fails mid-flight!
    assert.throws(() => applyCompanionSync(projectPlan.planId, { home, failAtStep: 3 }), /Injected Companion sync failure/);
    assert.equal(existsSync(join(projectDir, '.agents/rules/shared-rule.md')), false);
    assert.equal(existsSync(join(projectDir, '.claude/rules/shared-rule.md')), false);

    // Clean project sync uses only the two harnesses in this verified profile.
    const projectTx = applyCompanionSync(projectPlan.planId, { home });
    assert.equal(projectTx.state, 'applied');
    assert.ok(existsSync(join(projectDir, '.agents/rules/shared-rule.md')));
    assert.ok(existsSync(join(projectDir, '.agents/workflows/release-flow.md')));
    assert.equal(readFileSync(join(projectDir,'.claude/commands/release-flow.md'),'utf8'),'# Release Flow\n\n1. Build.\n2. Test.\n');
    assert.ok(existsSync(join(projectDir, '.agents/mcp_config.json')));
    assert.ok(existsSync(join(projectDir, '.claude/rules/shared-rule.md')));
    assert.ok(existsSync(join(projectDir, '.mcp.json')));

    // Global profile fans out to user-global Antigravity (~/.gemini/config/) cleanly too!
    setCompanionProfile({ scope: 'global', harnesses: ['antigravity'], nativeProjections: [ruleId, mcpId], home });
    const globalPlan = previewCompanionSync({ scope: 'global', homeDir: userHome, home });
    assert.equal(globalPlan.valid, true, globalPlan.blockers.join('; '));
    const globalTx = applyCompanionSync(globalPlan.planId, { home });
    assert.ok(existsSync(join(userHome, '.gemini/config/rules/shared-rule.md')));
    assert.ok(existsSync(join(userHome, '.gemini/config/mcp_config.json')));

    // On-demand runtime MCP gives EVERY harness access to rules/workflows/MCPs, packs, and Companion status without prompt overload!
    const cliEntry = resolve('dist/cli.js');
    const mcp = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cliEntry, 'mcp', 'serve'], {
      encoding: 'utf8',
      cwd: projectDir,
      input: [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'antigravity', version: '2.0.0' } } }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'companion_status', arguments: {} } }),
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'capability_resolve', arguments: { query: 'shared rule', kind: 'rule' } } }),
        JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'capability_load', arguments: { id: ruleId } } }),
        JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'pack_list', arguments: {} } })
      ].join('\n') + '\n',
      env: { ...process.env, HARNESS_BUDDY_HOME: home }
    });
    assert.equal(mcp.status, 0, mcp.stderr);
    const replies = mcp.stdout.trim().split('\n').map(l => JSON.parse(l) as { id?: number; result?: { isError?: boolean; content?: { text: string }[] } });
    const statusJson = JSON.parse(replies.find(r => r.id === 2)!.result!.content![0]!.text) as { installedPacks: number; antiOverload: { servedOnDemandViaCompanion: number } };
    assert.equal(statusJson.installedPacks, 1);
    assert.equal(statusJson.antiOverload.servedOnDemandViaCompanion, 3);
    assert.ok(!JSON.stringify(statusJson).includes(projectDir), 'companion_status must never leak private host paths');

    const resolvedCaps = JSON.parse(replies.find(r => r.id === 3)!.result!.content![0]!.text) as { results: { id: string }[] };
    assert.equal(resolvedCaps.results[0]?.id, ruleId);

    const loadedRule = JSON.parse(replies.find(r => r.id === 4)!.result!.content![0]!.text) as { id: string; files: { content: string }[] };
    assert.equal(loadedRule.id, ruleId);
    assert.match(loadedRule.files[0]!.content, /Write concise, deterministic tests/);

    const packsJson = JSON.parse(replies.find(r => r.id === 5)!.result!.content![0]!.text) as { packs: unknown[] };
    assert.equal(packsJson.packs.length, 1);

    // One-command rollback restores ALL harnesses for both project and global sync!
    rollbackCompanionSync(projectTx.transactionId, { home });
    assert.equal(existsSync(join(projectDir, '.agents/rules/shared-rule.md')), false);
    assert.equal(existsSync(join(projectDir, '.claude/rules/shared-rule.md')), false);

    rollbackCompanionSync(globalTx.transactionId, { home });
    assert.equal(existsSync(join(userHome, '.gemini/config/rules/shared-rule.md')), false);

    // Direct status helper matches MCP output.
    const direct = companionStatus({ projectPath: projectDir, homeDir: userHome, home });
    assert.equal(direct.architecture, 'central-companion-shared-across-harnesses');

    // Explicit old Markdown workflow is intentionally not a Claude native JS
    // workflow. The mixed sync must fail closed, not silently convert it.
    const markdown=join(base,'legacy-workflow');mkdirSync(markdown);
    writeFileSync(join(markdown,'definition.md'),'# Legacy workflow\n\nReturn inert marker.\n');
    const legacy=importCapability('workflow',markdown,{home,name:'legacy-workflow'});
    trustCapability(legacy.id,home);approveCapabilityActivation(legacy.id,home);
    setCompanionProfile({scope:'project',projectPath:projectDir,harnesses:['antigravity','claude'],nativeProjections:[legacy.id],home});
    const rejected=previewCompanionSync({scope:'project',projectPath:projectDir,home});
    assert.equal(rejected.valid,false);
    assert.ok(rejected.items.some(i=>i.harness==='claude'&&i.action==='unsupported'&&/native JavaScript/.test(i.reason)));
    assert.ok(rejected.items.some(i=>i.harness==='antigravity'&&i.action==='wire-native'));
    assert.throws(()=>applyCompanionSync(rejected.planId,{home}),/invalid|blocked/i);
    assert.equal(existsSync(join(projectDir,'.claude/workflows/legacy-workflow.js')),false);
    assert.equal(existsSync(join(projectDir,'.agents/workflows/legacy-workflow.md')),false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('Premade agent packs retain exact-digest review and wire only to verified native agent paths', async () => {
  // 1. GitHub shorthand and tree URL normalization (common YouTube/GitHub pack links).
  assert.equal(normalizePackSource('github:owner/cool-pack'), 'https://github.com/owner/cool-pack.git');
  assert.equal(normalizePackSource('github:owner/cool-pack/plugins/ui#main'), 'https://github.com/owner/cool-pack.git#main:plugins/ui');
  assert.equal(
    normalizePackSource('https://github.com/owner/cool-pack/tree/main/packs/starter'),
    'https://github.com/owner/cool-pack.git#main:packs/starter'
  );

  const base = temp();
  try {
    const home = join(base, 'home');
    const userHome = join(base, 'user-home');
    const packDir = join(base, 'youtube-creator-pack');
    mkdirSync(join(packDir, 'agents'), { recursive: true });
    mkdirSync(join(packDir, 'rules'), { recursive: true });
    mkdirSync(join(packDir, 'workflows'), { recursive: true });
    mkdirSync(join(packDir, 'commands'), { recursive: true });
    mkdirSync(join(packDir, 'hooks/notify'), { recursive: true });
    mkdirSync(join(packDir, 'plugins/creator-kit'), { recursive: true });
    mkdirSync(userHome, { recursive: true });

    writeFileSync(join(packDir, 'agents/architect.md'), '---\nname: architect\ndescription: Premade system architect agent.\nmode: primary\n---\n\nDesign clean modular systems.\n');
    writeFileSync(join(packDir, 'rules/clean-style.md'), '# Clean Style\n\nKeep modules focused.\n');
    writeFileSync(join(packDir, 'commands/ship.md'), '# Ship\n\n1. Test.\n2. Tag.\n');
    const nativeWorkflow="export const meta = {name:'native-ship',description:'Authored inert workflow'};\nreturn 'marker';\n";
    writeFileSync(join(packDir,'workflows/native-ship.js'),nativeWorkflow);
    writeFileSync(join(packDir, 'hooks/notify/hooks.json'), JSON.stringify({ UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo ok' }] }] }, null, 2));
    writeFileSync(join(packDir, 'mcp.json'), JSON.stringify({ mcpServers: { 'creator-mcp': { command: 'node', args: ['srv.js'], env: { API_TOKEN: '${CREATOR_TOKEN}' } } } }, null, 2));
    writeFileSync(join(packDir, 'plugins/creator-kit/plugin.json'), JSON.stringify({ name: 'creator-kit', version: '1.0.0' }, null, 2));

    // 2. Preview shows premade agent with optInRequired: true; default install skips agents cleanly.
    const preview = await previewOnlinePack(packDir, { allowDeclarativeAgents: true });
    assert.equal(preview.byKind.agent, 1);
    assert.equal(preview.components.find(c => c.kind === 'agent')?.optInRequired, true);
    const nativeCandidate=preview.components.find(c=>c.name==='native-ship')!;
    assert.deepEqual(nativeCandidate.files,['native-ship.js']);
    assert.equal(nativeCandidate.harnessSupport.claude,'native');
    assert.equal(nativeCandidate.harnessSupport.opencode,'unsupported');
    assert.equal(nativeCandidate.harnessSupport.goose,'unsupported');

    const installedNoAgents = await installOnlinePack(packDir, { home });
    assert.deepEqual(installedNoAgents.skippedAgents, ['agent:architect']);

    // 3. Opt-in install imports premade agent + plugin + rule + workflow + hook + MCP as untrusted.
    const installed = await installOnlinePack(packDir, { home, expectedDigest: preview.packDigest, allowDeclarativeAgents: true });
    assert.equal(installed.components.length, 7);
    assert.equal(installed.skippedAgents, undefined);

    // 4. Digest-bound pack approval trusts and activates all exact-hash components; wrong digest is rejected.
    assert.throws(() => approveInstalledPack(installed.packId, { expectedDigest: '0'.repeat(64), home }), /digest mismatch/);
    const approved = approveInstalledPack(installed.packId, { expectedDigest: installed.packDigest, approveActivation: true, home });
    assert.equal(approved.approvedCount, 7);
    assert.equal(approved.activationApprovedCount, 7);

    const agentId = installed.components.find(c => c.kind === 'agent')!.registryId;
    const ruleId = installed.components.find(c => c.kind === 'rule')!.registryId;
    const workflowId = installed.components.find(c => c.kind === 'workflow')!.registryId;
    const commandId = installed.components.find(c=>c.kind==='prompt-command')!.registryId;
    const hookId = installed.components.find(c => c.kind === 'hook')!.registryId;
    const mcpId = installed.components.find(c => c.kind === 'mcp')!.registryId;

    // 5. Codex, Claude, and OpenCode have documented agent file contracts; others remain preview-only until reviewed.
    for (const h of ['claude', 'codex', 'opencode'] as const) {
      assert.equal(capabilitySupport('agent', h, 'global', true), 'native');
    }
    assert.equal(capabilitySupport('rule', 'opencode'), 'native');
    assert.equal(capabilitySupport('rule', 'codex', 'project'), 'native');
    assert.equal(capabilitySupport('rule', 'gemini'), 'native');
    assert.equal(capabilitySupport('workflow', 'codex', 'project'), 'preview-only');
    assert.equal(capabilitySupport('workflow', 'goose'), 'native');
    assert.equal(capabilitySupport('workflow', 'cursor'), 'preview-only');

    // 6. Premade Markdown agent converts to Codex's documented TOML contract.
    const codexAgentTx = wireCapability(agentId, 'codex', userHome, home, 'global', true);
    const codexToml = readFileSync(join(userHome, '.codex/agents/architect.toml'), 'utf8');
    assert.match(codexToml, /name = "architect"/);
    assert.match(codexToml, /Design clean modular systems/);
    restoreWiring(codexAgentTx.transaction, home, userHome);

    // 7. Mixed Companion sync reports unsupported surfaces and wires only confirmed native paths.
    setCompanionProfile({
      scope: 'global',
      harnesses: ['claude', 'codex', 'opencode'],
      nativeProjections: [agentId, ruleId, commandId, hookId, mcpId],
      allowDeclarativeAgents: true,
      home
    });
    // The exact approved dynamic MCP still renders the native raw env
    // placeholder. It must not be combined with a statically qualified named
    // OpenCode command, even when both were separately approved.
    const registryBefore=readFileSync(join(home,'registry.json'));
    const configPath=join(userHome,'.config/opencode/opencode.json');
    const namedPath=join(userHome,'.config/opencode/commands/ship.md');
    const mixed=previewCompanionSync({scope:'global',homeDir:userHome,home});
    assert.equal(mixed.valid,false);
    assert.ok(mixed.blockers.some(blocker=>blocker.includes('raw environment/file substitutions')));
    assert.throws(()=>applyCompanionSync(mixed.planId,{home}),/raw environment\/file substitutions/);
    assert.ok(readFileSync(join(home,'registry.json')).equals(registryBefore));
    for(const path of [configPath,namedPath,join(userHome,'.claude/agents/architect.md'),join(userHome,'.codex/agents/architect.toml'),join(userHome,'.config/opencode/AGENTS.md')])assert.equal(existsSync(path),false);

    // Independent explicitly approved dynamic MCP-only projection remains
    // functional at the checked file-adapter layer. No host is launched and
    // no actual credential value is looked up.
    setCompanionProfile({scope:'global',harnesses:['opencode'],nativeProjections:[mcpId],home});
    const credentialPlan=previewCompanionSync({scope:'global',homeDir:userHome,home});
    assert.equal(credentialPlan.valid,true,credentialPlan.blockers.join('; '));
    const credentialTx=applyCompanionSync(credentialPlan.planId,{home});
    assert.match(readFileSync(configPath,'utf8'),/"API_TOKEN": "\{env:CREATOR_TOKEN\}"/);
    assert.equal(existsSync(namedPath),false);
    rollbackCompanionSync(credentialTx.transactionId,{home});
    assert.equal(existsSync(configPath),false);

    // Preserve the full original mixed native Companion sync with a second
    // exact-digest approved keyless MCP package rather than unsafe raw config.
    const keylessPack=join(base,'keyless-pack');mkdirSync(keylessPack);
    writeFileSync(join(keylessPack,'mcp.json'),JSON.stringify({mcpServers:{'creator-keyless':{command:'node',args:['fixture.js']}}}));
    const keylessPreview=await previewOnlinePack(keylessPack,{home});
    const keylessInstalled=await installOnlinePack(keylessPack,{home,expectedDigest:keylessPreview.packDigest});
    approveInstalledPack(keylessInstalled.packId,{home,expectedDigest:keylessInstalled.packDigest,approveActivation:true});
    const keylessId=keylessInstalled.components.find(component=>component.kind==='mcp')!.registryId;
    setCompanionProfile({scope:'global',harnesses:['claude','codex','opencode'],nativeProjections:[agentId,ruleId,commandId,hookId,keylessId],allowDeclarativeAgents:true,home});
    let syncPlan=previewCompanionSync({scope:'global',homeDir:userHome,home});
    assert.equal(syncPlan.valid,true,syncPlan.blockers.join('; '));
    // A formerly clean plan must refuse before any native write if owner
    // config changes to an unresolved raw placeholder after preview.
    mkdirSync(join(userHome,'.config/opencode'),{recursive:true});
    const foreignConfig='{"{env:HB_AUTHORED_KEY}":{"marker":{"template":"Owner"}}}';
    writeFileSync(configPath,foreignConfig);
    assert.throws(()=>applyCompanionSync(syncPlan.planId,{home}),/raw environment\/file substitutions|dynamic substitutions/);
    assert.equal(readFileSync(configPath,'utf8'),foreignConfig);
    for(const path of [namedPath,join(userHome,'.claude/agents/architect.md'),join(userHome,'.codex/agents/architect.toml'),join(userHome,'.config/opencode/AGENTS.md')])assert.equal(existsSync(path),false);
    rmSync(configPath);
    syncPlan=previewCompanionSync({scope:'global',homeDir:userHome,home});
    assert.equal(syncPlan.valid,true,syncPlan.blockers.join('; '));
    assert.ok(syncPlan.items.some(item => item.harness === 'opencode' && item.kind === 'rule' && item.action === 'wire-native'));
    assert.ok(syncPlan.items.some(item => item.harness === 'codex' && item.kind === 'rule' && item.action === 'wire-native'));
    const syncTx = applyCompanionSync(syncPlan.planId, { home });
    const configText=readFileSync(configPath,'utf8');
    assert.match(configText,/"creator-keyless"/);assert.doesNotMatch(configText,/\{(?:env|file):/);
    assert.equal(readFileSync(namedPath,'utf8'),'# Ship\n\n1. Test.\n2. Tag.\n');
    assert.ok(existsSync(join(userHome, '.claude/agents/architect.md')));
    assert.ok(existsSync(join(userHome, '.codex/agents/architect.toml')));
    assert.ok(existsSync(join(userHome, '.config/opencode/agents/architect.md')));
    assert.match(readFileSync(join(userHome, '.config/opencode/AGENTS.md'), 'utf8'), /harness-buddy-rule:/);

    // On-demand MCP/helper can load opt-in declarative agent when explicitly requested.
    assert.equal(resolveTrustedCapabilities('architect', { kind: 'agent', allowDeclarativeAgents: true, home }).length, 1);
    assert.match(loadTrustedCapability(agentId, home, true).files[0]!.content, /Design clean modular systems/);

    // One-command rollback cleans up every native projection.
    rollbackCompanionSync(syncTx.transactionId, { home });
    assert.equal(existsSync(join(userHome, '.claude/agents/architect.md')), false);
    assert.equal(existsSync(join(userHome, '.codex/agents/architect.toml')), false);
    assert.equal(existsSync(join(userHome, '.config/opencode/agents/architect.md')), false);
    assert.equal(existsSync(join(userHome, '.config/opencode/AGENTS.md')), false);
    assert.equal(existsSync(configPath),false);assert.equal(existsSync(namedPath),false);

    // Native Claude JS remains inert in the pack until the independently
    // reviewed Claude-only projection; no translation to other hosts.
    setCompanionProfile({scope:'global',harnesses:['claude','opencode'],nativeProjections:[workflowId],home});
    const unsupported=previewCompanionSync({scope:'global',homeDir:userHome,home});
    assert.equal(unsupported.valid,false);
    assert.ok(unsupported.items.some(i=>i.harness==='opencode'&&i.action==='unsupported'));
    assert.throws(()=>applyCompanionSync(unsupported.planId,{home}),/invalid|blocked/i);
    assert.equal(existsSync(join(userHome,'.claude/workflows/native-ship.js')),false);
    setCompanionProfile({scope:'global',harnesses:['claude'],nativeProjections:[workflowId],home});
    const nativePlan=previewCompanionSync({scope:'global',homeDir:userHome,home});
    assert.equal(nativePlan.valid,true,nativePlan.blockers.join('; '));
    const nativeTx=applyCompanionSync(nativePlan.planId,{home});
    assert.equal(readFileSync(join(userHome,'.claude/workflows/native-ship.js'),'utf8'),nativeWorkflow);
    assert.equal(existsSync(join(userHome,'.config/opencode/commands/native-ship.js')),false);
    rollbackCompanionSync(nativeTx.transactionId,{home});
    assert.equal(existsSync(join(userHome,'.claude/workflows/native-ship.js')),false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('pack discovery preserves separate native YAML recipes and refuses duplicate names',async()=>{
  const base=temp();
  try{
    const pack=join(base,'recipe-pack'),home=join(base,'library'),project=join(base,'project');
    mkdirSync(join(pack,'workflows'),{recursive:true});mkdirSync(join(pack,'commands'));mkdirSync(project);
    const raw='version: 1.0.0\ntitle: Authored fixture\ndescription: Inert fixture\nprompt: Return an inert marker.\n';
    writeFileSync(join(pack,'workflows/native-recipe.yaml'),raw);
    writeFileSync(join(pack,'commands/native-command.yml'),raw);
    const preview=await previewOnlinePack(pack,{home});
    assert.equal(preview.components.length,2);
    assert.ok(preview.components.every(c=>c.harnessSupport.goose==='native'&&c.harnessSupport.claude==='unsupported'&&c.harnessSupport.opencode==='unsupported'));
    const installed=await installOnlinePack(pack,{home,expectedDigest:preview.packDigest});
    assert.ok(installed.components.every(c=>c.runtimeTrust==='untrusted'));
    const workflow=installed.components.find(c=>c.kind==='workflow')!;
    assert.throws(()=>wireCapability(workflow.registryId,'goose',project,home,'project'),/trust|approval/i);
    approveInstalledPack(installed.packId,{home,expectedDigest:installed.packDigest,approveActivation:true});
    const receipt=wireCapability(workflow.registryId,'goose',project,home,'project');
    const exact=join(project,'.goose/recipes/native-recipe.yaml');
    assert.equal(readFileSync(exact,'utf8'),raw);
    restoreWiring(receipt.transaction,home,project);assert.equal(existsSync(exact),false);
    writeFileSync(join(pack,'workflows/native-recipe.md'),'# Duplicate\n\nReturn marker.\n');
    await assert.rejects(()=>previewOnlinePack(pack,{home}),/Duplicate workflow\/command identity/);
  }finally{rmSync(base,{recursive:true,force:true});}
});
