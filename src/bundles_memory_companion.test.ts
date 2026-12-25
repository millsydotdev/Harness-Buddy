import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { applyBundlePlan, listBundleStatus, previewBundlePlan, rollbackBundle } from './bundles.js';
import { capabilitySupport, nativeCapabilityTarget } from './capabilities.js';
import {
  approveMemory,
  deleteMemory,
  listMemories,
  listMemoryConsent,
  proposeMemory,
  pruneExpiredMemories,
  searchMemories,
  setMemoryConsent,
  setMemoryEnabled
} from './memory.js';

function temp(prefix = 'harness-buddy-companion-'): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function writeMixedBundleFixture(dir: string, version: string, ruleText = 'Always keep diffs focused.'): void {
  mkdirSync(join(dir, 'components/craft-skill'), { recursive: true });
  mkdirSync(join(dir, 'components/focus-rule'), { recursive: true });
  mkdirSync(join(dir, 'components/verify-workflow'), { recursive: true });
  mkdirSync(join(dir, 'components/quick-cmd'), { recursive: true });
  mkdirSync(join(dir, 'components/guard-hook'), { recursive: true });
  mkdirSync(join(dir, 'components/docs-mcp'), { recursive: true });

  writeFileSync(join(dir, 'components/craft-skill/SKILL.md'), `---\nname: craft-skill\ndescription: Structured review skill v${version}.\n---\n\n# Craft Skill ${version}\n\nVerify invariants.\n`);
  writeFileSync(join(dir, 'components/focus-rule/focus-rule.md'), `# Focus Rule v${version}\n\n${ruleText}\n`);
  writeFileSync(join(dir, 'components/verify-workflow/verify-workflow.md'), `# Verify Workflow v${version}\n\n1. Run unit tests.\n`);
  writeFileSync(join(dir, 'components/quick-cmd/quick-cmd.md'), `# Quick Command v${version}\n\nRun quick verification.\n`);
  writeFileSync(join(dir, 'components/guard-hook/hooks.json'), JSON.stringify({
    'bundle-guard': {
      enabled: true,
      PreInvocation: [{ type: 'command', command: 'echo harmless-check', timeout: 5 }]
    }
  }, null, 2));
  writeFileSync(join(dir, 'components/docs-mcp/mcp.json'), JSON.stringify({
    mcpServers: {
      'bundle-docs': { command: 'node', args: ['docs-server.js'], env: { DOCS_API_KEY: '${BUNDLE_DOCS_KEY}' } }
    }
  }, null, 2));

  writeFileSync(join(dir, 'bundle.json'), JSON.stringify({
    schemaVersion: 1,
    name: 'companion-starter',
    version,
    description: 'Harmless mixed native bundle fixture.',
    publisher: 'local-fixture',
    license: 'MIT',
    minHostVersions: { antigravity: '2.0.0' },
    components: [
      { id: 'craft-skill', kind: 'skill', name: 'craft-skill', version, path: 'components/craft-skill', required: true },
      { id: 'focus-rule', kind: 'rule', name: 'focus-rule', version, path: 'components/focus-rule', required: true, dependsOn: ['craft-skill'] },
      { id: 'verify-workflow', kind: 'workflow', name: 'verify-workflow', version, path: 'components/verify-workflow', required: true },
      { id: 'quick-cmd', kind: 'prompt-command', name: 'quick-cmd', version, path: 'components/quick-cmd', required: false },
      { id: 'guard-hook', kind: 'hook', name: 'guard-hook', version, path: 'components/guard-hook', required: false },
      { id: 'docs-mcp', kind: 'mcp', name: 'docs-mcp', version, path: 'components/docs-mcp', required: false }
    ]
  }, null, 2));
}

