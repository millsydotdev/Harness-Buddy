import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import type { ApprovalMode, SandboxMode } from '@openai/codex-sdk';
import { resolveSkills } from './resolver.js';
import { loadTrustedSkill, readTrustedSkillResource, trustedSkill, trustedSkillResourcePaths } from './skills.js';
import { dataHome, estimateTokens, recordSkillToolTrace, searchIndex, skillPermissions, isExecutableResource, skillToolTraceDetails, type SkillToolTrace } from './store.js';
import { resolve } from 'node:path';
import { searchSkillBatch } from './routing.js';
import { activeAssistantRule } from './guidance.js';
import { SkillSessions } from './skill_sessions.js';
import { projectStatus } from './project.js';
import { PRODUCT_VERSION } from './product.js';

type RpcMessage = { id?: string | number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string } };
type ServerCall = (method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
type WaitNotification = (method: string, threadId: string, timeoutMs: number) => Promise<Record<string, unknown>>;
type ToolLimits = { budget: number; initialTokens: number; maxCalls: number; runId?: string; caseId?: string; onTrace?: (trace: SkillToolTrace) => void };
export class DynamicToolBudget {
  private calls = 0;
  private tokens: number;
  constructor(private readonly limit: number, private readonly maxCalls: number, initialTokens = 0) { this.tokens = initialTokens; }
  beginCall(): void {
    if (++this.calls > this.maxCalls) throw new Error('Skill tool call limit reached for this turn.');
  }
  consume(text: string): void {
    const tokens = estimateTokens(text);
    if (this.tokens + tokens > this.limit) throw new Error('Skill context budget reached for this turn.');
    this.tokens += tokens;
  }
  get usedTokens(): number { return this.tokens; }
  get limitTokens(): number { return this.limit; }
}
const toolSchema = (name: string, description: string, properties: Record<string, unknown>) => ({
  type: 'function', name, description, inputSchema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
});
export const permittedResourcePaths = (skill: ReturnType<typeof trustedSkill>, home = dataHome()): string[] => {
  return trustedSkillResourcePaths(skill, home).map(path => resolve(skill.path, path));
};
const canExposePackagePath = (skill: ReturnType<typeof trustedSkill>): boolean => {
  const permissions = skillPermissions(skill.skill);
  return permissions.supportingResources && (permissions.executableResources || !skill.resources.some(path => isExecutableResource(path, skill.path)));
};
export function agentWorkflowInstruction(skillCount: number, stages: string[]): string {
  if (skillCount < 2) return '';
  const stageOrder = stages.length ? ` Follow the selected skill stages in order: ${stages.join(' → ')}.` : '';
  return `For work using multiple skill areas, the current assistant completes research, implementation, and review in this chat. This workflow has no delegation or agent-dispatch path.${stageOrder}`;
}
function renderedSkillContext(resolved: ReturnType<typeof resolveSkills>): string {
  const instructions = resolved.skills.map(item => {
    const skill = trustedSkill(item.id, dataHome(), item.logicalId);
    const paths = permittedResourcePaths(skill);
    return `## ${item.name}${item.stage ? ` — ${item.stage}` : ''}\n${canExposePackagePath(skill) ? `Package: ${skill.path}` : 'Package directory is hidden by local policy.'}\nApproved resources: ${paths.join(', ') || 'none'}\n\n${skill.content}`;
  }).join('\n\n');
  const workflow = agentWorkflowInstruction(resolved.skills.length, resolved.stages.map(item => item.stage));
  return instructions ? `${activeAssistantRule} Use these trusted Agent Skills where relevant.${workflow ? `\n${workflow}` : ''}\n\n${instructions}` : '';
}

export function codexTextPage(text: string, metadata: Record<string, unknown>, checksumField: string, offset: number, budget: number): string {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= text.length) throw new Error('Text offset is outside the content.');
  if (offset > 0 && /[\uD800-\uDBFF]/.test(text[offset - 1]!) && /[\uDC00-\uDFFF]/.test(text[offset]!)) throw new Error('Text offset splits a Unicode character.');
  const checksum = createHash('sha256').update(text).digest('hex');
  const page = (end: number): string => JSON.stringify({ ...metadata, [checksumField]: checksum, offset, totalCharacters: text.length, chunk: text.slice(offset, end), nextOffset: end < text.length ? end : null, complete: end === text.length });
  let low = offset + 1;
  let high = text.length;
  let best = '';
  while (low <= high) {
    let end = Math.floor((low + high) / 2);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!) && /[\uDC00-\uDFFF]/.test(text[end]!)) end--;
    if (end < low) { low++; continue; }
    if (end <= offset) { low = offset + 2; continue; }
    const candidate = page(end);
    if (estimateTokens(candidate) <= budget) { best = candidate; low = end + 1; }
    else high = end - 1;
  }
  if (!best) throw new Error('Could not fit a skill page within the remaining context budget.');
  return best;
}

