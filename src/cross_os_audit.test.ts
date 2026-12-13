import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { connectGuardHooksAll, connectPromptHooksAll, disconnectGuardHooksAll, formatPromptHookCommand } from './harness.js';
import { listSecretBackends, resolveSecretReference } from './secrets.js';
import { evaluatePreToolUse, formatPreToolHookOutput } from './security_guard.js';

const tempDir = (): string => mkdtempSync(join(tmpdir(), 'skill-manager-cross-os-'));

test('Cross-OS & Multi-Harness: Cursor flat hooks + permission contract, Claude seconds timeout, Windows cmd.exe quoting, and OS keyrings', () => {
  const root = tempDir();
  try {
    const fakeHome = join(root, 'home');
    const data = join(root, 'data');
    const project = join(root, 'proj');
    mkdirSync(join(fakeHome, '.cursor'), { recursive: true });
    mkdirSync(join(fakeHome, '.claude'), { recursive: true });
    mkdirSync(join(fakeHome, '.gemini'), { recursive: true });
    mkdirSync(project, { recursive: true });

    // Seed pre-existing Cursor flat hook (ponytail-style) to ensure flat format & preservation
    writeFileSync(join(fakeHome, '.cursor', 'hooks.json'), JSON.stringify({
      version: 1,
      hooks: {
        sessionStart: [{ command: 'node "/opt/other/hook.js"', timeout: 5 }]
      }
    }, null, 2));

    const installed = connectGuardHooksAll(fakeHome, false, '/usr/local/bin/skill-manager');
    const cursorRes = installed.find(r => r.harness === 'cursor');
    assert.equal(cursorRes?.action, 'added');

    const cursorJson = JSON.parse(readFileSync(join(fakeHome, '.cursor', 'hooks.json'), 'utf8')) as {
      hooks: Record<string, { command?: string; timeout?: number; hooks?: unknown }[]>;
    };
    assert.equal(cursorJson.hooks.sessionStart?.length, 1);
    // Cursor entries MUST be flat { command, timeout } without nested .hooks wrapper
    assert.equal(cursorJson.hooks.beforeShellExecution?.length, 1);
    assert.equal(typeof cursorJson.hooks.beforeShellExecution?.[0]?.command, 'string');
    assert.equal(cursorJson.hooks.beforeShellExecution?.[0]?.hooks, undefined);

    // Idempotent second install and clean uninstall
    const second = connectGuardHooksAll(fakeHome, false, '/usr/local/bin/skill-manager');
    assert.equal(second.find(r => r.harness === 'cursor')?.action, 'already-configured');
    const removed = disconnectGuardHooksAll(fakeHome);
    assert.equal(removed.find(r => r.harness === 'cursor')?.removed, 3);
    const cursorAfter = JSON.parse(readFileSync(join(fakeHome, '.cursor', 'hooks.json'), 'utf8')) as { hooks: Record<string, unknown[]> };
    assert.equal(cursorAfter.hooks.sessionStart?.length, 1);
    assert.equal(cursorAfter.hooks.beforeShellExecution, undefined);

    // Cursor beforeShellExecution payload uses top-level `command` and returns `{ permission }`
    const cursorAllow = formatPreToolHookOutput('cursor', { command: 'git status', cwd: project }, data);
    assert.deepEqual(cursorAllow, { permission: 'allow' });
    const cursorDeny = formatPreToolHookOutput('cursor', { command: 'rm -rf /', cwd: project }, data);
    assert.equal(cursorDeny.permission, 'deny');
    assert.equal(typeof cursorDeny.userMessage, 'string');
    assert.equal(typeof cursorDeny.agentMessage, 'string');

    // Claude prompt hook uses 10s (seconds), Gemini uses 10000ms (milliseconds)
    const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(fakeHome, '.claude');
    try {
      connectPromptHooksAll(fakeHome, false);
      const claudeCfg = JSON.parse(readFileSync(join(fakeHome, '.claude', 'settings.json'), 'utf8')) as { hooks: { UserPromptSubmit: { hooks: { timeout: number }[] }[] } };
      const geminiCfg = JSON.parse(readFileSync(join(fakeHome, '.gemini', 'settings.json'), 'utf8')) as { hooks: { BeforeAgent: { hooks: { timeout: number }[] }[] } };
      assert.equal(claudeCfg.hooks.UserPromptSubmit[0]?.hooks[0]?.timeout, 10);
      assert.equal(geminiCfg.hooks.BeforeAgent[0]?.hooks[0]?.timeout, 10_000);
    } finally {
      if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
    }

    // Windows cmd.exe quoting vs POSIX quoting
    const winCmd = formatPromptHookCommand('claude', { cliOverride: 'C:\\Program Files\\nodejs\\skill-manager.cmd', platform: 'win32' });
    assert.equal(winCmd, '"C:\\Program Files\\nodejs\\skill-manager.cmd" hook prompt --harness claude');
    const winDefaultCmd = formatPromptHookCommand('claude', { platform: 'win32' });
    assert.match(winDefaultCmd, /^set "HARNESS_BUDDY_HOME=.*?" && set "SKILL_MANAGER_HOME=.*?" && "/);

    // Windows backslash sensitive-file path detection
    const winSshWrite = evaluatePreToolUse('claude', {
      tool_name: 'Write',
      tool_input: { file_path: 'C:\\Users\\alice\\.ssh\\id_ed25519', content: 'test' },
      cwd: project
    }, data);
    assert.equal(winSshWrite.decision, 'deny');
    assert.equal(winSshWrite.ruleId, 'write-credential-file');

    // macOS Keychain & Windows Credential Manager command formation
    let macArgs: string[] = [];
    const macVal = resolveSecretReference('secret://keyring/skill-manager/api-token', {
      platform: 'darwin',
      exec: (bin, args) => { assert.equal(bin, 'security'); macArgs = args; return 'mac-secret'; }
    });
    assert.equal(macVal, 'mac-secret');
    assert.deepEqual(macArgs, ['find-generic-password', '-s', 'skill-manager', '-a', 'api-token', '-w']);

    let winPsScript = '';
    const winVal = resolveSecretReference('secret://keyring/skill-manager/api-token', {
      platform: 'win32',
      exec: (bin, args) => { assert.equal(bin, 'powershell.exe'); winPsScript = args.join(' '); return 'win-secret'; }
    });
    assert.equal(winVal, 'win-secret');
    assert.match(winPsScript, /\[int\]\(\$c\.CredentialBlobSize \/ 2\)/);
    assert.match(winPsScript, /CredentialBlob -eq \[IntPtr\]::Zero/);
    assert.equal(listSecretBackends('darwin').find(b => b.provider === 'keyring')?.command, 'security');
    assert.equal(listSecretBackends('win32').find(b => b.provider === 'keyring')?.command, 'powershell.exe');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('MCP Warm Worker Pool serves sequential tool calls cleanly and handles shutdown without leaks', async () => {
  const root = tempDir();
  try {
    const data = join(root, 'data');
    mkdirSync(data, { recursive: true });
    const child = spawn(process.execPath, ['dist/cli.js', 'mcp', 'serve'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, SKILL_MANAGER_HOME: data }
    });
    const rl = createInterface({ input: child.stdout });
    const pending = new Map<number, (msg: Record<string, unknown>) => void>();
    rl.on('line', line => {
      try {
        const msg = JSON.parse(line) as { id?: number };
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          const resolve = pending.get(msg.id)!;
          pending.delete(msg.id);
          resolve(msg);
        }
      } catch { /* ignore non-json */ }
    });
    let nextId = 1;
    const call = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => new Promise(resolve => {
      const id = nextId++;
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

    await call('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'antigravity', version: '1.5.25' } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    const r1 = await call('tools/call', { name: 'tool_list', arguments: {} }) as { result: { isError: boolean } };
    const r2 = await call('tools/call', { name: 'checkpoint_latest', arguments: {} }) as { result: { isError: boolean } };
    const r3 = await call('tools/call', { name: 'workspace_handoff', arguments: {} }) as { result: { isError: boolean; content: { text: string }[] } };
    assert.equal(r1.result.isError, false);
    assert.equal(r2.result.isError, false);
    assert.equal(r3.result.isError, false);
    assert.equal(JSON.parse(r3.result.content[0]!.text).workspace, null);

    const exited = new Promise<number | null>(resolve => child.once('close', resolve));
    child.stdin.end();
    const code = await exited;
    assert.equal(code, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
