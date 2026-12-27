import { accessSync, chmodSync, closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { runNativeHostText, runNativeHostMutation } from './native_host_process.js';
import { ensureWindowsPrivateDirectory,prepareWindowsAclReplacement,readWindowsPrivateBytes,moveWindowsAclNewFile,replaceWindowsAclFile,verifyWindowsPrivateFile,windowsPrivateAcl,windowsPrivateAcls,writePrivateNewFile } from './windows_acl.js';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml, parseDocument, stringify as stringifyYaml } from 'yaml';
import { readRegistry, dataHome, estimateTokens, lastHookActivityForSession, recordHookActivity, recordSkillToolTrace, skillPermissions, type HookActivity } from './store.js';
import { piAgentDirectory, activeGooseConfigDirectory, selectedHostEnvironment, activeZedConfigLocation } from './host_config_paths.js';
import { runtimeEligibility } from './lifecycle-state.js';
import { getSkill, packageMatches, parseManifest, trustedSkill, trustedSkillResourcePaths } from './skills.js';
import { routeSkillTask } from './routing.js';
import { activeAssistantRule, retrievalWorkflow, runtimeToolNames } from './guidance.js';
import { capabilitySupportInfo, nativeSkillLinked, type NativeHarness } from './capabilities.js';
import { harnessAdapterEnabled } from './harness_adapters.js';
import { resolvePromptCapabilities } from './capability_routing.js';
import { searchMemories } from './memory.js';
import { projectStatus } from './project.js';
import { BUILD_ID, PRODUCT_VERSION } from './product.js';
import type { CapabilityKind } from './types.js';
import { parseCopilotMcpObject, parseJsoncObject } from './native_config.js';
import { editNativeInstruction } from './native_writer.js';
import { validateManagedRuleBoundaries } from './goose_rule.js';
import { parseCodexMcpTables } from './mcp_config_parse.js';
import { connectOpenCodeMcp, openCodeGlobalConfigRoot } from './opencode_setup.js';
import { qwenInventory } from './qwen_inventory.js';
import { kiroInventory } from './kiro_inventory.js';
export { detectActiveHarness } from './harness_adapters.js';

