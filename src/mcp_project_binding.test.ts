import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { addContext } from './context.js';
import { createWorkspaceGroup } from './workspaces.js';
import { bindMcpProject, assertBoundMcpProject, requireMcpRegistration, mcpRegistrationState } from './mcp_project_binding.js';
import { registerScope, removeRegistration } from './registrations.js';
import { ensureWindowsPrivateDirectory } from './windows_acl.js';
import { projectStatus } from './project.js';
import { startMcpHttpServer } from './mcp_http.js';
import { writeRegistry } from './store.js';

type Reply = { id?: number; result?: { isError?: boolean; content?: { text: string }[] } };
const call = (id: number, name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
function body<T>(reply: Reply): T {
  assert.notEqual(reply.result?.isError, true, reply.result?.content?.[0]?.text);
  assert.ok(reply.result?.content?.[0]);
  return JSON.parse(reply.result.content[0].text) as T;
}
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-project-binding-')));
  const a = join(root, 'a'), b = join(root, 'b'), launch = join(root, 'launcher'), home = join(root, 'library');
  for (const dir of [a, b, launch]) mkdirSync(dir);
  ensureWindowsPrivateDirectory(home); if (!existsSync(home)) mkdirSync(home, { mode: 0o700 });
  writeRegistry({ version: 4, skills: [], capabilities: [], packageVersions: [] }, home);
  for (const [title, projectPath] of [['Project A', a], ['Project B', b]] as const) addContext({ scope: 'project', projectPath, kind: 'convention', title, body: 'Private project-local fixture.', home });
  addContext({ scope: 'global', kind: 'convention', title: 'Global fixture', body: 'Shared fixture.', home });
  createWorkspaceGroup({ name: 'workspace-a', repos: [{ path: a }], home });
  createWorkspaceGroup({ name: 'workspace-b', repos: [{ path: b }], home });
  return { root, a, b, launch, home };
}
function titles(reply: Reply): string[] { return body<{ results: { title: string }[] }>(reply).results.map(row => row.title).sort(); }

