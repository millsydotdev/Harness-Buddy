import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { assertSafeMcpDefinition, parseCopilotMcpObject, parseJsoncObject } from './native_config.js';
import { parseCodexMcpTables } from './mcp_config_parse.js';
import { gooseConfigDirectory, piAgentDirectory, zedConfigLocation } from './host_config_paths.js';
import type { HarnessAdapterId } from './harness_adapters.js';

type Scope = 'global' | 'project';
type Adapter = HarnessAdapterId;
type ConfigFormat = 'toml' | 'json' | 'yaml';
type JsonObject = Record<string, unknown>;
export const MCP_DISCOVERY_HARNESSES = ['codex', 'claude', 'gemini', 'opencode', 'antigravity', 'pi', 'cursor', 'goose', 'freebuff', 'copilot', 'zed', 'aider'] as const;
const knownHarness = new Set<string>(MCP_DISCOVERY_HARNESSES);
const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_SERVERS = 250;
const asObject = (value: unknown): JsonObject | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
const own = (value: JsonObject, key: string): unknown => Object.hasOwn(value, key) ? value[key] : undefined;
const reference = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const safeServerName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const sensitiveName = /(?:gh[pousr]_|github_pat_|sk-[a-z0-9]|eyJ[a-zA-Z0-9_-]{10,})/i;

export type McpTransport = 'stdio' | 'streamable-http' | 'sse' | 'http-unspecified' | 'unsupported';
export type McpConfigAssociation = {
  harness: Adapter;
  scope: Scope;
  source: string;
  name: string;
  transport: McpTransport;
  status: 'configured' | 'disabled' | 'unsupported' | 'unsafe';
  runtime?: 'python' | 'uv' | 'uvx' | 'node' | 'npx' | 'other';
  endpointOrigin?: string;
  auth: 'not-declared' | 'environment-reference' | 'host-oauth' | 'host-managed' | 'inline-or-unrecognized';
  credentialReferences: string[];
  liveVerified: false;
};
export type McpDiscoveryReport = {
  schemaVersion: 1;
  readOnly: true;
  executed: false;
  networkAccess: false;
  /** Candidate files are inspected independently; host precedence/effective selection is not resolved. */
  effectiveConfigurationResolved: false;
  harnesses: { id: Adapter; inspection: 'configured-files' | 'no-config-found' | 'partial' | 'manual-only'; associations: number }[];
  associations: McpConfigAssociation[];
  issues: { harness: Adapter; scope: Scope; source: string; reason: 'unreadable-or-unsafe-file' | 'unsupported-config' | 'limit-reached' }[];
};

type ConfigTarget = { harness: Adapter; scope: Scope; source: string; root: string; file: string; format: ConfigFormat };

function serverContainers(harness: Adapter, format: ConfigFormat, source: string, project?: string, scope?: Scope): { servers: JsonObject; scope?: Scope }[] {
  if (format === 'toml') return [{ servers: parseCodexMcpTables(source) }];
  const parsed = format === 'yaml' ? parseYaml(source, { maxAliasCount: 20 }) as unknown : parseJsoncObject(source, 'MCP configuration');
  const obj = asObject(parsed);
  if (!obj) throw new Error('Invalid MCP config.');
  if (harness === 'zed') {
    const servers = own(obj, 'context_servers');
    if (servers !== undefined && !asObject(servers)) throw new Error('Invalid Zed context_servers mapping.');
    return [{ servers: asObject(servers) ?? {} }];
  }
  if (harness === 'goose') {
    const declared = own(obj, 'extensions');
    if (declared !== undefined && !asObject(declared)) throw new Error('Invalid Goose extensions configuration.');
    const rows = asObject(declared) ?? {};
    return [{ servers: Object.fromEntries(Object.entries(rows).filter(([, v]) => {
      const row = asObject(v);
      return row && (['stdio', 'sse', 'streamable_http', 'streamable-http'].includes(String(row.type)) || typeof row.cmd === 'string' || typeof row.uri === 'string');
    })) }];
  }
  if (harness === 'opencode') {
    const mcp = asObject(own(obj, 'mcp'));
    return [{ servers: asObject(mcp && own(mcp, 'servers')) ?? mcp ?? {} }];
  }
  if (harness === 'copilot') {
    if (!scope) throw new Error('Copilot MCP scope is required.');
    return [{ servers: parseCopilotMcpObject(obj, scope) }];
  }
  const rows = [{ servers: asObject(own(obj, 'mcpServers')) ?? asObject(own(obj, 'servers')) ?? {} }];
  if (harness === 'claude' && project) {
    const projects = asObject(own(obj, 'projects'));
    const exact = projects && asObject(own(projects, project));
    const servers = exact && asObject(own(exact, 'mcpServers'));
    if (servers) return [...rows, { servers, scope: 'project' }];
  }
  return rows;
}

