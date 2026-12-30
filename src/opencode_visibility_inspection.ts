import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { stripVTControlCharacters } from 'node:util';
import { findExecutable } from './harness.js';

type Permission = 'allow' | 'ask' | 'deny' | 'unknown';
type Rule = { action?: unknown; resource?: unknown; effect?: unknown };

function matchesPattern(pattern: string, name: string): boolean {
  const expression = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\?/g, '.')).join('.*');
  return new RegExp(`^${expression}$`).test(name);
}

function skillPermission(rules: Rule[], name: string): Permission {
  let effect: Permission = 'unknown';
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object' || typeof rule.action !== 'string' || typeof rule.resource !== 'string') return 'unknown';
    if (rule.effect !== 'allow' && rule.effect !== 'ask' && rule.effect !== 'deny') return 'unknown';
    if (!matchesPattern(rule.action, 'skill')) continue;
    if (!matchesPattern(rule.resource, name)) continue;
    effect = rule.effect;
  }
  return effect;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolveDelay => setTimeout(resolveDelay, ms));
}

function stopServer(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolveStop => {
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, 2000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolveStop();
    });
    child.kill('SIGTERM');
  });
}

async function startOpenCodeServer(binary: string, cwd: string, env: NodeJS.ProcessEnv): Promise<{ url: string; password: string; child: ChildProcess }> {
  const child = spawn(binary, ['serve', '--hostname', '127.0.0.1', '--port', '0', '--print-logs'], {
    cwd, env, stdio: ['ignore', 'pipe', 'pipe']
  });
  let buffer = '';
  let url: string | undefined;
  let password: string | undefined;
  let resolveReady: (() => void) | undefined;
  let rejectReady: ((error: Error) => void) | undefined;
  const ready = new Promise<void>((resolvePromise, rejectPromise) => {
    resolveReady = resolvePromise;
    rejectReady = rejectPromise;
  });
  const read = (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    if (buffer.length > 1024 * 1024) buffer = buffer.slice(-1024 * 1024);
    const text = stripVTControlCharacters(buffer);
    url ??= /server listening on (https?:\/\/[^\s]+)/i.exec(text)?.[1];
    password ??= /server password ([^\s]+)/i.exec(text)?.[1];
    if (url && password) resolveReady?.();
  };
  child.stdout?.on('data', read);
  child.stderr?.on('data', read);
  const fail = () => rejectReady?.(new Error('OpenCode native diagnostics failed. Check the executable and project configuration.'));
  child.once('error', fail);
  child.once('exit', fail);
  const timer = setTimeout(fail, 15_000);
  try {
    await ready;
    clearTimeout(timer);
    return { url: url!, password: password!, child };
  } catch (error) {
    clearTimeout(timer);
    await stopServer(child);
    throw error;
  }
}

async function readSkillNames(url: string, password: string, cwd: string): Promise<string[]> {
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
  const target = new URL('/api/skill', url);
  target.searchParams.set('location[directory]', cwd);
  const deadline = Date.now() + 15_000;
  let firstEmptyAt: number | undefined;
  let lastSignature: string | undefined;
  let stableSince = 0;
  let lastNames: string[] = [];
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(target, { headers: { authorization }, signal: AbortSignal.timeout(5000) });
      if (response.ok) {
        const body = await response.text();
        if (body.length > 16 * 1024 * 1024) throw new Error('OpenCode native diagnostics exceeded the inspection size limit.');
        const parsed = JSON.parse(body) as { data?: unknown };
        if (!parsed || !Array.isArray(parsed.data)) throw new Error('OpenCode native diagnostics returned an unsupported format.');
        const names: string[] = [];
        for (const item of parsed.data) {
          if (!item || typeof item !== 'object') throw new Error('OpenCode native diagnostics returned an unsupported format.');
          const entry = item as { id?: unknown; name?: unknown };
          const name = typeof entry.id === 'string' ? entry.id : entry.name;
          if (typeof name !== 'string') throw new Error('OpenCode native diagnostics returned an unsupported format.');
          names.push(name);
        }
        lastNames = names;
        lastError = undefined;
        if (!names.length) {
          firstEmptyAt ??= Date.now();
          if (Date.now() - firstEmptyAt >= 2500) return [];
        } else {
          const signature = names.join('\0');
          const now = Date.now();
          if (signature !== lastSignature) { lastSignature = signature; stableSince = now; }
          else if (now - stableSince >= 1000) return names;
        }
      }
    } catch (error) {
      lastError = error;
    }
    await delay(250);
  }
  if (lastNames.length) return lastNames;
  if (lastError) throw lastError;
  return [];
}

