import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { assertNoRawSecrets, redactSecretsInText } from './native_config.js';
import { resolveSecretMap } from './secrets.js';
import { recordAuditEvent } from './security_guard.js';
import { dataHome, estimateTokens } from './store.js';

export type ProxyToolPolicy = {
  mode?: 'read-only' | 'mutating';
  maxCallsPerMinute?: number;
  deniedArgPatterns?: string[];
};

export type ProxyMcpServerRecord = {
  name: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  allowedTools?: string[];
  toolPolicies?: Record<string, ProxyToolPolicy>;
  description?: string;
  sha256: string;
  approved: boolean;
  approvedSha256?: string;
  registeredAt: string;
  approvedAt?: string;
};

export type ProxyToolSummary = {
  server: string;
  tool: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  estimatedSchemaTokens: number;
};

type ProxyRegistryFile = { version: 1; servers: ProxyMcpServerRecord[] };
type ProxyCacheEntry = { sha256: string; cachedAt: string; tools: { name: string; description: string; inputSchema?: Record<string, unknown> }[] };
type ProxyCacheFile = { version: 1; servers: Record<string, ProxyCacheEntry> };

const validName = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const proxyRegistryPath = (home: string): string => join(home, 'mcp-proxy.json');
const proxyCachePath = (home: string): string => join(home, 'mcp-proxy-cache.json');

function readProxyRegistry(home: string): ProxyRegistryFile {
  const path = proxyRegistryPath(home);
  if (!existsSync(path)) return { version: 1, servers: [] };
  if (lstatSync(path).isSymbolicLink()) throw new Error(`Refusing symlinked MCP proxy registry: ${path}`);
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as ProxyRegistryFile;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.servers)) throw new Error('Invalid MCP proxy registry.');
  return parsed;
}

function writeProxyRegistry(data: ProxyRegistryFile, home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(proxyRegistryPath(home), `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

function readProxyCache(home: string): ProxyCacheFile {
  const path = proxyCachePath(home);
  if (!existsSync(path)) return { version: 1, servers: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as ProxyCacheFile;
    if (parsed && parsed.version === 1 && parsed.servers && typeof parsed.servers === 'object') return parsed;
  } catch { /* rebuild cache */ }
  return { version: 1, servers: {} };
}

function writeProxyCache(data: ProxyCacheFile, home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(proxyCachePath(home), `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

function resolveEnvRefs(map?: Record<string, string>): Record<string, string> {
  return resolveSecretMap(map);
}

function safeChildEnv(declared?: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'NODE_ENV']) {
    if (process.env[key] !== undefined) out[key] = process.env[key];
  }
  return { ...out, ...resolveEnvRefs(declared) };
}

function canonicalProxyHash(spec: {
  name: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  allowedTools?: string[];
  toolPolicies?: Record<string, ProxyToolPolicy>;
}): string {
  return createHash('sha256').update(JSON.stringify({
    name: spec.name,
    transport: spec.transport,
    command: spec.command,
    args: spec.args,
    url: spec.url,
    headers: spec.headers ? Object.fromEntries(Object.entries(spec.headers).sort(([a], [b]) => a.localeCompare(b))) : undefined,
    env: spec.env ? Object.fromEntries(Object.entries(spec.env).sort(([a], [b]) => a.localeCompare(b))) : undefined,
    allowedTools: spec.allowedTools ? [...spec.allowedTools].sort() : undefined,
    toolPolicies: spec.toolPolicies ? Object.fromEntries(Object.entries(spec.toolPolicies).sort(([a], [b]) => a.localeCompare(b))) : undefined
  })).digest('hex');
}

