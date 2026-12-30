import { createHash, randomUUID } from 'node:crypto';

/** Pinned ACP v1 schema baseline. This boundary parses one stdio line and
 * checks selected request fields; it is not a complete JSON-Schema validator,
 * ACP transport, agent server, or successful handshake implementation. */
export const ACP_PROTOCOL_BOUNDARY = 'agent-client-protocol/1@507bb6e52d209f2e923ac27493478d4661b2fb1b/schema-v1-schema.json@f24797d896cbd86963cfe97babb83a7e98a232e9';
export const ACP_PROTOCOL_V1 = 1 as const;
export const acpBoundaryCapabilityMatrix = Object.freeze({
  transport: 'stdio-with-optional-injected-session-backend',
  initialize: 'version-and-selected-field-probe-only',
  sessionNew: 'injected-backend-only-no-default-launcher-admission',
  sessionPrompt: 'injected-backend-only-no-default-session-dispatch',
  sessionCancel: 'injected-backend-only-confirmed-cancellation-notification',
  sessionUpdate: 'injected-backend-user-visible-message-only',
  mcpServers: 'untrusted-input-not-connected',
  filesystem: 'unsupported',
  terminal: 'unsupported',
});

export type AcpRequestId = string | number;
export type AcpBoundaryStatus = 'version-match' | 'version-fallback' | 'unsupported' | 'permission-denied' | 'invalid' | 'stale';
export type AcpBoundaryDecision = Readonly<{
  status: AcpBoundaryStatus;
  code: string;
  connectionId: string;
  generation: number;
  requestId: AcpRequestId | null;
  responseRequired: boolean;
  recognizedProtocolVersion: 1 | null;
  sessionCorrelation: string | null;
  sideEffects: false;
  agentReady: false;
}>;
type AcpEnvelope = Readonly<{ jsonrpc: '2.0'; id?: AcpRequestId; method: string; params?: Record<string, unknown> }>;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const safeRequestId = (value: unknown): value is AcpRequestId => typeof value === 'string'
  ? value.length > 0 && value.length <= 128 && /^[A-Za-z0-9_.:-]+$/.test(value)
  : typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isOptionalRecord = (value: unknown): boolean => value === undefined || value === null || isRecord(value);
const isOptionalObject = (value: unknown): boolean => value === undefined || isRecord(value);
const isAbsolutePathValue = (value: unknown): value is string => typeof value === 'string' &&
  (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value));

function validImplementation(value: unknown): boolean {
  return value === undefined || value === null || isRecord(value) && typeof value.name === 'string' && typeof value.version === 'string' &&
    (value.title === undefined || value.title === null || typeof value.title === 'string') && isOptionalRecord(value._meta);
}

function validCapabilities(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  if (value.terminal !== undefined && typeof value.terminal !== 'boolean') return false;
  for (const groupName of ['fs', 'auth'] as const) {
    const group = value[groupName];
    if (group !== undefined && !isRecord(group)) return false;
    if (isRecord(group)) {
      for (const [key, item] of Object.entries(group)) {
        if (key !== '_meta' && typeof item !== 'boolean') return false;
      }
      if (!isOptionalRecord(group._meta)) return false;
    }
  }
  for (const groupName of ['session', 'subagents', 'plan', 'elicitation'] as const) {
    if (!isOptionalRecord(value[groupName])) return false;
  }
  if (!isOptionalRecord(value._meta)) return false;
  return true;
}

function validConfigOptions(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length > 128) return false;
  const ids = new Set<string>();
  for (const option of value) {
    if (!isRecord(option) || typeof option.configId !== 'string' || option.configId.length === 0 || option.configId.length > 128 || !isOptionalRecord(option._meta)) return false;
    if (option.type === 'boolean' ? typeof option.value !== 'boolean' : typeof option.value !== 'string') return false;
    if (ids.has(option.configId)) return false;
    ids.add(option.configId);
  }
  return true;
}

function validSystemPrompt(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (!isRecord(value) || typeof value.mode !== 'string' || !Array.isArray(value.content) || value.content.length === 0 || value.content.length > 256 || !isOptionalRecord(value._meta)) return false;
  return value.content.every(item => isRecord(item) && item.type === 'text' && typeof item.text === 'string' && (item._meta === undefined || isOptionalRecord(item._meta)));
}

function validPromptBlocks(value: unknown): boolean {
  const supportedBlockTypes = new Set(['text', 'image', 'audio', 'resource_link', 'resource']);
  return Array.isArray(value) && value.length <= 256 && value.every(item => isRecord(item) && typeof item.type === 'string' && supportedBlockTypes.has(item.type) && (item._meta === undefined || isOptionalRecord(item._meta)));
}

