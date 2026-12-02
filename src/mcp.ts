import { createInterface } from 'node:readline';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { resolveSkills } from './resolver.js';
import { readTrustedSkillResource, trustedSkill } from './skills.js';
import { dataHome, searchIndex } from './store.js';

const tools = [
  { name: 'skill_search', description: 'Search runtime-trusted skills by keyword.', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false }, annotations: { readOnlyHint: true } },
  { name: 'skill_resolve', description: 'Resolve a task to a small, context-bounded set of runtime-trusted skills.', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false }, annotations: { readOnlyHint: true } },
  { name: 'skill_load', description: 'Load instructions from a hash-verified, runtime-trusted skill.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false }, annotations: { readOnlyHint: true } },
  { name: 'skill_read_resource', description: 'Read a declared, permitted resource from a trusted skill package.', inputSchema: { type: 'object', properties: { id: { type: 'string' }, path: { type: 'string' } }, required: ['id', 'path'], additionalProperties: false }, annotations: { readOnlyHint: true } }
];
const legacyVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const modernVersion = '2026-07-28';
const toolBudget = 6_000;
const maxConcurrentToolCalls = 8;
type Request = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

if (!isMainThread && workerData?.skillManagerMcpTool) {
  const data = workerData as { params: Record<string, unknown>; home: string };
  void callTool(data.params, data.home).then(value => parentPort?.postMessage(value), error => parentPort?.postMessage({ content: [{ type: 'text', text: error instanceof Error ? error.message : 'Tool call failed.' }], isError: true }));
}

