import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { installGitPreCommitHook, runCiGovernanceGate } from './ci_gate.js';
import { generateShellCompletion } from './completions.js';
import { addContext } from './context.js';
import { recordVerificationResult, saveCheckpoint } from './goals.js';
import { verifyLiveHarnesses } from './live_verify.js';
import { approveLspServer, closeLspPool, queryLspServer, registerLspServer } from './lsp.js';
import { approveProxyServer, callProxyTool, registerProxyServer } from './mcp_proxy.js';
import { listMemories } from './memory.js';
import { generatePendingMemoryProposals } from './memory_digest.js';
import { listPackCatalogs, registerSignedPackCatalog, removePackCatalog, searchPackCatalogs, signPackCatalog } from './pack_catalog.js';
import { resolveSkills } from './resolver.js';
import { listSecretBackends, resolveSecretReference } from './secrets.js';
import { addTrustedPublisherKey, generatePublisherKeyPair } from './signatures.js';
import { importSkills, scanSkills, trustSkill } from './skills.js';
import { buildTelemetrySummary } from './telemetry.js';
import { renderTuiSnapshot } from './tui.js';
import { encodePngRgba, listUiBaselines, renderVisualDiffPng, runUiQaCheck } from './ui_qa.js';
import { indexSkillVectors } from './vector_search.js';
import { startControlCenterServer } from './web_ui.js';
import { createWorkspaceGroup } from './workspaces.js';

const tempDir = (prefix: string): string => realpathSync(mkdtempSync(join(tmpdir(), `sm-p911-${prefix}-`)));

