import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, delimiter, isAbsolute, join, resolve, sep } from 'node:path';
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
  /** V2 binds the concrete executable and fixed script/file bytes. V1 approvals are not execution authority. */
  hashFormat?: 2;
  artifacts?: ToolArtifact[];
  sha256: string;
  approved: boolean;
  approvedSha256?: string;
  registeredAt: string;
  approvedAt?: string;
};

type ToolArtifact = { path: string; sha256: string; size: number; role: 'executable' | 'argument' };
const MAX_ARTIFACT_BYTES = 256 * 1024 * 1024;
const MAX_REGISTRY_BYTES = 4 * 1024 * 1024;
const SHA = /^[a-f0-9]{64}$/;
// Guardrails match an entire argument. Restrict group/backreference constructs
// so an external argument cannot trigger catastrophic nested-quantifier scans.
function safeArgumentPattern(pattern:string):RegExp{
  if(!pattern||pattern.length>200||/[()]|\\[1-9k]|[+*?}][+*?{]/.test(pattern)){
    throw new Error('Unsafe argument pattern; use simple anchored literals, character classes, and quantifiers.');
  }
  // A single quantifier is enough for common flags/classes and bounds
  // worst-case backtracking of a caller-controlled argument.
  const stripped=pattern.replace(/\\./g,'').replace(/\[[^\]]*\]/g,'x');
  if((stripped.match(/[+*?{]/g)??[]).length>1||/\{\d{4,}/.test(stripped))throw new Error('Unsafe argument pattern repetition.');
  return new RegExp(`^(?:${pattern})$`);
}
const isPathLike = (value: string): boolean => /[\\/]/.test(value) || /^[.~]|^[A-Za-z]:|\.[A-Za-z0-9]{1,12}$/.test(value);
const envDenied = (key: string): boolean => /^(?:PATH|PATHEXT|HOME|USERPROFILE|NODE_OPTIONS|NODE_PATH|LD_.*|DYLD_.*|PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|BASH_ENV|ENV|SHELLOPTS|RUBYOPT|PERL5OPT|GIT_CONFIG.*|GIT_EXEC_PATH|COMSPEC)$/i.test(key);
function containsPath(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}
function pathCandidate(value: string): string {
  const equals = value.startsWith('-') ? value.indexOf('=') : -1;
  return equals >= 0 ? value.slice(equals + 1) : value;
}
function existsEvenLink(path: string): boolean {
  try { lstatSync(path); return true; } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'ENOTDIR') return false;
    throw e;
  }
}
function fingerprint(path: string, role: ToolArtifact['role']): ToolArtifact {
  if (!isAbsolute(path) || realpathSync(path) !== path) throw new Error('Vetted tool artifact is not its approved canonical path.');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size < 1 || before.size > MAX_ARTIFACT_BYTES) throw new Error('Vetted tool artifact must be a bounded regular file.');
    const head = Buffer.alloc(4);
    const count = readSync(fd, head, 0, 4, 0);
    if (role === 'executable') {
      const magic = head.readUInt32BE(0);
      if (count < 4 || !(magic === 0x7f454c46 || head.subarray(0,2).toString() === 'MZ' ||
        [0xfeedface,0xfeedfacf,0xcefaedfe,0xcffaedfe,0xcafebabe,0xbebafeca,0xcafebabf,0xbfbafeca].includes(magic))) {
        throw new Error('Vetted tool executable must be a native binary, not a shebang or command wrapper.');
      }
      if (process.platform !== 'win32' && !(before.mode & 0o111)) throw new Error('Vetted tool executable is not executable.');
    }
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    for (;;) {
      const n = readSync(fd, buffer, 0, buffer.length, total);
      if (!n) break;
      total += n;
      if (total > MAX_ARTIFACT_BYTES) throw new Error('Vetted tool artifact exceeded size limit.');
      hash.update(buffer.subarray(0,n));
    }
    const after = fstatSync(fd);
    const current = lstatSync(path);
    if (total !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs || current.dev !== before.dev || current.ino !== before.ino ||
      current.mtimeMs !== before.mtimeMs || current.ctimeMs !== before.ctimeMs || current.isSymbolicLink()) {
      throw new Error('Vetted tool artifact changed during verification.');
    }
    return { path, sha256: hash.digest('hex'), size: total, role };
  } finally { closeSync(fd); }
}
function resolveExecutable(command: string): string {
  if (isAbsolute(command)) return realpathSync(command);
  if (!/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)?$/i.test(command)) throw new Error('Use an absolute executable path or a simple PATH executable name.');
  // Resolve once at registration. Never look up the executable through PATH during execution.
  const extensions = process.platform === 'win32' && !command.toLowerCase().endsWith('.exe') ? ['','.exe'] : [''];
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    if (!entry || !isAbsolute(entry)) continue;
    for (const ext of extensions) {
      const candidate = join(entry,command+ext);
      if (existsSync(candidate)) return realpathSync(candidate);
    }
  }
  throw new Error('Vetted tool executable was not found.');
}
function interpreterPolicy(command: string, baseArgs: string[], maxExtraArgs: number): void {
  const name = basename(command).toLowerCase().replace(/\.exe$/,'');
  if (/^(?:node|nodejs)(?:[0-9.-]*)$/.test(name)) {
    if (baseArgs.length === 1 && ['-v','--version'].includes(baseArgs[0]!) && maxExtraArgs === 0) return;
    // Only explicitly pinned scripts; no eval, loader, preload or runtime options.
    if (baseArgs.length && isAbsolute(baseArgs[0]!) && /\.(?:mjs|cjs|js)$/i.test(baseArgs[0]!)) return;
    throw new Error('Node tools need an explicitly pinned absolute script or exact version-only command.');
  }
  if (/^(?:bash|sh|dash|zsh|fish|csh|tcsh|cmd|powershell|pwsh|python(?:[0-9.]*)?|ruby|perl|php|lua|deno|bun|env|npx|npm|yarn|pnpm|busybox)$/.test(name)) {
    throw new Error('General-purpose interpreter or dispatcher is not supported as a vetted tool executable.');
  }
}
function checkedArtifacts(command:string,baseArgs:string[]):ToolArtifact[]{
  const result=[fingerprint(command,'executable')];
  for(const arg of baseArgs){
    const value=pathCandidate(arg);
    if(!isPathLike(value))continue;
    if(!isAbsolute(value)||realpathSync(value)!==value)throw new Error('Fixed path-like arguments must be canonical absolute files.');
    result.push(fingerprint(value,'argument'));
  }
  return result;
}
function verifyToolRecord(record:ApprovedToolRecord, bytes:boolean):void{
  if(record.hashFormat!==2||!Array.isArray(record.artifacts)||!record.artifacts.length||
      !SHA.test(record.sha256)||canonicalToolHash(record)!==record.sha256) {
    throw new Error('Vetted CLI tool digest is invalid or legacy. Re-register and approve its exact current digest.');
  }
  record.allowedArgPatterns.forEach(safeArgumentPattern);
  if(record.env)assertNoRawSecrets(record.env,'tool.env');
  if(bytes){
    interpreterPolicy(record.command,record.baseArgs,record.maxExtraArgs);
    const actual=checkedArtifacts(record.command,record.baseArgs);
    if(JSON.stringify(actual)!==JSON.stringify(record.artifacts))throw new Error('Vetted tool executable or fixed artifact digest changed. Re-register and approve it.');
  }
}