export function registerProxyServer(options: {
  name: string;
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  allowedTools?: string[];
  toolPolicies?: Record<string, ProxyToolPolicy>;
  description?: string;
  home?: string;
}): ProxyMcpServerRecord {
  const home = options.home ?? dataHome();
  const name = options.name.trim().toLowerCase();
  if (!validName.test(name)) throw new Error(`Invalid MCP proxy server name: ${options.name}`);
  const hasCmd = typeof options.command === 'string' && options.command.trim().length > 0;
  const hasUrl = typeof options.url === 'string' && options.url.trim().length > 0;
  if (hasCmd === hasUrl) throw new Error('MCP proxy server requires exactly one of command (stdio) or url (http/https).');

  let command: string | undefined;
  let args: string[] | undefined;
  let url: string | undefined;
  if (hasCmd) {
    command = options.command!.trim();
    if (/[\0\r\n;|&`$<>]/.test(command)) throw new Error(`Unsafe MCP proxy executable: ${command}`);
    args = (options.args ?? []).map(a => {
      if (typeof a !== 'string' || /[\0\r\n]/.test(a)) throw new Error('Invalid MCP proxy argument.');
      return a;
    });
  } else {
    const parsed = new URL(options.url!.trim());
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Remote MCP proxy URL must use http: or https:.');
    url = parsed.toString();
  }

  if (options.env) assertNoRawSecrets(options.env, `proxy.${name}.env`);
  if (options.headers) assertNoRawSecrets(options.headers, `proxy.${name}.headers`);
  const allowedTools = options.allowedTools?.length
    ? [...new Set(options.allowedTools.map(t => t.trim()).filter(Boolean))].sort()
    : undefined;
  const transport: 'stdio' | 'http' = hasCmd ? 'stdio' : 'http';
  const sha256 = canonicalProxyHash({
    name,
    transport,
    ...(command ? { command, args: args ?? [] } : {}),
    ...(url ? { url } : {}),
    ...(options.headers ? { headers: options.headers } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(allowedTools ? { allowedTools } : {}),
    ...(options.toolPolicies ? { toolPolicies: options.toolPolicies } : {})
  });

  const registry = readProxyRegistry(home);
  const existing = registry.servers.find(s => s.name === name);
  const stillApproved = Boolean(existing && existing.approved && existing.approvedSha256 === sha256);
  const record: ProxyMcpServerRecord = {
    name,
    transport,
    ...(command ? { command, args: args ?? [] } : {}),
    ...(url ? { url } : {}),
    ...(options.headers ? { headers: options.headers } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(allowedTools ? { allowedTools } : {}),
    ...(options.toolPolicies ? { toolPolicies: options.toolPolicies } : {}),
    ...(options.description ? { description: options.description.trim().slice(0, 300) } : {}),
    sha256,
    approved: stillApproved,
    ...(stillApproved && existing?.approvedSha256 ? { approvedSha256: existing.approvedSha256 } : {}),
    ...(stillApproved && existing?.approvedAt ? { approvedAt: existing.approvedAt } : {}),
    registeredAt: new Date().toISOString()
  };

  if (existing && existing.sha256 !== sha256) {
    void evictPooledProxyServer(home, name);
  }
  const next = registry.servers.filter(s => s.name !== name);
  next.push(record);
  next.sort((a, b) => a.name.localeCompare(b.name));
  writeProxyRegistry({ version: 1, servers: next }, home);
  return record;
}

export function approveProxyServer(name: string, expectedSha256?: string, home = dataHome()): ProxyMcpServerRecord {
  const registry = readProxyRegistry(home);
  const record = registry.servers.find(s => s.name === name.trim().toLowerCase());
  if (!record) throw new Error(`Unknown MCP proxy server: ${name}`);
  if (expectedSha256 && record.sha256 !== expectedSha256.trim()) {
    throw new Error(`MCP proxy server digest mismatch for ${name}: expected ${expectedSha256}, actual ${record.sha256}`);
  }
  record.approved = true;
  record.approvedSha256 = record.sha256;
  record.approvedAt = new Date().toISOString();
  writeProxyRegistry(registry, home);
  recordAuditEvent({
    harness: 'companion',
    category: 'policy',
    action: 'mcp-proxy-approve',
    decision: 'allow',
    reason: `Approved lazy MCP proxy server "${record.name}" (${record.sha256.slice(0, 12)}).`,
    home
  });
  return record;
}

export function removeProxyServer(name: string, home = dataHome()): boolean {
  const key = name.trim().toLowerCase();
  const registry = readProxyRegistry(home);
  const next = registry.servers.filter(s => s.name !== key);
  if (next.length === registry.servers.length) return false;
  writeProxyRegistry({ version: 1, servers: next }, home);
  void evictPooledProxyServer(home, key);
  const cache = readProxyCache(home);
  if (cache.servers[key]) {
    delete cache.servers[key];
    writeProxyCache(cache, home);
  }
  return true;
}

export function listProxyServers(home = dataHome()): ProxyMcpServerRecord[] {
  return readProxyRegistry(home).servers;
}

type PooledProxyEntry = {
  key: string;
  serverName: string;
  sha256: string;
  child: ChildProcessWithoutNullStreams;
  rl: ReturnType<typeof createInterface>;
  pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
  nextId: number;
  initialized: Promise<void>;
  lastUsedMs: number;
  calls: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
};

const MAX_POOLED_PROXY_SERVERS = 6;
const DEFAULT_PROXY_IDLE_MS = 120_000;
const proxyPool = new Map<string, PooledProxyEntry>();

function shutdownPooledEntry(entry: PooledProxyEntry): void {
  if (entry.closed) return;
  entry.closed = true;
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  proxyPool.delete(entry.key);
  for (const waiter of entry.pending.values()) {
    waiter.reject(new Error(`Pooled downstream MCP server "${entry.serverName}" was closed.`));
  }
  entry.pending.clear();
  try { entry.rl.close(); } catch { /* ignore */ }
  try { entry.child.stdin.end(); } catch { /* ignore */ }
  if (!entry.child.killed) {
    try { entry.child.kill('SIGTERM'); } catch { /* ignore */ }
    setTimeout(() => { if (!entry.child.killed) { try { entry.child.kill('SIGKILL'); } catch { /* ignore */ } } }, 250).unref();
  }
}

async function evictPooledProxyServer(home: string, serverName: string): Promise<void> {
  const prefix = `${home}::${serverName}::`;
  for (const [k, entry] of proxyPool.entries()) {
    if (k.startsWith(prefix)) shutdownPooledEntry(entry);
  }
}

export function mcpProxyPoolStats(): {
  activeSessions: number;
  sessions: { serverName: string; sha256: string; calls: number; idleMs: number }[];
} {
  const now = Date.now();
  return {
    activeSessions: proxyPool.size,
    sessions: [...proxyPool.values()].map(e => ({
      serverName: e.serverName,
      sha256: e.sha256.slice(0, 12),
      calls: e.calls,
      idleMs: Math.max(0, now - e.lastUsedMs)
    }))
  };
}

export async function closeMcpProxyPool(): Promise<void> {
  for (const entry of [...proxyPool.values()]) {
    shutdownPooledEntry(entry);
  }
}

function sendPooledRequest(
  entry: PooledProxyEntry,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number
): Promise<unknown> {
  if (entry.closed) return Promise.reject(new Error(`Downstream MCP "${entry.serverName}" session is closed.`));
  const id = entry.nextId++;
  return new Promise((res, rej) => {
    const timer = setTimeout(() => {
      if (entry.pending.delete(id)) rej(new Error(`Downstream MCP "${entry.serverName}" timed out on ${method}.`));
    }, timeoutMs);
    entry.pending.set(id, {
      resolve: v => { clearTimeout(timer); res(v); },
      reject: e => { clearTimeout(timer); rej(e); }
    });
    try {
      entry.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    } catch (err) {
      clearTimeout(timer);
      entry.pending.delete(id);
      rej(err instanceof Error ? err : new Error('Failed writing to downstream MCP stdin.'));
    }
  });
}

function touchPoolIdleTimer(entry: PooledProxyEntry, idleTimeoutMs: number): void {
  entry.lastUsedMs = Date.now();
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(() => shutdownPooledEntry(entry), idleTimeoutMs);
  entry.idleTimer.unref();
}

async function getOrSpawnPooledEntry(
  home: string,
  server: ProxyMcpServerRecord,
  timeoutMs: number,
  idleTimeoutMs = DEFAULT_PROXY_IDLE_MS
): Promise<PooledProxyEntry> {
  const key = `${home}::${server.name}::${server.sha256}`;
  const existing = proxyPool.get(key);
  if (existing && !existing.closed && !existing.child.killed && existing.child.exitCode === null) {
    touchPoolIdleTimer(existing, idleTimeoutMs);
    await existing.initialized;
    return existing;
  }
  if (!server.command) throw new Error(`Stdio proxy server "${server.name}" has no command.`);

  // Evict least-recently-used entry if pool is full.
  if (proxyPool.size >= MAX_POOLED_PROXY_SERVERS) {
    const oldest = [...proxyPool.values()].sort((a, b) => a.lastUsedMs - b.lastUsedMs)[0];
    if (oldest) shutdownPooledEntry(oldest);
  }

  const child = spawn(server.command, server.args ?? [], {
    env: safeChildEnv(server.env),
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false
  });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  const entry: PooledProxyEntry = {
    key,
    serverName: server.name,
    sha256: server.sha256,
    child,
    rl,
    pending,
    nextId: 1,
    initialized: Promise.resolve(),
    lastUsedMs: Date.now(),
    calls: 0,
    closed: false
  };

  child.on('error', err => {
    for (const w of entry.pending.values()) w.reject(err);
    entry.pending.clear();
    shutdownPooledEntry(entry);
  });
  child.on('exit', code => {
    if (entry.pending.size > 0) {
      const err = new Error(`Downstream MCP server "${server.name}" exited early (code ${code ?? 'null'}).`);
      for (const w of entry.pending.values()) w.reject(err);
      entry.pending.clear();
    }
    entry.closed = true;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    proxyPool.delete(key);
  });
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(trimmed) as Record<string, unknown>; } catch { return; }
    if (typeof msg.id === 'number' && entry.pending.has(msg.id)) {
      const waiter = entry.pending.get(msg.id)!;
      entry.pending.delete(msg.id);
      if (msg.error) {
        const err = msg.error as { message?: string; code?: number };
        waiter.reject(new Error(`Downstream MCP error (${err.code ?? 'unknown'}): ${err.message ?? 'failed'}`));
      } else {
        waiter.resolve(msg.result);
      }
    }
  });

  proxyPool.set(key, entry);
  touchPoolIdleTimer(entry, idleTimeoutMs);

  entry.initialized = (async () => {
    try {
      await sendPooledRequest(entry, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'skill-manager-proxy', version: '1.0.0' } }, timeoutMs);
      entry.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
    } catch (err) {
      shutdownPooledEntry(entry);
      throw err;
    }
  })();

  await entry.initialized;
  return entry;
}

async function rpcOverStdio(
  server: ProxyMcpServerRecord,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
  options?: { persistent?: boolean; home?: string; idleTimeoutMs?: number }
): Promise<unknown> {
  if (options?.persistent && options.home) {
    const entry = await getOrSpawnPooledEntry(options.home, server, timeoutMs, options.idleTimeoutMs ?? DEFAULT_PROXY_IDLE_MS);
    entry.calls++;
    touchPoolIdleTimer(entry, options.idleTimeoutMs ?? DEFAULT_PROXY_IDLE_MS);
    return await sendPooledRequest(entry, method, params, timeoutMs);
  }
  if (!server.command) throw new Error(`Stdio proxy server "${server.name}" has no command.`);
  const child = spawn(server.command, server.args ?? [], {
    env: safeChildEnv(server.env),
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false
  });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  const failAll = (err: Error): void => {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };

  child.on('error', failAll);
  child.on('exit', code => {
    if (pending.size > 0) failAll(new Error(`Downstream MCP server "${server.name}" exited early (code ${code ?? 'null'}).`));
  });

  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(trimmed) as Record<string, unknown>; } catch { return; }
    if (typeof msg.id === 'number' && pending.has(msg.id)) {
      const waiter = pending.get(msg.id)!;
      pending.delete(msg.id);
      if (msg.error) {
        const err = msg.error as { message?: string; code?: number };
        waiter.reject(new Error(`Downstream MCP error (${err.code ?? 'unknown'}): ${err.message ?? 'failed'}`));
      } else {
        waiter.resolve(msg.result);
      }
    }
  });

  const sendReq = (id: number, reqMethod: string, reqParams: Record<string, unknown>, ms: number): Promise<unknown> => new Promise((res, rej) => {
    const t = setTimeout(() => {
      if (pending.delete(id)) rej(new Error(`Downstream MCP "${server.name}" timed out on ${reqMethod}.`));
    }, ms);
    pending.set(id, {
      resolve: v => { clearTimeout(t); res(v); },
      reject: e => { clearTimeout(t); rej(e); }
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: reqMethod, params: reqParams })}\n`);
  });

  const deadline = Date.now() + timeoutMs;
  const rem = (): number => Math.max(300, deadline - Date.now());
  try {
    await sendReq(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'skill-manager-proxy', version: '1.0.0' } }, rem());
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
    return await sendReq(2, method, params, rem());
  } finally {
    rl.close();
    try { child.stdin.end(); } catch { /* ignore */ }
    if (!child.killed) {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      setTimeout(() => { if (!child.killed) { try { child.kill('SIGKILL'); } catch { /* ignore */ } } }, 250).unref();
    }
  }
}

