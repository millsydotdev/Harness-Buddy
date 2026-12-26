import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { addContext, listContext } from './context.js';
import { registerLspPreset } from './lsp.js';
import { startMcpHttpServer } from './mcp_http.js';
import { registerProxyServer } from './mcp_proxy.js';
import { restoreEncryptedStateFromSync, stageEncryptedStateForSync } from './remote.js';
import { importSkills, scanSkills } from './skills.js';
import { registerTool } from './tool_runner.js';
import { comparePngBuffers, decodePngRgba, runUiQaCheck } from './ui_qa.js';
import { startControlCenterServer } from './web_ui.js';

const tempDir = (prefix: string): string => realpathSync(mkdtempSync(join(tmpdir(), `sm-p7-${prefix}-`)));

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.byteLength, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeSolidPng(width: number, height: number, rgba: [number, number, number, number]): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) {
    const rowOff = y * (width * 4 + 1);
    raw[rowOff] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const p = rowOff + 1 + x * 4;
      raw[p] = rgba[0]; raw[p + 1] = rgba[1]; raw[p + 2] = rgba[2]; raw[p + 3] = rgba[3];
    }
  }
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}

test('PNG decoder bounds actual zlib output to the exact declared raster rows', () => {
  const png = (width: number, height: number, raw: Buffer) => {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    return Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))
    ]);
  };
  const exact = png(1, 1, Buffer.from([0, 1, 2, 3, 255]));
  assert.deepEqual(Array.from(decodePngRgba(exact)!.rgba), [1, 2, 3, 255]);
  // Valid CRC/deflate streams but their actual row lengths disagree with IHDR.
  assert.equal(decodePngRgba(png(1, 1, Buffer.alloc(4))), null);
  assert.equal(decodePngRgba(png(1, 1, Buffer.alloc(6))), null);
  const expansion = png(1, 1, Buffer.alloc(512 * 1024));
  assert.ok(expansion.length < 2048);
  assert.equal(decodePngRgba(expansion), null);
  assert.equal(decodePngRgba(png(32769, 1, Buffer.alloc(1))), null);
  assert.equal(decodePngRgba(png(5001, 5000, Buffer.alloc(1))), null);
});

