import { parse as parseYaml, parseDocument, isMap, isScalar, stringify as stringifyYaml } from 'yaml';
import { parseGeminiCommand } from './gemini_command.js';
import { parsePiPrompt } from './pi_prompt.js';
import { parseAntigravityRule } from './antigravity_rule.js';
import { createHash } from 'node:crypto';
import type { CapabilityKind, CapabilityRecord } from './types.js';
import { parseGeminiSubagent } from './gemini_subagent.js';
import { parseClaudeWorkflow } from './claude_workflow.js';
import { parseGooseRecipe } from './goose_recipe.js';
import { parseCodexMcpTables } from './mcp_config_parse.js';

/**
 * Safely parses JSONC (JSON with `//` line comments, `/* *\/` block comments, and trailing commas)
 * while respecting string literals and rejecting unclosed strings/comments.
 */
export function parseJsoncObject(source: string, label = 'JSONC'): Record<string, unknown> {
  let out = '';
  let inString = false;
  let escape = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (inString) {
      out += ch;
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i++;
      if (i < source.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      let closed = false;
      while (i < source.length) {
        if (source[i] === '*' && source[i + 1] === '/') { i++; closed = true; break; }
        i++;
      }
      if (!closed) throw new Error(`Unclosed block comment in ${label}.`);
      out += ' ';
      continue;
    }
    out += ch;
  }
  if (inString) throw new Error(`Unclosed string literal in ${label}.`);
  // Remove trailing commas only outside quoted strings; comments retain token boundaries.
  let withoutTrailingCommas = '';
  inString = escape = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i]!;
    if (inString) {
      withoutTrailingCommas += ch;
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      withoutTrailingCommas += ch;
    } else if (ch === ',' && /^\s*[}\]]/.test(out.slice(i + 1))) {
      // A trailing comma, not text.
    } else withoutTrailingCommas += ch;
  }
  const parsed = JSON.parse(withoutTrailingCommas) as unknown;
  rejectDuplicateJsonKeys(withoutTrailingCommas);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} root must be a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

/** Copilot's MCP shape is scope-specific: global always wraps mcpServers;
 * project files may use either that exact wrapper or a bare server map. */
export function parseCopilotMcpObject(data: Record<string, unknown>, scope: 'global' | 'project'): Record<string, unknown> {
  const keys = Object.keys(data);
  const schemaOk = !Object.hasOwn(data, '$schema') || typeof data.$schema === 'string';
  const wrapper = Object.hasOwn(data, 'mcpServers');
  if (!schemaOk) throw new Error('Invalid Copilot MCP $schema value.');
  if (scope === 'global' && !wrapper) throw new Error('Global Copilot MCP configuration requires mcpServers.');
  if (wrapper) {
    if (keys.some(key => key !== 'mcpServers' && key !== '$schema')) throw new Error('Ambiguous Copilot MCP wrapper.');
    const servers = data.mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('Invalid Copilot MCP server mapping.');
    return servers as Record<string, unknown>;
  }
  if (keys.some(key => key !== '$schema' && (!data[key] || typeof data[key] !== 'object' || Array.isArray(data[key])))) throw new Error('Invalid bare project Copilot MCP mapping.');
  return Object.fromEntries(Object.entries(data).filter(([key]) => key !== '$schema'));
}

/** JSON.parse accepts duplicate object properties; configuration must not. */
function rejectDuplicateJsonKeys(source: string): void {
  let pos = 0;
  const ws = () => { while (pos < source.length && /\s/.test(source[pos]!)) pos++; };
  const str = () => {
    const start = pos++;
    while (pos < source.length) {
      const ch = source[pos++]!;
      if (ch === '\\') pos++;
      else if (ch === '"') break;
    }
    return JSON.parse(source.slice(start, pos)) as string;
  };
  const visit = (depth = 0): void => {
    if (depth > 64) throw new Error('JSON configuration nesting is too deep.');
    ws();
    if (source[pos] === '{') {
      pos++; ws();
      const keys = new Set<string>();
      while (source[pos] !== '}') {
        ws(); const key = str();
        if (keys.has(key)) throw new Error('Duplicate JSON configuration key.');
        keys.add(key); ws(); pos++; visit(depth + 1); ws();
        if (source[pos] === ',') pos++; else break;
      }
      pos++;
    } else if (source[pos] === '[') {
      pos++; ws();
      while (source[pos] !== ']') {
        visit(depth + 1); ws();
        if (source[pos] === ',') pos++; else break;
      }
      pos++;
    } else if (source[pos] === '"') str();
    else while (pos < source.length && !/[\s,}\]]/.test(source[pos]!)) pos++;
  };
  visit();
}

/**
 * Patches or inserts one top-level key in a JSONC object string while preserving
 * `//` line comments and `/* *\/` block comments everywhere outside the patched key.
 */
export function patchJsoncTopLevelKey(source: string, key: string, value: unknown, parents: readonly string[] = []): string {
  // Validate input JSONC first.
  parseJsoncObject(source, 'JSONC');
  const formattedValue = JSON.stringify(value, null, 2)
    .split('\n')
    .map((line, idx) => (idx === 0 ? line : `  ${line}`))
    .join('\n');

  const n = source.length;
  let i = 0;
  const skipWsAndComments = (): void => {
    while (i < n) {
      const ch = source[i]!;
      const next = source[i + 1];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { i++; continue; }
      if (ch === '/' && next === '/') {
        i += 2;
        while (i < n && source[i] !== '\n') i++;
        continue;
      }
      if (ch === '/' && next === '*') {
        i += 2;
        while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++;
        i += 2;
        continue;
      }
      break;
    }
  };
  const readStringEnd = (start: number): number => {
    let idx = start + 1;
    while (idx < n) {
      if (source[idx] === '\\') { idx += 2; continue; }
      if (source[idx] === '"') return idx + 1;
      idx++;
    }
    throw new Error('Unclosed string literal in JSONC.');
  };
  const skipValue = (): { start: number; end: number } => {
    skipWsAndComments();
    const start = i;
    const ch = source[i]!;
    if (ch === '"') {
      i = readStringEnd(i);
      return { start, end: i };
    }
    if (ch === '{' || ch === '[') {
      let depth = 0;
      while (i < n) {
        const c = source[i]!;
        const nx = source[i + 1];
        if (c === '"') { i = readStringEnd(i); continue; }
        if (c === '/' && nx === '/') { i += 2; while (i < n && source[i] !== '\n') i++; continue; }
        if (c === '/' && nx === '*') { i += 2; while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++; i += 2; continue; }
        if (c === '{' || c === '[') depth++;
        else if (c === '}' || c === ']') {
          depth--;
          i++;
          if (depth === 0) return { start, end: i };
          continue;
        }
        i++;
      }
      throw new Error('Unclosed container in JSONC.');
    }
    while (i < n && !/[\s,}\]/]/.test(source[i]!)) i++;
    return { start, end: i };
  };

  skipWsAndComments();
  if (source[i] !== '{') throw new Error('JSONC root must be an object.');
  i++; // skip '{'

  let hasAnyProperty = false;
  let lastPropEnd = i;
  let closingBraceIdx = -1;

  while (i < n) {
    skipWsAndComments();
    if (source[i] === '}') { closingBraceIdx = i; break; }
    if (source[i] === ',') { i++; continue; }
    if (source[i] !== '"') throw new Error('Expected property name in JSONC object.');
    const keyStart = i;
    const keyEnd = readStringEnd(keyStart);
    const propName = JSON.parse(source.slice(keyStart, keyEnd)) as string;
    i = keyEnd;
    skipWsAndComments();
    if (source[i] !== ':') throw new Error('Expected ":" after JSONC property name.');
    i++;
    const valSpan = skipValue();
    hasAnyProperty = true;
    lastPropEnd = valSpan.end;

    if (propName === (parents[0] ?? key)) {
      const replacement = parents.length
        ? patchJsoncTopLevelKey(source.slice(valSpan.start, valSpan.end), key, value, parents.slice(1))
        : formattedValue;
      const patched = `${source.slice(0, valSpan.start)}${replacement}${source.slice(valSpan.end)}`;
      parseJsoncObject(patched, 'JSONC');
      return patched;
    }
  }

  if (closingBraceIdx < 0) throw new Error('Unclosed root JSONC object.');
  if (parents.length) throw new Error('Requested JSONC parent object is absent.');
  const insertedProp = `  ${JSON.stringify(key)}: ${formattedValue}\n`;
  let patched: string;
  if (!hasAnyProperty) {
    patched = `${source.slice(0, closingBraceIdx)}\n${insertedProp}${source.slice(closingBraceIdx)}`;
  } else {
    const between = source.slice(lastPropEnd, closingBraceIdx);
    const hasTrailingComma = /(?:^|[^/]),\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/|\s)*$/.test(between);
    const commaPrefix = hasTrailingComma ? '' : ',';
    patched = `${source.slice(0, lastPropEnd)}${commaPrefix}${between}${between.endsWith('\n') ? '' : '\n'}${insertedProp}${source.slice(closingBraceIdx)}`;
  }
  parseJsoncObject(patched, 'JSONC');
  return patched;
}

