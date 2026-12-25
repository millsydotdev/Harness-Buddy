import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseJsoncObject, patchJsoncTopLevelKey } from './native_config.js';
import { selectedHostEnvironment } from './host_config_paths.js';

type Mapping = Record<string, unknown>;
type Launch = { command: string; args: string[]; env: { HARNESS_BUDDY_HOME: string } };
type Result = { path: string; action: 'added' | 'would-add' | 'updated' | 'would-update' | 'already-configured' | 'skipped' | 'error'; reason?: string; schema?: 'v1' | 'v2' };
type Writer = (path: string, content: string, mode: number) => void;

function mapping(value: unknown): Mapping {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('OpenCode MCP mapping must be an object.');
  return value as Mapping;
}
function statIfPresent(path: string) {
  try { return lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}
export function openCodeGlobalConfigRoot(home: string, env: NodeJS.ProcessEnv = selectedHostEnvironment(home)): string {
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg && !isAbsolute(xdg)) throw new Error('OpenCode XDG_CONFIG_HOME must be absolute.');
  return join(xdg || join(home, '.config'), 'opencode');
}

/** Setup only writes the selected local config; it never invokes a host or reads credentials. */
export function connectOpenCodeMcp(home: string, launch: Launch, dryRun: boolean, write: Writer, env: NodeJS.ProcessEnv = selectedHostEnvironment(home)): Result {
  let path = join(home, '.config/opencode/opencode.json');
  try {
    if (env.OPENCODE_CONFIG_CONTENT !== undefined) throw new Error('An inline OpenCode config is active; automatic file setup is unavailable.');
    if (env.OPENCODE_CONFIG_DIR && !env.OPENCODE_CONFIG) throw new Error('OpenCode custom config directory requires an explicit OPENCODE_CONFIG file for setup.');
    if (env.OPENCODE_CONFIG) {
      if (!isAbsolute(env.OPENCODE_CONFIG) || !/\.jsonc?$/.test(env.OPENCODE_CONFIG)) throw new Error('OPENCODE_CONFIG must identify one absolute JSON or JSONC file.');
      path = resolve(env.OPENCODE_CONFIG);
    } else {
      const dir = openCodeGlobalConfigRoot(home, env);
      const json = join(dir, 'opencode.json');
      const jsonc = join(dir, 'opencode.jsonc');
      path = json;
      if (statIfPresent(json) && statIfPresent(jsonc)) throw new Error('Both OpenCode JSON and JSONC files exist; select OPENCODE_CONFIG explicitly.');
      if (statIfPresent(jsonc)) path = jsonc;
    }
    const parent = statIfPresent(dirname(path));
    if (!parent) return { path, action: 'skipped', reason: 'OpenCode config directory not present.' };
    if (!parent.isDirectory() || parent.isSymbolicLink() || realpathSync(dirname(path)) !== resolve(dirname(path))) throw new Error('OpenCode configuration directory is linked or non-regular.');
    const stat = statIfPresent(path);
    if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024 || realpathSync(path) !== resolve(path))) throw new Error('OpenCode configuration file is linked, non-regular, or too large.');
    const source = stat ? readFileSync(path, 'utf8') : '{}';
    if (Buffer.byteLength(source) > 2 * 1024 * 1024) throw new Error('OpenCode configuration file is too large.');
    if (path.endsWith('.json')) JSON.parse(source);
    const data = parseJsoncObject(source, 'OpenCode configuration');
    const mcp = data.mcp === undefined ? {} : mapping(data.mcp);
    const explicit = env.HARNESS_BUDDY_OPENCODE_SCHEMA;
    if (explicit !== undefined && explicit !== 'v1' && explicit !== 'v2') throw new Error('HARNESS_BUDDY_OPENCODE_SCHEMA must be v1 or v2.');
    const flat = Object.entries(mcp).filter(([key, value]) => key !== 'servers' && value && typeof value === 'object' && !Array.isArray(value) && ['local', 'remote'].includes(String((value as Mapping).type)));
    const nested = Object.hasOwn(mcp, 'servers');
    if (nested && flat.length) throw new Error('OpenCode MCP mixes V1 flat and V2 nested server definitions.');
    if (explicit === 'v1' && nested || explicit === 'v2' && flat.length) throw new Error('OpenCode schema selection conflicts with existing config.');
    const schema = nested ? 'v2' : flat.length ? 'v1' : explicit;
    if (!schema) throw new Error('OpenCode MCP schema is ambiguous. Set HARNESS_BUDDY_OPENCODE_SCHEMA=v1 or v2 matching the installed host version.');
    if (schema === 'v1' && Object.keys(mcp).length !== flat.length) throw new Error('Existing OpenCode V1 MCP mapping contains an unrecognized entry.');
    const servers = schema === 'v1' ? mcp : nested ? mapping(mcp.servers) : {};
    const expected = { type: 'local', command: [launch.command, ...launch.args], environment: launch.env };
    const exact = (raw: unknown): boolean => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
      const item = raw as Mapping;
      return item.type === 'local' && item.env === undefined && (schema === 'v2' ? item.enabled === undefined && (item.disabled === undefined || item.disabled === false) : item.disabled === undefined && (item.enabled === undefined || item.enabled === true)) && item.url === undefined && item.cwd === undefined && item.headers === undefined
        && Array.isArray(item.command) && item.command.length === expected.command.length && item.command.every((part, i) => part === expected.command[i])
        && Object.entries(mapping(item.environment ?? {})).length === 1 && mapping(item.environment ?? {}).HARNESS_BUDDY_HOME === launch.env.HARNESS_BUDDY_HOME;
    };
    if (Object.hasOwn(servers, 'harness-buddy')) {
      const current = servers['harness-buddy'];
      if (exact(current)) return { path, action: 'already-configured', schema };
      // Prior Harness Buddy builds emitted the wrong field name. Migrate only
      // their exact three-field local descriptor for the current launcher/home.
      const candidate = mapping(current);
      const oldEnvironment = mapping(candidate.env ?? {});
      const legacy = Object.keys(candidate).sort().join(',') === 'command,env,type'
        && candidate.type === 'local' && Array.isArray(candidate.command)
        && candidate.command.length === expected.command.length && candidate.command.every((part, i) => part === expected.command[i])
        && Object.keys(oldEnvironment).length === 1 && oldEnvironment.HARNESS_BUDDY_HOME === launch.env.HARNESS_BUDDY_HOME;
      if (!legacy) throw new Error('Existing Harness Buddy server is not the exact managed, enabled OpenCode launcher. No changes were made.');
      const migrated = patchJsoncTopLevelKey(source, 'harness-buddy', expected, schema === 'v2' ? ['mcp', 'servers'] : ['mcp']);
      if (path.endsWith('.json')) JSON.parse(migrated);
      if (!dryRun) write(path, migrated.endsWith('\n') ? migrated : migrated + '\n', stat ? Number(stat.mode) & 0o777 : 0o600);
      return { path, action: dryRun ? 'would-update' : 'updated', schema };
    }
    // A foreign alias pointing at Harness Buddy is not silently duplicated.
    if (Object.values(servers).some(value => value && typeof value === 'object' && !Array.isArray(value) && Array.isArray((value as Mapping).command) && ((value as Mapping).command as unknown[]).some(part => typeof part === 'string' && (part === launch.args[0] || /harness-buddy/i.test(part))))) throw new Error('A foreign OpenCode server refers to Harness Buddy; review the alias before setup.');
    let next: string;
    if (data.mcp === undefined) next = patchJsoncTopLevelKey(source, 'mcp', schema === 'v2' ? { servers: { 'harness-buddy': expected } } : { 'harness-buddy': expected });
    else if (schema === 'v2' && !nested) next = patchJsoncTopLevelKey(source, 'servers', { 'harness-buddy': expected }, ['mcp']);
    else next = patchJsoncTopLevelKey(source, 'harness-buddy', expected, schema === 'v2' ? ['mcp', 'servers'] : ['mcp']);
    if (path.endsWith('.json')) JSON.parse(next);
    if (!dryRun) write(path, next.endsWith('\n') ? next : next + '\n', stat ? Number(stat.mode) & 0o777 : 0o600);
    return { path, action: dryRun ? 'would-add' : 'added', schema };
  } catch (error) {
    // All errors are our non-sensitive classification or a generic failure;
    // parser/OS diagnostics may contain existing config values.
    const message = error instanceof Error ? error.message : '';
    const safe = /^(An inline OpenCode|OpenCode custom config|OPENCODE_CONFIG must|OpenCode XDG_CONFIG_HOME|Both OpenCode|OpenCode configuration (?:directory|file)|HARNESS_BUDDY_OPENCODE_SCHEMA|OpenCode MCP (?:mixes|schema)|OpenCode schema selection|Existing OpenCode V1|Existing Harness Buddy server|A foreign OpenCode)/.test(message);
    return { path, action: 'error', reason: safe ? message : 'Could not safely parse or update OpenCode configuration.' };
  }
}