test('stdio workers retain owner-selected project across calls and explicit global stays global', async () => {
  const f = fixture();
  let retirementUnconfirmed = false;
  try {
    const cli = resolve('dist/cli.js');
    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      call(2, 'project_status'), call(3, 'context_search', { query: '*' }),
      call(4, 'workspace_handoff', { workspace: 'workspace-b' }), call(5, 'project_register', { apply: true }),
      call(6, 'mcp_proxy_discover'), call(7, 'mcp_proxy_call', { serverName: 'unapproved-fixture', toolName: 'read', arguments: {} })
    ];
    // Keep one actual stdio server per launcher selection. The former batch
    // charged all six concurrent tools, NTFS authority checks, initialization
    // and owned worker retirement to a single 30s spawn deadline, and gave
    // no phase or matching reply when that deadline expired. An individual
    // operation and EOF retirement still have the same 30s bound.
    const run = (scope: 'unregistered' | 'registered' | 'global' | 'admin', flags: string[]) => new Promise<(id: number) => Reply>((resolveRun, rejectRun) => {
      const child = spawn(process.execPath, [cli, 'mcp', 'serve', ...flags], {
        cwd: f.launch, env: { ...process.env, HARNESS_BUDDY_HOME: f.home }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      });
      const replies = new Map<number, Reply>();
      const maxBytes = 1024 * 1024; // same as spawnSync default buffer limit
      let pending = '';
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let cursor = 0;
      let phase = 'initialize';
      let deadline = 0;
      let failure: Error | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let forced: ReturnType<typeof setTimeout> | undefined;
      let closed = false;
      const stop = (reason: string) => {
        if (failure || closed) return;
        failure = new Error(`MCP ${scope} ${phase}: ${reason}; matched replies=${replies.size}, stderr bytes=${stderrBytes}.`);
        clearTimeout(timer);
        child.stdin.destroy();
        // Forced parent termination cannot prove its native child retirement.
        // Keep the exact private test fixture even if the parent later closes.
        retirementUnconfirmed = true;
        try { child.kill('SIGKILL'); } catch { /* close or bounded refusal below */ }
        forced = setTimeout(() => {
          if (closed) return;
          retirementUnconfirmed = true;
          child.stdout.destroy(); child.stderr.destroy(); child.unref();
          rejectRun(new Error(`MCP ${scope} ${phase}: owned child close unconfirmed; exact disposable fixture retained.`));
        }, 2_000);
      };
      const arm = () => {
        clearTimeout(timer);
        deadline = performance.now() + 30_000;
        timer = setTimeout(() => stop('30s operation deadline exceeded'), 30_000);
      };
      const send = () => {
        if (failure || closed) return;
        const request = requests[cursor];
        if (!request) {
          phase = 'EOF worker retirement';
          arm();
          child.stdin.end();
          return;
        }
        if (!('id' in request)) {
          child.stdin.write(JSON.stringify(request) + '\n');
          cursor++;
          send();
          return;
        }
        phase = request.method === 'tools/call' && 'params' in request && request.params && 'name' in request.params
          ? String(request.params.name) : request.method;
        arm();
        child.stdin.write(JSON.stringify(request) + '\n');
      };
      child.stderr.on('data', (chunk: Buffer) => {
        stderrBytes += chunk.byteLength;
        if (stderrBytes > maxBytes) stop('stderr exceeded byte bound');
      });
      child.stdin.on('error', () => stop('stdin failed'));
      child.on('error', () => stop('child process failed'));
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        if (failure) return;
        if (performance.now() >= deadline) { stop('reply arrived after the monotonic operation deadline'); return; }
        stdoutBytes += Buffer.byteLength(chunk);
        if (stdoutBytes > maxBytes) { stop('stdout exceeded byte bound'); return; }
        pending += chunk;
        for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
          const line = pending.slice(0, end); pending = pending.slice(end + 1);
          const request = requests[cursor];
          try {
            const reply = JSON.parse(line) as Reply & { jsonrpc?: string; error?: unknown };
            if (!request || !('id' in request) || typeof request.id !== 'number' || reply.jsonrpc !== '2.0'
                || reply.id !== request.id || replies.has(request.id) || reply.error !== undefined || !reply.result)
              throw new Error('Unmatched or refused reply.');
            // A saturated event loop may deliver stdout before its overdue
            // timeout callback. Admission uses monotonic time, not callback order.
            if (performance.now() >= deadline) { stop('reply arrived after the monotonic operation deadline'); return; }
            replies.set(request.id, reply);
            cursor++;
            send();
          } catch { stop('invalid, refused or unmatched JSON-RPC reply'); return; }
        }
      });
      child.once('close', (code, signal) => {
        closed = true;
        clearTimeout(timer); clearTimeout(forced);
        if (failure) { rejectRun(failure); return; }
        const onTime = performance.now() < deadline;
        if (!onTime || phase !== 'EOF worker retirement' || code !== 0 || signal !== null || pending.trim() || cursor !== requests.length || replies.size !== requests.filter(request => 'id' in request).length) {
          retirementUnconfirmed = true;
          rejectRun(new Error(`MCP ${scope} ${phase}: incomplete exact shutdown (onTime=${onTime}, exit=${code}, signal=${signal}, matched replies=${replies.size}, stderr bytes=${stderrBytes}); exact disposable fixture retained.`));
          return;
        }
        resolveRun(id => { const reply = replies.get(id); assert.ok(reply, `Missing expected reply ${id}`); return reply; });
      });
      send();
    });
    const unregistered = await run('unregistered', ['--project', f.a]);
    assert.equal(body<{ registration: string }>(unregistered(2)).registration, 'unverified');
    assert.equal(unregistered(3).result?.isError, true);
    for (const id of [6, 7]) {
      assert.equal(unregistered(id).result?.isError, true);
      assert.match(unregistered(id).result?.content?.[0]?.text ?? '', /register|registration/i);
    }
    const registered = spawnSync(process.execPath, [cli, 'registrations', 'register', 'project', '--path', f.a, '--apply'], { cwd: f.launch, encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: f.home }, timeout: 30_000 });
    if (registered.error || registered.status !== 0 || registered.signal !== null) {
      retirementUnconfirmed = true;
      throw new Error(`MCP exact fixture registration process failed (exit=${registered.status}, signal=${registered.signal}, spawnError=${Boolean(registered.error)}); disposable fixture retained.`);
    }
    const a = await run('registered', ['--project', f.a]);
    assert.deepEqual(body<{ projectId: string; scope: string }>(a(2)).projectId, projectStatus(f.a).projectId);
    assert.deepEqual(titles(a(3)), ['Global fixture', 'Project A']);
    assert.equal(a(4).result?.isError, true); assert.equal(a(5).result?.isError, true);
    for (const path of [f.a, f.b, f.launch]) assert.equal(existsSync(join(path, 'AGENTS.md')), false);
    const global = await run('global', ['--global']);
    assert.deepEqual(body(global(2)), { scope: 'global', registered: false, projectId: null });
    assert.deepEqual(titles(global(3)), ['Global fixture']);
    assert.equal(global(4).result?.isError, true); assert.equal(global(5).result?.isError, true);
    const admin = await run('admin', ['--admin', '--project', f.a]);
    assert.equal(body<{ registered: boolean }>(admin(5)).registered, true);
    assert.ok(existsSync(join(f.a, 'AGENTS.md')));
    assert.equal(existsSync(join(f.b, 'AGENTS.md')), false);
    assert.equal(existsSync(join(f.launch, 'AGENTS.md')), false);
  } finally { if (!retirementUnconfirmed) rmSync(f.root, { recursive: true, force: true }); }
});

