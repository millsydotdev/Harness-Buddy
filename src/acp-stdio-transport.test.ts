import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runAcpStdioProbe } from './acp-stdio-transport.js';

const transportUrl = pathToFileURL(fileURLToPath(new URL('./acp-stdio-transport.js', import.meta.url))).href;
const childScript = `import(process.argv[1]).then(async ({runAcpStdioProbe}) => {
  const mode = process.argv[2];
  let cleanupStage = 0;
  let cancelCalls = 0;
  let cancelFinished = false;
  let closeBeforeCancel = false;
  let closeCalls = 0;
  let validateCalls = 0;
  const sessionBackend = mode === 'synthetic' || mode === 'cancel' || mode === 'cleanup' || mode === 'create-fail' || mode === 'eof-prompt' || mode === 'snapshot' || mode === 'expire' || mode === 'revoke' || mode === 'revoke-create' || mode === 'false-validation' || mode === 'cancel-eof' || mode === 'cancel-eof-slow' || mode === 'cancel-eof-sync-throw' || mode === 'retired-reuse' ? {
    negotiate: async () => ({ kind: 'explicit-project-session-admission', ownerId: 'fixture-owner', projectId: 'fixture-project', canonicalCwd: '/tmp/project', consentReceiptId: 'fixture-consent', expiresAt: Date.now() + 60000, capabilities: { sessionNew: true, prompt: true, cancel: true } }),
    validateAdmission: async () => { validateCalls++; if (mode === 'false-validation') return 'false'; if (mode === 'revoke-create' || mode === 'retired-reuse') return validateCalls !== 2; return mode !== 'revoke' || validateCalls < 3; },
    createSession: async ({projectId}) => mode === 'create-fail' ? Promise.reject(new Error('synthetic failure')) : ({ backendSessionId: 'backend-session', projectId }),
    prompt: async ({signal}) => new Promise((resolve, reject) => {
      if (mode !== 'cancel' && mode !== 'eof-prompt' && mode !== 'cancel-eof' && mode !== 'cancel-eof-slow' && mode !== 'cancel-eof-sync-throw') return resolve({ stopReason: 'end_turn', userVisibleMessage: 'synthetic result' });
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }),
    cancel: () => {
      cancelCalls++;
      if (mode === 'cancel-eof-sync-throw') throw new Error('fixture synchronous cancel failure');
      if (mode === 'eof-prompt') cleanupStage = 1;
      const delay = mode === 'cancel-eof-slow' ? 1100 : mode === 'cancel' || mode === 'cancel-eof' ? 15 : 0;
      if (!delay) { cancelFinished = true; return Promise.resolve(true); }
      return new Promise(resolve => setTimeout(() => { cancelFinished = true; resolve(true); }, delay));
    },
    closeSession: async () => { closeCalls++; if (mode === 'cleanup') process.exitCode = 7; if (mode === 'eof-prompt') process.exitCode = cleanupStage === 1 ? 0 : 8; if (mode === 'cancel' || mode === 'cancel-eof') process.exitCode = cancelCalls === 1 && cancelFinished ? 0 : 9; if (mode === 'cancel-eof-sync-throw') process.exitCode = cancelCalls === 1 ? 0 : 9; if (mode === 'cancel-eof-slow' && !cancelFinished) closeBeforeCancel = true; if (mode === 'revoke-create' || mode === 'retired-reuse') process.exitCode = closeCalls === 1 ? 0 : 8; },
  } : undefined;
  await runAcpStdioProbe(process.stdin, process.stdout, sessionBackend ? {sessionBackend} : {});
  if (mode === 'cancel-eof-slow') process.exitCode = closeCalls === 1 && cancelCalls === 1 && cancelFinished && !closeBeforeCancel ? 0 : 9;
}).catch(() => { process.exitCode = 1; });`;
const line = (value: unknown) => `${JSON.stringify(value)}\n`;

