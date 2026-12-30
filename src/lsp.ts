import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertNoRawSecrets, redactSecretsInText } from './native_config.js';
import { dataHome } from './store.js';

export type LspOperation = 'symbols' | 'hover' | 'definition' | 'references' | 'diagnostics' | 'workspace_symbols' | 'code_actions' | 'prepare_rename';

export type LspServerRecord = {
  name: string;
  command: string;
  args: string[];
  extensions: string[];
  languageIds: Record<string, string>;
  rootMarkers: string[];
  env?: Record<string, string>;
  initializationOptions?: Record<string, unknown>;
  sha256: string;
  approved: boolean;
  approvedSha256?: string;
  registeredAt: string;
  approvedAt?: string;
};

export type LspPreset = {
  name: string;
  language: string;
  command: string;
  args: string[];
  extensions: string[];
  languageIds: Record<string, string>;
  rootMarkers: string[];
};

export const LSP_PRESETS: LspPreset[] = [
  {
    name: 'typescript',
    language: 'TypeScript / JavaScript',
    command: 'typescript-language-server',
    args: ['--stdio'],
    extensions: ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts'],
    languageIds: { '.ts': 'typescript', '.tsx': 'typescriptreact', '.js': 'javascript', '.jsx': 'javascriptreact', '.mts': 'typescript', '.cts': 'typescript' },
    rootMarkers: ['tsconfig.json', 'jsconfig.json', 'package.json']
  },
  {
    name: 'python',
    language: 'Python',
    command: 'pyright-langserver',
    args: ['--stdio'],
    extensions: ['.py', '.pyi'],
    languageIds: { '.py': 'python', '.pyi': 'python' },
    rootMarkers: ['pyproject.toml', 'pyrightconfig.json', 'setup.py', 'requirements.txt']
  },
  {
    name: 'rust',
    language: 'Rust',
    command: 'rust-analyzer',
    args: [],
    extensions: ['.rs'],
    languageIds: { '.rs': 'rust' },
    rootMarkers: ['Cargo.toml']
  },
  {
    name: 'go',
    language: 'Go',
    command: 'gopls',
    args: [],
    extensions: ['.go'],
    languageIds: { '.go': 'go' },
    rootMarkers: ['go.mod']
  },
  {
    name: 'cpp',
    language: 'C / C++',
    command: 'clangd',
    args: [],
    extensions: ['.c', '.cc', '.cpp', '.cxx', '.h', '.hpp'],
    languageIds: { '.c': 'c', '.cc': 'cpp', '.cpp': 'cpp', '.cxx': 'cpp', '.h': 'c', '.hpp': 'cpp' },
    rootMarkers: ['compile_commands.json', 'CMakeLists.txt', 'Makefile']
  },
  {
    name: 'bash',
    language: 'Shell / Bash',
    command: 'bash-language-server',
    args: ['start'],
    extensions: ['.sh', '.bash'],
    languageIds: { '.sh': 'shellscript', '.bash': 'shellscript' },
    rootMarkers: []
  },
  {
    name: 'yaml',
    language: 'YAML',
    command: 'yaml-language-server',
    args: ['--stdio'],
    extensions: ['.yml', '.yaml'],
    languageIds: { '.yml': 'yaml', '.yaml': 'yaml' },
    rootMarkers: []
  },
  {
    name: 'json',
    language: 'JSON',
    command: 'vscode-json-language-server',
    args: ['--stdio'],
    extensions: ['.json'],
    languageIds: { '.json': 'json' },
    rootMarkers: []
  },
  {
    name: 'lua',
    language: 'Lua',
    command: 'lua-language-server',
    args: [],
    extensions: ['.lua'],
    languageIds: { '.lua': 'lua' },
    rootMarkers: ['.luarc.json']
  },
  {
    name: 'gdscript',
    language: 'GDScript (Godot)',
    command: 'godot',
    args: ['--headless', '--lsp-port', '6005'],
    extensions: ['.gd'],
    languageIds: { '.gd': 'gdscript' },
    rootMarkers: ['project.godot']
  }
];

type LspRegistryFile = { version: 1; servers: LspServerRecord[] };

const lspRegistryPath = (home: string): string => join(home, 'lsp-servers.json');
const validServerName = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const validExtension = /^\.[a-z0-9]{1,16}$/i;
const ignoredScanDirs = new Set(['.git', 'node_modules', 'dist', 'build', 'target', '.venv', 'venv', '__pycache__', '.next', '.cache']);

function findBinaryOnPath(binary: string): boolean {
  if (!binary || /[\0\r\n]/.test(binary)) return false;
  if (binary.includes('/') || binary.includes('\\')) {
    try { return existsSync(binary) && statSync(binary).isFile(); } catch { return false; }
  }
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(process.platform === 'win32' ? ';' : ':')) {
    if (!dir) continue;
    const candidate = join(dir, binary);
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return true;
    } catch { /* ignore inaccessible dir */ }
  }
  return false;
}

function readLspRegistry(home: string): LspRegistryFile {
  const path = lspRegistryPath(home);
  if (!existsSync(path)) return { version: 1, servers: [] };
  if (lstatSync(path).isSymbolicLink()) throw new Error(`Refusing symlinked LSP registry: ${path}`);
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as LspRegistryFile;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.servers)) throw new Error('Invalid LSP registry file.');
  return parsed;
}