function normalize(harness: Adapter, scope: Scope, source: string, name: string, raw: unknown): McpConfigAssociation | undefined {
  if (!safeServerName.test(name) || sensitiveName.test(name)) return undefined;
  const row = asObject(raw);
  if (!row) return undefined;
  const spec = asObject(row.transport) ?? row;
  const declared = typeof spec.type === 'string' ? spec.type.toLowerCase().replaceAll('_', '-') : '';
  let transport: McpTransport = 'unsupported';
  let runtime: McpConfigAssociation['runtime'];
  let origin: string | undefined;
  let unsafe = false;
  const command = spec.command ?? spec.cmd;
  const endpoint = spec.url ?? spec.serverUrl ?? spec.httpUrl ?? spec.uri;
  const stdio = typeof command === 'string' || Array.isArray(command);
  if (stdio && typeof endpoint === 'string') unsafe = true;
  else if (stdio && ['', 'stdio', 'local'].includes(declared)) {
    const first = Array.isArray(command) ? command[0] : command;
    if (typeof first === 'string' && first.trim() && !/[\r\n\0]/.test(first) && (!Array.isArray(command) || command.every(v => typeof v === 'string'))) {
      transport = 'stdio';
      const base = first.split(/[\\/]/).at(-1)!.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
      runtime = /^python(?:[23](?:\.\d+)*)?$/.test(base) ? 'python' : ['uv', 'uvx', 'node', 'npx'].includes(base) ? base as 'uv' | 'uvx' | 'node' | 'npx' : 'other';
    }
  } else if (typeof endpoint === 'string' && ['', 'remote', 'http', 'streamable-http', 'sse'].includes(declared)) {
    try {
      const url = new URL(endpoint);
      const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) unsafe = true;
      else {
        origin = url.origin;
        transport = declared === 'sse' || (!declared && harness === 'gemini' && spec.url !== undefined && spec.httpUrl === undefined) ? 'sse' : declared === 'streamable-http' || declared === 'http' || declared === 'remote' || harness === 'codex' || spec.httpUrl !== undefined ? 'streamable-http' : 'http-unspecified';
      }
    } catch { unsafe = true; }
  }
  // Discovery is observational, never an approval. Reuse the same local
  // definition guard so inline argv/header credentials and ambiguous specs
  // are not described as safe configured servers.
  if (transport !== 'unsupported') {
    try { assertSafeMcpDefinition(spec); }
    catch { unsafe = true; origin = undefined; }
  }
  const refs = new Set<string>();
  let literal = false, managed = false;
  const addRef = (value: unknown, direct = false, credential = true) => {
    if (typeof value !== 'string') { if (credential) literal = true; return; }
    const clean = value.replace(/^Bearer\s+/i, '');
    const env = /^(?:\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\{env:([A-Za-z_][A-Za-z0-9_]*)\})$/.exec(clean);
    const candidate = direct ? clean : (env?.[1] ?? env?.[2]);
    if (candidate && reference.test(candidate) && !sensitiveName.test(candidate)) refs.add(candidate);
    else if (clean.startsWith('secret://')) managed = true;
    else if (credential) literal = true;
  };
  for (const map of [spec.env, spec.envs, spec.environment, spec.headers, spec.http_headers]) {
    if (map === undefined) continue;
    if (!asObject(map)) { literal = true; continue; }
    const headerMap = map === spec.headers || map === spec.http_headers;
    for (const [key,value] of Object.entries(map as JsonObject)) {
      addRef(value, false, headerMap || /authorization|cookie|password|passphrase|key|token|secret/i.test(key));
    }
  }
  for (const field of ['bearer_token_env_var', 'bearerTokenEnvVar'] as const) if (spec[field] !== undefined) addRef(spec[field], true);
  const envHeaders = asObject(spec.env_http_headers);
  for (const value of Object.values(envHeaders ?? {})) addRef(value, true);
  for (const field of ['env_vars', 'envVars', 'env_keys', 'envKeys'] as const) {
    const list = spec[field];
    if (Array.isArray(list)) for (const value of list) addRef(value, true);
  }
  const oauth = spec.oauth === true || asObject(spec.oauth) !== undefined || spec.auth === 'oauth';
  const auth: McpConfigAssociation['auth'] = literal ? 'inline-or-unrecognized' : refs.size ? 'environment-reference' : oauth ? 'host-oauth' : managed ? 'host-managed' : 'not-declared';
  return { harness, scope, source, name, transport, status: unsafe || literal ? 'unsafe' : transport === 'unsupported' ? 'unsupported' : row.enabled === false || row.disabled === true ? 'disabled' : 'configured',
    ...(runtime ? { runtime } : {}), ...(origin && !unsafe && !literal ? { endpointOrigin: origin } : {}), auth, credentialReferences: [...refs].sort(), liveVerified: false };
}