async function runChild(input: string | Buffer, mode?: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, transportUrl, ...(mode ? [mode] : [])], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test' },
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on('data', value => stdout.push(Buffer.from(value)));
  child.stderr.on('data', value => stderr.push(Buffer.from(value)));
  child.stdin.end(input);
  const [code] = await once(child, 'close') as [number | null, NodeJS.Signals | null];
  return { code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') };
}


async function runInteractiveChild(mode: string, script: (send: (frame: unknown) => void, next: () => Promise<Record<string, unknown>>) => Promise<void>): Promise<{ code: number | null; rows: Record<string, unknown>[]; stderr: string }> {
  const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, transportUrl, mode], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test' },
  });
  const rows: Record<string, unknown>[] = [];
  const stderr: Buffer[] = [];
  let buffer = '';
  const waiters: Array<(row: Record<string, unknown>) => void> = [];
  const queued: Record<string, unknown>[] = [];
  child.stdout.on('data', value => {
    buffer += Buffer.from(value).toString('utf8');
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const row = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>;
      buffer = buffer.slice(newline + 1);
      rows.push(row);
      const resolve = waiters.shift();
      if (resolve) resolve(row); else queued.push(row);
    }
  });
  child.stderr.on('data', value => stderr.push(Buffer.from(value)));
  const send = (frame: unknown): void => { child.stdin.write(line(frame)); };
  const next = (): Promise<Record<string, unknown>> => queued.length ? Promise.resolve(queued.shift()!) : new Promise(resolve => waiters.push(resolve));
  await script(send, next);
  child.stdin.end();
  const [code] = await once(child, 'close') as [number | null, NodeJS.Signals | null];
  return { code, rows, stderr: Buffer.concat(stderr).toString('utf8') };
}

test('stdio child negotiates only v1 framing and returns explicit errors for unavailable session/tool/MCP methods', async () => {
  const result = await runChild([
    line({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } }),
    line({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } }),
    line({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 's', prompt: [{ type: 'text', text: 'fixture' }] } }),
    line({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }),
    line({ jsonrpc: '2.0', id: 5, method: 'mcp/proxy/call', params: {} }),
    line({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's' } }),
    line({ jsonrpc: '2.0', method: '_custom', params: { fixture: true } }),
    line({ jsonrpc: '2.0', id: 6, method: 'session/new', params: { cwd: '/tmp/project' } }),
    line({ jsonrpc: '2.0', id: 7, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [], configOptions: [{ configId: 'mode', value: 'a' }, { configId: 'mode', value: 'b' }] } }),
  ].join(''));
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  const rows = result.stdout.trimEnd().split('\n').map(item => JSON.parse(item) as Record<string, unknown>);
  assert.equal(rows.length, 7);
  assert.deepEqual(rows[0], {
    jsonrpc: '2.0', id: 1,
    result: {
      protocolVersion: 1,
      agentCapabilities: { loadSession: false, promptCapabilities: { image: false, audio: false, embeddedContext: false }, mcpCapabilities: { http: false, sse: false }, sessionCapabilities: {}, auth: {} },
      authMethods: [], agentInfo: { name: 'harness-buddy-acp-probe', version: '0.0.0' },
    },
  });
  for (let i = 1; i < rows.length; i++) {
    if (i >= 5) assert.deepEqual(rows[i]?.error, { code: -32602, message: 'Invalid params' });
    else if (i === 1 || i === 2) assert.deepEqual(rows[i]?.error, { code: -32601, message: 'Session backend unavailable' });
    else assert.deepEqual(rows[i]?.error, { code: -32601, message: 'Method not found' });
  }
});