test('Rank 5: mixed native bundle enforces preview, host floor, dependencies, explicit approval, atomic recovery, upgrade, and rollback', () => {
  const base = temp();
  try {
    const bundleV1 = join(base, 'bundle-v1');
    const bundleV2 = join(base, 'bundle-v2');
    const fakeHome = join(base, 'home');
    const library = join(base, 'library');
    mkdirSync(join(fakeHome, '.gemini/config'), { recursive: true });
    const initialMcp = JSON.stringify({ mcpServers: { existing: { command: 'true' } } }, null, 2);
    writeFileSync(join(fakeHome, '.gemini/config/mcp_config.json'), initialMcp);

    writeMixedBundleFixture(bundleV1, '1.0.0', 'V1 rule text.');
    writeMixedBundleFixture(bundleV2, '2.0.0', 'V2 upgraded rule text.');

    // 1. Host floor check blocks older host versions cleanly.
    const tooOld = previewBundlePlan(bundleV1, { harness: 'antigravity', hostVersion: '1.5.0', homeDir: fakeHome, home: library });
    assert.equal(tooOld.hostCompatible, false);
    assert.equal(tooOld.valid, false);
    assert.ok(tooOld.blockers.some(b => /minimum required floor/.test(b)));

    for (const hostVersion of [undefined, 'not-a-version', '2.0.0-rc.1']) {
      const bad = previewBundlePlan(bundleV1, { harness: 'antigravity', ...(hostVersion === undefined ? {} : { hostVersion }), homeDir: fakeHome, home: library });
      assert.equal(bad.hostCompatible, false);
      assert.equal(bad.valid, false);
      assert.notEqual(bad.planId, tooOld.planId);
    }

    // 2. Unsupported required component (OpenCode-only JS tool on Codex) is clearly separated from optional components.
    const unsupportedDir = join(base, 'bundle-unsupported');
    writeMixedBundleFixture(unsupportedDir, '1.0.0', 'V1 rule text.');
    mkdirSync(join(unsupportedDir, 'components/custom-tool'), { recursive: true });
    writeFileSync(join(unsupportedDir, 'components/custom-tool/tool.js'), 'export default function run() { return true; }\n');
    const manifestWithTool = JSON.parse(readFileSync(join(unsupportedDir, 'bundle.json'), 'utf8')) as { components: Record<string, unknown>[] };
    manifestWithTool.components.push({ id: 'custom-tool', kind: 'tool', name: 'custom-tool', version: '1.0.0', path: 'components/custom-tool', required: true });
    writeFileSync(join(unsupportedDir, 'bundle.json'), JSON.stringify(manifestWithTool, null, 2));
    const unsupportedPlan = previewBundlePlan(unsupportedDir, { harness: 'codex', homeDir: fakeHome, home: library });
    assert.equal(unsupportedPlan.valid, false);
    assert.equal(unsupportedPlan.components.find(c => c.id === 'custom-tool')?.support, 'unsupported');
    assert.equal(unsupportedPlan.components.find(c => c.id === 'docs-mcp')?.selected, true);

    // 3. Valid preview on Antigravity selecting optional hook & MCP while excluding quick-cmd.
    const planV1 = previewBundlePlan(bundleV1, {
      harness: 'antigravity',
      hostVersion: '2.0.0',
      excludeOptional: ['quick-cmd'],
      homeDir: fakeHome,
      home: library
    });
    assert.equal(planV1.valid, true, planV1.blockers.join('; '));
    assert.equal(planV1.components.find(c => c.id === 'quick-cmd')?.selected, false);
    assert.equal(planV1.components.find(c => c.id === 'guard-hook')?.selected, true);
    assert.deepEqual(planV1.components.find(c => c.id === 'docs-mcp')?.referencedCredentials, ['BUNDLE_DOCS_KEY']);

    const alternateHome = join(base, 'other-home');
    mkdirSync(alternateHome);
    const alternate = previewBundlePlan(bundleV1, { harness: 'antigravity', hostVersion: '2.0.0', excludeOptional: ['quick-cmd'], homeDir: alternateHome, home: library });
    assert.notEqual(alternate.planId, planV1.planId);
    const approvals = Object.fromEntries(planV1.components.filter(c => c.selected).map(c => [c.id, c.sha256]));
    assert.throws(() => applyBundlePlan(planV1.planId, { approveComponentHashes: approvals, homeDir: alternateHome, home: library }), /target differs/);
    assert.deepEqual(listBundleStatus(library).transactions, []);
    const planFile = join(library, 'bundles/plans', planV1.planId + '.json');
    const originalPlan = readFileSync(planFile, 'utf8');
    writeFileSync(planFile, JSON.stringify({ ...planV1, homeDir: alternateHome }));
    assert.throws(() => applyBundlePlan(planV1.planId, { approveComponentHashes: approvals, homeDir: alternateHome, home: library }), /identity changed/);
    writeFileSync(planFile, originalPlan);

    const manifestFile = join(bundleV1, 'bundle.json');
    const originalManifest = readFileSync(manifestFile, 'utf8');
    writeFileSync(manifestFile, JSON.stringify({ ...JSON.parse(originalManifest), license: 'changed-license' }));
    assert.throws(() => applyBundlePlan(planV1.planId, { approveComponentHashes: approvals, homeDir: fakeHome, home: library }), /manifest or reviewed wiring plan changed/);
    writeFileSync(manifestFile, originalManifest);
    assert.deepEqual(listBundleStatus(library).transactions, []);
    assert.equal(existsSync(join(alternateHome, '.gemini')), false);

    // 4. Zero trust inheritance: approving only one component hash fails apply without writing anything.
    const selectedV1 = planV1.components.filter(c => c.selected);
    assert.throws(() => applyBundlePlan(planV1.planId, {
      approveComponentHashes: { [selectedV1[0]!.id]: selectedV1[0]!.sha256 },
      homeDir: fakeHome,
      home: library
    }), /explicit exact-hash approval/);
    assert.equal(existsSync(join(fakeHome, '.gemini/config/skills/craft-skill')), false);

    // 5. Atomic failure recovery: failure mid-bundle rolls back earlier components completely.
    const allApprovalsV1 = Object.fromEntries(selectedV1.map(c => [c.id, c.sha256]));
    assert.throws(() => applyBundlePlan(planV1.planId, {
      approveComponentHashes: allApprovalsV1,
      homeDir: fakeHome,
      home: library,
      failAtComponentIndex: 2
    }), /Injected bundle apply failure/);
    assert.equal(existsSync(join(fakeHome, '.gemini/config/skills/craft-skill')), false);
    assert.equal(existsSync(join(fakeHome, '.gemini/config/rules/focus-rule.md')), false);

    // 6. Clean apply lands all 5 selected components and preserves unrelated MCP config.
    const txV1 = applyBundlePlan(planV1.planId, { approveComponentHashes: allApprovalsV1, homeDir: fakeHome, home: library });
    assert.equal(txV1.state, 'applied');
    assert.equal(txV1.components.length, 5);
    assert.ok(existsSync(join(fakeHome, '.gemini/config/skills/craft-skill/SKILL.md')));
    assert.match(readFileSync(join(fakeHome, '.gemini/config/rules/focus-rule.md'), 'utf8'), /V1 rule text/);
    assert.ok(existsSync(join(fakeHome, '.gemini/config/workflows/verify-workflow.md')));
    assert.ok(existsSync(join(fakeHome, '.gemini/config/hooks.json')));
    const mcpV1 = JSON.parse(readFileSync(join(fakeHome, '.gemini/config/mcp_config.json'), 'utf8')) as { mcpServers: Record<string, unknown> };
    assert.ok(mcpV1.mcpServers.existing);
    assert.ok(mcpV1.mcpServers['bundle-docs']);

    // 7. Failed upgrade from v1 -> v2 restores v1 cleanly.
    const planV2 = previewBundlePlan(bundleV2, { harness: 'antigravity', hostVersion: '2.0.0', excludeOptional: ['quick-cmd'], homeDir: fakeHome, home: library });
    const allApprovalsV2 = Object.fromEntries(planV2.components.filter(c => c.selected).map(c => [c.id, c.sha256]));
    assert.throws(() => applyBundlePlan(planV2.planId, {
      approveComponentHashes: allApprovalsV2,
      homeDir: fakeHome,
      home: library,
      failAtComponentIndex: 3
    }), /Injected bundle apply failure/);
    assert.match(readFileSync(join(fakeHome, '.gemini/config/rules/focus-rule.md'), 'utf8'), /V1 rule text/);

    // 8. Clean upgrade from v1 -> v2 lands v2, then rollback restores original bytes completely.
    const txV2 = applyBundlePlan(planV2.planId, { approveComponentHashes: allApprovalsV2, homeDir: fakeHome, home: library });
    assert.equal(txV2.bundleVersion, '2.0.0');
    assert.equal(txV2.upgradedFromTransactionId, txV1.transactionId);
    assert.match(readFileSync(join(fakeHome, '.gemini/config/rules/focus-rule.md'), 'utf8'), /V2 upgraded rule text/);
    assert.equal(listBundleStatus(library).transactions.filter(t => t.state === 'applied').length, 1);

    const rolled = rollbackBundle(txV2.transactionId, { home: library, homeDir: fakeHome });
    assert.equal(rolled.restoredComponents, 5);
    assert.equal(existsSync(join(fakeHome, '.gemini/config/rules/focus-rule.md')), false);
    assert.equal(existsSync(join(fakeHome, '.gemini/config/workflows/verify-workflow.md')), false);
    assert.equal(readFileSync(join(fakeHome, '.gemini/config/mcp_config.json'), 'utf8'), initialMcp);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('bundle preview rejects components that project to the same native filename', () => {
  const base = temp();
  try {
    const bundle = join(base, 'bundle');
    writeMixedBundleFixture(bundle, '1.0.0');
    const manifestPath = join(bundle, 'bundle.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { components: { id: string; name: string }[] };
    manifest.components.find(component => component.id === 'quick-cmd')!.name = 'verify-workflow';
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const baseOptions={homeDir:join(base,'project'),home:join(base,'manager'),excludeOptional:['guard-hook','docs-mcp']};
    // Markdown and native TOML both become the same Gemini command path.
    rmSync(join(bundle,'components/quick-cmd/quick-cmd.md'));
    writeFileSync(join(bundle,'components/quick-cmd/definition.toml'),'description = "Authored command"\nprompt = "Return an inert marker"\n');
    const collision=previewBundlePlan(bundle,{...baseOptions,harness:'gemini'});
    assert.equal(collision.valid,false);
    assert.ok(collision.blockers.some(issue=>/Destination collision/.test(issue)));
    assert.ok(collision.components.find(c=>c.id==='quick-cmd')?.issues.some(issue=>/verify-workflow\.toml/.test(issue)));

    // Claude workflow and prompt command have distinct native formats and
    // roots. An old Markdown workflow is invalid, not a fictional collision.
    rmSync(join(bundle,'components/quick-cmd/definition.toml'));
    writeFileSync(join(bundle,'components/quick-cmd/quick-cmd.md'),'# Authored prompt\n\nReturn an inert marker.\n');
    const invalid=previewBundlePlan(bundle,{...baseOptions,harness:'claude'});
    assert.equal(invalid.valid,false);
    assert.ok(invalid.blockers.some(issue=>/Claude saved workflows require one native JavaScript definition/.test(issue)));
    assert.ok(!invalid.blockers.some(issue=>/Destination collision/.test(issue)));

    rmSync(join(bundle,'components/verify-workflow/verify-workflow.md'));
    writeFileSync(join(bundle,'components/verify-workflow/definition.js'),"export const meta = {name:'verify-workflow',description:'Authored inert workflow'};\nreturn 'marker';\n");
    const distinct=previewBundlePlan(bundle,{...baseOptions,harness:'claude'});
    assert.equal(distinct.valid,true,distinct.blockers.join('; '));
    assert.notEqual(distinct.components.find(c=>c.id==='verify-workflow')?.destination,distinct.components.find(c=>c.id==='quick-cmd')?.destination);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('harness support differentiates official contracts from unsupported adapter paths', () => {
  assert.equal(capabilitySupport('rule', 'codex', 'global'), 'native');
  assert.equal(capabilitySupport('rule', 'codex', 'project'), 'native');
  assert.equal(capabilitySupport('workflow', 'codex', 'global'), 'partial');
  assert.equal(capabilitySupport('workflow', 'codex', 'project'), 'preview-only');
  assert.equal(capabilitySupport('prompt-command', 'codex', 'global'), 'partial');
  assert.equal(capabilitySupport('prompt-command', 'codex', 'project'), 'preview-only');
  assert.equal(capabilitySupport('rule', 'gemini', 'global'), 'native');
  assert.equal(capabilitySupport('rule', 'gemini', 'project'), 'native');
  assert.equal(capabilitySupport('rule', 'opencode', 'global'), 'native');
  assert.equal(capabilitySupport('rule', 'opencode', 'project'), 'native');
  const unusedHome=resolve(tmpdir(),'unused-home'),unusedProject=resolve(tmpdir(),'unused-project-root');
  assert.equal(nativeCapabilityTarget('rule','codex',unusedHome,'global'),unusedHome);
  assert.equal(nativeCapabilityTarget('rule','opencode',unusedProject,'project'),unusedProject);
});

test('Rank 8: opt-in scoped context and memory enforces isolation, consent, provenance, redaction, retention, disable, and delete', () => {
  const base = temp();
  try {
    const home = join(base, 'home');
    const projA = join(base, 'project-a');
    const projB = join(base, 'project-b');
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });

    // Rejects secrets AND raw conversation transcripts.
    assert.throws(() => proposeMemory({ scope: 'user', title: 'Leak', body: 'sk-abcdefghijklmnopqrstuvwxyz123456', home }), /credential/);
    assert.throws(() => proposeMemory({ scope: 'user', title: 'Transcript', body: 'User: hello please do this task\nAssistant: sure here is the full transcript', home }), /transcript/);

    // Profile and project isolation + provenance + retention.
    const profWork = proposeMemory({ scope: 'profile', profileName: 'work', title: 'Release cadence', body: 'Deploy weekly on Tuesdays.', provenance: 'antigravity', home });
    const profPersonal = proposeMemory({ scope: 'profile', profileName: 'personal', title: 'Hobby note', body: 'Prefer Godot 4 for prototypes.', provenance: 'cli', home });
    const projAMem = proposeMemory({ scope: 'project', projectPath: projA, title: 'Build rule', body: 'Run strict tsc checks.', provenance: 'antigravity', home });
    const expiredMem = proposeMemory({ scope: 'user', title: 'Old note', body: 'Temporary sprint reminder.', expiresAt: '2020-01-01T00:00:00.000Z', home });

    approveMemory(profWork, home);
    approveMemory(profPersonal, home);
    approveMemory(projAMem, home);
    approveMemory(expiredMem, home);

    // Cross-profile and cross-project isolation.
    assert.equal(searchMemories('Tuesdays', { scope: 'profile', profileName: 'work', home }).length, 1);
    assert.equal(searchMemories('Tuesdays', { scope: 'profile', profileName: 'personal', home }).length, 0);
    assert.equal(searchMemories('strict tsc', { scope: 'project', projectPath: projA, home }).length, 1);
    assert.equal(searchMemories('strict tsc', { scope: 'project', projectPath: projB, home }).length, 0);

    // Provenance is preserved and expired entries are excluded + prunable.
    assert.equal(searchMemories('Tuesdays', { scope: 'profile', profileName: 'work', home })[0]?.provenance, 'antigravity');
    assert.equal(searchMemories('Temporary sprint', { scope: 'user', home }).length, 0);
    assert.equal(pruneExpiredMemories(home).pruned, 1);

    // Opt-in cross-harness consent policy restricts visibility by harness.
    setMemoryConsent({ scope: 'project', projectPath: projA, optIn: true, allowedHarnesses: ['antigravity'], home });
    assert.equal(listMemoryConsent(home).length, 1);
    assert.equal(searchMemories('strict tsc', { scope: 'project', projectPath: projA, harness: 'antigravity', requireConsent: true, home }).length, 1);
    assert.equal(searchMemories('strict tsc', { scope: 'project', projectPath: projA, harness: 'codex', requireConsent: true, home }).length, 0);

    // Runtime MCP allows read-only memory_search for opted-in Antigravity client while keeping memory_propose hidden.
    const cliEntry = resolve('dist/cli.js');
    const mcp = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cliEntry, 'mcp', 'serve'], {
      encoding: 'utf8',
      cwd: projA,
      input: [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'antigravity', version: '2.0.0' } } }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_search', arguments: { query: 'strict tsc', scope: 'project' } } })
      ].join('\n') + '\n',
      env: { ...process.env, HARNESS_BUDDY_HOME: home }
    });
    assert.equal(mcp.status, 0, mcp.stderr);
    const mcpReply = JSON.parse(mcp.stdout.trim().split('\n').at(-1)!) as { result: { isError: boolean; content: { text: string }[] } };
    assert.equal(mcpReply.result.isError, false);
    assert.equal((JSON.parse(mcpReply.result.content[0]!.text) as unknown[]).length, 1);

    // Disable hides from search while preserving auditability; re-enable restores; delete removes permanently.
    setMemoryEnabled(projAMem, false, home);
    assert.equal(searchMemories('strict tsc', { scope: 'project', projectPath: projA, harness: 'antigravity', home }).length, 0);
    assert.equal(listMemories({ scope: 'project', projectPath: projA, includeDisabled: true, home }).length, 1);
    setMemoryEnabled(projAMem, true, home);
    assert.equal(searchMemories('strict tsc', { scope: 'project', projectPath: projA, harness: 'antigravity', home }).length, 1);
    assert.equal(deleteMemory(projAMem, home), true);
    assert.equal(listMemories({ scope: 'project', projectPath: projA, includeDisabled: true, home }).length, 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
