import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns';
import { isIP } from 'node:net';
import { request as requestHttp } from 'node:http';
import { request as requestHttps } from 'node:https';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync,realpathSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { windowsPrivateAcl } from './windows_acl.js';
import { createInterface } from 'node:readline';
import { assertNoRawSecrets, redactSecretsInText } from './native_config.js';
import { parseSecretReference, resolveSecretMap } from './secrets.js';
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
  metadataTrust: 'untrusted-downstream-data';
  server: string;
  tool: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  estimatedSchemaTokens: number;
};

type ProxyRegistryFile = { version: 1; servers: ProxyMcpServerRecord[] };
type ProxyCacheEntry = { sha256: string; cachedAt: string; tools: { name: string; description: string; inputSchema?: Record<string, unknown> }[] };
type ProxyCacheFile = { version: 1; servers: Record<string, ProxyCacheEntry> };

const validName = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const validTool = /^[A-Za-z0-9_.-]{1,128}$/;
const maxBytes = 1024 * 1024;
const maxServers = 256;
const safeKey=(key:string)=>key!=='__proto__'&&key!=='prototype'&&key!=='constructor';
const sensitiveKey=(key:string)=>/authorization|cookie|password|passphrase|(?:api|access|refresh|client)[_-]?(?:key|token|secret)|token|secret/i.test(key);
const record=(value:unknown):value is Record<string,unknown>=>Boolean(value&&typeof value==='object'&&!Array.isArray(value));
const tokenPattern=/\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|sk-[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g;
function boundedText(text:string):string { return redactSecretsInText(text).replace(tokenPattern,'[REDACTED]').replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi,'Bearer [REDACTED]'); }
function cleanString(raw:unknown,max:number):string{
  if(typeof raw!=='string'||raw.length>max||/[\0\r\n]/.test(raw)||boundedText(raw)!==raw)throw new Error('Invalid or secret-bearing MCP configuration.');
  return raw;
}
function isLoopback(host:string):boolean {return host==='127.0.0.1'||host==='[::1]'||host==='::1';}
function publicIp(address:string):boolean {
  if(isIP(address)===4){const [a,b,c]=address.split('.').map(Number); return a!==undefined&&b!==undefined&&c!==undefined&&a>0&&a<224&&a!==10&&a!==127&&!(a===100&&b>=64&&b<=127)&&!(a===169&&b===254)&&!(a===172&&b>=16&&b<=31)&&!(a===192&&(b===168||b===0||b===2||(b===88&&c===99)))&&!(a===198&&(b===18||b===19||b===51))&&!(a===203&&b===0&&c===113);}
  // Only globally-routable unicast IPv6. Exclude IPv4-mapped, reserved,
  // transition (6to4/Teredo), documentation and private/link-local ranges.
  return isIP(address)===6&&/^[23][0-9a-f]{0,3}:/i.test(address)&&!/^200[12]:/i.test(address)&&!/^2001:db8:/i.test(address);
}
function normalizeEndpoint(raw:string):string {
  let url:URL;try{url=new URL(cleanString(raw,2048));}catch{throw new Error('Invalid MCP endpoint.');}
  const host=url.hostname.toLowerCase();
  if(url.username||url.password||url.search||url.hash||/[%\\]/.test(host)||host.endsWith('.')||!host||
     (url.protocol!=='https:'&&!(url.protocol==='http:'&&isLoopback(host)))||
     (!isLoopback(host)&&(host==='localhost'||host.endsWith('.localhost')||host.endsWith('.local')||(!host.includes('.')&&!host.includes(':'))||(isIP(host.replace(/^\[|\]$/g,''))&&!publicIp(host.replace(/^\[|\]$/g,''))))))throw new Error('MCP endpoint must be public HTTPS or an explicitly registered literal loopback endpoint; credentials, query, fragments and private destinations are refused.');
  return url.toString();
}
function normalizeSecretMap(raw:unknown,headers=false):Record<string,string>|undefined{
  if(raw===undefined)return undefined;
  if(!record(raw)||Object.keys(raw).length>64)throw new Error('Invalid MCP credential reference map.');
  const out:Record<string,string>=Object.create(null);
  for(const [key,value] of Object.entries(raw)){
    if(!safeKey(key)||!(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)||(headers&&/^[A-Za-z0-9-]{1,100}$/.test(key))))throw new Error('Invalid MCP credential key.');
    const name=headers?key.toLowerCase():key;
    if(Object.hasOwn(out,name)||headers&&/^(?:host|connection|transfer-encoding|content-length|content-type|accept|mcp-session-id|mcp-protocol-version|origin|referer|proxy-.*|forwarded|x-forwarded-.*)$/i.test(name))throw new Error('Conflicting or reserved MCP header.');
    if(typeof value!=='string'||value.length>1024||/[\0\r\n]/.test(value)||value!==value.trim())throw new Error('Invalid MCP credential reference.');
    let ref=false;
    try{ref=Boolean(parseSecretReference(value.replace(/^Bearer\s+/i,'')));}catch{throw new Error('Malformed MCP secret reference.');}
    if((headers||sensitiveKey(name))&&!ref)throw new Error('MCP credential/header must use an exact secret reference.');
    // A syntactically exact reference is not a raw bearer token. Preserve its
    // representation in the digest and resolve only after approval at call time.
    out[name]=ref?value:cleanString(value,1024);
  }
  assertNoRawSecrets(out,'proxy');return out;
}
function normalizePolicies(raw:unknown,allowed:Set<string>):Record<string,ProxyToolPolicy>|undefined{
  if(raw===undefined)return undefined;
  if(!record(raw)||Object.keys(raw).length>128)throw new Error('Invalid MCP tool policy.');
  const out:Record<string,ProxyToolPolicy>=Object.create(null);
  for(const [name,value] of Object.entries(raw)){
    if(!safeKey(name)||!allowed.has(name)||!record(value)||Object.keys(value).some(k=>!['mode','maxCallsPerMinute','deniedArgPatterns'].includes(k))||!['read-only','mutating'].includes(String(value.mode)))throw new Error('MCP policy must declare exact allowlisted tool and mode.');
    const policy:ProxyToolPolicy={mode:value.mode as 'read-only'|'mutating'};
    if(value.maxCallsPerMinute!==undefined){if(typeof value.maxCallsPerMinute!=='number'||!Number.isSafeInteger(value.maxCallsPerMinute)||value.maxCallsPerMinute<1||value.maxCallsPerMinute>120)throw new Error('Invalid MCP tool rate.');policy.maxCallsPerMinute=value.maxCallsPerMinute;}
    if(value.deniedArgPatterns!==undefined){if(!Array.isArray(value.deniedArgPatterns)||value.deniedArgPatterns.length>16)throw new Error('Invalid MCP argument policy.');policy.deniedArgPatterns=value.deniedArgPatterns.map(p=>{const pattern=cleanString(p,200);if(!pattern||/[(){}|*?]/.test(pattern)||/\+(?!$)/.test(pattern.replace(/\\s\+/g,'')))throw new Error('MCP argument policies allow simple literals and character classes only.');new RegExp(pattern,'i');return pattern;});}
    out[name]=policy;
  }
  return out;
}