function assertNoDuplicateJsonKeys(source: string): void {
  let cursor = 0;
  const skipWhitespace = (): void => { while (/\s/.test(source[cursor] ?? '')) cursor++; };
  const stringToken = (): string => {
    const start = cursor++;
    while (cursor < source.length) {
      const ch = source[cursor++]!;
      if (ch === '\\') cursor++;
      else if (ch === '"') return JSON.parse(source.slice(start, cursor)) as string;
    }
    throw new Error('Invalid JSON string.');
  };
  const value = (depth: number): void => {
    if (depth > 64) throw new Error('JSON nesting exceeds the ACP boundary.');
    skipWhitespace();
    if (source[cursor] === '{') {
      cursor++; skipWhitespace();
      const keys = new Set<string>();
      if (source[cursor] === '}') { cursor++; return; }
      for (;;) {
        skipWhitespace();
        if (source[cursor] !== '"') throw new Error('Invalid JSON object key.');
        const key = stringToken();
        if (keys.has(key)) throw new Error('Duplicate JSON object key.');
        keys.add(key); skipWhitespace(); cursor++; value(depth + 1); skipWhitespace();
        if (source[cursor] === '}') { cursor++; return; }
        cursor++; // The preceding JSON.parse validated this as a comma.
      }
    }
    if (source[cursor] === '[') {
      cursor++; skipWhitespace();
      if (source[cursor] === ']') { cursor++; return; }
      for (;;) {
        value(depth + 1); skipWhitespace();
        if (source[cursor] === ']') { cursor++; return; }
        cursor++; // The preceding JSON.parse validated this as a comma.
      }
    }
    if (source[cursor] === '"') { stringToken(); return; }
    while (cursor < source.length && !/[\s,}\]]/.test(source[cursor]!)) cursor++;
  };
  value(0); skipWhitespace();
  if (cursor !== source.length) throw new Error('Trailing JSON data.');
}

/** ACP stdio uses one UTF-8 JSON-RPC request/notification per LF-delimited
 * line. The caller passes one extracted line, optionally ending in one LF. */
