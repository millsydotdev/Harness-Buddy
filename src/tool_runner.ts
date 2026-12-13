import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { assertNoRawSecrets, redactSecretsInText } from './native_config.js';
import { recordAuditEvent } from './security_guard.js';
import { dataHome } from './store.js';

export type ApprovedToolRecord = {
  name: string;
  command: string;
  baseArgs: string[];
  allowedArgPatterns: string[];
  maxExtraArgs: number;
  allowFileArgs: boolean;
  env?: Record<string, string>;
  timeoutMs: number;
  description: string;
  sha256: string;
  approved: boolean;
  approvedSha256?: string;
  registeredAt: string;
  approvedAt?: string;
};

type ToolRegistryFile = { version: 1; tools: ApprovedToolRecord[] };

const validToolName = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const toolsRegistryPath = (home: string): string => join(home, 'tools.json');

function readToolsRegistry(home: string): ToolRegistryFile {
  const path = toolsRegistryPath(home);
  if (!existsSync(path)) return { version: 1, tools: [] };
  if (lstatSync(path).isSymbolicLink()) throw new Error(`Refusing symlinked tools registry: ${path}`);
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as ToolRegistryFile;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.tools)) throw new Error('Invalid tools registry file.');
  return parsed;
}

function writeToolsRegistry(data: ToolRegistryFile, home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(toolsRegistryPath(home), `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

function canonicalToolHash(spec: {
  name: string;
  command: string;
  baseArgs: string[];
  allowedArgPatterns: string[];
  maxExtraArgs: number;
  allowFileArgs: boolean;
  env?: Record<string, string>;
  timeoutMs: number;
}): string {
  return createHash('sha256').update(JSON.stringify({
    name: spec.name,
    command: spec.command,
    baseArgs: spec.baseArgs,
    allowedArgPatterns: spec.allowedArgPatterns,
    maxExtraArgs: spec.maxExtraArgs,
    allowFileArgs: spec.allowFileArgs,
    env: spec.env ? Object.fromEntries(Object.entries(spec.env).sort(([a], [b]) => a.localeCompare(b))) : undefined,
    timeoutMs: spec.timeoutMs
  })).digest('hex');
}

function resolveSafeToolEnv(declared?: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'NODE_ENV']) {
    if (process.env[key] !== undefined) out[key] = process.env[key];
  }
  if (declared) {
    for (const [k, raw] of Object.entries(declared)) {
      const match = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(raw) ?? /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(raw);
      if (match?.[1]) {
        if (process.env[match[1]] !== undefined) out[k] = process.env[match[1]];
      } else {
        out[k] = raw;
      }
    }
  }
  return out;
}

export function registerTool(options: {
  name: string;
  command: string;
  baseArgs?: string[];
  allowedArgPatterns?: string[];
  maxExtraArgs?: number;
  allowFileArgs?: boolean;
  env?: Record<string, string>;
  timeoutMs?: number;
  description?: string;
  home?: string;
}): ApprovedToolRecord {
  const home = options.home ?? dataHome();
  const name = options.name.trim().toLowerCase();
  if (!validToolName.test(name)) throw new Error(`Invalid tool name: ${options.name}`);
  const command = options.command.trim();
  if (!command || /[\0\r\n;|&`$<>]/.test(command)) throw new Error(`Unsafe tool executable: ${options.command}`);
  const baseArgs = (options.baseArgs ?? []).map(a => {
    if (typeof a !== 'string' || /[\0\r\n]/.test(a)) throw new Error('Invalid base argument.');
    return a;
  });
  const allowedArgPatterns = (options.allowedArgPatterns ?? []).map(p => {
    if (typeof p !== 'string' || !p.trim() || p.length > 200) throw new Error('Invalid argument regex pattern.');
    // Validate regex compiles cleanly
    new RegExp(p);
    return p;
  });
  const maxExtraArgs = Math.max(0, Math.min(32, options.maxExtraArgs ?? (allowedArgPatterns.length || options.allowFileArgs ? 8 : 0)));
  const allowFileArgs = options.allowFileArgs === true;
  const timeoutMs = Math.max(1000, Math.min(120_000, options.timeoutMs ?? 30_000));
  const description = (options.description ?? `Vetted CLI tool ${name}`).trim().slice(0, 300);

  if (options.env) {
    assertNoRawSecrets(options.env, `tool.${name}.env`);
    for (const [k, v] of Object.entries(options.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || typeof v !== 'string') throw new Error(`Invalid env entry: ${k}`);
    }
  }

  const sha256 = canonicalToolHash({
    name, command, baseArgs, allowedArgPatterns, maxExtraArgs, allowFileArgs,
    ...(options.env ? { env: options.env } : {}),
    timeoutMs
  });
  const registry = readToolsRegistry(home);
  const existing = registry.tools.find(t => t.name === name);
  const stillApproved = Boolean(existing && existing.approved && existing.approvedSha256 === sha256);
  const record: ApprovedToolRecord = {
    name,
    command,
    baseArgs,
    allowedArgPatterns,
    maxExtraArgs,
    allowFileArgs,
    ...(options.env ? { env: options.env } : {}),
    timeoutMs,
    description,
    sha256,
    approved: stillApproved,
    ...(stillApproved && existing?.approvedSha256 ? { approvedSha256: existing.approvedSha256 } : {}),
    ...(stillApproved && existing?.approvedAt ? { approvedAt: existing.approvedAt } : {}),
    registeredAt: new Date().toISOString()
  };
  const next = registry.tools.filter(t => t.name !== name);
  next.push(record);
  next.sort((a, b) => a.name.localeCompare(b.name));
  writeToolsRegistry({ version: 1, tools: next }, home);
  return record;
}