test('stdio child answers a newer client protocol version with its pinned v1 version and no extra capabilities', async () => {
  const result = await runChild(line({ jsonrpc: '2.0', id: 'newer-client', method: 'initialize', params: { protocolVersion: 2, clientCapabilities: {} } }));
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  const [response] = result.stdout.trimEnd().split('\n').map(item => JSON.parse(item) as { result?: Record<string, unknown> });
  assert.equal(response?.result?.protocolVersion, 1);
  assert.deepEqual(response?.result?.agentCapabilities, {
    loadSession: false,
    promptCapabilities: { image: false, audio: false, embeddedContext: false },
    mcpCapabilities: { http: false, sse: false },
    sessionCapabilities: {},
    auth: {},
  });
});

test('stdio child bounds oversized frames, separates parse errors from invalid requests, and retires cleanly at EOF', async () => {
  const result = await runChild([
    `${'x'.repeat(64 * 1024 + 1)}\n`,
    '{broken}\n',
    '{"jsonrpc":"2.0","id":7,"method":"unknown","params":{},"extra":true}\n',
    line({ jsonrpc: '2.0', id: 10, method: 'initialize', params: { protocolVersion: 1.5 } }),
    line({ jsonrpc: '2.0', id: 9, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } }),
    line({ jsonrpc: '2.0', id: 8, method: 'initialize', params: { protocolVersion: 1 } }),
  ].join(''));
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  const rows = result.stdout.trimEnd().split('\n').map(item => JSON.parse(item) as Record<string, unknown>);
  assert.deepEqual(rows[0], { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
  assert.deepEqual(rows[1], { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  assert.deepEqual(rows[2], { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
  assert.deepEqual(rows[3], { jsonrpc: '2.0', id: 10, error: { code: -32602, message: 'Invalid params' } });
  assert.deepEqual(rows[4], { jsonrpc: '2.0', id: 9, error: { code: -32600, message: 'Initialize required' } });
  assert.equal(rows[5]?.id, 8);
  assert.equal(typeof rows[5]?.result, 'object');
});

test('stdio child rejects duplicate request IDs and ignores notifications without writing stdout pollution', async () => {
  const result = await runChild([
    line({ jsonrpc: '2.0', id: 'same', method: 'initialize', params: { protocolVersion: 1 } }),
    line({ jsonrpc: '2.0', id: 'same', method: 'tools/list', params: {} }),
    line({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's' } }),
  ].join(''));
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  const rows = result.stdout.trimEnd().split('\n').map(item => JSON.parse(item) as Record<string, unknown>);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1], { jsonrpc: '2.0', id: 'same', error: { code: -32600, message: 'Invalid Request' } });
});

test('stdio child rejects invalid UTF-8 and preserves a following valid frame', async () => {
  const invalid = Buffer.concat([
    Buffer.from('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"_meta":{"v":"'),
    Buffer.from([0xff]),
    Buffer.from('"}}}\n'),
    Buffer.from(line({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: 1 } })),
  ]);
  const result = await runChild(invalid);
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  const rows = result.stdout.trimEnd().split('\n').map(item => JSON.parse(item) as Record<string, unknown>);
  assert.deepEqual(rows[0], { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  assert.equal(rows[1]?.id, 2);
  assert.equal(typeof rows[1]?.result, 'object');
});

test('stdio output failures are observed and rejected without an unhandled stream error', async () => {
  const input = new PassThrough();
  const output = new Writable({ write(_chunk, _encoding, callback) { callback(new Error('authored-output-failure')); } });
  const running = runAcpStdioProbe(input, output);
  input.write(line({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }));
  await assert.rejects(running, /authored-output-failure/);
  assert.equal(input.destroyed, false);
  input.destroy();
});

test('idle output failure interrupts the input wait without destroying the caller-owned stream', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const running = runAcpStdioProbe(input, output);
  await new Promise<void>(resolve => setImmediate(resolve));
  output.destroy(new Error('authored-idle-output-failure'));
  await assert.rejects(running, /authored-idle-output-failure/);
  assert.equal(input.destroyed, false);
  input.destroy();
});

test('output finish while input is idle terminates the probe instead of waiting forever', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const running = runAcpStdioProbe(input, output);
  await new Promise<void>(resolve => setImmediate(resolve));
  output.end();
  await assert.rejects(running, /output stream finished before input EOF/);
  assert.equal(input.destroyed, false);
  input.destroy();
});

test('premature close events interrupt idle and pending reads or writes without destroying caller streams', async () => {
  const idleInput = new PassThrough();
  const idleOutput = new PassThrough();
  const idleRun = runAcpStdioProbe(idleInput, idleOutput);
  await new Promise<void>(resolve => setImmediate(resolve));
  idleOutput.destroy();
  await assert.rejects(idleRun, /output stream closed before completion/);
  assert.equal(idleInput.destroyed, false);
  idleInput.destroy();

  const pendingInput = new PassThrough();
  const pendingOutput = new Writable({ write() { /* hold the callback until the stream is closed */ } });
  const pendingRun = runAcpStdioProbe(pendingInput, pendingOutput);
  pendingInput.write(line({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }));
  await new Promise<void>(resolve => setImmediate(resolve));
  pendingOutput.destroy();
  await assert.rejects(pendingRun, /output stream closed during write/);
  assert.equal(pendingInput.destroyed, false);
  pendingInput.destroy();

  const closingInput = new PassThrough();
  const heldOutput = new Writable({ write() { /* hold the callback until the input closes */ } });
  const heldRun = runAcpStdioProbe(closingInput, heldOutput);
  closingInput.write(line({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }));
  await new Promise<void>(resolve => setImmediate(resolve));
  closingInput.destroy();
  await assert.rejects(heldRun, /input stream closed during write/);
  assert.equal(heldOutput.destroyed, false);
  heldOutput.destroy();
});

test('an already-ended input stream returns cleanly without waiting for events that already fired', async () => {
  const input = new PassThrough();
  input.end();
  input.resume();
  await once(input, 'end');
  const output = new PassThrough();
  await runAcpStdioProbe(input, output);
  output.destroy();
});


test('synthetic authorized backend gates session creation and returns correlated prompt output without exposing backend IDs', async () => {
  const result = await runInteractiveChild('synthetic', async (send, next) => {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }); await next();
    send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    assert.deepEqual(await next(), { jsonrpc: '2.0', id: 2, result: { sessionId: 'hb-acp-1' } });
    send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'hb-acp-1', prompt: [{ type: 'text', text: 'fixture prompt' }] } });
    await next();
    assert.deepEqual(await next(), { jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } });
  });
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  assert.equal(JSON.stringify(result.rows).includes('backend-session'), false);
});