function writeLspRegistry(data: LspRegistryFile, home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(lspRegistryPath(home), `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

function canonicalServerHash(spec: {
  name: string;
  command: string;
  args: string[];
  extensions: string[];
  languageIds: Record<string, string>;
  rootMarkers: string[];
  env?: Record<string, string>;
  initializationOptions?: Record<string, unknown>;
}): string {
  return createHash('sha256').update(JSON.stringify({
    name: spec.name,
    command: spec.command,
    args: spec.args,
    extensions: [...spec.extensions].sort(),
    languageIds: Object.fromEntries(Object.entries(spec.languageIds).sort(([a], [b]) => a.localeCompare(b))),
    rootMarkers: [...spec.rootMarkers].sort(),
    env: spec.env ? Object.fromEntries(Object.entries(spec.env).sort(([a], [b]) => a.localeCompare(b))) : undefined,
    initializationOptions: spec.initializationOptions
  })).digest('hex');
}

export function registerLspServer(options: {
  name: string;
  command: string;
  args?: string[];
  extensions: string[];
  languageIds?: Record<string, string>;
  rootMarkers?: string[];
  env?: Record<string, string>;
  initializationOptions?: Record<string, unknown>;
  home?: string;
}): LspServerRecord {
  const home = options.home ?? dataHome();
  const name = options.name.trim().toLowerCase();
  if (!validServerName.test(name)) throw new Error(`Invalid LSP server name: ${options.name}`);
  const command = options.command.trim();
  if (!command || /[\0\r\n;|&`$<>]/.test(command)) throw new Error(`Invalid LSP command executable: ${options.command}`);
  const args = (options.args ?? []).map(a => {
    if (typeof a !== 'string' || /[\0\r\n]/.test(a)) throw new Error('Invalid LSP argument string.');
    return a;
  });
  const extensions = [...new Set(options.extensions.map(e => e.trim().toLowerCase()))].sort();
  if (!extensions.length || extensions.some(e => !validExtension.test(e))) {
    throw new Error('LSP server requires at least one valid file extension (e.g. ".ts", ".py").');
  }
  const languageIds: Record<string, string> = {};
  for (const ext of extensions) {
    const lang = options.languageIds?.[ext] ?? ext.slice(1);
    if (typeof lang !== 'string' || !/^[a-z0-9._+-]{1,32}$/i.test(lang)) throw new Error(`Invalid languageId for ${ext}`);
    languageIds[ext] = lang;
  }
  const rootMarkers = [...new Set((options.rootMarkers ?? []).map(m => m.trim()).filter(Boolean))].sort();
  if (options.env) {
    assertNoRawSecrets(options.env, `lsp.${name}.env`);
    for (const [k, v] of Object.entries(options.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || typeof v !== 'string') throw new Error(`Invalid LSP env entry: ${k}`);
    }
  }
  if (options.initializationOptions) assertNoRawSecrets(options.initializationOptions, `lsp.${name}.initializationOptions`);

  const sha256 = canonicalServerHash({
    name, command, args, extensions, languageIds, rootMarkers,
    ...(options.env ? { env: options.env } : {}),
    ...(options.initializationOptions ? { initializationOptions: options.initializationOptions } : {})
  });
  const registry = readLspRegistry(home);
  const existing = registry.servers.find(s => s.name === name);
  const stillApproved = Boolean(existing && existing.approved && existing.approvedSha256 === sha256);
  const record: LspServerRecord = {
    name,
    command,
    args,
    extensions,
    languageIds,
    rootMarkers,
    ...(options.env ? { env: options.env } : {}),
    ...(options.initializationOptions ? { initializationOptions: options.initializationOptions } : {}),
    sha256,
    approved: stillApproved,
    ...(stillApproved && existing?.approvedSha256 ? { approvedSha256: existing.approvedSha256 } : {}),
    ...(stillApproved && existing?.approvedAt ? { approvedAt: existing.approvedAt } : {}),
    registeredAt: new Date().toISOString()
  };
  const others = registry.servers.filter(s => s.name !== name);
  others.push(record);
  others.sort((a, b) => a.name.localeCompare(b.name));
  writeLspRegistry({ version: 1, servers: others }, home);
  return record;
}

export function registerLspPreset(presetName: string, home = dataHome()): LspServerRecord {
  const preset = LSP_PRESETS.find(p => p.name === presetName.trim().toLowerCase());
  if (!preset) throw new Error(`Unknown LSP preset: ${presetName}. Available: ${LSP_PRESETS.map(p => p.name).join(', ')}`);
  return registerLspServer({
    name: preset.name,
    command: preset.command,
    args: preset.args,
    extensions: preset.extensions,
    languageIds: preset.languageIds,
    rootMarkers: preset.rootMarkers,
    home
  });
}

export function approveLspServer(name: string, expectedSha256?: string, home = dataHome()): LspServerRecord {
  const registry = readLspRegistry(home);
  const record = registry.servers.find(s => s.name === name.trim().toLowerCase());
  if (!record) throw new Error(`Unknown LSP server: ${name}`);
  if (expectedSha256 && record.sha256 !== expectedSha256.trim()) {
    throw new Error(`LSP server digest mismatch for ${name}: expected ${expectedSha256}, actual ${record.sha256}`);
  }
  record.approved = true;
  record.approvedSha256 = record.sha256;
  record.approvedAt = new Date().toISOString();
  writeLspRegistry(registry, home);
  return record;
}

export function removeLspServer(name: string, home = dataHome()): boolean {
  const registry = readLspRegistry(home);
  const next = registry.servers.filter(s => s.name !== name.trim().toLowerCase());
  if (next.length === registry.servers.length) return false;
  writeLspRegistry({ version: 1, servers: next }, home);
  return true;
}

export function listLspServers(home = dataHome()): (LspServerRecord & { binaryAvailable: boolean })[] {
  return readLspRegistry(home).servers.map(server => ({
    ...server,
    binaryAvailable: findBinaryOnPath(server.command)
  }));
}

export function detectProjectLsp(projectPath = process.cwd(), home = dataHome()): {
  schemaVersion: 1;
  detectedLanguages: string[];
  recommendations: {
    preset: string;
    language: string;
    command: string;
    binaryInstalled: boolean;
    registered: boolean;
    approved: boolean;
    matchedBy: string[];
  }[];
  registeredServers: {
    name: string;
    command: string;
    extensions: string[];
    approved: boolean;
    binaryInstalled: boolean;
  }[];
} {
  const root = resolve(projectPath);
  const foundExtensions = new Set<string>();
  const foundMarkers = new Set<string>();

  if (existsSync(root) && lstatSync(root).isDirectory()) {
    const physicalRoot = realpathSync(root);
    let visited = 0;
    const scan = (dir: string, depth: number): void => {
      if (depth > 2 || visited >= 400) return;
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (visited >= 400) break;
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (ignoredScanDirs.has(entry.name) || entry.name.startsWith('.')) continue;
          visited++;
          scan(join(dir, entry.name), depth + 1);
        } else if (entry.isFile()) {
          visited++;
          if (depth === 0) foundMarkers.add(entry.name);
          const ext = extname(entry.name).toLowerCase();
          if (ext) foundExtensions.add(ext);
        }
      }
    };
    scan(physicalRoot, 0);
  }

  const registered = readLspRegistry(home).servers;
  const regMap = new Map(registered.map(s => [s.name, s]));
  const recommendations: {
    preset: string;
    language: string;
    command: string;
    binaryInstalled: boolean;
    registered: boolean;
    approved: boolean;
    matchedBy: string[];
  }[] = [];

  for (const preset of LSP_PRESETS) {
    const matchedBy: string[] = [];
    for (const marker of preset.rootMarkers) {
      if (foundMarkers.has(marker)) matchedBy.push(`marker:${marker}`);
    }
    for (const ext of preset.extensions) {
      if (foundExtensions.has(ext)) matchedBy.push(`ext:${ext}`);
    }
    if (!matchedBy.length) continue;
    const reg = regMap.get(preset.name);
    recommendations.push({
      preset: preset.name,
      language: preset.language,
      command: preset.command,
      binaryInstalled: findBinaryOnPath(preset.command),
      registered: Boolean(reg),
      approved: Boolean(reg && reg.approved && reg.approvedSha256 === reg.sha256),
      matchedBy: matchedBy.slice(0, 6)
    });
  }

  return {
    schemaVersion: 1,
    detectedLanguages: recommendations.map(r => r.language),
    recommendations,
    registeredServers: registered.map(s => ({
      name: s.name,
      command: s.command,
      extensions: s.extensions,
      approved: Boolean(s.approved && s.approvedSha256 === s.sha256),
      binaryInstalled: findBinaryOnPath(s.command)
    }))
  };
}