const proxyRegistryPath = (home: string): string => join(home, 'mcp-proxy.json');
const proxyCachePath = (home: string): string => join(home, 'mcp-proxy-cache.json');

function readProxyRegistry(home: string): ProxyRegistryFile {
  const path = proxyRegistryPath(home);
  if (!existsSync(path)) return { version: 1, servers: [] };
  const stat=lstatSync(path); if(!stat.isFile()||stat.isSymbolicLink()||stat.size>maxBytes)throw new Error('Invalid MCP proxy registry file.');
  const parsed=JSON.parse(readFileSync(path,'utf8')) as ProxyRegistryFile;
  if(!parsed||parsed.version!==1||!Array.isArray(parsed.servers)||parsed.servers.length>maxServers)throw new Error('Invalid MCP proxy registry.');
  const names=new Set<string>();
  for(const row of parsed.servers){
    if(!record(row)||typeof row.name!=='string'||!validName.test(row.name)||!safeKey(row.name)||names.has(row.name))throw new Error('Invalid or duplicate MCP registry identity.');
    names.add(row.name);if(row.description!==undefined)cleanString(row.description,300);
    const normalized=normalizeSpec(row);
    const configKeys=['name','transport','command','args','url','headers','env','allowedTools','toolPolicies'] as const;
    for(const key of configKeys){if(JSON.stringify(row[key])!==JSON.stringify(normalized[key]))throw new Error('Noncanonical MCP registry record; re-register exact configuration.');}
    if(row.transport!==normalized.transport||row.sha256!==canonicalProxyHash(normalized)||typeof row.approved!=='boolean'||(row.approved?row.approvedSha256!==row.sha256:row.approvedSha256!==undefined))throw new Error('MCP registry digest or approval is invalid; re-register exact configuration.');
    if(Object.keys(row).some(key=>!['name','transport','command','args','url','headers','env','allowedTools','toolPolicies','description','sha256','approved','approvedSha256','registeredAt','approvedAt'].includes(key)))throw new Error('Unknown MCP registry field.');
  }
  return parsed;
}

function writeProxyRegistry(data: ProxyRegistryFile, home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const temp=join(home,`.mcp-proxy-${randomUUID()}.tmp`);try{writeFileSync(temp,`${JSON.stringify(data,null,2)}\n`,{mode:0o600,flag:'wx'});renameSync(temp,proxyRegistryPath(home));}finally{if(existsSync(temp))unlinkSync(temp);}
}

function readProxyCache(home: string): ProxyCacheFile {
  const path = proxyCachePath(home);
  if (!existsSync(path)) return { version: 1, servers: {} };
  try {
    const stat=lstatSync(path);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>4*maxBytes)return {version:1,servers:{}};
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as ProxyCacheFile;
    if (parsed && parsed.version === 1 && parsed.servers && typeof parsed.servers === 'object') return parsed;
  } catch { /* rebuild cache */ }
  return { version: 1, servers: {} };
}

function writeProxyCache(data: ProxyCacheFile, home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const serialized=JSON.stringify(data);if(Buffer.byteLength(serialized)>4*maxBytes)return;const temp=join(home,`.mcp-cache-${randomUUID()}.tmp`);try{writeFileSync(temp,serialized,{mode:0o600,flag:'wx'});renameSync(temp,proxyCachePath(home));}finally{if(existsSync(temp))unlinkSync(temp);}
}

function resolveEnvRefs(map?: Record<string, string>): Record<string, string> {
  try{return resolveSecretMap(map);}catch{throw new Error('MCP credential reference unavailable.');}
}

function safeChildEnv(declared?: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'NODE_ENV']) {
    if (process.env[key] !== undefined) out[key] = process.env[key];
  }
  const resolved=resolveEnvRefs(declared);if(Object.keys(resolved).length!==Object.keys(declared??{}).length)throw new Error("Required MCP credential reference unavailable.");
  return { ...out, ...resolved };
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

