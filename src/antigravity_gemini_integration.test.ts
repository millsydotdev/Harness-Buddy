import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  approveCapabilityActivation,
  capabilitySupport,
  discoverPlugins,
  importCapability,
  pluginStatus,
  previewCapabilityWiring,
  restoreWiring,
  setPluginEnabled,
  trustCapability,
  wireCapability
} from './capabilities.js';
import {
  antigravityConsolidateApply,
  antigravityConsolidationDryRun,
  antigravityPromptHookConnected,
  buildAntigravityPlugin,
  connectAntigravity,
  connectGemini,
  disconnectAntigravity,
  findExecutable,
  formatAntigravityPreInvocation,
  formatAntigravitySessionStart,
  harnessCapabilityMatrix,
  HOOK_CONTEXT_BUDGET,
  restoreAntigravityConsolidation,
  runtimeLaunchDescriptor
} from './harness.js';
import { approveMemory, proposeMemory } from './memory.js';
import { assertNoRawSecrets, redactSecretsInText } from './native_config.js';
import { importSkills, scanSkills, trustSkill } from './skills.js';
import { estimateTokens } from './store.js';

function temp(prefix = 'harness-buddy-agy-'): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

test('Rank 4: supported-harness capability matrix declares support, floors, verification, and no private paths', () => {
  const base = temp();
  try {
    const fakeHome = join(base, 'home');
    const library = join(base, 'library');
    mkdirSync(join(fakeHome, '.gemini/config'), { recursive: true });
    const launch = runtimeLaunchDescriptor(undefined, library);
    writeFileSync(join(fakeHome, '.gemini/config/mcp_config.json'), JSON.stringify({ mcpServers: { 'harness-buddy': { command: launch.node, args: [launch.entryPoint, 'mcp', 'serve'], env: launch.env } } }));

    const matrix = harnessCapabilityMatrix(fakeHome, base, library);
    assert.equal(matrix.schemaVersion, 1);
    assert.ok(!JSON.stringify(matrix).includes(fakeHome), 'Matrix must never leak private host paths');

    const agy = matrix.harnesses.find(h => h.id === 'antigravity') as Record<string, unknown>;
    assert.ok(agy);
    assert.equal(agy.declaredSupport, 'supported');
    assert.equal(agy.minimumVersion, null);
    assert.match(String(agy.versionPolicy), /distinct version families/);
    assert.equal(agy.hostHandshake, 'not-observed');
    assert.equal((agy.componentHostVerification as Record<string, string>).mcp, 'unobserved');
    assert.equal(agy.mcpConfigured, true);
    assert.equal(agy.verificationStatus, 'configured-unverified');
    const agyCaps = agy.capabilities as Record<string, string>;
    for (const kind of ['skill', 'rule', 'prompt-command', 'hook', 'mcp', 'plugin']) {
      assert.equal(agyCaps[kind], 'native', `Expected antigravity ${kind} to be native`);
    }
    assert.equal(agyCaps.workflow, 'native');
    assert.equal(agyCaps.agent, 'disabled-by-policy');
    assert.equal(agyCaps.subagent, 'disabled-by-policy');

    const gemini = matrix.harnesses.find(h => h.id === 'gemini') as Record<string, unknown>;
    assert.equal(gemini.declaredSupport, 'supported');
    assert.equal((gemini.capabilities as Record<string, string>).rule, 'native');
    assert.equal((gemini.capabilities as Record<string, string>).workflow, 'native');
    const geminiRuleEvidence = (gemini.capabilityEvidence as Record<string, string>).rule;
    assert.equal(geminiRuleEvidence, 'official-contract');
    assert.equal((gemini.componentHostVerification as Record<string, string>).rule, 'unobserved');

    const codex = matrix.harnesses.find(h => h.id === 'codex') as Record<string, unknown>;
    assert.equal((codex.capabilities as Record<string, string>).rule, 'native');
    assert.equal((codex.capabilities as Record<string, string>).workflow, 'partial');

    const opencode = matrix.harnesses.find(h => h.id === 'opencode') as Record<string, unknown>;
    assert.equal((opencode.capabilities as Record<string, string>).rule, 'native');
    assert.equal((opencode.componentHostVerification as Record<string, string>).rule, 'unobserved');

    const custom = matrix.harnesses.find(h => h.id === 'custom') as Record<string, unknown>;
    assert.equal(custom.declaredSupport, 'unsupported');
    assert.equal(custom.verificationStatus, 'unobserved');

    // Runtime MCP exposes harness_matrix in read-only mode without leaking paths.
    const mcp = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve'], {
      encoding: 'utf8',
      input: [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'agy-cli', version: '2.0.0' } } }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'harness_matrix', arguments: {} } })
      ].join('\n') + '\n',
      env: { ...process.env, HARNESS_BUDDY_HOME: library }
    });
    assert.equal(mcp.status, 0, mcp.stderr);
    const reply = JSON.parse(mcp.stdout.trim().split('\n').at(-1)!) as { result: { isError: boolean; content: { text: string }[] } };
    assert.equal(reply.result.isError, false);
    const parsedMatrix = JSON.parse(reply.result.content[0]!.text) as { schemaVersion: number; harnesses: { id: string }[] };
    assert.equal(parsedMatrix.schemaVersion, 1);
    assert.ok(parsedMatrix.harnesses.some(h => h.id === 'antigravity'));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('Antigravity native connect, hooks, token budget guard, consolidation, and plugin validation work end to end', () => {
  const base = temp();
  try {
    const fakeHome = join(base, 'home');
    const library = join(base, 'library');
    const projectDir = join(base, 'project');
    mkdirSync(join(fakeHome, '.gemini/config/skills'), { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    // Seed pre-existing unrelated Antigravity configs to prove safe merge + preservation.
    writeFileSync(join(fakeHome, '.gemini/config/mcp_config.json'), JSON.stringify({ mcpServers: { 'existing-srv': { command: 'echo', args: ['ok'] } } }, null, 2));
    writeFileSync(join(fakeHome, '.gemini/config/hooks.json'), JSON.stringify({ 'custom-linter': { Stop: [{ type: 'command', command: './lint.sh' }] } }, null, 2));

    // 1. Preview (dry-run) does not modify disk.
    const preview = connectAntigravity(fakeHome, true, '/usr/local/bin/harness-buddy');
    assert.equal(preview.dryRun, true);
    assert.equal(preview.hooks.action, 'would-add');
    assert.equal(antigravityPromptHookConnected(fakeHome), false);

    // 2. Apply wires GEMINI.md, mcp_config.json, and hooks.json while preserving unrelated entries.
    const applied = connectAntigravity(fakeHome, false, '/usr/local/bin/harness-buddy');
    assert.equal(applied.hooks.action, 'added');
    assert.equal(antigravityPromptHookConnected(fakeHome), true);
    const mcpAfter = JSON.parse(readFileSync(join(fakeHome, '.gemini/config/mcp_config.json'), 'utf8')) as { mcpServers: Record<string, unknown> };
    assert.ok(mcpAfter.mcpServers['existing-srv']);
    assert.ok(mcpAfter.mcpServers['harness-buddy']);
    const hooksAfter = JSON.parse(readFileSync(join(fakeHome, '.gemini/config/hooks.json'), 'utf8')) as Record<string, unknown>;
    assert.ok(hooksAfter['custom-linter']);
    assert.ok(hooksAfter['harness-buddy']);

    // Idempotent second run reports already-configured.
    const second = connectAntigravity(fakeHome, false, '/usr/local/bin/harness-buddy');
    assert.equal(second.hooks.action, 'already-configured');
    assert.equal(second.mcp.action, 'already-configured');

    // 3. Antigravity PreInvocation & SessionStart hooks emit exact native format and respect token guard.
    const skillSrc = join(base, 'skills-src/db-tuning');
    mkdirSync(skillSrc, { recursive: true });
    writeFileSync(join(skillSrc, 'SKILL.md'), '---\nname: db-tuning\ndescription: Optimize PostgreSQL queries and indexes.\n---\n\n# DB Tuning\n\nCheck EXPLAIN ANALYZE before adding indexes.\n');
    const importedSkill = importSkills(scanSkills(join(base, 'skills-src'), [{ path: join(base, 'skills-src'), harness: 'fixture' }]), library).skills[0]!;
    trustSkill(importedSkill.id, library);

    const memId = proposeMemory({ scope: 'project', title: 'Postgres convention', body: 'Always inspect EXPLAIN ANALYZE output.', projectPath: projectDir, home: library });
    approveMemory(memId, library);

    const firstTurn = formatAntigravityPreInvocation({
      conversationId: 'conv-123',
      invocationNum: 1,
      lastUserInput: 'Please review and optimize our PostgreSQL query indexes using db-tuning.',
      cwd: projectDir
    }, library);
    assert.equal(firstTurn.injectSteps?.length, 1);
    const injectedText = firstTurn.injectSteps![0]!.systemMessage.systemMessage;
    assert.match(injectedText, /db-tuning|PostgreSQL/i);
    assert.ok(estimateTokens(injectedText) <= HOOK_CONTEXT_BUDGET);

    // Token-cost guard: invocationNum > 1 (number or protojson string) and duplicate prompt wakeups return {}.
    const secondInvocation = formatAntigravityPreInvocation({
      conversationId: 'conv-123',
      invocationNum: 2,
      lastUserInput: 'Please review and optimize our PostgreSQL query indexes using db-tuning.',
      cwd: projectDir
    }, library);
    assert.deepEqual(secondInvocation, {});
    const stringInvocation = formatAntigravityPreInvocation({
      conversationId: 'conv-123',
      invocationNum: '2',
      lastUserInput: 'Please review and optimize our PostgreSQL query indexes using db-tuning.',
      cwd: projectDir
    }, library);
    assert.deepEqual(stringInvocation, {});
    const duplicateWakeup = formatAntigravityPreInvocation({
      conversationId: 'conv-123',
      invocationNum: 1,
      lastUserInput: 'Please review and optimize our PostgreSQL query indexes using db-tuning.',
      cwd: projectDir
    }, library);
    assert.deepEqual(duplicateWakeup, {});

    // SessionStart hook is ultra-concise.
    const startHook = formatAntigravitySessionStart({ cwd: projectDir }, library);
    assert.equal(startHook.injectSteps.length, 1);
    assert.ok(estimateTokens(startHook.injectSteps[0]!.systemMessage.systemMessage) <= 100);

    // 4. Antigravity skill consolidation excludes duplicate trusted copies via skills.json and rolls back cleanly.
    const dupDir = join(fakeHome, '.gemini/config/skills/db-tuning');
    mkdirSync(dupDir, { recursive: true });
    writeFileSync(join(dupDir, 'SKILL.md'), readFileSync(join(skillSrc, 'SKILL.md')));
    const consPlan = antigravityConsolidationDryRun(fakeHome, library);
    assert.equal(consPlan.totalExclude, 1);
    assert.ok(consPlan.estimatedPromptTokensSaved > 0);
    const consApplied = antigravityConsolidateApply(fakeHome, library);
    assert.deepEqual(consApplied.excluded, ['db-tuning']);
    const skillsJson = JSON.parse(readFileSync(join(fakeHome, '.gemini/config/skills.json'), 'utf8')) as { entries: { exclude?: string[] }[] };
    assert.ok(skillsJson.entries[0]?.exclude?.includes('^db-tuning$'));
    assert.ok(existsSync(join(dupDir, 'SKILL.md')), 'Consolidation must never delete native files');
    restoreAntigravityConsolidation(consApplied.transaction, library);
    assert.equal(existsSync(join(fakeHome, '.gemini/config/skills.json')), false);

    // 5. Disconnect removes only Harness Buddy entries, preserving unrelated hooks & MCP servers.
    disconnectAntigravity(fakeHome);
    assert.equal(antigravityPromptHookConnected(fakeHome), false);
    const hooksFinal = JSON.parse(readFileSync(join(fakeHome, '.gemini/config/hooks.json'), 'utf8')) as Record<string, unknown>;
    assert.ok(hooksFinal['custom-linter']);
    const mcpFinal = JSON.parse(readFileSync(join(fakeHome, '.gemini/config/mcp_config.json'), 'utf8')) as { mcpServers: Record<string, unknown> };
    assert.ok(mcpFinal.mcpServers['existing-srv']);
    assert.equal(mcpFinal.mcpServers['harness-buddy'], undefined);

    // 6. Native Antigravity plugin generator produces a valid plugin (verified with `agy plugin validate --strict` if installed).
    const pluginOut = join(base, 'generated-plugin');
    const built = buildAntigravityPlugin(pluginOut, { cliCommand: '/usr/local/bin/harness-buddy' });
    assert.equal(built.name, 'harness-buddy');
    assert.ok(existsSync(join(pluginOut, 'plugin.json')));
    assert.ok(existsSync(join(pluginOut, 'hooks.json')));
    assert.ok(existsSync(join(pluginOut, 'mcp_config.json')));
    assert.ok(existsSync(join(pluginOut, 'rules/AGENTS.md')));
    assert.ok(existsSync(join(pluginOut, 'skills/harness-buddy/SKILL.md')));

    const agyBin = findExecutable('agy');
    if (agyBin) {
      const validated = spawnSync(agyBin, ['plugin', 'validate', pluginOut, '--strict', '--json'], { encoding: 'utf8' });
      assert.equal(validated.status, 0, `agy plugin validate failed: ${validated.stdout}\n${validated.stderr}`);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('Rank 4 & 6: Antigravity and Gemini native rules, workflows, hooks, MCPs, plugins, secret checks, and rollback', () => {
  const base = temp();
  try {
    const fakeHome = join(base, 'home');
    const library = join(base, 'library');
    mkdirSync(join(fakeHome, '.gemini/config'), { recursive: true });
    writeFileSync(join(fakeHome, '.gemini/config/mcp_config.json'), JSON.stringify({ mcpServers: { keepme: { command: 'true' } } }, null, 2));
    writeFileSync(join(fakeHome, '.gemini/config/config.json'), JSON.stringify({ theme: 'dark', plugins: {} }, null, 2));

    // A generic Markdown rule has a native Antigravity contract but not a matching Gemini CLI rule surface.
    const ruleSrc = join(base, 'rule-src');
    mkdirSync(ruleSrc, { recursive: true });
    writeFileSync(join(ruleSrc, 'no-slop.md'), '# No Slop\n\nKeep code concise.\n');
    const ruleCap = importCapability('rule', ruleSrc, { home: library, name: 'no-slop', description: 'Concise code rule.' });
    trustCapability(ruleCap.id, library);
    approveCapabilityActivation(ruleCap.id, library);
    assert.equal(capabilitySupport('rule', 'antigravity'), 'native');
    assert.equal(capabilitySupport('rule', 'gemini'), 'native');
    const rulePreview = previewCapabilityWiring(ruleCap.id, 'antigravity', fakeHome, library);
    assert.equal(rulePreview.health.ok, true);
    const ruleTx = wireCapability(ruleCap.id, 'antigravity', fakeHome, library);
    assert.ok(existsSync(join(fakeHome, '.gemini/config/rules/no-slop.md')));
    restoreWiring(ruleTx.transaction, library, fakeHome);
    assert.equal(existsSync(join(fakeHome, '.gemini/config/rules/no-slop.md')), false);

    // Workflow capability -> Antigravity legacy Markdown workflow.
    const wfAgySrc = join(base, 'wf-agy');
    mkdirSync(wfAgySrc, { recursive: true });
    writeFileSync(join(wfAgySrc, 'release-check.md'), '# Release Check\n\n1. Run tests.\n');
    const wfAgy = importCapability('workflow', wfAgySrc, { home: library, name: 'release-check', description: 'Release checklist workflow.' });
    trustCapability(wfAgy.id, library);
    approveCapabilityActivation(wfAgy.id, library);
    const wfTx = wireCapability(wfAgy.id, 'antigravity', fakeHome, library);
    assert.ok(existsSync(join(fakeHome, '.gemini/config/workflows/release-check.md')));
    restoreWiring(wfTx.transaction, library, fakeHome);
    assert.equal(existsSync(join(fakeHome, '.gemini/config/workflows/release-check.md')), false);

    const commandSrc = join(base, 'gemini-command-src');
    mkdirSync(commandSrc, { recursive: true });
    writeFileSync(join(commandSrc, 'summarize.md'), '# Summarize\n\nSummarize the current changes.\n');
    const command = importCapability('prompt-command', commandSrc, { home: library, name: 'summarize', description: 'Summarize changes.' });
    trustCapability(command.id, library);
    approveCapabilityActivation(command.id, library);
    assert.equal(capabilitySupport('prompt-command', 'gemini'), 'native');
    const commandTx = wireCapability(command.id, 'gemini', fakeHome, library);
    assert.ok(existsSync(join(fakeHome, '.gemini/commands/summarize.toml')));
    restoreWiring(commandTx.transaction, library, fakeHome);
    assert.equal(existsSync(join(fakeHome, '.gemini/commands/summarize.toml')), false);

    // Safe MCP merge with credential reference (${DOCS_TOKEN}) preserves unrelated server and rolls back cleanly.
    const mcpSrc = join(base, 'mcp-safe');
    mkdirSync(mcpSrc, { recursive: true });
    writeFileSync(join(mcpSrc, 'mcp.json'), JSON.stringify({
      mcpServers: {
        'docs-helper': { command: 'node', args: ['server.js'], env: { DOCS_API_KEY: '${DOCS_TOKEN}' } }
      }
    }, null, 2));
    const mcpCap = importCapability('mcp', mcpSrc, { home: library, name: 'docs-helper', description: 'Local docs MCP.' });
    trustCapability(mcpCap.id, library);
    approveCapabilityActivation(mcpCap.id, library);
    const mcpPreview = previewCapabilityWiring(mcpCap.id, 'antigravity', fakeHome, library);
    assert.equal(mcpPreview.health.ok, true);
    assert.deepEqual(mcpPreview.health.referencedCredentials, ['DOCS_TOKEN']);
    const originalMcpBytes = readFileSync(join(fakeHome, '.gemini/config/mcp_config.json'), 'utf8');
    const mcpTx = wireCapability(mcpCap.id, 'antigravity', fakeHome, library);
    const mergedMcp = JSON.parse(readFileSync(join(fakeHome, '.gemini/config/mcp_config.json'), 'utf8')) as { mcpServers: Record<string, unknown> };
    assert.ok(mergedMcp.mcpServers.keepme);
    assert.ok(mergedMcp.mcpServers['docs-helper']);
    restoreWiring(mcpTx.transaction, library, fakeHome);
    assert.equal(readFileSync(join(fakeHome, '.gemini/config/mcp_config.json'), 'utf8'), originalMcpBytes);

    // Raw secret literal in MCP config is rejected immediately.
    assert.throws(() => assertNoRawSecrets({ mcpServers: { bad: { env: { API_KEY: 'plaintext_live_secret_999' } } } }), /secret reference/);
    assert.throws(() => assertNoRawSecrets({ mcpServers: { bad: { env: { TOKEN: 'ghp_012345678901234567890123456789' } } } }), /Raw secret literal/);
    assert.match(redactSecretsInText('Authorization: Bearer ghp_012345678901234567890123456789'), /\[REDACTED/);

    // Antigravity plugin wire + discover + enable/disable + rollback.
    const plugSrc = join(base, 'plug-src');
    buildAntigravityPlugin(plugSrc, { pluginName: 'demo-companion', cliCommand: 'harness-buddy' });
    const plugCap = importCapability('plugin', plugSrc, { home: library, name: 'demo-companion', description: 'Demo Antigravity plugin.' });
    trustCapability(plugCap.id, library);
    approveCapabilityActivation(plugCap.id, library);
    const plugTx = wireCapability(plugCap.id, 'antigravity', fakeHome, library);
    assert.ok(discoverPlugins(library, fakeHome).some(p => p.harness === 'antigravity' && p.name === 'demo-companion'));
    assert.equal(pluginStatus(library, fakeHome).find(p => p.id === plugCap.id)?.integrity, 'valid');
    const disabled = setPluginEnabled(plugCap.id, 'antigravity', false, library, fakeHome);
    const agyCfg = JSON.parse(readFileSync(join(fakeHome, '.gemini/config/config.json'), 'utf8')) as { theme: string; plugins: Record<string, { enabled: boolean }> };
    assert.equal(agyCfg.theme, 'dark');
    assert.equal(agyCfg.plugins['demo-companion']?.enabled, false);
    restoreWiring(disabled.transaction!, library, fakeHome);
    restoreWiring(plugTx.transaction, library, fakeHome);
    assert.equal(existsSync(join(fakeHome, '.gemini/config/plugins/demo-companion')), false);

    // Gemini CLI connect preview & apply preserves unrelated settings.json keys.
    writeFileSync(join(fakeHome, '.gemini/settings.json'), JSON.stringify({ theme: 'ocean', mcpServers: { prior: { command: 'true' } } }, null, 2));
    const gemDry = connectGemini(fakeHome, true, '/usr/local/bin/harness-buddy');
    assert.equal(gemDry.hooks.action, 'would-add');
    const gemApplied = connectGemini(fakeHome, false, '/usr/local/bin/harness-buddy');
    assert.equal(gemApplied.hooks.action, 'added');
    const gemSettings = JSON.parse(readFileSync(join(fakeHome, '.gemini/settings.json'), 'utf8')) as { theme: string; mcpServers: Record<string, unknown> };
    assert.equal(gemSettings.theme, 'ocean');
    assert.ok(gemSettings.mcpServers.prior);
    assert.ok(gemSettings.mcpServers['harness-buddy']);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