// OpenCode V1 expands native substitutions over the entire config text,
// including JSON keys, before parsing. Never turn reviewed package data into
// a local file read. Exact environment references remain limited to the
// existing declared env map; arbitrary initialization is inert JSON only.
function assertOpenCodeLspSubstitutions(value: unknown, allowEnvironment = false): void {
  if (typeof value === 'string') {
    if (value.includes('{file:')) throw new Error('OpenCode LSP file substitutions are not supported.');
    if (value.includes('{env:') || value.includes('${')) {
      if (!allowEnvironment || !/^(?:\{env:[A-Za-z_][A-Za-z0-9_]*\}|\$\{[A-Za-z_][A-Za-z0-9_]*\})$/.test(value)) {
        throw new Error('OpenCode LSP substitutions require an exact declared environment reference.');
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertOpenCodeLspSubstitutions(item, allowEnvironment);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      assertOpenCodeLspSubstitutions(key);
      assertOpenCodeLspSubstitutions(item, allowEnvironment);
    }
  }
}

/**
 * Validates and merges incoming LSP server definitions (`lspServers` or `servers` or top-level map)
 * into a harness's native LSP configuration object while preserving unrelated entries and rejecting raw secrets.
 */
export function mergeNativeLspConfig(
  harness: string,
  existing: Record<string, unknown>,
  packageConfig: Record<string, unknown>
): Record<string, unknown> {
  assertNoRawSecrets(packageConfig, `${harness}.lsp`);
  if (harness === 'opencode') {
    // Refuse ambiguous native/portable aliases, including an explicit native
    // false alongside a portable server map. Do not select by nullish precedence.
    const containers = ['lspServers', 'servers', 'lsp'].filter(key => Object.hasOwn(packageConfig, key));
    if (containers.length > 1) throw new Error('Ambiguous OpenCode LSP package containers.');
    if (containers.length === 1 && (!packageConfig[containers[0]!] || typeof packageConfig[containers[0]!] !== 'object' || Array.isArray(packageConfig[containers[0]!]))) {
      throw new Error('OpenCode LSP package container is disabled or malformed.');
    }
    // Inspect even fields not projected by the portable adapter; exact env
    // syntax is checked here, and restricted to declared env values below.
    assertOpenCodeLspSubstitutions(packageConfig, true);
  }
  const rawIncoming = (packageConfig.lspServers ?? packageConfig.servers ?? packageConfig.lsp ?? packageConfig) as unknown;
  if (!rawIncoming || typeof rawIncoming !== 'object' || Array.isArray(rawIncoming)) {
    throw new Error('LSP package must define an object of language servers (`lspServers`, `servers`, or top-level server map).');
  }
  const incomingEntries = Object.entries(rawIncoming as Record<string, unknown>);
  if (!incomingEntries.length) throw new Error('LSP package contains no language server entries.');

  const normalizedEntries: [string, {
    command: string;
    args: string[];
    extensions: string[];
    extensionToLanguage: Record<string, string>;
    env?: Record<string, string>;
    initialization?: Record<string, unknown>;
  }][] = [];

  for (const [name, raw] of incomingEntries) {
    if (!validServerName.test(name)) throw new Error(`Invalid LSP server name: ${name}`);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`Invalid LSP server entry: ${name}`);
    const row = raw as Record<string, unknown>;
    if (harness === 'opencode') {
      for (const [key, value] of Object.entries(row)) {
        if (key === 'env' && value && typeof value === 'object' && !Array.isArray(value)) {
          for (const [envKey, envValue] of Object.entries(value)) {
            assertOpenCodeLspSubstitutions(envKey);
            assertOpenCodeLspSubstitutions(envValue, true);
          }
        } else {
          assertOpenCodeLspSubstitutions(value);
        }
      }
    }
    if (harness === 'opencode' && row.disabled !== undefined && row.disabled !== false) {
      throw new Error(`OpenCode LSP activation cannot enable a disabled or malformed package server: ${name}.`);
    }
    let initialization: Record<string, unknown> | undefined;
    if (harness === 'opencode' && (Object.hasOwn(row, 'initialization') || Object.hasOwn(row, 'initializationOptions'))) {
      if (Object.hasOwn(row, 'initialization') && Object.hasOwn(row, 'initializationOptions')) throw new Error(`Ambiguous LSP initialization for ${name}.`);
      const value = Object.hasOwn(row, 'initialization') ? row.initialization : row.initializationOptions;
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid LSP initialization for ${name}.`);
      initialization = value as Record<string, unknown>;
    }
    let command: string;
    let args: string[];
    if (Array.isArray(row.command)) {
      if (!row.command.length || row.command.some(c => typeof c !== 'string' || !c.trim())) {
        throw new Error(`Invalid LSP command array for ${name}.`);
      }
      command = row.command[0] as string;
      args = row.command.slice(1) as string[];
    } else if (typeof row.command === 'string' && row.command.trim()) {
      command = row.command.trim();
      args = Array.isArray(row.args) ? row.args.map(a => {
        if (typeof a !== 'string') throw new Error(`LSP args must be strings for ${name}.`);
        return a;
      }) : [];
    } else {
      throw new Error(`LSP server "${name}" requires a command.`);
    }
    if (/[\0\r\n;|&`$<>]/.test(command)) throw new Error(`Unsafe LSP command executable for ${name}.`);

    const extMap: Record<string, string> = {};
    if (row.extensionToLanguage && typeof row.extensionToLanguage === 'object' && !Array.isArray(row.extensionToLanguage)) {
      for (const [ext, lang] of Object.entries(row.extensionToLanguage as Record<string, unknown>)) {
        if (!validExtension.test(ext) || typeof lang !== 'string') throw new Error(`Invalid extensionToLanguage entry in ${name}.`);
        extMap[ext.toLowerCase()] = lang;
      }
    }
    if (row.languageIds && typeof row.languageIds === 'object' && !Array.isArray(row.languageIds)) {
      for (const [ext, lang] of Object.entries(row.languageIds as Record<string, unknown>)) {
        if (!validExtension.test(ext) || typeof lang !== 'string') throw new Error(`Invalid languageIds entry in ${name}.`);
        extMap[ext.toLowerCase()] = lang;
      }
    }
    const extensions = Array.isArray(row.extensions)
      ? [...new Set(row.extensions.map(e => {
        if (typeof e !== 'string' || !validExtension.test(e)) throw new Error(`Invalid extension in LSP server ${name}.`);
        return e.toLowerCase();
      }))]
      : Object.keys(extMap);
    if (!extensions.length) throw new Error(`LSP server "${name}" must declare extensions or extensionToLanguage.`);
    for (const ext of extensions) {
      if (!extMap[ext]) extMap[ext] = ext.slice(1);
    }

    let env: Record<string, string> | undefined;
    if (row.env !== undefined) {
      if (!row.env || typeof row.env !== 'object' || Array.isArray(row.env)) throw new Error(`Invalid LSP env for ${name}.`);
      env = {};
      for (const [k, v] of Object.entries(row.env as Record<string, unknown>)) {
        if (typeof v !== 'string') throw new Error(`LSP env values must be strings for ${name}.`);
        env[k] = v;
      }
    }
    normalizedEntries.push([name, { command, args, extensions, extensionToLanguage: extMap, ...(env ? { env } : {}), ...(initialization ? { initialization } : {}) }]);
  }

  const next: Record<string, unknown> = { ...existing };
  if (harness === 'claude') {
    for (const [name, spec] of normalizedEntries) {
      const entry = {
        command: spec.command,
        ...(spec.args.length ? { args: spec.args } : {}),
        extensionToLanguage: spec.extensionToLanguage,
        ...(spec.env ? { env: spec.env } : {})
      };
      if (Object.hasOwn(next, name) && JSON.stringify(next[name]) !== JSON.stringify(entry)) {
        throw new Error(`LSP server already exists in claude config: ${name}`);
      }
      next[name] = entry;
    }
    return next;
  }

  if (harness === 'opencode') {
    if (next.lsp === false) throw new Error('OpenCode LSP is explicitly disabled; enable it in the native configuration before activating a server.');
    if (Object.hasOwn(next, 'lsp') && next.lsp !== true && (!next.lsp || typeof next.lsp !== 'object' || Array.isArray(next.lsp))) {
      throw new Error('OpenCode LSP configuration is malformed; no server was activated.');
    }
    const existingLsp = next.lsp && typeof next.lsp === 'object' ? { ...(next.lsp as Record<string, unknown>) } : {};
    for (const [name, spec] of normalizedEntries) {
      const openCodeEnv = spec.env
        ? Object.fromEntries(Object.entries(spec.env).map(([k, v]) => [k, v.replace(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/, '{env:$1}')]))
        : undefined;
      const entry = {
        command: [spec.command, ...spec.args],
        extensions: spec.extensions,
        ...(openCodeEnv ? { env: openCodeEnv } : {}),
        ...(spec.initialization ? { initialization: spec.initialization } : {})
      };
      if (Object.hasOwn(existingLsp, name) && JSON.stringify(existingLsp[name]) !== JSON.stringify(entry)) {
        throw new Error(`LSP server already exists in opencode config: ${name}`);
      }
      existingLsp[name] = entry;
    }
    next.lsp = existingLsp;
    return next;
  }

  // Standard lspServers container (Antigravity, Gemini, Codex, Cursor, Pi, Goose)
  const existingServers = (next.lspServers && typeof next.lspServers === 'object' && !Array.isArray(next.lspServers))
    ? { ...(next.lspServers as Record<string, unknown>) }
    : {};
  for (const [name, spec] of normalizedEntries) {
    const entry = {
      command: spec.command,
      args: spec.args,
      extensions: spec.extensions,
      extensionToLanguage: spec.extensionToLanguage,
      ...(spec.env ? { env: spec.env } : {})
    };
    if (Object.hasOwn(existingServers, name) && JSON.stringify(existingServers[name]) !== JSON.stringify(entry)) {
      throw new Error(`LSP server already exists in ${harness} config: ${name}`);
    }
    existingServers[name] = entry;
  }
  next.lspServers = existingServers;
  return next;
}