type ToolRegistryFile = { version: 1; tools: ApprovedToolRecord[] };

const validToolName = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const toolsRegistryPath = (home: string): string => join(home, 'tools.json');

function readToolsRegistry(home: string): ToolRegistryFile {
  const path = toolsRegistryPath(home);
  if (!existsSync(path)) return { version: 1, tools: [] };
  if (lstatSync(path).isSymbolicLink()) throw new Error(`Refusing symlinked tools registry: ${path}`);
  const stat=lstatSync(path);
  if(!stat.isFile()||stat.size>MAX_REGISTRY_BYTES)throw new Error('Tools registry is not a bounded regular file.');
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as ToolRegistryFile;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.tools)) throw new Error('Invalid tools registry file.');
  if(parsed.tools.length>1024)throw new Error('Tools registry contains too many entries.');
  const names=new Set<string>();
  for(const row of parsed.tools){
    if(!row||typeof row.name!=='string'||!validToolName.test(row.name)||names.has(row.name)||
      typeof row.command!=='string'||typeof row.description!=='string'||row.description.length>300||!Array.isArray(row.baseArgs)||row.baseArgs.length>32||
      !Array.isArray(row.allowedArgPatterns)||row.allowedArgPatterns.length>32||
      !row.baseArgs.every(a=>typeof a==='string'&&a.length<=4096&&!/[\0\r\n]/.test(a))||
      !row.allowedArgPatterns.every(a=>typeof a==='string'&&a.length<=200&&a.length>0)||
      !Number.isInteger(row.maxExtraArgs)||row.maxExtraArgs<0||row.maxExtraArgs>32||
      !Number.isInteger(row.timeoutMs)||row.timeoutMs<1000||row.timeoutMs>120000||
      typeof row.allowFileArgs!=='boolean'||typeof row.approved!=='boolean'||!SHA.test(row.sha256)||
      (row.env!==undefined&&(!row.env||typeof row.env!=='object'||Array.isArray(row.env)||
       Object.entries(row.env).some(([k,v])=>(row.hashFormat===2&&envDenied(k))||typeof v!=='string'||! /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))))) {
      throw new Error('Invalid vetted tool registry record.');
    }
    names.add(row.name);
  }
  return parsed;
}