export function codexSandboxOptions(mode: string = 'read-only'): { sandboxMode: SandboxMode; approvalPolicy: ApprovalMode } {
  if (mode !== 'read-only' && mode !== 'workspace-write') throw new Error('Sandbox must be read-only or workspace-write.');
  return { sandboxMode: mode, approvalPolicy: mode === 'workspace-write' ? 'on-request' : 'never' };
}

async function loadCodexSdk(): Promise<typeof import('@openai/codex-sdk')> {
  try { return await import('@openai/codex-sdk'); }
  catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND') throw new Error('This operation requires @openai/codex-sdk. Install it explicitly alongside Skill-Manager with `npm install --global @openai/codex-sdk@^0.172.0`; core and Codex App Server operations do not require it.');
    throw error;
  }
}

async function withAppServer<T>(cwd: string, action: (call: ServerCall, child: ChildProcessWithoutNullStreams, waitNotification: WaitNotification) => Promise<T>, signal?: AbortSignal, toolLimits?: ToolLimits): Promise<T> {
  const child = spawn(process.env.CODEX_CLI_PATH ?? 'codex', ['app-server', '--stdio'], { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, SKILL_MANAGER_SKIP_PROMPT_HOOK: '1' } });
  let buffer = '';
  let stderr = '';
  let nextId = 1;
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  const waiters = new Set<{ method: string; threadId: string; resolve(params: Record<string, unknown>): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  const toolBudget = toolLimits ? new DynamicToolBudget(toolLimits.budget, toolLimits.maxCalls, toolLimits.initialTokens) : undefined;
  const skillSessions = new SkillSessions();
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
    await call('initialize', { clientInfo: { name: 'skill-manager', title: 'Skill Manager', version: PRODUCT_VERSION }, capabilities: { experimentalApi: true } });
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
    const params = message.params ?? {};
    const args = typeof params.arguments === 'object' && params.arguments !== null ? params.arguments as Record<string, unknown> : {};
    const query = typeof args.query === 'string' ? args.query : '';
    const tool = typeof params.tool === 'string' ? params.tool : 'unknown';
    let output = '';
    let success = false;
    const respond = (text: string, afterConsume?: () => void): unknown => {
      if (toolBudget) toolBudget.consume(text);
      afterConsume?.();
      output = text;
      success = true;
      return { contentItems: [{ type: 'inputText', text }], success: true };
    };
    try {
      toolBudget?.beginCall();
      if (tool === 'skill_search') {
        if (typeof args.query === 'string' && args.queries === undefined) return respond(JSON.stringify(searchIndex(query, 20, dataHome(), true)));
        if (args.query === undefined && Array.isArray(args.queries)) return respond(JSON.stringify({ results: searchSkillBatch(args.queries, dataHome()) }));
        throw new Error('Provide either one query or a batch of focused queries.');
      }
      if (tool === 'skill_resolve') {
        const available = Math.max(1, (toolBudget?.limitTokens ?? toolLimits?.budget ?? 6000) - (toolBudget?.usedTokens ?? 0));
        let resolveBudget = available;
        let response: string;
        while (true) {
          const resolved = resolveSkills(query, { budget: resolveBudget, ...(Array.isArray(args.requiredSkills) ? { requiredSkills: args.requiredSkills as import('./resolver.js').RequiredSkillSelector[] } : {}) });
          response = JSON.stringify({ resolutionStatus: resolved.resolutionStatus, recommendationStatus: resolved.recommendationStatus, requirements: resolved.requirements, recommendations: resolved.recommendations, skills: resolved.skills.map(({ id, logicalId, name, score, estimatedTokens, reasons, dependencies, dependencyEdges, resourcePaths, required }) => ({ id, logicalId, name, score, estimatedTokens, reasons, dependencies, dependencyEdges, resourcePaths, required })), stages: resolved.stages, dependencyPlan: resolved.dependencyPlan });
          const reserved = estimateTokens(response) + resolved.skills.reduce((total, skill) => total + estimateTokens(JSON.stringify(loadTrustedSkill(skill.id, dataHome(), skill.logicalId))), 0);
          if (reserved <= available) break;
          const nextBudget = Math.min(resolveBudget - 1, resolved.estimatedTokens - (reserved - available));
          if (nextBudget < 1 || nextBudget >= resolveBudget) throw new Error('Skill resolution metadata leaves no room for the selected skill context.');
          resolveBudget = nextBudget;
        }
        return respond(response);
      }
      if (tool === 'project_status') return respond(JSON.stringify(projectStatus(cwd)));
      if (tool === 'skill_session_start') return respond(JSON.stringify(skillSessions.start(projectStatus(cwd).projectId)));
      if (tool === 'skill_session_status') {
        const verified = new Map<string, ReturnType<typeof trustedSkill>>();
        return respond(JSON.stringify(skillSessions.status(args.sessionId, 0, 20, read => {
          try {
            const key = `${read.skillId}\0${read.logicalId ?? ''}`;
            const skill = verified.get(key) ?? trustedSkill(read.skillId, dataHome(), read.logicalId);
            verified.set(key, skill);
            if (read.kind === 'package') return createHash('sha256').update(JSON.stringify(loadTrustedSkill(read.skillId, dataHome(), read.logicalId))).digest('hex') === read.sha256 ? 'authorized' : 'identity-changed';
            if (read.kind === 'instructions') return createHash('sha256').update(skill.content).digest('hex') === read.sha256 ? 'authorized' : 'identity-changed';
            const metadata = skill.skill.files.find(file => file.path === read.path);
            return loadTrustedSkill(read.skillId, dataHome(), read.logicalId).resourcePaths.includes(read.path ?? '') && metadata?.sha256 === read.sha256 ? 'authorized' : 'revoked';
          } catch (error) { return error instanceof Error && /integrity|changed|hash/i.test(error.message) ? 'identity-changed' : 'revoked'; }
        })));
      }
      const id = typeof args.id === 'string' ? args.id : '';
      if (['skill_load', 'skill_load_v1', 'skill_read_resource'].includes(tool)) skillSessions.require(args.sessionId);
      if (tool === 'skill_load') {
        const logicalId = typeof args.logicalId === 'string' ? args.logicalId : undefined;
        const text = trustedSkill(id, dataHome(), logicalId).content;
        return respond(text, () => skillSessions.record(args.sessionId as string, tool, args, text));
      }
      if (tool === 'skill_load_v1') {
        const logicalId = typeof args.logicalId === 'string' ? args.logicalId : undefined;
        const packageText = JSON.stringify(loadTrustedSkill(id, dataHome(), logicalId));
        const offset = args.offset;
        if (offset === undefined && estimateTokens(packageText) <= (toolBudget?.limitTokens ?? 6000) - (toolBudget?.usedTokens ?? 0)) return respond(packageText, () => skillSessions.record(args.sessionId as string, tool, args, packageText));
        if (offset !== undefined && (!Number.isSafeInteger(offset) || (offset as number) < 0)) throw new Error('Skill package offset must be a non-negative integer.');
        const text = codexTextPage(packageText, { formatVersion: 1, id }, 'packageSha256', offset === undefined ? 0 : offset as number, (toolBudget?.limitTokens ?? 6000) - (toolBudget?.usedTokens ?? 0));
        return respond(text, () => skillSessions.record(args.sessionId as string, tool, args, text));
      }
      if (tool === 'skill_read_resource') {
        const path = typeof args.path === 'string' ? args.path : '';
        const resource = readTrustedSkillResource(id, path, dataHome(), typeof args.logicalId === 'string' ? args.logicalId : undefined);
        const offset = args.offset;
        if (offset === undefined && estimateTokens(resource) <= (toolBudget?.limitTokens ?? 6000) - (toolBudget?.usedTokens ?? 0)) return respond(resource, () => skillSessions.record(args.sessionId as string, tool, args, resource));
        if (offset !== undefined && (!Number.isSafeInteger(offset) || (offset as number) < 0)) throw new Error('Resource offset must be a non-negative integer.');
        const text = codexTextPage(resource, { formatVersion: 1, id, path }, 'resourceSha256', offset === undefined ? 0 : offset as number, (toolBudget?.limitTokens ?? 6000) - (toolBudget?.usedTokens ?? 0));
        return respond(text, () => skillSessions.record(args.sessionId as string, tool, args, text));
      }
      throw new Error(`Unsupported Skill-Manager dynamic tool: ${tool}`);
    } finally {
      if (toolLimits) {
        const trace = {
          runId: toolLimits.runId ?? randomUUID(),
          ...(toolLimits.caseId ? { caseId: toolLimits.caseId } : {}),
          harness: 'codex',
          tool,
          ...skillToolTraceDetails(tool, args, output),
          budgetUsedTokens: toolBudget?.usedTokens ?? 0,
          budgetLimitTokens: toolBudget?.limitTokens ?? toolLimits.budget,
          success
        };
        try { toolLimits.onTrace?.(recordSkillToolTrace(trace)); } catch { /* Tracing never blocks a harness tool call. */ }
      }
    }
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
    const { Codex } = await loadCodexSdk();
    const resolved = resolveSkills(prompt, { budget });
    const context = renderedSkillContext(resolved);
    resolved.estimatedTokens = estimateTokens(context);
    if (resolved.estimatedTokens > budget) throw new Error('Rendered trusted skill context exceeds the configured context budget.');
    const input = context ? `${context}\n\n--- User task ---\n${prompt}` : prompt;
    const codex = new Codex();
    const thread = codex.startThread({ workingDirectory: cwd, skipGitRepoCheck: true, ...codexSandboxOptions(sandbox), additionalDirectories: resolved.skills.map(item => trustedSkill(item.id, dataHome(), item.logicalId)).filter(canExposePackagePath).map(skill => skill.path) });
    const result = await thread.run(input, signal ? { signal } : {});
    return { response: result.finalResponse, threadId: thread.id, usage: result.usage, resolved };
  }

  async resumeTask(threadId: string, prompt: string, cwd = process.cwd(), signal?: AbortSignal, budget = 6000, sandbox = 'read-only'): Promise<{ response: string; threadId: string; usage: unknown; resolved: ReturnType<typeof resolveSkills> }> {
    const { Codex } = await loadCodexSdk();
    const resolved = resolveSkills(prompt, { budget });
    const context = renderedSkillContext(resolved);
    resolved.estimatedTokens = estimateTokens(context);
    if (resolved.estimatedTokens > budget) throw new Error('Rendered trusted skill context exceeds the configured context budget.');
    const input = context ? `${context}\n\n--- User task ---\n${prompt}` : prompt;
    const thread = new Codex().resumeThread(threadId, { workingDirectory: cwd, skipGitRepoCheck: true, ...codexSandboxOptions(sandbox), additionalDirectories: resolved.skills.map(item => trustedSkill(item.id, dataHome(), item.logicalId)).filter(canExposePackagePath).map(skill => skill.path) });
    const result = await thread.run(input, signal ? { signal } : {});
    return { response: result.finalResponse, threadId, usage: result.usage, resolved };
  }

  async runWithDynamicTools(prompt: string, cwd = process.cwd(), signal?: AbortSignal, budget = 6000, caseId?: string): Promise<{ response: unknown; threadId: string; traceId: string; resolved: ReturnType<typeof resolveSkills>; toolCalls: string[]; toolTrace: SkillToolTrace[] }> {
    const resolved = resolveSkills(prompt, { budget: 1 });
    const traceId = randomUUID();
    const toolTrace: SkillToolTrace[] = [];
    const validCaseId = caseId && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(caseId) ? caseId : undefined;
    const workflow = `Use Skill-Manager to choose reusable instructions. At task start call project_status and skill_session_start, pass the returned sessionId to every skill_load, skill_load_v1, and skill_read_resource call, fetch every page, and check skill_session_status before finishing. Start with skill_resolve. When the user explicitly requires a skill or version, pass it in requiredSkills and report required-unavailable truthfully; similar recommendations do not satisfy that requirement. Load one clear exact match directly; when evidence is weak or the task spans domains, split it into up to four focused queries, call skill_search once with {queries:[...]}, compare grouped candidates by domain and outcome, and load only selected exact IDs with skill_load_v1. A task may need no skill. If batch search fails, use legacy skill_search {query:"..."}; if tools fail, use the strongest clear resolver result or no skill. ${activeAssistantRule}`;
    return withAppServer(cwd, async (call, _child, waitNotification) => {
      const tools = [
        toolSchema('project_status', 'Check whether Skill-Manager guidance is registered for the current project.', {}),
        toolSchema('skill_session_start', 'Start a receipt session for this task. Pass its sessionId to every skill read, then check the receipt before finishing.', {}),
        toolSchema('skill_session_status', 'Check ordered page coverage and assembled SHA-256 verification for reads in an active session. A complete receipt does not prove client receipt or understanding.', { sessionId: { type: 'string', format: 'uuid' } }),
        { type: 'function', name: 'skill_search', description: 'Search one legacy query (up to 20 trusted metadata candidates), or batch up to four focused queries (up to five grouped candidates per query). Compare candidates by domain and intended outcome.', inputSchema: { type: 'object', properties: { query: { type: 'string' }, queries: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'string', minLength: 1, maxLength: 500 } } }, oneOf: [{ required: ['query'], not: { required: ['queries'] } }, { required: ['queries'], not: { required: ['query'] } }], additionalProperties: false } },
        { type: 'function', name: 'skill_resolve', description: 'Resolve trusted recommendations. Pass user-required skill names or version selectors in requiredSkills; report required-unavailable truthfully and never substitute a similar recommendation.', inputSchema: { type: 'object', properties: { query: { type: 'string' }, requiredSkills: { type: 'array', minItems: 1, maxItems: 10, items: { oneOf: [{ type: 'string' }, { type: 'object', properties: { logicalId: { type: 'string', pattern: '^pkg--[a-f0-9]{32}$' }, contentId: { type: 'string', pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$' }, range: { type: 'string' } }, required: ['logicalId'], additionalProperties: false }, { type: 'object', properties: { contentId: { type: 'string', pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$' } }, required: ['contentId'], additionalProperties: false }] } } }, required: ['query'], additionalProperties: false } },
        toolSchema('skill_load', 'Compatibility tool: load selected trusted instructions. Requires an active receipt sessionId. Optional logicalId enforces identity-specific selection for shared content.', { id: { type: 'string' }, logicalId: { type: 'string', pattern: '^pkg--[a-f0-9]{32}$' }, sessionId: { type: 'string', format: 'uuid' } }),
        { type: 'function', name: 'skill_load_v1', description: 'Load a selected trusted skill by exact ID. Optional logicalId enforces identity-specific selection for shared content.', inputSchema: { type: 'object', properties: { id: { type: 'string' }, logicalId: { type: 'string', pattern: '^pkg--[a-f0-9]{32}$' }, offset: { type: 'integer', minimum: 0 }, sessionId: { type: 'string', format: 'uuid' } }, required: ['id', 'sessionId'], additionalProperties: false } },
        { type: 'function', name: 'skill_read_resource', description: 'Read one permitted relative resourcePath returned by skill_resolve or skill_load_v1. Optional logicalId enforces identity-specific selection for shared content.', inputSchema: { type: 'object', properties: { id: { type: 'string' }, logicalId: { type: 'string', pattern: '^pkg--[a-f0-9]{32}$' }, path: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, sessionId: { type: 'string', format: 'uuid' } }, required: ['id', 'path', 'sessionId'], additionalProperties: false } }
      ];
      let started: unknown;
      try { started = await call('thread/start', { cwd, approvalPolicy: 'never', sandbox: 'read-only', dynamicTools: tools }); }
      catch (error) { throw new Error(`Codex App Server thread/start failed: ${error instanceof Error ? error.message : 'invalid request'}`); }
      const threadId = (started as { thread?: { id?: string } }).thread?.id;
      if (!threadId) throw new Error('Codex App Server did not return a thread ID.');
      const input: Record<string, unknown>[] = [{ type: 'text', text: `${workflow}\n\n--- User task ---\n${prompt}`, text_elements: [] }];
      const completion = waitNotification('turn/completed', threadId, 600_000);
      try { await call('turn/start', { threadId, input, sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never' }, 600_000); }
      catch (error) { throw new Error(`Codex App Server turn/start failed: ${error instanceof Error ? error.message : 'invalid request'}`); }
      const notification = await completion;
      const turn = notification.turn as { id?: string; status?: string; error?: { message?: string } } | undefined;
      if (!turn || turn.status === 'failed') throw new Error(turn?.error?.message ?? 'Codex App Server turn failed.');
      const listed = await call('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'full' }) as { data?: { id?: string; items?: { type?: string; text?: string; tool?: string }[] }[] };
      const finished = listed.data?.[0] ?? notification.turn as { items?: { type?: string; text?: string; tool?: string }[] };
      const response = finished.items?.filter(item => item.type === 'agentMessage').at(-1)?.text ?? '';
      const toolCalls = finished.items?.filter(item => item.type === 'dynamicToolCall').flatMap(item => typeof item.tool === 'string' ? [item.tool] : []) ?? [];
      return { response, threadId, turnId: turn.id, traceId, toolCalls, toolTrace, resolved };
    }, signal, { budget, initialTokens: estimateTokens(workflow), maxCalls: 20, runId: traceId, ...(validCaseId ? { caseId: validCaseId } : {}), onTrace: trace => toolTrace.push(trace) });
  }
}