function encodeLspMessage(payload: Record<string, unknown>): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii');
  return Buffer.concat([header, body]);
}

function resolveSafeLspEnv(declaredEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'NODE_ENV']) {
    if (process.env[key] !== undefined) out[key] = process.env[key];
  }
  if (declaredEnv) {
    for (const [k, rawVal] of Object.entries(declaredEnv)) {
      const ref = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(rawVal) ?? /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(rawVal);
      if (ref?.[1]) {
        if (process.env[ref[1]] !== undefined) out[k] = process.env[ref[1]];
      } else {
        out[k] = rawVal;
      }
    }
  }
  return out;
}

function summarizeLspResult(operation: LspOperation, raw: unknown, projectRoot: string): unknown {
  const scrubUri = (uri: unknown): string | undefined => {
    if (typeof uri !== 'string') return undefined;
    if (uri.startsWith('file://')) {
      try {
        const fsPath = fileURLToPath(uri);
        const nativeRelative = relative(projectRoot, fsPath);
        if (!isAbsolute(nativeRelative) && nativeRelative !== '..' && !nativeRelative.startsWith('..' + sep)) {
          return nativeRelative.split(sep).join('/');
        }
      } catch { /* fall through */ }
    }
    return redactSecretsInText(uri);
  };

  if (operation === 'symbols' && Array.isArray(raw)) {
    const flatten = (items: unknown[], acc: Record<string, unknown>[]): void => {
      for (const item of items) {
        if (acc.length >= 100 || !item || typeof item !== 'object') break;
        const row = item as Record<string, unknown>;
        const range = (row.selectionRange ?? row.range ?? (row.location as Record<string, unknown> | undefined)?.range) as { start?: { line?: number; character?: number } } | undefined;
        acc.push({
          name: typeof row.name === 'string' ? redactSecretsInText(row.name.slice(0, 120)) : 'unknown',
          kind: typeof row.kind === 'number' ? row.kind : undefined,
          line: range?.start?.line ?? null,
          character: range?.start?.character ?? null
        });
        if (Array.isArray(row.children)) flatten(row.children, acc);
      }
    };
    const flat: Record<string, unknown>[] = [];
    flatten(raw, flat);
    return flat;
  }

  if (operation === 'hover' && raw && typeof raw === 'object') {
    const row = raw as Record<string, unknown>;
    const contents = row.contents;
    let text = '';
    if (typeof contents === 'string') text = contents;
    else if (Array.isArray(contents)) text = contents.map(c => typeof c === 'string' ? c : typeof (c as { value?: unknown })?.value === 'string' ? (c as { value: string }).value : '').filter(Boolean).join('\n');
    else if (contents && typeof contents === 'object' && typeof (contents as { value?: unknown }).value === 'string') text = (contents as { value: string }).value;
    return { text: redactSecretsInText(text.slice(0, 4000)) };
  }

  if ((operation === 'definition' || operation === 'references')) {
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    return list.slice(0, 50).map(item => {
      const row = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      const uri = row.uri ?? row.targetUri;
      const range = (row.range ?? row.targetSelectionRange ?? row.targetRange) as { start?: { line?: number; character?: number } } | undefined;
      return {
        file: scrubUri(uri) ?? 'unknown',
        line: range?.start?.line ?? null,
        character: range?.start?.character ?? null
      };
    });
  }

  if (operation === 'code_actions' && Array.isArray(raw)) {
    return raw.slice(0, 30).map(item => {
      const row = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      return {
        title: typeof row.title === 'string' ? redactSecretsInText(row.title.slice(0, 160)) : 'action',
        kind: typeof row.kind === 'string' ? row.kind.slice(0, 64) : undefined,
        isPreferred: Boolean(row.isPreferred),
        hasEdit: Boolean(row.edit),
        hasCommand: Boolean(row.command)
      };
    });
  }

  if (operation === 'prepare_rename' && raw && typeof raw === 'object') {
    const row = raw as Record<string, unknown>;
    const range = (row.range ?? row) as { start?: { line?: number; character?: number }; end?: { line?: number; character?: number } };
    return {
      placeholder: typeof row.placeholder === 'string' ? row.placeholder.slice(0, 120) : undefined,
      range: range.start ? { start: range.start, end: range.end } : null
    };
  }

  if (operation === 'diagnostics' && Array.isArray(raw)) {
    return raw.slice(0, 100).map(item => {
      const row = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      const range = row.range as { start?: { line?: number; character?: number } } | undefined;
      return {
        severity: row.severity ?? null,
        code: row.code ?? null,
        source: typeof row.source === 'string' ? row.source.slice(0, 48) : undefined,
        line: range?.start?.line ?? null,
        character: range?.start?.character ?? null,
        message: typeof row.message === 'string' ? redactSecretsInText(row.message.slice(0, 400)) : ''
      };
    });
  }

  if (operation === 'workspace_symbols' && Array.isArray(raw)) {
    return raw.slice(0, 100).map(item => {
      const row = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      const loc = (row.location && typeof row.location === 'object' ? row.location : {}) as Record<string, unknown>;
      const range = loc.range as { start?: { line?: number; character?: number } } | undefined;
      return {
        name: typeof row.name === 'string' ? redactSecretsInText(row.name.slice(0, 120)) : 'unknown',
        kind: typeof row.kind === 'number' ? row.kind : undefined,
        containerName: typeof row.containerName === 'string' ? redactSecretsInText(row.containerName.slice(0, 80)) : undefined,
        file: scrubUri(loc.uri) ?? 'unknown',
        line: range?.start?.line ?? null,
        character: range?.start?.character ?? null
      };
    });
  }

  return raw ?? null;
}

