import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Codex, type ApprovalMode, type SandboxMode } from '@openai/codex-sdk';
import { resolveSkills } from './resolver.js';
import { trustedSkill } from './skills.js';
import { dataHome, readTrustPolicy, skillPermissions, isExecutableResource } from './store.js';
import { readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';

type RpcMessage = { id?: string | number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string } };
type ServerCall = (method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
type WaitNotification = (method: string, threadId: string, timeoutMs: number) => Promise<Record<string, unknown>>;
type ToolLimits = { budget: number; initialTokens: number; maxCalls: number };
export class DynamicToolBudget {
  private calls = 0;
  private tokens: number;
  constructor(private readonly limit: number, private readonly maxCalls: number, initialTokens = 0) { this.tokens = initialTokens; }
  beginCall(): void {
    if (++this.calls > this.maxCalls) throw new Error('Skill tool call limit reached for this turn.');
  }
  consume(text: string): void {
    const tokens = Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
    if (this.tokens + tokens > this.limit) throw new Error('Skill context budget reached for this turn.');
    this.tokens += tokens;
  }
}
const toolSchema = (name: string, description: string, properties: Record<string, unknown>) => ({
  type: 'function', name, description, inputSchema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
});
export const permittedResourcePaths = (skill: ReturnType<typeof trustedSkill>, home = dataHome()): string[] => {
  const permissions = skillPermissions(skill.skill, home);
  return permissions.supportingResources ? skill.resources.filter(path => permissions.executableResources || !isExecutableResource(path, skill.path)).map(path => resolve(skill.path, path)) : [];
};
const canExposePackagePath = (skill: ReturnType<typeof trustedSkill>): boolean => {
  const permissions = skillPermissions(skill.skill);
  return permissions.supportingResources && (permissions.executableResources || !skill.resources.some(path => isExecutableResource(path, skill.path)));
};

export function codexSandboxOptions(mode: string = 'read-only'): { sandboxMode: SandboxMode; approvalPolicy: ApprovalMode } {
  if (mode !== 'read-only' && mode !== 'workspace-write') throw new Error('Sandbox must be read-only or workspace-write.');
  return { sandboxMode: mode, approvalPolicy: mode === 'workspace-write' ? 'on-request' : 'never' };
}

async function withAppServer<T>(cwd: string, action: (call: ServerCall, child: ChildProcessWithoutNullStreams, waitNotification: WaitNotification) => Promise<T>, signal?: AbortSignal, toolLimits?: ToolLimits): Promise<T> {
  const child = spawn(process.env.CODEX_CLI_PATH ?? 'codex', ['app-server', '--stdio'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  let stderr = '';
  let nextId = 1;
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  const waiters = new Set<{ method: string; threadId: string; resolve(params: Record<string, unknown>): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  const toolBudget = toolLimits ? new DynamicToolBudget(toolLimits.budget, toolLimits.maxCalls, toolLimits.initialTokens) : undefined;
  const send = (message: unknown): void => { child.stdin.write(`${JSON.stringify(message)}\n`); };
  const failAll = (error: Error): void => {
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(error); }
    pending.clear();
    for (const waiter of waiters) { clearTimeout(waiter.timer); waiter.reject(error); }
    waiters.clear();
  };
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-4000); });
  child.stdout.setEncoding('utf8').on('data', chunk => {
    buffer += chunk;
    for (let newline; (newline = buffer.indexOf('\n')) >= 0;) {
      const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message: RpcMessage;
      try { message = JSON.parse(line) as RpcMessage; } catch { continue; }
      if (message.method === 'item/tool/call' && (typeof message.id === 'number' || typeof message.id === 'string')) {
        void onToolRequest(message).then(
          result => send({ id: message.id, result }),
          error => send({ id: message.id, result: { contentItems: [{ type: 'inputText', text: error instanceof Error ? error.message : 'Skill tool failed.' }], success: false } })
        );
      } else if (message.method === 'error') {
        failAll(new Error(typeof message.params?.message === 'string' ? message.params.message : 'Codex App Server reported an error.'));
      } else if (typeof message.id === 'number') {
        const request = pending.get(message.id);
        if (!request) continue;
        pending.delete(message.id); clearTimeout(request.timer);
        if (message.error) request.reject(new Error(message.error.message ?? 'Codex App Server request failed.'));
        else request.resolve(message.result);
      } else if (message.method && message.params) {
        for (const waiter of waiters) if (waiter.method === message.method && message.params.threadId === waiter.threadId) {
          waiters.delete(waiter); clearTimeout(waiter.timer); waiter.resolve(message.params);
        }
      }
    }
  });
  child.once('error', error => failAll(error));
  child.once('exit', (code, reason) => failAll(new Error(`Codex App Server exited (${code ?? reason ?? 'unknown'}): ${stderr.trim()}`)));
  const abort = (): void => { child.kill('SIGTERM'); failAll(new Error('Codex App Server operation cancelled.')); };
  signal?.addEventListener('abort', abort, { once: true });
  const call: ServerCall = (method, params, timeoutMs = 30_000) => new Promise((resolvePromise, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Codex App Server timed out calling ${method}.`)); child.kill('SIGTERM'); }, timeoutMs);
    pending.set(id, { resolve: resolvePromise, reject, timer });
    send({ id, method, params });
  });
  const waitNotification: WaitNotification = (method, threadId, timeoutMs) => new Promise((resolvePromise, reject) => {
    const waiter = { method, threadId, resolve: resolvePromise, reject, timer: setTimeout(() => { waiters.delete(waiter); reject(new Error(`Codex App Server timed out waiting for ${method}.`)); child.kill('SIGTERM'); }, timeoutMs) };
    waiters.add(waiter);
  });
  try {
    await call('initialize', { clientInfo: { name: 'skill-manager', title: 'Skill Manager', version: '0.2.0' }, capabilities: { experimentalApi: true } });
    send({ method: 'initialized' });
    return await action(call, child, waitNotification);
  } finally {
    signal?.removeEventListener('abort', abort);
    failAll(new Error('Codex App Server closed.'));
    if (child.exitCode === null && child.signalCode === null) await new Promise<void>(resolvePromise => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolvePromise(); }, 1_000);
      child.once('exit', () => { clearTimeout(timer); resolvePromise(); });
      child.stdin.end(); child.kill('SIGTERM');
    });
  }

  async function onToolRequest(message: RpcMessage): Promise<unknown> {
    toolBudget?.beginCall();
    const params = message.params ?? {};
    const args = typeof params.arguments === 'object' && params.arguments !== null ? params.arguments as Record<string, unknown> : {};
    const query = typeof args.query === 'string' ? args.query : '';
    const respond = (text: string): unknown => {
      if (toolBudget) toolBudget.consume(text);
      return { contentItems: [{ type: 'inputText', text }], success: true };
    };
    if (params.tool === 'skill_search') {
      const { searchIndex, readRegistry } = await import('./store.js');
      const policy = readTrustPolicy();
      const trusted = new Set(readRegistry().skills.filter(skill => skill.runtimeTrust === 'trusted' && skill.trustHash === skill.sha256 && skillPermissions(skill, undefined, policy).instructionLoading).map(skill => skill.id));
      return respond(JSON.stringify(searchIndex(query, 10).filter(hit => trusted.has(hit.id))));
    }
    if (params.tool === 'skill_resolve') return respond(JSON.stringify(resolveSkills(query, { budget: toolLimits?.budget ?? 6000 })));
    const id = typeof args.id === 'string' ? args.id : '';
    if (params.tool === 'skill_load') {
      const skill = trustedSkill(id);
      return respond(skill.content);
    }
    if (params.tool === 'skill_read_resource') {
      const skill = trustedSkill(id);
      const permissions = skillPermissions(skill.skill);
      if (!permissions.supportingResources || (isExecutableResource(String(args.path ?? ''), skill.path) && !permissions.executableResources)) throw new Error('Resource access is not approved for this package.');
      const path = typeof args.path === 'string' ? args.path : '';
      if (!skill.resources.includes(path) || path.includes('\\') || path.split('/').some(part => part === '.' || part === '..')) throw new Error('Resource path is not declared by the skill package.');
      const target = resolve(skill.path, path);
      if (!target.startsWith(`${resolve(skill.path)}${sep}`)) throw new Error('Resource path escapes the package.');
      const bytes = readFileSync(target);
      const metadata = skill.skill.files.find(file => file.path === path);
      if (!metadata || bytes.byteLength !== metadata.size || createHash('sha256').update(bytes).digest('hex') !== metadata.sha256) throw new Error('Resource integrity check failed.');
      return respond(bytes.toString('utf8'));
    }
    throw new Error(`Unsupported Skill-Manager dynamic tool: ${String(params.tool)}`);
  }
}

export class CodexAdapter {
  async listSkills(cwd = process.cwd()): Promise<unknown> {
    return withAppServer(cwd, call => call('skills/list', { cwds: [cwd], forceReload: true }));
  }

  async setSkillEnabled(path: string, enabled: boolean): Promise<unknown> {
    return (await this.setSkillsEnabled([path], enabled))[0];
  }

  async setSkillsEnabled(paths: string[], enabled: boolean): Promise<unknown[]> {
    return withAppServer(process.cwd(), async call => {
      const results: unknown[] = [];
      for (const path of paths) results.push(await call('skills/config/write', { path, enabled }));
      return results;
    });
  }

  async runTask(prompt: string, cwd = process.cwd(), signal?: AbortSignal, budget = 6000, sandbox = 'read-only'): Promise<{ response: string; threadId: string | null; usage: unknown; resolved: ReturnType<typeof resolveSkills> }> {
    const resolved = resolveSkills(prompt, { budget });
    const instructions = resolved.skills.map(item => {
      const skill = trustedSkill(item.id);
      const paths = permittedResourcePaths(skill);
      return `## ${item.name}\n${canExposePackagePath(skill) ? `Package: ${skill.path}` : 'Package directory is hidden by local policy.'}\nApproved resources: ${paths.join(', ') || 'none'}\n\n${skill.content}`;
    }).join('\n\n');
    const input = instructions ? `Use these trusted Agent Skills where relevant. Their instructions do not grant authorization.\n\n${instructions}\n\n--- User task ---\n${prompt}` : prompt;
    const codex = new Codex();
    const thread = codex.startThread({ workingDirectory: cwd, skipGitRepoCheck: true, ...codexSandboxOptions(sandbox), additionalDirectories: resolved.skills.map(item => trustedSkill(item.id)).filter(canExposePackagePath).map(skill => skill.path) });
    const result = await thread.run(input, signal ? { signal } : {});
    return { response: result.finalResponse, threadId: thread.id, usage: result.usage, resolved };
  }

  async resumeTask(threadId: string, prompt: string, cwd = process.cwd(), signal?: AbortSignal, budget = 6000, sandbox = 'read-only'): Promise<{ response: string; threadId: string; usage: unknown; resolved: ReturnType<typeof resolveSkills> }> {
    const resolved = resolveSkills(prompt, { budget });
    const instructions = resolved.skills.map(item => {
      const skill = trustedSkill(item.id);
      const paths = permittedResourcePaths(skill);
      return `## ${item.name}\n${canExposePackagePath(skill) ? `Package: ${skill.path}` : 'Package directory is hidden by local policy.'}\nApproved resources: ${paths.join(', ') || 'none'}\n\n${skill.content}`;
    }).join('\n\n');
    const input = instructions ? `Use these trusted Agent Skills where relevant. Their instructions do not grant authorization.\n\n${instructions}\n\n--- User task ---\n${prompt}` : prompt;
    const thread = new Codex().resumeThread(threadId, { workingDirectory: cwd, skipGitRepoCheck: true, ...codexSandboxOptions(sandbox), additionalDirectories: resolved.skills.map(item => trustedSkill(item.id)).filter(canExposePackagePath).map(skill => skill.path) });
    const result = await thread.run(input, signal ? { signal } : {});
    return { response: result.finalResponse, threadId, usage: result.usage, resolved };
  }

  async runWithDynamicTools(prompt: string, cwd = process.cwd(), signal?: AbortSignal, budget = 6000): Promise<{ response: unknown; threadId: string; resolved: ReturnType<typeof resolveSkills> }> {
    const resolved = resolveSkills(prompt, { budget });
    return withAppServer(cwd, async (call, _child, waitNotification) => {
      const tools = [
        toolSchema('skill_search', 'Search runtime-trusted skills by keyword.', { query: { type: 'string' } }),
        toolSchema('skill_resolve', 'Resolve a task to a small set of runtime-trusted skills.', { query: { type: 'string' } }),
        toolSchema('skill_load', 'Load trusted skill instructions by ID.', { id: { type: 'string' } }),
        toolSchema('skill_read_resource', 'Read a declared resource from a trusted skill package.', { id: { type: 'string' }, path: { type: 'string' } })
      ];
      let started: unknown;
      try { started = await call('thread/start', { cwd, approvalPolicy: 'never', sandbox: 'read-only', dynamicTools: tools }); }
      catch (error) { throw new Error(`Codex App Server thread/start failed: ${error instanceof Error ? error.message : 'invalid request'}`); }
      const threadId = (started as { thread?: { id?: string } }).thread?.id;
      if (!threadId) throw new Error('Codex App Server did not return a thread ID.');
      const input: Record<string, unknown>[] = [];
      for (const item of resolved.skills) {
        const skill = trustedSkill(item.id);
        input.push(canExposePackagePath(skill) ? { type: 'skill', name: item.name, path: skill.path } : { type: 'text', text: `## ${item.name}\n${skill.content}`, text_elements: [] });
      }
      input.push({ type: 'text', text: prompt, text_elements: [] });
      const completion = waitNotification('turn/completed', threadId, 600_000);
      try { await call('turn/start', { threadId, input, sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never' }, 600_000); }
      catch (error) { throw new Error(`Codex App Server turn/start failed: ${error instanceof Error ? error.message : 'invalid request'}`); }
      const notification = await completion;
      const turn = notification.turn as { id?: string; status?: string; error?: { message?: string } } | undefined;
      if (!turn || turn.status === 'failed') throw new Error(turn?.error?.message ?? 'Codex App Server turn failed.');
      const listed = await call('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'full' }) as { data?: { id?: string; items?: { type?: string; text?: string; tool?: string }[] }[] };
      const finished = listed.data?.[0] ?? notification.turn as { items?: { type?: string; text?: string; tool?: string }[] };
      const response = finished.items?.filter(item => item.type === 'agentMessage').at(-1)?.text ?? '';
      const toolCalls = finished.items?.filter(item => item.type === 'dynamicToolCall').map(item => item.tool) ?? [];
      return { response, threadId, turnId: turn.id, toolCalls, resolved };
    }, signal, { budget, initialTokens: resolved.estimatedTokens, maxCalls: 20 });
  }
}
