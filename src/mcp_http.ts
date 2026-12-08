import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { dispatchMcpRequest } from './mcp.js';
import { SkillSessions } from './skill_sessions.js';
import { dataHome } from './store.js';

const allowedLoopbackHosts = new Set(['127.0.0.1', 'localhost', '::1']);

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
 * Loopback-only Streamable HTTP MCP endpoint (`127.0.0.1` only) protected by a constant-time
 * Bearer token. Rejects non-loopback bind hosts and enforces the same runtime/admin tool boundary.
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

  const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
    const payload = `${JSON.stringify(body)}\n`;
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(payload);
  };

  const server = createServer((req, res) => {
    void (async () => {
      const urlPath = (req.url ?? '/').split('?')[0];
      if (req.method === 'GET' && urlPath === '/health') {
        sendJson(res, 200, { ok: true, transport: 'streamable-http', mode });
        return;
      }
      if (!bearerMatches(req.headers.authorization, token)) {
        sendJson(res, 401, { error: 'Unauthorized: valid Bearer token required.' });
        return;
      }
      if (req.method !== 'POST' || urlPath !== '/mcp') {
        sendJson(res, 404, { error: 'Not found; POST JSON-RPC 2.0 requests to /mcp.' });
        return;
      }
      try {
        const raw = await readBody(req);
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const response = await dispatchMcpRequest(parsed, { home, mode, skillSessions, harness: 'mcp-http' });
        if (response === null) {
          res.writeHead(202);
          res.end();
          return;
        }
        sendJson(res, 200, response);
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
    close: () => new Promise<void>(res => server.close(() => res()))
  };
}