export function parseAcpStdioLine(input: string): AcpEnvelope {
  if (typeof input !== 'string' || input.length === 0 || Buffer.byteLength(input) > 64 * 1024 || input.includes('\r')) throw new Error('Invalid ACP stdio message.');
  const line = input.endsWith('\n') ? input.slice(0, -1) : input;
  if (!line || line.includes('\n')) throw new Error('Invalid ACP stdio framing.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
    assertNoDuplicateJsonKeys(line);
  } catch { throw new Error('Invalid ACP JSON-RPC message.'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid ACP JSON-RPC message.');
  const row = parsed as Record<string, unknown>;
  const keys = Object.keys(row).sort().join(',');
  if (keys !== 'jsonrpc,method' && keys !== 'jsonrpc,method,params' && keys !== 'id,jsonrpc,method' && keys !== 'id,jsonrpc,method,params') throw new Error('Invalid ACP envelope fields.');
  if (row.jsonrpc !== '2.0' || typeof row.method !== 'string' || row.method.length === 0 || row.method.length > 128 || /[\u0000-\u001f\u007f]/.test(row.method) || Object.hasOwn(row, 'id') && !safeRequestId(row.id)) throw new Error('Invalid ACP envelope.');
  if (Object.hasOwn(row, 'params') && (!row.params || typeof row.params !== 'object' || Array.isArray(row.params))) throw new Error('Invalid ACP params.');
  return row as AcpEnvelope;
}

/** Deny-by-default protocol-shape boundary. Version 1 compatibility is
 * distinct from session admission; these parser decisions never authorize a
 * backend call. Caller-supplied cwd and mcpServers do not grant authority. */
export class AcpProtocolBoundary {
  readonly connectionId = randomUUID();
  private generation = 1;
  private closed = false;
  private compatible = false;
  private initialized = false;
  private readonly seen = new Set<string>();

  inspectLine(line: string): AcpBoundaryDecision {
    if (this.closed) return this.decision('stale', 'ACP_CONNECTION_RETIRED', null, false, null, null);
    let frame: AcpEnvelope;
    try { frame = parseAcpStdioLine(line); }
    catch { return this.decision('invalid', 'ACP_ENVELOPE_INVALID', null, false, null, null); }
    const requestId = frame.id ?? null;
    const responseRequired = frame.id !== undefined;
    const params = frame.params ?? {};
    if (responseRequired) {
      const key = `${typeof frame.id}:${String(frame.id)}`;
      if (this.seen.has(key)) return this.decision('invalid', 'ACP_REQUEST_REPLAY_REFUSED', requestId, true, null, sessionCorrelation(params));
      if (this.seen.size >= 128) return this.decision('unsupported', 'ACP_REQUEST_CAPACITY_REACHED', requestId, true, null, sessionCorrelation(params));
      this.seen.add(key);
    }
    if (frame.method === 'initialize') {
      if (!responseRequired) return this.decision('invalid', 'ACP_INITIALIZE_REQUEST_ID_REQUIRED', null, false, null, null);
      if (this.initialized) return this.decision('invalid', 'ACP_INITIALIZE_REPLAY_REFUSED', requestId, responseRequired, null, null);
      const version = params.protocolVersion;
      if (!Number.isSafeInteger(version) || typeof version !== 'number' || version < 0 || version > 65535 || Object.keys(params).some(key => !['protocolVersion', 'clientCapabilities', 'clientInfo', '_meta'].includes(key)) || !validCapabilities(params.clientCapabilities) || !validImplementation(params.clientInfo) || !isOptionalRecord(params._meta)) return this.decision('invalid', 'ACP_INITIALIZE_PARAMS_INVALID', requestId, responseRequired, null, null);
      this.initialized = true;
      this.compatible = true;
      if (version !== ACP_PROTOCOL_V1) return this.decision('version-fallback', 'ACP_V1_FALLBACK_VERSION_SELECTED_AGENT_NOT_READY', requestId, responseRequired, ACP_PROTOCOL_V1, null);
      return this.decision('version-match', 'ACP_V1_VERSION_AND_SELECTED_FIELDS_VALID_AGENT_NOT_READY', requestId, responseRequired, ACP_PROTOCOL_V1, null);
    }
    if (!this.compatible) return this.decision('unsupported', 'ACP_INITIALIZE_REQUIRED', requestId, responseRequired, null, sessionCorrelation(params));
    if (frame.method === 'session/new') {
      const allowed = ['cwd', 'additionalDirectories', 'mcpServers', 'systemPrompt', 'configOptions', '_meta'];
      const directories = params.additionalDirectories;
      const servers = params.mcpServers;
      if (!responseRequired || Object.keys(params).some(key => !allowed.includes(key)) || !isAbsolutePathValue(params.cwd) || params.cwd.length > 4096 ||
          !Array.isArray(servers) || servers.length > 64 || directories !== undefined && (!Array.isArray(directories) || directories.length > 64 || directories.some(item => !isAbsolutePathValue(item) || item.length > 4096)) ||
          !validConfigOptions(params.configOptions) || !validSystemPrompt(params.systemPrompt) || !isOptionalRecord(params._meta)) return this.decision('invalid', 'ACP_SESSION_NEW_PARAMS_INVALID', requestId, responseRequired, ACP_PROTOCOL_V1, null);
      return this.decision('permission-denied', 'ACP_PROJECT_SESSION_ADMISSION_UNAVAILABLE', requestId, true, ACP_PROTOCOL_V1, null);
    }
    if (frame.method === 'session/prompt') {
      if (!responseRequired || Object.keys(params).some(key => !['sessionId', 'prompt', '_meta'].includes(key)) || !validSessionId(params.sessionId) || !validPromptBlocks(params.prompt) || !isOptionalRecord(params._meta)) return this.decision('invalid', 'ACP_SESSION_PROMPT_PARAMS_INVALID', requestId, responseRequired, ACP_PROTOCOL_V1, sessionCorrelation(params));
      return this.decision('permission-denied', 'ACP_SESSION_DISPATCH_UNAVAILABLE', requestId, true, ACP_PROTOCOL_V1, sessionCorrelation(params));
    }
    if (frame.method === 'session/cancel') {
      if (responseRequired || Object.keys(params).some(key => !['sessionId', '_meta'].includes(key)) || !validSessionId(params.sessionId) || !isOptionalRecord(params._meta)) return this.decision('invalid', 'ACP_CANCEL_NOTIFICATION_INVALID', requestId, responseRequired, ACP_PROTOCOL_V1, sessionCorrelation(params));
      return this.decision('unsupported', 'ACP_CANCEL_DISPATCH_UNAVAILABLE_NO_ACK', null, false, ACP_PROTOCOL_V1, sessionCorrelation(params));
    }
    return this.decision('unsupported', 'ACP_METHOD_UNSUPPORTED', requestId, responseRequired, ACP_PROTOCOL_V1, sessionCorrelation(params));
  }

  close(): void { if (!this.closed) { this.closed = true; this.generation++; this.seen.clear(); } }

  private decision(status: AcpBoundaryStatus, code: string, requestId: AcpRequestId | null, responseRequired: boolean, recognizedProtocolVersion: 1 | null, correlation: string | null): AcpBoundaryDecision {
    return Object.freeze({ status, code, connectionId: this.connectionId, generation: this.generation, requestId, responseRequired, recognizedProtocolVersion, sessionCorrelation: correlation, sideEffects: false, agentReady: false });
  }
}

function sessionCorrelation(params: Record<string, unknown>): string | null {
  const value = params.sessionId;
  return typeof value === 'string' && value.length > 0 && value.length <= 128 ? sha(value) : null;
}

function validSessionId(value: unknown): value is string { return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value); }