const httpSessionIds = new Map<string, string>();
const proxyRateWindow = new Map<string, number[]>();

function parseSseJsonRpcResponse(text: string): { result?: unknown; error?: { message?: string; code?: number } } {
  const dataLines: string[] = [];
  let lastJson: { result?: unknown; error?: { message?: string; code?: number } } | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine.startsWith('data:')) {
      dataLines.push(rawLine.slice(5).trim());
    } else if (!rawLine.trim() && dataLines.length) {
      try { lastJson = JSON.parse(dataLines.join('\n')) as { result?: unknown; error?: { message?: string; code?: number } }; } catch { /* ignore non-JSON frame */ }
      dataLines.length = 0;
    }
  }
  if (dataLines.length) {
    try { lastJson = JSON.parse(dataLines.join('\n')) as { result?: unknown; error?: { message?: string; code?: number } }; } catch { /* ignore */ }
  }
  if (!lastJson) throw new Error('Downstream Streamable HTTP SSE response contained no JSON-RPC payload.');
  return lastJson;
}

async function rpcOverHttp(
  server: ProxyMcpServerRecord,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number
): Promise<unknown> {
  if (!server.url) throw new Error(`HTTP proxy server "${server.name}" has no url.`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const sessionKey = `${server.name}::${server.sha256}`;
  try {
    const baseHeaders: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...resolveEnvRefs(server.headers)
    };
    const postRpc = async (reqId: number, reqMethod: string, reqParams: Record<string, unknown>): Promise<{ result?: unknown; error?: { message?: string; code?: number } }> => {
      const sid = httpSessionIds.get(sessionKey);
      const response = await fetch(server.url!, {
        method: 'POST',
        headers: { ...baseHeaders, ...(sid ? { 'mcp-session-id': sid } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: reqId, method: reqMethod, params: reqParams }),
        signal: controller.signal
      });
      const returnedSid = response.headers.get('mcp-session-id');
      if (returnedSid) httpSessionIds.set(sessionKey, returnedSid);
      if (!response.ok) throw new Error(`Downstream HTTP MCP "${server.name}" returned HTTP ${response.status}.`);
      const ct = (response.headers.get('content-type') ?? '').toLowerCase();
      if (ct.includes('text/event-stream')) {
        return parseSseJsonRpcResponse(await response.text());
      }
      return await response.json() as { result?: unknown; error?: { message?: string; code?: number } };
    };

    // Perform Streamable HTTP initialize handshake once per server digest if no session exists yet.
    if (!httpSessionIds.has(sessionKey) && method !== 'initialize') {
      try {
        await postRpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'skill-manager-proxy', version: '1.0.0' } });
      } catch { /* stateless downstream HTTP servers that don't require initialize continue cleanly */ }
    }
    const body = await postRpc(2, method, params);
    if (body.error) throw new Error(`Downstream MCP error (${body.error.code ?? 'unknown'}): ${body.error.message ?? 'failed'}`);
    return body.result;
  } finally {
    clearTimeout(timer);
  }
}