test('synthetic adapter is not configured by default and project/session mismatches stay denied', async () => {
  const noBackend = await runChild([
    line({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }),
    line({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } }),
  ].join(''));
  const noBackendRows = noBackend.stdout.trimEnd().split('\n').map(item => JSON.parse(item) as Record<string, unknown>);
  assert.deepEqual(noBackendRows[1]?.error, { code: -32601, message: 'Session backend unavailable' });

  const mismatched = await runChild([
    line({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }),
    line({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/other-project', mcpServers: [] } }),
    line({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'stale-session', prompt: [{ type: 'text', text: 'fixture' }] } }),
  ].join(''), 'synthetic');
  const rows = mismatched.stdout.trimEnd().split('\n').map(item => JSON.parse(item) as Record<string, unknown>);
  assert.deepEqual(rows[1]?.error, { code: -32000, message: 'Project session admission denied' });
  assert.deepEqual(rows[2]?.error, { code: -32002, message: 'Session not found' });
});

test('synthetic cancellation correlates one cancelled prompt and EOF closes admitted sessions', async () => {
  const cancelled = await runInteractiveChild('cancel', async (send, next) => {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }); await next();
    send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } }); await next();
    send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'hb-acp-1', prompt: [{ type: 'text', text: 'fixture' }] } });
    send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'hb-acp-1' } });
    send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'hb-acp-1' } });
    send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'hb-acp-1' } });
    assert.deepEqual(await next(), { jsonrpc: '2.0', id: 3, result: { stopReason: 'cancelled' } });
  });
  assert.equal(cancelled.code, 0, 'duplicate cancellation notifications reach the backend once');
  assert.equal(cancelled.stderr, '');

  const closed = await runInteractiveChild('cleanup', async (send, next) => {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }); await next();
    send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } }); await next();
  });
  assert.equal(closed.code, 7, 'synthetic backend closeSession ran during EOF cleanup');
  assert.equal(closed.stderr, '');

  const disconnected = await runInteractiveChild('eof-prompt', async (send, next) => {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }); await next();
    send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } }); await next();
    send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'hb-acp-1', prompt: [{ type: 'text', text: 'will be cancelled on EOF' }] } });
  });
  assert.equal(disconnected.code, 0, 'EOF cancels the active prompt before closing its admitted session');
  assert.equal(disconnected.stderr, '');
});