/** Exact native file locations, no arbitrary directory crawling, no environment value/secret store reads. */
export function discoverMcpConfigurations(options: { home: string; project: string; harness?: Adapter; codexHome?: string; claudeConfigDir?: string; piAgentDir?: string; opencodeConfig?: string; xdgConfigHome?: string; goosePathRoot?: string; appData?: string; copilotHome?: string; zedConfigOverride?: string }): McpDiscoveryReport {
  if (options.harness && !knownHarness.has(options.harness)) throw new Error('Unsupported MCP discovery harness.');
  const home = resolve(options.home), project = resolve(options.project);
  const targets: ConfigTarget[] = [];
  const issues: McpDiscoveryReport['issues'] = [];
  const add = (harness: Adapter, scope: Scope, source: string, root: string, file: string, format: ConfigFormat = 'json') => {
    if (!options.harness || options.harness === harness) targets.push({ harness, scope, source, root: resolve(root), file, format });
  };
  const user = (h: Adapter, file: string, format?: ConfigFormat) => add(h, 'global', '~/' + file, home, file, format);
  const local = (h: Adapter, file: string, format?: ConfigFormat) => add(h, 'project', file, project, file, format);
  const xdg = options.xdgConfigHome ?? join(home, '.config');
  add('codex', 'global', 'CODEX_HOME/config.toml', options.codexHome ?? join(home, '.codex'), 'config.toml', 'toml');
  local('codex', '.codex/config.toml', 'toml');
  add('claude', 'global', 'CLAUDE_CONFIG_DIR/.claude.json', options.claudeConfigDir ?? home, '.claude.json');
  local('claude', '.mcp.json');
  let invalidCopilotHome = options.copilotHome !== undefined && (!isAbsolute(options.copilotHome) || resolve(options.copilotHome) !== options.copilotHome);
  if (options.copilotHome !== undefined && !invalidCopilotHome) {
    try { const st = lstatSync(options.copilotHome); invalidCopilotHome = st.isSymbolicLink() || !st.isDirectory() || realpathSync(options.copilotHome) !== options.copilotHome; }
    catch { invalidCopilotHome = true; }
  }
  if (!invalidCopilotHome) add('copilot', 'global', 'COPILOT_HOME/mcp-config.json', options.copilotHome ?? join(home, '.copilot'), 'mcp-config.json');
  local('copilot', '.mcp.json'); local('copilot', '.github/mcp.json');
  if (!options.harness || options.harness === 'zed') {
    const zedOverride = options.zedConfigOverride ?? (process.platform === 'win32' ? options.appData : options.xdgConfigHome);
    const zed = zedConfigLocation(home, zedOverride);
    if (zed) add('zed', 'global', zed.source, zed.root, zed.file);
    else issues.push({ harness:'zed', scope:'global', source:process.platform === 'win32' ? 'APPDATA/Zed/settings.json' : 'XDG_CONFIG_HOME/zed/settings.json', reason:'unreadable-or-unsafe-file' });
  }
  local('zed', '.zed/settings.json');
  user('gemini', '.gemini/settings.json'); local('gemini', '.gemini/settings.json');
  user('antigravity', '.gemini/config/mcp_config.json'); local('antigravity', '.agents/mcp_config.json');
  add('pi', 'global', 'PI_CODING_AGENT_DIR/mcp.json', piAgentDirectory(home, options.piAgentDir ?? ''), 'mcp.json');
  local('pi', '.pi/mcp.json');
  user('cursor', '.cursor/mcp.json'); local('cursor', '.cursor/mcp.json');
  user('freebuff', '.agents/mcp.json'); local('freebuff', '.agents/mcp.json');
  add('goose', 'global', 'Goose active config.yaml', gooseConfigDirectory(home, options), 'config.yaml', 'yaml');
  local('goose', '.goose/config.yaml', 'yaml');
  for (const file of ['opencode.json', 'opencode.jsonc']) {
    add('opencode', 'global', 'XDG_CONFIG_HOME/opencode/' + file, xdg, 'opencode/' + file);
    local('opencode', file); local('opencode', '.opencode/' + file);
  }
  if (options.opencodeConfig) {
    const path = resolve(options.opencodeConfig);
    const parent = resolve(path, '..');
    add('opencode', 'global', 'OPENCODE_CONFIG', parent, relative(parent, path));
  }
  const associations: McpConfigAssociation[] = [];
  const found = new Set<Adapter>(), seenFile = new Set<string>();
  const addIssue = (target: ConfigTarget, reason: McpDiscoveryReport['issues'][number]['reason']) => issues.push({ harness: target.harness, scope: target.scope, source: target.source, reason });
  if (invalidCopilotHome && (!options.harness || options.harness === 'copilot')) issues.push({ harness: 'copilot', scope: 'global', source: 'COPILOT_HOME/mcp-config.json', reason: 'unreadable-or-unsafe-file' });
  for (const target of targets) {
    let source: string;
    try {
      let path = target.root;
      const belowHome = relative(home, path);
      if (belowHome && belowHome !== '..' && !belowHome.startsWith('..' + sep) && !isAbsolute(belowHome)) {
        let parent = home;
        for (const part of belowHome.split(sep)) {
          parent = join(parent, part);
          if (lstatSync(parent).isSymbolicLink()) throw new Error('Unsafe configuration directory.');
        }
      }
      // Refuse symlinked root and every traversed child; chosen home/project is an explicit root.
      if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory()) throw new Error('Unsafe root.');
      for (const part of target.file.split('/')) {
        path = join(path, part);
        if (lstatSync(path).isSymbolicLink()) throw new Error('Unsafe symlink.');
      }
      const expectedStat = lstatSync(path);
      const realRoot = realpathSync(target.root), realFile = realpathSync(path);
      const rel = relative(realRoot, realFile);
      if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error('Unsafe location.');
      const key = JSON.stringify([target.harness, target.scope, realFile]);
      if (seenFile.has(key)) continue;
      seenFile.add(key);
      const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.dev !== expectedStat.dev || stat.ino !== expectedStat.ino || stat.size > MAX_CONFIG_BYTES || realpathSync(path) !== realFile) throw new Error('Unsafe file.');
        const buffer = Buffer.alloc(MAX_CONFIG_BYTES + 1);
        let bytes = 0;
        while (bytes < buffer.length) {
          const count = readSync(fd, buffer, bytes, buffer.length - bytes, null);
          if (!count) break;
          bytes += count;
        }
        if (bytes > MAX_CONFIG_BYTES) throw new Error('Config too large.');
        source = buffer.toString('utf8', 0, bytes);
      } finally { closeSync(fd); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') addIssue(target, 'unreadable-or-unsafe-file');
      continue;
    }
    found.add(target.harness);
    try {
      const containers = serverContainers(target.harness, target.format, source, target.scope === 'global' ? project : undefined, target.scope);
      for (const container of containers) {
        const entries = Object.entries(container.servers);
        if (entries.length > MAX_SERVERS) addIssue(target, 'limit-reached');
        for (const [name, raw] of entries.slice(0, MAX_SERVERS)) {
          const row = normalize(target.harness, container.scope ?? target.scope, target.source, name, raw);
          if (row) associations.push(row);
          else addIssue(target, 'unsupported-config');
        }
      }
    } catch { addIssue(target, 'unsupported-config'); }
  }
  const unique = [...new Map(associations.map(row => [JSON.stringify([row.harness, row.scope, row.source, row.name]), row])).values()];
  return { schemaVersion: 1, readOnly: true, executed: false, networkAccess: false, effectiveConfigurationResolved: false, associations: unique, issues,
    harnesses: MCP_DISCOVERY_HARNESSES.filter(id => !options.harness || options.harness === id).map(id => ({ id,
      inspection: id === 'aider' ? 'manual-only' : issues.some(issue => issue.harness === id) ? 'partial' : found.has(id) ? 'configured-files' : 'no-config-found',
      associations: unique.filter(row => row.harness === id).length })) };
}
