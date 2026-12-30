import { nativeHostProcess } from './native_host_process.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { loadTrustedCapability, resolveTrustedCapabilities } from './capabilities.js';
import type { CapabilityKind } from './types.js';
import { createHash, randomUUID } from 'node:crypto';
import type { ApprovalMode, SandboxMode } from '@openai/codex-sdk';
import { resolveSkills, uniqueResolveCandidates } from './resolver.js';
import type { DependencyRoot } from './dependencies.js';
import { loadTrustedSkill, trustedSkill, trustedSkillDirectoryExposure, trustedSkillResourcePaths } from './skills.js';
import { dataHome, estimateTokens, recordSkillToolTrace, skillToolTraceDetails, type SkillToolTrace } from './store.js';
import { resolve } from 'node:path';
import { activeAssistantRule, retrievalWorkflow } from './guidance.js';
import { dynamicToolDefinitions, dynamicToolNames, validateToolArguments } from './tool_catalog.js';
import { SkillSessions, type ReceiptDelivery } from './skill_sessions.js';
import { RetrievalError, SkillRetrievalService } from './retrieval_service.js';
import { projectStatus } from './project.js';
import { assertBoundMcpProject, bindMcpProject, boundMcpProjectId } from './mcp_project_binding.js';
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
export const permittedResourcePaths = (skill: ReturnType<typeof trustedSkill>, home = dataHome()): string[] => {
  return trustedSkillResourcePaths(skill, home).map(path => resolve(skill.path, path));
};
const canExposePackagePath = (skill: ReturnType<typeof trustedSkill>, home = dataHome()): boolean => trustedSkillDirectoryExposure(skill, home);
export function agentWorkflowInstruction(skillCount: number, stages: string[]): string {
  if (skillCount < 2) return '';
  const stageOrder = stages.length ? ` Follow the selected skill stages in order: ${stages.join(' → ')}.` : '';
  return `For work using multiple skill areas, the current worker completes its assigned research, implementation, and review. User-authorized or parent-authorized delegation may divide distinct scopes and independent review through the active harness’s authorized orchestration; Harness Buddy itself never dispatches agents or grants authority.${stageOrder}`;
}
function renderedSkillContext(resolved: ReturnType<typeof resolveSkills>): string {
  const instructions = resolved.skills.map(item => {
    const skill = trustedSkill(item.id, dataHome(), item.logicalId);
    const paths = permittedResourcePaths(skill);
    return `## ${item.name}${item.stage ? ` — ${item.stage}` : ''}\n${canExposePackagePath(skill, dataHome()) ? `Package: ${skill.path}` : 'Package directory is hidden by local policy.'}\nApproved resources: ${paths.join(', ') || 'none'}\n\n${skill.content}`;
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

/** Resolve only explicitly enabled declarative agent definitions. This reads
 * trusted package text; it never dispatches or executes an agent. */
export function resolveCodexCapabilities(query: string, args: Record<string, unknown>, home = dataHome()): ReturnType<typeof resolveTrustedCapabilities> {
  const kind = typeof args.kind === 'string' ? args.kind as CapabilityKind : undefined;
  const limit = typeof args.limit === 'number' ? args.limit : undefined;
  return resolveTrustedCapabilities(query, {
    ...(kind ? { kind } : {}),
    ...(limit === undefined ? {} : { limit }),
    allowDeclarativeAgents: args.allowDeclarativeAgents === true,
    home
  });
}

/** Load one exact trusted capability while preserving agent opt-in. */
export function loadCodexCapability(id: string, args: Record<string, unknown>, home = dataHome()): ReturnType<typeof loadTrustedCapability> {
  return loadTrustedCapability(id, home, args.allowDeclarativeAgents === true);
}

async function loadCodexSdk(): Promise<typeof import('@openai/codex-sdk')> {
  try { return await import('@openai/codex-sdk'); }
  catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND') throw new Error('This operation requires @openai/codex-sdk. Install it explicitly alongside Harness Buddy with `npm install --global @openai/codex-sdk@^0.172.0`; core and Codex App Server operations do not require it.');
    throw error;
  }
}

async function withAppServer<T>(cwd: string, action: (call: ServerCall, child: ChildProcessWithoutNullStreams, waitNotification: WaitNotification) => Promise<T>, signal?: AbortSignal, toolLimits?: ToolLimits): Promise<T> {
  const env={ ...process.env, HARNESS_BUDDY_SKIP_PROMPT_HOOK:'1' };
  const launch=nativeHostProcess(process.env.CODEX_CLI_PATH??'codex',['app-server','--stdio'],env);
  const projectBinding = bindMcpProject(cwd, false);
  cwd = assertBoundMcpProject(projectBinding)!;
  const child = spawn(launch.command, launch.args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env, windowsHide:true });
  let buffer = '';
  let nextId = 1;
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  const waiters = new Set<{ method: string; threadId: string; resolve(params: Record<string, unknown>): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  const toolBudget = toolLimits ? new DynamicToolBudget(toolLimits.budget, toolLimits.maxCalls, toolLimits.initialTokens) : undefined;
  const skillSessions = new SkillSessions(Date.now, dataHome());
  const retrieval = new SkillRetrievalService(dataHome(), skillSessions);
  const send = (message: unknown): void => { child.stdin.write(`${JSON.stringify(message)}\n`); };
  const failAll = (error: Error): void => {
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(error); }
    pending.clear();
    for (const waiter of waiters) { clearTimeout(waiter.timer); waiter.reject(error); }
    waiters.clear();
  };
  child.stderr.resume(); // Drain private vendor diagnostics; never surface raw transport stderr.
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
        failAll(new Error('Codex App Server reported an error.'));
      } else if (typeof message.id === 'number') {
        const request = pending.get(message.id);
        if (!request) continue;
        pending.delete(message.id); clearTimeout(request.timer);
        if (message.error) request.reject(new Error('Codex App Server request failed.'));
        else request.resolve(message.result);
      } else if (message.method && message.params) {
        for (const waiter of waiters) if (waiter.method === message.method && message.params.threadId === waiter.threadId) {
          waiters.delete(waiter); clearTimeout(waiter.timer); waiter.resolve(message.params);
        }
      }
    }
  });
  child.once('error', () => failAll(new Error('Codex App Server transport failed.')));
  child.once('exit', (code, reason) => failAll(new Error('Codex App Server exited ('+(code ?? reason ?? 'unknown')+').')));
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
    await call('initialize', { clientInfo: { name: 'harness-buddy', title: 'Harness Buddy', version: PRODUCT_VERSION }, capabilities: { experimentalApi: true } });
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
    let delivery: ReceiptDelivery | undefined;
    const respond = (text: string, afterConsume?: () => void): unknown => {
      if (toolBudget) toolBudget.consume(text);
      afterConsume?.();
      output = text;
      success = true;
      return { contentItems: [{ type: 'inputText', text }], success: true };
    };
    try {
      const definition = dynamicToolDefinitions.find(item => item.name === tool);
      if (!definition) throw new Error(`Unsupported Harness Buddy dynamic tool: ${tool}`);
      const argumentError = validateToolArguments(params.arguments === undefined ? {} : params.arguments, definition.inputSchema as Record<string, unknown>);
      if (argumentError) throw new Error(`Invalid tool arguments: ${argumentError}.`);
      toolBudget?.beginCall();
      const projectPath = assertBoundMcpProject(projectBinding)!;
      if (tool === 'capability_resolve') {
        return respond(JSON.stringify({ results: resolveCodexCapabilities(query, args) }));
      }
      if (tool === 'capability_load') {
        return respond(JSON.stringify(loadCodexCapability(String(args.id), args)));
      }
      if (tool === 'skill_search') {
        if (typeof args.query === 'string' && args.queries === undefined) return respond(JSON.stringify(retrieval.search(query, 20)));
        if (args.query === undefined && Array.isArray(args.queries)) return respond(JSON.stringify(retrieval.searchBatch(args.queries)));
        throw new Error('Provide either one query or a batch of focused queries.');
      }
      if (tool === 'skill_resolve') {
        const available = Math.max(1, (toolBudget?.limitTokens ?? toolLimits?.budget ?? 6000) - (toolBudget?.usedTokens ?? 0));
        let resolveBudget = available;
        let response: string;
        while (true) {
          const resolved = Array.isArray(args.requiredSkills)
            ? resolveSkills(query, { cwd: projectPath, budget: resolveBudget, requiredSkills: args.requiredSkills as import('./resolver.js').RequiredSkillSelector[] })
            : retrieval.resolve(query, resolveBudget, { cwd: projectPath });
          const resolvedRoots = new Set(resolved.skills.filter(item => item.role === 'root').map(item => `${item.logicalId ?? ''}\0${item.id}`));
          response = JSON.stringify({
            candidates: uniqueResolveCandidates(resolved.candidates, resolvedRoots),
            candidatesTruncated: resolved.candidatesTruncated,
            ambiguities: resolved.ambiguities,
            resolutionStatus: resolved.resolutionStatus,
            recommendationStatus: resolved.recommendationStatus,
            requirements: resolved.requirements,
            recommendations: resolved.recommendations,
            skills: resolved.skills.map(({ id, logicalId, namespace, version, contentHash, name, score, estimatedTokens, reasons, dependencies, dependencyEdges, resourcePaths, role, selected, pinned, required }) => ({ id, logicalId, namespace, version, contentHash, name, score, estimatedTokens, reasons, dependencies, dependencyEdges, resourcePaths, role, selected, pinned, ...(required ? { required: true } : {}) })),
            stages: resolved.stages,
            dependencyPlan: resolved.dependencyPlan
          });
          const reserved = estimateTokens(response) + resolved.skills.reduce((total, skill) => total + estimateTokens(JSON.stringify(loadTrustedSkill(skill.id, dataHome(), skill.logicalId))), 0);
          if (reserved <= available) break;
          const nextBudget = Math.min(resolveBudget - 1, resolved.estimatedTokens - (reserved - available));
          if (nextBudget < 1 || nextBudget >= resolveBudget) throw new Error('Skill resolution metadata leaves no room for the selected skill context.');
          resolveBudget = nextBudget;
        }
        return respond(response);
      }
      if (tool === 'project_status') return respond(JSON.stringify(projectStatus(projectPath)));
      if (tool === 'skill_session_start') {
        return respond(JSON.stringify(skillSessions.start(boundMcpProjectId(projectBinding), args.sessionId as string | undefined)));
      }
      if (tool === 'skill_session_status') {
        return respond(JSON.stringify(retrieval.status(args.sessionId, typeof args.offset === 'number' ? args.offset : 0, typeof args.limit === 'number' ? args.limit : 20, args.section === 'summary' || args.section === 'requirements' || args.section === 'edges' ? args.section : 'reads')));
      }
      if (tool === 'skill_session_require') {
        const available = Math.max(1, (toolBudget?.limitTokens ?? toolLimits?.budget ?? 6000) - (toolBudget?.usedTokens ?? 0));
        return respond(JSON.stringify(retrieval.require(args.sessionId, Array.isArray(args.roots) ? args.roots as DependencyRoot[] : undefined, available, typeof args.continuationId === 'string' ? args.continuationId : undefined, typeof args.packageOffset === 'number' ? args.packageOffset : 0, typeof args.edgeOffset === 'number' ? args.edgeOffset : 0)));
      }
      if (tool === 'skill_session_close') return respond(JSON.stringify(retrieval.close(args.sessionId)));
      if (tool === 'dependency_resolve') {
        const available = Math.max(1, (toolBudget?.limitTokens ?? toolLimits?.budget ?? 6000) - (toolBudget?.usedTokens ?? 0));
        return respond(JSON.stringify(retrieval.resolveDependencies(Array.isArray(args.roots) ? args.roots as DependencyRoot[] : [], typeof args.continuationId === 'string' ? args.continuationId : undefined, typeof args.packageOffset === 'number' ? args.packageOffset : 0, typeof args.edgeOffset === 'number' ? args.edgeOffset : 0, available)));
      }
      const id = typeof args.id === 'string' ? args.id : '';
      if (['skill_load', 'skill_load_v1', 'skill_read_resource'].includes(tool) && args.sessionId !== undefined) skillSessions.require(args.sessionId);
      if (tool === 'skill_load') {
        const value = retrieval.readInstructions(id, typeof args.logicalId === 'string' ? args.logicalId : undefined);
        delivery = value.delivery;
        return respond(value.text, () => { if (typeof args.sessionId === 'string') retrieval.recordDelivery(args.sessionId, args, value.delivery); });
      }
      if (tool === 'skill_load_v1') {
        const logicalId = typeof args.logicalId === 'string' ? args.logicalId : undefined;
        const available = Math.max(1, (toolBudget?.limitTokens ?? 6000) - (toolBudget?.usedTokens ?? 0));
        const value = retrieval.load(id, logicalId, typeof args.offset === 'number' ? args.offset : undefined, available);
        delivery = value.delivery;
        return respond(value.text, () => { if (typeof args.sessionId === 'string') retrieval.recordDelivery(args.sessionId, args, value.delivery); });
      }
      if (tool === 'skill_read_resource') {
        const path = typeof args.path === 'string' ? args.path : '';
        const available = Math.max(1, (toolBudget?.limitTokens ?? 6000) - (toolBudget?.usedTokens ?? 0));
        const value = retrieval.readResource(id, path, typeof args.logicalId === 'string' ? args.logicalId : undefined, typeof args.offset === 'number' ? args.offset : undefined, available);
        delivery = value.delivery;
        return respond(value.text, () => { if (typeof args.sessionId === 'string') retrieval.recordDelivery(args.sessionId, args, value.delivery); });
      }
      throw new Error(`Unsupported Harness Buddy dynamic tool: ${tool}`);
    } catch (error) {
      const code = error instanceof RetrievalError ? error.code : 'CAPABILITY_UNAVAILABLE';
      const message = (error instanceof Error ? error.message : 'Skill retrieval failed.').replaceAll(dataHome(), '<private-data-home>');
      return { contentItems: [{ type: 'inputText', text: JSON.stringify({ schemaVersion: 1, error: { code, message } }) }], success: false };
    } finally {
      if (toolLimits) {
        const trace = {
          runId: toolLimits.runId ?? randomUUID(),
          ...(toolLimits.caseId ? { caseId: toolLimits.caseId } : {}),
          harness: 'codex',
          tool,
          ...skillToolTraceDetails(tool, args, delivery, output),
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
    cwd = assertBoundMcpProject(bindMcpProject(cwd, false))!;
    const resolved = resolveSkills(prompt, { cwd, budget });
    const context = renderedSkillContext(resolved);
    resolved.estimatedTokens = estimateTokens(context);
    if (resolved.estimatedTokens > budget) throw new Error('Rendered trusted skill context exceeds the configured context budget.');
    const input = context ? `${context}\n\n--- User task ---\n${prompt}` : prompt;
    const codex = new Codex();
    const thread = codex.startThread({ workingDirectory: cwd, skipGitRepoCheck: true, ...codexSandboxOptions(sandbox), additionalDirectories: resolved.skills.map(item => trustedSkill(item.id, dataHome(), item.logicalId)).filter(skill => canExposePackagePath(skill, dataHome())).map(skill => skill.path) });
    const result = await thread.run(input, signal ? { signal } : {});
    return { response: result.finalResponse, threadId: thread.id, usage: result.usage, resolved };
  }

  async resumeTask(threadId: string, prompt: string, cwd = process.cwd(), signal?: AbortSignal, budget = 6000, sandbox = 'read-only'): Promise<{ response: string; threadId: string; usage: unknown; resolved: ReturnType<typeof resolveSkills> }> {
    const { Codex } = await loadCodexSdk();
    cwd = assertBoundMcpProject(bindMcpProject(cwd, false))!;
    const resolved = resolveSkills(prompt, { cwd, budget });
    const context = renderedSkillContext(resolved);
    resolved.estimatedTokens = estimateTokens(context);
    if (resolved.estimatedTokens > budget) throw new Error('Rendered trusted skill context exceeds the configured context budget.');
    const input = context ? `${context}\n\n--- User task ---\n${prompt}` : prompt;
    const thread = new Codex().resumeThread(threadId, { workingDirectory: cwd, skipGitRepoCheck: true, ...codexSandboxOptions(sandbox), additionalDirectories: resolved.skills.map(item => trustedSkill(item.id, dataHome(), item.logicalId)).filter(skill => canExposePackagePath(skill, dataHome())).map(skill => skill.path) });
    const result = await thread.run(input, signal ? { signal } : {});
    return { response: result.finalResponse, threadId, usage: result.usage, resolved };
  }

  async runWithDynamicTools(prompt: string, cwd = process.cwd(), signal?: AbortSignal, budget = 6000, caseId?: string): Promise<{ response: unknown; threadId: string; traceId: string; resolved: ReturnType<typeof resolveSkills>; toolCalls: string[]; toolTrace: SkillToolTrace[] }> {
    cwd = assertBoundMcpProject(bindMcpProject(cwd, false))!;
    const resolved = resolveSkills(prompt, { cwd, budget: 1 });
    const traceId = randomUUID();
    const toolTrace: SkillToolTrace[] = [];
    const validCaseId = caseId && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(caseId) ? caseId : undefined;
    const workflow = retrievalWorkflow(dynamicToolNames);
    return withAppServer(cwd, async (call, _child, waitNotification) => {
      const tools = dynamicToolDefinitions.map(({ name, description, inputSchema }) => ({ type: 'function', name, description, inputSchema }));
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
      if (!turn || turn.status === 'failed') throw new Error('Codex App Server turn failed.');
      const listed = await call('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'full' }) as { data?: { id?: string; items?: { type?: string; text?: string; tool?: string }[] }[] };
      const finished = listed.data?.[0] ?? notification.turn as { items?: { type?: string; text?: string; tool?: string }[] };
      const response = finished.items?.filter(item => item.type === 'agentMessage').at(-1)?.text ?? '';
      const toolCalls = finished.items?.filter(item => item.type === 'dynamicToolCall').flatMap(item => typeof item.tool === 'string' ? [item.tool] : []) ?? [];
      return { response, threadId, turnId: turn.id, traceId, toolCalls, toolTrace, resolved };
    }, signal, { budget, initialTokens: estimateTokens(workflow), maxCalls: 20, runId: traceId, ...(validCaseId ? { caseId: validCaseId } : {}), onTrace: trace => toolTrace.push(trace) });
  }
}
