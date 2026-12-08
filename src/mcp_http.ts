import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { dispatchMcpRequest } from './mcp.js';
import { SkillSessions } from './skill_sessions.js';
import { dataHome } from './store.js';

const allowedLoopbackHosts = new Set(['127.0.0.1', 'localhost', '::1']);
const MAX_HTTP_SESSIONS = 64;

type StreamableSession = {
  id: string;
  createdAt: number;
  lastSeenAt: number;
  streams: Set<ServerResponse>;
};

function readBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<string> {
  return new Promise((res, rej) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) { req.destroy(); rej(new Error('HTTP MCP request body exceeds 1 MiB limit.')); return; }
      chunks.push(chunk);
    });
    req.on('end', () => res(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rej);
  });
}

function bearerMatches(headerValue: string | undefined, expectedToken: string): boolean {
  if (!headerValue) return false;
  const match = /^Bearer\s+(\S+)$/i.exec(headerValue.trim());
  if (!match?.[1]) return false;
  const actual = Buffer.from(match[1], 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  return actual.byteLength === expected.byteLength && timingSafeEqual(actual, expected);
}

/**
 * Full loopback-only MCP Streamable HTTP endpoint (`127.0.0.1`, `::1`, `localhost`) with:
 * - Constant-time Bearer token auth
 * - `Mcp-Session-Id` lifecycle across `POST /mcp`, `GET /mcp` (SSE notifications), and `DELETE /mcp`
 * - Same runtime/admin tool boundary as stdio MCP
 */
export async function startMcpHttpServer(options: {
  host?: string;
  port?: number;
  token?: string;
  home?: string;
  mode?: 'runtime' | 'admin';
} = {}): Promise<{
  server: Server;
  host: string;
  port: number;
  url: string;
  token: string;
  broadcastNotification: (sessionId: string, event: string, payload: unknown) => number;
  close: () => Promise<void>;
}> {
  const host = (options.host ?? '127.0.0.1').trim();
  if (!allowedLoopbackHosts.has(host)) {
    throw new Error(`HTTP MCP server only binds to loopback (127.0.0.1, ::1, localhost); refused "${host}".`);
  }
  const home = options.home ?? dataHome();
  const mode = options.mode ?? 'runtime';
  const token = options.token?.trim() || randomBytes(24).toString('hex');
  const skillSessions = new SkillSessions(Date.now, home);
  const httpSessions = new Map<string, StreamableSession>();

  const sendJson = (res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void => {
    const payload = `${JSON.stringify(body)}\n`;
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders });
    res.end(payload);
  };

  const broadcastNotification = (sessionId: string, event: string, payload: unknown): number => {
    const session = httpSessions.get(sessionId);
    if (!session) return 0;
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    let sent = 0;
    for (const stream of session.streams) {
      try { stream.write(frame); sent++; } catch { session.streams.delete(stream); }
    }
    return sent;
  };

  const evictIfFull = (): void => {
    if (httpSessions.size < MAX_HTTP_SESSIONS) return;
    const oldest = [...httpSessions.values()].sort((a, b) => a.lastSeenAt - b.lastSeenAt)[0];
    if (oldest) {
      for (const stream of oldest.streams) { try { stream.end(); } catch { /* ignore */ } }
      httpSessions.delete(oldest.id);
    }
  };

  const server = createServer((req, res) => {
    void (async () => {
      const urlPath = (req.url ?? '/').split('?')[0];
      if (req.method === 'GET' && urlPath === '/health') {
        sendJson(res, 200, { ok: true, transport: 'streamable-http', mode, activeSessions: httpSessions.size });
        return;
      }
      if (!bearerMatches(req.headers.authorization, token)) {
        sendJson(res, 401, { error: 'Unauthorized: valid Bearer token required.' });
        return;
      }
      if (urlPath !== '/mcp') {
        sendJson(res, 404, { error: 'Not found; use POST, GET (SSE), or DELETE on /mcp.' });
        return;
      }

      const incomingSessionId = typeof req.headers['mcp-session-id'] === 'string'
        ? req.headers['mcp-session-id'].trim()
        : undefined;

      // GET /mcp -> Server-Sent Events stream for server notifications & keepalive
      if (req.method === 'GET') {
        if (incomingSessionId && !httpSessions.has(incomingSessionId)) {
          sendJson(res, 404, { error: `Unknown Mcp-Session-Id: ${incomingSessionId}` });
          return;
        }
        let session = incomingSessionId ? httpSessions.get(incomingSessionId)! : undefined;
        if (!session) {
          evictIfFull();
          const newId = randomUUID();
          session = { id: newId, createdAt: Date.now(), lastSeenAt: Date.now(), streams: new Set() };
          httpSessions.set(newId, session);
        }
        session.lastSeenAt = Date.now();
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-store',
          connection: 'keep-alive',
          'mcp-session-id': session.id
        });
        session.streams.add(res);
        res.write(`event: ready\ndata: ${JSON.stringify({ sessionId: session.id, mode })}\n\n`);
        const ping = setInterval(() => {
          try { res.write(': keepalive\n\n'); } catch { clearInterval(ping); }
        }, 25_000);
        ping.unref();
        req.on('close', () => {
          clearInterval(ping);
          session?.streams.delete(res);
        });
        return;
      }

      // DELETE /mcp -> Close Streamable HTTP session and tear down SSE subscribers
      if (req.method === 'DELETE') {
        if (!incomingSessionId || !httpSessions.has(incomingSessionId)) {
          sendJson(res, 404, { error: 'Missing or unknown Mcp-Session-Id header.' });
          return;
        }
        const session = httpSessions.get(incomingSessionId)!;
        for (const stream of session.streams) {
          try { stream.end(); } catch { /* ignore */ }
        }
        session.streams.clear();
        httpSessions.delete(incomingSessionId);
        sendJson(res, 200, { closed: true, sessionId: incomingSessionId });
        return;
      }

      // POST /mcp -> JSON-RPC 2.0 request/notification with Mcp-Session-Id support
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed; use POST, GET, or DELETE on /mcp.' });
        return;
      }

      try {
        const raw = await readBody(req);
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        let sessionId = incomingSessionId;
        if (parsed.method === 'initialize' && !sessionId) {
          evictIfFull();
          sessionId = randomUUID();
          httpSessions.set(sessionId, { id: sessionId, createdAt: Date.now(), lastSeenAt: Date.now(), streams: new Set() });
        } else if (sessionId) {
          const existing = httpSessions.get(sessionId);
          if (!existing) {
            sendJson(res, 404, { jsonrpc: '2.0', id: null, error: { code: -32001, message: `Unknown Mcp-Session-Id: ${sessionId}` } });
            return;
          }
          existing.lastSeenAt = Date.now();
        }

        const response = await dispatchMcpRequest(parsed, { home, mode, skillSessions, harness: 'mcp-http' });
        const extraHeaders: Record<string, string> = sessionId ? { 'mcp-session-id': sessionId } : {};
        if (response === null) {
          res.writeHead(202, extraHeaders);
          res.end();
          return;
        }
        if (sessionId && parsed.method === 'tools/call') {
          const toolName = (parsed.params as { name?: unknown } | undefined)?.name;
          if (typeof toolName === 'string') {
            broadcastNotification(sessionId, 'tool_result', { tool: toolName, timestamp: new Date().toISOString() });
          }
        }
        sendJson(res, 200, response, extraHeaders);
      } catch (err) {
        sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: err instanceof Error ? err.message : 'Invalid JSON-RPC request.' } });
      }
    })();
  });

  await new Promise<void>((res, rej) => {
    server.once('error', rej);
    server.listen(options.port ?? 0, host, () => res());
  });
  const addr = server.address() as { port: number };
  return {
    server,
    host,
    port: addr.port,
    url: `http://${host}:${addr.port}/mcp`,
    token,
    broadcastNotification,
    close: async () => {
      for (const session of httpSessions.values()) {
        for (const stream of session.streams) { try { stream.end(); } catch { /* ignore */ } }
        session.streams.clear();
      }
      httpSessions.clear();
      await new Promise<void>(res => server.close(() => res()));
    }
  };
}
