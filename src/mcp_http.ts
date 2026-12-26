import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { assertBoundMcpProject, bindMcpProject, closeMcpTransportPools, dispatchMcpRequest, type McpProjectBinding } from './mcp.js';
import { SkillSessions } from './skill_sessions.js';
import { dataHome } from './store.js';

const allowedLoopbackHosts = new Set(['127.0.0.1', 'localhost', '::1']);
const MAX_HTTP_SESSIONS = 64;
const MAX_SESSION_STREAMS=2;
const SESSION_IDLE_MS=5*60_000;
const MAX_SESSION_AGE_MS=60*60_000;

type StreamableSession = {
  id: string;
  createdAt: number;
  lastSeenAt: number;
  streams: Set<ServerResponse>;
  protocol:string;
  initialized:boolean;
  busy:boolean;
  skillSessions:SkillSessions;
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
    req.on('error',()=>rej(new Error('Invalid request body.')));req.on('aborted',()=>rej(new Error('Request aborted.')));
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
  projectBinding?: McpProjectBinding;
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
  // Shared listeners default to global, never the daemon launch directory.
  const projectBinding = options.projectBinding ?? bindMcpProject(null);
  assertBoundMcpProject(projectBinding);
  const token = options.token?.trim() || randomBytes(24).toString('hex');
  if(!/^[A-Za-z0-9._~+/=-]{32,256}$/.test(token))throw new Error('HTTP MCP requires a strong bearer token.');
  const urlHost=host==='::1'?'[::1]':host;
  let expectedAuthority='';
  let expectedOrigin='';
  const httpSessions = new Map<string, StreamableSession>();
  const activeRequests = new Set<Promise<void>>();
  const retirements = new Map<string, Promise<void>>();
  let closing = false;
  let closePromise: Promise<void> | undefined;

  const sendJson = (res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void => {
    const payload = `${JSON.stringify(body)}\n`;
    if(Buffer.byteLength(payload)>1024*1024){res.writeHead(413,{'cache-control':'no-store'});res.end();return;}
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders });
    res.end(payload);
  };

  const broadcastNotification = (sessionId: string, event: string, payload: unknown): number => {
    const session = httpSessions.get(sessionId);
    if (!session) return 0;
    if(!/^[a-zA-Z0-9_.-]{1,64}$/.test(event))return 0;
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    if(Buffer.byteLength(frame)>65536)return 0;
    let sent = 0;
    for (const stream of session.streams) {
      try { if(stream.writableLength>65536){stream.end();session.streams.delete(stream);continue;} stream.write(frame); sent++; } catch { session.streams.delete(stream); }
    }
    return sent;
  };

  const retire=(session:StreamableSession):Promise<void>=>{
    const existing = retirements.get(session.id);
    if (existing) return existing;
    for(const stream of session.streams)try{stream.end();}catch{/* ignore */}
    session.streams.clear();httpSessions.delete(session.id);
    const retirement=closeMcpTransportPools(session.id);
    retirements.set(session.id,retirement);
    // Retain failed retirement receipts for server shutdown; never silently report success.
    void retirement.then(()=>retirements.delete(session.id),()=>{});
    return retirement;
  };
  const expire=()=>{const now=Date.now();for(const session of httpSessions.values())if(!session.busy&&(now-session.lastSeenAt>SESSION_IDLE_MS||now-session.createdAt>MAX_SESSION_AGE_MS))void retire(session).catch(()=>{});};
  const expiry=setInterval(expire,30_000);expiry.unref();
  const server = createServer((req, res) => {
    const request = (async () => {
      if(closing){sendJson(res,503,{error:'HTTP MCP server is closing.'});return;}
      expire();
      if(req.headers.host!==expectedAuthority||req.headers.origin!==undefined&&req.headers.origin!==expectedOrigin){sendJson(res,403,{error:'HTTP MCP origin refused.'});return;}
      const urlPath = req.url ?? '/';
      if (req.method === 'GET' && urlPath === '/health') {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (!bearerMatches(req.headers.authorization, token)) {
        // Reject before consuming an unauthenticated body. The connection is
        // deliberately non-reusable; a later authenticated request must use
        // a fresh connection rather than racing the unread rejected request.
        sendJson(res, 401, { error: 'Unauthorized: valid Bearer token required.' }, {'connection':'close'});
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
        const session=incomingSessionId?httpSessions.get(incomingSessionId):undefined;
        if(!session||!session.initialized){sendJson(res,404,{error:'Unknown or uninitialized MCP session.'});return;}
        if(req.headers['mcp-protocol-version']!==session.protocol){sendJson(res,400,{error:'MCP protocol version mismatch.'});return;}
        if(session.streams.size>=MAX_SESSION_STREAMS){sendJson(res,429,{error:'MCP session stream limit reached.'});return;}
        session.lastSeenAt = Date.now();
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-store',
          connection: 'keep-alive',
          'mcp-session-id': session.id
        });
        session.streams.add(res);
        res.write(`event: ready\ndata: ${JSON.stringify({ sessionId: session.id })}\n\n`);
        const ping = setInterval(() => {
          try { if(res.writableLength>65536){res.end();clearInterval(ping);}else res.write(': keepalive\n\n'); } catch { clearInterval(ping); }
        }, 25_000);
        ping.unref();
        res.on('close', () => {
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
        if(session.busy){sendJson(res,409,{error:'MCP session request already pending.'});return;}
        try{await retire(session);}catch{sendJson(res,500,{error:'MCP session cleanup is incomplete.'});return;}
        sendJson(res, 200, { closed: true, sessionId: incomingSessionId });
        return;
      }

      // POST /mcp -> JSON-RPC 2.0 request/notification with Mcp-Session-Id support
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed; use POST, GET, or DELETE on /mcp.' });
        return;
      }

      let active:StreamableSession|undefined;
      try {
        if(!String(req.headers['content-type']??'').startsWith('application/json')){sendJson(res,415,{error:'JSON-RPC content type required.'});return;}
        const parsed=JSON.parse(await readBody(req)) as Record<string,unknown>;
        if(!parsed||Array.isArray(parsed)||parsed.jsonrpc!=='2.0'||typeof parsed.method!=='string'){sendJson(res,400,{error:'Invalid JSON-RPC request.'});return;}
        if(closing){sendJson(res,503,{error:'HTTP MCP server is closing.'});return;}
        const method=parsed.method;
        if(method==='initialize'){
          if(incomingSessionId||!Object.hasOwn(parsed,'id')||httpSessions.size+retirements.size>=MAX_HTTP_SESSIONS){sendJson(res,400,{error:'MCP initialization refused.'});return;}
          const skillSessions=new SkillSessions(Date.now,home);
          const response=await dispatchMcpRequest(parsed,{home,mode,skillSessions,harness:'mcp-http',projectBinding});
          const protocol=(response?.result as {protocolVersion?:unknown}|undefined)?.protocolVersion;
          if(typeof protocol!=='string'||response?.error){sendJson(res,400,{error:'MCP initialization refused.'});return;}
          if(closing||httpSessions.size+retirements.size>=MAX_HTTP_SESSIONS){sendJson(res,503,{error:'MCP initialization refused.'});return;}
          const id=randomUUID();const now=Date.now();httpSessions.set(id,{id,protocol,initialized:false,busy:false,createdAt:now,lastSeenAt:now,streams:new Set(),skillSessions});
          sendJson(res,200,response,{'mcp-session-id':id});return;
        }
        const session=incomingSessionId?httpSessions.get(incomingSessionId):undefined;
        if(!session){sendJson(res,404,{error:'Missing or unknown MCP session.'});return;}
        if(req.headers['mcp-protocol-version']!==session.protocol){sendJson(res,400,{error:'MCP protocol version mismatch.'});return;}
        if(method==='notifications/initialized'&&!Object.hasOwn(parsed,'id')&&!session.initialized){session.initialized=true;session.lastSeenAt=Date.now();res.writeHead(202,{'mcp-session-id':session.id});res.end();return;}
        if(!session.initialized){sendJson(res,409,{error:'MCP initialization must finish before requests.'});return;}
        if(session.busy){sendJson(res,429,{error:'MCP session request already pending.'});return;}
        active=session;session.busy=true;session.lastSeenAt=Date.now();
        const response=await dispatchMcpRequest(parsed,{home,mode,skillSessions:session.skillSessions,harness:'mcp-http',projectBinding,poolOwner:session.id});
        const extraHeaders={'mcp-session-id':session.id};
        if(response===null){res.writeHead(202,extraHeaders);res.end();return;}
        if(method==='tools/call')broadcastNotification(session.id,'tool_result',{completed:true});
        sendJson(res,200,response,extraHeaders);
      } catch {
        if(!res.headersSent)sendJson(res,400,{jsonrpc:'2.0',id:null,error:{code:-32700,message:'MCP request failed.'}});
      } finally {if(active){active.busy=false;active.lastSeenAt=Date.now();}}

    })();
    activeRequests.add(request);
    void request.then(()=>activeRequests.delete(request),()=>activeRequests.delete(request));
  });

  server.requestTimeout=15_000;server.headersTimeout=10_000;server.maxConnections=128;
  await new Promise<void>((res, rej) => {
    server.once('error', rej);
    server.listen(options.port ?? 0, host, () => res());
  });
  const addr = server.address() as { port: number };
  expectedAuthority=`${urlHost}:${addr.port}`;expectedOrigin=`http://${expectedAuthority}`;
  return {
    server,
    host,
    port: addr.port,
    url: `${expectedOrigin}/mcp`,
    token,
    broadcastNotification,
    close: () => closePromise ??= (async () => {
      closing=true;clearInterval(expiry);
      // Stop admissions and owned SSE streams before waiting for actual admitted work.
      for(const session of httpSessions.values()){
        for(const stream of session.streams)try{stream.end();}catch{/* ignore */}
        session.streams.clear();
      }
      const stopped=new Promise<void>((resolve,reject)=>server.close(error=>error?reject(new Error('HTTP MCP listener did not close.')):resolve()));
      const listener=await Promise.allSettled([stopped]);
      await Promise.allSettled([...activeRequests]);
      const cleanup=await Promise.allSettled([...retirements.values(),...[...httpSessions.values()].map(retire)]);
      if([...listener,...cleanup].some(result=>result.status==='rejected'))throw new Error('HTTP MCP shutdown is incomplete.');
    })()
  };
}
