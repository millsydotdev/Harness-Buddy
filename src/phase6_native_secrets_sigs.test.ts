import { activeGooseConfigDirectory } from './host_config_paths.js';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { approveCapabilityActivation, capabilitySupport, importCapability, restoreWiring, trustCapability, wireCapability } from './capabilities.js';
import { connectGuardHooksAll, disconnectGuardHooksAll } from './harness.js';
import { createLocalBackup, restoreLocalBackupInPlace } from './maintenance.js';
import { parseJsoncObject, patchJsoncTopLevelKey } from './native_config.js';
import { previewOnlinePack } from './packs.js';
import { listSecretBackends, parseSecretReference, resolveSecretMap, resolveSecretReference } from './secrets.js';
import { addTrustedPublisherKey, generatePublisherKeyPair, listTrustedPublisherKeys, removeTrustedPublisherKey, signDirectory, verifyDirectorySignature } from './signatures.js';
import { importSkills, scanSkills, trustSkill } from './skills.js';
import { readRegistry } from './store.js';

const tempDir = (prefix: string): string => mkdtempSync(join(tmpdir(), `sm-p6-${prefix}-`));

test('Phase 6: native renderers wire Cursor .mdc/skills, Codex AGENTS.md, Gemini GEMINI.md, Goose YAML recipes, and rollback cleanly', () => {
  const home = tempDir('render-home');
  const hostHome = tempDir('render-host');
  const ruleSrc = tempDir('render-rule');
  const wfSrc = tempDir('render-wf');
  try {
    writeFileSync(join(ruleSrc, 'strict-ts.md'), '# Strict TS\n\nAlways enable strict compiler checks.\n');
    writeFileSync(join(wfSrc, 'release-check.md'), '---\ndescription: Run full release checklist\n---\n\nRun tests and build before tagging.\n');

    const ruleCap = importCapability('rule', ruleSrc, { name: 'strict-ts', home });
    trustCapability(ruleCap.id, home);
    approveCapabilityActivation(ruleCap.id, home);

    const wfCap = importCapability('workflow', wfSrc, { name: 'release-check', home });
    trustCapability(wfCap.id, home);
    approveCapabilityActivation(wfCap.id, home);

    assert.equal(capabilitySupport('rule', 'cursor'), 'native');
    assert.equal(capabilitySupport('skill', 'cursor'), 'native');
    assert.equal(capabilitySupport('rule', 'codex'), 'native');
    assert.equal(capabilitySupport('rule', 'gemini'), 'native');
    assert.equal(capabilitySupport('workflow', 'goose'), 'native');

    // 1. Cursor .mdc rule
    const curWire = wireCapability(ruleCap.id, 'cursor', hostHome, home);
    const mdcPath = join(hostHome, '.cursor/rules/strict-ts.mdc');
    assert.ok(existsSync(mdcPath));
    const mdc = readFileSync(mdcPath, 'utf8');
    assert.match(mdc, /alwaysApply: true/);
    assert.match(mdc, /Always enable strict compiler checks/);

    // 2. Codex managed-block rule preserving existing user content
    mkdirSync(join(hostHome, '.codex'), { recursive: true });
    writeFileSync(join(hostHome, '.codex/AGENTS.md'), '# My Custom Codex Rules\nKeep my prose.\n');
    const codexWire = wireCapability(ruleCap.id, 'codex', hostHome, home);
    const agentsMd = readFileSync(join(hostHome, '.codex/AGENTS.md'), 'utf8');
    assert.match(agentsMd, /Keep my prose/);
    assert.match(agentsMd, /harness-buddy-rule:strict-ts:begin/);

    // 3. Gemini managed-block rule
    mkdirSync(join(hostHome, '.gemini'), { recursive: true });
    writeFileSync(join(hostHome, '.gemini/GEMINI.md'), '# Existing Gemini Notes\n');
    const geminiWire = wireCapability(ruleCap.id, 'gemini', hostHome, home);
    assert.match(readFileSync(join(hostHome, '.gemini/GEMINI.md'), 'utf8'), /harness-buddy-rule:strict-ts:begin/);

    // 4. Goose YAML recipe
    const gooseWire = wireCapability(wfCap.id, 'goose', hostHome, home);
    const recipePath = join(hostHome, '.config/goose/recipes/release-check.yaml');
    assert.ok(existsSync(recipePath));
    const yamlText = readFileSync(recipePath, 'utf8');
    assert.match(yamlText, /version: 1\.0\.0/);
    assert.match(yamlText, /title: release-check/);

    // Rollback restores original files cleanly.
    restoreWiring(curWire.transaction, home, hostHome);
    assert.equal(existsSync(mdcPath), false);
    restoreWiring(codexWire.transaction, home, hostHome);
    assert.equal(readFileSync(join(hostHome, '.codex/AGENTS.md'), 'utf8'), '# My Custom Codex Rules\nKeep my prose.\n');
    restoreWiring(geminiWire.transaction, home, hostHome);
    restoreWiring(gooseWire.transaction, home, hostHome);
    assert.equal(existsSync(recipePath), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(hostHome, { recursive: true, force: true });
    rmSync(ruleSrc, { recursive: true, force: true });
    rmSync(wfSrc, { recursive: true, force: true });
  }
});

test('Phase 6: comment-preserving JSONC patcher preserves // and /* */ comments when wiring OpenCode MCP', () => {
  const original = `{
  // Top user comment must survive!
  "theme": "tokyo-night",
  /* Block comment explaining user model choice */
  "model": "claude-sonnet-4",
  // Trailing comment before end
}
`;
  const patched = patchJsoncTopLevelKey(original, 'mcp', { servers: { demo: { type: 'local', command: ['node', 'srv.js'] } } });
  assert.match(patched, /\/\/ Top user comment must survive!/);
  assert.match(patched, /\/\* Block comment explaining user model choice \*\//);
  assert.match(patched, /\/\/ Trailing comment before end/);
  const parsed = parseJsoncObject(patched);
  assert.equal(parsed.theme, 'tokyo-night');
  assert.equal(((parsed.mcp as Record<string, unknown>).servers as Record<string, unknown>).demo !== undefined, true);

  // Replacing existing top-level key also keeps surrounding comments.
  const updated = patchJsoncTopLevelKey(patched, 'mcp', { servers: { demo: { type: 'local', command: ['node', 'v2.js'] } } });
  assert.match(updated, /\/\/ Top user comment must survive!/);
  assert.match(updated, /\/\* Block comment explaining user model choice \*\//);
  assert.match(updated, /v2\.js/);
});

test('Phase 6: guard hooks install idempotently and cleanly uninstall across all 7 non-Antigravity harnesses', () => {
  const hostHome = tempDir('guards-host');
  try {
    for (const dir of ['.claude', '.gemini', '.codex', '.cursor', '.pi/agent', '.config/opencode']) {
      mkdirSync(join(hostHome, dir), { recursive: true });
    }
    mkdirSync(activeGooseConfigDirectory(hostHome), { recursive: true });
    const prevClaude = process.env.CLAUDE_CONFIG_DIR;
    const prevPi = process.env.PI_CODING_AGENT_DIR;
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.PI_CODING_AGENT_DIR;
    try {
      const first = connectGuardHooksAll(hostHome, false, 'harness-buddy');
      assert.equal(first.length, 7);
      for (const r of first) {
        assert.equal(r.action, 'added', `expected added for ${r.harness}, got ${r.action} (${r.reason ?? ''})`);
      }

      // Second run is strictly idempotent.
      const second = connectGuardHooksAll(hostHome, false, 'harness-buddy');
      for (const r of second) {
        assert.equal(r.action, 'already-configured', `expected already-configured for ${r.harness}`);
      }

      // OpenCode guard plugin and Goose YAML hooks exist.
      assert.ok(existsSync(join(hostHome, '.config/opencode/plugins/harness-buddy-guard.mjs')));
      assert.ok(existsSync(join(activeGooseConfigDirectory(hostHome), 'hooks.yaml')));

      // Clean uninstall removes all Companion guard hooks across all 7 harnesses.
      const removed = disconnectGuardHooksAll(hostHome);
      for (const r of removed) {
        assert.ok(r.removed >= 1, `expected removed >= 1 for ${r.harness}`);
      }
      assert.equal(existsSync(join(hostHome, '.config/opencode/plugins/harness-buddy-guard.mjs')), false);
    } finally {
      if (prevClaude !== undefined) process.env.CLAUDE_CONFIG_DIR = prevClaude;
      if (prevPi !== undefined) process.env.PI_CODING_AGENT_DIR = prevPi;
    }
  } finally {
    rmSync(hostHome, { recursive: true, force: true });
  }
});

test('Phase 6: OS Keyring, 1Password, Vault, and env secret:// URIs parse and resolve via pluggable backend', () => {
  const calls: { cmd: string; args: string[] }[] = [];
  const mockExec = (cmd: string, args: string[]): string => {
    calls.push({ cmd, args });
    if (cmd === 'secret-tool') return 'keyring-linux-secret';
    if (cmd === 'security') return 'keyring-macos-secret';
    if (cmd === 'op') return 'onepassword-token';
    if (cmd === 'vault') return 'vault-kv-secret';
    throw new Error(`Unexpected command ${cmd}`);
  };

  assert.deepEqual(parseSecretReference('secret://keyring/harness-buddy/github'), {
    provider: 'keyring', service: 'harness-buddy', account: 'github'
  });
  assert.throws(() => parseSecretReference('secret://keyring/bad;shell/acc'), /secret:\/\/keyring/);

  assert.equal(resolveSecretReference('secret://env/DEMO_TOKEN', { env: { DEMO_TOKEN: 'env-val' } }), 'env-val');
  assert.equal(resolveSecretReference('secret://keyring/sm/gh', { platform: 'linux', exec: mockExec }), 'keyring-linux-secret');
  assert.equal(resolveSecretReference('secret://keyring/sm/gh', { platform: 'darwin', exec: mockExec }), 'keyring-macos-secret');
  assert.equal(resolveSecretReference('secret://op/Personal/GitHub/token', { exec: mockExec }), 'onepassword-token');
  assert.equal(resolveSecretReference('secret://vault/secret/app#api_key', { exec: mockExec }), 'vault-kv-secret');

  const resolvedHeaders = resolveSecretMap({
    Authorization: 'Bearer secret://op/Personal/GitHub/token',
    'X-Vault-Key': 'secret://vault/secret/app#api_key'
  }, { exec: mockExec });
  assert.equal(resolvedHeaders.Authorization, 'Bearer onepassword-token');
  assert.equal(resolvedHeaders['X-Vault-Key'], 'vault-kv-secret');
  assert.equal(listSecretBackends().length, 4);
  assert.ok(calls.length >= 4);
});

test('Phase 6: Ed25519 publisher signatures sign, verify, detect tampering, and report in pack preview', async () => {
  const home = tempDir('sig-home');
  const packDir = tempDir('sig-pack');
  try {
    mkdirSync(join(packDir, 'skills/signed-skill'), { recursive: true });
    writeFileSync(join(packDir, 'skills/signed-skill/SKILL.md'), '---\nname: signed-skill\ndescription: Signed skill example.\n---\n\nFollow steps.\n');

    const kp = generatePublisherKeyPair();
    addTrustedPublisherKey({ keyId: 'millsy-2026', publisher: 'millsydotdev', publicKeyPem: kp.publicKeyPem, home });
    assert.equal(listTrustedPublisherKeys(home).length, 1);

    signDirectory({ directory: packDir, privateKeyPem: kp.privateKeyPem, keyId: 'millsy-2026', publisher: 'millsydotdev' });
    const ok = verifyDirectorySignature(packDir, home);
    assert.equal(ok.present, true);
    assert.equal(ok.verified, true);
    assert.equal(ok.publisher, 'millsydotdev');

    // Pack preview reports verified signature cleanly.
    const preview = await previewOnlinePack(packDir, { home });
    assert.equal(preview.signature?.verified, true);
    assert.equal(preview.signature?.keyId, 'millsy-2026');

    // Tampering with any file immediately invalidates the signature!
    writeFileSync(join(packDir, 'skills/signed-skill/SKILL.md'), '---\nname: signed-skill\ndescription: Tampered!\n---\n\nEvil.\n');
    const tampered = verifyDirectorySignature(packDir, home);
    assert.equal(tampered.verified, false);
    assert.match(tampered.reason, /changed after signing/);

    assert.equal(removeTrustedPublisherKey('millsy-2026', home), true);
    assert.equal(listTrustedPublisherKeys(home).length, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(packDir, { recursive: true, force: true });
  }
});

test('Phase 6: staged in-place backup restore creates safety snapshot, restores verified state, and requires confirmation', () => {
  const home = tempDir('restore-home');
  const srcA = tempDir('restore-src-a');
  const srcB = tempDir('restore-src-b');
  try {
    mkdirSync(join(srcA, 'alpha'), { recursive: true });
    writeFileSync(join(srcA, 'alpha/SKILL.md'), '---\nname: alpha\ndescription: First skill.\n---\n\nAlpha body.\n');
    const impA = importSkills(scanSkills(srcA, [{ path: srcA, harness: 'fixture' }]), home).skills[0]!;
    trustSkill(impA.id, home);

    const backup = createLocalBackup(home);

    // Add a second skill after the backup.
    mkdirSync(join(srcB, 'beta'), { recursive: true });
    writeFileSync(join(srcB, 'beta/SKILL.md'), '---\nname: beta\ndescription: Second skill.\n---\n\nBeta body.\n');
    importSkills(scanSkills(srcB, [{ path: srcB, harness: 'fixture' }]), home);
    assert.equal(readRegistry(home).skills.length, 2);

    // Wrong confirmation ID fails closed.
    assert.throws(() => restoreLocalBackupInPlace(backup.id, { confirmBackupId: 'wrong-id', home }), /Confirmation backup ID mismatch/);

    // Confirmed staged in-place restore reverts to backup state & records a safety backup.
    const restored = restoreLocalBackupInPlace(backup.id, { confirmBackupId: backup.id, home });
    assert.equal(restored.id, backup.id);
    assert.ok(restored.safetyBackupId && restored.safetyBackupId !== backup.id);
    assert.equal(readRegistry(home).skills.length, 1);
    assert.equal(readRegistry(home).skills[0]?.name, 'alpha');
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(srcA, { recursive: true, force: true });
    rmSync(srcB, { recursive: true, force: true });
  }
});