function writeToolsRegistry(data: ToolRegistryFile, home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const path=toolsRegistryPath(home), tmp=join(home,`.tools-${randomUUID()}.tmp`);
  if(existsEvenLink(path)&&lstatSync(path).isSymbolicLink())throw new Error('Refusing symlinked tools registry.');
  const raw=`${JSON.stringify(data,null,2)}\n`;
  if(Buffer.byteLength(raw)>MAX_REGISTRY_BYTES)throw new Error('Tools registry exceeds size limit.');
  try { writeFileSync(tmp,raw,{mode:0o600,flag:'wx'}); renameSync(tmp,path); } finally { rmSync(tmp,{force:true}); }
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
  description:string;
  hashFormat?:2;
  artifacts?:ToolArtifact[];
}): string {
  return createHash('sha256').update(JSON.stringify({
    name: spec.name,
    command: spec.command,
    baseArgs: spec.baseArgs,
    allowedArgPatterns: spec.allowedArgPatterns,
    maxExtraArgs: spec.maxExtraArgs,
    allowFileArgs: spec.allowFileArgs,
    env: spec.env ? Object.fromEntries(Object.entries(spec.env).sort(([a], [b]) => a.localeCompare(b))) : undefined,
    timeoutMs: spec.timeoutMs, description:spec.description, hashFormat:spec.hashFormat, artifacts:spec.artifacts
  })).digest('hex');
}