export function approveTool(name: string, expectedSha256?: string, home = dataHome()): ApprovedToolRecord {
  const registry = readToolsRegistry(home);
  const record = registry.tools.find(t => t.name === name.trim().toLowerCase());
  if (!record) throw new Error(`Unknown CLI tool: ${name}`);
  if (expectedSha256 && record.sha256 !== expectedSha256.trim()) {
    throw new Error(`CLI tool digest mismatch for ${name}: expected ${expectedSha256}, actual ${record.sha256}`);
  }
  record.approved = true;
  record.approvedSha256 = record.sha256;
  record.approvedAt = new Date().toISOString();
  writeToolsRegistry(registry, home);
  recordAuditEvent({
    harness: 'companion',
    category: 'policy',
    action: `tool-approve:${record.name}`,
    decision: 'allow',
    reason: `Approved vetted CLI tool "${record.name}" (${record.sha256.slice(0, 12)}).`,
    home
  });
  return record;
}

export function removeTool(name: string, home = dataHome()): boolean {
  const key = name.trim().toLowerCase();
  const registry = readToolsRegistry(home);
  const next = registry.tools.filter(t => t.name !== key);
  if (next.length === registry.tools.length) return false;
  writeToolsRegistry({ version: 1, tools: next }, home);
  return true;
}

export function listTools(home = dataHome()): ApprovedToolRecord[] {
  return readToolsRegistry(home).tools;
}

/**
 * Executes a registered, exact-digest-approved CLI tool inside the workspace with strict argument
 * allowlists, workspace path containment, scrubbed environment, hard timeout, and secret-redacted output.
 */