test('synthetic backend failures and duplicate backend identities fail closed without closing the admitted session', async () => {
  const failed = await runInteractiveChild('create-fail', async (send, next) => {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }); await next();
    send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    assert.deepEqual((await next()).error, { code: -32603, message: 'Session backend operation failed' });
  });
  assert.equal(failed.code, 0);

  const duplicate = await runInteractiveChild('synthetic', async (send, next) => {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }); await next();
    send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } }); await next();
    send({ jsonrpc: '2.0', id: 3, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    assert.deepEqual((await next()).error, { code: -32603, message: 'Session backend returned a duplicate session' });
    send({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: 'hb-acp-1', prompt: [{ type: 'text', text: 'existing session remains open' }] } });
    await next();
    assert.deepEqual(await next(), { jsonrpc: '2.0', id: 4, result: { stopReason: 'end_turn' } });
  });
  assert.equal(duplicate.code, 0);
});


test('current consent is revalidated before prompt delivery and revoked output is suppressed', async () => {
  const result = await runInteractiveChild('revoke', async (send, next) => {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }); await next();
    send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } }); await next();
    send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'hb-acp-1', prompt: [{ type: 'text', text: 'fixture' }] } });
    assert.deepEqual((await next()).error, { code: -32000, message: 'Session admission unavailable' });
  });
  assert.equal(result.rows.some(row => JSON.stringify(row).includes('synthetic result')), false);
});

test('late creation after input close is validated and closed once without blocking transport retirement', async () => {
  const input = new PassThrough();
  let resolveCreate: ((value: { backendSessionId: string; projectId: string }) => void) | undefined;
  let closeCalls = 0;
  const backend = {
    negotiate: async () => ({ kind: 'explicit-project-session-admission' as const, ownerId: 'fixture-owner', projectId: 'fixture-project', canonicalCwd: '/tmp/project', consentReceiptId: 'fixture-consent', expiresAt: Date.now() + 60_000, capabilities: { sessionNew: true as const, prompt: true as const, cancel: true as const } }),
    validateAdmission: async () => true,
    createSession: async () => new Promise<{ backendSessionId: string; projectId: string }>(resolve => { resolveCreate = resolve; }),
    prompt: async () => ({ stopReason: 'end_turn' as const }),
    cancel: async () => true,
    closeSession: async () => { closeCalls++; },
  };
  const output = new PassThrough();
  const running = runAcpStdioProbe(input, output, { sessionBackend: backend });
  input.write(line({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }));
  await new Promise<void>(resolve => setImmediate(resolve));
  input.write(line({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } }));
  await new Promise<void>(resolve => setImmediate(resolve));
  input.destroy();
  await assert.rejects(running, /ACP input stream closed before EOF/);
  resolveCreate?.({ backendSessionId: 'late-session', projectId: 'fixture-project' });
  await new Promise<void>(resolve => setTimeout(resolve, 20));
  assert.equal(closeCalls, 1);
  output.destroy();
});