function normalizeSpec(options:{name:string;command?:string;args?:string[];url?:string;headers?:Record<string,string>;env?:Record<string,string>;allowedTools?:string[];toolPolicies?:Record<string,ProxyToolPolicy>}):Pick<ProxyMcpServerRecord,'name'|'transport'|'command'|'args'|'url'|'headers'|'env'|'allowedTools'|'toolPolicies'>{
  const name=options.name.trim().toLowerCase();if(!validName.test(name)||!safeKey(name))throw new Error('Invalid MCP proxy server name.');
  const hasCmd=typeof options.command==='string'&&options.command.trim().length>0,hasUrl=typeof options.url==='string'&&options.url.trim().length>0;
  if(hasCmd===hasUrl||hasCmd&&options.headers!==undefined||hasUrl&&(options.args!==undefined||options.env!==undefined))throw new Error('MCP server requires one exact transport configuration.');
  let command:string|undefined,args:string[]|undefined,url:string|undefined;
  if(hasCmd){
    command=cleanString(options.command!.trim(),1024);if(/[;|&`$<>]/.test(command))throw new Error('Unsafe MCP executable.');
    if(options.args!==undefined&&(!Array.isArray(options.args)||options.args.length>128))throw new Error('Invalid MCP arguments.');
    args=(options.args??[]).map(a=>{
      if(typeof a==='string'&&/^(?:--?|\/)(?:api[-_]?key|access[-_]?token|refresh[-_]?token|token|password|passwd|secret|client[-_]?secret|authorization|bearer|credential)(?:=|$)/i.test(a))throw new Error('MCP arguments cannot carry credentials; use references in env.');
      return cleanString(a,4096);
    });
    for(const arg of args){if(/(?:password|token|api[-_]?key|secret|authorization)=|https?:\/\/[^/ ]+@|https?:\/\/[^ ]*\?/i.test(arg))throw new Error('MCP arguments cannot carry credentials or URL queries; use references in env.');}
    assertNoRawSecrets(args,'proxy.args');
  }else url=normalizeEndpoint(options.url!.trim());
  const headers=normalizeSecretMap(options.headers,true),env=normalizeSecretMap(options.env);
  if(options.allowedTools!==undefined&&(!Array.isArray(options.allowedTools)||options.allowedTools.length>128))throw new Error('Invalid MCP allowlist.');
  const allowedTools=options.allowedTools?.map(t=>{if(typeof t!=='string'||!validTool.test(t)||!safeKey(t))throw new Error('Invalid MCP tool identity.');return t;}).sort();
  if(allowedTools&&new Set(allowedTools).size!==allowedTools.length)throw new Error('Duplicate MCP tool identity.');
  const toolPolicies=normalizePolicies(options.toolPolicies,new Set(allowedTools??[]));
  return {name,transport:hasCmd?'stdio':'http',...(command?{command,args:args??[]}:{}),...(url?{url}:{}),...(headers?{headers}:{}),...(env?{env}:{}),...(allowedTools?.length?{allowedTools}:{}),...(toolPolicies?{toolPolicies}:{})};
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
  const home=options.home??dataHome();
  const normalized=normalizeSpec(options);
  const {name,transport,command,args,url,headers,env,allowedTools,toolPolicies}=normalized;
  const sha256=canonicalProxyHash(normalized);
  const registry = readProxyRegistry(home);
  const existing = registry.servers.find(s => s.name === name);
  const stillApproved = Boolean(existing && existing.approved && existing.approvedSha256 === sha256);
  const record: ProxyMcpServerRecord = {
    name,
    transport,
    ...(command ? { command, args: args ?? [] } : {}),
    ...(url ? { url } : {}),
    ...(headers ? { headers } : {}),
    ...(env ? { env } : {}),
    ...(allowedTools ? { allowedTools } : {}),
    ...(toolPolicies ? { toolPolicies } : {}),
    ...(options.description ? { description: cleanString(options.description.trim(),300) } : {}),
    sha256,
    approved: stillApproved,
    ...(stillApproved && existing?.approvedSha256 ? { approvedSha256: existing.approvedSha256 } : {}),
    ...(stillApproved && existing?.approvedAt ? { approvedAt: existing.approvedAt } : {}),
    registeredAt: new Date().toISOString()
  };

  if (registry.servers.length>=maxServers&&!existing)throw new Error('MCP registry limit reached.');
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
  if (!expectedSha256 || record.sha256 !== expectedSha256.trim()) {
    throw new Error(`Exact MCP proxy digest required for ${record.name}: ${record.sha256}`);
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
  homeKey:string;
  poolOwner?:string;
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
  childClosed: boolean;
  retireChild: () => Promise<void>;
  retirement?: Promise<void>;
  secretValues:string[];
};

const MAX_POOLED_PROXY_SERVERS = 6;
const DEFAULT_PROXY_IDLE_MS = 120_000;
const proxyPool = new Map<string, PooledProxyEntry>();
const retiringProxyEntries = new Set<PooledProxyEntry>();

// This receipt is about the owned direct child and its stdio, not a process
// tree. Signalling or deleting a pool entry is not a close receipt.
function ownedStdioRetirement(child:ChildProcessWithoutNullStreams):()=>Promise<void>{
  let closed=false;
  let resolveClosed!:()=>void;
  const observedClose=new Promise<void>(resolve=>{resolveClosed=resolve;});
  child.once('close',()=>{closed=true;resolveClosed();});
  const waitClose=(ms:number):Promise<boolean>=>closed?Promise.resolve(true):new Promise(resolve=>{
    const timer=setTimeout(()=>resolve(false),ms);
    void observedClose.then(()=>{clearTimeout(timer);resolve(true);});
  });
  const running=()=>child.pid!==undefined&&child.exitCode===null&&child.signalCode===null&&!closed;
  return async()=>{
    try{child.stdin.end();}catch{/* require close below */}
    if(await waitClose(250))return;
    if(running())try{child.kill('SIGTERM');}catch{/* require close */}
    if(await waitClose(500))return;
    if(running())try{child.kill('SIGKILL');}catch{/* require close */}
    if(!(await waitClose(1000)))throw new Error('Owned downstream MCP child and stdio did not close after bounded retirement.');
  };
}
function removeExactProxy(entry:PooledProxyEntry):void{
  if(proxyPool.get(entry.key)===entry)proxyPool.delete(entry.key);
}
function shutdownPooledEntry(entry:PooledProxyEntry):Promise<void>{
  if(entry.retirement)return entry.retirement;
  entry.closed=true;
  if(entry.idleTimer)clearTimeout(entry.idleTimer);
  removeExactProxy(entry);
  for(const waiter of entry.pending.values())waiter.reject(new Error('Pooled downstream MCP server was closed.'));
  entry.pending.clear();
  try{entry.rl.close();}catch{/* already closed */}
  if(!entry.childClosed)retiringProxyEntries.add(entry);
  const retirement=entry.retireChild();
  entry.retirement=retirement;
  // Background eviction must not create an unhandled rejection. A failed
  // retirement stays observable and explicit pool close can retry it.
  void retirement.catch(()=>{if(entry.retirement===retirement)delete entry.retirement;});
  return retirement;
}
function evictPooledProxyServer(home:string,serverName:string):void{
  const key=resolve(home);
  for(const entry of proxyPool.values())if(entry.homeKey===key&&entry.serverName===serverName)void shutdownPooledEntry(entry);
}

export function mcpProxyPoolStats(poolOwner?:string): {
  activeSessions: number;
  retiringSessions: number;
  sessions: { serverName: string; sha256: string; calls: number; idleMs: number }[];
} {
  const now = Date.now();
  const owned=(entry:PooledProxyEntry)=>poolOwner===undefined||entry.poolOwner===poolOwner;
  const active=[...proxyPool.values()].filter(owned);
  return {
    activeSessions: active.length,
    retiringSessions: [...retiringProxyEntries].filter(owned).length,
    sessions: active.map(e => ({
      serverName: e.serverName,
      sha256: e.sha256.slice(0, 12),
      calls: e.calls,
      idleMs: Math.max(0, now - e.lastUsedMs)
    }))
  };
}

export async function closeMcpProxyPool(poolOwner?:string): Promise<void> {
  const entries=[...new Set([...proxyPool.values(),...retiringProxyEntries])].filter(entry=>poolOwner===undefined||entry.poolOwner===poolOwner);
  const completed=await Promise.allSettled(entries.map(shutdownPooledEntry));
  if(completed.some(result=>result.status==='rejected'))throw new Error('One or more owned downstream MCP sessions did not retire; cleanup is incomplete.');
}

function sendPooledRequest(
  entry: PooledProxyEntry,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number
): Promise<unknown> {
  if(entry.pending.size>=16)return Promise.reject(new Error("MCP pending request limit reached."));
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
      rej(new Error('Failed writing to downstream MCP stdin.'));
    }
  });
}

function touchPoolIdleTimer(entry: PooledProxyEntry, idleTimeoutMs: number): void {
  entry.lastUsedMs = Date.now();
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(() => { void shutdownPooledEntry(entry); }, idleTimeoutMs);
  entry.idleTimer.unref();
}

async function getOrSpawnPooledEntry(
  home: string,
  server: ProxyMcpServerRecord,
  timeoutMs: number,
  idleTimeoutMs = DEFAULT_PROXY_IDLE_MS,
  poolOwner?:string,
  cwd=process.cwd()
): Promise<PooledProxyEntry> {
  const homeKey=resolve(home);
  const key=JSON.stringify([poolOwner??null,homeKey,server.name,server.sha256,cwd]);
  const existing = proxyPool.get(key);
  if (existing && !existing.closed && !existing.child.killed && existing.child.exitCode === null) {
    touchPoolIdleTimer(existing, idleTimeoutMs);
    await existing.initialized;
    return existing;
  }
  if (!server.command) throw new Error(`Stdio proxy server "${server.name}" has no command.`);
  if(existing)await shutdownPooledEntry(existing);
  // Retiring children still consume capacity. Recheck after awaiting a
  // bounded retirement because another request may have acquired the slot.
  for(let attempts=0;proxyPool.size+retiringProxyEntries.size>=MAX_POOLED_PROXY_SERVERS;attempts++){
    if(attempts>=MAX_POOLED_PROXY_SERVERS)throw new Error('Downstream MCP process pool has no available capacity.');
    // Do not retire a different transport or registry merely to make room.
    const sameOwner=(entry:PooledProxyEntry)=>entry.poolOwner===poolOwner&&entry.homeKey===homeKey;
    const oldest=[...retiringProxyEntries].find(sameOwner)??[...proxyPool.values()].filter(sameOwner).sort((a,b)=>a.lastUsedMs-b.lastUsedMs)[0];
    if(!oldest)throw new Error('Downstream MCP process pool has no available capacity.');
    await shutdownPooledEntry(oldest);
    const current=proxyPool.get(key);
    if(current&&!current.closed&&!current.child.killed&&current.child.exitCode===null){touchPoolIdleTimer(current,idleTimeoutMs);await current.initialized;return current;}
  }
  if(requireApprovedProxyServer(server.name,home).sha256!==server.sha256)throw new Error('Downstream MCP approval changed during process retirement.');
  const current=proxyPool.get(key);
  if(current&&!current.closed&&!current.child.killed&&current.child.exitCode===null){touchPoolIdleTimer(current,idleTimeoutMs);await current.initialized;return current;}

  const env=safeChildEnv(server.env);const secretValues=Object.keys(server.env??{}).map(key=>env[key]).filter((value):value is string=>typeof value==='string');
  const child = spawn(server.command, server.args ?? [], {
    cwd,env,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false
  });
  let lineBytes=0;child.stdout.on('data',(chunk:Buffer)=>{for(const byte of chunk){lineBytes=byte===10?0:lineBytes+1;if(lineBytes>maxBytes){child.kill('SIGKILL');break;}}});
  child.stderr.resume();
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  const entry: PooledProxyEntry = {
    key,homeKey,...(poolOwner===undefined?{}:{poolOwner}),
    serverName: server.name,
    sha256: server.sha256,
    child,
    rl,
    pending,
    nextId: 1,
    initialized: Promise.resolve(),
    lastUsedMs: Date.now(),
    calls: 0,
    closed: false,childClosed:false,retireChild:ownedStdioRetirement(child),secretValues
  };

  child.on('error', err => {
    for (const w of entry.pending.values()) w.reject(new Error('Downstream MCP process failed.'));
    entry.pending.clear();
    void shutdownPooledEntry(entry);
  });
  child.stdin.on('error',()=>{void shutdownPooledEntry(entry);});
  child.on('exit', code => {
    if (entry.pending.size > 0) {
      const err = new Error(`Downstream MCP server "${server.name}" exited early (code ${code ?? 'null'}).`);
      for (const w of entry.pending.values()) w.reject(err);
      entry.pending.clear();
    }
    entry.closed=true;
    if(entry.idleTimer)clearTimeout(entry.idleTimer);
    removeExactProxy(entry);
    if(!entry.childClosed)retiringProxyEntries.add(entry);
  });
  child.once('close',()=>{
    entry.childClosed=true;entry.closed=true;
    if(entry.idleTimer)clearTimeout(entry.idleTimer);
    removeExactProxy(entry);retiringProxyEntries.delete(entry);
    for(const waiter of entry.pending.values())waiter.reject(new Error('Downstream MCP child and stdio closed.'));
    entry.pending.clear();
  });
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(trimmed) as Record<string, unknown>; } catch { return; }
    if (msg.jsonrpc==='2.0' && typeof msg.id === 'number' && entry.pending.has(msg.id)) {
      const waiter = entry.pending.get(msg.id)!;
      entry.pending.delete(msg.id);
      if (msg.error) {
        const err = msg.error as { message?: string; code?: number };
        waiter.reject(new Error('Downstream MCP request refused.'));
      } else {
        waiter.resolve(msg.result);
      }
    }
  });

  proxyPool.set(key, entry);
  touchPoolIdleTimer(entry, idleTimeoutMs);

  entry.initialized = (async () => {
    try {
      const initialized=await sendPooledRequest(entry, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'harness-buddy-proxy', version: '1.0.0' } }, timeoutMs);
      checkInitialize(initialized);
      entry.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
    } catch (err) {
      await shutdownPooledEntry(entry);
      throw err;
    }
  })();

  await entry.initialized;
  return entry;
}

// An explicit project transport supplies its already-bound canonical path.
// A global transport must use its own ordinary private data directory, not
// an ambient project cwd. Direct local callers keep their legacy cwd.
function proxyWorkingDirectory(home:string,projectPath?:string|null):string{
  const requested=resolve(projectPath===null?home:projectPath??process.cwd());
  const physical=realpathSync(requested),row=lstatSync(physical);
  if(!row.isDirectory()||row.isSymbolicLink()||(projectPath!==undefined&&physical!==requested))throw new Error('Unqualified downstream MCP working directory.');
  if(projectPath===null){
    if(process.platform==='win32')windowsPrivateAcl(physical,'directory',true);
    else if(typeof process.getuid!=='function'||row.uid!==process.getuid()||(row.mode&0o077)!==0)throw new Error('Global downstream MCP requires a private owner directory.');
  }
  return physical;
}

async function rpcOverStdio(
  server: ProxyMcpServerRecord,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
  options?: { persistent?: boolean; home?: string; idleTimeoutMs?: number;poolOwner?:string;projectPath?:string|null }
): Promise<unknown> {
  const cwd=proxyWorkingDirectory(options?.home??dataHome(),options?.projectPath);
  if (options?.persistent && options.home) {
    const entry = await getOrSpawnPooledEntry(options.home,server,timeoutMs,options.idleTimeoutMs??DEFAULT_PROXY_IDLE_MS,options.poolOwner,cwd);
    if(requireApprovedProxyServer(server.name,options.home).sha256!==server.sha256||entry.closed)throw new Error('Downstream MCP approval changed before the request.');
    entry.calls++;
    touchPoolIdleTimer(entry, options.idleTimeoutMs ?? DEFAULT_PROXY_IDLE_MS);
    return scrubValue(await sendPooledRequest(entry, method, params, timeoutMs),entry.secretValues,0,method==='tools/list');
  }
  if (!server.command) throw new Error(`Stdio proxy server "${server.name}" has no command.`);
  const env=safeChildEnv(server.env);const secretValues=Object.keys(server.env??{}).map(key=>env[key]).filter((value):value is string=>typeof value==='string');
  const child = spawn(server.command, server.args ?? [], {
    cwd,env,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false
  });
  let lineBytes=0;child.stdout.on('data',(chunk:Buffer)=>{for(const byte of chunk){lineBytes=byte===10?0:lineBytes+1;if(lineBytes>maxBytes){child.kill('SIGKILL');break;}}});
  child.stderr.resume();
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  const retireChild=ownedStdioRetirement(child);
  const failAll = (err: Error): void => {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };

  child.on('error', ()=>failAll(new Error('Downstream MCP process failed.')));
  child.stdin.on('error',()=>failAll(new Error('Downstream MCP input closed.')));
  child.on('exit', code => {
    if (pending.size > 0) failAll(new Error(`Downstream MCP server "${server.name}" exited early (code ${code ?? 'null'}).`));
  });

  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(trimmed) as Record<string, unknown>; } catch { return; }
    if (msg.jsonrpc==='2.0' && typeof msg.id === 'number' && pending.has(msg.id)) {
      const waiter = pending.get(msg.id)!;
      pending.delete(msg.id);
      if (msg.error) {
        const err = msg.error as { message?: string; code?: number };
        waiter.reject(new Error('Downstream MCP request refused.'));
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
    const initialized=await sendReq(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'harness-buddy-proxy', version: '1.0.0' } }, rem());
    checkInitialize(initialized);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
    if(options?.home&&requireApprovedProxyServer(server.name,options.home).sha256!==server.sha256)throw new Error('Downstream MCP approval changed before the request.');
    return scrubValue(await sendReq(2, method, params, rem()),secretValues,0,method==='tools/list');
  } finally {
    rl.close();
    failAll(new Error('Downstream MCP request finished.'));
    await retireChild();
  }
}

const proxyRateWindow = new Map<string, number[]>();
const supportedProtocols=new Set(['2024-11-05','2025-03-26','2025-06-18','2025-11-25']);
function checkInitialize(result:unknown):string{
  if(!record(result)||typeof result.protocolVersion!=='string'||!supportedProtocols.has(result.protocolVersion)||!record(result.capabilities))throw new Error('Downstream MCP initialization failed.');
  return result.protocolVersion;
}
function exactResponse(value:unknown,id:number):unknown{
  if(!record(value)||value.jsonrpc!=='2.0'||value.id!==id||Object.hasOwn(value,'error')||!Object.hasOwn(value,'result'))throw new Error('Downstream MCP response refused.');return value.result;
}
function parseJson(text:string):unknown{try{return JSON.parse(text);}catch{throw new Error('Invalid downstream MCP response.');}}
function findSse(text:string,id:number):{found:boolean;result?:unknown}{
  for(const frame of text.split(/\r?\n\r?\n/).slice(0,-1)){
    const lines=frame.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).replace(/^ /,''));
    if(!lines.length)continue;
    const value=parseJson(lines.join('\n'));
    if(record(value)&&value.id===id)return{found:true,result:exactResponse(value,id)};
  }
  return {found:false};
}
async function resolveBoundAddress(url:URL):Promise<{address:string;family:number}>{
  const host=url.hostname.replace(/^\[|\]$/g,'');
  if(isLoopback(host))return {address:host,family:isIP(host)};
  if(isIP(host)){if(!publicIp(host))throw new Error('Private MCP destination refused.');return{address:host,family:isIP(host)};}
  const all=await new Promise<{address:string;family:number}[]>((res,rej)=>lookup(host,{all:true},(error,rows)=>error?rej(new Error('MCP DNS lookup failed.')):res(rows)));
  if(!all.length||all.some(row=>!publicIp(row.address)))throw new Error('Private or ambiguous MCP destination refused.');
  return all[0]!;
}
async function postBoundRpc(url:URL,address:{address:string;family:number},headers:Record<string,string>,body:unknown,id:number|null,signal:AbortSignal,observeSession?:(sid:string|undefined)=>void):Promise<{result:unknown;sid?:string}>{
  const text=JSON.stringify(body);if(Buffer.byteLength(text)>maxBytes)throw new Error('Downstream MCP request exceeds limit.');
  return await new Promise((resolve,reject)=>{
    let settled=false;
    const finish=(error?:Error,result?:unknown,sid?:string)=>{if(settled)return;settled=true;if(error)reject(error);else resolve({result,...(sid?{sid}:{})});};
    const request=(url.protocol==='https:'?requestHttps:requestHttp)(url,{method:'POST',headers:{...headers,'content-length':String(Buffer.byteLength(text))},signal,agent:false,maxHeaderSize:16384,
      lookup:(_host,options,callback)=>{
        // Pin the checked DNS result through connection, preserving original host/TLS SNI.
        if(typeof options==='object'&&options.all)(callback as unknown as (e:null,rows:{address:string;family:number}[])=>void)(null,[address]);
        else callback(null,address.address,address.family);
      }
    },response=>{
      const status=response.statusCode??0;
      if(status<200||status>=300){response.destroy();finish(new Error('Downstream HTTP MCP request refused.'));return;}
      const rawSid=response.headers['mcp-session-id'];
      if(rawSid!==undefined&&(typeof rawSid!=='string'||!/^[A-Za-z0-9._~-]{1,128}$/.test(rawSid))){response.destroy();finish(new Error('Invalid downstream MCP session.'));return;}
      const sid=typeof rawSid==='string'?rawSid:undefined;
      try { observeSession?.(sid); } catch { response.destroy();finish(new Error('Downstream MCP session changed unexpectedly.'));return; }
      if(id===null){
        if(status!==202||(response.headers['content-length']!==undefined&&response.headers['content-length']!=='0')){
          response.destroy();finish(new Error('Downstream MCP notification refused.'));return;
        }
        response.destroy();finish(undefined,null,sid);return;
      }
      const content=String(response.headers['content-type']??'').toLowerCase();
      if(!content.includes('application/json')&&!content.includes('text/event-stream')){response.destroy();finish(new Error('Invalid downstream MCP content type.'));return;}
      let bytes=0;const chunks:Buffer[]=[];
      response.on('data',(chunk:Buffer)=>{if(settled)return;bytes+=chunk.length;if(bytes>maxBytes){response.destroy();finish(new Error('Downstream MCP response exceeds limit.'));return;}chunks.push(chunk);
        if(content.includes('text/event-stream'))try{const found=findSse(Buffer.concat(chunks).toString('utf8'),id);if(found.found){finish(undefined,found.result,sid);response.destroy();}}catch{response.destroy();finish(new Error('Downstream MCP event refused.'));}
      });
      response.on('end',()=>{if(settled)return;try{const text=Buffer.concat(chunks).toString('utf8');if(content.includes('text/event-stream')){const found=findSse(text,id);if(!found.found)throw new Error();finish(undefined,found.result,sid);}else finish(undefined,exactResponse(parseJson(text),id),sid);}catch{finish(new Error('Downstream MCP response refused.'));}});
      response.on('error',()=>finish(new Error('Downstream MCP response failed.')));
    });
    request.on('error',()=>finish(new Error('Downstream HTTP MCP connection failed.')));request.end(text);
  });
}
type HttpCleanup = 'closed' | 'already-absent' | 'unsupported' | 'unconfirmed';

/** Close only the session issued by the approved, DNS-pinned endpoint. */
async function closeBoundSession(url:URL,address:{address:string;family:number},headers:Record<string,string>):Promise<HttpCleanup>{
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),1000);
  try {
    return await new Promise<HttpCleanup>((resolve)=>{
      const request=(url.protocol==='https:'?requestHttps:requestHttp)(url,{
        method:'DELETE',headers:{...headers,'content-length':'0'},signal:controller.signal,agent:false,maxHeaderSize:16384,
        lookup:(_host,options,callback)=>{
          if(typeof options==='object'&&options.all)(callback as unknown as (e:null,rows:{address:string;family:number}[])=>void)(null,[address]);
          else callback(null,address.address,address.family);
        }
      },response=>{
        const status=response.statusCode??0;
        response.on('error',()=>resolve('unconfirmed'));
        resolve(status===200||status===204?'closed':status===404?'already-absent':status===405?'unsupported':'unconfirmed');
        response.destroy();
      });
      request.on('error',()=>resolve('unconfirmed'));
      request.end();
    });
  } catch {return 'unconfirmed';}
  finally {clearTimeout(timer);}
}

async function rpcOverHttp(server:ProxyMcpServerRecord,method:string,params:Record<string,unknown>,timeoutMs:number,home:string):Promise<unknown>{
  if(!server.url)throw new Error('MCP endpoint unavailable.');
  const url=new URL(normalizeEndpoint(server.url));
  const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),timeoutMs);
  let address:{address:string;family:number}|undefined;
  let headers:Record<string,string>|undefined;
  // Retain only the validated initialize response header even if its body fails.
  const session:{sid?:string}={};
  let protocol='2025-06-18';
  try{
    address=await Promise.race([resolveBoundAddress(url),new Promise<never>((_,reject)=>controller.signal.addEventListener('abort',()=>reject(new Error('MCP DNS lookup timed out.')),{once:true}))]);
    if(controller.signal.aborted)throw new Error('MCP connection timed out.');
    const resolved=resolveEnvRefs(server.headers);
    if(Object.keys(resolved).length!==Object.keys(server.headers??{}).length)throw new Error('Required MCP credential reference unavailable.');
    headers={'content-type':'application/json',accept:'application/json, text/event-stream',...resolved};
    const initialized=await postBoundRpc(url,address,headers,{jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:protocol,capabilities:{},clientInfo:{name:'harness-buddy-proxy',version:'1.0.0'}}},1,controller.signal,value=>{if(value!==undefined)session.sid=value;});
    protocol=checkInitialize(initialized.result);
    const sessionHeaders={...headers,'mcp-protocol-version':protocol,...(session.sid?{'mcp-session-id':session.sid}:{})};
    const sameSession=(value:string|undefined)=>{if(value!==undefined&&value!==session.sid)throw new Error('Downstream MCP session changed unexpectedly.');};
    await postBoundRpc(url,address,sessionHeaders,{jsonrpc:'2.0',method:'notifications/initialized'},null,controller.signal,sameSession);
    const result=await postBoundRpc(url,address,sessionHeaders,{jsonrpc:'2.0',id:2,method,params},2,controller.signal,sameSession);
    return scrubValue(result.result,Object.values(resolved),0,method==='tools/list');
  }finally{
    clearTimeout(timer);
    if(address&&headers&&session.sid){
      const status=await closeBoundSession(url,address,{...headers,'mcp-protocol-version':protocol,'mcp-session-id':session.sid});
      // A transport teardown refusal does not undo or replay an accepted tool call.
      if(status!=='closed'&&status!=='already-absent'){
        try{recordAuditEvent({harness:'mcp-proxy',category:'policy',action:'mcp-proxy-session-cleanup',decision:status,reason:'Downstream session closure not confirmed.',home});}catch{/* non-blocking audit */}
      }
    }
  }
}

function scrubValue(raw:unknown,secrets:string[]=[],depth=0,metadata=false):unknown{
  if(depth>12){if(metadata)throw new Error('MCP metadata too deep.');return '[REDACTED_DEPTH]';}
  if(typeof raw==='string'){let value=raw;for(const secret of secrets){if(secret){value=value.split(secret).join('[REDACTED]');const bare=secret.replace(/^Bearer\s+/i,'');if(bare)value=value.split(bare).join('[REDACTED]');}}const cleaned=boundedText(value);if(metadata&&(cleaned!==raw||cleaned.length>16000))throw new Error('Unsafe downstream MCP metadata.');return cleaned.slice(0,16000);}
  if(Array.isArray(raw)){if(metadata&&raw.length>512)throw new Error('MCP metadata too large.');return raw.slice(0,metadata?512:256).map(value=>scrubValue(value,secrets,depth+1,metadata));}
  if(record(raw)){if(metadata&&Object.keys(raw).length>256)throw new Error('MCP metadata too large.');const out:Record<string,unknown>=Object.create(null);for(const [k,v] of Object.entries(raw).slice(0,256)){if(metadata&&(!safeKey(k)||boundedText(k)!==k||secrets.some(secret=>secret&&k.includes(secret))))throw new Error('Unsafe MCP metadata key.');if(!safeKey(k))continue;out[boundedText(k)]=!metadata&&sensitiveKey(k)?'[REDACTED]':scrubValue(v,secrets,depth+1,metadata);}return out;}
  return raw;
}
function projectSchema(raw:unknown):Record<string,unknown>|undefined{
  if(raw===undefined)return undefined;
  let nodes=0;
  const visit=(node:unknown,depth:number):unknown=>{
    if(depth>8||++nodes>256||!record(node))throw new Error('Unsupported MCP input schema.');
    const out:Record<string,unknown>=Object.create(null);
    for(const [key,value] of Object.entries(node)){
      if(!safeKey(key))throw new Error('Unsafe schema key.');
      if(['title','description','$comment'].includes(key)){if(typeof value!=='string'||boundedText(value)!==value)throw new Error('Unsafe schema annotation.');continue;}
      if(['default','examples','example','$ref','$defs','definitions'].includes(key))throw new Error('Unsupported unsafe schema metadata.');
      if(key==='properties'){if(!record(value)||Object.keys(value).length>64)throw new Error('Invalid schema properties.');const props:Record<string,unknown>=Object.create(null);for(const [name,child] of Object.entries(value)){if(!safeKey(name)||name.length>128||boundedText(name)!==name)throw new Error('Invalid schema property.');props[name]=visit(child,depth+1);}out[key]=props;}
      else if(['allOf','anyOf','oneOf','prefixItems'].includes(key)){if(!Array.isArray(value)||value.length>16)throw new Error('Invalid schema alternatives.');out[key]=value.map(v=>visit(v,depth+1));}
      else if(['items','not','additionalProperties'].includes(key)){out[key]=typeof value==='boolean'?value:visit(value,depth+1);}
      else if(['required','enum','type'].includes(key)){if(typeof value==='string'){if(value.length>128||boundedText(value)!==value)throw new Error('Invalid schema value.');out[key]=value;}else if(Array.isArray(value)&&value.length<=64&&value.every(v=>typeof v==='string'&&v.length<=128&&boundedText(v)===v||typeof v==='number'||typeof v==='boolean'||v===null))out[key]=value;else throw new Error('Invalid schema value.');}
      else if(['minLength','maxLength','minimum','maximum','exclusiveMinimum','exclusiveMaximum','minItems','maxItems','minProperties','maxProperties','multipleOf'].includes(key)&&typeof value==='number'&&Number.isFinite(value))out[key]=value;
      else if(key==='uniqueItems'&&typeof value==='boolean')out[key]=value;
      else if(['pattern','format'].includes(key)&&typeof value==='string'&&value.length<=200&&boundedText(value)===value)out[key]=value;
      else if(key==='const'&&(typeof value==='string'&&value.length<=128&&boundedText(value)===value||typeof value==='number'||typeof value==='boolean'||value===null))out[key]=value;
      else throw new Error('Unsupported MCP schema keyword.');
    }
    return out;
  };
  const projected=visit(raw,0) as Record<string,unknown>;
  if(Buffer.byteLength(JSON.stringify(projected))>32768)throw new Error('MCP schema exceeds limit.');return projected;
}
function projectTools(raw:unknown,allowed:ReadonlySet<string>):ProxyCacheEntry['tools']{
  if(!Array.isArray(raw)||raw.length>512)throw new Error('Invalid or oversized downstream MCP tool list.');
  const seen=new Set<string>();const tools:ProxyCacheEntry['tools']=[];
  for(const value of raw){
    if(!record(value)||typeof value.name!=='string'||!validTool.test(value.name)||!safeKey(value.name)||seen.has(value.name))throw new Error('Invalid or duplicate downstream MCP tool identity.');
    seen.add(value.name);if(!allowed.has(value.name))continue;
    const description=typeof value.description==='string'?boundedText(value.description).slice(0,400):'';
    const inputSchema=projectSchema(value.inputSchema);
    tools.push({name:value.name,description,...(inputSchema?{inputSchema}:{})});
  }
  return tools;
}

/** Local registry inventory; never launches a server, resolves tokens or claims authentication. */
export function listProxyServerMetadata(home=dataHome()):{name:string;transport:'stdio'|'http';status:'configured'|'approved'|'tool-discovery-observed';toolNames:string[];authenticated:'unverified' }[]{
  const cache=readProxyCache(home);
  return readProxyRegistry(home).servers.map(server=>{
    const approved=server.approved&&server.approvedSha256===server.sha256;
    const entry=cache.servers[server.name];let names:string[]=[];let observed=false;
    if(approved&&entry&&entry.sha256===server.sha256&&Date.now()-Date.parse(entry.cachedAt)>=0&&Date.now()-Date.parse(entry.cachedAt)<300000){
      try{names=projectTools(entry.tools,new Set(server.allowedTools??[])).map(t=>t.name);observed=true;}catch{/* invalid metadata */}
    }
    return {name:server.name,transport:server.transport,status:observed?'tool-discovery-observed':approved?'approved':'configured',toolNames:names,authenticated:'unverified'};
  });
}

function requireApprovedProxyServer(name: string, home: string): ProxyMcpServerRecord {
  const server = readProxyRegistry(home).servers.find(s => s.name === name.trim().toLowerCase());
  if (!server) throw new Error(`Unknown MCP proxy server: ${name}`);
  if (!server.approved || server.approvedSha256 !== server.sha256) {
    throw new Error(`MCP proxy server "${server.name}" is not approved for its exact digest (${server.sha256}). Run \`harness-buddy proxy approve ${server.name} --digest ${server.sha256}\`.`);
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
  poolOwner?:string;
  projectPath?:string|null;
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
  const timeoutMs = Math.max(1000, Math.min(20_000, Number.isFinite(options.timeoutMs)?options.timeoutMs!:8000));
  const approved = readProxyRegistry(home).servers.filter(s => s.approved && s.approvedSha256 === s.sha256);
  const targets = (options.serverName
    ? approved.filter(s => s.name === options.serverName!.trim().toLowerCase())
    : approved).filter(s=>Boolean(s.allowedTools?.length)).slice(0,16);
  const cache = readProxyCache(home);
  const allTools: ProxyToolSummary[] = [];
  const errors: { server: string; message: string }[] = [];
  const cacheTtlMs = 5 * 60 * 1000;

  for (const server of targets) {
    const cached = cache.servers[server.name];
    const cacheValid = !options.refresh && cached && cached.sha256 === server.sha256 && (Date.now() - Date.parse(cached.cachedAt)) >= 0 && (Date.now() - Date.parse(cached.cachedAt)) < cacheTtlMs;
    let rawTools: { name: string; description: string; inputSchema?: Record<string, unknown> }[];
    if (cacheValid) {
      try{rawTools=projectTools(cached.tools,new Set(server.allowedTools??[]));}catch{delete cache.servers[server.name];errors.push({server:server.name,message:"Cached MCP tool metadata refused."});continue;}
    } else {
      try {
        const res = server.transport === 'stdio'
          ? await rpcOverStdio(server, 'tools/list', {}, timeoutMs, { persistent: options.persistent === true, home, ...(options.poolOwner===undefined?{}:{poolOwner:options.poolOwner}),...(options.projectPath===undefined?{}:{projectPath:options.projectPath}), ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}) })
          : await rpcOverHttp(server, 'tools/list', {}, timeoutMs, home);
        if(!record(res)||!Array.isArray(res.tools)||res.nextCursor!==undefined)throw new Error('Incomplete downstream MCP tool list.');
        rawTools=projectTools(res.tools,new Set(server.allowedTools??[]));
        cache.servers[server.name] = { sha256: server.sha256, cachedAt: new Date().toISOString(), tools: rawTools };
      } catch (err) {
        delete cache.servers[server.name];
        errors.push({ server: server.name, message: 'Approved MCP tool discovery failed or requires authentication.' });
        continue;
      }
    }
    const allowSet = new Set(server.allowedTools??[]);
    for (const t of rawTools) {
      if (!allowSet.has(t.name)) continue;
      const estimatedSchemaTokens = estimateTokens(JSON.stringify(t));
      allTools.push({
        metadataTrust: 'untrusted-downstream-data',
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
  poolOwner?:string;
  projectPath?:string|null;
  harness?: string;
  mutationDigest?: string;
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
  if (!validTool.test(toolName)||toolName!==options.toolName) throw new Error('Invalid downstream tool name.');
  if (!server.allowedTools?.includes(toolName)) {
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
  const policy = server.toolPolicies?.[toolName];
  if(!policy?.mode)throw new Error('Exact tool policy mode required; re-register and approve this tool.');
  if(policy.mode==='mutating'&&!(options.harness==='cli'&&options.mutationDigest===server.sha256))throw new Error('Mutating MCP calls require explicit local CLI confirmation for the exact digest.');
  if(Buffer.byteLength(JSON.stringify(options.arguments??{}))>65536)throw new Error('MCP call arguments exceed limit.');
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
  const timeoutMs = Math.max(1000, Math.min(30_000, Number.isFinite(options.timeoutMs)?options.timeoutMs!:15000));
  let raw:unknown;
  try{raw=server.transport==='stdio'?await rpcOverStdio(server,'tools/call',{name:toolName,arguments:options.arguments??{}},timeoutMs,{persistent:options.persistent===true,home,...(options.poolOwner===undefined?{}:{poolOwner:options.poolOwner}),...(options.projectPath===undefined?{}:{projectPath:options.projectPath}),...(options.idleTimeoutMs!==undefined?{idleTimeoutMs:options.idleTimeoutMs}:{})}):await rpcOverHttp(server,'tools/call',{name:toolName,arguments:options.arguments??{}},timeoutMs,home);}catch{throw new Error('Approved downstream MCP call failed or was refused.');}
  const scrubbedText=JSON.stringify(scrubValue(raw??null)).slice(0,16000);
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