test('Phase 9: Windows Credential Manager keyring URI, ci-gate, pre-commit hook, completions, and Web UI Phase 8 panels work end-to-end', async () => {
  const home = tempDir('p9-home');
  const project = tempDir('p9-proj');
  try {
    // 1. Windows keyring URI resolution via pluggable exec
    let winCmd = '';
    const winSecret = resolveSecretReference('secret://keyring/harness-buddy/api', {
      platform: 'win32',
      exec: (cmd, args) => { winCmd = `${cmd} ${args[0]}`; return 'win-dpapi-secret'; }
    });
    assert.equal(winSecret, 'win-dpapi-secret');
    assert.match(winCmd, /^powershell\.exe -NoProfile$/);
    assert.equal(listSecretBackends('win32').find(b => b.provider === 'keyring')?.command, 'powershell.exe');

    // 2. Shell completions include Phase 5-11 commands
    const bashComp = generateShellCompletion('bash');
    assert.match(bashComp, /\bonboard\b/);
    assert.match(bashComp, /\bci-gate\b/);
    assert.match(bashComp, /\bverify-live\b/);
    assert.match(bashComp, /\btui\b/);

    // 3. ci-gate catches raw secrets & installs managed .git/hooks/pre-commit cleanly
    mkdirSync(join(project, '.git/hooks'), { recursive: true });
    writeFileSync(join(project, 'clean.txt'), 'hello world\n');
    const cleanGate = runCiGovernanceGate({ projectPath: project, home });
    assert.equal(cleanGate.passed, true);

    writeFileSync(join(project, 'leaked.ts'), 'const k = "sk-1234567890abcdefghijklmnop";\n');
    const badGate = runCiGovernanceGate({ projectPath: project, home });
    assert.equal(badGate.passed, false);
    assert.ok(badGate.failures.some(f => f.includes('secret-scan')));
    rmSync(join(project, 'leaked.ts'));

    const hookDry = installGitPreCommitHook(project, { strictLock: true, dryRun: true });
    assert.equal(hookDry.action, 'would-add');
    const hookAdd = installGitPreCommitHook(project, { strictLock: true });
    assert.equal(hookAdd.action, 'added');
    assert.match(readFileSync(hookAdd.path, 'utf8'), /harness-buddy companion ci-gate --strict-lock/);
    assert.equal(installGitPreCommitHook(project, { strictLock: true }).action, 'already-configured');

    // 4. Web UI Phase 8 endpoints: /api/workspaces, /api/security/meta, /api/policy, /api/guard/reset-loop, /api/replay
    createWorkspaceGroup({ name: 'core-ws', repos: [{ path: project, label: 'main-repo' }], home });
    const ui = await startControlCenterServer({ host: '127.0.0.1', port: 0, projectPath: project, home });
    try {
      const base = `http://127.0.0.1:${ui.port}`;
      const hdrs = { 'X-Companion-Token': ui.token, 'content-type': 'application/json' };
      const ws = await (await fetch(`${base}/api/workspaces`, { headers: hdrs })).json() as { workspaces: unknown[] };
      assert.equal(ws.workspaces.length, 1);

      const meta = await (await fetch(`${base}/api/security/meta`, { headers: hdrs })).json() as { secretBackends: unknown[] };
      assert.equal(meta.secretBackends.length, 4);

      const pol = await (await fetch(`${base}/api/policy`, { method: 'POST', headers: hdrs, body: JSON.stringify({ profile: 'strict' }) })).json() as { profile: string };
      assert.equal(pol.profile, 'strict');

      const reset = await (await fetch(`${base}/api/guard/reset-loop`, { method: 'POST', headers: hdrs, body: '{}' })).json() as { cleared: number };
      assert.equal(typeof reset.cleared, 'number');

      const rep = await (await fetch(`${base}/api/replay`, { headers: hdrs })).json() as { schemaVersion: number };
      assert.equal(rep.schemaVersion, 1);
    } finally {
      await ui.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test('Phase 10: auto-updated vectors fuse into resolveSkills, visual diff PNG is generated, downstream Streamable HTTP + rate caps work, and LSP supports code_actions/prepare_rename/push-cache', async () => {
  const home = tempDir('p10-home');
  const project = tempDir('p10-proj');
  const skillSrc = tempDir('p10-skills');
  const lspDir = tempDir('p10-lsp');
  try {
    // 1. Auto-incremental vector sync + resolveSkills fusion
    mkdirSync(join(skillSrc, 'graphql-schema'), { recursive: true });
    writeFileSync(join(skillSrc, 'graphql-schema/SKILL.md'), '---\nname: graphql-schema\ndescription: Design GraphQL resolvers and federations.\n---\n\nDesign schemas.\n');
    await indexSkillVectors({ provider: 'local-ngrams', home }); // enables vectors.sqlite
    const imp = importSkills(scanSkills(skillSrc, [{ path: skillSrc, harness: 'fixture' }]), home).skills[0]!;
    trustSkill(imp.id, home); // auto-syncs into vectors.sqlite!
    const resolved = resolveSkills('graphqll resolver federation', { home });
    assert.ok(resolved.skills.some(s => s.name === 'graphql-schema'));

    // 2. Visual diff highlight PNG generation + listUiBaselines
    const imgA = encodePngRgba(4, 4, new Uint8Array(4 * 4 * 4).fill(40));
    const imgBData = new Uint8Array(4 * 4 * 4).fill(40);
    imgBData[0] = 250; imgBData[1] = 250; imgBData[2] = 250; imgBData[3] = 255; // 1 pixel changed
    const imgB = encodePngRgba(4, 4, imgBData);
    const diffPng = renderVisualDiffPng(imgA, imgB);
    assert.ok(diffPng && diffPng.byteLength > 20);

    await runUiQaCheck({
      url: 'http://127.0.0.1:4173/home',
      projectPath: project,
      home,
      runner: async () => ({
        engine: 'custom', httpStatus: 200, title: 'Home', consoleErrors: [], failedRequests: [], a11yFindings: [],
        viewports: [{ name: 'desktop', width: 4, height: 4, horizontalOverflowPx: 0, screenshotPng: imgA }]
      })
    });
    const reg = await runUiQaCheck({
      url: 'http://127.0.0.1:4173/home',
      projectPath: project,
      maxDiffPct: 1,
      home,
      runner: async () => ({
        engine: 'custom', httpStatus: 200, title: 'Home', consoleErrors: [], failedRequests: [], a11yFindings: [],
        viewports: [{ name: 'desktop', width: 4, height: 4, horizontalOverflowPx: 0, screenshotPng: imgB }]
      })
    });
    assert.equal(reg.passed, false);
    assert.ok(reg.visualDiffs[0]?.diffImagePath?.endsWith('-diff.png'));
    const baselines = listUiBaselines(project, home);
    assert.ok(baselines.some(b => b.isDiff));

    // 3. Downstream Streamable HTTP SSE proxy + per-tool argument policy & rate cap
    let closedSseSessions = 0;
    const sseServer = createServer((req, res) => {
      if(req.method==='DELETE'){
        assert.equal(req.headers['mcp-session-id'],'sess-downstream-1');
        assert.equal(req.headers['mcp-protocol-version'],'2025-06-18');
        closedSseSessions++;
        res.writeHead(204);res.end();return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params?: Record<string, unknown> };
        if(msg.method==='notifications/initialized'){res.writeHead(202);res.end();return;}
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-downstream-1' });
        if (msg.method === 'initialize') {
          res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: {} } })}\n\n`);
        } else {
          res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { echoed: msg.params?.arguments ?? {} } })}\n\n`);
        }
      });
    });
    await new Promise<void>(r => sseServer.listen(0, '127.0.0.1', () => r()));
    const ssePort = (sseServer.address() as { port: number }).port;
    try {
      const proxyRec = registerProxyServer({
        name: 'sse-downstream',
        url: `http://127.0.0.1:${ssePort}/mcp`,
        allowedTools: ['query_db'],
        toolPolicies: {
          query_db: { mode: 'read-only', maxCallsPerMinute: 1, deniedArgPatterns: ['DROP\\s+TABLE'] }
        },
        home
      });
      approveProxyServer('sse-downstream', proxyRec.sha256, home);

      await assert.rejects(
        () => callProxyTool({ serverName: 'sse-downstream', toolName: 'query_db', arguments: { sql: 'DROP TABLE users' }, home }),
        /violated tool policy/
      );
      const okCall = await callProxyTool({ serverName: 'sse-downstream', toolName: 'query_db', arguments: { sql: 'SELECT 1' }, home });
      assert.equal(okCall.ok, true);
      assert.equal(closedSseSessions, 1);
      // 2nd call within 1 minute hits per-tool rate cap!
      await assert.rejects(
        () => callProxyTool({ serverName: 'sse-downstream', toolName: 'query_db', arguments: { sql: 'SELECT 2' }, home }),
        /Rate limit exceeded/
      );
      assert.equal(closedSseSessions, 1);
    } finally {
      await new Promise<void>(r => sseServer.close(() => r()));
    }

    // 4. LSP code_actions, prepare_rename, and warm push-diagnostics cache
    const mockLsp = join(lspDir, 'mock-lsp.mjs');
    writeFileSync(mockLsp, `
let buf = Buffer.alloc(0);
function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  process.stdout.write('Content-Length: ' + body.byteLength + '\\r\\n\\r\\n');
  process.stdout.write(body);
}
process.stdin.on('data', chunk => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const idx = buf.indexOf('\\r\\n\\r\\n');
    if (idx < 0) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, idx).toString('ascii'));
    if (!m) break;
    const len = Number(m[1]);
    if (buf.byteLength < idx + 4 + len) break;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString('utf8'));
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } });
    else if (msg.method === 'textDocument/didOpen') {
      send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: msg.params.textDocument.uri, diagnostics: [{ severity: 1, message: 'Mock type error', range: { start: { line: 0, character: 0 } } }] } });
    } else if (msg.method === 'textDocument/codeAction') {
      send({ jsonrpc: '2.0', id: msg.id, result: [{ title: 'Fix unused variable', kind: 'quickfix', isPreferred: true }] });
    } else if (msg.method === 'textDocument/prepareRename') {
      send({ jsonrpc: '2.0', id: msg.id, result: { placeholder: 'mySymbol', range: { start: { line: 0, character: 6 }, end: { line: 0, character: 14 } } } });
    }
  }
});
`);
    writeFileSync(join(project, 'demo.ts'), 'const mySymbol = 1;\n');
    const lspRec = registerLspServer({
      name: 'mock-actions-lsp',
      command: process.execPath,
      args: [mockLsp],
      extensions: ['.ts'],
      home
    });
    approveLspServer('mock-actions-lsp', lspRec.sha256, home);

    const actions = await queryLspServer({ serverName: 'mock-actions-lsp', projectPath: project, filePath: 'demo.ts', operation: 'code_actions', line: 0, character: 6, persistent: true, home });
    assert.equal((actions.result as { title: string }[])[0]?.title, 'Fix unused variable');

    const rename = await queryLspServer({ serverName: 'mock-actions-lsp', projectPath: project, filePath: 'demo.ts', operation: 'prepare_rename', line: 0, character: 6, persistent: true, home });
    assert.equal((rename.result as { placeholder: string }).placeholder, 'mySymbol');

    // Warm session already cached push diagnostics from didOpen -> instant return!
    const diags = await queryLspServer({ serverName: 'mock-actions-lsp', projectPath: project, filePath: 'demo.ts', operation: 'diagnostics', persistent: true, home });
    assert.equal(diags.warmReused, true);
    assert.equal(diags.diagnosticsCount, 1);
    await closeLspPool();
  } finally {
    await closeLspPool();
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
    rmSync(skillSrc, { recursive: true, force: true });
    rmSync(lspDir, { recursive: true, force: true });
  }
});