test('failed session/new response closes its backend session exactly once', async () => {
  const input = new PassThrough();
  let closeCalls = 0;
  let failedResponse = false;
  const output = new Writable({
    write(chunk, _encoding, callback) {
      const text = Buffer.from(chunk).toString('utf8');
      if (text.includes('"id":2')) { failedResponse = true; callback(new Error('fixture response write failure')); }
      else callback();
    },
  });
  const backend = {
    negotiate: async () => ({ kind: 'explicit-project-session-admission' as const, ownerId: 'fixture-owner', projectId: 'fixture-project', canonicalCwd: '/tmp/project', consentReceiptId: 'fixture-consent', expiresAt: Date.now() + 60_000, capabilities: { sessionNew: true as const, prompt: true as const, cancel: true as const } }),
    validateAdmission: async () => true,
    createSession: async () => ({ backendSessionId: 'write-failure-session', projectId: 'fixture-project' }),
    prompt: async () => ({ stopReason: 'end_turn' as const }),
    cancel: async () => true,
    closeSession: async () => { closeCalls++; },
  };
  const running = runAcpStdioProbe(input, output, { sessionBackend: backend });
  input.write(line({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }));
  await new Promise<void>(resolve => setImmediate(resolve));
  input.write(line({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } }));
  await assert.rejects(running, /fixture response write failure/);
  assert.equal(failedResponse, true);
  assert.equal(closeCalls, 1);
  input.destroy();
  output.destroy();
});


test('admission is revalidated before new-session adoption and only literal true authorizes it', async () => {
  const revoked = await runInteractiveChild('revoke-create', async (send, next) => {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }); await next();
    send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    assert.deepEqual((await next()).error, { code: -32000, message: 'Session admission unavailable' });
  });
  assert.equal(revoked.code, 0, 'revoked creation was closed once and not adopted');

  const malformed = await runInteractiveChild('false-validation', async (send, next) => {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }); await next();
    send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    assert.deepEqual((await next()).error, { code: -32000, message: 'Session admission unavailable' });
  });
  assert.equal(malformed.code, 0);
});

test('cancellation already in flight is reused during EOF cleanup', async () => {
  const result = await runInteractiveChild('cancel-eof', async (send, next) => {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }); await next();
    send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } }); await next();
    send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'hb-acp-1', prompt: [{ type: 'text', text: 'fixture' }] } });
    send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'hb-acp-1' } });
  });
  assert.equal(result.code, 0, 'EOF reuses the in-flight backend cancellation');
  assert.equal(result.stderr, '');
});


test('EOF waits for a slow in-flight cancellation before closing its backend session', async () => {
  const result = await runInteractiveChild('cancel-eof-slow', async (send, next) => {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }); await next();
    send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } }); await next();
    send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'hb-acp-1', prompt: [{ type: 'text', text: 'fixture' }] } });
    send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'hb-acp-1' } });
  });
  assert.equal(result.code, 0, 'EOF cleanup completes cancellation and closes before returning');
  assert.equal(result.stderr, '');
});

test('EOF reuses a cancellation promise after synchronous backend throw', async () => {
  const result = await runInteractiveChild('cancel-eof-sync-throw', async (send, next) => {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }); await next();
    send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } }); await next();
    send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'hb-acp-1', prompt: [{ type: 'text', text: 'fixture' }] } });
    send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'hb-acp-1' } });
  });
  assert.equal(result.code, 0, 'one synchronous backend cancel failure is not retried during EOF');
  assert.equal(result.stderr, '');
});

test('a backend ID closed after revoked creation cannot be re-adopted', async () => {
  const result = await runInteractiveChild('retired-reuse', async (send, next) => {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }); await next();
    send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    assert.deepEqual((await next()).error, { code: -32000, message: 'Session admission unavailable' });
    send({ jsonrpc: '2.0', id: 3, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    assert.deepEqual((await next()).error, { code: -32603, message: 'Session backend returned a duplicate session' });
  });
  assert.equal(result.code, 0, 'the closed backend ID was not closed twice or adopted again');
});