test('Phase 7: pure-Node PNG visual screenshot diffing creates baselines, detects regressions, and supports baseline updates', async () => {
  const home = tempDir('ui-diff-home');
  const project = tempDir('ui-diff-proj');
  try {
    const blue = makeSolidPng(4, 4, [20, 80, 200, 255]);
    const red = makeSolidPng(4, 4, [220, 30, 30, 255]);
    const dec = decodePngRgba(blue);
    assert.equal(dec?.width, 4);
    assert.equal(dec?.height, 4);
    assert.equal(comparePngBuffers(blue, blue).diffPct, 0);
    assert.equal(comparePngBuffers(blue, red).diffPct, 100);

    // 1st run creates baseline cleanly.
    const first = await runUiQaCheck({
      url: 'http://127.0.0.1:4173/dashboard',
      projectPath: project,
      home,
      runner: async () => ({
        engine: 'custom', httpStatus: 200, title: 'App',
        consoleErrors: [], failedRequests: [], a11yFindings: [],
        viewports: [{ name: 'desktop', width: 1280, height: 800, horizontalOverflowPx: 0, screenshotPng: blue }]
      })
    });
    assert.equal(first.passed, true);
    assert.equal(first.visualDiffs[0]?.status, 'baseline-created');

    // 2nd run with identical screenshot matches.
    const match = await runUiQaCheck({
      url: 'http://127.0.0.1:4173/dashboard',
      projectPath: project,
      home,
      runner: async () => ({
        engine: 'custom', httpStatus: 200, title: 'App',
        consoleErrors: [], failedRequests: [], a11yFindings: [],
        viewports: [{ name: 'desktop', width: 1280, height: 800, horizontalOverflowPx: 0, screenshotPng: blue }]
      })
    });
    assert.equal(match.passed, true);
    assert.equal(match.visualDiffs[0]?.status, 'matched');
    assert.equal(match.visualDiffs[0]?.diffPct, 0);

    // 3rd run with shifted pixels fails visual regression gate.
    const reg = await runUiQaCheck({
      url: 'http://127.0.0.1:4173/dashboard',
      projectPath: project,
      maxDiffPct: 1,
      home,
      runner: async () => ({
        engine: 'custom', httpStatus: 200, title: 'App',
        consoleErrors: [], failedRequests: [], a11yFindings: [],
        viewports: [{ name: 'desktop', width: 1280, height: 800, horizontalOverflowPx: 0, screenshotPng: red }]
      })
    });
    assert.equal(reg.passed, false);
    assert.equal(reg.visualRegressionCount, 1);
    assert.equal(reg.visualDiffs[0]?.status, 'regression');

    // Updating baseline passes cleanly.
    const upd = await runUiQaCheck({
      url: 'http://127.0.0.1:4173/dashboard',
      projectPath: project,
      updateBaselines: true,
      home,
      runner: async () => ({
        engine: 'custom', httpStatus: 200, title: 'App',
        consoleErrors: [], failedRequests: [], a11yFindings: [],
        viewports: [{ name: 'desktop', width: 1280, height: 800, horizontalOverflowPx: 0, screenshotPng: red }]
      })
    });
    assert.equal(upd.passed, true);
    assert.equal(upd.visualDiffs[0]?.status, 'baseline-updated');
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test('Phase 7: encrypted Companion state stages into and restores from private sync repo directory', () => {
  const homeA = tempDir('sync-home-a');
  const homeB = tempDir('sync-home-b');
  const repoRoot = tempDir('sync-repo');
  try {
    addContext({ scope: 'global', kind: 'architecture', title: 'Sync Architecture', body: 'Use strict TypeScript.', home: homeA });
    const staged = stageEncryptedStateForSync(repoRoot, 'correct-horse-battery-staple', homeA);
    assert.equal(staged.relativePath, 'library/companion-state.enc.json');
    assert.ok(existsSync(join(repoRoot, staged.relativePath)));

    const restored = restoreEncryptedStateFromSync(repoRoot, 'correct-horse-battery-staple', homeB);
    assert.equal(restored.restored, true);
    assert.equal(listContext({ scope: 'global', home: homeB }).some(c => c.title === 'Sync Architecture'), true);
  } finally {
    rmSync(homeA, { recursive: true, force: true });
    rmSync(homeB, { recursive: true, force: true });
    rmSync(repoRoot, { recursive: true, force: true });
  }
});

test('Phase 7: Streamable HTTP MCP issues Mcp-Session-Id, streams SSE events on GET /mcp, and closes on DELETE /mcp', async () => {
  const home = tempDir('http-sse-home');
  const srv = await startMcpHttpServer({ host: '127.0.0.1', port: 0, home });
  try {
    // 1. Initialize issues Mcp-Session-Id header.
    const initRes = await fetch(srv.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${srv.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    });
    assert.equal(initRes.status, 200);
    const sessionId = initRes.headers.get('mcp-session-id');
    assert.ok(sessionId && sessionId.length >= 16);

    const protocol='2025-06-18';
    const ready=await fetch(srv.url,{method:'POST',headers:{authorization:`Bearer ${srv.token}`,'mcp-session-id':sessionId,'mcp-protocol-version':protocol,'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})});assert.equal(ready.status,202);
    // 2. Open GET /mcp SSE stream bound to session and receive ready + notification event.
    const controller = new AbortController();
    const sseRes = await fetch(srv.url, {
      method: 'GET',
      headers: { authorization: `Bearer ${srv.token}`, 'mcp-session-id': sessionId, 'mcp-protocol-version':protocol },
      signal: controller.signal
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = sseRes.body!.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    assert.match(firstChunk, /event: ready/);

    const sentCount = srv.broadcastNotification(sessionId, 'custom_ping', { ok: true });
    assert.equal(sentCount, 1);
    const secondChunk = new TextDecoder().decode((await reader.read()).value);
    assert.match(secondChunk, /event: custom_ping/);
    controller.abort();

    // 3. DELETE /mcp tears down the session cleanly.
    const delRes = await fetch(srv.url, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${srv.token}`, 'mcp-session-id': sessionId }
    });
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json() as { closed: boolean };
    assert.equal(delJson.closed, true);

    // Subsequent POST using closed session returns 404.
    const staleRes = await fetch(srv.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${srv.token}`, 'mcp-session-id': sessionId, 'mcp-protocol-version':protocol, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    });
    assert.equal(staleRes.status, 404);
  } finally {
    await srv.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('Phase 7: interactive Web Control Center supports SSE, pack preview/install, LSP/proxy/tool approvals, goal/task editors, and package diff', async () => {
  const home = tempDir('webui-home');
  const project = tempDir('webui-proj');
  const packDir = tempDir('webui-pack');
  const skillDirA = tempDir('webui-skill-a');
  const skillDirB = tempDir('webui-skill-b');
  try {
    mkdirSync(join(packDir, 'skills/pack-demo'), { recursive: true });
    writeFileSync(join(packDir, 'skills/pack-demo/SKILL.md'), '---\nname: pack-demo\ndescription: Pack demo.\n---\n\nDemo instructions.\n');
    mkdirSync(join(skillDirA, 'demo-diff'), { recursive: true });
    writeFileSync(join(skillDirA, 'demo-diff/SKILL.md'), '---\nname: demo-diff\ndescription: Version 1.\n---\n\nLine one.\n');
    mkdirSync(join(skillDirB, 'demo-diff'), { recursive: true });
    writeFileSync(join(skillDirB, 'demo-diff/SKILL.md'), '---\nname: demo-diff\ndescription: Version 2.\n---\n\nLine one.\nLine two.\n');
    const s1 = importSkills(scanSkills(skillDirA, [{ path: skillDirA, harness: 'fixture' }]), home).skills[0]!;
    const s2 = importSkills(scanSkills(skillDirB, [{ path: skillDirB, harness: 'fixture' }]), home).skills.find(s => s.id !== s1.id)!;

    const lspRec = registerLspPreset('typescript', home);
    const proxyRec = registerProxyServer({ name: 'demo-proxy', command: process.execPath, args: ['-v'], home });
    const toolRec = registerTool({ name: 'node-ver', command: process.execPath, baseArgs: ['-v'], home });

    const ui = await startControlCenterServer({ host: '127.0.0.1', port: 0, projectPath: project, home });
    try {
      const base = `http://127.0.0.1:${ui.port}`;
      const hdrs = { 'X-Companion-Token': ui.token, 'content-type': 'application/json' };

      // HTML loads cleanly with theme toggle and zero em dashes.
      const htmlRes = await fetch(ui.url);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.doesNotMatch(html, /—/);

      // SSE stream connects cleanly.
      const ac = new AbortController();
      const evRes = await fetch(`${base}/api/events?token=${ui.token}`, { signal: ac.signal });
      assert.equal(evRes.status, 200);
      const evChunk = new TextDecoder().decode((await evRes.body!.getReader().read()).value);
      assert.match(evChunk, /event: ready/);
      ac.abort();

      // Pack preview + install works via UI API.
      const prevRes = await fetch(`${base}/api/packs/preview`, { method: 'POST', headers: hdrs, body: JSON.stringify({ source: packDir }) });
      assert.equal(prevRes.status, 200);
      const preview = await prevRes.json() as { packDigest: string };
      const instRes = await fetch(`${base}/api/packs/install`, { method: 'POST', headers: hdrs, body: JSON.stringify({ source: packDir, expectedDigest: preview.packDigest }) });
      assert.equal(instRes.status, 200);

      // Digest-bound approvals for LSP, MCP Proxy, and CLI Tool work.
      assert.equal((await fetch(`${base}/api/lsp/approve`, { method: 'POST', headers: hdrs, body: JSON.stringify({ name: lspRec.name, sha256: lspRec.sha256 }) })).status, 200);
      assert.equal((await fetch(`${base}/api/proxy/approve`, { method: 'POST', headers: hdrs, body: JSON.stringify({ name: proxyRec.name, sha256: proxyRec.sha256 }) })).status, 200);
      assert.equal((await fetch(`${base}/api/tools/approve`, { method: 'POST', headers: hdrs, body: JSON.stringify({ name: toolRec.name, sha256: toolRec.sha256 }) })).status, 200);

      // Goal + Task editors work.
      const goalRes = await fetch(`${base}/api/goals`, { method: 'POST', headers: hdrs, body: JSON.stringify({ title: 'Ship Phase 7', requiredChecks: ['tests'] }) });
      assert.equal(goalRes.status, 200);
      const goal = await goalRes.json() as { id: string };
      assert.equal((await fetch(`${base}/api/goals/status`, { method: 'POST', headers: hdrs, body: JSON.stringify({ id: goal.id, status: 'completed' }) })).status, 200);

      const taskRes = await fetch(`${base}/api/tasks`, { method: 'POST', headers: hdrs, body: JSON.stringify({ title: 'Verify Web UI' }) });
      assert.equal(taskRes.status, 200);
      const task = await taskRes.json() as { id: string };
      assert.equal((await fetch(`${base}/api/tasks/status`, { method: 'POST', headers: hdrs, body: JSON.stringify({ id: task.id, status: 'done' }) })).status, 200);

      // Visual package diff API works.
      const diffRes = await fetch(`${base}/api/diff?old=${encodeURIComponent(s1.id)}&new=${encodeURIComponent(s2.id)}`, { headers: hdrs });
      assert.equal(diffRes.status, 200);
      const diff = await diffRes.json() as { files: unknown[] };
      assert.ok(diff.files.length >= 1);
    } finally {
      await ui.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
    rmSync(packDir, { recursive: true, force: true });
    rmSync(skillDirA, { recursive: true, force: true });
    rmSync(skillDirB, { recursive: true, force: true });
  }
});
