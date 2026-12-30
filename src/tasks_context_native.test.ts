import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  approveCapabilityActivation,
  capabilitySupport,
  importCapability,
  inspectCapability,
  restoreWiring,
  trustCapability,
  wireCapability
} from './capabilities.js';
import { addContext, buildCrossHarnessHandoff, deleteContext, searchContext, setContextEnabled } from './context.js';
import {
  addTask,
  checkTaskCompletionGate,
  formatStopGateHookOutput,
  listTasks,
  setTaskGatePolicy,
  syncNativeTodoToolEvent,
  updateTask
} from './tasks.js';

function temp(prefix = 'harness-buddy-full-native-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('Codex TOML and Goose YAML third-party MCP wiring preserves existing config and rolls back cleanly', () => {
  const base = temp();
  try {
    const fakeHome = join(base, 'home');
    const library = join(base, 'library');
    const mcpSrc = join(base, 'mcp-src');
    mkdirSync(join(fakeHome, '.codex'), { recursive: true });
    mkdirSync(join(fakeHome, '.config/goose'), { recursive: true });
    mkdirSync(mcpSrc, { recursive: true });

    const origToml = 'model = "gpt-5"\n\n[mcp_servers."harness-buddy"]\ncommand = "harness-buddy"\nargs = ["mcp", "serve"]\n';
    const origYaml = 'GOOSE_PROVIDER: openai\nextensions:\n  harness-buddy:\n    type: stdio\n    cmd: harness-buddy\n';
    writeFileSync(join(fakeHome, '.codex/config.toml'), origToml);
    writeFileSync(join(fakeHome, '.config/goose/config.yaml'), origYaml);
    writeFileSync(join(mcpSrc, 'mcp.json'), JSON.stringify({
      mcpServers: {
        'thirdparty-docs': { command: 'node', args: ['docs.js'], env: { DOCS_API_KEY: '${DOCS_KEY}' } }
      }
    }, null, 2));

    const cap = importCapability('mcp', mcpSrc, { home: library, name: 'thirdparty-docs', description: 'Third-party docs MCP.' });
    trustCapability(cap.id, library);
    approveCapabilityActivation(cap.id, library);

    assert.equal(capabilitySupport('mcp', 'codex'), 'native');
    assert.equal(capabilitySupport('mcp', 'goose'), 'native');

    // Codex TOML merge + duplicate refusal + rollback.
    const codexTx = wireCapability(cap.id, 'codex', fakeHome, library);
    const mergedToml = readFileSync(join(fakeHome, '.codex/config.toml'), 'utf8');
    assert.match(mergedToml, /model = "gpt-5"/);
    assert.match(mergedToml, /\[mcp_servers\."thirdparty-docs"\]/);
    assert.match(mergedToml, /"DOCS_API_KEY" = "\$\{DOCS_KEY\}"/);
    assert.throws(() => wireCapability(cap.id, 'codex', fakeHome, library), /already exists/);
    restoreWiring(codexTx.transaction, library, fakeHome);
    assert.equal(readFileSync(join(fakeHome, '.codex/config.toml'), 'utf8'), origToml);

    // Goose YAML merge + duplicate refusal + rollback.
    const gooseTx = wireCapability(cap.id, 'goose', fakeHome, library);
    const mergedYaml = readFileSync(join(fakeHome, '.config/goose/config.yaml'), 'utf8');
    assert.match(mergedYaml, /GOOSE_PROVIDER: openai/);
    assert.match(mergedYaml, /thirdparty-docs:/);
    assert.match(mergedYaml, /\$\{DOCS_KEY\}/);
    assert.throws(() => wireCapability(cap.id, 'goose', fakeHome, library), /already exists/);
    restoreWiring(gooseTx.transaction, library, fakeHome);
    assert.equal(readFileSync(join(fakeHome, '.config/goose/config.yaml'), 'utf8'), origYaml);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('Opt-in declarative native agent definitions wire to Antigravity (global + project) while default remains fail-closed', () => {
  const base = temp();
  try {
    const fakeHome = join(base, 'home');
    const projectDir = join(base, 'proj');
    const library = join(base, 'library');
    const agentSrc = join(base, 'agent-src');
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(agentSrc, { recursive: true });
    writeFileSync(join(agentSrc, 'reviewer.md'), '---\nname: code-reviewer\ndescription: Reviews diffs for correctness and security.\nmodel: inherit\n---\n\nReview carefully.\n');

    // Default remains strictly disabled without explicit opt-in.
    assert.throws(() => importCapability('agent', agentSrc, { home: library, name: 'code-reviewer' }), /delegation is not supported/);
    assert.equal(capabilitySupport('agent', 'antigravity'), 'unsupported');

    // Explicit opt-in imports & wires data-only declarative definition to Antigravity global and project dirs.
    assert.equal(capabilitySupport('agent', 'antigravity', 'global', true), 'native');
    const cap = importCapability('agent', agentSrc, { home: library, name: 'code-reviewer', description: 'Declarative reviewer.', allowDeclarativeAgents: true });
    trustCapability(cap.id, library);
    approveCapabilityActivation(cap.id, library);

    const globalTx = wireCapability(cap.id, 'antigravity', fakeHome, library, 'global', true);
    assert.ok(existsSync(join(fakeHome, '.gemini/config/agents/code-reviewer.md')));
    restoreWiring(globalTx.transaction, library, fakeHome);
    assert.equal(existsSync(join(fakeHome, '.gemini/config/agents/code-reviewer.md')), false);

    const projTx = wireCapability(cap.id, 'antigravity', projectDir, library, 'project', true);
    assert.ok(existsSync(join(projectDir, '.agents/agents/code-reviewer.md')));
    restoreWiring(projTx.transaction, library, projectDir);
    assert.equal(existsSync(join(projectDir, '.agents/agents/code-reviewer.md')), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('Antigravity agent wire accepts a real package behind an OS-style aliased library parent and rolls back both scopes', () => {
  const physicalBase = realpathSync(temp('harness-buddy-native-alias-'));
  const aliasBase = join(dirname(physicalBase), `${basename(physicalBase)}-path-alias`);
  try {
    symlinkSync(physicalBase, aliasBase, 'junction');
    const fakeHome = join(physicalBase, 'home');
    const projectDir = join(physicalBase, 'project');
    const library = join(aliasBase, 'library');
    const agentSrc = join(physicalBase, 'agent-src');
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(agentSrc, { recursive: true });
    writeFileSync(join(agentSrc, 'reviewer.md'), '---\nname: code-reviewer\ndescription: Reviews diffs for correctness and security.\nmodel: inherit\n---\n\nReview carefully.\n');

    if (process.platform === 'win32') {
      // Windows private registry authority currently refuses junction-backed
      // registry roots. Assert that refusal happens before staging or registry
      // bytes are created; this is not Windows retarget-race coverage.
      assert.throws(()=>importCapability('agent',agentSrc,{home:library,name:'code-reviewer',description:'Synthetic declarative agent path-alias fixture.',allowDeclarativeAgents:true,nativeEntrypoints:{version:1,byHarness:{antigravity:'reviewer.md'}}}),/Windows private storage authority is linked or noncanonical/);
      assert.equal(existsSync(join(physicalBase,'library')),false,'no registry directory may be created through a junction');
      assert.equal(existsSync(join(physicalBase,'library','transactions')),false,'no package staging may be created through a junction');
      assert.equal(existsSync(join(physicalBase,'library','registry.json')),false,'no registry bytes may be published through a junction');
      const canonicalLibrary=join(physicalBase,'canonical-library'),linkedTarget=join(physicalBase,'linked-target');
      mkdirSync(canonicalLibrary);mkdirSync(linkedTarget);
      symlinkSync(linkedTarget,join(canonicalLibrary,'transactions'),'junction');
      const sourceEntriesBefore=fs.readdirSync(canonicalLibrary),targetEntriesBefore=fs.readdirSync(linkedTarget);
      assert.throws(()=>importCapability('agent',agentSrc,{home:canonicalLibrary,name:'canonical-root-fixture',description:'Synthetic transaction-parent junction fixture.',allowDeclarativeAgents:true,nativeEntrypoints:{version:1,byHarness:{antigravity:'reviewer.md'}}}),/Windows private storage authority is linked or noncanonical/);
      assert.deepEqual(fs.readdirSync(canonicalLibrary),sourceEntriesBefore,'a linked transactions parent must remain the only library entry');
      assert.deepEqual(fs.readdirSync(linkedTarget),targetEntriesBefore,'no staging bytes may be written through the transactions junction');
      assert.equal(existsSync(join(canonicalLibrary,'registry.json')),false);
      return;
    }

    const cap = importCapability('agent', agentSrc, {
      home: library,
      name: 'code-reviewer',
      description: 'Synthetic declarative agent path-alias fixture.',
      allowDeclarativeAgents: true,
      nativeEntrypoints: { version: 1, byHarness: { antigravity: 'reviewer.md' } }
    });
    const aliasedPackage = join(library, 'library', 'capabilities', cap.id, cap.name);
    assert.equal(lstatSync(aliasedPackage).isSymbolicLink(), false, 'the package root itself is an ordinary directory');
    assert.notEqual(realpathSync(aliasedPackage), aliasedPackage, 'only an enclosing path alias is present');
    trustCapability(cap.id, library);
    approveCapabilityActivation(cap.id, library);

    const globalTx = wireCapability(cap.id, 'antigravity', fakeHome, library, 'global', true);
    const globalDefinition = join(fakeHome, '.gemini/config/agents/code-reviewer.md');
    assert.equal(readFileSync(globalDefinition, 'utf8'), readFileSync(join(agentSrc, 'reviewer.md'), 'utf8'));
    restoreWiring(globalTx.transaction, library, fakeHome);
    assert.equal(existsSync(globalDefinition), false);

    const projectTx = wireCapability(cap.id, 'antigravity', projectDir, library, 'project', true);
    const projectDefinition = join(projectDir, '.agents/agents/code-reviewer.md');
    assert.equal(readFileSync(projectDefinition, 'utf8'), readFileSync(join(agentSrc, 'reviewer.md'), 'utf8'));
    restoreWiring(projectTx.transaction, library, projectDir);
    assert.equal(existsSync(projectDefinition), false);

    const packagePath = join(library, 'library', 'capabilities', cap.id, cap.name);
    const movedPackage = `${packagePath}.real-directory`;
    renameSync(packagePath, movedPackage);
    symlinkSync(movedPackage, packagePath, 'junction');
    try {
      assert.throws(() => inspectCapability(cap.id, library), /package root is not an ordinary directory/);
    } finally {
      rmSync(packagePath, { force: true });
      renameSync(movedPackage, packagePath);
    }
  } finally {
    rmSync(aliasBase, { recursive: true, force: true });
    rmSync(physicalBase, { recursive: true, force: true });
  }
});

test('aliased registry paths refuse before write on Windows; POSIX rechecks an enclosing alias retarget during package hashing', () => {
  const physicalA = realpathSync(temp('harness-buddy-native-retarget-a-'));
  const physicalB = realpathSync(temp('harness-buddy-native-retarget-b-'));
  const aliasBase = join(dirname(physicalA), `${basename(physicalA)}-retarget-alias`);
  const originalRealpathSync = fs.realpathSync;
  try {
    symlinkSync(physicalA, aliasBase, 'junction');
    const library = join(aliasBase, 'library');
    const agentSrc = join(physicalA, 'agent-src');
    mkdirSync(agentSrc, { recursive: true });
    writeFileSync(join(agentSrc, 'reviewer.md'), '---\nname: code-reviewer\ndescription: Reviews diffs for correctness and security.\nmodel: inherit\n---\n\nReview carefully.\n');
    if (process.platform === 'win32') {
      // The Windows authority boundary refuses this aliased registry before
      // staging. This is deliberately tested as refusal, not as race coverage.
      assert.throws(()=>importCapability('agent',agentSrc,{home:library,name:'code-reviewer',description:'Synthetic alias-retarget fixture.',allowDeclarativeAgents:true,nativeEntrypoints:{version:1,byHarness:{antigravity:'reviewer.md'}}}),/Windows private storage authority is linked or noncanonical/);
      assert.equal(existsSync(join(physicalA,'library')),false);
      assert.equal(existsSync(join(physicalB,'library')),false);
      return;
    }
    const cap = importCapability('agent', agentSrc, {
      home: library,
      name: 'code-reviewer',
      description: 'Synthetic alias-retarget fixture.',
      allowDeclarativeAgents: true,
      nativeEntrypoints: { version: 1, byHarness: { antigravity: 'reviewer.md' } }
    });
    const sourcePackage = join(physicalA, 'library', 'library', 'capabilities', cap.id, cap.name);
    const secondPackage = join(physicalB, 'library', 'library', 'capabilities', cap.id, cap.name);
    mkdirSync(dirname(secondPackage), { recursive: true });
    cpSync(sourcePackage, secondPackage, { recursive: true });
    writeFileSync(join(sourcePackage, 'reviewer.md'), '# Changed after the valid package was copied.\n');

    const aliasedPackage = join(library, 'library', 'capabilities', cap.id, cap.name);
    let retargeted = false;
    Object.assign(fs, {
      realpathSync: (...args: Parameters<typeof fs.realpathSync>) => {
        const result = Reflect.apply(originalRealpathSync, fs, args) as ReturnType<typeof fs.realpathSync>;
        if (!retargeted && args[0] === aliasedPackage) {
          retargeted = true;
          rmSync(aliasBase, { force: true });
          symlinkSync(physicalB, aliasBase, 'junction');
        }
        return result;
      }
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => inspectCapability(cap.id, library), /package path changed|integrity check failed/i);
      assert.equal(retargeted, true, 'the enclosing path alias changed after its first physical resolution');
      assert.equal(realpathSync(aliasedPackage), secondPackage, 'the lexical alias now points at the alternate fixture tree');
    } finally {
      Object.assign(fs, { realpathSync: originalRealpathSync });
      syncBuiltinESMExports();
    }
  } finally {
    Object.assign(fs, { realpathSync: originalRealpathSync });
    syncBuiltinESMExports();
    rmSync(aliasBase, { recursive: true, force: true });
    rmSync(physicalA, { recursive: true, force: true });
    rmSync(physicalB, { recursive: true, force: true });
  }
});

test('Native todo/task tool hooks sync across harnesses, enforce Stop gate without looping, and expose MCP task/context handoffs', () => {
  const base = temp();
  try {
    const home = join(base, 'home');
    const projectDir = join(base, 'app');
    mkdirSync(projectDir, { recursive: true });

    // 1. Intercept Antigravity native `update_steps` and Claude native `TodoWrite` via hook payload.
    const agySync = syncNativeTodoToolEvent({
      cwd: projectDir,
      toolCall: {
        name: 'update_steps',
        args: {
          steps: [
            { title: 'Add native MCP merge', status: 'done' },
            { title: 'Verify stop hook gate', status: 'in_progress' }
          ]
        }
      }
    }, 'antigravity', home);
    assert.equal(agySync.synced, 2);

    const claudeSync = syncNativeTodoToolEvent({
      cwd: projectDir,
      tool_name: 'TodoWrite',
      tool_input: {
        todos: [
          { content: 'Verify stop hook gate', status: 'in_progress', priority: 'high' },
          { content: 'Write release docs', status: 'pending', priority: 'normal' }
        ]
      }
    }, 'claude', home);
    assert.equal(claudeSync.synced, 2);

    const tasks = listTasks({ projectPath: projectDir, home });
    assert.equal(tasks.length, 3);
    assert.equal(tasks.find(t => t.title === 'Verify stop hook gate')?.priority, 'high');

    // 2. Stop gate blocks premature completion when enforced, respects continuationActive, and clears once done.
    setTaskGatePolicy(projectDir, true, home);
    assert.equal(checkTaskCompletionGate(projectDir, home).allowed, false);
    const agyStop = formatStopGateHookOutput('antigravity', { cwd: projectDir, continuationActive: false, terminationReason: 'NO_TOOL_CALL' }, home);
    assert.equal(agyStop.decision, 'continue');
    assert.match(String(agyStop.reason), /Companion task gate/);

    // Never loops when continuationActive is already true or user canceled.
    assert.deepEqual(formatStopGateHookOutput('antigravity', { cwd: projectDir, continuationActive: true }, home), {});
    assert.deepEqual(formatStopGateHookOutput('antigravity', { cwd: projectDir, terminationReason: 'USER_CANCELED' }, home), {});

    // Mark open tasks done -> stop gate allows completion!
    for (const t of tasks.filter(x => x.status !== 'done')) updateTask({ id: t.id, status: 'done', home });
    assert.equal(checkTaskCompletionGate(projectDir, home).allowed, true);
    assert.deepEqual(formatStopGateHookOutput('antigravity', { cwd: projectDir, continuationActive: false }, home), {});

    // Add a fresh task via CLI/API and add scoped global + project context.
    addTask({ projectPath: projectDir, title: 'Next sprint item', priority: 'high', home });
    const globalCtx = addContext({ scope: 'global', kind: 'convention', title: 'Commit style', body: 'Use conventional commits everywhere.', pinned: true, home });
    const projCtx = addContext({ scope: 'project', projectPath: projectDir, kind: 'architecture', title: 'Storage layer', body: 'Use built-in node:sqlite with WAL mode.', pinned: true, home });
    assert.throws(() => addContext({ scope: 'project', projectPath: projectDir, kind: 'goal', title: 'Leak', body: 'ghp_012345678901234567890123456789', home }), /credential/);
    assert.equal(searchContext('WAL mode', { projectPath: projectDir, home }).length, 1);

    // 3. Runtime MCP exposes task_list, task_gate_status, context_search, and context_handoff cleanly.
    const cliEntry = resolve('dist/cli.js');
    const mcp = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cliEntry, 'mcp', 'serve'], {
      encoding: 'utf8',
      cwd: projectDir,
      input: [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'antigravity', version: '2.0.0' } } }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'task_list', arguments: {} } }),
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'task_gate_status', arguments: {} } }),
        JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'context_search', arguments: { query: 'SQLite WAL' } } }),
        JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'context_handoff', arguments: {} } })
      ].join('\n') + '\n',
      env: { ...process.env, HARNESS_BUDDY_HOME: home }
    });
    assert.equal(mcp.status, 0, mcp.stderr);
    const replies = mcp.stdout.trim().split('\n').map(l => JSON.parse(l) as { id?: number; result?: { isError?: boolean; content?: { text: string }[] } });
    const payload = (id: number, tool: string) => {
      const matching = replies.filter(r => r.id === id);
      assert.equal(matching.length, 1, tool + ': exact one reply required');
      const value = matching[0]?.result;
      assert.ok(value?.content?.[0], tool + ': missing structured tool result');
      let parsed: Record<string, unknown>;
      try {
        const body: unknown = JSON.parse(value.content[0].text);
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
        parsed = body as Record<string, unknown>;
      } catch { throw new Error(tool + ': malformed structured tool result'); }
      const error = parsed.error && typeof parsed.error === 'object' ? parsed.error as { message?: unknown } : undefined;
      const message = typeof error?.message === 'string' ? error.message : '';
      const reason = /database (?:is )?locked|database table is locked|SQLITE_BUSY/i.test(message) ? 'SQLITE_BUSY'
        : /unable to open database file|SQLITE_CANTOPEN/i.test(message) ? 'SQLITE_CANTOPEN'
        : /disk I\/O error|SQLITE_IOERR/i.test(message) ? 'SQLITE_IOERR'
        : /readonly database|SQLITE_READONLY/i.test(message) ? 'SQLITE_READONLY' : 'other';
      assert.equal(value.isError, false, tool + ': tool returned error; classified cause=' + reason);
      return parsed;
    };
    const taskRows = payload(2, 'task_list').tasks;
    assert.ok(Array.isArray(taskRows), 'task_list: missing tasks array');
    assert.equal(taskRows.length, 4);
    assert.equal(payload(3, 'task_gate_status').allowed, false);
    const contextRows = payload(4, 'context_search').results;
    assert.ok(Array.isArray(contextRows), 'context_search: missing results array');
    assert.equal(contextRows.length, 1);
    const handoff = payload(5, 'context_handoff');
    assert.ok(Array.isArray(handoff.pinnedContext) && Array.isArray(handoff.activeTasks), 'context_handoff: missing arrays');
    assert.equal(handoff.pinnedContext.length, 2);
    assert.equal(handoff.activeTasks.length, 1);
    assert.ok(!JSON.stringify(handoff).includes(projectDir), 'Handoff must never leak private host paths');

    // Disable & delete context entries cleanly.
    setContextEnabled(projCtx.id, false, home);
    assert.equal(searchContext('WAL mode', { projectPath: projectDir, home }).length, 0);
    assert.equal(deleteContext(globalCtx.id, home), true);
    assert.ok(buildCrossHarnessHandoff(projectDir, home));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('context search survives a real held WAL exclusive lock and returns the exact saved context', async () => {
  const base = temp('harness-buddy-context-wal-');
  let worker: Worker | undefined;
  try {
    const saved = addContext({ scope: 'global', kind: 'architecture', title: 'WAL ownership', body: 'Authored context lock witness.', home: base });
    // A separate SQLite connection in an actual worker holds the WAL in
    // exclusive locking mode. No fake DatabaseSync, clock or context result.
    const lockState = new Int32Array(new SharedArrayBuffer(4));
    worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(workerData.path);
      const state = new Int32Array(workerData.state);
      db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;');
      db.prepare('SELECT count(*) FROM context_items').get();
      parentPort.once('message', (msg) => {
        if (msg !== 'release') throw Error('Unexpected lock fixture message');
        setTimeout(() => {
          Atomics.store(state, 0, 1); // release has actually been admitted by the holder
          db.exec('COMMIT'); db.close(); parentPort.postMessage('released');
        }, 200);
      });
      parentPort.postMessage('locked');
    `, { eval: true, workerData: { path: join(base, 'context.sqlite'), state: lockState.buffer } });
    const [locked] = await once(worker, 'message', { signal: AbortSignal.timeout(10000) });
    assert.equal(locked, 'locked');
    // Independent zero-wait real connection proves the exact lock is held;
    // merely sleeping or observing the holder's self-reported "locked" is insufficient.
    let noWait: DatabaseSync | undefined;
    try {
      assert.throws(() => {
        noWait = new DatabaseSync(join(base, 'context.sqlite'), { readOnly: true, timeout: 0 });
        noWait.prepare('SELECT count(*) FROM context_items').get();
      }, (error: unknown) => {
        const sqlite = error as { code?: string; errcode?: number };
        return sqlite?.code === 'ERR_SQLITE_ERROR' && typeof sqlite.errcode === 'number' && (sqlite.errcode & 0xff) === 5;
      }, 'A real immediate SQLite reader must observe SQLITE_BUSY while the holder retains the lock');
    } finally { noWait?.close(); }
    assert.equal(Atomics.load(lockState, 0), 0, 'Holder has not yet admitted release');
    const release = once(worker, 'message', { signal: AbortSignal.timeout(10000) });
    // If the synchronous search itself throws, the bounded observation must
    // not later become an unhandled rejection during fixture cleanup.
    void release.catch(() => {});
    worker.postMessage('release');
    const found = searchContext('Authored context lock witness', { home: base });
    assert.equal(Atomics.load(lockState, 0), 1, 'Successful context query requires admitted holder release');
    assert.deepEqual(found.map(row => row.id), [saved.id]);
    assert.deepEqual(await release, ['released']);
  } finally {
    if (worker) await worker.terminate();
    rmSync(base, { recursive: true, force: true });
  }
});

test('task completion gate survives a real held WAL exclusive lock and preserves exact enforced blockers', async () => {
  const base = temp('harness-buddy-task-wal-');
  let worker: Worker | undefined;
  try {
    const projectDir = join(base, 'app');
    mkdirSync(projectDir);
    const saved = addTask({ projectPath: projectDir, title: 'Required task lock witness', home: base });
    const policy = setTaskGatePolicy(projectDir, true, base);
    const lockState = new Int32Array(new SharedArrayBuffer(4));
    worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(workerData.path);
      const state = new Int32Array(workerData.state);
      db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;');
      db.prepare('SELECT count(*) FROM task_policy').get();
      parentPort.once('message', (msg) => {
        if (msg !== 'release') throw Error('Unexpected lock fixture message');
        setTimeout(() => {
          Atomics.store(state, 0, 1);
          db.exec('COMMIT'); db.close(); parentPort.postMessage('released');
        }, 200);
      });
      parentPort.postMessage('locked');
    `, { eval: true, workerData: { path: join(base, 'tasks.sqlite'), state: lockState.buffer } });
    const [locked] = await once(worker, 'message', { signal: AbortSignal.timeout(10000) });
    assert.equal(locked, 'locked');
    let noWait: DatabaseSync | undefined;
    try {
      assert.throws(() => {
        noWait = new DatabaseSync(join(base, 'tasks.sqlite'), { readOnly: true, timeout: 0 });
        noWait.prepare('SELECT enforce_gate FROM task_policy').get();
      }, (error: unknown) => {
        const sqlite = error as { code?: string; errcode?: number };
        return sqlite?.code === 'ERR_SQLITE_ERROR' && typeof sqlite.errcode === 'number' && (sqlite.errcode & 0xff) === 5;
      }, 'A real immediate task-policy reader must observe SQLITE_BUSY while the holder retains the lock');
    } finally { noWait?.close(); }
    assert.equal(Atomics.load(lockState, 0), 0, 'Holder has not yet admitted release');
    const release = once(worker, 'message', { signal: AbortSignal.timeout(10000) });
    void release.catch(() => {});
    worker.postMessage('release');
    const gate = checkTaskCompletionGate(projectDir, base);
    assert.equal(Atomics.load(lockState, 0), 1, 'Successful gate requires admitted holder release');
    assert.deepEqual(gate, {
      projectKey: policy.projectKey,
      enforceGate: true,
      allowed: false,
      totalTasks: 1,
      openRequiredCount: 1,
      openInProgressCount: 0,
      blockingTasks: [{ id: saved.id, title: saved.title, status: 'pending', sourceHarness: 'cli' }]
    });
    assert.deepEqual(await release, ['released']);
    updateTask({ id: saved.id, status: 'done', home: base });
    assert.deepEqual(checkTaskCompletionGate(projectDir, base), {
      projectKey: policy.projectKey,
      enforceGate: true,
      allowed: true,
      totalTasks: 1,
      openRequiredCount: 0,
      openInProgressCount: 0,
      blockingTasks: []
    });
  } finally {
    if (worker) await worker.terminate();
    rmSync(base, { recursive: true, force: true });
  }
});