type LspDiagnosticFreshness='versioned-push'|'unversioned-push'|'pull-current'|'unavailable';
type WarmLspSession = {
  key: string;
  poolOwner?: string;
  serverName: string;
  sha256: string;
  projectRoot: string;
  child: ChildProcessWithoutNullStreams;
  nextId: number;
  closed: boolean;
  openVersions: Map<string, number>;
  openHashes: Map<string,string>;
  diagnosticsByUri: Map<string, unknown[]>;
  diagnosticFreshnessByUri:Map<string,Exclude<LspDiagnosticFreshness,'unavailable'>>;
  diagnosticPullSupported:boolean;
  diagnosticWaiters: Map<string, () => void>;
  sendNotification: (method: string, params: Record<string, unknown>) => void;
  sendRequest: (method: string, params: Record<string, unknown>, reqTimeoutMs: number) => Promise<unknown>;
  close: () => Promise<void>;
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  reusedCount: number;
};

const warmLspPool = new Map<string, WarmLspSession>();
const startingLspSessions=new Map<string,{poolOwner?:string;promise:Promise<WarmLspSession>}>();
// Closing sessions must remain observable until the owned child and its
// stdio have actually closed; removing a pool entry is not a process receipt.
const retiringLspSessions = new Set<WarmLspSession>();
function removeExactLspSession(session: WarmLspSession): void {
  if (warmLspPool.get(session.key) === session) warmLspPool.delete(session.key);
}

export function lspPoolStats(poolOwner?:string): { activeSessions: number; retiringSessions: number; sessions: { server: string; reusedCount: number; lastUsedAt: string }[] } {
  const owned=(session:WarmLspSession)=>poolOwner===undefined||session.poolOwner===poolOwner;
  const active=[...warmLspPool.values()].filter(owned);
  return {
    activeSessions: active.length,
    retiringSessions: [...retiringLspSessions].filter(owned).length,
    sessions: active.map(s => ({
      server: s.serverName,
      reusedCount: s.reusedCount,
      lastUsedAt: new Date(s.lastUsedAt).toISOString()
    }))
  };
}

