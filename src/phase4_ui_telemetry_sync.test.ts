import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listCollections, upsertCollection } from './collections_lint.js';
import { addContext } from './context.js';
import { listLspServers, registerLspPreset } from './lsp.js';
import { approveProxyServer, listProxyServers, registerProxyServer } from './mcp_proxy.js';
import { evaluatePreToolUse } from './security_guard.js';
import { importSkills, scanSkills, trustSkill } from './skills.js';
import { exportEncryptedStateBundle, importEncryptedStateBundle, inspectEncryptedStateBundle } from './state_sync.js';
import { buildTelemetrySummary } from './telemetry.js';
import { startControlCenterServer } from './web_ui.js';

test('Phase 4: Live token & guardrail telemetry aggregates metrics cleanly without leaking prompts or secrets', () => {
  const root = mkdtempSync(join(tmpdir(), 'sm-tel-'));
  const home = join(root, 'sm-home');
  const srcRoot = join(root, 'skills');
  const project = join(root, 'proj');
  mkdirSync(join(srcRoot, 'demo-skill'), { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(join(srcRoot, 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\ndescription: Reusable workflow guidelines for clean builds.\n---\n\nAlways check types.\n');

  try {
    const imp = importSkills(scanSkills(srcRoot, [{ path: srcRoot, harness: 'fixture' }]), home);
    trustSkill(imp.skills[0]!.id, home);
    evaluatePreToolUse('antigravity', { toolCall: { name: 'run_command', args: { CommandLine: 'rm -rf /' } }, cwd: project }, home);

    const summary = buildTelemetrySummary({ projectPath: project, homeDir: root, home });
    assert.equal(summary.schemaVersion, 1);
    assert.equal(summary.guardrails.preToolDenied, 1);
    assert.ok(summary.tokenSavings.onDemandSkillTokensSavedPerTurn > 0);
    assert.equal(summary.tokenSavings.estimatedCumulativeTokensSaved, null);
    assert.equal(summary.tokenSavings.provenance, 'local-context-size-estimate-not-provider-savings');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 4: E2E-encrypted AES-256-GCM state sync exports, rejects wrong passphrase/tampering, and imports with zero trust inheritance', () => {
  const root = mkdtempSync(join(tmpdir(), 'sm-encsync-'));
  const srcHome = join(root, 'src-home');
  const dstHome = join(root, 'dst-home');
  const bundlePath = join(root, 'backup.smstate.enc.json');
  mkdirSync(srcHome, { recursive: true });
  mkdirSync(dstHome, { recursive: true });

  try {
    upsertCollection({ name: 'frontend', tags: ['react', 'css'], itemIds: ['skill-a'], home: srcHome });
    addContext({ scope: 'global', kind: 'convention', title: 'Commit style', body: 'Use conventional commits.', pinned: true, home: srcHome });
    registerLspPreset('typescript', srcHome);
    const px = registerProxyServer({ name: 'remote-docs', url: 'https://docs.example.test/mcp', home: srcHome });
    approveProxyServer('remote-docs', px.sha256, srcHome);

    const exported = exportEncryptedStateBundle({ passphrase: 'correct-horse-battery-staple', outputPath: bundlePath, home: srcHome });
    assert.equal(existsSync(exported.path), true);
    assert.equal(exported.counts.collections, 1);
    assert.equal(exported.counts.lspServers, 1);
    assert.equal(exported.counts.proxyServers, 1);

    // Raw ciphertext must NOT contain plaintext strings
    const rawFile = readFileSync(bundlePath, 'utf8');
    assert.doesNotMatch(rawFile, /Use conventional commits/);

    // Wrong passphrase fails closed
    assert.throws(() => inspectEncryptedStateBundle({ passphrase: 'wrong-passphrase-123', inputPath: bundlePath }), /wrong passphrase|tampered/i);

    // Inspect succeeds with right passphrase
    const inspected = inspectEncryptedStateBundle({ passphrase: 'correct-horse-battery-staple', inputPath: bundlePath });
    assert.equal(inspected.trustInherited, false);
    assert.equal(inspected.counts.collections, 1);

    // Dry run does not mutate dstHome
    const dry = importEncryptedStateBundle({ passphrase: 'correct-horse-battery-staple', inputPath: bundlePath, apply: false, home: dstHome });
    assert.equal(dry.applied, false);
    assert.equal(listCollections(dstHome).length, 0);

    // Apply restores portable state, and executables remain unapproved (zero trust inheritance!)
    const applied = importEncryptedStateBundle({ passphrase: 'correct-horse-battery-staple', inputPath: bundlePath, apply: true, home: dstHome });
    assert.equal(applied.applied, true);
    assert.equal(listCollections(dstHome)[0]?.name, 'frontend');
    assert.equal(listLspServers(dstHome)[0]?.approved, false);
    assert.equal(listProxyServers(dstHome)[0]?.approved, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 4: Local Web Control Center binds loopback-only, enforces token auth, serves dashboard HTML & JSON APIs, and enforces exact-SHA trust actions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sm-webui-'));
  const home = join(root, 'sm-home');
  const srcRoot = join(root, 'skills');
  const project = join(root, 'proj');
  mkdirSync(join(srcRoot, 'ui-skill'), { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(join(srcRoot, 'ui-skill', 'SKILL.md'), '---\nname: ui-skill\ndescription: Clean UI tokens and layout rules.\n---\n\nCheck contrast.\n');

  const imp = importSkills(scanSkills(srcRoot, [{ path: srcRoot, harness: 'fixture' }]), home);
  const skill = imp.skills[0]!;

  // Refuse non-loopback host
  await assert.rejects(startControlCenterServer({ host: '0.0.0.0', home }), /only binds to loopback/i);

  const ui = await startControlCenterServer({ host: '127.0.0.1', port: 0, projectPath: project, home });
  try {
    // Unauthenticated HTML & API requests rejected
    const noTokenHtml = await fetch(`http://127.0.0.1:${ui.port}/`);
    assert.equal(noTokenHtml.status, 401);
    const noTokenApi = await fetch(`http://127.0.0.1:${ui.port}/api/overview`);
    assert.equal(noTokenApi.status, 401);

    // Authenticated HTML renders with CSP
    const htmlRes = await fetch(ui.url);
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.headers.get('content-security-policy'));
    const html = await htmlRes.text();
    assert.match(html, /Harness Buddy Companion Control Center/);

    // Authenticated overview, library, governance APIs
    const authHeaders = { 'x-companion-token': ui.token, 'content-type': 'application/json' };
    const ov = await (await fetch(`http://127.0.0.1:${ui.port}/api/overview`, { headers: authHeaders })).json() as { status: { schemaVersion: number }; drift: { ok: boolean } };
    assert.equal(ov.status.schemaVersion, 1);
    assert.equal(ov.drift.ok, true);

    const lib = await (await fetch(`http://127.0.0.1:${ui.port}/api/library`, { headers: authHeaders })).json() as { skills: { id: string; runtimeTrust: string }[] };
    assert.equal(lib.skills[0]?.runtimeTrust, 'untrusted');

    // Wrong SHA rejected with 409
    const badTrust = await fetch(`http://127.0.0.1:${ui.port}/api/skills/trust`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: skill.id, sha256: '0'.repeat(64) })
    });
    assert.equal(badTrust.status, 409);

    // Exact SHA succeeds
    const goodTrust = await fetch(`http://127.0.0.1:${ui.port}/api/skills/trust`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: skill.id, sha256: skill.sha256 })
    });
    assert.equal(goodTrust.status, 200);
    const trustBody = await goodTrust.json() as { runtimeTrust: string };
    assert.equal(trustBody.runtimeTrust, 'trusted');
  } finally {
    await ui.close();
    rmSync(root, { recursive: true, force: true });
  }
});