function requireApprovedProxyServer(name: string, home: string): ProxyMcpServerRecord {
  const server = readProxyRegistry(home).servers.find(s => s.name === name.trim().toLowerCase());
  if (!server) throw new Error(`Unknown MCP proxy server: ${name}`);
  if (!server.approved || server.approvedSha256 !== server.sha256) {
    throw new Error(`MCP proxy server "${server.name}" is not approved for its exact digest (${server.sha256}). Run \`skill-manager proxy approve ${server.name} --digest ${server.sha256}\`.`);
  }
  return server;
}

/**
 * Lazily discovers tool schemas across approved downstream MCP servers without loading all schemas
 * into the consuming harness's always-on prompt/tool registry.
 */
export async function discoverProxyTools(options: {
  serverName?: string;
  query?: string;
  refresh?: boolean;
  timeoutMs?: number;
  persistent?: boolean;
  idleTimeoutMs?: number;
  home?: string;
} = {}): Promise<{
  schemaVersion: 1;
  serversQueried: string[];
  totalAvailableTools: number;
  matchedTools: ProxyToolSummary[];
  estimatedAllSchemasTokens: number;
  estimatedReturnedTokens: number;
  estimatedTokensSaved: number;
  errors: { server: string; message: string }[];
}> {
  const home = options.home ?? dataHome();
  const timeoutMs = Math.max(1000, Math.min(20_000, options.timeoutMs ?? 8000));
  const approved = readProxyRegistry(home).servers.filter(s => s.approved && s.approvedSha256 === s.sha256);
  const targets = options.serverName
    ? approved.filter(s => s.name === options.serverName!.trim().toLowerCase())
    : approved;
  const cache = readProxyCache(home);
  const allTools: ProxyToolSummary[] = [];
  const errors: { server: string; message: string }[] = [];
  const cacheTtlMs = 5 * 60 * 1000;

  for (const server of targets) {
    const cached = cache.servers[server.name];
    const cacheValid = !options.refresh && cached && cached.sha256 === server.sha256 && (Date.now() - Date.parse(cached.cachedAt)) < cacheTtlMs;
    let rawTools: { name: string; description: string; inputSchema?: Record<string, unknown> }[];
    if (cacheValid) {
      rawTools = cached.tools;
    } else {
      try {
        const res = server.transport === 'stdio'
          ? await rpcOverStdio(server, 'tools/list', {}, timeoutMs, { persistent: options.persistent === true, home, ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}) })
          : await rpcOverHttp(server, 'tools/list', {}, timeoutMs);
        const list = (res && typeof res === 'object' && Array.isArray((res as { tools?: unknown }).tools))
          ? (res as { tools: Record<string, unknown>[] }).tools
          : [];
        rawTools = list
          .filter(t => typeof t?.name === 'string')
          .map(t => ({
            name: String(t.name).slice(0, 128),
            description: redactSecretsInText(typeof t.description === 'string' ? t.description : '').slice(0, 400),
            ...(t.inputSchema && typeof t.inputSchema === 'object' && !Array.isArray(t.inputSchema) ? { inputSchema: t.inputSchema as Record<string, unknown> } : {})
          }));
        cache.servers[server.name] = { sha256: server.sha256, cachedAt: new Date().toISOString(), tools: rawTools };
      } catch (err) {
        errors.push({ server: server.name, message: err instanceof Error ? err.message : 'Discovery failed.' });
        continue;
      }
    }
    const allowSet = server.allowedTools?.length ? new Set(server.allowedTools) : null;
    for (const t of rawTools) {
      if (allowSet && !allowSet.has(t.name)) continue;
      const estimatedSchemaTokens = estimateTokens(JSON.stringify(t));
      allTools.push({
        server: server.name,
        tool: t.name,
        description: t.description,
        ...(t.inputSchema ? { inputSchema: t.inputSchema } : {}),
        estimatedSchemaTokens
      });
    }
  }
  writeProxyCache(cache, home);

  const terms = options.query
    ? [...new Set((options.query.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? []).filter(w => w.length > 1))]
    : [];
  const matched = (terms.length
    ? allTools
      .map(t => {
        const hay = `${t.server} ${t.tool} ${t.description}`.toLowerCase();
        const score = terms.reduce((acc, term) => acc + (t.tool.toLowerCase().includes(term) ? 10 : hay.includes(term) ? 4 : 0), 0);
        return { item: t, score };
      })
      .filter(r => r.score > 0)
      .sort((a, b) => b.score - a.score || a.item.tool.localeCompare(b.item.tool))
      .map(r => r.item)
    : allTools
  ).slice(0, 30);

  const estimatedAllSchemasTokens = allTools.reduce((s, t) => s + t.estimatedSchemaTokens, 0);
  const estimatedReturnedTokens = matched.reduce((s, t) => s + t.estimatedSchemaTokens, 0);
  return {
    schemaVersion: 1,
    serversQueried: targets.map(s => s.name),
    totalAvailableTools: allTools.length,
    matchedTools: matched,
    estimatedAllSchemasTokens,
    estimatedReturnedTokens,
    estimatedTokensSaved: Math.max(0, estimatedAllSchemasTokens - estimatedReturnedTokens),
    errors
  };
}

