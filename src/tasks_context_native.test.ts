import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  approveCapabilityActivation,
  capabilitySupport,
  importCapability,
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
    assert.equal(JSON.parse(replies.find(r => r.id === 2)!.result!.content![0]!.text).tasks.length, 4);
    assert.equal(JSON.parse(replies.find(r => r.id === 3)!.result!.content![0]!.text).allowed, false);
    assert.equal(JSON.parse(replies.find(r => r.id === 4)!.result!.content![0]!.text).results.length, 1);
    const handoff = JSON.parse(replies.find(r => r.id === 5)!.result!.content![0]!.text) as { pinnedContext: unknown[]; activeTasks: unknown[] };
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
