import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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

test('stdio workers retain owner-selected project across calls and explicit global stays global', () => {
  const f = fixture();
  try {
    const cli = resolve('dist/cli.js');
    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      call(2, 'project_status'), call(3, 'context_search', { query: '*' }),
      call(4, 'workspace_handoff', { workspace: 'workspace-b' }), call(5, 'project_register', { apply: true }),
      call(6, 'mcp_proxy_discover'), call(7, 'mcp_proxy_call', { serverName: 'unapproved-fixture', toolName: 'read', arguments: {} })
    ];
    const run = (flags: string[]) => {
      const result = spawnSync(process.execPath, [cli, 'mcp', 'serve', ...flags], { cwd: f.launch, input: requests.map(row => JSON.stringify(row)).join('\n') + '\n', encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: f.home }, timeout: 30_000 });
      assert.equal(result.status, 0, result.stderr);
      const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line) as Reply);
      return (id: number) => replies.find(reply => reply.id === id)!;
    };
    const unregistered = run(['--project', f.a]);
    assert.equal(body<{ registration: string }>(unregistered(2)).registration, 'unverified');
    assert.equal(unregistered(3).result?.isError, true);
    for (const id of [6, 7]) {
      assert.equal(unregistered(id).result?.isError, true);
      assert.match(unregistered(id).result?.content?.[0]?.text ?? '', /register|registration/i);
    }
    const registered = spawnSync(process.execPath, [cli, 'registrations', 'register', 'project', '--path', f.a, '--apply'], { cwd: f.launch, encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: f.home }, timeout: 30_000 });
    assert.equal(registered.status, 0, registered.stderr);
    const a = run(['--project', f.a]);
    assert.deepEqual(body<{ projectId: string; scope: string }>(a(2)).projectId, projectStatus(f.a).projectId);
    assert.deepEqual(titles(a(3)), ['Global fixture', 'Project A']);
    assert.equal(a(4).result?.isError, true); assert.equal(a(5).result?.isError, true);
    for (const path of [f.a, f.b, f.launch]) assert.equal(existsSync(join(path, 'AGENTS.md')), false);
    const global = run(['--global']);
    assert.deepEqual(body(global(2)), { scope: 'global', registered: false, projectId: null });
    assert.deepEqual(titles(global(3)), ['Global fixture']);
    assert.equal(global(4).result?.isError, true); assert.equal(global(5).result?.isError, true);
    const admin = run(['--admin', '--project', f.a]);
    assert.equal(body<{ registered: boolean }>(admin(5)).registered, true);
    assert.ok(existsSync(join(f.a, 'AGENTS.md')));
    assert.equal(existsSync(join(f.b, 'AGENTS.md')), false);
    assert.equal(existsSync(join(f.launch, 'AGENTS.md')), false);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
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
