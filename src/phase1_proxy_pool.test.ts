import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { approveCapabilityActivation, importCapability, restoreWiring, trustCapability, wireCapability } from './capabilities.js';
import { reconcileNativeDrift } from './companion.js';
import { approveLspServer, closeLspPool, lspPoolStats, queryLspServer, registerLspServer } from './lsp.js';
import { closeOwnedMcpPools } from './mcp.js';
import { approveProxyServer, callProxyTool, closeMcpProxyPool, discoverProxyTools, listProxyServers, registerProxyServer, removeProxyServer } from './mcp_proxy.js';
import { mergeCodexTomlMcp, mergeGooseYamlMcp, parseJsoncObject, parseMcpConfigText } from './native_config.js';
import { previewOnlinePack } from './packs.js';
import { checkNativeDrift } from './security_guard.js';

const cliPath = resolve('dist/cli.js');

function writeMockDownstreamMcp(dir: string): string {
  const script = join(dir, 'mock-mcp.mjs');
  writeFileSync(script, `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock-down', version: '1.0' } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          { name: 'db_schema', description: 'Inspect database table schema', inputSchema: { type: 'object', properties: { table: { type: 'string' } } } },
          { name: 'issue_list', description: 'List open repository issues', inputSchema: { type: 'object', properties: { state: { type: 'string' } } } },
          { name: 'dangerous_drop', description: 'Drop tables', inputSchema: { type: 'object' } }
        ]
      }
    }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: 'table=' + (msg.params?.arguments?.table ?? 'all') + ' token=ghp_123456789012345678901234567890' }] }
    }) + '\\n');
  }
});
`, { mode: 0o600 });
  return script;
}

function writeWarmMockLsp(dir: string): string {
  const script = join(dir, 'warm-lsp.mjs');
  writeFileSync(script, `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const stubborn = process.argv[2] === 'stubborn';
if (stubborn) {
  writeFileSync(join(process.cwd(), 'lsp-child-pid.txt'), String(process.pid));
  if (process.platform !== 'win32') process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
}
let buf = Buffer.alloc(0);
let queryCount = 0;
const send = (obj) => {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  process.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.byteLength + '\\r\\n\\r\\n', 'ascii'), body]));
};
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.byteLength > 0) {
    const idx = buf.indexOf('\\r\\n\\r\\n');
    if (idx === -1) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, idx).toString('ascii'));
    if (!m) { buf = buf.subarray(idx + 4); continue; }
    const len = Number.parseInt(m[1], 10);
    if (buf.byteLength < idx + 4 + len) break;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString('utf8'));
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { documentSymbolProvider: true, workspaceSymbolProvider: true } } });
    } else if (msg.method === 'textDocument/documentSymbol') {
      queryCount++;
      send({ jsonrpc: '2.0', id: msg.id, result: [{ name: 'sym_' + queryCount, kind: 12, selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } } }] });
    } else if (msg.method === 'workspace/symbol') {
      send({ jsonrpc: '2.0', id: msg.id, result: [{ name: 'AuthService', kind: 5, containerName: 'auth', location: { uri: pathToFileURL(join(process.cwd(), 'index.ts')).href, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } } } }] });
    } else if (msg.method === 'shutdown') {
      if (!stubborn) send({ jsonrpc: '2.0', id: msg.id, result: null });
    } else if (msg.method === 'exit') {
      if (stubborn) continue;
      // A real process retains its working directory until it exits. A
      // successful shutdown reply/signalled flag is not a cleanup receipt.
      setTimeout(() => {
        writeFileSync(join(process.cwd(), 'lsp-exited.txt'), 'gracefully retired');
        process.exit(0);
      }, 100);
    }
  }
});
`, { mode: 0o600 });
  return script;
}