/**
 * Invokes a single tool on an explicitly approved downstream MCP server, enforcing tool allowlists,
 * scrubbed env, timeout, and secret redaction on returned output.
 */
export async function callProxyTool(options: {
  serverName: string;
  toolName: string;
  arguments?: Record<string, unknown>;
  timeoutMs?: number;
  persistent?: boolean;
  idleTimeoutMs?: number;
  harness?: string;
  home?: string;
}): Promise<{
  ok: boolean;
  server: string;
  tool: string;
  result: unknown;
}> {
  const home = options.home ?? dataHome();
  const server = requireApprovedProxyServer(options.serverName, home);
  const toolName = options.toolName.trim();
  if (!toolName || toolName.length > 128) throw new Error('Invalid downstream tool name.');
  if (server.allowedTools?.length && !server.allowedTools.includes(toolName)) {
    recordAuditEvent({
      harness: options.harness ?? 'mcp-proxy',
      category: 'policy',
      action: `mcp-proxy:${server.name}/${toolName}`,
      decision: 'deny',
      reason: `Tool "${toolName}" is not in allowedTools for proxy server "${server.name}".`,
      home
    });
    throw new Error(`Tool "${toolName}" is not allowlisted for MCP proxy server "${server.name}".`);
  }
  const policy = server.toolPolicies?.[toolName] ?? server.toolPolicies?.['*'];
  if (policy) {
    if (policy.deniedArgPatterns?.length) {
      const serializedArgs = JSON.stringify(options.arguments ?? {});
      for (const pat of policy.deniedArgPatterns) {
        if (pat && pat.length <= 200 && new RegExp(pat, 'i').test(serializedArgs)) {
          recordAuditEvent({
            harness: options.harness ?? 'mcp-proxy',
            category: 'policy',
            action: `mcp-proxy:${server.name}/${toolName}`,
            decision: 'deny',
            reason: `Arguments blocked by tool policy pattern "${pat}".`,
            home
          });
          throw new Error(`Arguments for "${server.name}/${toolName}" violated tool policy.`);
        }
      }
    }
    if (typeof policy.maxCallsPerMinute === 'number' && policy.maxCallsPerMinute > 0) {
      const rateKey = `${home}::${server.name}::${toolName}`;
      const now = Date.now();
      const recent = (proxyRateWindow.get(rateKey) ?? []).filter(ts => now - ts < 60_000);
      if (recent.length >= policy.maxCallsPerMinute) {
        recordAuditEvent({
          harness: options.harness ?? 'mcp-proxy',
          category: 'policy',
          action: `mcp-proxy:${server.name}/${toolName}`,
          decision: 'deny',
          reason: `Rate limit exceeded (${policy.maxCallsPerMinute} calls/min) for ${server.name}/${toolName}.`,
          home
        });
        throw new Error(`Rate limit exceeded (${policy.maxCallsPerMinute}/min) for MCP proxy tool "${server.name}/${toolName}".`);
      }
      recent.push(now);
      proxyRateWindow.set(rateKey, recent);
    }
  }
  const timeoutMs = Math.max(1000, Math.min(30_000, options.timeoutMs ?? 15_000));
  const raw = server.transport === 'stdio'
    ? await rpcOverStdio(server, 'tools/call', { name: toolName, arguments: options.arguments ?? {} }, timeoutMs, { persistent: options.persistent === true, home, ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}) })
    : await rpcOverHttp(server, 'tools/call', { name: toolName, arguments: options.arguments ?? {} }, timeoutMs);
  const scrubbedText = redactSecretsInText(JSON.stringify(raw ?? null)).slice(0, 16_000);
  recordAuditEvent({
    harness: options.harness ?? 'mcp-proxy',
    category: 'policy',
    action: `mcp-proxy:${server.name}/${toolName}`,
    decision: 'allow',
    reason: `Invoked approved lazy MCP proxy tool ${server.name}/${toolName}.`,
    home
  });
  let parsed: unknown;
  try { parsed = JSON.parse(scrubbedText); } catch { parsed = scrubbedText; }
  return { ok: true, server: server.name, tool: toolName, result: parsed };
}