export function runApprovedTool(options: {
  name: string;
  args?: string[];
  projectPath?: string;
  timeoutMs?: number;
  harness?: string;
  home?: string;
}): {
  ok: boolean;
  tool: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
} {
  const home = options.home ?? dataHome();
  const key = options.name.trim().toLowerCase();
  const record = readToolsRegistry(home).tools.find(t => t.name === key);
  if (!record) throw new Error(`Unknown CLI tool: ${options.name}`);
  if (!record.approved || record.approvedSha256 !== record.sha256) {
    throw new Error(`CLI tool "${record.name}" is not approved for digest ${record.sha256}. Run \`harness-buddy tool approve ${record.name} --digest ${record.sha256}\`.`);
  }

  const physicalProject = realpathSync(resolve(options.projectPath ?? process.cwd()));
  const extraArgs = options.args ?? [];
  if (extraArgs.length > record.maxExtraArgs) {
    recordAuditEvent({
      projectPath: physicalProject,
      harness: options.harness ?? 'tool-runner',
      category: 'policy',
      action: `tool-run:${record.name}`,
      decision: 'deny',
      reason: `Exceeded maxExtraArgs (${extraArgs.length} > ${record.maxExtraArgs}).`,
      home
    });
    throw new Error(`Tool "${record.name}" accepts at most ${record.maxExtraArgs} extra argument(s); received ${extraArgs.length}.`);
  }

  const compiledPatterns = record.allowedArgPatterns.map(p => new RegExp(p));
  for (const arg of extraArgs) {
    if (typeof arg !== 'string' || /[\0\r\n]/.test(arg) || arg.length > 300) {
      throw new Error('Invalid tool argument string.');
    }
    const matchesPattern = compiledPatterns.some(rx => rx.test(arg));
    let allowedAsWorkspaceFile = false;
    if (!matchesPattern && record.allowFileArgs && !arg.startsWith('-')) {
      const candidate = resolve(physicalProject, arg);
      if (existsSync(candidate)) {
        const physicalArg = realpathSync(candidate);
        if (physicalArg === physicalProject || physicalArg.startsWith(`${physicalProject}${sep}`)) {
          allowedAsWorkspaceFile = true;
        } else {
          recordAuditEvent({
            projectPath: physicalProject,
            harness: options.harness ?? 'tool-runner',
            category: 'policy',
            action: `tool-run:${record.name}`,
            decision: 'deny',
            reason: 'Rejected tool file argument escaping workspace root.',
            home
          });
          throw new Error(`Tool "${record.name}" rejected path escaping workspace root: ${arg}`);
        }
      }
    }
    if (!matchesPattern && !allowedAsWorkspaceFile) {
      recordAuditEvent({
        projectPath: physicalProject,
        harness: options.harness ?? 'tool-runner',
        category: 'policy',
        action: `tool-run:${record.name}`,
        decision: 'deny',
        reason: `Argument rejected by allowlist for tool "${record.name}".`,
        home
      });
      throw new Error(`Argument "${arg}" is not permitted by "${record.name}" allowlist.`);
    }
  }

  const timeoutMs = Math.max(1000, Math.min(record.timeoutMs, options.timeoutMs ?? record.timeoutMs));
  const started = Date.now();
  const proc = spawnSync(record.command, [...record.baseArgs, ...extraArgs], {
    cwd: physicalProject,
    env: resolveSafeToolEnv(record.env),
    shell: false,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const durationMs = Date.now() - started;
  const timedOut = proc.error !== undefined && (proc.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
  const ok = !proc.error && proc.status === 0;
  const rawOut = redactSecretsInText(proc.stdout ?? '');
  const rawErr = redactSecretsInText(proc.stderr ?? (proc.error ? proc.error.message : ''));
  const cap = 8000;
  const truncated = rawOut.length > cap || rawErr.length > cap;

  recordAuditEvent({
    projectPath: physicalProject,
    harness: options.harness ?? 'tool-runner',
    category: 'policy',
    action: `tool-run:${record.name}`,
    decision: ok ? 'allow' : 'info',
    reason: `Executed vetted tool "${record.name}" (exit=${proc.status ?? 'null'}, ${durationMs}ms).`,
    home
  });

  return {
    ok,
    tool: record.name,
    exitCode: proc.status,
    timedOut,
    durationMs,
    stdout: rawOut.slice(0, cap),
    stderr: rawErr.slice(0, cap),
    truncated
  };
}