function resolveSafeToolEnv(declared?: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { PATH: '' };
  for (const key of ['TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL']) {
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
  const requestedCommand = options.command.trim();
  if (!requestedCommand || /[\0\r\n;|&`$<>]/.test(requestedCommand)) throw new Error(`Unsafe tool executable: ${options.command}`);
  const command=resolveExecutable(requestedCommand);
  const baseArgs = (options.baseArgs ?? []).map(a => {
    if (typeof a !== 'string' || a.length>4096 || /[\0\r\n]/.test(a)) throw new Error('Invalid base argument.');
    const operand=pathCandidate(a);
    if(!isPathLike(operand))return a;
    if(!isAbsolute(operand))throw new Error('Fixed path-like arguments must be absolute files.');
    return a.slice(0,a.length-operand.length)+realpathSync(operand);
  });
  const allowedArgPatterns = (options.allowedArgPatterns ?? []).map(p => {
    if (typeof p !== 'string' || !p.trim() || p.length > 200) throw new Error('Invalid argument regex pattern.');
    // Validate regex compiles cleanly
    safeArgumentPattern(p);
    return p;
  });
  const maxExtraArgs = Math.max(0, Math.min(32, options.maxExtraArgs ?? (allowedArgPatterns.length || options.allowFileArgs ? 8 : 0)));
  const allowFileArgs = options.allowFileArgs === true;
  const timeoutMs = Math.max(1000, Math.min(120_000, options.timeoutMs ?? 30_000));
  if(!Number.isInteger(maxExtraArgs)||!Number.isInteger(timeoutMs)||baseArgs.length>32||allowedArgPatterns.length>32)throw new Error('Invalid vetted tool limits.');
  interpreterPolicy(command,baseArgs,maxExtraArgs);
  const artifacts=checkedArtifacts(command,baseArgs);
  const description = (options.description ?? `Vetted CLI tool ${name}`).trim().slice(0, 300);

  if (options.env) {
    assertNoRawSecrets(options.env, `tool.${name}.env`);
    for (const [k, v] of Object.entries(options.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || envDenied(k) || typeof v !== 'string') throw new Error(`Invalid env entry: ${k}`);
    }
  }

  const sha256 = canonicalToolHash({
    name, command, baseArgs, allowedArgPatterns, maxExtraArgs, allowFileArgs,
    ...(options.env ? { env: options.env } : {}),
    timeoutMs,description,hashFormat:2,artifacts
  });
  const registry = readToolsRegistry(home);
  const existing = registry.tools.find(t => t.name === name);
  const stillApproved = Boolean(existing && existing.hashFormat===2 && canonicalToolHash(existing)===sha256 && existing.approved && existing.approvedSha256 === sha256);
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
    hashFormat:2,artifacts,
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
  if (typeof expectedSha256!=='string'||!SHA.test(expectedSha256)) throw new Error('Approval requires the exact expected tool digest.');
  verifyToolRecord(record,true);
  if (record.sha256 !== expectedSha256) {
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
  return readToolsRegistry(home).tools.map(record=>{try{verifyToolRecord(record,false);return record}catch{return {...record,approved:false}}});
}

/**
 * Executes a registered, exact-digest-approved CLI tool inside the workspace with strict argument
 * allowlists, workspace path admission, restricted environment, timeout, and secret-redacted output.
 * This is NOT a sandbox; an approved executable may still exercise the OS permissions of the process.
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

  verifyToolRecord(record,true);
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

  const compiledPatterns = record.allowedArgPatterns.map(safeArgumentPattern);
  const admittedPaths:string[]=[];
  for (const arg of extraArgs) {
    if (typeof arg !== 'string' || /[\0\r\n]/.test(arg) || arg.length > 300) {
      throw new Error('Invalid tool argument string.');
    }
    const matchesPattern = compiledPatterns.some(rx => rx.test(arg));
    let allowedAsWorkspaceFile = false;
    // Path validation is independent of the regex. An allowlist must never
    // override containment, including symlinks or --option=path operands.
    const operand=pathCandidate(arg);
    const candidate=resolve(physicalProject,operand);
    if(isPathLike(operand)||existsEvenLink(candidate)){
      if(!record.allowFileArgs||!existsEvenLink(candidate))throw new Error('Tool file argument is not permitted or unavailable.');
      const physicalArg=realpathSync(candidate);
      if(!containsPath(physicalArg,physicalProject))throw new Error('Tool rejected path escaping workspace root.');
      if(!lstatSync(physicalArg).isFile())throw new Error('Tool file argument must name a regular file.');
      admittedPaths.push(physicalArg);
      allowedAsWorkspaceFile = !arg.startsWith('-');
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
  // Recheck immediately before spawn. This is admission policy, not an OS sandbox.
  verifyToolRecord(record,true);
  const started = Date.now();
  const nodeScript=/^(?:node|nodejs)(?:[0-9.-]*)?(?:\.exe)?$/i.test(basename(record.command))&&isAbsolute(record.baseArgs[0]??'');
  const readPermissions=[...new Set([...(record.artifacts??[]).filter(a=>a.role==='argument').map(a=>a.path),...admittedPaths])];
  if(nodeScript&&readPermissions.some(path=>path.includes('*')))throw new Error('Vetted script file permissions must not contain wildcards.');
  // Node scripts receive only their pinned and explicitly admitted file read permissions,
  // no subprocess or file-write allowance. Other native tools remain OS processes, not sandboxes.
  const runtimeArgs=nodeScript?['--permission',...readPermissions.map(path=>'--allow-fs-read='+path)]:[];
  const proc = spawnSync(record.command, [...runtimeArgs,...record.baseArgs, ...extraArgs], {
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
