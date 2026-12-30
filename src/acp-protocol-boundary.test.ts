import test from 'node:test';
import assert from 'node:assert/strict';
import { AcpProtocolBoundary, ACP_PROTOCOL_BOUNDARY, acpBoundaryCapabilityMatrix, parseAcpStdioLine } from './acp-protocol-boundary.js';

const line = (value: unknown) => JSON.stringify(value) + '\n';
const init = (id: string | number, protocolVersion = 1) => line({ jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion, clientCapabilities: {}, clientInfo: { name: 'authored-fixture', version: '1' } } });

test('ACP stdio parser follows pinned v1 LF JSON-RPC envelope shape and rejects malformed framing/duplicates', () => {
  assert.match(ACP_PROTOCOL_BOUNDARY, /agent-client-protocol\/1@507bb6e52d209f2e923ac27493478d4661b2fb1b/);
  assert.equal(parseAcpStdioLine(init(0)).method, 'initialize');
  assert.equal(parseAcpStdioLine('{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"s"}}').id, undefined);
  for (const bad of [
    '{"jsonrpc":"2.0","id":1,"id":2,"method":"initialize","params":{"protocolVersion":1}}',
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"_meta":{"id":1,"\\u0069d":2}}}',
    '{"jsonrpc":"2.0","id":null,"method":"initialize","params":{"protocolVersion":1}}',
    '{"jsonrpc":"1.0","id":1,"method":"initialize","params":{"protocolVersion":1}}',
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}\n{"jsonrpc":"2.0","id":2,"method":"session/new","params":{}}',
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}\r\n',
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1},"result":{}}',
  ]) assert.throws(() => parseAcpStdioLine(bad));
  assert.throws(() => parseAcpStdioLine('x'.repeat(64 * 1024 + 1)));
});

test('ACP v1 request shape and version match are not an initialize success or advertised agent capability', () => {
  const boundary = new AcpProtocolBoundary();
  const result = boundary.inspectLine(init(0));
  assert.equal(result.status, 'version-match');
  assert.equal(result.recognizedProtocolVersion, 1);
  assert.equal(result.agentReady, false);
  assert.equal(result.sideEffects, false);
  assert.equal(Object.hasOwn(result, 'result'), false);
  assert.equal(boundary.inspectLine(init(1)).code, 'ACP_INITIALIZE_REPLAY_REFUSED');
  assert.equal(acpBoundaryCapabilityMatrix.sessionPrompt, 'injected-backend-only-no-default-session-dispatch');
  const metadata = new AcpProtocolBoundary().inspectLine(line({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, _meta: { traceId: 'private-fixture' } } }));
  assert.equal(metadata.status, 'version-match');
  assert.equal(JSON.stringify(metadata).includes('private-fixture'), false);
});