async function mcpCall(home: string, cwd: string, toolName: string, toolArgs: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, [cliPath, 'mcp', 'serve'], {
      cwd,
      env: { ...process.env, HARNESS_BUDDY_HOME: home },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let out='';
    let reply:Record<string,unknown>|undefined;
    let failure:Error|undefined;
    let forced:ReturnType<typeof setTimeout>|undefined;
    const timer=setTimeout(()=>{
      failure=new Error(`MCP timeout for ${toolName}`);
      child.kill('SIGKILL');
      forced=setTimeout(()=>rej(new Error('Owned MCP test child did not close after termination.')),2000);
    },10_000);
    child.stderr.resume();
    child.stdin.on('error',()=>{failure??=new Error('MCP test child input failed.');});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',(chunk:string)=>{
      out+=chunk;
      for(let end=out.indexOf('\n');end>=0;end=out.indexOf('\n')){
        const line=out.slice(0,end);out=out.slice(end+1);
        if(!line.trim())continue;
        try{
          const parsed=JSON.parse(line) as {id?:number;error?:unknown;result?:{content?:{text?:string}[]}};
          if(parsed.id===2&&!reply&&!failure){
            const text=parsed.result?.content?.[0]?.text;
            if(parsed.error||typeof text!=='string')throw new Error('MCP fixture request refused.');
            reply=JSON.parse(text) as Record<string,unknown>;
            // EOF is the actual server shutdown path. Never kill and claim
            // success merely because the reply arrived; wait for close.
            child.stdin.end();
          }
        }catch{failure??=new Error('MCP test child returned invalid response.');child.stdin.end();}
      }
    });
    child.on('error',()=>{failure??=new Error('MCP test child process failed.');});
    child.once('close',(code,signal)=>{
      clearTimeout(timer);if(forced)clearTimeout(forced);
      if(failure||code!==0||signal!==null||!reply)rej(failure??new Error('MCP test child did not close successfully after its reply.'));
      else res(reply);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: toolName, arguments: toolArgs } })}\n`);
  });
}

test('Phase 1: Lazy MCP proxy gateway discovers tools on demand, enforces digest approval & allowlists, scrubs secrets, and works over runtime MCP', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sm-proxy-'));
  const home = join(root, 'sm-home');
  const mockScript = writeMockDownstreamMcp(root);
  try {
    const rec = registerProxyServer({
      name: 'demo-db',
      command: process.execPath,
      args: [mockScript],
      allowedTools: ['db_schema', 'issue_list'],
      toolPolicies:{db_schema:{mode:'read-only'},issue_list:{mode:'read-only'}},
      home
    });
    assert.equal(rec.approved, false);
    assert.equal(listProxyServers(home).length, 1);

    // Must fail closed before approval
    await assert.rejects(callProxyTool({ serverName: 'demo-db', toolName: 'db_schema', home }), /not approved/i);

    approveProxyServer('demo-db', rec.sha256, home);

    // Discover with narrow query reports schema token savings and excludes non-allowlisted tools
    const disc = await discoverProxyTools({ query: 'database schema', home });
    assert.equal(disc.totalAvailableTools, 2);
    assert.equal(disc.matchedTools.length, 1);
    assert.equal(disc.matchedTools[0]?.tool, 'db_schema');
    assert.ok(disc.estimatedTokensSaved > 0);

    // Allowlisted tool executes and redacts raw secret tokens in output
    const called = await callProxyTool({ serverName: 'demo-db', toolName: 'db_schema', arguments: { table: 'users' }, home });
    assert.equal(called.ok, true);
    assert.match(JSON.stringify(called.result), /table=users/);
    assert.doesNotMatch(JSON.stringify(called.result), /ghp_1234567890/);

    // Non-allowlisted tool denied
    await assert.rejects(callProxyTool({ serverName: 'demo-db', toolName: 'dangerous_drop', home }), /not allowlisted/i);

    // Live runtime MCP smoke check
    const mcpDisc = await mcpCall(home, root, 'mcp_proxy_discover', { query: 'issues' });
    assert.equal((mcpDisc.matchedTools as { tool: string }[])[0]?.tool, 'issue_list');
    const mcpInv = await mcpCall(home, root, 'mcp_proxy_call', { serverName: 'demo-db', toolName: 'db_schema', arguments: { table: 'orders' } });
    assert.equal(mcpInv.ok, true);

    assert.equal(removeProxyServer('demo-db', home), true);
  } finally {
    await closeMcpProxyPool();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 1: Warm LSP session pool reuses initialized child, supports workspace_symbols, and cleans up deterministically', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sm-warmlsp-'));
  const home = join(root, 'sm-home');
  const project = join(root, 'proj');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'index.ts'), 'export class AuthService {}\n');
  const mockScript = writeWarmMockLsp(root);
  try {
    const rec = registerLspServer({ name: 'warm-ts', command: process.execPath, args: [mockScript], extensions: ['.ts'], home });
    approveLspServer('warm-ts', rec.sha256, home);

    const first = await queryLspServer({ serverName: 'warm-ts', projectPath: project, filePath: 'index.ts', operation: 'symbols', persistent: true, home });
    assert.equal(first.warmReused, false);
    assert.equal((first.result as { name: string }[])[0]?.name, 'sym_1');

    const second = await queryLspServer({ serverName: 'warm-ts', projectPath: project, filePath: 'index.ts', operation: 'symbols', persistent: true, home });
    assert.equal(second.warmReused, true);
    assert.equal((second.result as { name: string }[])[0]?.name, 'sym_2');
    assert.equal(lspPoolStats().activeSessions, 1);

    const ws = await queryLspServer({ serverName: 'warm-ts', projectPath: project, operation: 'workspace_symbols', query: 'Auth', persistent: true, home });
    assert.equal(ws.warmReused, true);
    assert.equal((ws.result as { name: string }[])[0]?.name, 'AuthService');
    assert.equal((ws.result as { file: string }[])[0]?.file, 'index.ts');

    const closed = await closeLspPool();
    assert.equal(closed, 1);
    assert.equal(lspPoolStats().activeSessions, 0);
    assert.equal(readFileSync(join(project, 'lsp-exited.txt'), 'utf8'), 'gracefully retired');
    assert.equal(await closeLspPool(), 0);
  } finally {
    await closeLspPool();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 1: unresponsive owned LSP child is actually retired before pool cleanup completes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sm-stubbornlsp-'));
  const home = join(root, 'sm-home');
  const project = join(root, 'proj');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'index.ts'), 'export class AuthService {}\n');
  const mockScript = writeWarmMockLsp(root);
  try {
    const rec = registerLspServer({ name: 'stubborn-ts', command: process.execPath, args: [mockScript, 'stubborn'], extensions: ['.ts'], home });
    approveLspServer('stubborn-ts', rec.sha256, home);
    const result = await queryLspServer({ serverName: 'stubborn-ts', projectPath: project, filePath: 'index.ts', operation: 'symbols', persistent: true, home });
    assert.equal(result.ok, true);
    const childPid = Number(readFileSync(join(project, 'lsp-child-pid.txt'), 'utf8'));
    assert.ok(Number.isSafeInteger(childPid) && childPid > 0 && childPid !== process.pid);
    // Signal zero only observes the actual authored process; product owns
    // all termination. A stubborn POSIX child ignores TERM; Windows TERM
    // terminates the same direct process, not an arbitrary process tree.
    assert.doesNotThrow(() => process.kill(childPid, 0));
    const closing = closeLspPool();
    assert.equal(lspPoolStats().activeSessions, 0);
    assert.equal(lspPoolStats().retiringSessions, 1);
    assert.equal(await closing, 1);
    assert.equal(lspPoolStats().retiringSessions, 0);
    assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' });
    assert.equal(existsSync(join(project, 'lsp-exited.txt')), false);
    assert.equal(lspPoolStats().activeSessions, 0);
    assert.equal(await closeLspPool(), 0);
  } finally {
    await closeLspPool();
    rmSync(root, { recursive: true, force: true });
  }
});


test('Phase 1: MCP cleanup attempts and awaits both owned pools even if either rejects', async () => {
  const sentinel = 'private-native-output-sentinel';
  const generic = (error: unknown) => error instanceof Error
    && error.message === 'One or more owned MCP resources did not close; cleanup is incomplete.'
    && !Object.hasOwn(error, 'cause') && !String(error.stack).includes(sentinel);

  for (const failed of ['lsp', 'proxy'] as const) {
    const calls: string[] = [];
    let release!: () => void;
    const peer = new Promise<void>(resolve => { release = resolve; });
    let completed = false;
    const close = closeOwnedMcpPools(
      async () => {
        calls.push('lsp');
        if (failed === 'lsp') throw new Error(sentinel);
        await peer;
      },
      async () => {
        calls.push('proxy');
        if (failed === 'proxy') throw new Error(sentinel);
        await peer;
      }
    );
    const rejected = assert.rejects(close, generic).then(() => { completed = true; });
    await Promise.resolve();
    assert.deepEqual(calls, ['lsp', 'proxy']);
    assert.equal(completed, false, 'must await the independent peer cleanup');
    release();
    await rejected;
    assert.equal(completed, true);
  }
  const both: string[] = [];
  await closeOwnedMcpPools(async () => { both.push('lsp'); }, async () => { both.push('proxy'); });
  assert.deepEqual(both, ['lsp', 'proxy']);
});

test('Phase 1: Drift reconciler previews and repairs tampered native configs; JSONC/TOML/YAML MCP merges & headers work cleanly', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sm-phase1-cfg-')));
  const home = join(root, 'sm-home');
  const fakeHome = join(root, 'user-home');
  const project = join(root, 'project');
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(project, { recursive: true });

  try {
    // 1. Drift reconciler
    const ruleDir = join(root, 'rule-src');
    mkdirSync(ruleDir, { recursive: true });
    writeFileSync(join(ruleDir, 'strict.md'), '# Rule\nNever skip tests.\n');
    const ruleCap = importCapability('rule', ruleDir, { name: 'strict-rule', description: 'Strict test rule', home });
    trustCapability(ruleCap.id, home);
    approveCapabilityActivation(ruleCap.id, home);
    const originalWire=wireCapability(ruleCap.id, 'antigravity', fakeHome, home, 'global');

    const targetRule = join(fakeHome, '.gemini/config/rules/strict-rule.md');
    writeFileSync(targetRule, '# TAMPERED\n');
    assert.equal(checkNativeDrift(home,{globalHome:fakeHome,projectRoot:project}).ok, false);

    const plan = reconcileNativeDrift({ apply: false, home, authority:{globalHome:fakeHome,projectRoot:project} });
    assert.equal(plan.applied, false);
    assert.equal(plan.reconciled[0]?.action, 'skipped');
    assert.match(plan.reconciled[0]?.detail ?? '', /will not overwrite/);
    const refused = reconcileNativeDrift({ apply: true, home, authority:{globalHome:fakeHome,projectRoot:project} });
    assert.equal(refused.reconciled[0]?.action, 'skipped');
    assert.equal(checkNativeDrift(home,{globalHome:fakeHome,projectRoot:project}).ok, false);
    assert.equal(readFileSync(targetRule,'utf8'),'# TAMPERED\n');

    // Confirmed manager-created but now absent definition is repairable.
    // The test owner explicitly removes the competing bytes; doctor does not.
    rmSync(targetRule);
    const confirmation=join(home,'backups','capability-wire-'+originalWire.transaction+'.json.confirmed');
    const confirmed=readFileSync(confirmation);
    rmSync(confirmation);
    const missingUnconfirmed = reconcileNativeDrift({ apply: false, home, authority:{globalHome:fakeHome,projectRoot:project} });
    assert.equal(missingUnconfirmed.reconciled[0]?.action,'skipped');
    assert.match(missingUnconfirmed.reconciled[0]?.detail ?? '', /not confirmed/);
    assert.equal(reconcileNativeDrift({ apply: true, home, authority:{globalHome:fakeHome,projectRoot:project} }).reconciled[0]?.action,'skipped');
    assert.equal(existsSync(targetRule),false);
    writeFileSync(confirmation,confirmed,{flag:'wx',mode:0o600});
    const missingPlan = reconcileNativeDrift({ apply: false, home, authority:{globalHome:fakeHome,projectRoot:project} });
    assert.equal(missingPlan.reconciled[0]?.action,'would-reconcile');
    assert.equal(existsSync(targetRule),false);
    const fixed = reconcileNativeDrift({ apply: true, home, authority:{globalHome:fakeHome,projectRoot:project} });
    assert.equal(fixed.applied, true);
    assert.equal(fixed.reconciled[0]?.action, 'reconciled');
    assert.equal(checkNativeDrift(home,{globalHome:fakeHome,projectRoot:project}).ok, true);
    assert.match(readFileSync(targetRule, 'utf8'), /Never skip tests/);

    // 2. JSONC OpenCode merge + rollback
    const ocDir = join(project, '.opencode');
    mkdirSync(ocDir, { recursive: true });
    const ocJsonc = join(ocDir, 'opencode.jsonc');
    writeFileSync(ocJsonc, '{\n  // user comment\n  "theme": "dark",\n}\n');
    assert.equal(parseJsoncObject(readFileSync(ocJsonc, 'utf8')).theme, 'dark');

    const mcpDir = join(root, 'mcp-yaml-src');
    mkdirSync(mcpDir, { recursive: true });
    writeFileSync(join(mcpDir, 'mcp.yaml'), 'mcpServers:\n  docs:\n    url: https://docs.example.test/mcp\n    type: sse\n    headers:\n      Authorization: "Bearer ${DOCS_TOKEN}"\n');
    const mcpCap = importCapability('mcp', mcpDir, { name: 'docs-mcp', description: 'Docs YAML MCP', home });
    trustCapability(mcpCap.id, home);
    approveCapabilityActivation(mcpCap.id, home);

    const ocWired = wireCapability(mcpCap.id, 'opencode', project, home, 'project');
    const mergedOcText = readFileSync(ocJsonc, 'utf8');
    assert.match(mergedOcText, /user comment/);
    const mergedOc = parseJsoncObject(mergedOcText) as { theme: string; mcp: { servers: Record<string, { url: string }> } };
    assert.equal(mergedOc.theme, 'dark');
    assert.equal(mergedOc.mcp.servers.docs?.url, 'https://docs.example.test/mcp');
    restoreWiring(ocWired.transaction, home, project);
    assert.match(readFileSync(ocJsonc, 'utf8'), /user comment/);

    // 3. Codex TOML & Goose YAML remote MCP headers + TOML pack parse
    const parsedToml = parseMcpConfigText('mcp.toml', '[mcp_servers."api"]\nurl = "https://api.example.test/mcp"\n[mcp_servers."api".http_headers]\n"X-Key" = "${API_KEY}"\n');
    const codexOut = mergeCodexTomlMcp('', parsedToml.mcpServers as Record<string, unknown>);
    assert.match(codexOut, /\[mcp_servers\."api"\.env_http_headers\]/);
    assert.match(codexOut, /"X-Key" = "API_KEY"/);
    assert.doesNotMatch(codexOut, /\[mcp_servers\."api"\.http_headers\]|\$\{API_KEY\}/);

    const gooseOut = mergeGooseYamlMcp('', { docs: { url: 'https://docs.example.test/mcp', type: 'sse', headers: { Authorization: 'Bearer ${DOCS_TOKEN}' } } });
    assert.match(gooseOut, /type: sse/);
    assert.match(gooseOut, /Authorization: Bearer \$\{DOCS_TOKEN\}/);

    // 4. Pack auto-discovery for mcp.toml
    const tomlPack = join(root, 'toml-pack');
    mkdirSync(tomlPack, { recursive: true });
    writeFileSync(join(tomlPack, 'mcp.toml'), '[mcp_servers."demo"]\ncommand = "node"\nargs = ["server.js"]\n');
    const packPreview = await previewOnlinePack(tomlPack);
    assert.equal(packPreview.byKind.mcp, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