export async function runMcpServer(home = dataHome()): Promise<void> {
  let initialized = false;
  let sessionTokens = 0;
  const active = new Map<string, Worker>();
  const cancelled = new Set<string>();
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const tasks = new Set<Promise<void>>();
  for await (const line of input) {
    const task = processLine(line);
    tasks.add(task);
    void task.finally(() => tasks.delete(task));
  }
  await Promise.allSettled(tasks);

  async function processLine(line: string): Promise<void> {
    let value: unknown;
    try { value = JSON.parse(line) as unknown; }
    catch { process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error.' } })}\n`); return; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request.' } })}\n`);
      return;
    }
    const request = value as Request;
    if (request.jsonrpc !== '2.0' || typeof request.method !== 'string' || (Object.hasOwn(request, 'id') && !['string', 'number'].includes(typeof request.id) && request.id !== null)) {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: typeof request.id === 'string' || typeof request.id === 'number' ? request.id : null, error: { code: -32600, message: 'Invalid request.' } })}\n`);
      return;
    }
    const hasId = Object.hasOwn(request, 'id');
    if (!hasId && request.method === 'notifications/cancelled') {
      const requestId = request.params?.requestId;
      if (typeof requestId === 'string' || typeof requestId === 'number') {
        const key = JSON.stringify(requestId);
        const worker = active.get(key);
        if (worker) { cancelled.add(key); active.delete(key); void worker.terminate(); }
      }
      return;
    }
    const requestKey = JSON.stringify(request.id);
    try {
      if (!hasId) return;
      const respond = (result: unknown): void => { process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`); };
      const metadata = request.params?._meta as Record<string, unknown> | undefined;
      const modern = metadata?.['io.modelcontextprotocol/protocolVersion'] === modernVersion;
      if (metadata?.['io.modelcontextprotocol/protocolVersion'] !== undefined && !modern) {
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32022, message: 'Unsupported protocol version.', data: { supported: [modernVersion, ...legacyVersions] } } })}\n`);
      } else if (modern && (!metadata?.['io.modelcontextprotocol/clientCapabilities'] || typeof metadata['io.modelcontextprotocol/clientCapabilities'] !== 'object' || Array.isArray(metadata['io.modelcontextprotocol/clientCapabilities']))) {
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32602, message: 'Modern MCP requests require client capabilities metadata.' } })}\n`);
      } else if (request.method === 'server/discover' && modern) {
        respond({ resultType: 'complete', supportedVersions: [modernVersion], capabilities: { tools: {} }, _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'skill-manager', version: '0.1.0' } }, instructions: 'Search and resolve within strict context budgets. Loading instructions and reading supporting resources follow separate local trust permissions.', ttlMs: 0, cacheScope: 'private' });
      }
      else if (request.method === 'initialize') {
        const requested = request.params?.protocolVersion;
        const protocolVersion = typeof requested === 'string' && legacyVersions.includes(requested) ? requested : legacyVersions[0];
        initialized = true;
        respond({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'skill-manager', version: '0.1.0' }, instructions: 'Use bounded search and resolution. Skill content is returned only when runtime-trusted; supporting resources require separate permission.' });
      } else if (request.method === 'ping') respond({});
      else if (!initialized && !modern) process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32002, message: 'Server not initialized.' } })}\n`);
      else if (request.method === 'tools/list') respond({ ...(modern ? { resultType: 'complete', ttlMs: 0, cacheScope: 'private' } : {}), tools });
      else if (request.method === 'tools/call') {
        if (active.has(requestKey)) { process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32600, message: 'Duplicate in-flight request ID.' } })}\n`); return; }
        if (active.size >= maxConcurrentToolCalls) { process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'Too many concurrent tool calls.' } })}\n`); return; }
        if (sessionTokens >= toolBudget) { respond({ ...(modern ? { resultType: 'complete' } : {}), content: [], isError: true }); return; }
        const worker = new Worker(new URL(import.meta.url), { workerData: { skillManagerMcpTool: true, params: request.params ?? {}, home } });
        active.set(requestKey, worker);
        const result = await new Promise<{ content: { type: 'text'; text: string }[]; isError?: boolean }>((resolveResult, reject) => {
          worker.once('message', resolveResult);
          worker.once('error', reject);
          worker.once('exit', code => reject(new Error(`MCP tool worker exited before returning a result (code ${code}).`)));
        }).catch(error => {
          if (active.get(requestKey) === worker) active.delete(requestKey);
          if (cancelled.delete(requestKey)) return undefined;
          throw error;
        });
        if (!result) return;
        if (active.get(requestKey) === worker) active.delete(requestKey);
        if (cancelled.delete(requestKey)) return;
        const outputTokens = Math.ceil(Buffer.byteLength(result.content.map(item => item.text).join('\n'), 'utf8') / 4);
        const remaining = toolBudget - sessionTokens;
        if (outputTokens > remaining) {
          sessionTokens = toolBudget;
          respond({ ...(modern ? { resultType: 'complete' } : {}), content: [{ type: 'text', text: remaining >= 8 ? 'MCP session output budget exhausted.' : '' }], isError: true });
        } else {
          sessionTokens += outputTokens;
          respond({ ...(modern ? { resultType: 'complete' } : {}), ...result, isError: result.isError ?? false });
        }
      }
      else process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found.' } })}\n`);
    } catch (error) {
      if (cancelled.delete(requestKey)) return;
      if (hasId) process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: error instanceof Error ? error.message : 'Internal error.' } })}\n`);
    }
  }
}

async function callTool(params: Record<string, unknown>, home: string): Promise<{ content: { type: 'text'; text: string }[]; isError?: boolean }> {
  const args = typeof params.arguments === 'object' && params.arguments !== null ? params.arguments as Record<string, unknown> : {};
  try {
    if (params.name === 'skill_search' && typeof args.query === 'string') {
      return result(JSON.stringify(searchIndex(args.query, 10, home, true)));
    }
    if (params.name === 'skill_resolve' && typeof args.query === 'string') return result(JSON.stringify(resolveSkills(args.query, { budget: 6000, maxCandidates: 5, home })));
    if (params.name === 'skill_load' && typeof args.id === 'string') return bounded(trustedSkill(args.id, home).content);
    if (params.name === 'skill_read_resource' && typeof args.id === 'string' && typeof args.path === 'string') return bounded(readTrustedSkillResource(args.id, args.path, home));
    throw new Error('Unknown tool or invalid arguments.');
  } catch (error) { return { ...result(error instanceof Error ? error.message : 'Tool call failed.'), isError: true }; }
}

function result(text: string): { content: { type: 'text'; text: string }[] } { return { content: [{ type: 'text', text }] }; }
function bounded(text: string): ReturnType<typeof result> {
  if (Math.ceil(Buffer.byteLength(text, 'utf8') / 4) > toolBudget) throw new Error(`Tool output exceeds the ${toolBudget}-token per-call context budget.`);
  return result(text);
}