export async function closeLspPool(poolOwner?:string): Promise<number> {
  // Transport shutdown stops new admissions before waiting here. Retained
  // starting sessions must reach their initialization/retirement outcome.
  const starting=[...startingLspSessions.values()].filter(row=>poolOwner===undefined||row.poolOwner===poolOwner);
  const sessions = new Map<WarmLspSession,Promise<void>>();
  const retirePublished=():void=>{
    for(const session of new Set([...warmLspPool.values(),...retiringLspSessions])){
      if((poolOwner===undefined||session.poolOwner===poolOwner)&&!sessions.has(session)){
        const retirement=session.close();
        // Keep the rejection observed while admitted starts reach their outcome.
        void retirement.catch(()=>{});
        sessions.set(session,retirement);
      }
    }
  };
  // Remove already-published entries from admission synchronously, before
  // yielding to any other request. Then account for admitted starts as well.
  retirePublished();
  if(starting.length){await Promise.allSettled(starting.map(row=>row.promise));retirePublished();}
  const completed = await Promise.allSettled(sessions.values());
  if (completed.some(result => result.status === 'rejected')) {
    throw new Error('One or more owned LSP sessions did not retire; cleanup is not complete.');
  }
  return sessions.size;
}

async function createLspSession(
  server: LspServerRecord,
  physicalProject: string,
  timeoutMs: number,
  poolKey:string,
  poolOwner?:string
): Promise<WarmLspSession> {
  const rootUri = pathToFileURL(physicalProject).href;
  const child = spawn(server.command, server.args, {
    cwd: physicalProject,
    env: resolveSafeLspEnv(server.env),
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false
  });
  let buffer = Buffer.alloc(0);
  const pending = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>();
  const diagnosticsByUri = new Map<string, unknown[]>();
  const diagnosticFreshnessByUri=new Map<string,Exclude<LspDiagnosticFreshness,'unavailable'>>();
  const diagnosticWaiters = new Map<string, () => void>();
  const openVersions = new Map<string, number>();
  let childClosed = false;
  let closeReceipt: Promise<void> | undefined;
  let resolveClose!: () => void;
  const observedClose = new Promise<void>(resolve => { resolveClose = resolve; });
  child.once('close', () => {
    childClosed = true;
    resolveClose();
  });
  // A signalled ChildProcess.killed flag is not an exit or stdio close.
  const awaitClose = (ms: number): Promise<boolean> => {
    if (childClosed) return Promise.resolve(true);
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), ms);
      void observedClose.then(() => { clearTimeout(timer); resolve(true); });
    });
  };
  const ownedChildRunning = () => child.pid !== undefined && child.exitCode === null && child.signalCode === null && !childClosed;

  const session: WarmLspSession = {
    key: poolKey,
    ...(poolOwner===undefined?{}:{poolOwner}),
    serverName: server.name,
    sha256: server.sha256,
    projectRoot: physicalProject,
    child,
    nextId: 1,
    closed: false,
    openVersions,
    openHashes:new Map(),
    diagnosticsByUri,
    diagnosticFreshnessByUri,
    diagnosticPullSupported:false,
    diagnosticWaiters,
    lastUsedAt: Date.now(),
    reusedCount: 0,
    sendNotification: (method, params) => {
      if (session.closed || !child.stdin.writable) return;
      child.stdin.write(encodeLspMessage({ jsonrpc: '2.0', method, params }));
    },
    sendRequest: (method, params, reqTimeoutMs) => {
      if (session.closed || !child.stdin.writable) return Promise.reject(new Error(`LSP server "${server.name}" is not running.`));
      const id = session.nextId++;
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          if (pending.delete(id)) rej(new Error(`LSP request "${method}" timed out after ${reqTimeoutMs}ms.`));
        }, reqTimeoutMs);
        pending.set(id, {
          resolve: val => { clearTimeout(timer); res(val); },
          reject: err => { clearTimeout(timer); rej(err); }
        });
        child.stdin.write(encodeLspMessage({ jsonrpc: '2.0', id, method, params }));
      });
    },
    close: () => {
      if (closeReceipt) return closeReceipt;
      if (session.idleTimer) clearTimeout(session.idleTimer);
      removeExactLspSession(session);
      if (!childClosed) retiringLspSessions.add(session);
      closeReceipt = (async () => {
        if (!session.closed) {
          try { await session.sendRequest('shutdown', {}, 400); } catch { /* proceed to bounded retirement */ }
          session.sendNotification('exit', {});
        }
        session.closed = true;
        failAll(new Error('LSP session is retiring.'));
        try { child.stdin.end(); } catch { /* already closed */ }
        if (await awaitClose(250)) return;
        if (ownedChildRunning()) {
          try { child.kill('SIGTERM'); } catch { /* require actual close below */ }
        }
        if (await awaitClose(500)) return;
        if (ownedChildRunning()) {
          try { child.kill('SIGKILL'); } catch { /* require actual close below */ }
        }
        if (!(await awaitClose(1000))) throw new Error('Owned LSP child and stdio did not close after bounded retirement.');
      })();
      return closeReceipt;
    }
  };

  const failAll = (error: Error): void => {
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  };

  child.on('error', err => { session.closed = true; removeExactLspSession(session); if (!childClosed) retiringLspSessions.add(session); failAll(err); });
  child.on('exit', code => {
    session.closed = true;
    removeExactLspSession(session);
    if (!childClosed) retiringLspSessions.add(session);
    if (pending.size > 0) failAll(new Error(`LSP server "${server.name}" exited early (code ${code ?? 'null'}).`));
  });
  child.once('close', () => {
    session.closed = true;
    removeExactLspSession(session);
    retiringLspSessions.delete(session);
    if (session.idleTimer) clearTimeout(session.idleTimer);
    failAll(new Error('LSP child and stdio closed.'));
  });
  child.stdin.on('error', err => failAll(err));
  // Server stderr may be unbounded or sensitive; drain without recording it.
  child.stderr.resume();

  child.stdout.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.byteLength > 0) {
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) break;
      const headerStr = buffer.subarray(0, headerEnd).toString('ascii');
      const lenMatch = /Content-Length:\s*(\d+)/i.exec(headerStr);
      if (!lenMatch) { buffer = buffer.subarray(headerEnd + 4); continue; }
      const contentLen = Number.parseInt(lenMatch[1]!, 10);
      if (contentLen > 4 * 1024 * 1024) { failAll(new Error('LSP message exceeded 4 MiB safety ceiling.')); return; }
      const total = headerEnd + 4 + contentLen;
      if (buffer.byteLength < total) break;
      const jsonText = buffer.subarray(headerEnd + 4, total).toString('utf8');
      buffer = buffer.subarray(total);
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(jsonText) as Record<string, unknown>; } catch { continue; }
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const waiter = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) {
          const errObj = msg.error as { message?: string; code?: number };
          waiter.reject(new Error(`LSP error (${errObj.code ?? 'unknown'}): ${errObj.message ?? 'request failed'}`));
        } else {
          waiter.resolve(msg.result);
        }
      } else if (msg.method === 'textDocument/publishDiagnostics' && msg.params && typeof msg.params === 'object') {
        const params = msg.params as { uri?: string; version?: number; diagnostics?: unknown[] };
        if (Array.isArray(params.diagnostics) && typeof params.uri === 'string') {
          const currentVersion=openVersions.get(params.uri);
          // A pushed publication for another buffer revision must never replace
          // diagnostics for the current open document. Once the document has
          // changed, unversioned pushes cannot be tied to the active snapshot.
          if(currentVersion!==undefined&&(typeof params.version==='number'?params.version!==currentVersion:currentVersion>1))continue;
          diagnosticsByUri.set(params.uri, [...params.diagnostics]);
          diagnosticFreshnessByUri.set(params.uri,typeof params.version==='number'?'versioned-push':'unversioned-push');
          const w = diagnosticWaiters.get(params.uri);
          if (w) { diagnosticWaiters.delete(params.uri); w(); }
        }
      }
    }
  });

  try {
    const initialized=await session.sendRequest('initialize', {
      processId: process.pid,
      rootUri,
      capabilities: {
        workspace: { symbol: {} },
        textDocument: {
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          hover: { contentFormat: ['markdown', 'plaintext'] },
          definition: { linkSupport: true },
          references: {},
          diagnostic: {}
        }
      },
      ...(server.initializationOptions ? { initializationOptions: server.initializationOptions } : {})
    }, timeoutMs);
    const capabilities=initialized&&typeof initialized==='object'&&!Array.isArray(initialized)?(initialized as {capabilities?:unknown}).capabilities:undefined;
    session.diagnosticPullSupported=Boolean(capabilities&&typeof capabilities==='object'&&!Array.isArray(capabilities)&&Object.hasOwn(capabilities,'diagnosticProvider')&&(capabilities as Record<string,unknown>).diagnosticProvider);
    session.sendNotification('initialized', {});
  } catch (err) {
    await session.close();
    throw err;
  }
  return session;
}