test('newer protocol version requests select the pinned v1 fallback without claiming agent readiness', () => {
  const boundary = new AcpProtocolBoundary();
  const result = boundary.inspectLine(init('version_two', 2));
  assert.equal(result.status, 'version-fallback');
  assert.equal(result.code, 'ACP_V1_FALLBACK_VERSION_SELECTED_AGENT_NOT_READY');
  assert.equal(result.recognizedProtocolVersion, 1);
  assert.equal(result.agentReady, false);
  assert.equal(boundary.inspectLine(line({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/test', mcpServers: [] } })).code, 'ACP_PROJECT_SESSION_ADMISSION_UNAVAILABLE');
});

test('initialize rejects out-of-range versions and malformed optional client metadata/capabilities', () => {
  for (const params of [
    { protocolVersion: 65536 },
    { protocolVersion: -1 },
    { protocolVersion: 1.5 },
    { protocolVersion: 1, clientInfo: {} },
    { protocolVersion: 1, clientCapabilities: { terminal: 3 } },
    { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: 'yes' } } },
  ]) {
    const boundary = new AcpProtocolBoundary();
    assert.equal(boundary.inspectLine(line({ jsonrpc: '2.0', id: 1, method: 'initialize', params })).status, 'invalid');
    assert.equal(boundary.inspectLine(line({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/test', mcpServers: [] } })).code, 'ACP_INITIALIZE_REQUIRED');
  }
});

test('notification-shaped initialize and session requests are invalid and do not advance authority', () => {
  const beforeInitialize = new AcpProtocolBoundary();
  const noIdInitialize = beforeInitialize.inspectLine(line({ jsonrpc: '2.0', method: 'initialize', params: { protocolVersion: 1 } }));
  assert.equal(noIdInitialize.code, 'ACP_INITIALIZE_REQUEST_ID_REQUIRED');
  assert.equal(beforeInitialize.inspectLine(line({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/tmp/test', mcpServers: [] } })).code, 'ACP_INITIALIZE_REQUIRED');

  const initialized = new AcpProtocolBoundary(); initialized.inspectLine(init(0));
  assert.equal(initialized.inspectLine(line({ jsonrpc: '2.0', method: 'session/new', params: { cwd: '/tmp/test', mcpServers: [] } })).code, 'ACP_SESSION_NEW_PARAMS_INVALID');
  assert.equal(initialized.inspectLine(line({ jsonrpc: '2.0', method: 'session/prompt', params: { sessionId: 's', prompt: [] } })).code, 'ACP_SESSION_PROMPT_PARAMS_INVALID');
});

test('ACP session creation and prompt are denied without project/session authority; request IDs correlate without echoing session IDs', () => {
  const boundary = new AcpProtocolBoundary(); boundary.inspectLine(init(10));
  const created = boundary.inspectLine(line({ jsonrpc: '2.0', id: 'new-1', method: 'session/new', params: { cwd: '/tmp/disposable', mcpServers: [{ name: 'local', command: '/tmp/peer', args: [], env: [] }] } }));
  assert.equal(created.status, 'permission-denied');
  assert.equal(created.code, 'ACP_PROJECT_SESSION_ADMISSION_UNAVAILABLE');
  assert.equal(created.requestId, 'new-1');
  assert.equal(JSON.stringify(created).includes('/tmp/disposable'), false);
  assert.equal(JSON.stringify(created).includes('/tmp/peer'), false);
  const prompted = boundary.inspectLine(line({ jsonrpc: '2.0', id: 'prompt-1', method: 'session/prompt', params: { sessionId: 'secret-session-label', prompt: [{ type: 'text', text: 'private fixture content' }] } }));
  assert.equal(prompted.status, 'permission-denied');
  assert.equal(prompted.requestId, 'prompt-1');
  assert.match(prompted.sessionCorrelation ?? '', /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(prompted).includes('secret-session-label'), false);
  assert.equal(JSON.stringify(prompted).includes('private fixture content'), false);
  const metadata = boundary.inspectLine(line({ jsonrpc: '2.0', id: 'prompt-meta', method: 'session/prompt', params: { sessionId: 'fixture-session', prompt: [], _meta: { traceId: 'private-fixture' } } }));
  assert.equal(metadata.status, 'permission-denied');
  assert.equal(JSON.stringify(metadata).includes('private-fixture'), false);
  const relativeProject = boundary.inspectLine(line({ jsonrpc: '2.0', id: 'relative-project', method: 'session/new', params: { cwd: 'relative/project', mcpServers: [] } }));
  assert.equal(relativeProject.code, 'ACP_SESSION_NEW_PARAMS_INVALID');
  const scopedProject = boundary.inspectLine(line({ jsonrpc: '2.0', id: 'scoped-project', method: 'session/new', params: { cwd: '/tmp/disposable', additionalDirectories: ['/tmp/allowed-fixture'], mcpServers: [], _meta: { traceId: 'private-fixture' } } }));
  assert.equal(scopedProject.code, 'ACP_PROJECT_SESSION_ADMISSION_UNAVAILABLE');
  assert.equal(JSON.stringify(scopedProject).includes('private-fixture'), false);
  const nullableSystemPrompt = boundary.inspectLine(line({ jsonrpc: '2.0', id: 'nullable-system-prompt', method: 'session/new', params: { cwd: '/tmp/disposable', mcpServers: [], systemPrompt: null, _meta: null } }));
  assert.equal(nullableSystemPrompt.code, 'ACP_PROJECT_SESSION_ADMISSION_UNAVAILABLE');
  const duplicateConfigIds = boundary.inspectLine(line({ jsonrpc: '2.0', id: 'duplicate-config', method: 'session/new', params: { cwd: '/tmp/disposable', mcpServers: [], configOptions: [{ configId: 'mode', value: 'a' }, { configId: 'mode', value: 'b' }] } }));
  assert.equal(duplicateConfigIds.code, 'ACP_SESSION_NEW_PARAMS_INVALID');
  const nullConfigOptions = boundary.inspectLine(line({ jsonrpc: '2.0', id: 'null-config', method: 'session/new', params: { cwd: '/tmp/disposable', mcpServers: [], configOptions: null } }));
  assert.equal(nullConfigOptions.code, 'ACP_SESSION_NEW_PARAMS_INVALID');
  const malformedSystemPrompt = boundary.inspectLine(line({ jsonrpc: '2.0', id: 'bad-system-prompt', method: 'session/new', params: { cwd: '/tmp/disposable', mcpServers: [], systemPrompt: { mode: 'append', content: [{ type: 'image' }] } } }));
  assert.equal(malformedSystemPrompt.code, 'ACP_SESSION_NEW_PARAMS_INVALID');
  const malformedPromptBlock = boundary.inspectLine(line({ jsonrpc: '2.0', id: 'bad-block', method: 'session/prompt', params: { sessionId: 's', prompt: [{ type: 3 }] } }));
  assert.equal(malformedPromptBlock.code, 'ACP_SESSION_PROMPT_PARAMS_INVALID');
  const unknownPromptBlock = boundary.inspectLine(line({ jsonrpc: '2.0', id: 'unknown-block', method: 'session/prompt', params: { sessionId: 's', prompt: [{ type: 'future_extension' }] } }));
  assert.equal(unknownPromptBlock.code, 'ACP_SESSION_PROMPT_PARAMS_INVALID');
});

test('session/cancel is recognized as a notification but never reports downstream cancellation without an admitted session', () => {
  const boundary = new AcpProtocolBoundary(); boundary.inspectLine(init(10));
  const result = boundary.inspectLine(line({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'fixture-session' } }));
  assert.equal(result.status, 'unsupported');
  assert.equal(result.code, 'ACP_CANCEL_DISPATCH_UNAVAILABLE_NO_ACK');
  assert.equal(result.responseRequired, false);
  assert.equal(result.sideEffects, false);
  assert.equal(boundary.inspectLine(line({ jsonrpc: '2.0', id: 11, method: 'session/cancel', params: { sessionId: 'fixture-session' } })).code, 'ACP_CANCEL_NOTIFICATION_INVALID');
});

test('ACP request replay and connection retirement are bounded and generation-scoped', () => {
  const boundary = new AcpProtocolBoundary();
  boundary.inspectLine(init(0));
  const first = boundary.inspectLine(line({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 's', prompt: [] } }));
  assert.equal(first.status, 'permission-denied');
  assert.equal(boundary.inspectLine(line({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 's', prompt: [] } })).code, 'ACP_REQUEST_REPLAY_REFUSED');
  const oldConnection = boundary.connectionId, oldGeneration = first.generation;
  boundary.close();
  const retired = boundary.inspectLine(init(2));
  assert.equal(retired.status, 'stale');
  assert.equal(retired.generation, oldGeneration + 1);
  const reconnected = new AcpProtocolBoundary();
  assert.notEqual(reconnected.connectionId, oldConnection);
  assert.equal(reconnected.inspectLine(init(0)).status, 'version-match');
});