test('Phase 11: real harness cost telemetry, signed pack catalogs, pending memory digest, ANSI TUI snapshot, and live MCP smoke verifier work end-to-end', () => {
  const home = tempDir('p11-home');
  const fakeUserHome = tempDir('p11-user');
  const project = tempDir('p11-proj');
  const catDir = tempDir('p11-cat');
  try {
    // 1. Real harness token & dollar-cost telemetry from Claude JSONL logs
    mkdirSync(join(fakeUserHome, '.claude/projects/demo-proj'), { recursive: true });
    writeFileSync(
      join(fakeUserHome, '.claude/projects/demo-proj/session-1.jsonl'),
      `${JSON.stringify({ message: { model: 'claude-sonnet-4-5', usage: { input_tokens: 100_000, output_tokens: 10_000, cache_read_input_tokens: 50_000 } } })}\n`
    );
    const tel = buildTelemetrySummary({ projectPath: project, homeDir: fakeUserHome, home });
    assert.equal(tel.harnessUsage.filesScanned, 1);
    assert.equal(tel.harnessUsage.totalInputTokens, 100_000);
    assert.equal(tel.harnessUsage.totalOutputTokens, 10_000);
    assert.ok(tel.harnessUsage.estimatedCostUsd > 0);

    // 2. Signed pack catalog (Ed25519 verified) + pack search
    const kp = generatePublisherKeyPair();
    addTrustedPublisherKey({ keyId: 'team-cat-key', publisher: 'millsydotdev', publicKeyPem: kp.publicKeyPem, home });
    const signedDoc = signPackCatalog({
      catalogId: 'team-packs',
      name: 'Team Verified Packs',
      keyId: 'team-cat-key',
      publisher: 'millsydotdev',
      entries: [
        { name: 'postgres-toolkit', description: 'PostgreSQL indexing skills and MCP config', source: 'https://example.test/pg.tgz', kinds: ['skill', 'mcp'], tags: ['database', 'sql'] }
      ],
      privateKeyPem: kp.privateKeyPem
    });
    const catPath = join(catDir, 'catalog.json');
    writeFileSync(catPath, JSON.stringify(signedDoc, null, 2));
    registerSignedPackCatalog(catPath, home);
    assert.equal(listPackCatalogs(home).length, 1);
    const hits = searchPackCatalogs('postgres', { tag: 'database', home });
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.publisher, 'millsydotdev');
    assert.equal(removePackCatalog('team-packs', home), true);

    // 3. Automatic pending memory digest (requires human approval)
    recordVerificationResult({ projectPath: project, checkName: 'tests', command: 'npm test', passed: true, harness: 'claude', home });
    saveCheckpoint({ projectPath: project, sourceHarness: 'claude', summary: 'Finished API layer', nextAction: 'Add E2E tests', home });
    addContext({ scope: 'project', projectPath: project, kind: 'architecture', title: 'Error Format', body: 'Always return RFC 7807 JSON errors.', pinned: true, home });

    const digestPreview = generatePendingMemoryProposals({ projectPath: project, apply: false, home });
    assert.equal(digestPreview.applied, false);
    assert.equal(digestPreview.requiresHumanApproval, true);
    assert.ok(digestPreview.draftCount >= 3);

    const digestApplied = generatePendingMemoryProposals({ projectPath: project, apply: true, home });
    assert.equal(digestApplied.applied, true);
    assert.ok(digestApplied.proposals.every(p => Boolean(p.createdId)));
    // Proposals remain PENDING (not approved) until human approval!
    assert.equal(listMemories({ scope: 'project', projectPath: project, home }).length, 0);

    // 4. Zero-dependency ANSI TUI snapshot across all 4 tabs
    for (const tab of [1, 2, 3, 4] as const) {
      const snap = renderTuiSnapshot({ tab, projectPath: project, width: 80, noColor: true, home });
      assert.match(snap, /Harness Buddy Companion TUI/);
      assert.doesNotMatch(snap, /\u001b/);
    }

    // 5. Sandboxed live MCP smoke verifier
    const live = verifyLiveHarnesses({ harnesses: ['claude'], home });
    assert.equal(live.mcpProbe.ok, true);
    assert.ok(live.mcpProbe.toolCount >= 40);
    assert.equal(live.harnesses[0]?.mcpHandshakeOk, false);
    assert.equal(live.harnesses[0]?.hostHandshake, 'not-observed');
    assert.notEqual(live.harnesses[0]?.status, 'verified-live');
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(fakeUserHome, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
    rmSync(catDir, { recursive: true, force: true });
  }
});
