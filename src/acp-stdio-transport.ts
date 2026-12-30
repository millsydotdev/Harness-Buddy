import { Readable, Writable } from 'node:stream';
import { AcpProtocolBoundary, parseAcpStdioLine } from './acp-protocol-boundary.js';

const MAX_LINE_BYTES = 64 * 1024;
const MAX_REQUESTS = 128;
const SERVER_NAME = 'harness-buddy-acp-probe';
const SERVER_VERSION = '0.0.0';
const MAX_SESSIONS = 32;
const MAX_PROMPT_CHARS = 32 * 1024;
const OPERATION_TIMEOUT_MS = 60_000;
const NEGOTIATION_TIMEOUT_MS = 5_000;
const SESSION_CLEANUP_TIMEOUT_MS = NEGOTIATION_TIMEOUT_MS + 1_000;
const WRITE_TIMEOUT_MS = 5_000;

type RequestId = string | number;
type JsonRpcError = Readonly<{ jsonrpc: '2.0'; id: RequestId | null; error: Readonly<{ code: number; message: string }> }>;
export type AcpStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';
export type AcpSessionAdmission = Readonly<{
  kind: 'explicit-project-session-admission';
  ownerId: string;
  projectId: string;
  canonicalCwd: string;
  consentReceiptId: string;
  expiresAt: number;
  capabilities: Readonly<{ sessionNew: true; prompt: true; cancel: true }>;
}>;
export interface AcpAuthorizedSessionBackend {
  /** Internal host-owned injection only. A shaped admission is not proof by itself;
   * the adapter must obtain it from the launcher's current consent/ownership gate. */
  negotiate(protocolVersion: 1, signal: AbortSignal): Promise<AcpSessionAdmission | null>;
  validateAdmission(input: Readonly<{ admission: AcpSessionAdmission; signal: AbortSignal }>): Promise<boolean>;
  createSession(input: Readonly<{ ownerId: string; projectId: string; cwd: string; signal: AbortSignal }>): Promise<Readonly<{ backendSessionId: string; projectId: string }>>;
  prompt(input: Readonly<{ ownerId: string; projectId: string; backendSessionId: string; text: string; signal: AbortSignal }>): Promise<Readonly<{ stopReason: AcpStopReason; userVisibleMessage?: string }>>;
  /** Resolves true only after the backend confirms the in-flight operation stopped. */
  cancel(input: Readonly<{ ownerId: string; projectId: string; backendSessionId: string }>): Promise<boolean>;
  closeSession(input: Readonly<{ ownerId: string; projectId: string; backendSessionId: string }>): Promise<void>;
}
export type AcpStdioProbeOptions = Readonly<{ sessionBackend?: AcpAuthorizedSessionBackend }>;
type SessionRecord = Readonly<{ ownerId: string; projectId: string; backendSessionId: string }>;
type ActiveOperation = { kind: 'create' | 'prompt'; requestId: RequestId; sessionId?: string; controller: AbortController; settled: boolean; cancelRequested: boolean; cancelPromise?: Promise<boolean> };
class OperationTimeoutError extends Error {}

function validAdmission(value: unknown): value is AcpSessionAdmission {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  const capabilities = row.capabilities;
  return row.kind === 'explicit-project-session-admission' &&
    typeof row.ownerId === 'string' && row.ownerId.length > 0 && row.ownerId.length <= 128 &&
    typeof row.projectId === 'string' && row.projectId.length > 0 && row.projectId.length <= 128 &&
    typeof row.canonicalCwd === 'string' && row.canonicalCwd.length <= 4096 && (row.canonicalCwd.startsWith('/') || /^[A-Za-z]:[\\/]/.test(row.canonicalCwd)) &&
    typeof row.consentReceiptId === 'string' && row.consentReceiptId.length > 0 && row.consentReceiptId.length <= 128 &&
    typeof row.expiresAt === 'number' && Number.isSafeInteger(row.expiresAt) && row.expiresAt > Date.now() &&
    Boolean(capabilities) && typeof capabilities === 'object' &&
    (capabilities as Record<string, unknown>).sessionNew === true &&
    (capabilities as Record<string, unknown>).prompt === true &&
    (capabilities as Record<string, unknown>).cancel === true;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal, timeoutMs?: number): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('ACP operation cancelled.'));
  let onAbort: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error('ACP operation cancelled.'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  const timed = timeoutMs === undefined ? undefined : new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new OperationTimeoutError('ACP operation timed out.')), timeoutMs);
  });
  return Promise.race(timed ? [promise, aborted, timed] : [promise, aborted]).finally(() => {
    if (timer) clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  });
}