test('loopback HTTP listeners bind one project; daemon global cannot use tool arguments to select another', async () => {
  const f = fixture();
  async function exercise(projectBinding?: ReturnType<typeof bindMcpProject>) {
    const srv = await startMcpHttpServer({ port: 0, home: f.home, ...(projectBinding ? { projectBinding } : {}) });
    try {
      const headers = { authorization: `Bearer ${srv.token}`, 'content-type': 'application/json' };
      const init = await fetch(srv.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) });
      assert.equal(init.status, 200); const sid = init.headers.get('mcp-session-id'); assert.ok(sid);
      await init.json();
      const sessionHeaders = { ...headers, 'mcp-session-id': sid, 'mcp-protocol-version': '2025-06-18' };
      const ready = await fetch(srv.url, { method: 'POST', headers: sessionHeaders, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
      assert.equal(ready.status, 202);
      const send = async (request: ReturnType<typeof call>) => {
        const response = await fetch(srv.url, { method: 'POST', headers: sessionHeaders, body: JSON.stringify(request) });
        assert.equal(response.status, 200); return await response.json() as Reply;
      };
      const scope = body<{ projectId: string | null; scope: string }>(await send(call(2, 'project_status')));
      const session = body<{ projectId?: string; projectRegistered: boolean; registration: string }>(await send(call(3, 'skill_session_start')));
      const result = titles(await send(call(4, 'context_search', { query: '*' })));
      if (!projectBinding) {
        const matrix = body<{ observedScope: string }>(await send(call(7, 'harness_matrix')));
        assert.equal(matrix.observedScope, 'global');
        const status = body<{ observedScope: string; profiles: { project: unknown } }>(await send(call(8, 'companion_status')));
        assert.equal(status.observedScope, 'global'); assert.equal(status.profiles.project, null);
        assert.equal((await send(call(9, 'companion_doctor'))).result?.isError, true);
      }
      assert.equal((await send(call(5, 'workspace_handoff', { workspace: 'workspace-b' }))).result?.isError, true);
      assert.equal((await send(call(6, 'project_register', { apply: true }))).result?.isError, true);
      return { scope, session, result };
    } finally { await srv.close(); }
  }
  try {
    const cli = resolve('dist/cli.js');
    const registered = spawnSync(process.execPath, [cli, 'registrations', 'register', 'project', '--path', f.a, '--apply'], { cwd: f.launch, encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: f.home }, timeout: 30_000 });
    assert.equal(registered.status, 0, registered.stderr);
    const a = await exercise(bindMcpProject(f.a, true));
    assert.equal(a.scope.projectId, projectStatus(f.a).projectId);
    assert.equal(a.session.projectId, a.scope.projectId);
    assert.equal(a.session.registration, 'registered'); assert.equal(a.session.projectRegistered, false);
    assert.deepEqual(a.result, ['Global fixture', 'Project A']);
    const g = await exercise();
    assert.equal(g.scope.scope, 'global'); assert.equal(g.scope.projectId, null);
    assert.equal(g.session.projectId, undefined);
    assert.equal(g.session.registration, 'global');
    assert.deepEqual(g.result, ['Global fixture']);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('named binding rejects relative and linked aliases but preserves legacy launch compatibility', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-bound-alias-')));
  try {
    const a = join(root, 'a'), alias = join(root, 'alias'); mkdirSync(a);
    symlinkSync(a, alias, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => bindMcpProject('a'), /exact absolute canonical/);
    assert.throws(() => bindMcpProject(alias), /canonical path, not an alias/);
    assert.equal(assertBoundMcpProject(bindMcpProject(alias, false)), a);
    assert.equal(assertBoundMcpProject(bindMcpProject(a)), a);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('named binding refuses directory replacement or birthtime mismatch even after exact owner re-enrollment', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-bound-identity-')));
  try {
    const a = join(root, 'a'), home = join(root, 'library'); mkdirSync(a);
    ensureWindowsPrivateDirectory(home); if (!existsSync(home)) mkdirSync(home, { mode: 0o700 });
    writeRegistry({ version: 4, skills: [], capabilities: [], packageVersions: [] }, home);
    const registered = registerScope('project', a, true, home);
    const binding = bindMcpProject(a);
    assert.equal(assertBoundMcpProject(binding), a);
    requireMcpRegistration(binding, home);
    assert.equal(mcpRegistrationState(binding, home), 'registered');
    if (binding.path === null) throw new Error('Missing fixture project identity.');
    // Same device/inode with different birthtime cannot be treated as the same
    // directory. This deterministic mutation tests the reuse predicate, while
    // the rename/re-enrollment below exercises actual filesystem replacement.
    const reusedInode = { ...binding, birthtimeNs: String(BigInt(binding.birthtimeNs) + 1n) };
    assert.throws(() => assertBoundMcpProject(reusedInode), /project changed/);
    assert.throws(() => requireMcpRegistration(reusedInode, home), /identity changed/);
    renameSync(a, join(root, 'old')); mkdirSync(a);
    assert.throws(() => assertBoundMcpProject(binding), /launcher-bound MCP project changed/);
    assert.throws(() => registerScope('project', a, true, home), /Stale or conflicting/);
    removeRegistration(registered.id, true, home);
    registerScope('project', a, true, home);
    requireMcpRegistration(bindMcpProject(a), home);
    assert.throws(() => requireMcpRegistration(binding, home), /new launcher/);
    assert.equal(mcpRegistrationState(binding, home), 'unverified');
    assert.equal(assertBoundMcpProject(bindMcpProject(null)), undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