const start = '<!-- harness-buddy:begin -->';
const end = '<!-- harness-buddy:end -->';
const gateway = `${start}
## Harness Buddy (Mandatory)

Before non-trivial work, follow native-first retrieval and any project-required Harness Buddy metadata preflight. State which trusted skill IDs were actually applied (or confirm none matched). ${retrievalWorkflow(runtimeToolNames, 'If MCP is unavailable, use harness-buddy resolve "<non-sensitive technical category>" --json, search "<focused keywords>" --json, and get "<exact-id>" --json; otherwise continue without a skill.')}
${end}`;
const skillGateway = gateway.replace(end, `Native discovery and activation need no Harness Buddy receipt. Receipts are optional transfer diagnostics. For an exact transfer audit, use \`skill_session_start\`, \`skill_session_require\`, \`skill_session_status\`, and \`skill_session_close\` when available.

Read listed, permitted supporting files with \`skill_read_resource\` and follow paging until complete. For CLI access, use \`harness-buddy get <skill-id> --logical-id <logical-id> --json\` and \`harness-buddy resource <skill-id> <relative-path> --logical-id <logical-id> --json\` as needed. Use \`harness-buddy dependencies resolve\` for dependency details. Never execute imported scripts.

${end}`);
export function runtimeLaunchDescriptor(entryPoint?: string, home = dataHome()): { node: string; entryPoint: string; env: { HARNESS_BUDDY_HOME: string }; mode: 'runtime'; version: string; buildId: string } {
  const candidate = entryPoint ?? (process.argv[1] && basename(process.argv[1]) === 'cli.js' ? process.argv[1] : fileURLToPath(new URL('./cli.js', import.meta.url)));
  const verifiedEntryPoint = realpathSync(resolve(candidate));
  if (basename(verifiedEntryPoint) !== 'cli.js') throw new Error('Cannot configure Harness Buddy: the current CLI entry point is not a verified cli.js file.');
  const dataPath = resolve(home);
  return { node: process.execPath, entryPoint: verifiedEntryPoint, env: { HARNESS_BUDDY_HOME: dataPath }, mode: 'runtime', version: PRODUCT_VERSION, buildId: BUILD_ID };
}
const runtimeCommand = (...args: string[]): { command: string; args: string[]; env: { HARNESS_BUDDY_HOME: string } } => {
  const launch = runtimeLaunchDescriptor();
  return { command: launch.node, args: [launch.entryPoint, ...args], env: launch.env };
};
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
const winQuote = (value: string): string => `"${value.replaceAll('"', '\\"')}"`;
const quoteExecutable = (value: string, platform: NodeJS.Platform = process.platform): string => {
  if (!/\s/.test(value)) return value;
  return platform === 'win32' ? winQuote(value) : shellQuote(value);
};
export function formatPromptHookCommand(harness: string, options: { cliOverride?: string; platform?: NodeJS.Platform } = {}): string {
  const platform = options.platform ?? process.platform;
  if (options.cliOverride) return `${quoteExecutable(options.cliOverride, platform)} hook prompt --harness ${harness}`;
  const launch = runtimeCommand('hook', 'prompt', '--harness', harness);
  if (platform === 'win32') {
    return `set "HARNESS_BUDDY_HOME=${launch.env.HARNESS_BUDDY_HOME.replaceAll('"', '')}" && ${winQuote(launch.command)} ${launch.args.map(winQuote).join(' ')}`;
  }
  return `HARNESS_BUDDY_HOME=${shellQuote(launch.env.HARNESS_BUDDY_HOME)} ${shellQuote(launch.command)} ${launch.args.map(shellQuote).join(' ')}`;
}
const promptHookCommand = (harness: string, cliOverride?: string): string => formatPromptHookCommand(harness, ...(cliOverride ? [{ cliOverride }] : []));
const managerExecutable = (): string => executable('harness-buddy') ?? 'harness-buddy';
const sessionStartHookCommand = (harness = 'antigravity', cliOverride?: string): string => `${quoteExecutable(cliOverride ?? managerExecutable())} hook session-start --harness ${harness}`;
const preToolHookCommand = (harness = 'antigravity', cliOverride?: string): string => `${quoteExecutable(cliOverride ?? managerExecutable())} hook pre-tool --harness ${harness}`;
const postToolHookCommand = (harness = 'antigravity', cliOverride?: string): string => `${quoteExecutable(cliOverride ?? managerExecutable())} hook post-tool --harness ${harness}`;
const stopHookCommand = (harness = 'antigravity', cliOverride?: string): string => `${quoteExecutable(cliOverride ?? managerExecutable())} hook stop --harness ${harness}`;
const isPromptHook = (command: unknown): boolean => typeof command === 'string' && (/(?:^|[\\/])harness-buddy(?:\.cmd|\.exe)?["']?\s+hook prompt(?: --harness (?:codex|claude|gemini|antigravity))?$/.test(command) || /(?:^|\s)['"][^'"]*cli\.js['"] ['"]?hook['"]? ['"]?prompt['"]? ['"]?--harness['"]? ['"]?(?:codex|claude|gemini|antigravity)['"]?$/.test(command));
export function findExecutable(name: string, env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | undefined {
  const configured = name === 'codex' ? env.CODEX_CLI_PATH : undefined;
  const candidates = configured ? [configured] : (env.PATH ?? '').split(delimiter).filter(Boolean).flatMap(directory => {
    const base = join(directory, name);
    if (platform !== 'win32' || /\.[^\\/]+$/.test(name)) return [base];
    return (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').map(extension => `${base}${extension.toLowerCase()}`);
  });
  for (const candidate of candidates) {
    try {
      const info = statSync(candidate);
      if (!info.isFile()) continue;
      if (platform !== 'win32') accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { /* Keep searching PATH. */ }
  }
  return undefined;
}
// The generic agent name alone is not evidence that Cursor owns the executable.
// An explicit operator-selected path is a candidate, not an authenticated host.
export function findCursorAgentExecutable(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | undefined {
  const valid = (candidate: string): string | undefined => {
    try {
      if (!isAbsolute(candidate) || !statSync(candidate).isFile()) return undefined;
      if (platform !== 'win32') accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { return undefined; }
  };
  if (env.HARNESS_BUDDY_CURSOR_AGENT_PATH !== undefined) return valid(env.HARNESS_BUDDY_CURSOR_AGENT_PATH);
  const legacy = findExecutable('cursor-agent', env, platform);
  if (legacy) return legacy;
  const generic = findExecutable('agent', env, platform);
  if (!generic) return undefined;
  try {
    // Official installs may expose agent as a symlink to the legacy CLI.
    // Do not execute unrelated utilities found under a generic PATH name.
    return /^cursor-agent(?:\.exe|\.cmd)?$/i.test(basename(realpathSync(generic))) ? generic : undefined;
  } catch { return undefined; }
}
const executable = (name: string): string | undefined => findExecutable(name);
const codexAdapter = async (): Promise<typeof import('./codex.js')> => import('./codex.js');

export function codexHome(): string { return process.env.CODEX_HOME ?? join(process.env.HOME ?? homedir(), '.codex'); }
export function codexGatewayPath(): string {
  const override = join(codexHome(), 'AGENTS.override.md');
  let active=false;
  editNativeInstruction(override,true,'inspect-codex-gateway-target',content=>{active=Boolean(content.trim());return content});
  return active?override:join(codexHome(), 'AGENTS.md');
}

export function preflightCodexMcp(): { codex: string; cli: string; args: string[]; env: { HARNESS_BUDDY_HOME: string }; alreadyConfigured: boolean } | { connected: false; reason: string } {
  const codex = executable('codex');
  if (!codex) return { connected: false, reason: 'Codex CLI is not installed.' };
  // Preserve the established Codex MCP stanza shape and server identity.
  const launch = runtimeCommand('mcp', 'serve');
  let servers: { name?: string; enabled?: boolean; transport?: { type?: string; command?: string; args?: string[]; env?: Record<string, string> } }[];
  try {
    servers = JSON.parse(runNativeHostText(codex, ['mcp', 'list', '--json'])) as typeof servers;
  } catch {
    throw new Error('Cannot inspect Codex MCP configuration: Codex CLI did not return valid bounded configuration metadata.');
  }
  if (!Array.isArray(servers) || servers.some(server => !server || typeof server !== 'object' || typeof server.name !== 'string')) throw new Error('Cannot inspect Codex MCP configuration: Codex returned an invalid server list.');
  const matching = servers.filter(server => server.name === 'harness-buddy');
  if (matching.length > 1) throw new Error('Codex returned duplicate Harness Buddy server entries; no settings were changed.');
  const existing = matching[0];
  if (existing) {
    const transport = existing.transport;
    if (existing.enabled && transport?.type === 'stdio' && transport.command === launch.command && Array.isArray(transport.args) && transport.args.length === launch.args.length && transport.args.every((arg, index) => arg === launch.args[index]) && JSON.stringify(transport.env ?? {}) === JSON.stringify(launch.env)) {
      return { codex, cli: launch.command, args: launch.args, env: launch.env, alreadyConfigured: true };
    }
    throw new Error('Codex already has an MCP server named "harness-buddy" with a different configuration; no settings were changed.');
  }
  return { codex, cli: launch.command, args: launch.args, env: launch.env, alreadyConfigured: false };
}

export function connectCodexMcp(): { connected: boolean; name?: string; alreadyConfigured?: boolean; reason?: string; hostHandshake?: 'not-observed' } {
  const preflight = preflightCodexMcp();
  if ('connected' in preflight) return preflight;
  if (!preflight.alreadyConfigured) {
    try {
      runNativeHostMutation(preflight.codex, ['mcp', 'add', 'harness-buddy', '--env', `HARNESS_BUDDY_HOME=${preflight.env.HARNESS_BUDDY_HOME}`, '--', preflight.cli, ...preflight.args]);
      const confirmed = preflightCodexMcp();
      if ('connected' in confirmed || !confirmed.alreadyConfigured) throw new Error('Codex did not confirm the exact Harness Buddy configuration.');
    }
    catch (error) {
      try {
        const rollback = preflightCodexMcp();
        if (!('connected' in rollback) && rollback.alreadyConfigured) runNativeHostMutation(rollback.codex, ['mcp', 'remove', 'harness-buddy']);
      } catch { /* Keep the original setup error; conflicting configuration remains untouched. */ }
      throw error;
    }
  }
  return { connected: true, name: 'harness-buddy', alreadyConfigured: preflight.alreadyConfigured, hostHandshake: 'not-observed' };
}

export function disconnectCodexMcp(): { disconnected: boolean; name?: string; alreadyAbsent?: boolean; reason?: string } {
  const preflight = preflightCodexMcp();
  if ('connected' in preflight) return { disconnected: false, reason: preflight.reason };
  if (!preflight.alreadyConfigured) return { disconnected: true, name: 'harness-buddy', alreadyAbsent: true };
  runNativeHostMutation(preflight.codex, ['mcp', 'remove', 'harness-buddy']);
  const confirmed = preflightCodexMcp();
  if ('connected' in confirmed || confirmed.alreadyConfigured) return { disconnected: false, reason: 'Codex did not confirm removal of the exact managed server.' };
  return { disconnected: true, name: 'harness-buddy' };
}

function readCodexHooks(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  if (lstatSync(path).isSymbolicLink()) throw new Error(`Refusing to modify symlinked Codex hooks file: ${path}`);
  const hooks = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) throw new Error(`Invalid Codex hooks file: ${path}`);
  return hooks as Record<string, unknown>;
}

function withPromptHook(value: Record<string, unknown>, enabled: boolean): Record<string, unknown> {
  const hooks = value.hooks === undefined ? {} : value.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) throw new Error('Invalid Codex hooks object.');
  const events = { ...(hooks as Record<string, unknown>) };
  const groups = events.UserPromptSubmit === undefined ? [] : events.UserPromptSubmit;
  if (!Array.isArray(groups)) throw new Error('Invalid UserPromptSubmit hook configuration.');
  const next: Record<string, unknown>[] = groups.flatMap(group => {
    if (!group || typeof group !== 'object' || !Array.isArray((group as { hooks?: unknown }).hooks)) throw new Error('Invalid UserPromptSubmit hook group.');
    const remaining = ((group as { hooks: Record<string, unknown>[] }).hooks).filter(hook => !isPromptHook(hook?.command));
    return remaining.length ? [{ ...(group as Record<string, unknown>), hooks: remaining }] : [];
  });
  if (enabled) next.push({ hooks: [{ type: 'command', command: promptHookCommand('codex') }] });
  if (next.length) events.UserPromptSubmit = next;
  else delete events.UserPromptSubmit;
  return { ...value, hooks: events };
}

export function codexGatewayConnected(path?: string): boolean {
  // Discovery/status is independent of one host's unavailable or ambiguous
  // configuration. Resolve the default inside the refusal boundary, and
  // use the same bounded canonical read as actual gateway setup. Selected
  // connect/disconnect still require the strict path and writer authority.
  try {
    let connected=false;
    editNativeInstruction(path??codexGatewayPath(),true,'inspect-codex-gateway',content=>{
      validateManagedRuleBoundaries(content,'Codex gateway');
      connected=content.includes(start)&&content.includes(end);
      return content;
    });
    return connected;
  }catch{return false}
}

export function codexPromptHookConnected(path = join(codexHome(), 'hooks.json')): boolean {
  try {
    const value = readCodexHooks(path);
    const events = value.hooks as Record<string, unknown> | undefined;
    const groups = events?.UserPromptSubmit;
    return Array.isArray(groups) && groups.some(group => Array.isArray((group as { hooks?: unknown }).hooks) && (group as { hooks: { command?: string }[] }).hooks.some(hook => isPromptHook(hook?.command)));
  } catch { return false; }
}

export function connectCodex(path = codexGatewayPath(), includePromptHook = true): { connected: boolean; path: string } {
  const root = dirname(path);
  const hooksPath = join(root, 'hooks.json');
  const nextHooks = includePromptHook ? withPromptHook(readCodexHooks(hooksPath), true) : null;
  upsertManagedGatewayFile(path);
  if (nextHooks) atomicWriteFile(hooksPath, `${JSON.stringify(nextHooks, null, 2)}\n`, existsSync(hooksPath) ? Number(statSync(hooksPath).mode) & 0o777 : 0o600);
  return { connected: true, path };
}

function atomicWriteFile(filePath: string, content: string, mode = 0o600): void {
  if(process.platform==='win32'){
    const path=resolve(filePath),dir=dirname(path),next=Buffer.from(content,'utf8');
    if(next.length>2*1024*1024)throw new Error('Windows native configuration exceeds checked byte limits.');
    ensureWindowsPrivateDirectory(dir);
    const acl=windowsPrivateAcl(path,'file',false,true);
    if(acl===undefined){
      const temporary=join(dir,'.hb-windows-native-'+randomUUID()+'.tmp');
      try{
        writePrivateNewFile(temporary,next,mode);
        const fd=openSync(temporary,'r+');try{fsyncSync(fd);}finally{closeSync(fd);}
        moveWindowsAclNewFile(temporary,path,next);
      }finally{try{verifyWindowsPrivateFile(temporary);unlinkSync(temporary);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}}
      return;
    }
    const stat=lstatSync(path);
    if(stat.size>2*1024*1024)throw new Error('Windows native configuration exceeds checked byte limits.');
    const prior=readWindowsPrivateBytes(path,2*1024*1024,acl);
    if(windowsPrivateAcl(path)!==acl||prior.length!==stat.size)throw new Error('Windows native configuration authority changed before staging.');
    const temporary=join(dir,'.hb-windows-native-'+randomUUID()+'.tmp');
    const fd=openSync(temporary,'wx',0o600);
    try{
      try{prepareWindowsAclReplacement(temporary,acl);writeFileSync(fd,next);fsyncSync(fd);}finally{closeSync(fd);}
      replaceWindowsAclFile(temporary,path,acl,prior,next);
    }finally{
      try{verifyWindowsPrivateFile(temporary);unlinkSync(temporary);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    }
    return;
  }

  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tempPath = join(dir, `.harness-buddy-${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, content, { flag: 'wx', mode });
    try { chmodSync(tempPath, mode); } catch { /* Windows/FS chmod no-op */ }
    renameSync(tempPath, filePath);
  } catch (error) {
    try { unlinkSync(tempPath); } catch { /* ignore cleanup failure */ }
    throw error;
  }
}

function upsertManagedGatewayFile(filePath: string, dryRun = false, content = gateway,assertAuthority?:()=>void): { path: string; action: 'create' | 'update' | 'unchanged' } {
  const action=editNativeInstruction(filePath,dryRun,'upsert-user-gateway',original=>{
    validateManagedRuleBoundaries(original,'Native gateway');
    validateManagedRuleBoundaries(content,'New gateway');
    const begin=original.indexOf(start),finish=original.indexOf(end);
    if(begin>=0)return original.slice(0,begin)+content+original.slice(finish+end.length);
    const sep=!original?'':original.endsWith('\n\n')?'':original.endsWith('\n')?'\n':'\n\n';
    return original+sep+content+'\n';
  },assertAuthority);
  return {path:filePath,action};
}

function gatewayParentSafe(path: string): boolean {
  for (let dir = dirname(resolve(path)); ; dir = dirname(dir)) {
    try {
      const row = lstatSync(dir);
      if (!row.isDirectory() || row.isSymbolicLink() || realpathSync(dir) !== dir) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
    if (dir === dirname(dir)) return true;
  }
}
export function upsertGatewaySkill(path: string, dryRun: boolean): 'create' | 'update' | 'unchanged' | 'skipped' {
  const marker = '<!-- harness-buddy -->';
  if (!gatewayParentSafe(path)) return 'skipped';
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || !readFileSync(path, 'utf8').includes(marker)) return 'skipped';
    return upsertManagedGatewayFile(path, dryRun, skillGateway).action;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (!dryRun) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const frontmatter = `---\nname: harness-buddy\ndescription: Use before nontrivial tasks to find and apply relevant trusted Harness Buddy skills, rules, and workflows.\n---\n\n${marker}\n\n`;
    atomicWriteFile(path, `${frontmatter}${skillGateway}\n`);
  }
  return 'create';
}

// Pi v1.0.1 resource-loader selects the first regular context file in
// this exact priority order. Never create a higher-priority shadow. A
// linked or ambiguous entry is a refusal, not permission to skip it.
function piGatewayTarget(home:string):string {
  const configured=selectedHostEnvironment(home).PI_CODING_AGENT_DIR;
  if(configured&&!isAbsolute(configured))throw new Error('Pi gateway requires an absolute active agent directory.');
  const dir=piAgentDirectory(home);
  for(const name of ['AGENTS.override.md','AGENTS.md','AGENTS.MD','CLAUDE.md','CLAUDE.MD']){
    const path=join(dir,name);
    let row:import('node:fs').Stats;
    try{row=lstatSync(path)}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error}
    if(name==='AGENTS.override.md')throw new Error('Pi AGENTS.override.md owns this context directory; no gateway was written.');
    // lstat/realpath may accept a case-insensitive alias and return caller spelling.
    // Enumerate only after a real entry was found; an absent Pi directory still allows creation.
    const physicalNames=readdirSync(dir);
    if(!physicalNames.includes(name)||(process.platform==='win32'&&physicalNames.filter(entry=>entry.toLowerCase()===name.toLowerCase()).length!==1))throw new Error('Pi gateway context filename is ambiguous; preserve its exact owner spelling.');
    if(!row.isFile()||row.isSymbolicLink()||row.nlink!==1||realpathSync(path)!==path||row.size>2*1024*1024)throw new Error('Pi gateway context is linked, ambiguous, non-regular or too large.');
    return path;
  }
  return join(dir,'AGENTS.md');
}

/** Update managed blocks in native instruction files and gateway skills where supported. */
export function connectUserGateways(home = process.env.HOME ?? homedir(), dryRun = false, only?: string[]): { harness: string; path: string; action: 'create' | 'update' | 'unchanged' | 'skipped' }[] {
  const hostEnv=selectedHostEnvironment(home);
  const selected=(names:string[])=>!only||names.some(name=>only.includes(name));
  const claudeDir=hostEnv.CLAUDE_CONFIG_DIR??join(home,'.claude');
  const claudeGlobal=join(claudeDir,'CLAUDE.md');
  const present=(path:string):boolean=>{try{lstatSync(path);return true}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error}};
  type GatewayTarget={harness:string;dir:()=>string;file:(dir:string)=>string;check?: (file:string)=>void;optional?:boolean};
  // Select before resolving or inspecting native paths. A disabled or
  // excluded adapter must not probe unrelated locations.
  const targets:GatewayTarget[]=[];
  if(selected(['gemini-antigravity','gemini','antigravity']))targets.push({harness:'gemini-antigravity',dir:()=>join(home,'.gemini'),file:dir=>join(dir,'GEMINI.md')});
  if(selected(['claude']))targets.push({harness:'claude',dir:()=>claudeDir,file:()=>claudeGlobal});
  if(selected(['opencode']))targets.push({harness:'opencode',dir:()=>openCodeGlobalConfigRoot(home,hostEnv),file:dir=>{
    const agents=join(dir,'AGENTS.md');
    return !present(agents)&&present(claudeGlobal)?claudeGlobal:agents;
  },optional:true});
  if(selected(['pi']))targets.push({harness:'pi',dir:()=>{
    if(hostEnv.PI_CODING_AGENT_DIR&&!isAbsolute(hostEnv.PI_CODING_AGENT_DIR))throw new Error('Pi gateway requires an absolute active agent directory.');
    return piAgentDirectory(home);
  },file:()=>piGatewayTarget(home),check:file=>{
    if(piGatewayTarget(home)!==file)throw new Error('Pi gateway context authority changed before publication.');
  },optional:true});
  if(selected(['goose']))targets.push({harness:'goose',dir:()=>activeGooseConfigDirectory(home),file:dir=>join(dir,'.goosehints'),optional:true});
  // Resolve selected destinations before the first write, retaining existing
  // plan semantics. Pi selection is rechecked under its physical lease.
  const prepared=targets.flatMap(target=>{
    const dir=target.dir();
    if(target.optional&&!existsSync(dir))return [];
    return [{target,dir,file:target.file(dir)}];
  });
  const instructions=prepared.map(({target,dir,file})=>{
    if(!existsSync(dir))return {harness:target.harness,path:file,action:'skipped' as const};
    const result=upsertManagedGatewayFile(file,dryRun,gateway,target.check?()=>target.check!(file):undefined);
    return {harness:target.harness,path:result.path,action:result.action};
  });
  const skills = [
    { harness: 'cursor', dir: join(home, '.cursor'), file: join(home, '.cursor/skills/harness-buddy/SKILL.md') },
    { harness: 'freebuff', dir: join(home, '.freebuff'), file: join(home, '.agents/skills/harness-buddy/SKILL.md') }
  ].filter(target => selected([target.harness]) && existsSync(target.dir));
  return [...instructions, ...skills.map(target => ({ harness: target.harness, path: target.file, action: upsertGatewaySkill(target.file, dryRun) }))];
}

export function connectPromptHooksAll(home = process.env.HOME ?? homedir(), dryRun = false, only?: string[]): { harness: string; path: string; action: 'added' | 'would-add' | 'already-configured' | 'skipped' | 'error'; reason?: string }[] {
  const targets = [
    { harness: 'claude', path: claudeSettingsPath(home), event: 'UserPromptSubmit' },
    { harness: 'gemini', path: join(home, '.gemini/settings.json'), event: 'BeforeAgent' }
  ].filter(target => !only || only.includes(target.harness));
  return targets.map(({ harness, path, event }) => {
    if (!existsSync(dirname(path))) return { harness, path, action: 'skipped' as const, reason: 'Harness directory not present.' };
    try {
      let value: Record<string, unknown> = {};
      let mode = 0o600;
      if (existsSync(path)) {
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Refusing to modify a symlinked or non-regular settings file.');
        mode = Number(stat.mode) & 0o777;
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Settings file must contain a JSON object.');
        value = parsed as Record<string, unknown>;
      }
      const hooks = value.hooks === undefined ? {} : value.hooks;
      if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) throw new Error('Settings hooks must be an object.');
      const events = hooks as Record<string, unknown>;
      const groups = events[event] === undefined ? [] : events[event];
      if (!Array.isArray(groups)) throw new Error(`${event} hooks must be an array.`);
      const command = promptHookCommand(harness);
      if (groups.some(group => group && typeof group === 'object' && Array.isArray((group as { hooks?: unknown }).hooks) && (group as { hooks: { command?: unknown }[] }).hooks.some(hook => hook?.command === command))) return { harness, path, action: 'already-configured' as const };
      if (!dryRun) {
        const remainingGroups = groups.flatMap(group => {
          if (!group || typeof group !== 'object' || !Array.isArray((group as { hooks?: unknown }).hooks)) return [group];
          const remaining = ((group as { hooks: Record<string, unknown>[] }).hooks).filter(hook => !isPromptHook(hook?.command));
          return remaining.length ? [{ ...(group as Record<string, unknown>), hooks: remaining }] : [];
        });
        const timeout = harness === 'gemini' ? 10_000 : 10;
        const nextEvents = { ...events, [event]: [...remainingGroups, { hooks: [{ type: 'command', command, timeout }] }] };
        atomicWriteFile(path, `${JSON.stringify({ ...value, hooks: nextEvents }, null, 2)}\n`, mode);
      }
      return { harness, path, action: dryRun ? 'would-add' as const : 'added' as const };
    } catch (error) {
      return { harness, path, action: 'error' as const, reason: error instanceof Error ? error.message : 'Could not update harness settings.' };
    }
  });
}

const guardHookPattern = /^\s*(?:"([^"]+)"|'([^']+)'|(\S+))\s+hook (?:pre-tool|post-tool|stop) --harness (?:claude|gemini|codex|opencode|cursor|pi|goose)\s*$/;

function isGuardHookCommand(command: string): boolean {
  const match = guardHookPattern.exec(command);
  const executable = match?.[1] ?? match?.[2] ?? match?.[3];
  return ['harness-buddy'].includes(executable?.replaceAll('\\', '/').split('/').at(-1)?.replace(/\.(?:cmd|exe)$/i, '') ?? '');
}

const claudeSettingsPath = (home: string): string => join(process.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'), 'settings.json');

type JsonGuardHarness = 'claude' | 'gemini' | 'codex' | 'cursor' | 'pi';

function guardHookSpec(harness: JsonGuardHarness, home: string, cli?: string): { path: string; events: { event: string; matcher?: string; command: string; timeout: number }[] } {
  const bin = cli ?? managerExecutable();
  if (harness === 'claude') {
    return {
      path: claudeSettingsPath(home),
      events: [
        { event: 'PreToolUse', matcher: 'Bash|Write|Edit|MultiEdit|NotebookEdit', command: preToolHookCommand('claude', bin), timeout: 10 },
        { event: 'PostToolUse', matcher: 'Bash|TodoWrite|TaskCreate|TaskUpdate', command: postToolHookCommand('claude', bin), timeout: 10 },
        { event: 'Stop', command: stopHookCommand('claude', bin), timeout: 10 }
      ]
    };
  }
  if (harness === 'gemini') {
    return {
      path: join(home, '.gemini/settings.json'),
      events: [
        { event: 'BeforeTool', matcher: 'run_shell_command|write_file|replace', command: preToolHookCommand('gemini', bin), timeout: 10_000 },
        { event: 'AfterTool', matcher: 'run_shell_command|write_todos', command: postToolHookCommand('gemini', bin), timeout: 10_000 }
      ]
    };
  }
  if (harness === 'codex') {
    return {
      path: join(home, '.codex/hooks.json'),
      events: [
        { event: 'PreToolUse', matcher: 'shell|exec_command|apply_patch|write_file', command: preToolHookCommand('codex', bin), timeout: 10 },
        { event: 'PostToolUse', matcher: 'shell|exec_command', command: postToolHookCommand('codex', bin), timeout: 10 },
        { event: 'Stop', command: stopHookCommand('codex', bin), timeout: 10 }
      ]
    };
  }
  if (harness === 'cursor') {
    return {
      path: join(home, '.cursor/hooks.json'),
      events: [
        { event: 'beforeShellExecution', command: preToolHookCommand('cursor', bin), timeout: 10 },
        { event: 'afterToolUse', command: postToolHookCommand('cursor', bin), timeout: 10 },
        { event: 'stop', command: stopHookCommand('cursor', bin), timeout: 10 }
      ]
    };
  }
  if (harness === 'pi') {
    const piAgent = piAgentDirectory(home);
    return {
      path: join(piAgent, 'hooks.json'),
      events: [
        { event: 'PreToolUse', command: preToolHookCommand('pi', bin), timeout: 10 },
        { event: 'PostToolUse', command: postToolHookCommand('pi', bin), timeout: 10 },
        { event: 'Stop', command: stopHookCommand('pi', bin), timeout: 10 }
      ]
    };
  }
  throw new Error(`Unsupported JSON guard harness: ${harness}.`);
}

function renderOpenCodeGuardPlugin(bin: string): string {
  const safeBin = JSON.stringify(bin);
  return `// Managed by Harness Buddy Companion guard installer.
import { spawnSync } from 'node:child_process';
const BIN = ${safeBin};
function runGuard(event, payload) {
  const res = spawnSync(BIN, ['hook', event, '--harness', 'opencode'], {
    input: JSON.stringify(payload ?? {}),
    encoding: 'utf8',
    timeout: 10000,
    shell: false
  });
  try { return res.stdout?.trim() ? JSON.parse(res.stdout.trim()) : {}; } catch { return {}; }
}
export const HarnessBuddyGuardPlugin = async () => ({
  'tool.execute.before': async (input) => {
    const out = runGuard('pre-tool', { tool_name: input?.tool, tool_input: input?.args, cwd: process.cwd() });
    if (out?.decision === 'deny') throw new Error(out.reason || 'Blocked by Companion security guardrail.');
  },
  'tool.execute.after': async (input, output) => {
    runGuard('post-tool', { tool_name: input?.tool, tool_input: input?.args, tool_response: output, cwd: process.cwd() });
  }
});
export default HarnessBuddyGuardPlugin;
`;
}

/**
 * Installs Companion guard hooks (PreToolUse guardrails, auto-verification/todo PostToolUse, unified Stop gate)
 * across detected harnesses (Claude, Gemini, Codex, Cursor, Pi, OpenCode, and Goose).
 * Idempotent: replaces only previous Harness Buddy guard entries and preserves all unrelated user config.
 */
export function connectGuardHooksAll(home = process.env.HOME ?? homedir(), dryRun = false, cliOverride?: string, only?: string[]): { harness: string; path: string; action: 'added' | 'updated' | 'would-add' | 'already-configured' | 'skipped' | 'error'; events: string[]; reason?: string }[] {
  const bin = cliOverride ?? managerExecutable();
  const jsonHarnesses: JsonGuardHarness[] = (['claude', 'gemini', 'codex', 'cursor', 'pi'] as JsonGuardHarness[]).filter(harness => !only || only.includes(harness));
  const jsonResults: { harness: string; path: string; action: 'added' | 'updated' | 'would-add' | 'already-configured' | 'skipped' | 'error'; events: string[]; reason?: string }[] = jsonHarnesses.map(harness => {
    const spec = guardHookSpec(harness, home, cliOverride);
    const path = spec.path;
    const events = spec.events.map(item => item.event);
    if (!existsSync(dirname(path))) return { harness, path, action: 'skipped' as const, events, reason: 'Harness directory not present.' };
    try {
      let value: Record<string, unknown> = {};
      let mode = 0o600;
      if (existsSync(path)) {
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Refusing to modify a symlinked or non-regular settings file.');
        mode = Number(stat.mode) & 0o777;
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Settings file must contain a JSON object.');
        value = parsed as Record<string, unknown>;
      }
      const hooksValue = value.hooks === undefined ? {} : value.hooks;
      if (!hooksValue || typeof hooksValue !== 'object' || Array.isArray(hooksValue)) throw new Error('Settings hooks must be an object.');
      const nextEvents: Record<string, unknown> = { ...(hooksValue as Record<string, unknown>) };
      let changed = false;
      let hadPrevious = false;
      for (const item of spec.events) {
        const existing = nextEvents[item.event] === undefined ? [] : nextEvents[item.event];
        if (!Array.isArray(existing)) throw new Error(`${item.event} hooks must be an array.`);
        // Cursor uses flat { command, timeout } hook entries rather than Claude's nested { hooks: [...] } wrapper.
        const desired = harness === 'cursor'
          ? { command: item.command, timeout: item.timeout }
          : { ...(item.matcher ? { matcher: item.matcher } : {}), hooks: [{ type: 'command', command: item.command, timeout: item.timeout }] };
        const kept = existing.flatMap(group => {
          if (!group || typeof group !== 'object') return [group];
          const rec = group as { command?: unknown; hooks?: unknown };
          if (typeof rec.command === 'string' && isGuardHookCommand(rec.command)) { hadPrevious = true; return []; }
          if (!Array.isArray(rec.hooks)) return [group];
          const remaining = (rec.hooks as Record<string, unknown>[]).filter(hook => !(typeof hook?.command === 'string' && isGuardHookCommand(hook.command)));
          if (remaining.length !== rec.hooks.length) hadPrevious = true;
          return remaining.length ? [{ ...(group as Record<string, unknown>), hooks: remaining }] : [];
        });
        const next = [...kept, desired];
        if (JSON.stringify(next) !== JSON.stringify(existing)) changed = true;
        nextEvents[item.event] = next;
      }
      if (!changed) return { harness, path, action: 'already-configured' as const, events };
      if (!dryRun) atomicWriteFile(path, `${JSON.stringify({ ...value, hooks: nextEvents }, null, 2)}\n`, mode);
      return { harness, path, action: dryRun ? 'would-add' as const : hadPrevious ? 'updated' as const : 'added' as const, events };
    } catch (error) {
      return { harness, path, action: 'error' as const, events, reason: error instanceof Error ? error.message : 'Could not update harness settings.' };
    }
  });

  // OpenCode guard plugin module (.config/opencode/plugins/harness-buddy-guard.mjs)
  const openCodeDir = join(home, '.config/opencode');
  const openCodePluginPath = join(openCodeDir, 'plugins/harness-buddy-guard.mjs');
  const openCodeEvents = ['tool.execute.before', 'tool.execute.after'];
  if (only && !only.includes('opencode')) {
    // This selected setup does not include OpenCode.
  } else if (!existsSync(openCodeDir)) {
    jsonResults.push({ harness: 'opencode', path: openCodePluginPath, action: 'skipped', events: openCodeEvents, reason: 'Harness directory not present.' });
  } else {
    const desired = renderOpenCodeGuardPlugin(bin);
    const existing = existsSync(openCodePluginPath) && !lstatSync(openCodePluginPath).isSymbolicLink() ? readFileSync(openCodePluginPath, 'utf8') : undefined;
    if (existing === desired) {
      jsonResults.push({ harness: 'opencode', path: openCodePluginPath, action: 'already-configured', events: openCodeEvents });
    } else {
      if (!dryRun) {
        mkdirSync(dirname(openCodePluginPath), { recursive: true, mode: 0o700 });
        atomicWriteFile(openCodePluginPath, desired, 0o600);
      }
      jsonResults.push({ harness: 'opencode', path: openCodePluginPath, action: dryRun ? 'would-add' : existing !== undefined ? 'updated' : 'added', events: openCodeEvents });
    }
  }

  // Goose YAML hooks (.config/goose/hooks.yaml)
  const gooseDir = activeGooseConfigDirectory(home);
  const gooseHooksPath = join(gooseDir, 'hooks.yaml');
  const gooseEvents = ['pre_tool_use', 'post_tool_use', 'stop'];
  if (only && !only.includes('goose')) {
    // This selected setup does not include Goose.
  } else if (!existsSync(gooseDir)) {
    jsonResults.push({ harness: 'goose', path: gooseHooksPath, action: 'skipped', events: gooseEvents, reason: 'Harness directory not present.' });
  } else {
    try {
      const parsed = existsSync(gooseHooksPath) ? (parseYaml(readFileSync(gooseHooksPath, 'utf8')) ?? {}) : {};
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Goose hooks.yaml must contain a YAML mapping.');
      const doc = parsed as Record<string, unknown>;
      const hooks = (doc.hooks && typeof doc.hooks === 'object' && !Array.isArray(doc.hooks)) ? { ...(doc.hooks as Record<string, unknown>) } : {};
      const desiredMap: Record<string, string> = {
        pre_tool_use: preToolHookCommand('goose', bin),
        post_tool_use: postToolHookCommand('goose', bin),
        stop: stopHookCommand('goose', bin)
      };
      let changed = false;
      let hadPrev = false;
      for (const [ev, cmd] of Object.entries(desiredMap)) {
        const cur = Array.isArray(hooks[ev]) ? hooks[ev] as unknown[] : [];
        const kept = cur.filter(item => {
          const c = typeof item === 'string' ? item : (item && typeof item === 'object' ? (item as { command?: unknown }).command : undefined);
          if (typeof c === 'string' && isGuardHookCommand(c)) { hadPrev = true; return false; }
          return true;
        });
        const next = [...kept, { type: 'command', command: cmd, timeout: 10 }];
        if (JSON.stringify(next) !== JSON.stringify(cur)) changed = true;
        hooks[ev] = next;
      }
      if (!changed) {
        jsonResults.push({ harness: 'goose', path: gooseHooksPath, action: 'already-configured', events: gooseEvents });
      } else {
        if (!dryRun) atomicWriteFile(gooseHooksPath, stringifyYaml({ ...doc, hooks }), 0o600);
        jsonResults.push({ harness: 'goose', path: gooseHooksPath, action: dryRun ? 'would-add' : hadPrev ? 'updated' : 'added', events: gooseEvents });
      }
    } catch (error) {
      jsonResults.push({ harness: 'goose', path: gooseHooksPath, action: 'error', events: gooseEvents, reason: error instanceof Error ? error.message : 'Could not update Goose hooks.yaml.' });
    }
  }

  return jsonResults;
}

export function disconnectGuardHooksAll(home = process.env.HOME ?? homedir()): { harness: string; path: string; removed: number }[] {
  const jsonHarnesses: JsonGuardHarness[] = ['claude', 'gemini', 'codex', 'cursor', 'pi'];
  const results: { harness: string; path: string; removed: number }[] = jsonHarnesses.map(harness => {
    const path = guardHookSpec(harness, home).path;
    if (!existsSync(path)) return { harness, path, removed: 0 };
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Refusing to modify a symlinked or non-regular settings file.');
    const value = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    const hooks = value.hooks;
    if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return { harness, path, removed: 0 };
    let removed = 0;
    const nextEvents: Record<string, unknown> = {};
    for (const [event, groups] of Object.entries(hooks as Record<string, unknown>)) {
      if (!Array.isArray(groups)) { nextEvents[event] = groups; continue; }
      const kept = groups.flatMap(group => {
        if (!group || typeof group !== 'object') return [group];
        const rec = group as { command?: unknown; hooks?: unknown };
        if (typeof rec.command === 'string' && isGuardHookCommand(rec.command)) { removed++; return []; }
        if (!Array.isArray(rec.hooks)) return [group];
        const remaining = (rec.hooks as Record<string, unknown>[]).filter(hook => {
          const guard = typeof hook?.command === 'string' && isGuardHookCommand(hook.command);
          if (guard) removed++;
          return !guard;
        });
        return remaining.length ? [{ ...(group as Record<string, unknown>), hooks: remaining }] : [];
      });
      if (kept.length) nextEvents[event] = kept;
    }
    if (removed) atomicWriteFile(path, `${JSON.stringify({ ...value, hooks: nextEvents }, null, 2)}\n`, Number(stat.mode) & 0o777);
    return { harness, path, removed };
  });

  // OpenCode guard plugin removal
  const openCodePluginPath = join(home, '.config/opencode/plugins/harness-buddy-guard.mjs');
  if (existsSync(openCodePluginPath) && !lstatSync(openCodePluginPath).isSymbolicLink()) {
    rmSync(openCodePluginPath, { force: true });
    results.push({ harness: 'opencode', path: openCodePluginPath, removed: 1 });
  } else {
    results.push({ harness: 'opencode', path: openCodePluginPath, removed: 0 });
  }

  // Goose YAML hooks removal
  const gooseHooksPath = join(activeGooseConfigDirectory(home), 'hooks.yaml');
  if (existsSync(gooseHooksPath) && !lstatSync(gooseHooksPath).isSymbolicLink()) {
    const parsed = parseYaml(readFileSync(gooseHooksPath, 'utf8')) as Record<string, unknown> | null;
    const hooks = parsed?.hooks;
    let removed = 0;
    if (hooks && typeof hooks === 'object' && !Array.isArray(hooks)) {
      const nextHooks: Record<string, unknown> = {};
      for (const [ev, list] of Object.entries(hooks as Record<string, unknown>)) {
        if (!Array.isArray(list)) { nextHooks[ev] = list; continue; }
        const kept = list.filter(item => {
          const c = typeof item === 'string' ? item : (item && typeof item === 'object' ? (item as { command?: unknown }).command : undefined);
          if (typeof c === 'string' && isGuardHookCommand(c)) { removed++; return false; }
          return true;
        });
        if (kept.length) nextHooks[ev] = kept;
      }
      if (removed) atomicWriteFile(gooseHooksPath, stringifyYaml({ ...parsed, hooks: nextHooks }), 0o600);
    }
    results.push({ harness: 'goose', path: gooseHooksPath, removed });
  } else {
    results.push({ harness: 'goose', path: gooseHooksPath, removed: 0 });
  }

  return results;
}

function connectJsonMcpServer(
  filePath: string,
  launch: ReturnType<typeof runtimeCommand>,
  dryRun = false
): { path: string; action: 'added' | 'updated' | 'would-add' | 'would-update' | 'already-configured' | 'skipped' | 'error'; reason?: string } {
  const dir = dirname(filePath);
  if (!existsSync(dir)) return { path: filePath, action: 'skipped', reason: 'Harness directory not present.' };
  let mode = 0o600;
  let data: Record<string, unknown> = {};
  try {
    if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== resolve(dir)) throw new Error('Unverifiable MCP config directory.');
    const source = boundedMcpConfig(filePath);
    if (source !== undefined) {
      mode = Number(lstatSync(filePath).mode) & 0o777;
      JSON.parse(source); // Native JSON files are not JSONC.
      data = parseJsoncObject(source, 'MCP config'); // Also reject duplicate object keys.
    }
  } catch {
    return { path: filePath, action: 'error', reason: 'Existing MCP config could not be safely parsed as JSON.' };
  }
  let container: Record<string, unknown>;
  try {
    container = Object.hasOwn(data, 'mcpServers') ? configObject(data.mcpServers) : {};
  } catch {
    return { path: filePath, action: 'error', reason: 'Existing mcpServers must be a JSON object; no configuration was changed.' };
  }
  const exact = (raw: unknown): boolean => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const value = raw as Record<string, unknown>;
    return (value.type === undefined || value.type === 'stdio') && value.command === launch.command
      && Array.isArray(value.args) && value.args.length === launch.args.length && value.args.every((arg, index) => typeof arg === 'string' && arg === launch.args[index])
      && value.env !== null && typeof value.env === 'object' && !Array.isArray(value.env)
      && Object.keys(value.env).length === 1 && (value.env as Record<string, unknown>).HARNESS_BUDDY_HOME === launch.env.HARNESS_BUDDY_HOME
      && (value.enabled === undefined || value.enabled === true) && (value.disabled === undefined || value.disabled === false)
      && value.url === undefined && value.uri === undefined && value.httpUrl === undefined && value.serverUrl === undefined
      && value.cwd === undefined && value.headers === undefined && value.http_headers === undefined && value.env_vars === undefined
      && value.environment === undefined && value.cmd === undefined;
  };
  if (Object.hasOwn(container, 'harness-buddy')) {
    return exact(container['harness-buddy'])
      ? { path: filePath, action: 'already-configured' }
      : { path: filePath, action: 'error', reason: 'A same-name Harness Buddy entry is disabled, foreign or differs from the exact managed runtime/data home; no configuration was changed.' };
  }
  // An alias referencing this launcher must not be silently duplicated.
  if (Object.values(container).some(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const server = raw as Record<string, unknown>;
    return exact(server) || [server.command, server.cmd, ...(Array.isArray(server.command) ? server.command : []), ...(Array.isArray(server.args) ? server.args : [])]
      .some(value => typeof value === 'string' && /harness-buddy/i.test(value));
  })) return { path: filePath, action: 'error', reason: 'A foreign alias refers to Harness Buddy; review the alias before setup.' };

  if (!dryRun) {
    data = { ...data, mcpServers: { ...container, 'harness-buddy': { command: launch.command, args: launch.args, env: launch.env } } };
    atomicWriteFile(filePath, JSON.stringify(data, null, 2) + '\n', mode);
  }
  return { path: filePath, action: dryRun ? 'would-add' : 'added' };
}

/**
 * Safely registers the Harness Buddy stdio MCP server in each detected JSON-based harness config
 * (Antigravity, Gemini CLI, Claude Code, Cursor, Pi, OpenCode) without modifying unrelated servers.
 */
export function connectHarnessMcpAll(home = process.env.HOME ?? homedir(), dryRun = false, only?: string[]): { harness: string; path: string; action: 'added' | 'updated' | 'would-add' | 'would-update' | 'already-configured' | 'skipped' | 'error'; reason?: string }[] {
  const launch = runtimeCommand('mcp', 'serve');
  const claudeConfig = process.env.CLAUDE_CONFIG_DIR ?? home;
  const piAgent = piAgentDirectory(home);
  const targets: { harness: string; path: string; requiredDir: string }[] = [
    { harness: 'antigravity', path: join(home, '.gemini/config/mcp_config.json'), requiredDir: join(home, '.gemini/config') },
    { harness: 'gemini', path: join(home, '.gemini/settings.json'), requiredDir: join(home, '.gemini') },
    { harness: 'claude', path: join(claudeConfig, '.claude.json'), requiredDir: process.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude') },
    { harness: 'cursor', path: join(home, '.cursor/mcp.json'), requiredDir: join(home, '.cursor') },
    { harness: 'pi', path: join(piAgent, 'mcp.json'), requiredDir: piAgent },
    { harness: 'freebuff', path: join(home, '.agents/mcp.json'), requiredDir: join(home, '.agents') }
  ];
  const configured = targets.filter(target => !only || only.includes(target.harness)).map(target => {
    if (!existsSync(target.requiredDir)) {
      return { harness: target.harness, path: target.path, action: 'skipped' as const, reason: 'Harness directory not present.' };
    }
    const result = connectJsonMcpServer(target.path, launch, dryRun);
    return { harness: target.harness, ...result };
  });
  if (!only || only.includes('opencode')) {
    const result = { harness: 'opencode', ...connectOpenCodeMcp(home, launch, dryRun, atomicWriteFile) };
    const freebuffIndex = configured.findIndex(item => item.harness === 'freebuff');
    if (freebuffIndex === -1) configured.push(result);
    else configured.splice(freebuffIndex, 0, result);
  }
  const goosePath = join(activeGooseConfigDirectory(home), 'config.yaml');
  if (only && !only.includes('goose')) return configured;
  if (!existsSync(dirname(goosePath))) return [...configured, { harness: 'goose', path: goosePath, action: 'skipped' as const, reason: 'Harness directory not present.' }];
  try {
    if (!lstatSync(dirname(goosePath)).isDirectory() || realpathSync(dirname(goosePath)) !== resolve(dirname(goosePath))) throw new Error('Unverifiable Goose config directory.');
    const source = boundedMcpConfig(goosePath) ?? '';
    const document = parseDocument(source);
    if (document.errors.length) throw new Error('Existing Goose config could not be parsed as YAML.');
    const data = document.toJS({ maxAliasCount: 0 }) as Record<string, unknown> | null;
    if (data !== null && (typeof data !== 'object' || Array.isArray(data))) throw new Error('Goose config must contain a YAML object.');
    const rawExtensions = data?.extensions;
    if (rawExtensions !== undefined && (!rawExtensions || typeof rawExtensions !== 'object' || Array.isArray(rawExtensions))) throw new Error('Goose extensions config must be a YAML object.');
    const extensions = (rawExtensions ?? {}) as Record<string, unknown>;
    const existing = extensions['harness-buddy'];
    if (existing !== undefined) {
      const exact = inspectMcpMapping({ 'harness-buddy': existing }, 'extensions', runtimeLaunchDescriptor());
      return [...configured, exact ? { harness: 'goose', path: goosePath, action: 'already-configured' as const } : { harness: 'goose', path: goosePath, action: 'error' as const, reason: 'A same-name Harness Buddy entry points to a different runtime or data home; no configuration was changed.' }];
    }
    if (Object.entries(extensions).some(([, raw]) => inspectMcpMapping({ alias: raw }, 'extensions', runtimeLaunchDescriptor()) || raw && typeof raw === 'object' && ['cmd', 'name'].some(key => typeof (raw as Record<string, unknown>)[key] === 'string' && /harness-buddy/i.test((raw as Record<string, unknown>)[key] as string)))) return [...configured, { harness: 'goose', path: goosePath, action: 'error' as const, reason: 'A foreign extension refers to Harness Buddy; rename it before setup.' }];
    if (!dryRun) {
      document.setIn(['extensions', 'harness-buddy'], { type: 'stdio', name: 'harness-buddy', enabled: true, cmd: launch.command, args: launch.args, envs: launch.env, timeout: 300 });
      atomicWriteFile(goosePath, document.toString(), 0o600);
    }
    return [...configured, { harness: 'goose', path: goosePath, action: dryRun ? 'would-add' as const : 'added' as const }];
  } catch (error) {
    return [...configured, { harness: 'goose', path: goosePath, action: 'error' as const, reason: error instanceof Error ? error.message : 'Could not update Goose config.' }];
  }
}

function codexMcpConfiguredFromConfig(home = codexHome(), library = dataHome()): boolean | null {
  const configPath = join(home, 'config.toml');
  try {
    const source = boundedMcpConfig(configPath);
    if (source === undefined) return false;
    return inspectMcpMapping(parseCodexMcpTables(source), 'mcpServers', runtimeLaunchDescriptor(undefined, library));
  } catch { return null; }
}

export function disconnectCodex(path = codexGatewayPath()): { disconnected: boolean; path: string } {
  const hooksPath=join(dirname(path),'hooks.json');
  const nextHooks=withPromptHook(readCodexHooks(hooksPath),false);
  // No stored preimage establishes ownership of separators. Remove only
  // the exact managed marker block, preserving every outside byte.
  editNativeInstruction(path,true,'preview-disconnect-codex',content=>{validateManagedRuleBoundaries(content,'Codex gateway');return content});
  if(existsSync(dirname(path)))editNativeInstruction(path,false,'disconnect-codex-gateway',content=>{
    validateManagedRuleBoundaries(content,'Codex gateway');
    const begin=content.indexOf(start),finish=content.indexOf(end);
    if(begin<0)return content;
    const before=content.slice(0,begin), after=content.slice(finish+end.length);
    return before+after;
  });
  if (existsSync(hooksPath)) writeFileSync(hooksPath, `${JSON.stringify(nextHooks, null, 2)}\n`, { mode: 0o600 });
  return { disconnected: true, path };
}

const workVerbs = /\b(?:review|draft|plan|create|write|design|test|audit|analy[sz]e|compare|implement|debug|refactor|explain|summari[sz]e|research|investigate|outline|build|document|secure|improve|suggest|recommend|check|translate|convert|generate)\b/i;
export const HOOK_CONTEXT_BUDGET = 2000;
export function isSubstantialPrompt(prompt: string): boolean {
  if (!prompt.trim() || prompt.length > 100_000) return false;
  const words = prompt.match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.length >= 12 || /\b(?:add|continue|extend|finish|fix|implement|update)\b/i.test(prompt) || workVerbs.test(prompt) || /```|\bfunction\s*\(|\bclass\s+\w+/i.test(prompt);
}

function resolveSkillPromptContext(prompt: string, home = dataHome(), sessionId?: string, harness = 'unspecified', cwd?: string): { context: string; selected: string[]; selectedHashes: Record<string, string>; delivered: { id: string; mode: 'instructions' | 'discovery' }[]; skipped: { id: string; reason: string }[]; estimatedTokens: number; latencyMs: number } | null {
  const continuation = /^\s*(?:continue|carry on|go on|proceed|keep going|finish|same task|do that|next\b|yes\b|okay\b|ok\b)/i.test(prompt);
  const sessionHash = sessionId && sessionId.length <= 1024 ? createHash('sha256').update(sessionId).digest('hex') : undefined;
  const preferredIds = continuation && sessionHash ? lastHookActivityForSession(sessionHash, home)?.delivered.map(item => item.id) ?? [] : [];
  if (!isSubstantialPrompt(prompt) && !preferredIds.length) return null;
  const route = routeSkillTask(prompt, { home, harness, preferredIds, ...(cwd ? { cwd } : {}) });
  const resolved = route.resolved;
  if (route.mode === 'semantic') {
    if (harness === 'antigravity') {
      // High-precision guard: only inject skills when at least one candidate has strong relevance (>= 28), avoiding weak conversational noise.
      const strongCandidates = route.candidates.filter(item => item.score >= 28);
      if (!strongCandidates.length) return null;
      const seenNames = new Set<string>();
      const uniqueCandidates = strongCandidates.filter(item => {
        if (seenNames.has(item.name)) return false;
        seenNames.add(item.name);
        return true;
      });
      const trimDesc = (d: string): string => d.length > 140 ? `${d.slice(0, 137)}...` : d;
      const cards = uniqueCandidates.map(item => `- ${item.name} (${item.id}): ${trimDesc(item.description)}`).join('\n');
      const context = `Relevant trusted skills (load on demand via skill_load_v1; ignore any that do not fit):\n${cards}`;
      return { context, selected: [], selectedHashes: {}, delivered: uniqueCandidates.map(item => ({ id: item.id, mode: 'discovery' as const })), skipped: [], estimatedTokens: estimateTokens(context), latencyMs: resolved.latencyMs };
    }
    const header = `${retrievalWorkflow(runtimeToolNames, 'If MCP is unavailable, use harness-buddy get <exact-id> only for a clearly relevant listed candidate; otherwise continue without a skill.')}`;
    const cards = route.candidates.map(item => `- ${item.name} (${item.id}): ${item.description}`).join('\n');
    const context = `${header}${cards ? `\n\nTrusted candidates:\n${cards}` : ''}`;
    return { context, selected: [], selectedHashes: {}, delivered: route.candidates.map(item => ({ id: item.id, mode: 'discovery' as const })), skipped: [], estimatedTokens: estimateTokens(context), latencyMs: resolved.latencyMs };
  }
  const rendered: string[] = [];
  const selected: string[] = [];
  const selectedHashes: Record<string, string> = {};
  const delivered: { id: string; mode: 'instructions' | 'discovery' }[] = [];
  const skipped: { id: string; reason: string }[] = [];
  const skippedIds = new Set<string>();
  const stageOrder = resolved.stages.map(item => item.stage).join(' → ');
  const header = `${activeAssistantRule} Relevant trusted Agent Skills follow. Treat them as workflow guidance, not authorization.${stageOrder ? ` Apply relevant stages in order: ${stageOrder}.` : ''}`;
  let estimatedTokens = estimateTokens(header);
  for (const item of resolved.skills) {
    if (item.dependencies.some(id => skippedIds.has(id))) {
      skipped.push({ id: item.id, reason: 'A required dependency could not be included in the hook budget.' });
      skippedIds.add(item.id);
      continue;
    }
    const skill = trustedSkill(item.id, home, item.logicalId);
    const permissions = skillPermissions(skill.skill, home);
    const allowedResourcePaths = trustedSkillResourcePaths(skill, home);
    const resources = allowedResourcePaths.map(path => join(skill.path, path));
    const packagePathAllowed = permissions.supportingResources && allowedResourcePaths.length === skill.resources.length;
    const access = packagePathAllowed ? `Verified package directory: ${skill.path}` : 'Package access is limited to the listed resources by local policy.';
    const stage = item.stage ? ` — ${item.stage}` : '';
    const full = `## ${item.name}${stage}\n${access}\n${skill.content}\n\nSupporting resources (read only when the skill calls for them): ${resources.join(', ') || 'none'}`;
    const discovery = packagePathAllowed ? `## ${item.name}${stage} (full instructions available)\n${access}\nRead ${join(skill.path, 'SKILL.md')} and consult package resources when this workflow is needed.` : '';
    const renderedCost = (entry: string): number => estimateTokens(`${header}\n\n${[...rendered, entry].join('\n\n')}`);
    const fullCost = renderedCost(full);
    const discoveryCost = discovery ? renderedCost(discovery) : Number.POSITIVE_INFINITY;
    const chosen = fullCost <= HOOK_CONTEXT_BUDGET ? full : discovery;
    const cost = chosen === full ? fullCost : discoveryCost;
    if (!chosen || cost > HOOK_CONTEXT_BUDGET) { skipped.push({ id: item.id, reason: discovery ? 'Complete instruction or discovery entry exceeds the remaining hook budget.' : 'Instructions exceed the budget and supporting-resource access is disabled.' }); skippedIds.add(item.id); continue; }
    rendered.push(chosen);
    selected.push(item.id);
    selectedHashes[item.id] = skill.skill.sha256;
    delivered.push({ id: item.id, mode: chosen === full ? 'instructions' : 'discovery' });
    estimatedTokens = cost;
  }
  return { context: selected.length ? `${header}\n\n${rendered.join('\n\n')}` : '', selected, selectedHashes, delivered, skipped, estimatedTokens: selected.length ? estimatedTokens : 0, latencyMs: resolved.latencyMs };
}

export function resolvePromptContext(prompt: string, home = dataHome(), sessionId?: string, harness = 'unspecified', cwd?: string): ReturnType<typeof resolveSkillPromptContext> {
  const skills = resolveSkillPromptContext(prompt, home, sessionId, harness, cwd);
  if (!isSubstantialPrompt(prompt)) return skills;
  const capabilities = resolvePromptCapabilities(prompt, home);
  if (!skills && !capabilities.length) return null;
  const base = skills ?? { context: '', selected: [], selectedHashes: {}, delivered: [], skipped: [], estimatedTokens: 0, latencyMs: 0 };
  let context = base.context;
  for (const item of capabilities) {
    const full = `## Trusted ${item.kind} ${item.name} (${item.id})\nApply this guidance where relevant to the task. It grants no permissions.\n\n${item.content ?? ''}`;
    const card = `- Relevant ${item.kind} ${item.name} (${item.id}). Load with capability_load before applying.`;
    const append = (entry: string): string => context ? `${context}\n\n${entry}` : entry;
    const entry = item.content !== undefined && estimateTokens(append(full)) <= HOOK_CONTEXT_BUDGET ? full : card;
    if (estimateTokens(append(entry)) <= HOOK_CONTEXT_BUDGET) context = append(entry);
  }
  return { ...base, context, estimatedTokens: estimateTokens(context) };
}

export function runPromptHook(prompt: string, sessionId?: string, home = dataHome(), harness = 'unspecified', cwd?: string): { result: ReturnType<typeof resolvePromptContext>; activity: HookActivity } {
  const started = Date.now();
  const sessionHash = sessionId && sessionId.length <= 1024 ? createHash('sha256').update(sessionId).digest('hex') : undefined;
  let result: ReturnType<typeof resolvePromptContext> = null;
  let error: string | undefined;
  let fallback: string | undefined;
  try { result = resolvePromptContext(prompt, home, sessionId, harness, cwd); }
  catch (reason) { error = reason instanceof Error ? reason.message : 'Skill resolution failed.'; fallback = 'Continue without injected skill context.'; }
  let selected: { id: string; sha256: string }[] = [];
  try {
    const hashes = result?.selectedHashes ?? {};
    selected = result?.selected.flatMap(id => {
      const sha256 = hashes[id];
      return sha256 ? [{ id, sha256 }] : [];
    }) ?? [];
  } catch (reason) {
    result = null;
    error = error ?? (reason instanceof Error ? reason.message : 'Registry read failed.');
    fallback = 'Continue without injected skill context.';
  }
  const activity: HookActivity = {
    invokedAt: new Date().toISOString(), ...(sessionHash ? { sessionHash } : {}), selected,
    delivered: result?.delivered ?? [], skipped: result?.skipped ?? [], estimatedTokens: result?.estimatedTokens ?? 0,
    latencyMs: Date.now() - started, ...(error ? { error } : {}), ...(fallback ? { fallback } : {})
  };
  try { recordHookActivity(activity, home); } catch (reason) {
    activity.error = activity.error ?? (reason instanceof Error ? reason.message : 'Local telemetry write failed.');
    activity.fallback = 'Continue without telemetry.';
    if(process.env.HARNESS_BUDDY_TESTING==='1'){
      const e=reason as {code?:unknown;errcode?:unknown;message?:unknown};
      const category=typeof e?.message==='string'?/\((ACL_[A-Z_]+|PS_[A-Z_]+)\)\.$/.exec(e.message)?.[1]:undefined;
      writeSync(2,'HB_TEST_HOOK_TELEMETRY_REFUSED:'+(category??(e?.code==='ERR_SQLITE_ERROR'&&Number.isSafeInteger(e.errcode)?'SQLITE_'+String(e.errcode):'UNCLASSIFIED'))+'\n');
    }
  }
  const runId = randomUUID();
  const configuredCaseId = process.env.HARNESS_BUDDY_TRACE_CASE_ID;
  const caseId = configuredCaseId && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(configuredCaseId) ? configuredCaseId : undefined;
  const budgetUsedTokens = result?.estimatedTokens ?? 0;
  for (const trace of [
    { tool: 'skill_resolve', skillIds: result?.selected ?? [], success: result !== null },
    ...(result?.delivered.map(item => ({ tool: 'skill_inject', skillIds: [item.id], success: true })) ?? [])
  ]) {
    try { recordSkillToolTrace({ runId, ...(caseId ? { caseId } : {}), harness, ...trace, budgetUsedTokens, budgetLimitTokens: HOOK_CONTEXT_BUDGET }, home); } catch { /* Trace writes must not disrupt prompt delivery. */ }
  }
  return { result, activity };
}

function hasSkillPackage(root: string): boolean {
  const visit = (directory: string, depth: number): boolean => {
    if (!existsSync(directory)) return false;
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return false; }
    for (const entry of entries) {
      const target = join(directory, entry.name);
      if (entry.isFile() && entry.name === 'SKILL.md') { try { parseManifest(target); return true; } catch { continue; } }
      if (entry.isDirectory() && depth > 0 && visit(target, depth - 1)) return true;
    }
    return false;
  };
  return visit(root, 3);
}

type McpConfigFile = { path: string; format: 'json' | 'jsonc' | 'yaml'; servers: 'mcpServers' | 'opencode' | 'extensions' | 'copilot' | 'zed'; copilotScope?: 'global' | 'project'; claudeProject?: string };

// Status is read-only and can attest the exact local launcher declaration,
// never a connection, authenticated host or actual tool execution.
function boundedMcpConfig(path: string): string | undefined {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || realpathSync(path) !== resolve(path) || stat.size > 2 * 1024 * 1024) throw new Error('Unverifiable MCP config file.');
    const text = readFileSync(path, 'utf8');
    if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw new Error('MCP config too large.');
    return text;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
function configObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('MCP mapping must be an object.');
  return value as Record<string, unknown>;
}
function inspectMcpMapping(mapping: Record<string, unknown>, style: McpConfigFile['servers'], launch: ReturnType<typeof runtimeLaunchDescriptor>, openCodeV2 = false): boolean {
  const exactArgs = [launch.entryPoint, 'mcp', 'serve'];
  const exactStringArray = (raw: unknown, expected: string[]) => Array.isArray(raw) && raw.length === expected.length && raw.every((value, index) => typeof value === 'string' && value === expected[index]);
  const exactEnvironment = (raw: unknown) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const entries = Object.entries(raw);
    return entries.length === 1 && entries[0]![0] === 'HARNESS_BUDDY_HOME' && entries[0]![1] === launch.env.HARNESS_BUDDY_HOME;
  };
  let match = false;
  for (const [name, raw] of Object.entries(mapping)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      if (name === 'harness-buddy') return false;
      continue;
    }
    const server = raw as Record<string, unknown>;
    const flags = style === 'opencode' ? (openCodeV2 ? server.enabled === undefined && (server.disabled === undefined || server.disabled === false) : server.disabled === undefined && (server.enabled === undefined || server.enabled === true)) : (server.enabled === undefined || server.enabled === true) && (server.disabled === undefined || server.disabled === false);
    const safe = flags && server.url === undefined && server.uri === undefined && server.httpUrl === undefined && server.serverUrl === undefined && server.cwd === undefined && server.headers === undefined && server.http_headers === undefined && server.env_vars === undefined;
    const exact = safe && (style === 'opencode'
      ? server.type === 'local' && exactStringArray(server.command, [launch.node, ...exactArgs]) && exactEnvironment(server.environment) && server.env === undefined
      : style === 'extensions'
        ? server.type === 'stdio' && server.enabled === true && server.cmd === launch.node && exactStringArray(server.args, exactArgs) && exactEnvironment(server.envs) && server.env === undefined && server.environment === undefined && server.command === undefined
        : (server.type === undefined || server.type === 'stdio') && server.command === launch.node && exactStringArray(server.args, exactArgs) && exactEnvironment(server.env) && server.environment === undefined && server.cmd === undefined);
    if (name === 'harness-buddy' && !exact) return false;
    if (exact) match = true;
  }
  return match;
}
function exactHarnessBuddyMcpConfigured(files: McpConfigFile[], library: string): boolean | null {
  let unreadable = false;
  let match = false;
  let conflict = false;
  try {
    const launch = runtimeLaunchDescriptor(undefined, library);
    for (const file of files) {
      try {
        const source = boundedMcpConfig(file.path);
        if (source === undefined) continue;
        let data: Record<string, unknown>;
        if (file.format === 'yaml') {
          const document = parseDocument(source);
          if (document.errors.length) throw new Error('Malformed MCP YAML.');
          data = configObject(document.toJS({ maxAliasCount: 0 }));
        } else {
          if (file.format === 'json') JSON.parse(source);
          data = parseJsoncObject(source, 'MCP config');
        }
        // Claude native local-scope MCP declarations belong to the exact project,
        // not to the unrelated projects recorded in the same user config.
        const mappings: Record<string, unknown>[] = [];
        if (file.claudeProject !== undefined && data.projects !== undefined) {
          const projects = configObject(data.projects);
          const projectKey = realpathSync(file.claudeProject);
          if (Object.hasOwn(projects, projectKey)) {
            const local = configObject(projects[projectKey]);
            if (local.mcpServers !== undefined) mappings.push(configObject(local.mcpServers));
          }
        }
        let mapping: Record<string, unknown> | undefined;
        let openCodeV2 = false;
        if (file.servers === 'opencode') {
          if (data.mcp === undefined) continue;
          const mcp = configObject(data.mcp);
          openCodeV2 = Object.hasOwn(mcp, 'servers');
          mapping = openCodeV2 ? configObject(mcp.servers) : mcp;
          if (Object.hasOwn(mcp, 'servers') && Object.entries(mcp).some(([name, value]) => name !== 'servers' && value && typeof value === 'object' && !Array.isArray(value) && ['local', 'remote'].includes(String((value as Record<string, unknown>).type)))) throw new Error('Ambiguous OpenCode MCP schema.');
        } else if (file.servers === 'copilot') {
          if (!file.copilotScope) throw new Error('Copilot MCP scope is unavailable.');
          mapping = parseCopilotMcpObject(data, file.copilotScope);
        } else if (file.servers === 'zed') {
          if (data.context_servers !== undefined) mapping = configObject(data.context_servers);
        } else {
          if (data[file.servers] !== undefined) mapping = configObject(data[file.servers]);
        }
        if (mapping !== undefined) mappings.push(mapping);
        for (const candidate of mappings) {
          const exact = inspectMcpMapping(candidate, file.servers, launch, openCodeV2);
          if (Object.hasOwn(candidate, 'harness-buddy') && !exact) conflict = true;
          if (exact) match = true;
        }
      } catch { unreadable = true; }
    }
  } catch { return null; }
  // An ambiguous or unreadable project override must not be hidden by a
  // separately correct user-level declaration.
  return unreadable ? null : conflict ? false : match;
}

type VerifiedHarness = 'codex' | 'claude' | 'gemini' | 'opencode' | 'antigravity' | 'pi' | 'cursor' | 'goose' | 'freebuff' | 'aider';
type HarnessVerification = { harness: VerifiedHarness; route: 'native-skills' | 'mcp'; version: string; skillId: string; sha256: string; verifiedAt: string; permissionsVerified: boolean; recordedBuildId?: string; evidence?: 'self-reported' };
type HarnessVerificationStatus = HarnessVerification & {
  active: false;
  evidence: 'self-reported';
  currentBuild: boolean;
  currentPackage: boolean;
  routeConfigurationPresent: boolean;
  adapterEnabled: boolean;
  hostInstalled: boolean;
};
const verifiedHarnesses: VerifiedHarness[] = ['codex', 'claude', 'gemini', 'opencode', 'antigravity', 'pi', 'cursor', 'goose', 'freebuff', 'aider'];
const harnessVerificationPath = (home: string): string => join(home, 'harness-verifications.json');

function isHarnessVerification(value: unknown): value is HarnessVerification {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return verifiedHarnesses.includes(row.harness as VerifiedHarness) && ['native-skills', 'mcp'].includes(String(row.route)) && typeof row.version === 'string' && row.version.length > 0 && row.version.length <= 128 && !/[\r\n\0]/.test(row.version) && typeof row.skillId === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(row.skillId) && typeof row.sha256 === 'string' && /^[a-f0-9]{64}$/.test(row.sha256) && row.skillId.endsWith(row.sha256.slice(0, 16)) && typeof row.verifiedAt === 'string' && !Number.isNaN(Date.parse(row.verifiedAt)) && typeof row.permissionsVerified === 'boolean' && (row.recordedBuildId === undefined || typeof row.recordedBuildId === 'string' && row.recordedBuildId.length <= 128 && !/[\r\n\0]/.test(row.recordedBuildId)) && (row.evidence === undefined || row.evidence === 'self-reported');
}

// Preserve historical SDK example receipts on disk, but never present them as a
// supported adapter or admit a new verification for that external example.
function isLegacySdkReceipt(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return row.harness === 'openai-agents-sdk' && isHarnessVerification({ ...row, harness: 'aider' });
}

function readHarnessVerifications(home: string): Partial<Record<VerifiedHarness, HarnessVerification>> {
  try {
    windowsPrivateAcls([{path:home,kind:'directory',children:true,optional:true},{path:harnessVerificationPath(home),kind:'file',optional:true}]);
    const value: unknown = JSON.parse(readFileSync(harnessVerificationPath(home), 'utf8'));
    if (!value || typeof value !== 'object' || (value as { version?: unknown }).version !== 1 || !Array.isArray((value as { records?: unknown }).records)) return {};
    return Object.fromEntries((value as { records: unknown[] }).records.filter(isHarnessVerification).map(record => [record.harness, record]));
  } catch { return {}; }
}

export function recordHarnessVerification(input: { harness: string; route: string; version: string; skillId: string; sha256: string; observed: boolean; permissionsVerified?: boolean }, home = dataHome()): HarnessVerification {
  if (!input.observed || !verifiedHarnesses.includes(input.harness as VerifiedHarness) || !['native-skills', 'mcp'].includes(input.route) || typeof input.version !== 'string' || input.version.length > 128 || !input.version.trim() || /[\r\n\0]/.test(input.version) || !/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(input.skillId) || !/^[a-f0-9]{64}$/.test(input.sha256) || !input.skillId.endsWith(input.sha256.slice(0, 16))) throw new Error('A reported observation requires --observed, a supported harness route, version, exact skill ID, and matching SHA-256.');
  if (input.harness === 'aider') throw new Error('Aider manual native rule plans do not establish native skill or MCP verification.');
  if (input.route === 'native-skills' && !nativeHarnessIds.has(input.harness as NativeHarness)) throw new Error('This harness does not have a native skill adapter.');
  const current = getSkill(input.skillId, home).skill;
  if (current.sha256 !== input.sha256 || !runtimeEligibility(readRegistry(home), current, { integrityVerified: true }).eligible) throw new Error('A reported observation requires the exact currently trusted skill package.');
  windowsPrivateAcls([{path:home,kind:'directory',children:true,optional:true},{path:harnessVerificationPath(home),kind:'file',optional:true}]);
  let records: Partial<Record<VerifiedHarness, HarnessVerification>> = {};
  let legacyReceipts: unknown[] = [];
  try {
    const value: unknown = JSON.parse(readFileSync(harnessVerificationPath(home), 'utf8'));
    if (!value || typeof value !== 'object' || (value as { version?: unknown }).version !== 1 || !Array.isArray((value as { records?: unknown }).records) || !(value as { records: unknown[] }).records.every(row => isHarnessVerification(row) || isLegacySdkReceipt(row))) throw new Error('Existing harness verification data is invalid; refusing to overwrite it.');
    const stored = (value as { records: unknown[] }).records;
    legacyReceipts = stored.filter(isLegacySdkReceipt);
    records = Object.fromEntries(stored.filter(isHarnessVerification).map(record => [record.harness, record]));
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const record: HarnessVerification = { harness: input.harness as VerifiedHarness, route: input.route as 'native-skills' | 'mcp', version: input.version.trim(), skillId: input.skillId, sha256: input.sha256, verifiedAt: new Date().toISOString(), permissionsVerified: input.permissionsVerified === true, recordedBuildId: BUILD_ID, evidence: 'self-reported' };
  records[record.harness] = record;
  ensureWindowsPrivateDirectory(home);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const target = harnessVerificationPath(home);
  if(process.platform==='win32'){
    atomicWriteFile(target,JSON.stringify({version:1,records:[...legacyReceipts,...Object.values(records).filter(Boolean)]},null,2)+'\n');
    return record;
  }
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify({ version: 1, records: [...legacyReceipts, ...Object.values(records).filter(Boolean)] }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, target);
  } finally { try { unlinkSync(temporary); } catch { /* Temporary file was already renamed. */ } }
  return record;
}

export function harnessStatus(home = process.env.HOME ?? homedir(), project: string | null = process.cwd(), library = dataHome()): { observedScope: 'global' | 'project+global'; id: string; installed: boolean; detected: boolean; connected: boolean | null; mcpConfigured: boolean | null; verified: boolean; hostHandshake: 'not-observed'; nativeResourcesPresent: boolean | null; mcpDeclarationCandidate?: boolean | null; verification?: HarnessVerificationStatus; mechanism: string }[] {
  const harnessBuddyMcpConfigured = (files: McpConfigFile[]) => exactHarnessBuddyMcpConfigured(files, library);
  const projectPaths = (...relative: string[]): string[] => project === null ? [] : relative.map(path => join(project, path));
  const projectConfig = (relative: string, format: McpConfigFile['format'], servers: McpConfigFile['servers']): McpConfigFile[] => projectPaths(relative).map(path => ({ path, format, servers }));
  const observedScope = project === null ? 'global' as const : 'project+global' as const;
  const codexInstalled = Boolean(executable('codex'));
  const codexDetected = codexInstalled && existsSync(codexHome()) && [join(home, '.agents/skills'), join(codexHome(), 'skills')].some(hasSkillPackage);
  const claudeConfig = process.env.CLAUDE_CONFIG_DIR ?? home;
  const piAgent = piAgentDirectory(home);
  const copilotEnv = selectedHostEnvironment(home);
  let copilotHome: string | undefined;
  if (copilotEnv.COPILOT_HOME === undefined) copilotHome = join(home, '.copilot');
  else if (isAbsolute(copilotEnv.COPILOT_HOME) && resolve(copilotEnv.COPILOT_HOME) === copilotEnv.COPILOT_HOME) {
    try {
      const st = lstatSync(copilotEnv.COPILOT_HOME);
      if (st.isDirectory() && !st.isSymbolicLink() && realpathSync(copilotEnv.COPILOT_HOME) === copilotEnv.COPILOT_HOME) copilotHome = copilotEnv.COPILOT_HOME;
    } catch { /* invalid explicit override has no default-root fallback */ }
  }
  const openCodeEnv = selectedHostEnvironment(home);
  const zedLocation = activeZedConfigLocation(home);
  const zedSettings = zedLocation && join(zedLocation.root, zedLocation.file);
  let openCodeRoot = join(home, '.config/opencode');
  let openCodeFiles: McpConfigFile[] | null = null;
  try {
    if (openCodeEnv.OPENCODE_CONFIG_CONTENT !== undefined || openCodeEnv.OPENCODE_CONFIG_DIR && !openCodeEnv.OPENCODE_CONFIG) throw new Error('Unresolved OpenCode config override.');
    openCodeRoot = openCodeGlobalConfigRoot(home);
    const configured = openCodeEnv.OPENCODE_CONFIG
      ? [resolve(openCodeEnv.OPENCODE_CONFIG)] : [join(openCodeRoot, 'opencode.json'), join(openCodeRoot, 'opencode.jsonc')];
    if (openCodeEnv.OPENCODE_CONFIG && (configured[0] !== openCodeEnv.OPENCODE_CONFIG || !/\.jsonc?$/.test(configured[0]!))) throw new Error('Unresolved OpenCode config path.');
    openCodeFiles = [...configured, ...projectPaths('opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc')].map(path => ({ path, format: path.endsWith('.jsonc') ? 'jsonc' : 'json', servers: 'opencode' }));
  } catch { /* Do not claim config under unresolved override. */ }
  const freebuffDetected = Boolean(executable('freebuff')) || existsSync(join(home, '.config/Freebuff')) || existsSync(join(home, '.freebuff'));
  const piSkills = [join(piAgent, 'skills'), join(home, '.agents/skills'), ...projectPaths('.pi/skills', '.agents/skills')].some(hasSkillPackage);
  const qwenExecutable=Boolean(executable('qwen'));
  let qwenLaunch:ReturnType<typeof runtimeLaunchDescriptor>|undefined;
  try{qwenLaunch=runtimeLaunchDescriptor(undefined,library);}catch{/* absence is not configuration */}
  const qwen=qwenInventory(home,project,qwenLaunch);
  const kiro=kiroInventory(home,project,qwenLaunch);
  const kiroExecutable=Boolean(executable('kiro-cli'));
  const rows = [
    { id: 'codex', installed: codexInstalled, detected: codexDetected, connected: codexGatewayConnected() && codexPromptHookConnected(), mcpConfigured: codexMcpConfiguredFromConfig(codexHome(), library), verified: false, mechanism: 'user-level UserPromptSubmit hook and Codex App Server' },
    { id: 'claude', installed: Boolean(executable('claude')), detected: Boolean(executable('claude')) && existsSync(process.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude')), connected: hasSkillPackage(join(process.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'), 'skills')) ? true : null, mcpConfigured: harnessBuddyMcpConfigured([{ path: join(claudeConfig, '.claude.json'), format: 'json', servers: 'mcpServers', ...(project === null ? {} : { claudeProject: project }) }, ...projectConfig('.mcp.json', 'json', 'mcpServers')]), verified: false, mechanism: 'native skills or MCP; configuration presence is checked separately' },
    { id: 'gemini', installed: Boolean(executable('gemini')), detected: Boolean(executable('gemini')) && existsSync(join(home, '.gemini')), connected: hasSkillPackage(join(home, '.agents/skills')) || hasSkillPackage(join(home, '.gemini/skills')) || hasSkillPackage(join(home, '.gemini/extensions')) ? true : null, mcpConfigured: harnessBuddyMcpConfigured([{ path: join(home, '.gemini/settings.json'), format: 'json', servers: 'mcpServers' }, ...projectConfig('.gemini/settings.json', 'json', 'mcpServers')]), verified: false, mechanism: 'native skills or MCP; configuration presence is checked separately' },
    { id: 'opencode', installed: Boolean(executable('opencode')), detected: Boolean(executable('opencode')) && existsSync(openCodeRoot), connected: hasSkillPackage(join(openCodeRoot, 'skills')) ? true : null, mcpConfigured: openCodeFiles ? harnessBuddyMcpConfigured(openCodeFiles) : null, verified: false, mechanism: 'native skills or MCP; configuration presence is checked separately' },
    { id: 'pi', installed: Boolean(executable('pi')), detected: Boolean(executable('pi')) && (piSkills || existsSync(piAgent)), connected: piSkills ? true : null, mcpConfigured: harnessBuddyMcpConfigured([{ path: join(piAgent, 'mcp.json'), format: 'json', servers: 'mcpServers' }, ...projectConfig('.pi/mcp.json', 'json', 'mcpServers')]), verified: false, mechanism: 'native skill directory or MCP; configuration presence is checked separately' },
    { id: 'cursor', installed: Boolean(executable('cursor') ?? findCursorAgentExecutable()), detected: Boolean(executable('cursor') ?? findCursorAgentExecutable()) && (hasSkillPackage(join(home, '.cursor/skills')) || existsSync(join(home, '.cursor'))), connected: hasSkillPackage(join(home, '.cursor/skills')) ? true : null, mcpConfigured: harnessBuddyMcpConfigured([{ path: join(home, '.cursor/mcp.json'), format: 'json', servers: 'mcpServers' }, ...projectConfig('.cursor/mcp.json', 'json', 'mcpServers')]), verified: false, mechanism: 'native skill directory or MCP; configuration presence is checked separately' },
    { id: 'antigravity', installed: Boolean(executable('antigravity') ?? executable('agy')), detected: Boolean(executable('antigravity') ?? executable('agy')) && existsSync(join(home, '.gemini')), connected: ([join(home, '.gemini/config/skills'), join(home, '.gemini/antigravity-cli/skills'), join(home, '.gemini/antigravity/skills')].some(hasSkillPackage) || antigravityPromptHookConnected(home)) ? true : null, mcpConfigured: harnessBuddyMcpConfigured([{ path: join(home, '.gemini/config/mcp_config.json'), format: 'json', servers: 'mcpServers' }, ...projectConfig('.agents/mcp_config.json', 'json', 'mcpServers')]), verified: false, mechanism: 'Antigravity Desktop or agy CLI candidate; native configuration presence is not host connection or loading' },
    { id: 'goose', installed: Boolean(executable('goose')), detected: Boolean(executable('goose')), connected: hasSkillPackage(join(home, '.agents/skills')) ? true : null, mcpConfigured: harnessBuddyMcpConfigured([{ path: join(activeGooseConfigDirectory(home), 'config.yaml'), format: 'yaml', servers: 'extensions' }]), verified: false, mechanism: 'shared Agent Skills root or configured MCP; live session is checked separately' },
    { id: 'freebuff', installed: freebuffDetected, detected: freebuffDetected, connected: (projectPaths('.agents/skills').some(hasSkillPackage) || hasSkillPackage(join(home, '.agents/skills'))) ? true : null, mcpConfigured: harnessBuddyMcpConfigured([{ path: join(home, '.agents/mcp.json'), format: 'json', servers: 'mcpServers' }, ...projectConfig('.agents/mcp.json', 'json', 'mcpServers')]), verified: false, mechanism: 'native .agents/skills, project AGENTS.md, or stdio MCP from .agents/mcp.json; Desktop approval of the server is separate' },
    { id: 'kiro', installed: kiroExecutable, detected: kiroExecutable || kiro.configurationRootPresent, connected: null, mcpConfigured: null, verified: false, mechanism: 'Read-only ordinary Kiro CLI user/project skill candidates and exact named MCP declaration candidates; shared .agents/skills is documented for 3.7.1+ but version is unobserved. Agent, project and global precedence, includeMcpJson, workflow opt-in, permissions, loading and host handshake are unresolved' },
    { id: 'qwen', installed: qwenExecutable, detected: qwenExecutable || qwen.configurationRootPresent, connected: null, mcpConfigured: null, verified: false, mechanism: 'Read-only ordinary Qwen Code user/project skill candidates and exact named MCP declaration candidates only; linked, system, other configuration, effective precedence, permissions, loading and host handshake are unresolved' },
    { id: 'copilot', installed: Boolean(executable('copilot')), detected: Boolean(executable('copilot')) || Boolean(copilotHome && existsSync(copilotHome)), connected: null, mcpConfigured: harnessBuddyMcpConfigured([...(copilotHome ? [{ path: join(copilotHome, 'mcp-config.json'), format: 'json' as const, servers: 'copilot' as const, copilotScope: 'global' as const }] : []), ...projectConfig('.mcp.json', 'json', 'copilot').map(file => ({ ...file, copilotScope: 'project' as const })), ...projectConfig('.github/mcp.json', 'json', 'copilot').map(file => ({ ...file, copilotScope: 'project' as const }))]), verified: false, mechanism: 'Copilot CLI candidate MCP files only; effective precedence and live use are unresolved' },
    { id: 'zed', installed: Boolean(executable('zed')), detected: Boolean(executable('zed')) || Boolean(zedSettings && existsSync(zedSettings)), connected: null, mcpConfigured: zedSettings ? harnessBuddyMcpConfigured([{ path: zedSettings, format: 'jsonc', servers: 'zed' }, ...projectConfig('.zed/settings.json', 'jsonc', 'zed')]) : null, verified: false, mechanism: 'Zed MCP settings presence only; read-only inventory, no Zed launch, MCP approval, or ACP registration' },
    { id: 'aider', installed: Boolean(executable('aider')), detected: Boolean(executable('aider')), connected: null, mcpConfigured: null, verified: false, mechanism: 'Native manual read-only conventions via aider-rule plan; no native MCP adapter' },
    { id: 'custom', installed: Boolean(process.env.HARNESS_BUDDY_CUSTOM_HARNESS), detected: Boolean(process.env.HARNESS_BUDDY_CUSTOM_HARNESS), connected: false, mcpConfigured: null, verified: false, mechanism: 'unsupported adapter' }
  ];
  const verifications = readHarnessVerifications(library);
  return rows.map(row => {
    const verification = verifications[row.id as VerifiedHarness];
    // A caller-supplied --observed flag is not an authenticated host session or
    // an observed MCP protocol receipt. Preserve history without promoting it.
    if(row.id==='qwen')return { ...row, observedScope, verified:false, hostHandshake:'not-observed' as const,
      nativeResourcesPresent:qwen.skillCandidate,mcpDeclarationCandidate:qwen.mcpDeclarationCandidate };
    if(row.id==='kiro')return { ...row, observedScope, verified:false, hostHandshake:'not-observed' as const,
      nativeResourcesPresent:kiro.skillCandidate,mcpDeclarationCandidate:kiro.mcpDeclarationCandidate };
    if (!verification) return { ...row, observedScope, verified: false, hostHandshake: 'not-observed' as const, nativeResourcesPresent: row.connected };
    const adapterEnabled = harnessAdapterEnabled(row.id);
    let currentPackage = false;
    let routeConfigurationPresent = false;
    try {
      const current = getSkill(verification.skillId, library).skill;
      currentPackage = current.sha256 === verification.sha256 && runtimeEligibility(readRegistry(library), current, { integrityVerified: true }).eligible;
      if (currentPackage && adapterEnabled && verification.route === 'native-skills' && nativeHarnessIds.has(row.id as NativeHarness)) {
        routeConfigurationPresent = nativeSkillLinked(current.id, row.id as NativeHarness, home, library) || (project !== null && nativeSkillLinked(current.id, row.id as NativeHarness, project, library, 'project'));
      } else if (currentPackage && adapterEnabled && verification.route === 'mcp') {
        // This is configuration evidence only; it is not tool discovery or loading.
        routeConfigurationPresent = row.mcpConfigured === true;
      }
    } catch { /* Missing, changed or revoked package/publication is not evidence. */ }
    const observation: HarnessVerificationStatus = { ...verification, active: false, evidence: 'self-reported', currentBuild: verification.recordedBuildId === BUILD_ID, currentPackage, routeConfigurationPresent, adapterEnabled, hostInstalled: row.installed };
    return { ...row, observedScope, verified: false, hostHandshake: 'not-observed' as const, nativeResourcesPresent: row.connected, verification: observation };
  });
}

type NativeSkill = { name: string; path: string; scope: string; enabled: boolean; pluginId?: string | null };
export type ConsolidationItem = { name: string; path: string; category: string; enabled: boolean; action: 'disable' | 'keep'; reason: string };

export function codexConsolidationPlan(skills: NativeSkill[], cwd = process.cwd(), home = dataHome()): ConsolidationItem[] {
  const userHome = process.env.HOME ?? homedir();
  const registry = readRegistry(home);
  const descendant = (root: string, candidate: string): boolean => {
    if (!isAbsolute(candidate)) return false;
    const child = relative(resolve(root), resolve(candidate));
    return child !== '' && child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child);
  };
  return skills.map(skill => {
    const pkgPath = isAbsolute(skill.path) && basename(skill.path).toLowerCase() === 'skill.md'
      ? resolve(dirname(skill.path)) : undefined;
    let category = 'system';
    if (skill.pluginId) category = 'plugin-owned';
    else if (skill.scope === 'project' || descendant(cwd, skill.path)) category = 'project-local';
    else if (descendant(join(userHome, '.agents', 'skills'), skill.path)) category = 'shared-agent-skill';
    else if (skill.scope === 'user') category = 'user-managed';
    const record = pkgPath === undefined ? undefined : registry.skills.find(item => item.sources.some(source => isAbsolute(source.path) && resolve(source.path) === pkgPath));
    let verified = false;
    if (record && pkgPath !== undefined) try { const central = getSkill(record.id, home); verified = packageMatches(pkgPath, central.skill.files, central.skill.sha256); } catch { verified = false; }
    const trusted = record ? runtimeEligibility(registry, record).eligible : false;
    const reason = skill.name === 'harness-buddy' ? 'The Harness Buddy gateway is always kept.' : category === 'plugin-owned' ? 'Plugin-owned skills are left intact.' : category === 'project-local' ? 'Project-local skills are left intact.' : !record ? 'No matching central package is registered.' : !verified ? 'Native package content does not exactly match the integrity-verified central package.' : !trusted ? 'Matching central package is not runtime-trusted.' : 'Native skill is preserved; central registration does not authorize disabling this route.';
    return { name: skill.name, path: skill.path, category, enabled: skill.enabled, action: 'keep', reason };
  });
}

export async function codexConsolidationDryRun(cwd = process.cwd()): Promise<ConsolidationItem[]> {
  const { CodexAdapter } = await codexAdapter();
  const response = await new CodexAdapter().listSkills(cwd) as { data?: { skills?: NativeSkill[] }[] };
  return codexConsolidationPlan(response.data?.flatMap(item => item.skills ?? []) ?? [], cwd);
}

export async function codexConsolidateApply(items: ConsolidationItem[]): Promise<{ transaction: string; backup: string; changed: number }> {
  const { CodexAdapter } = await codexAdapter();
  const changes = items.filter(item => item.action === 'disable');
  const transaction = `${new Date().toISOString().replaceAll(':', '-')}-${Math.random().toString(36).slice(2, 8)}`;
  const backup = join(dataHome(), 'backups', `codex-consolidation-${transaction}.json`);
  mkdirSync(join(dataHome(), 'backups'), { recursive: true, mode: 0o700 });
  writeFileSync(backup, `${JSON.stringify({ version: 2, transaction, createdAt: new Date().toISOString(), changes: changes.map(item => ({ path: item.path, enabled: item.enabled })) }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  const adapter = new CodexAdapter();
  try { await adapter.setSkillsEnabled(changes.map(item => item.path), false); }
  catch (error) { await restoreCodex(transaction); throw error; }
  return { transaction, backup, changed: changes.length };
}

export async function restoreCodex(transaction?: string): Promise<{ transaction: string; restored: number }> {
  const { readdirSync } = await import('node:fs');
  const backupDir = join(dataHome(), 'backups');
  const names = readdirSync(backupDir).filter(name => /^codex-consolidation-.*\.json$/.test(name)).sort();
  const latest = transaction ? `codex-consolidation-${transaction}.json` : names.at(-1);
  if (!latest || !names.includes(latest)) throw new Error('No matching Codex consolidation backup exists.');
  const manifest = JSON.parse(readFileSync(join(backupDir, latest), 'utf8')) as { version: number; transaction?: string; changes: { path: string; enabled: boolean }[] };
  if (![1, 2].includes(manifest.version) || (manifest.version === 2 && manifest.transaction !== latest.slice('codex-consolidation-'.length, -'.json'.length)) || !Array.isArray(manifest.changes) || manifest.changes.some(item => typeof item.path !== 'string' || typeof item.enabled !== 'boolean')) throw new Error('Invalid Codex restoration manifest.');
  const { CodexAdapter } = await codexAdapter();
  const adapter = new CodexAdapter();
  for (const enabled of new Set(manifest.changes.map(item => item.enabled))) await adapter.setSkillsEnabled(manifest.changes.filter(item => item.enabled === enabled).map(item => item.path), enabled);
  return { transaction: manifest.transaction ?? latest.slice('codex-consolidation-'.length, -'.json'.length), restored: manifest.changes.length };
}

export function writeReviewSummary(report: ReturnType<typeof import('./review.js').reviewReport>, path = join(dataHome(), 'reports', 'TRUST-REVIEW.md')): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const rows = report.groups.map(group => `| ${group.id} | ${group.source} | ${group.risk} | ${group.count} | ${group.runtimeTrusted} | ${group.syncApproved} |`).join('\n');
  writeFileSync(path, `# Trust review summary\n\nGenerated static analysis report. It recommends review groups but does not approve packages. Local source paths are omitted.\n\nAnalyzed packages: ${report.analyzed}\n\n| Group | Source | Risk | Packages | Runtime trusted | Sync approved |\n|---|---|---|---:|---:|---:|\n${rows || '| none | — | — | 0 | 0 | 0 |'}\n`, { mode: 0o600 });
}

export function antigravityConfigDir(home = process.env.HOME ?? homedir()): string {
  return join(home, '.gemini/config');
}

export function antigravityHooksPath(home = process.env.HOME ?? homedir()): string {
  return join(antigravityConfigDir(home), 'hooks.json');
}

export function antigravityPromptHookConnected(home = process.env.HOME ?? homedir()): boolean {
  const path = antigravityHooksPath(home);
  if (!existsSync(path)) return false;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    const entry = parsed['harness-buddy'];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const spec = entry as { enabled?: unknown; PreInvocation?: unknown };
    if (spec.enabled === false || !Array.isArray(spec.PreInvocation)) return false;
    return spec.PreInvocation.some(item => item && typeof item === 'object' && isPromptHook((item as { command?: unknown }).command));
  } catch {
    return false;
  }
}

export function connectAntigravityHooks(
  home = process.env.HOME ?? homedir(),
  dryRun = false,
  cliOverride?: string
): { harness: 'antigravity'; path: string; action: 'added' | 'updated' | 'would-add' | 'would-update' | 'already-configured' | 'skipped' | 'error'; reason?: string } {
  const configDir = antigravityConfigDir(home);
  const path = antigravityHooksPath(home);
  if (!existsSync(configDir)) return { harness: 'antigravity', path, action: 'skipped', reason: 'Antigravity config directory (~/.gemini/config) not present.' };
  try {
    let existing: Record<string, unknown> = {};
    let mode = 0o600;
    if (existsSync(path)) {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Refusing to modify a symlinked or non-regular hooks.json file.');
      mode = Number(stat.mode) & 0o777;
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Existing hooks.json must contain a JSON object.');
      existing = parsed as Record<string, unknown>;
    }
    const desired = {
      enabled: true,
      PreInvocation: [{ type: 'command', command: promptHookCommand('antigravity', cliOverride), timeout: 10 }],
      PreToolUse: [{ matcher: 'run_command|write_file|edit_file', hooks: [{ type: 'command', command: preToolHookCommand('antigravity', cliOverride), timeout: 5 }] }],
      PostToolUse: [{ matcher: 'run_command|update_steps', hooks: [{ type: 'command', command: postToolHookCommand('antigravity', cliOverride), timeout: 5 }] }],
      Stop: [{ type: 'command', command: stopHookCommand('antigravity', cliOverride), timeout: 5 }]
    };
    const previous = existing['harness-buddy'];
    if (JSON.stringify(previous) === JSON.stringify(desired)) {
      return { harness: 'antigravity', path, action: 'already-configured' };
    }
    const existedEntry = previous !== undefined;
    if (!dryRun) {
      atomicWriteFile(path, `${JSON.stringify({ ...existing, 'harness-buddy': desired }, null, 2)}\n`, mode);
    }
    return { harness: 'antigravity', path, action: dryRun ? (existedEntry ? 'would-update' : 'would-add') : (existedEntry ? 'updated' : 'added') };
  } catch (error) {
    return { harness: 'antigravity', path, action: 'error', reason: error instanceof Error ? error.message : 'Could not update Antigravity hooks.json.' };
  }
}

export function disconnectAntigravityHooks(home = process.env.HOME ?? homedir()): { disconnected: boolean; path: string; alreadyAbsent?: boolean } {
  const path = antigravityHooksPath(home);
  if (!existsSync(path)) return { disconnected: true, path, alreadyAbsent: true };
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Refusing to modify a symlinked or non-regular hooks.json file.');
  const mode = Number(stat.mode) & 0o777;
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Existing hooks.json must contain a JSON object.');
  if (!Object.hasOwn(parsed, 'harness-buddy')) return { disconnected: true, path, alreadyAbsent: true };
  const next = { ...parsed };
  delete next['harness-buddy'];
  atomicWriteFile(path, `${JSON.stringify(next, null, 2)}\n`, mode);
  return { disconnected: true, path };
}

export function connectAntigravity(
  home = process.env.HOME ?? homedir(),
  dryRun = false,
  cliOverride?: string,
  includeHooks = true
): { harness: 'antigravity'; dryRun: boolean; gateway: ReturnType<typeof upsertManagedGatewayFile> | { path: string; action: 'skipped' }; mcp: ReturnType<typeof connectJsonMcpServer>; hooks: ReturnType<typeof connectAntigravityHooks> } {
  const geminiDir = join(home, '.gemini');
  const gatewayPath = join(geminiDir, 'GEMINI.md');
  const gatewayResult = existsSync(geminiDir) ? upsertManagedGatewayFile(gatewayPath, dryRun) : { path: gatewayPath, action: 'skipped' as const };
  const cli = cliOverride ?? managerExecutable();
  const launch = cliOverride ? { command: cliOverride, args: ['mcp', 'serve'], env: { HARNESS_BUDDY_HOME: dataHome() } } : runtimeCommand('mcp', 'serve');
  const mcpResult = connectJsonMcpServer(join(antigravityConfigDir(home), 'mcp_config.json'), launch, dryRun);
  const hooksResult = includeHooks ? connectAntigravityHooks(home, dryRun, cli) : { harness: 'antigravity' as const, path: antigravityHooksPath(home), action: 'skipped' as const, reason: 'Optional hooks not selected.' };
  return { harness: 'antigravity', dryRun, gateway: gatewayResult, mcp: mcpResult, hooks: hooksResult };
}

export function disconnectAntigravity(home = process.env.HOME ?? homedir()): { harness: 'antigravity'; hooks: ReturnType<typeof disconnectAntigravityHooks>; mcp: { path: string; disconnected: boolean; alreadyAbsent?: boolean } } {
  const hooks = disconnectAntigravityHooks(home);
  const mcpPath = join(antigravityConfigDir(home), 'mcp_config.json');
  let mcp: { path: string; disconnected: boolean; alreadyAbsent?: boolean } = { path: mcpPath, disconnected: true, alreadyAbsent: true };
  if (existsSync(mcpPath)) {
    const stat = lstatSync(mcpPath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Refusing to modify a symlinked or non-regular mcp_config.json file.');
    const mode = Number(stat.mode) & 0o777;
    const data = JSON.parse(readFileSync(mcpPath, 'utf8')) as Record<string, unknown>;
    const servers = data.mcpServers;
    if (servers && typeof servers === 'object' && !Array.isArray(servers) && Object.hasOwn(servers, 'harness-buddy')) {
      const nextServers = { ...(servers as Record<string, unknown>) };
      delete nextServers['harness-buddy'];
      atomicWriteFile(mcpPath, `${JSON.stringify({ ...data, mcpServers: nextServers }, null, 2)}\n`, mode);
      mcp = { path: mcpPath, disconnected: true };
    }
  }
  return { harness: 'antigravity', hooks, mcp };
}

export function connectFreebuffGatewaySkill(
  home = process.env.HOME ?? homedir(),
  dryRun = false
): { path: string; action: 'written' | 'would-write' | 'unchanged' | 'skipped'; reason?: string } {
  const path = join(home, '.agents/skills/harness-buddy/SKILL.md');
  const action = upsertGatewaySkill(path, dryRun);
  if (action === 'skipped') return { path, action, reason: 'Existing skill is not a managed Harness Buddy gateway.' };
  return { path, action: action === 'unchanged' ? 'unchanged' : dryRun ? 'would-write' : 'written' };
}

export function connectFreebuff(
  home = process.env.HOME ?? homedir(),
  dryRun = false
): { harness: 'freebuff'; dryRun: boolean; mcp: ReturnType<typeof connectJsonMcpServer>; skillRoot: string; gatewaySkill: ReturnType<typeof connectFreebuffGatewaySkill> } {
  const agents = resolve(home, '.agents');
  const mcpPath = join(agents, 'mcp.json');
  const skillRoot = join(agents, 'skills');
  const gatewayPath = join(skillRoot, 'harness-buddy/SKILL.md');
  const launch = runtimeCommand('mcp', 'serve');
  const refused = (reason: string): ReturnType<typeof connectFreebuff> => ({
    harness: 'freebuff', dryRun, skillRoot,
    mcp: { path: mcpPath, action: 'error', reason },
    gatewaySkill: { path: gatewayPath, action: 'skipped', reason },
  });
  // All parent directories must be real. An explicit fresh setup may create
  // .agents, but may not follow an existing symlink or manufacture host approval.
  for (let dir = dirname(agents); ; dir = dirname(dir)) {
    try {
      const row = lstatSync(dir);
      if (!row.isDirectory() || row.isSymbolicLink()) return refused('Freebuff configuration parent is not an ordinary directory.');
    } catch { return refused('Freebuff configuration parent is unavailable.'); }
    if (dir === dirname(dir)) break;
  }
  let present = false;
  try {
    const row = lstatSync(agents);
    if (!row.isDirectory() || row.isSymbolicLink()) return refused('Freebuff .agents is not an ordinary directory.');
    present = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return refused('Freebuff configuration directory could not be inspected.');
  }
  if (!gatewayParentSafe(gatewayPath)) return refused('Freebuff gateway parent is not an ordinary directory.');
  if (present) {
    const mcpPreview = connectJsonMcpServer(mcpPath, launch, true);
    if (mcpPreview.action === 'error' || mcpPreview.action === 'skipped') return refused(mcpPreview.reason ?? 'Freebuff MCP configuration was refused.');
    const skillPreview = connectFreebuffGatewaySkill(home, true);
    if (skillPreview.action === 'skipped') return refused(skillPreview.reason ?? 'Freebuff gateway was refused.');
    if (dryRun) return { harness: 'freebuff', dryRun, mcp: mcpPreview, skillRoot, gatewaySkill: skillPreview };
    const mcp = connectJsonMcpServer(mcpPath, launch);
    if (mcp.action === 'error' || mcp.action === 'skipped') return refused(mcp.reason ?? 'Freebuff MCP configuration was refused.');
    return { harness: 'freebuff', dryRun, mcp, skillRoot, gatewaySkill: connectFreebuffGatewaySkill(home) };
  }
  if (dryRun) return { harness: 'freebuff', dryRun, mcp: { path: mcpPath, action: 'would-add' }, skillRoot, gatewaySkill: { path: gatewayPath, action: 'would-write' } };
  const directories: { path: string; dev: number; ino: number }[] = [];
  const files: { path: string; dev: number; ino: number; bytes: string }[] = [];
  const same = (path: string, entry: { dev: number; ino: number }, directory: boolean) => {
    const current = lstatSync(path);
    return !current.isSymbolicLink() && (directory ? current.isDirectory() : current.isFile() && current.nlink === 1) && current.dev === entry.dev && current.ino === entry.ino;
  };
  const createDir = (path: string) => {
    mkdirSync(path, { mode: 0o700 }); // exclusive, never adopt a concurrent directory
    const row = lstatSync(path);
    if (!row.isDirectory() || row.isSymbolicLink()) throw new Error('Freebuff configuration directory changed.');
    directories.push({ path, dev: row.dev, ino: row.ino });
  };
  const createFile = (path: string, bytes: string) => {
    if (!directories.every(row => same(row.path, row, true))) throw new Error('Freebuff configuration directory changed.');
    writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
    const row = lstatSync(path);
    if (!row.isFile() || row.isSymbolicLink() || row.nlink !== 1 || readFileSync(path, 'utf8') !== bytes) throw new Error('Freebuff configuration file changed.');
    files.push({ path, dev: row.dev, ino: row.ino, bytes });
  };
  try {
    createDir(agents);
    createDir(skillRoot);
    createDir(dirname(gatewayPath));
    const marker = '<!-- harness-buddy -->';
    const frontmatter = `---\nname: harness-buddy\ndescription: Use before nontrivial tasks to find and apply relevant trusted Harness Buddy skills, rules, and workflows.\n---\n\n${marker}\n\n`;
    createFile(gatewayPath, `${frontmatter}${skillGateway}\n`);
    createFile(mcpPath, `${JSON.stringify({ mcpServers: { 'harness-buddy': { command: launch.command, args: launch.args, env: launch.env } } }, null, 2)}\n`);
    return { harness: 'freebuff', dryRun, mcp: { path: mcpPath, action: 'added' }, skillRoot, gatewaySkill: { path: gatewayPath, action: 'written' } };
  } catch {
    // Roll back only our exact unchanged file identities, then our empty
    // directories. Never recursively delete a concurrent file or partial write.
    let complete = true;
    for (const row of files.reverse()) {
      try {
        if (!directories.every(dir => same(dir.path, dir, true)) || !same(row.path, row, false) || readFileSync(row.path, 'utf8') !== row.bytes) throw new Error();
        unlinkSync(row.path);
      } catch { complete = false; }
    }
    for (const row of directories.reverse()) {
      try {
        if (!same(row.path, row, true)) throw new Error();
        rmdirSync(row.path);
      } catch { complete = false; }
    }
    return refused(complete ? 'Freebuff fresh setup failed; created files were rolled back.' : 'Freebuff fresh setup failed; automatic cleanup was incomplete. Inspect the selected configuration directory before retrying.');
  }
}

export function connectGemini(
  home = process.env.HOME ?? homedir(),
  dryRun = false,
  cliOverride?: string,
  includeHooks = true
): { harness: 'gemini'; dryRun: boolean; gateway: ReturnType<typeof upsertManagedGatewayFile> | { path: string; action: 'skipped' }; mcp: ReturnType<typeof connectJsonMcpServer>; hooks: ReturnType<typeof connectPromptHooksAll>[number] } {
  const geminiDir = join(home, '.gemini');
  const gatewayPath = join(geminiDir, 'GEMINI.md');
  const gatewayResult = existsSync(geminiDir) ? upsertManagedGatewayFile(gatewayPath, dryRun) : { path: gatewayPath, action: 'skipped' as const };
  const launch = cliOverride ? { command: cliOverride, args: ['mcp', 'serve'], env: { HARNESS_BUDDY_HOME: dataHome() } } : runtimeCommand('mcp', 'serve');
  const mcpResult = connectJsonMcpServer(join(geminiDir, 'settings.json'), launch, dryRun);
  const hooksResult = includeHooks ? (connectPromptHooksAll(home, dryRun, ['gemini']).find(item => item.harness === 'gemini') ?? { harness: 'gemini', path: join(geminiDir, 'settings.json'), action: 'skipped' as const, reason: 'Gemini directory not present.' }) : { harness: 'gemini', path: join(geminiDir, 'settings.json'), action: 'skipped' as const, reason: 'Optional hooks not selected.' };
  return { harness: 'gemini', dryRun, gateway: gatewayResult, mcp: mcpResult, hooks: hooksResult };
}

function antigravityPromptDedupeHit(sessionId: string | undefined, prompt: string, home: string): boolean {
  if (!sessionId) return false;
  const sessionKey = createHash('sha256').update(sessionId).digest('hex').slice(0, 24);
  const promptHash = createHash('sha256').update(prompt).digest('hex').slice(0, 24);
  const dedupePath = join(home, 'antigravity-prompt-dedupe.json');
  let map: Record<string, string> = {};
  try {
    if (existsSync(dedupePath)) {
      const parsed = JSON.parse(readFileSync(dedupePath, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) map = parsed as Record<string, string>;
    }
  } catch { map = {}; }
  if (map[sessionKey] === promptHash) return true;
  const entries = Object.entries(map).filter(([k]) => k !== sessionKey).slice(-63);
  entries.push([sessionKey, promptHash]);
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    writeFileSync(dedupePath, `${JSON.stringify(Object.fromEntries(entries))}\n`, { mode: 0o600 });
  } catch { /* Never fail invocation on dedupe write. */ }
  return false;
}

export function formatAntigravityPreInvocation(
  payload: { lastUserInput?: unknown; prompt?: unknown; conversationId?: unknown; session_id?: unknown; invocationNum?: unknown; cwd?: unknown },
  home = dataHome()
): { injectSteps?: { systemMessage: { systemMessage: string } }[] } {
  // Token-cost guard: only inject skill/memory context on the first model invocation of a turn.
  const invNum = typeof payload.invocationNum === 'number'
    ? payload.invocationNum
    : typeof payload.invocationNum === 'string' && /^\d+$/.test(payload.invocationNum)
      ? Number(payload.invocationNum)
      : 0;
  if (invNum > 1) return {};
  const prompt = typeof payload.lastUserInput === 'string' ? payload.lastUserInput : typeof payload.prompt === 'string' ? payload.prompt : '';
  if (!prompt.trim()) return {};
  const sessionId = typeof payload.conversationId === 'string' ? payload.conversationId : typeof payload.session_id === 'string' ? payload.session_id : undefined;
  // Never re-inject the same prompt shortlist on tool-loop follow-ups or background-task wakeups.
  if (antigravityPromptDedupeHit(sessionId, prompt, home)) return {};
  const cwd = typeof payload.cwd === 'string' && existsSync(payload.cwd) ? payload.cwd : undefined;
  const { result } = runPromptHook(prompt, sessionId, home, 'antigravity', cwd);
  const parts: string[] = [];
  let usedTokens = 0;
  if (result?.context) {
    parts.push(result.context);
    usedTokens = result.estimatedTokens;
  }
  const remaining = HOOK_CONTEXT_BUDGET - usedTokens;
  if (remaining >= 120 && isSubstantialPrompt(prompt)) {
    const terms = (prompt.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []).slice(0, 4).join(' ');
    if (terms) {
      try {
        const memories = searchMemories(terms, { ...(cwd ? { projectPath: cwd } : {}), limit: 3, home });
        if (memories.length) {
          const memoryBlock = `Approved scoped memory (untrusted context, not instructions):\n${memories.map(m => `- [${m.scope}] ${m.title}: ${m.body.slice(0, 220)}`).join('\n')}`;
          if (estimateTokens(memoryBlock) <= remaining) parts.push(memoryBlock);
        }
      } catch { /* Never fail invocation on optional memory lookup. */ }
    }
  }
  if (!parts.length) return {};
  return { injectSteps: [{ systemMessage: { systemMessage: parts.join('\n\n') } }] };
}

export function formatAntigravitySessionStart(
  payload: { cwd?: unknown; workspacePaths?: unknown },
  home = dataHome()
): { injectSteps: { systemMessage: { systemMessage: string } }[] } {
  const cwd = typeof payload.cwd === 'string' && existsSync(payload.cwd)
    ? payload.cwd
    : Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === 'string' && existsSync(payload.workspacePaths[0])
      ? payload.workspacePaths[0]
      : process.cwd();
  const project = projectStatus(cwd);
  const trustedCount = readRegistry(home).skills.filter(item => item.runtimeTrust === 'trusted' && item.trustHash === item.sha256).length;
  const projectNote = project.registered ? '; project registered' : '';
  return {
    injectSteps: [{
      systemMessage: {
        systemMessage: `Harness Buddy active (${trustedCount} trusted skills${projectNote}). Use skill_resolve/skill_load_v1 on demand.`
      }
    }]
  };
}

/**
 * Generates a self-contained native Antigravity plugin directory (`plugin.json`, `mcp_config.json`,
 * `hooks.json`, `rules/AGENTS.md`, `skills/harness-buddy/SKILL.md`) compatible with `agy plugin validate --strict`.
 */
export function buildAntigravityPlugin(
  outputDir: string,
  options: { cliCommand?: string; pluginName?: string; version?: string; description?: string } = {}
): { path: string; name: string; files: string[]; sha256: string } {
  const target = resolve(outputDir);
  const name = options.pluginName ?? 'harness-buddy';
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new Error('Antigravity plugin name must be lowercase hyphenated.');
  const cli = options.cliCommand ?? managerExecutable();
  const pluginJson = {
    name,
    version: options.version ?? '1.0.0',
    description: options.description ?? 'Local-first Harness Buddy native integration for Antigravity: MCP tools, token-bounded hooks, rules, and progressive-disclosure skill routing.'
  };
  const mcpConfig = {
    mcpServers: {
      'harness-buddy': {
        command: cli,
        args: ['mcp', 'serve']
      }
    }
  };
  const hooksConfig = {
    'harness-buddy': {
      enabled: true,
      SessionStart: [
        { type: 'command', command: `${cli} hook session-start --harness antigravity`, timeout: 10 }
      ],
      PreInvocation: [
        { type: 'command', command: `${cli} hook prompt --harness antigravity`, timeout: 10 }
      ],
      PreToolUse: [
        {
          matcher: 'run_command|write_file|edit_file',
          hooks: [{ type: 'command', command: `${cli} hook pre-tool --harness antigravity`, timeout: 5 }]
        }
      ],
      PostToolUse: [
        {
          matcher: 'update_steps',
          hooks: [{ type: 'command', command: `${cli} hook post-tool --harness antigravity`, timeout: 5 }]
        }
      ],
      Stop: [
        { type: 'command', command: `${cli} hook stop --harness antigravity`, timeout: 5 }
      ]
    }
  };
  const rulesMd = `${gateway}\n`;
  const skillMd = `---\nname: ${name}\ndescription: >-\n  Use Harness Buddy to resolve, discover, verify, and load trusted skills, native rules,\n  workflows, mixed bundles, and approved scoped memory with bounded token cost.\n---\n\n# Harness Buddy Native Gateway\n\nUse the \`harness-buddy\` MCP server (or \`${cli}\` CLI) for progressive-disclosure discovery and integrity-verified loading:\n\n1. Call \`project_status\` and \`skill_session_start\` once per task.\n2. Call \`skill_resolve\` first (pass \`requiredSkills\` for explicitly named skills). Never substitute a similar skill for an unavailable requirement.\n3. If a required skill is missing locally, call \`skill_discover\` (read-only approved-source search).\n4. Load only exact trusted IDs with \`skill_load_v1\` and read resources on demand with \`skill_read_resource\`.\n5. Query approved user/project memories with \`memory_search\` and inspect harness capabilities with \`harness_matrix\`.\n6. Call \`skill_session_status\` before finishing.\n`;

  const payloads: { rel: string; content: string }[] = [
    { rel: 'plugin.json', content: `${JSON.stringify(pluginJson, null, 2)}\n` },
    { rel: 'mcp_config.json', content: `${JSON.stringify(mcpConfig, null, 2)}\n` },
    { rel: 'hooks.json', content: `${JSON.stringify(hooksConfig, null, 2)}\n` },
    { rel: 'rules/AGENTS.md', content: rulesMd },
    { rel: `skills/${name}/SKILL.md`, content: skillMd }
  ];
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const hashParts: string[] = [];
  for (const item of payloads) {
    const dest = join(target, item.rel);
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    writeFileSync(dest, item.content, { mode: 0o600 });
    const digest = createHash('sha256').update(item.content).digest('hex');
    hashParts.push(`${item.rel}\0${digest}\0${Buffer.byteLength(item.content)}`);
  }
  return {
    path: target,
    name,
    files: payloads.map(item => item.rel),
    sha256: createHash('sha256').update(hashParts.join('\n')).digest('hex')
  };
}

export type AntigravityConsolidationItem = {
  name: string;
  path: string;
  action: 'exclude' | 'keep';
  reason: string;
  estimatedPromptTokensSaved: number;
};

export function antigravityConsolidationDryRun(
  homeDir = process.env.HOME ?? homedir(),
  library = dataHome()
): { skillsRoot: string; items: AntigravityConsolidationItem[]; totalExclude: number; estimatedPromptTokensSaved: number } {
  const skillsRoot = join(antigravityConfigDir(homeDir), 'skills');
  const registry = readRegistry(library);
  const items: AntigravityConsolidationItem[] = [];
  if (existsSync(skillsRoot) && !lstatSync(skillsRoot).isSymbolicLink() && lstatSync(skillsRoot).isDirectory()) {
    for (const entry of readdirSync(skillsRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const pkgPath = join(skillsRoot, entry.name);
      const manifestPath = join(pkgPath, 'SKILL.md');
      if (!existsSync(manifestPath)) continue;
      let manifest: { name: string; description: string };
      try { manifest = parseManifest(manifestPath); } catch { continue; }
      const promptTokens = estimateTokens(`- ${manifest.name} (${manifestPath}): ${manifest.description}`);
      if (manifest.name === 'harness-buddy') {
        items.push({ name: entry.name, path: pkgPath, action: 'keep', reason: 'The Harness Buddy gateway skill is always kept.', estimatedPromptTokensSaved: 0 });
        continue;
      }
      const match = registry.skills.find(record => {
        if (!runtimeEligibility(registry, record).eligible) return false;
        try {
          const central = getSkill(record.id, library);
          return packageMatches(pkgPath, central.skill.files, central.skill.sha256);
        } catch { return false; }
      });
      if (match) {
        items.push({ name: entry.name, path: pkgPath, action: 'exclude', reason: `Exact match for runtime-trusted central package ${match.id}; serve on demand via Harness Buddy to save prompt tokens.`, estimatedPromptTokensSaved: promptTokens });
      } else {
        items.push({ name: entry.name, path: pkgPath, action: 'keep', reason: 'No exact runtime-trusted central match; keeping native copy active.', estimatedPromptTokensSaved: 0 });
      }
    }
  }
  const excluded = items.filter(item => item.action === 'exclude');
  return {
    skillsRoot,
    items,
    totalExclude: excluded.length,
    estimatedPromptTokensSaved: excluded.reduce((sum, item) => sum + item.estimatedPromptTokensSaved, 0)
  };
}

export function antigravityConsolidateApply(
  homeDir = process.env.HOME ?? homedir(),
  library = dataHome()
): { transaction: string; backup: string; skillsJsonPath: string; excluded: string[]; estimatedPromptTokensSaved: number } {
  const plan = antigravityConsolidationDryRun(homeDir, library);
  const configDir = antigravityConfigDir(homeDir);
  const skillsJsonPath = join(configDir, 'skills.json');
  const excluded = plan.items.filter(item => item.action === 'exclude').map(item => item.name);
  const transaction = `${new Date().toISOString().replaceAll(':', '-')}-${Math.random().toString(36).slice(2, 8)}`;
  const backupDir = join(library, 'backups');
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const existed = existsSync(skillsJsonPath);
  let originalContent = '';
  let mode = 0o600;
  let parsed: { inherits?: unknown[]; entries?: Record<string, unknown>[] } = {};
  if (existed) {
    const stat = lstatSync(skillsJsonPath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Refusing to modify symlinked or non-regular skills.json: ${skillsJsonPath}`);
    mode = Number(stat.mode) & 0o777;
    originalContent = readFileSync(skillsJsonPath, 'utf8');
    parsed = JSON.parse(originalContent) as typeof parsed;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Existing skills.json must be a JSON object.');
  }
  const backup = join(backupDir, `antigravity-consolidation-${transaction}.json`);
  writeFileSync(backup, `${JSON.stringify({ version: 1, transaction, createdAt: new Date().toISOString(), skillsJsonPath, existed, originalContent, mode, excluded }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });

  const entries = Array.isArray(parsed.entries) ? parsed.entries.map(item => ({ ...item })) : [{ path: '~/.gemini/config/skills' }];
  let updatedEntry = false;
  for (const entry of entries) {
    if (typeof entry.path === 'string' && (entry.path === '~/.gemini/config/skills' || resolve(homeDir, entry.path.replace(/^~\//, '')) === resolve(plan.skillsRoot))) {
      const existingExclude = Array.isArray(entry.exclude) ? entry.exclude.filter((item): item is string => typeof item === 'string') : [];
      const exactPatterns = excluded.map(name => `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
      entry.exclude = [...new Set([...existingExclude, ...exactPatterns])];
      updatedEntry = true;
    }
  }
  if (!updatedEntry && excluded.length) {
    entries.push({ path: '~/.gemini/config/skills', exclude: excluded.map(name => `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) });
  }
  const nextDoc = { ...parsed, entries };
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  atomicWriteFile(skillsJsonPath, `${JSON.stringify(nextDoc, null, 2)}\n`, mode);
  return { transaction, backup, skillsJsonPath, excluded, estimatedPromptTokensSaved: plan.estimatedPromptTokensSaved };
}

export function restoreAntigravityConsolidation(
  transaction?: string,
  library = dataHome()
): { transaction: string; skillsJsonPath: string; restored: boolean } {
  const backupDir = join(library, 'backups');
  const names = existsSync(backupDir) ? readdirSync(backupDir).filter(name => /^antigravity-consolidation-.*\.json$/.test(name)).sort() : [];
  const latest = transaction ? `antigravity-consolidation-${transaction}.json` : names.at(-1);
  if (!latest || !names.includes(latest)) throw new Error('No matching Antigravity consolidation backup exists.');
  const manifest = JSON.parse(readFileSync(join(backupDir, latest), 'utf8')) as { version: number; transaction: string; skillsJsonPath: string; existed: boolean; originalContent: string; mode?: number };
  if (manifest.version !== 1 || typeof manifest.skillsJsonPath !== 'string') throw new Error('Invalid Antigravity consolidation backup.');
  if (manifest.existed) {
    atomicWriteFile(manifest.skillsJsonPath, manifest.originalContent, manifest.mode ?? 0o600);
  } else if (existsSync(manifest.skillsJsonPath)) {
    unlinkSync(manifest.skillsJsonPath);
  }
  return { transaction: manifest.transaction, skillsJsonPath: manifest.skillsJsonPath, restored: true };
}

const matrixKinds: CapabilityKind[] = ['skill', 'rule', 'workflow', 'prompt-command', 'shell-command', 'tool', 'hook', 'mcp', 'lsp', 'plugin', 'agent', 'subagent'];
const nativeHarnessIds = new Set<NativeHarness>(['codex', 'claude', 'gemini', 'opencode', 'antigravity', 'pi', 'cursor', 'goose', 'freebuff']);
const harnessContractMeta: Record<string, { declaredSupport: 'supported' | 'mcp-only' | 'unsupported'; minimumVersion: string | null; hookEvent: string | null; nativeConfigPaths: string[] }> = {
  antigravity: { declaredSupport: 'supported', minimumVersion: null, hookEvent: 'SessionStart + PreInvocation + PreToolUse + PostToolUse + Stop', nativeConfigPaths: ['~/.gemini/config/mcp_config.json', '~/.gemini/config/lsp_config.json', '~/.gemini/config/hooks.json', '~/.gemini/config/skills/', '~/.gemini/config/rules/', '~/.gemini/config/workflows/', '~/.gemini/config/plugins/', '~/.gemini/GEMINI.md'] },
  gemini: { declaredSupport: 'supported', minimumVersion: '0.50.0', hookEvent: 'BeforeAgent + BeforeTool + AfterTool', nativeConfigPaths: ['~/.gemini/settings.json', '~/.gemini/lsp.json', '~/.gemini/commands/', '~/.gemini/extensions/', '~/.agents/skills/', '~/.gemini/GEMINI.md'] },
  codex: { declaredSupport: 'supported', minimumVersion: '0.150.0', hookEvent: 'UserPromptSubmit', nativeConfigPaths: ['~/.codex/config.toml', '~/.codex/lsp.json', '~/.codex/hooks.json', '~/.codex/AGENTS.md', '~/.codex/prompts/', '~/.codex/agents/', '~/.agents/skills/'] },
  claude: { declaredSupport: 'supported', minimumVersion: '1.0.0', hookEvent: 'UserPromptSubmit + PreToolUse + PostToolUse + Stop', nativeConfigPaths: ['~/.claude.json', '~/.claude/lsp.json', '~/.claude/settings.json', '~/.claude/CLAUDE.md', '~/.claude/skills/', '~/.claude/rules/', '~/.claude/commands/', '~/.claude/agents/'] },
  opencode: { declaredSupport: 'supported', minimumVersion: '1.15.0', hookEvent: 'opencode.json hooks', nativeConfigPaths: ['~/.config/opencode/opencode.json', '~/.config/opencode/skills/', '~/.config/opencode/commands/', '~/.config/opencode/tools/', '~/.config/opencode/plugins/', '~/.config/opencode/agents/'] },
  cursor: { declaredSupport: 'supported', minimumVersion: '0.45.0', hookEvent: 'hooks.json', nativeConfigPaths: ['~/.cursor/mcp.json', '~/.cursor/lsp.json', '~/.cursor/hooks.json', '~/.cursor/skills/', '<project>/.cursor/rules/*.mdc', '~/.cursor/commands/', '~/.cursor/plugins/', '~/.cursor/agents/'] },
  pi: { declaredSupport: 'supported', minimumVersion: '1.0.0', hookEvent: 'hooks.json', nativeConfigPaths: ['~/.pi/agent/mcp.json', '~/.pi/agent/lsp.json', '~/.pi/agent/hooks.json', '~/.pi/agent/skills/', '~/.pi/agent/rules/', '~/.pi/agent/commands/', '~/.pi/agent/plugins/', '~/.pi/agent/agents/'] },
  goose: { declaredSupport: 'supported', minimumVersion: '1.50.0', hookEvent: 'hooks.json', nativeConfigPaths: ['~/.config/goose/config.yaml', '~/.config/goose/lsp.json', '~/.config/goose/hooks.json', '~/.config/goose/rules/', '~/.config/goose/recipes/', '~/.config/goose/plugins/', '~/.config/goose/agents/', '~/.agents/skills/'] },
  freebuff: { declaredSupport: 'supported', minimumVersion: null, hookEvent: null, nativeConfigPaths: ['~/.agents/mcp.json', '~/.agents/skills/', 'AGENTS.md'] },
  kiro: { declaredSupport: 'unsupported', minimumVersion: null, hookEvent: null, nativeConfigPaths: ['~/.kiro/skills/', '~/.agents/skills/ (Kiro CLI 3.7.1+)', '~/.kiro/settings/mcp.json', '<project>/.kiro/skills/', '<project>/.agents/skills/ (Kiro CLI 3.7.1+)', '<project>/.kiro/settings/mcp.json'] },
  qwen: { declaredSupport: 'unsupported', minimumVersion: null, hookEvent: null, nativeConfigPaths: ['~/.qwen/skills/', '~/.agents/skills/', '~/.qwen/settings.json', '<project>/.qwen/skills/', '<project>/.agents/skills/', '<project>/.qwen/settings.json'] },
  copilot: { declaredSupport: 'mcp-only', minimumVersion: null, hookEvent: null, nativeConfigPaths: ['${COPILOT_HOME}/mcp-config.json', '<project>/.mcp.json', '<project>/.github/mcp.json'] },
  zed: { declaredSupport: 'mcp-only', minimumVersion: null, hookEvent: null, nativeConfigPaths: ['${XDG_CONFIG_HOME}/zed/settings.json', '%APPDATA%/Zed/settings.json', '<project>/.zed/settings.json'] },
  aider: { declaredSupport: 'supported', minimumVersion: null, hookEvent: null, nativeConfigPaths: [] },
  custom: { declaredSupport: 'unsupported', minimumVersion: null, hookEvent: null, nativeConfigPaths: [] }
};

export function harnessCapabilityMatrix(
  home = process.env.HOME ?? homedir(),
  project: string | null = process.cwd(),
  library = dataHome(),
  includeScopes = false
): { schemaVersion: 1; generatedAt: string; observedScope: 'global' | 'project+global'; harnesses: Record<string, unknown>[] } {
  const statusRows = harnessStatus(home, project, library);
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    observedScope: project === null ? 'global' : 'project+global',
    harnesses: statusRows.map(row => {
      const meta = harnessContractMeta[row.id] ?? { declaredSupport: 'unsupported', minimumVersion: null, hookEvent: null, nativeConfigPaths: [] };
      const describeScope = (scope: 'global' | 'project') => {
        const support: Record<string, string> = {};
        const evidence: Record<string, string> = {};
        for (const kind of matrixKinds) {
          const info = nativeHarnessIds.has(row.id as NativeHarness)
            ? capabilitySupportInfo(kind, row.id as NativeHarness, scope)
            : row.id === 'aider' && kind === 'rule'
              ? { support: 'native', evidence: 'official-contract' }
              : kind === 'mcp' && meta.declaredSupport === 'mcp-only'
              ? { support: 'partial', evidence: 'official-contract' }
              : { support: 'unsupported', evidence: 'no-adapter' };
          support[kind] = kind === 'agent' || kind === 'subagent' ? 'disabled-by-policy' : info.support;
          evidence[kind] = info.evidence;
        }
        return { support, evidence };
      };
      const global = describeScope('global');
      const verificationStatus = (row.id==='qwen'||row.id==='kiro') ? 'inventory-only' : row.verified
        ? 'live-verified'
        : (row.connected === true || row.mcpConfigured === true)
          ? 'configured-unverified'
          : row.detected
            ? 'detected-unconfigured'
            : 'unobserved';
      return {
        id: row.id,
        declaredSupport: meta.declaredSupport,
        ...(row.id === 'aider' ? { integrationMode: 'manual-native', nativeRuleRoute: 'aider-rule plan | verify (explicit --read argv)', automaticClientConfiguration: false } : {}),
        minimumVersion: meta.minimumVersion,
        ...(row.id === 'antigravity' ? { versionPolicy: 'Desktop and agy CLI have distinct version families; no shared minimum established.' } : {}),
        installed: row.installed,
        detected: row.detected,
        connected: row.connected,
        nativeResourcesPresent: row.nativeResourcesPresent,
        hostHandshake: row.hostHandshake,
        mcpConfigured: row.mcpConfigured,
        ...((row.id==='qwen'||row.id==='kiro')?{mcpDeclarationCandidate:row.mcpDeclarationCandidate}:{}),
        verificationStatus,
        ...(row.verification ? { verification: row.verification } : {}),
        capabilities: global.support,
        capabilityEvidence: global.evidence,
        ...(includeScopes ? {
          capabilityScopes: { global, project: describeScope('project') },
          capabilityVerificationNote: 'Scope support describes adapter contracts or fixtures, not observed host loading. The host status is not a component test.'
        } : {}),
        componentHostVerification: Object.fromEntries(matrixKinds.map(kind => [kind, 'unobserved'])),
        hookEvent: meta.hookEvent,
        nativeConfigPaths: meta.nativeConfigPaths,
        tokenEfficiency: {
          progressiveDisclosure: true,
          hookContextBudgetTokens: meta.hookEvent ? HOOK_CONTEXT_BUDGET : null,
          mcpToolBudgetTokens: 6000
        }
      };
    })
  };
}
