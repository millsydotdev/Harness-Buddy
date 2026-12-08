import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  approveCapabilityActivation,
  capabilitySupport,
  discoverPlugins,
  loadTrustedCapability,
  pluginStatus,
  resolveTrustedCapabilities,
  restoreWiring,
  setPluginEnabled,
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

function temp(prefix = 'skill-manager-companion-full-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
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
  const prevTesting = process.env.SKILL_MANAGER_TESTING;
  process.env.SKILL_MANAGER_TESTING = '1';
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
    if (prevTesting === undefined) delete process.env.SKILL_MANAGER_TESTING;
    else process.env.SKILL_MANAGER_TESTING = prevTesting;
    rmSync(base, { recursive: true, force: true });
  }
});

test('Companion multi-harness global & project sync shares one library, prevents prompt overload, recovers atomically, and serves on-demand MCP', async () => {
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
    mkdirSync(join(packDir, 'workflows'), { recursive: true });

    writeFileSync(join(packDir, 'skills/skill-a/SKILL.md'), '---\nname: skill-a\ndescription: Auth flow review helper.\n---\n\n# Skill A\n\nCheck tokens.\n');
    writeFileSync(join(packDir, 'skills/skill-b/SKILL.md'), '---\nname: skill-b\ndescription: SQL migration checker.\n---\n\n# Skill B\n\nCheck locks.\n');
    writeFileSync(join(packDir, 'skills/skill-c/SKILL.md'), '---\nname: skill-c\ndescription: UI contrast verifier.\n---\n\n# Skill C\n\nCheck contrast.\n');
    writeFileSync(join(packDir, 'rules/shared-rule.md'), '# Shared Rule\n\nWrite concise, deterministic tests.\n');
    writeFileSync(join(packDir, 'workflows/release-flow.md'), '# Release Flow\n\n1. Build.\n2. Test.\n');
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
    const workflowId = installed.components.find(c => c.kind === 'workflow')!.registryId;
    const mcpId = installed.components.find(c => c.kind === 'mcp')!.registryId;

    // Project profile projects ONLY the active rule, workflow, and MCP across 5 harnesses; all 3 skills stay off-prompt on demand!
    setCompanionProfile({
      scope: 'project',
      projectPath: projectDir,
      harnesses: ['antigravity', 'claude', 'codex', 'cursor', 'opencode'],
      nativeProjections: [ruleId, workflowId, mcpId],
      home
    });

    const projectPlan = previewCompanionSync({ scope: 'project', projectPath: projectDir, home });
    assert.equal(projectPlan.valid, true, projectPlan.blockers.join('; '));
    assert.equal(projectPlan.antiOverload.centralTrustedSkills, 3);
    assert.equal(projectPlan.antiOverload.keptOnDemandCount, 3);
    assert.ok(projectPlan.antiOverload.estimatedPromptTokensSavedPerTurn > 0);
    // Codex & Cursor don't support native project workflow/MCP everywhere — Companion marks them cleanly without failing the plan!
    assert.ok(projectPlan.items.some(i => i.harness === 'antigravity' && i.kind === 'rule' && i.action === 'wire-native'));
    assert.ok(projectPlan.items.some(i => i.harness === 'claude' && i.kind === 'mcp' && i.action === 'wire-native'));
    assert.ok(projectPlan.items.some(i => i.harness === 'opencode' && i.kind === 'mcp' && i.action === 'wire-native'));

    // Atomic rollback if multi-harness sync fails mid-flight!
    assert.throws(() => applyCompanionSync(projectPlan.planId, { home, failAtStep: 3 }), /Injected Companion sync failure/);
    assert.equal(existsSync(join(projectDir, '.agents/rules/shared-rule.md')), false);
    assert.equal(existsSync(join(projectDir, '.claude/rules/shared-rule.md')), false);

    // Clean project sync fans out to Antigravity (.agents/), Claude (.claude/ + .mcp.json), Codex (.codex/), Cursor (.cursor/), OpenCode (.opencode/)!
    const projectTx = applyCompanionSync(projectPlan.planId, { home });
    assert.equal(projectTx.state, 'applied');
    assert.ok(existsSync(join(projectDir, '.agents/rules/shared-rule.md')));
    assert.ok(existsSync(join(projectDir, '.agents/workflows/release-flow.md')));
    assert.ok(existsSync(join(projectDir, '.agents/mcp_config.json')));
    assert.ok(existsSync(join(projectDir, '.claude/rules/shared-rule.md')));
    assert.ok(existsSync(join(projectDir, '.mcp.json')));
    assert.ok(existsSync(join(projectDir, '.codex/rules/shared-rule.md')));
    assert.ok(existsSync(join(projectDir, '.cursor/rules/shared-rule.md')));
    assert.ok(existsSync(join(projectDir, '.cursor/mcp.json')));
    assert.ok(existsSync(join(projectDir, '.opencode/rules/shared-rule.md')));
    assert.ok(existsSync(join(projectDir, '.opencode/opencode.json')));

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
      env: { ...process.env, SKILL_MANAGER_HOME: home }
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
    assert.equal(existsSync(join(projectDir, '.codex/rules/shared-rule.md')), false);
    assert.equal(existsSync(join(projectDir, '.cursor/rules/shared-rule.md')), false);
    assert.equal(existsSync(join(projectDir, '.opencode/rules/shared-rule.md')), false);

    rollbackCompanionSync(globalTx.transactionId, { home });
    assert.equal(existsSync(join(userHome, '.gemini/config/rules/shared-rule.md')), false);

    // Direct status helper matches MCP output.
    const direct = companionStatus({ projectPath: projectDir, homeDir: userHome, home });
    assert.equal(direct.architecture, 'central-companion-shared-across-harnesses');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('Third-party premade agent & plugin packs normalize GitHub URLs, approve by exact digest, and wire natively across all 9 harnesses', async () => {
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
    mkdirSync(join(packDir, 'hooks/notify'), { recursive: true });
    mkdirSync(join(packDir, 'plugins/creator-kit'), { recursive: true });
    mkdirSync(userHome, { recursive: true });

    writeFileSync(join(packDir, 'agents/architect.md'), '---\nname: architect\ndescription: Premade system architect agent.\nmodel: inherit\n---\n\nDesign clean modular systems.\n');
    writeFileSync(join(packDir, 'rules/clean-style.md'), '# Clean Style\n\nKeep modules focused.\n');
    writeFileSync(join(packDir, 'workflows/ship.md'), '# Ship\n\n1. Test.\n2. Tag.\n');
    writeFileSync(join(packDir, 'hooks/notify/hooks.json'), JSON.stringify({ UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo ok' }] }] }, null, 2));
    writeFileSync(join(packDir, 'mcp.json'), JSON.stringify({ mcpServers: { 'creator-mcp': { command: 'node', args: ['srv.js'], env: { API_TOKEN: '${CREATOR_TOKEN}' } } } }, null, 2));
    writeFileSync(join(packDir, 'plugins/creator-kit/plugin.json'), JSON.stringify({ name: 'creator-kit', version: '1.0.0' }, null, 2));

    // 2. Preview shows premade agent with optInRequired: true; default install skips agents cleanly.
    const preview = await previewOnlinePack(packDir, { allowDeclarativeAgents: true });
    assert.equal(preview.byKind.agent, 1);
    assert.equal(preview.components.find(c => c.kind === 'agent')?.optInRequired, true);

    const installedNoAgents = await installOnlinePack(packDir, { home });
    assert.deepEqual(installedNoAgents.skippedAgents, ['agent:architect']);

    // 3. Opt-in install imports premade agent + plugin + rule + workflow + hook + MCP as untrusted.
    const installed = await installOnlinePack(packDir, { home, expectedDigest: preview.packDigest, allowDeclarativeAgents: true });
    assert.equal(installed.components.length, 6);
    assert.equal(installed.skippedAgents, undefined);

    // 4. Digest-bound pack approval trusts and activates all exact-hash components; wrong digest is rejected.
    assert.throws(() => approveInstalledPack(installed.packId, { expectedDigest: '0'.repeat(64), home }), /digest mismatch/);
    const approved = approveInstalledPack(installed.packId, { expectedDigest: installed.packDigest, approveActivation: true, home });
    assert.equal(approved.approvedCount, 6);
    assert.equal(approved.activationApprovedCount, 6);

    const agentId = installed.components.find(c => c.kind === 'agent')!.registryId;
    const ruleId = installed.components.find(c => c.kind === 'rule')!.registryId;
    const workflowId = installed.components.find(c => c.kind === 'workflow')!.registryId;
    const hookId = installed.components.find(c => c.kind === 'hook')!.registryId;
    const mcpId = installed.components.find(c => c.kind === 'mcp')!.registryId;
    const pluginId = installed.components.find(c => c.kind === 'plugin')!.registryId;

    // 5. All 9 native harnesses support rule, workflow, mcp, hook, plugin, and opt-in declarative agent natively!
    for (const h of ['antigravity', 'gemini', 'claude', 'codex', 'opencode', 'cursor', 'pi', 'goose', 'melvu'] as const) {
      for (const k of ['skill', 'rule', 'workflow', 'prompt-command', 'mcp', 'hook', 'plugin'] as const) {
        assert.equal(capabilitySupport(k, h), 'native', `Expected ${h} ${k} to be native`);
      }
      assert.equal(capabilitySupport('agent', h, 'global', true), 'native', `Expected ${h} opt-in agent to be native`);
    }

    // 6. Premade Markdown agent converts cleanly to Codex TOML AND wires natively across Antigravity, Cursor, Pi, Goose, Melvu!
    const codexAgentTx = wireCapability(agentId, 'codex', userHome, home, 'global', true);
    const codexToml = readFileSync(join(userHome, '.codex/agents/architect.toml'), 'utf8');
    assert.match(codexToml, /name = "architect"/);
    assert.match(codexToml, /Design clean modular systems/);
    restoreWiring(codexAgentTx.transaction, home, userHome);

    // 7. Codex plugin install + enable/disable in config.toml + rollback.
    const codexPlugTx = wireCapability(pluginId, 'codex', userHome, home, 'global');
    assert.ok(discoverPlugins(home, userHome).some(p => p.harness === 'codex' && p.name === 'creator-kit'));
    assert.equal(pluginStatus(home, userHome).find(p => p.id === pluginId)?.integrity, 'valid');
    const toggled = setPluginEnabled(pluginId, 'codex', false, home, userHome);
    assert.match(readFileSync(join(userHome, '.codex/config.toml'), 'utf8'), /\[plugins\."creator-kit"\]\nenabled = false/);
    restoreWiring(toggled.transaction!, home, userHome);
    restoreWiring(codexPlugTx.transaction, home, userHome);

    // 8. OpenCode hooks, Cursor commands/hooks/agents, Pi rules/commands/hooks, Goose rules/recipes/hooks, Melvu MCP/rules/hooks via Companion sync!
    setCompanionProfile({
      scope: 'global',
      harnesses: ['opencode', 'cursor', 'pi', 'goose', 'melvu'],
      nativeProjections: [agentId, ruleId, workflowId, hookId, mcpId],
      allowDeclarativeAgents: true,
      home
    });
    const syncPlan = previewCompanionSync({ scope: 'global', homeDir: userHome, home });
    assert.equal(syncPlan.valid, true, syncPlan.blockers.join('; '));
    const syncTx = applyCompanionSync(syncPlan.planId, { home });
    assert.ok(existsSync(join(userHome, '.config/opencode/opencode.json')));
    assert.ok(existsSync(join(userHome, '.cursor/commands/ship.md')));
    assert.ok(existsSync(join(userHome, '.cursor/hooks.json')));
    assert.ok(existsSync(join(userHome, '.cursor/agents/architect.md')));
    assert.ok(existsSync(join(userHome, '.pi/agent/rules/clean-style.md')));
    assert.ok(existsSync(join(userHome, '.pi/agent/hooks.json')));
    assert.ok(existsSync(join(userHome, '.config/goose/recipes/ship.md')));
    assert.ok(existsSync(join(userHome, '.config/goose/agents/architect.md')));
    assert.ok(existsSync(join(userHome, '.melvu/mcp.json')));
    assert.ok(existsSync(join(userHome, '.melvu/agents/architect.md')));

    // On-demand MCP/helper can load opt-in declarative agent when explicitly requested.
    assert.equal(resolveTrustedCapabilities('architect', { kind: 'agent', allowDeclarativeAgents: true, home }).length, 1);
    assert.match(loadTrustedCapability(agentId, home, true).files[0]!.content, /Design clean modular systems/);

    // One-command rollback cleans up every harness!
    rollbackCompanionSync(syncTx.transactionId, { home });
    assert.equal(existsSync(join(userHome, '.cursor/agents/architect.md')), false);
    assert.equal(existsSync(join(userHome, '.melvu/mcp.json')), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