/**
 * Runs a bounded Content-Length framed JSON-RPC 2.0 LSP query against an explicitly registered and
 * approved language server. Supports one-shot isolation (default) or warm idle-reaped pooling (`persistent: true`).
 */
export async function queryLspServer(options: {
  serverName?: string;
  projectPath: string;
  filePath?: string;
  operation: LspOperation;
  query?: string;
  line?: number;
  character?: number;
  timeoutMs?: number;
  persistent?: boolean;
  idleTimeoutMs?: number;
  poolOwner?:string;
  home?: string;
}): Promise<{
  ok: boolean;
  server: string;
  operation: LspOperation;
  file: string | null;
  warmReused: boolean;
  result: unknown;
  diagnosticsCount?: number;
  diagnosticsFreshness?:LspDiagnosticFreshness;
}> {
  const home = options.home ?? dataHome();
  const physicalProject = realpathSync(resolve(options.projectPath));
  let physicalFile: string | undefined;
  let ext = '';
  let relFile: string | null = null;
  let fileUri = '';

  if (options.operation !== 'workspace_symbols') {
    if (!options.filePath) throw new Error(`LSP operation "${options.operation}" requires filePath.`);
    const candidateFile = resolve(physicalProject, options.filePath);
    if (!existsSync(candidateFile)) throw new Error(`Target file does not exist: ${options.filePath}`);
    physicalFile = realpathSync(candidateFile);
    if (physicalFile !== physicalProject && !physicalFile.startsWith(`${physicalProject}${sep}`)) {
      throw new Error('LSP query refused: target file escapes the project root.');
    }
    const stat = statSync(physicalFile);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) {
      throw new Error('LSP query requires a regular file under 2 MiB.');
    }
    ext = extname(physicalFile).toLowerCase();
    relFile = relative(physicalProject, physicalFile).split(sep).join('/');
    fileUri = pathToFileURL(physicalFile).href;
  }

  const servers = readLspRegistry(home).servers;
  const server = options.serverName
    ? servers.find(s => s.name === options.serverName!.trim().toLowerCase())
    : ext
      ? servers.find(s => s.approved && s.approvedSha256 === s.sha256 && s.extensions.includes(ext))
      : servers.find(s => s.approved && s.approvedSha256 === s.sha256);

  if (!server) {
    throw new Error(options.serverName
      ? `LSP server "${options.serverName}" is not registered.`
      : `No approved LSP server is registered for extension "${ext || '(workspace)'}".`);
  }
  if (!server.approved || server.approvedSha256 !== server.sha256) {
    throw new Error(`LSP server "${server.name}" requires explicit approval before execution (digest ${server.sha256}).`);
  }
  if (!findBinaryOnPath(server.command)) {
    throw new Error(`LSP server executable "${server.command}" was not found on PATH.`);
  }

  const timeoutMs = Math.max(500, Math.min(20_000, options.timeoutMs ?? 8000));
  const deadline = Date.now() + timeoutMs;
  const remaining = (): number => Math.max(200, deadline - Date.now());
  // Same approved server bytes do not confer shared process ownership.
  const poolKey=JSON.stringify([options.poolOwner??null,resolve(home),server.name,server.sha256,physicalProject]);
  let session: WarmLspSession | undefined;
  let warmReused = false;

  if (options.persistent) {
    const existing = warmLspPool.get(poolKey);
    if (existing && !existing.closed) {
      session = existing;
      session.reusedCount++;
      warmReused = true;
    } else {
      const starting=startingLspSessions.get(poolKey);
      if(starting){session=await starting.promise;session.reusedCount++;warmReused=true;}
      else{
        const promise=createLspSession(server,physicalProject,remaining(),poolKey,options.poolOwner).then(created=>{
          if(created.closed)throw new Error('LSP session closed during initialization.');
          warmLspPool.set(poolKey,created);return created;
        });
        const entry={...(options.poolOwner===undefined?{}:{poolOwner:options.poolOwner}),promise};
        startingLspSessions.set(poolKey,entry);
        try{session=await promise;}finally{if(startingLspSessions.get(poolKey)===entry)startingLspSessions.delete(poolKey);}
      }
    }
  } else {
    session = await createLspSession(server,physicalProject,remaining(),poolKey,options.poolOwner);
  }

  try {
    if (physicalFile) {
      const languageId = server.languageIds[ext] ?? (ext ? ext.slice(1) : 'plaintext');
      const fileText = readFileSync(physicalFile, 'utf8');
      const fileHash=createHash('sha256').update(fileText).digest('hex');
      const prevVersion = session.openVersions.get(fileUri) ?? 0;
      if (prevVersion === 0) {
        session.openVersions.set(fileUri, 1);
        session.openHashes.set(fileUri,fileHash);
        session.sendNotification('textDocument/didOpen', {
          textDocument: { uri: fileUri, languageId, version: 1, text: fileText }
        });
      } else if(session.openHashes.get(fileUri)!==fileHash) {
        const nextVer = prevVersion + 1;
        session.diagnosticsByUri.delete(fileUri);
        session.diagnosticFreshnessByUri.delete(fileUri);
        session.openVersions.set(fileUri, nextVer);
        session.openHashes.set(fileUri,fileHash);
        session.sendNotification('textDocument/didChange', {
          textDocument: { uri: fileUri, version: nextVer },
          contentChanges: [{ text: fileText }]
        });
      }
    }

    const position = { line: Math.max(0, options.line ?? 0), character: Math.max(0, options.character ?? 0) };
    // A diagnostics result belongs to the exact open-document snapshot present
    // when this request starts. A later didChange must never make an older
    // in-flight result look current.
    const diagnosticVersionAtRequest=session.openVersions.get(fileUri);
    const diagnosticHashAtRequest=session.openHashes.get(fileUri);
    const diagnosticSnapshotStillCurrent=()=>session.openVersions.get(fileUri)===diagnosticVersionAtRequest&&session.openHashes.get(fileUri)===diagnosticHashAtRequest;
    let rawResult: unknown;
    let diagnosticsFreshness:LspDiagnosticFreshness='unavailable';

    if (options.operation === 'workspace_symbols') {
      rawResult = await session.sendRequest('workspace/symbol', { query: (options.query ?? '').slice(0, 120) }, remaining());
    } else if (options.operation === 'symbols') {
      rawResult = await session.sendRequest('textDocument/documentSymbol', { textDocument: { uri: fileUri } }, remaining());
    } else if (options.operation === 'hover') {
      rawResult = await session.sendRequest('textDocument/hover', { textDocument: { uri: fileUri }, position }, remaining());
    } else if (options.operation === 'definition') {
      rawResult = await session.sendRequest('textDocument/definition', { textDocument: { uri: fileUri }, position }, remaining());
    } else if (options.operation === 'references') {
      rawResult = await session.sendRequest('textDocument/references', { textDocument: { uri: fileUri }, position, context: { includeDeclaration: true } }, remaining());
    } else if (options.operation === 'code_actions') {
      const range = { start: position, end: position };
      const cachedDiags = session.diagnosticsByUri.get(fileUri) ?? [];
      rawResult = await session.sendRequest('textDocument/codeAction', { textDocument: { uri: fileUri }, range, context: { diagnostics: cachedDiags } }, remaining());
    } else if (options.operation === 'prepare_rename') {
      rawResult = await session.sendRequest('textDocument/prepareRename', { textDocument: { uri: fileUri }, position }, remaining());
    } else {
      // Instant return when warm session already received cached publishDiagnostics push notifications!
      if (warmReused && session.diagnosticsByUri.has(fileUri)) {
        rawResult = session.diagnosticsByUri.get(fileUri) ?? [];
        diagnosticsFreshness=session.diagnosticFreshnessByUri.get(fileUri)??'unavailable';
      } else if(!session.diagnosticPullSupported) {
        if(!session.diagnosticsByUri.has(fileUri)) {
          await new Promise<void>(res=>{
            const t=setTimeout(()=>{session!.diagnosticWaiters.delete(fileUri);res();},Math.min(800,remaining()));
            session!.diagnosticWaiters.set(fileUri,()=>{clearTimeout(t);res();});
          });
        }
        if(diagnosticSnapshotStillCurrent()) {
          rawResult=session.diagnosticsByUri.get(fileUri)??[];
          diagnosticsFreshness=session.diagnosticFreshnessByUri.get(fileUri)??'unavailable';
        } else rawResult=[];
      } else {
        try {
          const pull = await session.sendRequest('textDocument/diagnostic', { textDocument: { uri: fileUri } }, Math.min(2000, remaining())) as { items?: unknown[] } | null;
          if(!diagnosticSnapshotStillCurrent()) {
            rawResult=[];
          } else if (pull && Array.isArray(pull.items)) {
            session.diagnosticsByUri.set(fileUri, pull.items);
            session.diagnosticFreshnessByUri.set(fileUri,'pull-current');
            diagnosticsFreshness='pull-current';
            rawResult = pull.items;
          } else {
            rawResult = session.diagnosticsByUri.get(fileUri) ?? [];
            diagnosticsFreshness=session.diagnosticFreshnessByUri.get(fileUri)??'unavailable';
          }
        } catch {
          if (!session.diagnosticsByUri.has(fileUri)) {
            await new Promise<void>(res => {
              const t = setTimeout(() => { session!.diagnosticWaiters.delete(fileUri); res(); }, Math.min(800, remaining()));
              session!.diagnosticWaiters.set(fileUri, () => { clearTimeout(t); res(); });
            });
          }
          if(diagnosticSnapshotStillCurrent()) {
            rawResult = session.diagnosticsByUri.get(fileUri) ?? [];
            diagnosticsFreshness=session.diagnosticFreshnessByUri.get(fileUri)??'unavailable';
          } else rawResult=[];
        }
      }
    }

    session.lastUsedAt = Date.now();
    if (options.persistent) {
      if (session.idleTimer) clearTimeout(session.idleTimer);
      const idleMs = Math.max(1000, Math.min(600_000, options.idleTimeoutMs ?? 120_000));
      session.idleTimer = setTimeout(() => {
        // A failed retirement remains in retiringLspSessions for explicit
        // closeLspPool to report; do not cause an unhandled timer rejection.
        void session!.close().catch(() => {});
      }, idleMs);
      session.idleTimer.unref();
    }

    const summarized = summarizeLspResult(options.operation, rawResult, physicalProject);
    return {
      ok: true,
      server: server.name,
      operation: options.operation,
      file: relFile,
      warmReused,
      result: summarized,
      ...(options.operation === 'diagnostics' && Array.isArray(summarized) ? { diagnosticsCount: summarized.length, diagnosticsFreshness } : {})
    };
  } catch (err) {
    if (options.persistent) await session.close();
    throw err;
  } finally {
    if (!options.persistent) await session.close();
  }
}