/**
 * Parses MCP server definitions from JSON, YAML (`mcp.yaml`/`mcp.yml`), or Codex-style TOML (`mcp.toml`).
 */
export function parseMcpConfigText(fileName: string, content: string): Record<string, unknown> {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.json') || lower.endsWith('.jsonc')) {
    return parseJsoncObject(content, fileName);
  }
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) {
    const parsed = parseYaml(content) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${fileName} must contain a YAML object.`);
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.extensions && typeof obj.extensions === 'object' && !Array.isArray(obj.extensions) && !obj.mcpServers && !obj.servers) {
      const mapped: Record<string, unknown> = {};
      for (const [name, raw] of Object.entries(obj.extensions as Record<string, unknown>)) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const ext = raw as Record<string, unknown>;
        if (!['stdio', 'sse', 'streamable_http', 'streamable-http'].includes(String(ext.type)) && typeof ext.cmd !== 'string' && typeof ext.uri !== 'string') continue;
        mapped[name] = typeof ext.uri === 'string'
          ? { url: ext.uri, ...(ext.type ? { type: ext.type } : {}), ...(ext.headers ? { headers: ext.headers } : {}) }
          : { command: ext.cmd ?? ext.command, ...(Array.isArray(ext.args) ? { args: ext.args } : {}), ...(ext.envs ? { env: ext.envs } : ext.env ? { env: ext.env } : {}) };
      }
      return { mcpServers: mapped };
    }
    return obj;
  }
  if (lower.endsWith('.toml')) {
    const servers = parseCodexMcpTables(content);
    if (!Object.keys(servers).length) throw new Error('MCP config contains no server tables.');
    const mapped = Object.fromEntries(Object.entries(servers).map(([name, raw]) => {
      const { http_headers, ...server } = raw as Record<string, unknown>;
      return [name, { ...server, ...(http_headers !== undefined ? { headers: http_headers } : {}) }];
    }));
    return { mcpServers: mapped };
  }
  throw new Error(`Unsupported MCP config format: ${fileName}`);
}

const rawSecretLiteral = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/;
const jwtLiteral = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/;
const bearerLiteral = /\bBearer\s+(?!\$\{|\{env:|secret:\/\/)[^\s"',}]+/i;
const directCredentialEnv = /^(?:bearer_token_env_var|bearerTokenEnvVar)$/;
const envName = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const sensitiveKeyName = /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|client[_-]?secret|secret|token|authorization|x-api-key|bearer|credential)/i;
const credentialReferencePattern = /^(?:\$\{[A-Za-z_][A-Za-z0-9_]*\}|\{env:[A-Za-z_][A-Za-z0-9_]*\}|secret:\/\/[A-Za-z0-9._:/#-]+)$/;
const envVarExtraction = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;

const antigravityHookEvents = new Set(['SessionStart', 'PreInvocation', 'PostInvocation', 'PreToolUse', 'PostToolUse', 'Stop']);

export type NativeConfigHealthCheck = {
  check: string;
  passed: boolean;
  detail: string;
};

export type NativeConfigHealthReport = {
  ok: boolean;
  checks: NativeConfigHealthCheck[];
  referencedCredentials: string[];
  impliedPermissions: string[];
};

/**
 * Rejects raw secrets anywhere in a structured native config object and requires
 * environment/secret-store references (e.g. `${API_KEY}` or `{env:API_KEY}`) for secret-bearing keys.
 */
export function assertNoRawSecrets(value: unknown, pathLabel = 'config'): string[] {
  const refs = new Set<string>();
  const visit = (node: unknown, currentPath: string, keyName?: string): void => {
    if (typeof node === 'string') {
      if (rawSecretLiteral.test(node) || jwtLiteral.test(node) || bearerLiteral.test(node)) {
        throw new Error('Raw secret literal rejected; use an environment reference.');
      }
      for (const match of node.matchAll(envVarExtraction)) {
        const ref = match[1] ?? match[2];
        if (ref) refs.add(ref);
      }
      if (keyName && (directCredentialEnv.test(keyName) || /\.env_http_headers\.[^.]+$/.test(currentPath))) {
        if (!envName.test(node)) throw new Error('MCP bearer environment reference is invalid.');
        refs.add(node); return;
      }
      if (keyName && sensitiveKeyName.test(keyName)) {
        const trimmed = node.trim();
        const withoutBearer = trimmed.replace(/^Bearer\s+/i, '');
        if (!credentialReferencePattern.test(trimmed) && !credentialReferencePattern.test(withoutBearer)) {
          throw new Error('Credential field must use a secret reference, not a raw literal.');
        }
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => visit(item, `${currentPath}[${index}]`));
      return;
    }
    if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        visit(v, `${currentPath}.${k}`, k);
      }
    }
  };
  visit(value, pathLabel);
  return [...refs].sort();
}

/**
 * Redacts raw secret-like patterns before emitting any diagnostic preview or log string.
 */
export function redactSecretsInText(text: string): string {
  const redact = (value: unknown, key?: string): unknown => {
    if (typeof value === 'string') {
      const candidate = value.trim().replace(/^Bearer\s+/i, '');
      if (key && sensitiveKeyName.test(key) && !credentialReferencePattern.test(candidate) && !(directCredentialEnv.test(key) && envName.test(value))) return '[REDACTED]';
      return value.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_TOKEN]')
        .replace(/\bBearer\s+(?!\$\{|\{env:|secret:\/\/)[^\s"',}]+/gi, 'Bearer [REDACTED]')
        .replace(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
        .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/g, '[REDACTED_TOKEN]')
        .replace(/(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret|secret|token|authorization)["']?\s*[:=]\s*["']?)(?!\$\{|\{env:|secret:\/\/)[^\s"',}]+/gi, '$1[REDACTED]');
    }
    if (Array.isArray(value)) return value.map(item => redact(item, key));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, redact(v,k)]));
    return value;
  };
  try { return JSON.stringify(redact(JSON.parse(text)), null, 2); } catch { return String(redact(text)); }
}

/** Canonical MCP definition validation only. No credential resolution, process launch or network. */
export function assertSafeMcpDefinition(value: unknown): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('MCP definition must be an object.');
  const spec = value as Record<string, unknown>;
  assertNoRawSecrets(spec, 'mcp');
  const endpoint = spec.url ?? spec.serverUrl ?? spec.httpUrl ?? spec.uri;
  const command = spec.command ?? spec.cmd;
  if ((endpoint === undefined) === (command === undefined)) throw new Error('MCP definition must choose exactly one transport.');
  if (endpoint !== undefined) {
    if (typeof endpoint !== 'string') throw new Error('MCP endpoint must be a URL.');
    let url: URL;
    try { url = new URL(endpoint); } catch { throw new Error('Invalid MCP endpoint.'); }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))) throw new Error('MCP endpoint must be HTTPS or loopback HTTP, without inline credentials, query, or fragment.');
    if (spec.args !== undefined) throw new Error('Remote MCP cannot declare local arguments.');
  } else {
    const argv = Array.isArray(command) ? command : [command, ...(Array.isArray(spec.args) ? spec.args : [])];
    if (!argv.length || argv.some(arg => typeof arg !== 'string' || /[\0\r\n]/.test(arg)) || !String(argv[0]).trim() || (spec.args !== undefined && !Array.isArray(spec.args))) throw new Error('Invalid MCP executable or argument list.');
    if (Array.isArray(command) && spec.args !== undefined) throw new Error('MCP executable arguments are ambiguous.');
    for (let i = 1; i < argv.length; i++) {
      const arg = String(argv[i]);
      const match = /^(?:--?|\/)(?:api[-_]?key|access[-_]?token|refresh[-_]?token|token|password|passwd|secret|client[-_]?secret|authorization|bearer|credential)(?:=(.*))?$/i.exec(arg);
      if (match) {
        const supplied = match[1] ?? String(argv[i + 1] ?? '');
        if (!credentialReferencePattern.test(supplied.replace(/^Bearer\s+/i, ''))) throw new Error('MCP argument contains an inline credential; use an explicit reference.');
      }
      if (/^https?:\/\//i.test(arg)) {
        let url: URL;
        try { url = new URL(arg); } catch { throw new Error('Invalid MCP argument URL.'); }
        if (url.username || url.password || url.search || url.hash) throw new Error('MCP URL argument must not contain inline credentials, query, or fragment.');
      }
    }
  }
}

// Gemini CLI v0.62.0, packages/core/src/hooks/{types,hookEventHandler,hookPlanner}.ts.
// Tool patterns are interpreted by Gemini. Trigger matchers are exact strings.
// With no event context the host selects every handler, even with a matcher.
const geminiHookMatchers = new Map<string, 'tool' | 'none' | readonly string[]>([
  ['BeforeTool', 'tool'], ['AfterTool', 'tool'],
  ['SessionStart', ['startup', 'resume', 'clear']],
  ['SessionEnd', ['exit', 'clear', 'logout', 'prompt_input_exit', 'other']],
  ['PreCompress', ['manual', 'auto']],
  ['BeforeAgent', 'none'], ['AfterAgent', 'none'], ['Notification', 'none'],
  ['BeforeModel', 'none'], ['AfterModel', 'none'], ['BeforeToolSelection', 'none'],
]);

function geminiHookObject(value: unknown, fields?: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Gemini hook requires an object.');
  if (fields && Object.keys(value).some(k => !fields.includes(k))) throw new Error('Gemini hook contains an unsupported or misplaced field.');
  return value as Record<string, unknown>;
}

function assertGeminiCommandHook(value: unknown, disabled: Set<string>): void {
  const hook = geminiHookObject(value, ['type', 'command', 'name', 'description', 'timeout', 'env']);
  if (hook.type !== 'command' || typeof hook.command !== 'string' || !hook.command.trim() || hook.command.includes('\0')) {
    throw new Error('Gemini hook requires a nonempty declarative command.');
  }
  if ((hook.name !== undefined && typeof hook.name !== 'string') ||
      (hook.description !== undefined && typeof hook.description !== 'string') ||
      (hook.timeout !== undefined && (typeof hook.timeout !== 'number' || !Number.isFinite(hook.timeout) || hook.timeout <= 0)) ||
      (hook.env !== undefined && Object.values(geminiHookObject(hook.env)).some(v => typeof v !== 'string'))) {
    throw new Error('Gemini hook has invalid command options.');
  }
  // HookRegistry.getHookName prefers a configured name over the command.
  if (disabled.has(hook.name || hook.command)) throw new Error('Gemini hook is disabled in the target settings.');
}

/** Check only incoming definitions and same-file controls. Gemini owns merged settings and folder trust. */
export function assertGeminiHookPackage(config: Record<string, unknown>, current: Record<string, unknown>): void {
  const controls = current.hooksConfig === undefined ? {} : geminiHookObject(current.hooksConfig);
  const names = controls.disabled === undefined ? [] : controls.disabled;
  if (!Array.isArray(names) || names.some(n => typeof n !== 'string') ||
      (controls.enabled !== undefined && typeof controls.enabled !== 'boolean')) {
    throw new Error('Gemini hook controls in target settings are invalid.');
  }
  if (controls.enabled === false) throw new Error('Gemini hooks are disabled in the target settings.');
  const disabled = new Set<string>(names);
  const wrapped = Object.hasOwn(config, 'hooks');
  if (wrapped && Object.keys(config).length !== 1) throw new Error('Gemini hook package cannot mix hooks with other settings.');
  const events = wrapped ? geminiHookObject(config.hooks) : config;
  if (!Object.keys(events).length) throw new Error('Gemini hook package has no events.');
  for (const [event, groups] of Object.entries(events)) {
    const mode = geminiHookMatchers.get(event);
    if (!mode || !Array.isArray(groups) || !groups.length) throw new Error('Gemini hook requires a supported event and nonempty group list.');
    for (const entry of groups) {
      const group = geminiHookObject(entry, ['matcher', 'sequential', 'hooks']);
      if (!Array.isArray(group.hooks) || !group.hooks.length ||
          (group.sequential !== undefined && typeof group.sequential !== 'boolean') ||
          (group.matcher !== undefined && typeof group.matcher !== 'string')) {
        throw new Error('Gemini hook requires a valid group with a nonempty hooks array.');
      }
      const matcher = group.matcher?.trim();
      if (matcher && matcher !== '*' && mode !== 'tool') {
        if (mode === 'none') throw new Error(`Gemini hook event ${event} ignores the matcher. Omit it only if all occurrences are intended.`);
        if (!mode.includes(matcher)) throw new Error(`Gemini hook event ${event} expects an exact trigger: ${mode.join(', ')}.`);
      }
      for (const handler of group.hooks) assertGeminiCommandHook(handler, disabled);
    }
  }
}

/**
 * Validates and merges Antigravity's native hooks.json format:
 * top-level named hooks mapping to `{ enabled?, SessionStart?, PreInvocation?, PostInvocation?, PreToolUse?, PostToolUse?, Stop? }`.
 * Unrelated named hooks are preserved untouched.
 */
export function mergeAntigravityHooks(existing: Record<string, unknown>, incoming: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...existing };
  for (const [hookName, rawSpec] of Object.entries(incoming)) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(hookName)) {
      throw new Error(`Invalid Antigravity hook name: ${hookName}`);
    }
    if (!rawSpec || typeof rawSpec !== 'object' || Array.isArray(rawSpec)) {
      throw new Error(`Antigravity hook "${hookName}" must be a JSON object.`);
    }
    const spec = rawSpec as Record<string, unknown>;
    assertNoRawSecrets(spec, `hooks.${hookName}`);
    let eventCount = 0;
    for (const [field, fieldValue] of Object.entries(spec)) {
      if (field === 'enabled') {
        if (typeof fieldValue !== 'boolean') throw new Error(`Antigravity hook "${hookName}.enabled" must be boolean.`);
        continue;
      }
      if (!antigravityHookEvents.has(field)) {
        throw new Error(`Unsupported Antigravity hook event "${field}" in hook "${hookName}".`);
      }
      if (!Array.isArray(fieldValue)) {
        throw new Error(`Antigravity hook event "${hookName}.${field}" must be an array.`);
      }
      eventCount++;
      const grouped = field === 'PreToolUse' || field === 'PostToolUse';
      for (const entry of fieldValue) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          throw new Error(`Invalid handler entry in "${hookName}.${field}".`);
        }
        if (grouped) {
          const group = entry as Record<string, unknown>;
          if (!Array.isArray(group.hooks)) throw new Error(`Antigravity ${field} entry in "${hookName}" requires a hooks array.`);
          for (const handler of group.hooks) validateAntigravityHandler(handler, `${hookName}.${field}`);
        } else {
          validateAntigravityHandler(entry, `${hookName}.${field}`);
        }
      }
    }
    if (eventCount === 0) {
      throw new Error(`Antigravity hook "${hookName}" must define at least one lifecycle event.`);
    }
    if (Object.hasOwn(next, hookName) && JSON.stringify(next[hookName]) !== JSON.stringify(spec)) {
      throw new Error(`Antigravity hook "${hookName}" already exists with a different configuration.`);
    }
    next[hookName] = spec;
  }
  return next;
}

function validateAntigravityHandler(handler: unknown, label: string): void {
  if (!handler || typeof handler !== 'object' || Array.isArray(handler)) {
    throw new Error(`Invalid handler object in ${label}.`);
  }
  const row = handler as Record<string, unknown>;
  if (row.type !== undefined && row.type !== 'command') {
    throw new Error(`Antigravity hook handler in ${label} supports only type "command".`);
  }
  if (typeof row.command !== 'string' || !row.command.trim()) {
    throw new Error(`Antigravity hook handler in ${label} requires a non-empty command string.`);
  }
  if (row.timeout !== undefined && (typeof row.timeout !== 'number' || !Number.isFinite(row.timeout) || row.timeout <= 0 || row.timeout > 300)) {
    throw new Error(`Antigravity hook handler timeout in ${label} must be between 1 and 300 seconds.`);
  }
}

/**
 * Safely merges incoming MCP server definitions into a Codex TOML config file without overwriting
 * existing `[mcp_servers.<name>]` entries or modifying unrelated TOML lines.
 */
export function mergeCodexTomlMcp(existingToml: string, incomingServers: Record<string, unknown>): string {
  assertNoRawSecrets(incomingServers, 'codex.mcpServers');
  const existingNames = new Set(Object.keys(parseCodexMcpTables(existingToml)));
  const tomlString = (s: string): string => JSON.stringify(s);
  const blocks: string[] = [];
  for (const [name, raw] of Object.entries(incomingServers)) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) throw new Error(`Invalid Codex MCP server name: ${name}`);
    if (existingNames.has(name)) throw new Error(`MCP server already exists in codex config: ${name}`);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`Invalid MCP server object: ${name}`);
    const server = raw as Record<string, unknown>;
    assertSafeMcpDefinition(server);
    const endpoint = typeof server.url === 'string' ? server.url : typeof server.serverUrl === 'string' ? server.serverUrl : undefined;
    if (!endpoint && typeof server.command !== 'string') throw new Error(`MCP server needs a URL or local command: ${name}`);
    if (endpoint && !['http:', 'https:'].includes(new URL(endpoint).protocol)) throw new Error(`MCP server URL must use HTTP or HTTPS: ${name}`);
    const lines = [`[mcp_servers.${tomlString(name)}]`];
    if (endpoint) {
      lines.push(`url = ${tomlString(endpoint)}`);
      const plainHeaders: [string, string][] = [];
      const envHeaders = new Map<string, string>();
      let bearer = typeof server.bearer_token_env_var === 'string' ? server.bearer_token_env_var : undefined;
      if (server.env_http_headers !== undefined) {
        if (!server.env_http_headers || typeof server.env_http_headers !== 'object' || Array.isArray(server.env_http_headers)) throw new Error('Invalid MCP environment headers.');
        for (const [key, value] of Object.entries(server.env_http_headers)) {
          if (typeof value !== 'string' || !envName.test(value)) throw new Error('Invalid MCP environment header reference.');
          envHeaders.set(key, value);
        }
      }
      if (server.headers !== undefined) {
        if (!server.headers || typeof server.headers !== 'object' || Array.isArray(server.headers)) throw new Error('Invalid MCP headers.');
        for (const [key, value] of Object.entries(server.headers)) {
          if (typeof value !== 'string') throw new Error('MCP header values must be strings.');
          const ref = /^(Bearer )?(?:\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\{env:([A-Za-z_][A-Za-z0-9_]*)\})$/i.exec(value);
          const variable = ref?.[2] ?? ref?.[3];
          if (variable && ref?.[1]) {
            if (key.toLowerCase() !== 'authorization' || (bearer && bearer !== variable)) throw new Error('Ambiguous Codex bearer header reference.');
            bearer = variable;
          } else if (variable) {
            if (envHeaders.has(key) && envHeaders.get(key) !== variable) throw new Error('Ambiguous Codex header reference.');
            envHeaders.set(key, variable);
          } else if (value.startsWith('secret://')) throw new Error('Codex requires an environment-variable reference for headers.');
          else plainHeaders.push([key, value]);
        }
      }
      if (bearer) lines.push(`bearer_token_env_var = ${tomlString(bearer)}`);
      if (plainHeaders.length) {
        lines.push(`[mcp_servers.${tomlString(name)}.http_headers]`);
        for (const [key, value] of plainHeaders) lines.push(`${tomlString(key)} = ${tomlString(value)}`);
      }
      if (envHeaders.size) {
        lines.push(`[mcp_servers.${tomlString(name)}.env_http_headers]`);
        for (const [key, value] of envHeaders) lines.push(`${tomlString(key)} = ${tomlString(value)}`);
      }
    } else {
      lines.push(`command = ${tomlString(server.command as string)}`);
      if (server.args !== undefined) {
        if (!Array.isArray(server.args) || server.args.some(a => typeof a !== 'string')) throw new Error(`MCP server arguments must be strings: ${name}`);
        lines.push(`args = [${(server.args as string[]).map(tomlString).join(', ')}]`);
      }
      if (typeof server.cwd === 'string') lines.push(`cwd = ${tomlString(server.cwd)}`);
    }
    if (server.env !== undefined) {
      if (!server.env || typeof server.env !== 'object' || Array.isArray(server.env)) throw new Error(`Invalid MCP environment for ${name}`);
      const entries = Object.entries(server.env as Record<string, unknown>);
      if (entries.some(([, v]) => typeof v !== 'string')) throw new Error(`MCP environment values must be strings: ${name}`);
      if (entries.length) {
        lines.push(`[mcp_servers.${tomlString(name)}.env]`);
        for (const [k, v] of entries) lines.push(`${tomlString(k)} = ${tomlString(v as string)}`);
      }
    }
    blocks.push(lines.join('\n'));
  }
  const base = existingToml.trimEnd();
  return `${base ? `${base}\n\n` : ''}${blocks.join('\n\n')}\n`;
}

/**
 * Safely merges incoming MCP server definitions into a Goose YAML config file while preserving
 * comments and unrelated keys, refusing duplicate extension names or raw secrets.
 */
export function mergeGooseYamlMcp(existingYaml: string, incomingServers: Record<string, unknown>): string {
  assertNoRawSecrets(incomingServers, 'goose.mcpServers');
  const document = parseDocument(existingYaml);
  if (document.errors.length) throw new Error('Existing Goose config could not be parsed as YAML.');
  const data = document.toJS() as Record<string, unknown> | null;
  if (data !== null && (typeof data !== 'object' || Array.isArray(data))) throw new Error('Goose config must contain a YAML object.');
  const existingExtensions = (data?.extensions && typeof data.extensions === 'object' && !Array.isArray(data.extensions))
    ? (data.extensions as Record<string, unknown>)
    : {};
  for (const [name, raw] of Object.entries(incomingServers)) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) throw new Error(`Invalid Goose MCP extension name: ${name}`);
    if (Object.hasOwn(existingExtensions, name)) throw new Error(`MCP server already exists in goose config: ${name}`);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`Invalid MCP server object: ${name}`);
    const server = raw as Record<string, unknown>;
    assertSafeMcpDefinition(server);
    const endpoint = typeof server.url === 'string' ? server.url : typeof server.serverUrl === 'string' ? server.serverUrl : undefined;
    if (!endpoint && typeof server.command !== 'string') throw new Error(`MCP server needs a URL or local command: ${name}`);
    if (endpoint && !['http:', 'https:'].includes(new URL(endpoint).protocol)) throw new Error(`MCP server URL must use HTTP or HTTPS: ${name}`);
    if (server.args !== undefined && (!Array.isArray(server.args) || server.args.some(a => typeof a !== 'string'))) throw new Error(`MCP server arguments must be strings: ${name}`);
    const env = server.env && typeof server.env === 'object' && !Array.isArray(server.env) ? server.env as Record<string, string> : {};
    const headers = server.headers && typeof server.headers === 'object' && !Array.isArray(server.headers) ? server.headers as Record<string, string> : undefined;
    const remoteType = server.type === 'sse' ? 'sse' : 'streamable_http';
    const entry = endpoint
      ? { type: remoteType, name, enabled: true, uri: endpoint, ...(headers && Object.keys(headers).length ? { headers } : {}), timeout: 300 }
      : { type: 'stdio', name, enabled: true, cmd: server.command, args: Array.isArray(server.args) ? server.args : [], envs: env, timeout: 300 };
    document.setIn(['extensions', name], entry);
  }
  return document.toString();
}

/**
 * Safely converts a standard Markdown agent definition (with YAML frontmatter `name`/`description`)
 * into a Codex declarative TOML agent file, rejecting raw secrets.
 */
export function renderMarkdownAgentToCodexToml(markdown: string, fallbackName: string): string {
  assertNoRawSecrets(markdown, 'agent.md');
  const match = /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/.exec(markdown);
  const frontmatter = match?.[1] ?? '';
  const body = (match?.[2] ?? markdown).trim();
  const nameMatch = /^name:\s*["']?([^"'\n#]+?)["']?\s*$/m.exec(frontmatter);
  const descMatch = /^description:\s*["']?([^"'\n]+?)["']?\s*$/m.exec(frontmatter);
  const name = (nameMatch?.[1]?.trim() || fallbackName).slice(0, 64);
  const description = (descMatch?.[1]?.trim() || `Declarative agent ${name}`).slice(0, 500);
  return [
    `name = ${JSON.stringify(name)}`,
    `description = ${JSON.stringify(description)}`,
    `instructions = ${JSON.stringify(body)}`,
    ''
  ].join('\n');
}

/**
 * Safely toggles `[plugins."<name>"] enabled = true|false` in Codex `config.toml` without
 * altering unrelated sections or comments.
 */
export function toggleCodexTomlPlugin(existingToml: string, pluginName: string, enabled: boolean): string {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(pluginName)) throw new Error(`Invalid Codex plugin name: ${pluginName}`);
  const escaped = pluginName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headerRegex = new RegExp(`^(\\[plugins\\.(?:"${escaped}"|'${escaped}'|${escaped})\\]\\s*\\n)([\\s\\S]*?)(?=^\\[|\\Z)`, 'm');
  const existingMatch = headerRegex.exec(existingToml);
  if (existingMatch) {
    const header = existingMatch[1]!;
    const body = existingMatch[2]!;
    const nextBody = /^\s*enabled\s*=/m.test(body)
      ? body.replace(/^\s*enabled\s*=\s*(?:true|false)\s*$/m, `enabled = ${enabled}`)
      : `enabled = ${enabled}\n${body}`;
    return `${existingToml.slice(0, existingMatch.index)}${header}${nextBody}${existingToml.slice(existingMatch.index + existingMatch[0].length)}`;
  }
  const base = existingToml.trimEnd();
  return `${base ? `${base}\n\n` : ''}[plugins.${JSON.stringify(pluginName)}]\nenabled = ${enabled}\n`;
}

/**
 * Safely merges a named Markdown rule into an existing AGENTS.md / GEMINI.md file using
 * deterministic HTML comment boundaries without altering unrelated user content.
 */
export function mergeManagedRuleBlock(existingText: string, ruleName: string, ruleMarkdown: string): string {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(ruleName)) throw new Error(`Invalid rule name: ${ruleName}`);
  assertNoRawSecrets(ruleMarkdown, `rule.${ruleName}`);
  const begin = `<!-- harness-buddy-rule:${ruleName}:begin -->`;
  const end = `<!-- harness-buddy-rule:${ruleName}:end -->`;
  const block = `${begin}\n${ruleMarkdown.trim()}\n${end}`;
  const startIdx = existingText.indexOf(begin);
  const endIdx = existingText.indexOf(end);
  if ((startIdx < 0) !== (endIdx < 0) || (startIdx >= 0 && endIdx < startIdx)) {
    throw new Error(`Malformed managed rule block for "${ruleName}"; file left unchanged.`);
  }
  if (startIdx >= 0) {
    return `${existingText.slice(0, startIdx)}${block}${existingText.slice(endIdx + end.length)}`;
  }
  const sep = !existingText ? '' : existingText.endsWith('\n\n') ? '' : existingText.endsWith('\n') ? '\n' : '\n\n';
  return `${existingText}${sep}${block}\n`;
}

/**
 * Renders a standard Markdown rule into Cursor `.mdc` format (adding YAML frontmatter if absent).
 */
/** Conservative literal subset of Cursor project MDC metadata. No
 * cross-host rule activation fields are interpreted or silently dropped. */
export function parseCursorMdcRule(source:string):void {
  if(Buffer.byteLength(source,'utf8')>128*1024||/\r(?!\n)/.test(source)||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\uFEFF]/u.test(source))throw new Error('Unsupported Cursor rule text.');
  const lines=source.split(/\r?\n/);
  if(!/^---[ \t]*$/.test(lines[0]??''))throw new Error('Cursor project rule requires literal MDC metadata.');
  const end=lines.findIndex((line,index)=>index>0&&/^---[ \t]*$/.test(line));
  if(end<0||end>128||!lines.slice(end+1).join('\n').trim())throw new Error('Invalid Cursor rule frontmatter or empty body.');
  const header=lines.slice(1,end).join('\n');
  if(Buffer.byteLength(header,'utf8')>8192)throw new Error('Cursor rule metadata exceeds limit.');
  const doc=parseDocument(header,{strict:true,uniqueKeys:true,schema:'core'});
  if(doc.errors.length||doc.warnings.length||!isMap(doc.contents)||doc.contents.anchor||doc.contents.tag)throw new Error('Cursor rule metadata is ambiguous.');
  let alwaysApply:boolean|undefined,globs:string|undefined;
  for(const pair of doc.contents.items){
    if(!isScalar(pair.key)||pair.key.anchor||pair.key.tag||typeof pair.key.value!=='string'||!isScalar(pair.value)||pair.value.anchor||pair.value.tag)throw new Error('Cursor rule metadata requires literal scalar fields.');
    const key=pair.key.value,value=pair.value.value;
    if(key==='alwaysApply'&&typeof value==='boolean')alwaysApply=value;
    else if((key==='description'||key==='globs')&&typeof value==='string'&&value.length<=2048&&!/[\r\n\u0000-\u001f]/u.test(value)){
      if(key==='globs')globs=value;
    }else throw new Error('Unsupported Cursor rule metadata field or value.');
  }
  // Cursor documents that alwaysApply=true wins over description and globs.
  // Preserve those scalar fields in the native file and let Cursor ignore them.
  if(alwaysApply===undefined)throw new Error('Cursor rule requires an explicit, unambiguous activation mode.');
  assertNoRawSecrets(source,'Cursor project rule');
}
export function renderCursorMdcRule(markdown: string, ruleName: string, globs?: string[]): string {
  assertNoRawSecrets(markdown, `cursor.rule.${ruleName}`);
  if(!markdown.trim()||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\uFEFF]/u.test(markdown))throw new Error('Unsupported Cursor rule text.');
  if(/^\s*---/.test(markdown)){
    parseCursorMdcRule(markdown);
    return markdown;
  }
  const frontmatterLines = [
    '---',
    `description: ${JSON.stringify(`Managed rule: ${ruleName}`)}`,
    ...(globs?.length ? [`globs: ${JSON.stringify(globs.join(', '))}`, 'alwaysApply: false'] : ['alwaysApply: true']),
    '---',
    ''
  ];
  const rendered=`${frontmatterLines.join('\n')}${markdown.trim()}\n`;
  parseCursorMdcRule(rendered);
  return rendered;
}

/**
 * Renders a Markdown workflow/command into a Goose YAML recipe (`version: 1.0.0`).
 */
export function renderGooseYamlRecipe(markdown: string, recipeName: string): string {
  assertNoRawSecrets(markdown, `goose.recipe.${recipeName}`);
  const match = /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/.exec(markdown);
  const frontmatter = match?.[1] ?? '';
  const body = (match?.[2] ?? markdown).trim();
  const descMatch = /^description:\s*["']?([^"'\n]+?)["']?\s*$/m.exec(frontmatter);
  const description = (descMatch?.[1]?.trim() || `Goose recipe ${recipeName}`).slice(0, 300);
  return stringifyYaml({
    version: '1.0.0',
    title: recipeName,
    description,
    instructions: body
  });
}

export function nativeWorkflowDefinitionPath(kind:CapabilityKind,name:string,harness:string):string|undefined {
  if(harness==='claude'&&kind==='workflow') return name+'.js';
  if(harness==='goose'&&(kind==='workflow'||kind==='prompt-command')) return name+'.yaml';
  return undefined;
}

/** Exact source-shape boundary for a workflow/command projection. Generic
 * kind support never implies that every definition format is portable. */
export function workflowDefinitionFormatIssue(kind:CapabilityKind,harness:string,files:readonly string[]):string|undefined {
  if(kind!=='workflow'&&kind!=='prompt-command') return undefined;
  if(files.length!==1) return 'Workflow/command native wiring requires exactly one definition file.';
  const path=files[0]!;
  if(harness==='claude'&&kind==='workflow') return path.endsWith('.js')?undefined:'Claude saved workflows require one native JavaScript definition, not Markdown.';
  if(harness==='goose') return /\.(?:md|yaml|yml)$/i.test(path)?undefined:'Goose recipes require one native YAML file or approved Markdown prompt template.';
  if(harness==='gemini') return /\.(?:md|toml)$/i.test(path)?undefined:'Gemini commands require one Markdown or native TOML definition.';
  return /\.md$/i.test(path)?undefined:`${harness} workflow/command definitions require Markdown.`;
}
export function workflowProjectedFilename(kind:CapabilityKind,name:string,harness:string,files:readonly string[]):string|undefined {
  if(kind!=='workflow'&&kind!=='prompt-command'||workflowDefinitionFormatIssue(kind,harness,files)) return undefined;
  return nativeWorkflowDefinitionPath(kind,name,harness) ?? name+(harness==='gemini'?'.toml':'.md');
}

/** Without a selected harness, disclose every supported execution authority. */
export function impliedPermissionsForKind(kind: CapabilityKind, harness?: string): string[] {
  switch (kind) {
    case 'skill':
      return ['data-only:instructions-on-demand'];
    case 'rule':
      return ['prompt-scope:always-on-or-directory-rule'];
    case 'workflow':
    case 'prompt-command':
      return ['prompt-scope:invoked-workflow-template',
        ...(kind==='workflow' && (harness===undefined||harness==='claude') ? ['executable:claude-workflow-script-and-subagents'] : []),
        ...(harness===undefined||harness==='goose' ? ['host:model-and-agent-recipe-execution'] : []),
        ...(harness===undefined||harness==='opencode' ? ['executable:opencode-expanded-command-shell-outside-agent-permissions'] : [])];
    case 'shell-command':
      return ['executable:shell-command-invocation', 'executable:opencode-expanded-command-shell-outside-agent-permissions'];
    case 'tool':
      return ['executable:harness-tool-module', 'executable:opencode-standalone-module-import-outside-agent-permissions'];
    case 'hook':
      return ['executable:lifecycle-hook-command'];
    case 'mcp':
      return ['executable:mcp-server-process-or-remote-endpoint'];
    case 'lsp':
      return ['executable:language-server-protocol-process'];
    case 'plugin':
      return ['bundle:native-plugin-assets-and-declared-hooks-or-mcp', ...(harness===undefined||harness==='opencode' ? ['executable:opencode-native-plugin-module-on-host-start'] : [])];
    case 'agent':
    case 'subagent':
      return ['disabled-by-policy:delegation-not-permitted'];
  }
}

/** Version the exact conservative permission contract independently of package bytes. An old prompt-only approval cannot authorize newly supported native execution. */
export function workflowActivationPermissionsHash(kind:CapabilityKind,harness?:string):string|undefined {
  if(!['workflow','prompt-command','plugin','tool','shell-command'].includes(kind)) return undefined;
  // Preserve the explicitly disclosed all-harness contract. A bundle only
  // reviews one harness, so its digest also binds that exact host.
  const contract=harness===undefined
    ? ['native-workflow-permissions-v1',kind,impliedPermissionsForKind(kind)]
    : ['native-workflow-permissions-v1',kind,harness,impliedPermissionsForKind(kind,harness)];
  return createHash('sha256').update(JSON.stringify(contract)).digest('hex');
}
export function capabilityActivationCurrent(capability:Pick<CapabilityRecord,'kind'|'sha256'|'activationHash'|'activationPermissionsHash'|'nativeEntrypointsHash'|'activationNativeEntrypointsHash'>,harness?:string):boolean {
  if(capability.activationHash!==capability.sha256) return false;
  if(capability.nativeEntrypointsHash!==undefined&&capability.activationNativeEntrypointsHash!==capability.nativeEntrypointsHash)return false;
  const all=workflowActivationPermissionsHash(capability.kind);
  if(!all||capability.activationPermissionsHash===all) return true;
  if(harness===undefined) return false;
  // Legacy prompt-only approvals preserve their pre-existing non-execution
  // routes, but new scoped approvals never grant a different host.
  if(capability.activationPermissionsHash===undefined) return capability.kind==='plugin' ? harness!=='opencode' :
    !['tool','shell-command'].includes(capability.kind)&&harness!=='opencode'&&!nativeWorkflowDefinitionPath(capability.kind,'fixture',harness);
  // Old all-host workflow grants did not disclose OpenCode shell expansion.
  // Keep their previously reviewed other-host authority, never OpenCode.
  if(harness!=='opencode'&&(capability.kind==='workflow'||capability.kind==='prompt-command')){
    const legacyAll=createHash('sha256').update(JSON.stringify(['native-workflow-permissions-v1',capability.kind,impliedPermissionsForKind(capability.kind).filter(value=>value!=='executable:opencode-expanded-command-shell-outside-agent-permissions')])).digest('hex');
    if(capability.activationPermissionsHash===legacyAll)return true;
  }
  return capability.activationPermissionsHash===workflowActivationPermissionsHash(capability.kind,harness);
}

/**
 * Harmless, isolated verification of rendered native config payloads before or after staging.
 * Never executes third-party commands and never touches live credentials or network endpoints.
 */
/** Bounded lexical declaration check, not an executable JS/TS compiler.
 * Accept one actual leading official tool import and a real top-level default
 * tool-object declaration. Comments, quoted strings, and template literals
 * cannot supply either marker. Ambiguous slash syntax fails
 * closed instead of guessing regex vs division. The module's body, runtime
 * imports, dependency availability, and installed host discovery are unverified. */
function hasOpenCodeToolDeclaration(source:string):boolean {
  if(Buffer.byteLength(source,'utf8')>128*1024||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\uFEFF]/u.test(source))return false;
  type Token={kind:'word'|'quoted'|'punct'|'opaque';value:string;start:number;end:number};
  let at=0,steps=0;
  const fail=():never=>{throw new Error('Unsupported or ambiguous OpenCode tool declaration.');};
  const skip=()=>{
    while(at<source.length){
      if(/\s/u.test(source[at]!)){at++;continue;}
      if(source.startsWith('//',at)){const end=source.slice(at+2).search(/[\r\n\u2028\u2029]/u);at=end<0?source.length:at+2+end+1;continue;}
      if(source.startsWith('/*',at)){const end=source.indexOf('*/',at+2);if(end<0)fail();at=end+2;continue;}
      break;
    }
  };
  const quoted=():string=>{
    const quote=source[at++]!,start=at;
    while(at<source.length){
      const ch=source[at++]!;
      if(ch===quote)return source.slice(start,at-1);
      if(ch==='\\'){if(at>=source.length)fail();at++;continue;}
      if(/[\r\n\u2028\u2029]/u.test(ch))fail();
    }
    return fail();
  };
  function template(depth:number):void{
    if(depth>32)fail();
    at++;
    while(at<source.length){
      const ch=source[at++]!;
      if(ch==='\x60')return;
      if(ch==='\\'){if(at>=source.length)fail();at++;continue;}
      if(ch==='$'&&source[at]==='{'){
        at++;let balance=1;
        while(at<source.length&&balance){
          skip();const next=source[at];
          if(next==='"'||next==="'"){quoted();continue;}
          if(next==='\x60'){template(depth+1);continue;}
          if(next==='/')fail();
          if(next==='{')balance++;else if(next==='}')balance--;
          at++;
        }
        if(balance)fail();
      }
    }
    fail();
  }
  let previous:Token|undefined, beforePrevious:Token|undefined;
  const scan=():Token|undefined=>{
    skip();
    if(at>=source.length)return undefined;
    if(++steps>32000)fail();
    const start=at,ch=source[at]!;
    if(ch==='"'||ch==="'"){const value=quoted();return {kind:'quoted',value,start,end:at};}
    if(ch==='\x60'){template(0);return {kind:'opaque',value:'',start,end:at};}
    // Admit the pinned standalone example's bounded member-expression
    // division form; other slash contexts remain ambiguous and fail closed.
    if(ch==='/'){
      if(previous?.kind!=='word'||beforePrevious?.kind!=='punct'||beforePrevious.value!=='.'||!/^\/\s*[A-Za-z_$]/.test(source.slice(at)))fail();
      at++;return {kind:'punct',value:'/',start,end:at};
    }
    const word=/^[A-Za-z_$][A-Za-z0-9_$]*/.exec(source.slice(at))?.[0];
    if(word){at+=word.length;return {kind:'word',value:word,start,end:at};}
    at++;return {kind:'punct',value:ch,start,end:at};
  };
  const token=()=>{const item=scan();beforePrevious=previous;previous=item;return item;};
  const expect=(value:string,kind:Token['kind'])=>{
    const item=token();if(item?.kind!==kind||item.value!==value)fail();return item;
  };
  try{
    expect('import','word');expect('{','punct');expect('tool','word');expect('}','punct');expect('from','word');
    const pkg=token();
    if(pkg?.kind!=='quoted'||!['@opencode/plugin','@opencode-ai/plugin'].includes(pkg.value))return false;
    let item=token(),statementBoundary=true;
    if(item&&item.value!==';'&&!/[\r\n\u2028\u2029]/u.test(source.slice(pkg.end,item.start)))return false;
    if(item?.kind==='punct'&&item.value===';')item=token();
    if(item&&!(item.kind==='word'&&['export','async','function','interface','type','const','let','var','class','import'].includes(item.value)))return false;
    const stack:string[]=[];
    while(item){
      if(!stack.length&&statementBoundary&&item.kind==='word'&&item.value==='export'){
        expect('default','word');expect('tool','word');expect('(','punct');expect('{','punct');
        const declaration=['(','{'];
        for(let part=token();part;part=token()){
          if(part.kind!=='punct')continue;
          if(['{','(','['].includes(part.value)){declaration.push(part.value);if(declaration.length>128)return false;}
          else if(['}',')',']'].includes(part.value)){
            const want=part.value==='}'?'{':part.value===')'?'(':'[';
            if(declaration.pop()!==want)return false;
            if(!declaration.length){
              const tail=token();
              return !tail||(tail.kind==='punct'&&tail.value===';'&&!token());
            }
          }
        }
        return false;
      }
      if(item.kind==='punct'){
        if(['{','(','['].includes(item.value)){stack.push(item.value);if(stack.length>128)return false;}
        else if(['}',')',']'].includes(item.value)){
          const want=item.value==='}'?'{':item.value===')'?'(':'[';
          if(stack.pop()!==want)return false;
        }
      }
      statementBoundary=!stack.length&&item.kind==='punct'&&(item.value==='}'||item.value===';');
      item=token();
    }
    return false;
  }catch{return false;}
}

/** Conservative standalone native command subset. The host can merge YAML
 * name aliases and evaluate template shell blocks; never admit such aliases.
 * Only actual template content determines explicit shell classification. */
export function parseOpenCodeNamedCommand(source:string):{body:string;explicitShell:boolean;ambiguousShell:boolean;hasVariant:boolean}{
  let hasVariant=false;
  if(Buffer.byteLength(source,'utf8')>128*1024||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\uFEFF]/u.test(source))throw new Error('Unsupported OpenCode command text.');
  const lines=source.split(/\r?\n/);
  let body=source;
  if(/^---[ \t]*$/.test(lines[0]??'')){
    const end=lines.findIndex((line,index)=>index>0&&/^---[ \t]*$/.test(line));
    if(end<0||end>128)throw new Error('Unsupported OpenCode frontmatter boundary.');
    const header=lines.slice(1,end).join('\n');
    if(Buffer.byteLength(header,'utf8')>8192)throw new Error('OpenCode command metadata exceeds limit.');
    const doc=parseDocument(header,{strict:true,uniqueKeys:true,schema:'core'});
    if(doc.errors.length||doc.warnings.length||!isMap(doc.contents)||doc.contents.anchor||doc.contents.tag)throw new Error('OpenCode command metadata is ambiguous.');
    for(const pair of doc.contents.items){
      if(!isScalar(pair.key)||pair.key.anchor||pair.key.tag||typeof pair.key.value!=='string'||!isScalar(pair.value)||pair.value.anchor||pair.value.tag)throw new Error('OpenCode command metadata requires literal scalar fields.');
      const key=pair.key.value,value=pair.value.value;
      if(key==='variant')hasVariant=true;
      if(key==='subtask'?typeof value!=='boolean':!['description','agent','model','variant'].includes(key)||typeof value!=='string')throw new Error('Unsupported OpenCode command metadata field or alias.');
    }
    body=lines.slice(end+1).join('\n');
  }else if(/^\s*---/.test(lines[0]??'')){
    throw new Error('Ambiguous OpenCode command metadata delimiter.');
  }
  if(!body.trim())throw new Error('OpenCode command template is empty.');
  return {body,hasVariant,explicitShell:/!\x60[^\x60]+\x60/.test(body),ambiguousShell:/!\s*\x60/.test(body)};
}

export function verifyNativeConfigHealth(
  harness: string,
  kind: CapabilityKind,
  payloads: { path: string; content: Buffer }[]
): NativeConfigHealthReport {
  const checks: NativeConfigHealthCheck[] = [];
  const referencedCredentials = new Set<string>();
  const impliedPermissions = impliedPermissionsForKind(kind,harness);

  for (const payload of payloads) {
    const normalizedPath = payload.path.replaceAll('\\', '/');
    if(harness==='opencode'&&['tool','shell-command','workflow','prompt-command'].includes(kind)){
      try {
        const source=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(payload.content);
        if(!source.trim())throw new Error('Empty OpenCode definition.');
        if(kind==='tool'){
          if(!/^[a-z0-9]+(?:-[a-z0-9]+)*\.(?:ts|js)$/.test(normalizedPath))throw new Error('Expected a direct OpenCode V1 tool module.');
          // A bounded official standalone-tool source shape, not a JS
          // compiler, dependency resolver, or security certificate.
          if(!hasOpenCodeToolDeclaration(source))throw new Error('Unsupported OpenCode standalone tool declaration.');
        }else{
          if(!/^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/.test(normalizedPath))throw new Error('Expected a direct OpenCode Markdown command.');
          const template=parseOpenCodeNamedCommand(source);
          // OpenCode v1.18.35 accepts variant in ConfigCommandV1, but Command.state
          // omits it and SessionPrompt.command forwards only the invocation value.
          // Keep owner files parseable for collision checks. Block new projections.
          if(template.hasVariant){
            checks.push({check:'opencode-native-definition:'+normalizedPath,passed:false,
              detail:'OpenCode ignores variant in command frontmatter. Select the variant at invocation instead.'});
            continue;
          }
          if(kind==='shell-command'?!template.explicitShell:template.ambiguousShell)throw new Error('Explicit OpenCode shell blocks require the shell-command kind.');
        }
        for(const ref of assertNoRawSecrets(source,normalizedPath))referencedCredentials.add(ref);
        checks.push({check:'opencode-native-definition:'+normalizedPath,passed:true,detail:kind==='tool'?'Bounded official standalone tool source shape; host import and execution unverified.':'Native Markdown exact shape; argument expansion can execute shell outside agent permissions. Host invocation remains unverified.'});
      }catch{checks.push({check:'opencode-native-definition:'+normalizedPath,passed:false,detail:'Invalid, unsupported or wrongly classified native OpenCode definition.'});}
      continue;
    }
    if (harness === 'claude' && kind === 'workflow') {
      try {
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*\.js$/.test(normalizedPath)) throw new Error('Claude workflow output must be a direct JS child.');
        const source = new TextDecoder('utf-8',{fatal:true}).decode(payload.content);
        parseClaudeWorkflow(source,normalizedPath.slice(0,-3));
        for (const ref of assertNoRawSecrets(source,normalizedPath)) referencedCredentials.add(ref);
        checks.push({check:'claude-workflow-meta:'+normalizedPath,passed:true,detail:'Literal workflow metadata and exact payload only; body execution and host discovery are unverified.'});
      } catch { checks.push({check:'claude-workflow-meta:'+normalizedPath,passed:false,detail:'Invalid or unsupported Claude workflow metadata.'}); }
      continue;
    }
    if (harness === 'goose' && (kind === 'workflow' || kind === 'prompt-command')) {
      try {
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*\.yaml$/.test(normalizedPath)) throw new Error('Goose recipe output must be a direct YAML child.');
        const source = new TextDecoder('utf-8',{fatal:true}).decode(payload.content);
        const parsed = parseGooseRecipe(source);
        for (const ref of assertNoRawSecrets(parsed,normalizedPath)) referencedCredentials.add(ref);
        for (const ref of assertNoRawSecrets(source,normalizedPath)) referencedCredentials.add(ref);
        checks.push({check:'goose-recipe-schema:'+normalizedPath,passed:true,detail:'Bounded declarative native YAML recipe; host discovery and model execution are unverified.'});
      } catch { checks.push({check:'goose-recipe-schema:'+normalizedPath,passed:false,detail:'Invalid or unsupported declarative Goose recipe.'}); }
      continue;
    }
    if (harness === 'gemini' && (kind === 'workflow' || kind === 'prompt-command')) {
      try {
        if (!normalizedPath.endsWith('.toml')) throw new Error('Gemini command output must be TOML.');
        const parsed = parseGeminiCommand(new TextDecoder('utf-8', { fatal: true }).decode(payload.content));
        for (const ref of assertNoRawSecrets(parsed, normalizedPath)) referencedCredentials.add(ref);
        checks.push({ check: 'gemini-command-schema:' + normalizedPath, passed: true, detail: 'Valid declarative Gemini TOML command without shell or file injection.' });
      } catch {
        checks.push({ check: 'gemini-command-schema:' + normalizedPath, passed: false, detail: 'Invalid, unsupported or unsafe declarative Gemini TOML command.' });
      }
      continue;
    }
    if (harness === 'gemini' && kind === 'subagent') {
      try {
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/.test(normalizedPath)) throw new Error('Invalid Gemini subagent destination.');
        const parsed = parseGeminiSubagent(new TextDecoder('utf-8', { fatal: true }).decode(payload.content), normalizedPath.slice(0, -3));
        for (const ref of assertNoRawSecrets(parsed, normalizedPath)) referencedCredentials.add(ref);
        checks.push({ check: 'gemini-subagent-schema:' + normalizedPath, passed: true, detail: 'Valid local Gemini subagent with explicit bounded tools.' });
      } catch {
        checks.push({ check: 'gemini-subagent-schema:' + normalizedPath, passed: false, detail: 'Invalid, unsupported or unsafe Gemini subagent.' });
      }
      continue;
    }
    if (harness === 'pi' && (kind === 'prompt-command' || kind === 'workflow')) {
      try {
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/.test(normalizedPath)) throw new Error('Pi prompt template must be a direct Markdown child.');
        const parsed = parsePiPrompt(new TextDecoder('utf-8', { fatal: true }).decode(payload.content));
        for (const ref of assertNoRawSecrets(parsed, normalizedPath)) referencedCredentials.add(ref);
        checks.push({ check: 'pi-prompt-schema:' + normalizedPath, passed: true, detail: 'Valid declarative Pi prompt template.' });
      } catch {
        checks.push({ check: 'pi-prompt-schema:' + normalizedPath, passed: false, detail: 'Invalid, unsupported or unsafe Pi prompt template.' });
      }
      continue;
    }
    if(harness==='cursor'&&kind==='rule'){
      try{
        if(!/^[a-z0-9]+(?:-[a-z0-9]+)*\.mdc$/.test(normalizedPath))throw new Error('Cursor rule must target a direct MDC file.');
        const source=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(payload.content);
        parseCursorMdcRule(source);
        for(const ref of assertNoRawSecrets(source,normalizedPath))referencedCredentials.add(ref);
        checks.push({check:'cursor-project-rule:'+normalizedPath,passed:true,detail:'Literal Cursor project MDC metadata and content; native host consumption not observed.'});
      }catch{checks.push({check:'cursor-project-rule:'+normalizedPath,passed:false,detail:'Invalid or unsupported Cursor project rule.'});}
      continue;
    }
    if (harness === 'antigravity' && kind === 'rule') {
      try {
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/.test(normalizedPath)) throw new Error('Antigravity modular rule must be a direct Markdown child.');
        const parsed = parseAntigravityRule(new TextDecoder('utf-8', { fatal: true }).decode(payload.content));
        for (const ref of assertNoRawSecrets(parsed, normalizedPath)) referencedCredentials.add(ref);
        checks.push({ check: 'antigravity-rule-schema:' + normalizedPath, passed: true, detail: 'Valid named Antigravity rule with explicit native trigger.' });
      } catch {
        checks.push({ check: 'antigravity-rule-schema:' + normalizedPath, passed: false, detail: 'Invalid, unsupported or unsafe Antigravity modular rule.' });
      }
      continue;
    }
    if(harness==='pi'&&kind==='rule'){
      try{
        if(normalizedPath!=='AGENTS.md')throw new Error('Pi rule must target AGENTS.md.');
        const text=new TextDecoder('utf-8',{fatal:true}).decode(payload.content);
        if(!/^<!-- harness-buddy-rule:[a-z0-9]+(?:-[a-z0-9]+)*:begin -->\r?$/m.test(text))throw new Error('Managed Pi context rule boundary is missing.');
        for(const ref of assertNoRawSecrets(text,'Pi context rule'))referencedCredentials.add(ref);
        checks.push({check:'pi-context-rule-schema',passed:true,detail:'Plain Pi AGENTS.md with managed declarative rule; actual host context consumption not observed.'});
      }catch{checks.push({check:'pi-context-rule-schema',passed:false,detail:'Invalid or unsafe Pi AGENTS.md context payload.'});}
      continue;
    }
    if (harness === 'goose' && kind === 'rule') {
      try {
        if (normalizedPath !== '.goosehints') throw new Error('Goose rule must target .goosehints.');
        const text = new TextDecoder('utf-8', { fatal: true }).decode(payload.content);
        if (!/^<!-- harness-buddy-rule:[a-z0-9]+(?:-[a-z0-9]+)*:begin -->\r?$/m.test(text)) throw new Error('Managed Goose rule boundary is missing.');
        for (const ref of assertNoRawSecrets(text, 'Goose hints')) referencedCredentials.add(ref);
        checks.push({ check: 'goose-hints-schema', passed: true, detail: 'Plain Goose hints containing a managed declarative rule; Developer extension admission is separate.' });
      } catch {
        checks.push({ check: 'goose-hints-schema', passed: false, detail: 'Invalid, unsupported or unsafe Goose hints payload.' });
      }
      continue;
    }
    const isJson = normalizedPath.endsWith('.json') || normalizedPath.endsWith('.jsonc');
    if (isJson) {
      try {
        const parsed = normalizedPath.endsWith('.jsonc')
          ? parseJsoncObject(payload.content.toString('utf8'), normalizedPath)
          : JSON.parse(payload.content.toString('utf8')) as unknown;
        checks.push({ check: `json-valid:${normalizedPath}`, passed: true, detail: 'Valid JSON document.' });
        try {
          for (const ref of assertNoRawSecrets(parsed, normalizedPath)) referencedCredentials.add(ref);
          checks.push({ check: `no-raw-secrets:${normalizedPath}`, passed: true, detail: 'No raw secret literals detected.' });
        } catch (error) {
          checks.push({ check: `no-raw-secrets:${normalizedPath}`, passed: false, detail: error instanceof Error ? error.message : 'Secret check failed.' });
        }
        if (kind === 'mcp' && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const obj = parsed as Record<string, unknown>;
          const container = harness === 'opencode'
            ? ((obj.mcp as Record<string, unknown> | undefined)?.servers as Record<string, unknown> | undefined)
            : (obj.mcpServers as Record<string, unknown> | undefined);
          const hasValidContainer = Boolean(container && typeof container === 'object' && !Array.isArray(container) && Object.keys(container).length > 0);
          checks.push({ check: `mcp-schema:${normalizedPath}`, passed: hasValidContainer, detail: hasValidContainer ? `Contains ${Object.keys(container!).length} MCP server entry(s).` : 'Missing valid MCP server container.' });
        }
        if (kind === 'lsp' && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const obj = parsed as Record<string, unknown>;
          const container = harness === 'opencode'
            ? (obj.lsp as Record<string, unknown> | undefined)
            : harness === 'claude'
              ? obj
              : (obj.lspServers as Record<string, unknown> | undefined);
          const hasValidContainer = Boolean(container && typeof container === 'object' && !Array.isArray(container) && Object.keys(container).length > 0);
          checks.push({ check: `lsp-schema:${normalizedPath}`, passed: hasValidContainer, detail: hasValidContainer ? `Contains ${Object.keys(container!).length} LSP server entry(s).` : 'Missing valid LSP server container.' });
        }
        if (kind === 'hook' && harness === 'antigravity' && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          try {
            mergeAntigravityHooks({}, parsed as Record<string, unknown>);
            checks.push({ check: `antigravity-hooks-schema:${normalizedPath}`, passed: true, detail: 'Antigravity hooks.json schema verified.' });
          } catch (error) {
            checks.push({ check: `antigravity-hooks-schema:${normalizedPath}`, passed: false, detail: error instanceof Error ? error.message : 'Invalid Antigravity hooks.json.' });
          }
        }
      } catch (error) {
        checks.push({ check: `json-valid:${normalizedPath}`, passed: false, detail: error instanceof Error ? error.message : 'Invalid JSON.' });
      }
    } else {
      const text = payload.content.toString('utf8');
      if (rawSecretLiteral.test(text)) {
        checks.push({ check: `no-raw-secrets:${normalizedPath}`, passed: false, detail: 'Raw secret literal found in payload.' });
      } else {
        checks.push({ check: `payload-clean:${normalizedPath}`, passed: true, detail: 'Payload verified without raw secrets.' });
      }
    }
  }

  if (kind === 'plugin' && harness === 'antigravity') {
    const hasManifest = payloads.some(p => {
      const rel = p.path.replaceAll('\\', '/');
      return rel.endsWith('/plugin.json') || rel === 'plugin.json' || rel.endsWith('/.antigravity-plugin/plugin.json');
    });
    checks.push({ check: 'antigravity-plugin-manifest', passed: hasManifest, detail: hasManifest ? 'plugin.json manifest present.' : 'Missing plugin.json manifest.' });
  }

  return {
    ok: checks.length > 0 && checks.every(c => c.passed),
    checks,
    referencedCredentials: [...referencedCredentials].sort(),
    impliedPermissions
  };
}