/** Inspect OpenCode's resolved native rules without returning skill names or contents. */
export async function inspectOpenCodeVisibility(options: { project: string; agent?: string }) {
  const agent = options.agent ?? 'build';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(agent)) throw new Error('Invalid OpenCode agent name.');
  if (process.env.OPENCODE_CONFIG || process.env.OPENCODE_CONFIG_DIR || process.env.OPENCODE_CONFIG_CONTENT !== undefined) {
    throw new Error('OpenCode inspection refuses custom or inline configuration.');
  }
  const cwd = resolve(options.project);
  const candidate = findExecutable('opencode');
  if (!candidate) throw new Error('OpenCode native diagnostics are unavailable; no installed executable was found.');
  const binary = realpathSync(candidate);
  if (!statSync(binary).isFile()) throw new Error('OpenCode native diagnostics refused a non-regular executable.');
  accessSync(binary, constants.X_OK);
  const env: NodeJS.ProcessEnv = {
    PATH: [...new Set([dirname(binary), dirname(process.execPath)])].join(delimiter), HOME: process.env.HOME ?? homedir(),
    OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1', NO_COLOR: '1', TERM: 'dumb',
    ...(process.env.XDG_CONFIG_HOME && resolve(process.env.XDG_CONFIG_HOME) === process.env.XDG_CONFIG_HOME ? { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME } : {}),
    ...(process.env.APPDATA && resolve(process.env.APPDATA) === process.env.APPDATA ? { APPDATA: process.env.APPDATA } : {}),
  };
  const result = spawnSync(binary, ['debug', 'agents', '--standalone'], {
    cwd, env, encoding: 'utf8', timeout: 20_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']
  });
  if (result.status !== 0) throw new Error('OpenCode native diagnostics failed. Check the executable and project configuration.');
  let agents: unknown;
  try { agents = JSON.parse(result.stdout) as unknown; }
  catch { throw new Error('OpenCode native diagnostics returned an unsupported format.'); }
  if (!Array.isArray(agents)) throw new Error('OpenCode native diagnostics returned an unsupported format.');
  const resolved = agents.find(item => !!item && typeof item === 'object' && (item as { id?: unknown }).id === agent) as { permissions?: unknown } | undefined;
  if (!resolved || !Array.isArray(resolved.permissions)) throw new Error('OpenCode native diagnostics returned an unsupported format.');

  const server = await startOpenCodeServer(binary, cwd, env);
  let names: Set<string>;
  try {
    names = new Set(await readSkillNames(server.url, server.password, cwd));
  } finally {
    await stopServer(server.child);
  }
  const rules = resolved.permissions as Rule[];
  const counts = { allow: 0, ask: 0, deny: 0, unknown: 0 };
  for (const name of names) counts[skillPermission(rules, name)]++;
  const gatewayPermission = names.has('harness-buddy') ? skillPermission(rules, 'harness-buddy') : 'unknown';
  const otherPermittedSkills = counts.allow + counts.ask - (gatewayPermission === 'allow' || gatewayPermission === 'ask' ? 1 : 0);
  const status = counts.unknown ? 'indeterminate'
    : otherPermittedSkills > 0 ? 'other-skills-permitted'
    : !names.has('harness-buddy') || gatewayPermission === 'deny' ? 'gateway-unavailable'
    : gatewayPermission === 'ask' ? 'gateway-requires-approval'
    : gatewayPermission === 'allow' ? 'gateway-only' : 'indeterminate';
  return {
    scope: 'isolated-native-diagnostics', agent, status, discoveredSkills: names.size, permissionCounts: counts,
    otherPermittedSkills, gatewayDiscovered: names.has('harness-buddy'), gatewayPermission,
    skillToolEnabled: null, modelContextVerified: false
  };
}