function raceOperation<T>(promise: Promise<T>, operation: ActiveOperation, timeoutMs = OPERATION_TIMEOUT_MS): Promise<T> {
  if (operation.controller.signal.aborted) return Promise.reject(new Error('ACP operation cancelled.'));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error('ACP operation cancelled.'));
    operation.controller.signal.addEventListener('abort', onAbort, { once: true });
  });
  const timed = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new OperationTimeoutError('ACP operation timed out.'));
      operation.controller.abort();
    }, timeoutMs);
  });
  return Promise.race([promise, aborted, timed]).finally(() => {
    if (timer) clearTimeout(timer);
    if (onAbort) operation.controller.signal.removeEventListener('abort', onAbort);
  });
}

function snapshotAdmission(value: AcpSessionAdmission): AcpSessionAdmission {
  return Object.freeze({
    kind: 'explicit-project-session-admission',
    ownerId: value.ownerId,
    projectId: value.projectId,
    canonicalCwd: value.canonicalCwd,
    consentReceiptId: value.consentReceiptId,
    expiresAt: value.expiresAt,
    capabilities: Object.freeze({ sessionNew: true, prompt: true, cancel: true }),
  });
}

async function boundedCleanup(actions: readonly Promise<unknown>[], timeoutMs = 1000): Promise<void> {
  if (actions.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(actions),
      new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

/**
 * Opt-in ACP-v1 stdio protocol boundary. It implements framing and initialization
 * and an optional injected session backend. No backend is configured by default;
 * MCP, model, tool, and other ACP methods remain unavailable.
 * The caller owns both streams; EOF ends this function without closing them.
 */
export async function runAcpStdioProbe(input: Readable, output: Writable, options: AcpStdioProbeOptions = {}): Promise<void> {
  const boundary = new AcpProtocolBoundary();
  let initialized = false;
  let lineParts: Buffer[] = [];
  let lineLength = 0;
  let droppingOversize = false;
  const requestIds = new Set<string>();
  const sessions = new Map<string, SessionRecord>();
  const pendingTasks = new Set<Promise<void>>();
  const connectionController = new AbortController();
  const negotiationController = new AbortController();
  let admission: AcpSessionAdmission | null = null;
  let activeOperation: ActiveOperation | null = null;
  const closedBackendSessions = new Map<string, Promise<void>>();
  let outputFailure: Error | undefined;
  let inputFailure: Error | undefined;
  let inputEnded = input.readableEnded;
  let queuedChunk: Buffer | undefined;
  let wakeReader: (() => void) | undefined;
  const wake = (): void => { const resolve = wakeReader; wakeReader = undefined; resolve?.(); };
  const onInputData = (value: Buffer | string): void => {
    input.pause();
    queuedChunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    wake();
  };
  const abortConnection = (): void => { connectionController.abort(); negotiationController.abort(); activeOperation?.controller.abort(); };
  const onInputEnd = (): void => { inputEnded = true; abortConnection(); wake(); };
  const onInputError = (error: Error): void => { inputFailure = error; abortConnection(); wake(); };
  const onInputClose = (): void => { if (!inputEnded) { inputFailure = new Error('ACP input stream closed before EOF.'); abortConnection(); } wake(); };
  input.on('data', onInputData);
  input.once('end', onInputEnd);
  input.once('error', onInputError);
  input.once('close', onInputClose);
  if (input.destroyed && !inputEnded) inputFailure = new Error('ACP input stream is already closed.');
  const onOutputError = (error: Error): void => { outputFailure = error; abortConnection(); wake(); };
  const onOutputClose = (): void => { if (!output.writableFinished && !outputFailure) { outputFailure = new Error('ACP output stream closed before completion.'); abortConnection(); } wake(); };
  const onOutputFinish = (): void => { if (!outputFailure) { outputFailure = new Error('ACP output stream finished before input EOF.'); abortConnection(); } wake(); };
  output.on('error', onOutputError);
  output.once('close', onOutputClose);
  output.once('finish', onOutputFinish);
  if (output.destroyed || output.writableEnded || output.writableFinished) outputFailure = new Error('ACP output stream is already closed.');

  const send = async (message: object): Promise<void> => {
    if (outputFailure) throw outputFailure;
    const encoded = `${JSON.stringify(message)}\n`;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = (): void => {
        if (timer) clearTimeout(timer);
        output.removeListener('error', onWriteError);
        output.removeListener('close', onWriteClose);
        output.removeListener('finish', onWriteFinish);
        input.removeListener('error', onWriteInputError);
        input.removeListener('close', onWriteInputClose);
      };
      const finish = (error?: Error | null): void => {
        if (settled) return;
        settled = true;
        cleanup();
        error ? reject(error) : resolve();
      };
      const onWriteError = (error: Error): void => finish(error);
      const onWriteClose = (): void => finish(new Error('ACP output stream closed during write.'));
      const onWriteFinish = (): void => finish(new Error('ACP output stream finished during write.'));
      const onWriteInputError = (error: Error): void => finish(error);
      const onWriteInputClose = (): void => finish(new Error('ACP input stream closed during write.'));
      output.once('error', onWriteError);
      output.once('close', onWriteClose);
      output.once('finish', onWriteFinish);
      input.once('error', onWriteInputError);
      input.once('close', onWriteInputClose);
      timer = setTimeout(() => finish(new Error('ACP output write timed out.')), WRITE_TIMEOUT_MS);
      try { output.write(encoded, error => finish(error ?? outputFailure)); }
      catch (error) { finish(error instanceof Error ? error : new Error('ACP output stream failed.')); }
    });
    if (outputFailure) throw outputFailure;
  };
  const sendError = (id: RequestId | null, code: number, message: string): Promise<void> => send({ jsonrpc: '2.0', id, error: { code, message } } satisfies JsonRpcError);
  const sendInitialize = (id: RequestId): Promise<void> => send({
    jsonrpc: '2.0',
    id,
    result: {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        mcpCapabilities: { http: false, sse: false },
        sessionCapabilities: {},
        auth: {},
      },
      authMethods: [],
      agentInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    },
  });
  const sessionBackend = options.sessionBackend;
  const backendSessionKey = (record: SessionRecord): string => `${record.ownerId}\0${record.projectId}\0${record.backendSessionId}`;
  const closeBackendSession = (record: SessionRecord): Promise<void> => {
    if (!sessionBackend || !admission || record.ownerId !== admission.ownerId || record.projectId !== admission.projectId ||
        typeof record.backendSessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(record.backendSessionId)) return Promise.resolve();
    const key = backendSessionKey(record);
    const previous = closedBackendSessions.get(key);
    if (previous) return previous;
    const closing = Promise.resolve().then(() => sessionBackend.closeSession({ ownerId: record.ownerId, projectId: record.projectId, backendSessionId: record.backendSessionId }));
    closedBackendSessions.set(key, closing);
    return closing;
  };
  const validateCurrentAdmission = (current: AcpSessionAdmission, signal: AbortSignal): Promise<boolean> => {
    if (!sessionBackend || admission !== current || current.expiresAt <= Date.now()) return Promise.resolve(false);
    return sessionBackend.validateAdmission({ admission: current, signal });
  };
  const requestBackendCancel = (operation: ActiveOperation, record: SessionRecord, cleanup = false): Promise<boolean> => {
    operation.cancelRequested = true;
    if (!operation.cancelPromise) {
      if (!sessionBackend) return Promise.resolve(false);
      // The backend cancellation must outlive a disconnected foreground waiter
      // so EOF cleanup can await the same bounded operation before closing.
      const backend = sessionBackend;
      const cancel = Promise.resolve().then(() => backend.cancel({ ownerId: record.ownerId, projectId: record.projectId, backendSessionId: record.backendSessionId }));
      operation.cancelPromise = raceAbort(cancel, new AbortController().signal, NEGOTIATION_TIMEOUT_MS);
    }
    return cleanup ? operation.cancelPromise : raceAbort(operation.cancelPromise, connectionController.signal, NEGOTIATION_TIMEOUT_MS);
  };
  const settleCancelledPrompt = async (operation: ActiveOperation): Promise<void> => {
    if (operation.settled) return;
    operation.settled = true;
    operation.controller.abort();
    if (activeOperation === operation) activeOperation = null;
    await send({ jsonrpc: '2.0', id: operation.requestId, result: { stopReason: 'cancelled' } });
  };
  const backendReady = (): boolean => Boolean(admission && admission.expiresAt > Date.now() && sessionBackend);
  let nextSessionId = 1;
  const trackTask = (task: Promise<void>): void => {
    pendingTasks.add(task);
    void task.finally(() => pendingTasks.delete(task)).catch(() => undefined);
  };
  const drainTasks = async (timeoutMs: number): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (pendingTasks.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await boundedCleanup([...pendingTasks], remaining);
    }
  };

  const createSession = async (id: RequestId, params: Record<string, unknown>): Promise<void> => {
    const currentAdmission = admission;
    if (!backendReady() || !sessionBackend || !currentAdmission) {
      await sendError(id, -32601, 'Session backend unavailable');
      return;
    }
    if (sessions.size >= MAX_SESSIONS) {
      await sendError(id, -32603, 'Session capacity reached');
      return;
    }
    if (params.cwd !== currentAdmission.canonicalCwd) {
      await sendError(id, -32000, 'Project session admission denied');
      return;
    }
    if ((params.additionalDirectories as unknown[] | undefined)?.length || (params.mcpServers as unknown[] | undefined)?.length ||
        params.systemPrompt !== undefined && params.systemPrompt !== null || (params.configOptions as unknown[] | undefined)?.length) {
      await sendError(id, -32601, 'Requested session capabilities unavailable');
      return;
    }
    if (activeOperation) {
      await sendError(id, -32603, 'Another session operation is active');
      return;
    }
    const operation: ActiveOperation = { kind: 'create', requestId: id, controller: new AbortController(), settled: false, cancelRequested: false };
    activeOperation = operation;
    let creation: Promise<Readonly<{ backendSessionId: string; projectId: string }>> | undefined;
    let pendingCreated: SessionRecord | undefined;
    try {
      const currentlyAllowed = await raceOperation(validateCurrentAdmission(currentAdmission, operation.controller.signal), operation);
      if (currentlyAllowed !== true || admission !== currentAdmission || currentAdmission.expiresAt <= Date.now() || operation.controller.signal.aborted) {
        await sendError(id, -32000, 'Session admission unavailable');
        return;
      }
      creation = sessionBackend.createSession({ ownerId: currentAdmission.ownerId, projectId: currentAdmission.projectId, cwd: currentAdmission.canonicalCwd, signal: operation.controller.signal });
      const created = await raceOperation(creation, operation);
      // From this point the immutable result is held in `candidate`; do not
      // consult the backend's mutable result object from an abort handler.
      creation = undefined;
      const backendSessionId = created && typeof created === 'object' ? created.backendSessionId : undefined;
      const createdProjectId = created && typeof created === 'object' ? created.projectId : undefined;
      if (typeof backendSessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(backendSessionId) || typeof createdProjectId !== 'string') {
        await sendError(id, -32603, 'Session backend operation failed');
        return;
      }
      if (createdProjectId !== currentAdmission.projectId) {
        await sendError(id, -32603, 'Session backend returned an invalid session');
        return;
      }
      const candidate: SessionRecord = Object.freeze({ ownerId: currentAdmission.ownerId, projectId: currentAdmission.projectId, backendSessionId });
      if ([...sessions.values()].some(row => row.backendSessionId === backendSessionId) || closedBackendSessions.has(backendSessionKey(candidate))) {
        // Do not close a duplicate backend ID: it may refer to the already
        // admitted session and closing it would revoke that caller-owned row.
        await sendError(id, -32603, 'Session backend returned a duplicate session');
        return;
      }
      pendingCreated = candidate;
      if (operation.settled || operation.controller.signal.aborted) {
        return;
      }
      const stillAllowed = await raceOperation(validateCurrentAdmission(currentAdmission, operation.controller.signal), operation);
      if (stillAllowed !== true || admission !== currentAdmission || currentAdmission.expiresAt <= Date.now() || operation.controller.signal.aborted) {
        if (!operation.controller.signal.aborted && !outputFailure && !inputFailure) await sendError(id, -32000, 'Session admission unavailable');
        return;
      }
      if (closedBackendSessions.has(backendSessionKey(candidate)) || [...sessions.values()].some(row => row.backendSessionId === candidate.backendSessionId)) {
        await sendError(id, -32603, 'Session backend returned a retired or duplicate session');
        return;
      }
      const sessionId = `hb-acp-${nextSessionId++}`;
      sessions.set(sessionId, candidate);
      pendingCreated = undefined;
      await send({ jsonrpc: '2.0', id, result: { sessionId } });
    } catch (error) {
      if (pendingCreated) {
        trackTask(closeBackendSession(pendingCreated).catch(() => undefined));
        pendingCreated = undefined;
      }
      if (operation.controller.signal.aborted && creation) {
        const lateCleanup = creation.then(created => {
          const backendSessionId = created && typeof created === 'object' ? created.backendSessionId : undefined;
          const createdProjectId = created && typeof created === 'object' ? created.projectId : undefined;
          if (typeof backendSessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(backendSessionId) || createdProjectId !== currentAdmission.projectId ||
              [...sessions.values()].some(row => row.backendSessionId === backendSessionId)) return;
          return closeBackendSession({ ownerId: currentAdmission.ownerId, projectId: currentAdmission.projectId, backendSessionId });
        }).catch(() => undefined);
        trackTask(lateCleanup);
      }
      if ((!operation.controller.signal.aborted || error instanceof OperationTimeoutError) && !outputFailure && !inputFailure) await sendError(id, -32603, 'Session backend operation failed');
    } finally {
      if (pendingCreated) {
        trackTask(closeBackendSession(pendingCreated).catch(() => undefined));
        pendingCreated = undefined;
      }
      operation.settled = true;
      if (activeOperation === operation) activeOperation = null;
    }
  };

  const startPrompt = (id: RequestId, params: Record<string, unknown>): void => {
    const currentAdmission = admission;
    if (!backendReady() || !sessionBackend || !currentAdmission) { void sendError(id, -32601, 'Session backend unavailable').catch(() => undefined); return; }
    const sessionId = params.sessionId as string;
    const record = sessions.get(sessionId);
    if (!record || record.projectId !== currentAdmission.projectId || record.ownerId !== currentAdmission.ownerId) {
      void sendError(id, -32002, 'Session not found').catch(() => undefined);
      return;
    }
    if (activeOperation) { void sendError(id, -32603, 'Another session operation is active').catch(() => undefined); return; }
    const blocks = params.prompt as Array<Record<string, unknown>>;
    if (blocks.some(block => block.type !== 'text' || typeof block.text !== 'string')) {
      void sendError(id, -32601, 'Prompt content type unavailable').catch(() => undefined);
      return;
    }
    const text = blocks.map(block => block.text as string).join('');
    if (text.length > MAX_PROMPT_CHARS) { void sendError(id, -32602, 'Invalid params').catch(() => undefined); return; }
    const operation: ActiveOperation = { kind: 'prompt', requestId: id, sessionId, controller: new AbortController(), settled: false, cancelRequested: false };
    activeOperation = operation;
    const task = (async () => {
      try {
        const currentlyAllowed = await raceOperation(validateCurrentAdmission(currentAdmission, operation.controller.signal), operation);
        if (currentlyAllowed !== true || admission !== currentAdmission || currentAdmission.expiresAt <= Date.now() || operation.controller.signal.aborted) {
          operation.settled = true;
          await sendError(id, -32000, 'Session admission unavailable');
          return;
        }
        const result = await raceOperation(sessionBackend.prompt({ ownerId: record.ownerId, projectId: record.projectId, backendSessionId: record.backendSessionId, text, signal: operation.controller.signal }), operation);
        if (operation.settled || operation.controller.signal.aborted) return;
        if (operation.cancelRequested && operation.cancelPromise) {
          try { if (await operation.cancelPromise) { await settleCancelledPrompt(operation); return; } } catch { /* a failed cancel leaves the normal prompt result authoritative */ }
        }
        if (!['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'].includes(result.stopReason) || result.userVisibleMessage !== undefined && (typeof result.userVisibleMessage !== 'string' || result.userVisibleMessage.length > MAX_PROMPT_CHARS)) {
          throw new Error('Invalid backend response.');
        }
        const deliveryAllowed = await raceOperation(validateCurrentAdmission(currentAdmission, operation.controller.signal), operation);
        if (deliveryAllowed !== true || admission !== currentAdmission || currentAdmission.expiresAt <= Date.now() || operation.controller.signal.aborted) {
          operation.settled = true;
          await sendError(id, -32000, 'Session admission unavailable');
          return;
        }
        if (result.userVisibleMessage) await send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: result.userVisibleMessage } } } });
        if (operation.settled) return;
        if (admission !== currentAdmission || currentAdmission.expiresAt <= Date.now() || operation.controller.signal.aborted) {
          operation.settled = true;
          await sendError(id, -32000, 'Session admission expired');
          return;
        }
        operation.settled = true;
        await send({ jsonrpc: '2.0', id, result: { stopReason: result.stopReason } });
      } catch (error) {
        if (!operation.settled && operation.cancelRequested && operation.cancelPromise) {
          try {
            if (await operation.cancelPromise) await settleCancelledPrompt(operation);
            else {
              operation.settled = true;
              await sendError(id, -32603, 'Session backend operation failed').catch(() => undefined);
            }
          } catch {
            if (!operation.settled && !operation.controller.signal.aborted && !outputFailure && !inputFailure) {
              operation.settled = true;
              await sendError(id, -32603, 'Session backend operation failed').catch(() => undefined);
            }
          }
        } else if (!operation.settled && (!operation.controller.signal.aborted || error instanceof OperationTimeoutError) && !outputFailure && !inputFailure) {
          operation.settled = true;
          await sendError(id, -32603, 'Session backend operation failed').catch(() => undefined);
        }
      } finally {
        if (activeOperation === operation) activeOperation = null;
      }
    })();
    trackTask(task);
  };

  const consumeLine = async (line: Buffer): Promise<void> => {
    if (line.length > MAX_LINE_BYTES) {
      await sendError(null, -32600, 'Invalid Request');
      return;
    }
    let raw: string;
    try { raw = new TextDecoder('utf-8', { fatal: true }).decode(line); }
    catch {
      await sendError(null, -32700, 'Parse error');
      return;
    }
    try { JSON.parse(raw); }
    catch {
      await sendError(null, -32700, 'Parse error');
      return;
    }
    let frame;
    try { frame = parseAcpStdioLine(raw); }
    catch {
      // Syntactically valid JSON can still violate the JSON-RPC envelope.
      await sendError(null, -32600, 'Invalid Request');
      return;
    }

    if (frame.id === undefined) {
      const notificationDecision = boundary.inspectLine(raw);
      if (frame.method === 'session/cancel' && notificationDecision.status === 'unsupported' && sessionBackend) {
        const operation = activeOperation;
        const sessionId = frame.params?.sessionId;
        const record = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined;
        if (operation?.kind === 'prompt' && !operation.settled && !operation.cancelRequested && operation.sessionId === sessionId && record) {
          operation.cancelRequested = true;
          const task = (async () => {
            try {
              const stopped = await requestBackendCancel(operation, record);
              if (stopped) await settleCancelledPrompt(operation);
            } catch { /* cancellation has no acknowledgment; the prompt may still finish normally */ }
          })();
          trackTask(task);
        }
      }
      return;
    }
    const id = frame.id;
    const key = `${typeof id}:${String(id)}`;
    if (requestIds.has(key) || requestIds.size >= MAX_REQUESTS) {
      await sendError(id, -32600, 'Invalid Request');
      return;
    }
    requestIds.add(key);

    const decision = boundary.inspectLine(raw);
    if (frame.method === 'initialize') {
      if ((decision.status === 'version-match' || decision.status === 'version-fallback') && !initialized) {
        if (sessionBackend) {
          try {
            const negotiated = await raceAbort(sessionBackend.negotiate(1, negotiationController.signal), negotiationController.signal, NEGOTIATION_TIMEOUT_MS);
            admission = validAdmission(negotiated) ? snapshotAdmission(negotiated) : null;
          } catch (error) { if (error instanceof OperationTimeoutError) negotiationController.abort(); admission = null; }
        }
        initialized = true;
        if (!connectionController.signal.aborted && !outputFailure && !inputFailure) await sendInitialize(id);
        return;
      }
      if (decision.code === 'ACP_INITIALIZE_PARAMS_INVALID') await sendError(id, -32602, 'Invalid params');
      else await sendError(id, -32600, 'Invalid Request');
      return;
    }
    if (!initialized) {
      await sendError(id, -32600, 'Initialize required');
      return;
    }
    if (frame.method === 'session/new') {
      if (decision.status === 'invalid') await sendError(id, -32602, 'Invalid params');
      else trackTask(createSession(id, frame.params ?? {}));
      return;
    }
    if (frame.method === 'session/prompt') {
      if (decision.status === 'invalid') await sendError(id, -32602, 'Invalid params');
      else startPrompt(id, frame.params ?? {});
      return;
    }
    if (frame.method === 'session/cancel') {
      await sendError(id, -32600, 'Invalid Request');
      return;
    }
    // All unimplemented ACP methods remain explicitly unavailable.
    await sendError(id, -32601, 'Method not found');
  };

  try {
    input.resume();
    for (;;) {
      while (!queuedChunk && !inputEnded && !inputFailure && !outputFailure) await new Promise<void>(resolve => { wakeReader = resolve; });
      if (outputFailure) throw outputFailure;
      if (inputFailure) throw inputFailure;
      if (inputEnded && !queuedChunk) break;
      const chunk = queuedChunk;
      if (!chunk) continue;
      queuedChunk = undefined;
      let start = 0;
      for (let index = 0; index < chunk.length; index++) {
        if (chunk[index] !== 0x0a) continue;
        const piece = chunk.subarray(start, index);
        if (!droppingOversize && lineLength + piece.length <= MAX_LINE_BYTES) {
          if (piece.length) lineParts.push(piece);
          await consumeLine(Buffer.concat(lineParts, lineLength + piece.length));
        } else {
          await sendError(null, -32600, 'Invalid Request');
        }
        lineParts = [];
        lineLength = 0;
        droppingOversize = false;
        start = index + 1;
      }
      const tail = chunk.subarray(start);
      if (tail.length) {
        if (droppingOversize || lineLength + tail.length > MAX_LINE_BYTES) {
          droppingOversize = true;
          lineParts = [];
          lineLength = 0;
        } else {
          lineParts.push(tail);
          lineLength += tail.length;
        }
      }
      input.resume();
    }
  } finally {
    boundary.close();
    const cleanup: Promise<unknown>[] = [];
    const unfinished = activeOperation as ActiveOperation | null;
    if (unfinished) {
      unfinished.settled = true;
      unfinished.controller.abort();
      activeOperation = null;
    }
    for (const [sessionId, record] of sessions) {
      cleanup.push((async () => {
        if (unfinished?.kind === 'prompt' && unfinished.sessionId === sessionId && sessionBackend) {
          try { await requestBackendCancel(unfinished, record, true); } catch { /* close remains best-effort */ }
        }
        await closeBackendSession(record);
      })().catch(() => undefined));
    }
    await drainTasks(1000);
    await boundedCleanup(cleanup, SESSION_CLEANUP_TIMEOUT_MS);
    sessions.clear();
    input.removeListener('data', onInputData);
    input.removeListener('end', onInputEnd);
    input.removeListener('error', onInputError);
    input.removeListener('close', onInputClose);
    input.pause();
    // Writable may emit its error event just after its write callback reports
    // failure. Keep the handler through that turn so failures cannot escape as
    // an unhandled process-level error; the caller still receives the rejection.
    await new Promise<void>(resolve => setImmediate(resolve));
    output.removeListener('error', onOutputError);
    output.removeListener('close', onOutputClose);
    output.removeListener('finish', onOutputFinish);
  }
}
