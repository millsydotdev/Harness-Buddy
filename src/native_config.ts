import type { CapabilityKind } from './types.js';

const rawSecretLiteral = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/;
const sensitiveKeyName = /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|client[_-]?secret|secret|token|authorization|x-api-key|bearer|credential)/i;
const credentialReferencePattern = /^(?:\$\{[A-Za-z_][A-Za-z0-9_]*\}|\{env:[A-Za-z_][A-Za-z0-9_]*\}|secret:\/\/[A-Za-z0-9._/-]+)$/;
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
      if (rawSecretLiteral.test(node)) {
        throw new Error(`Raw secret literal rejected at ${currentPath}; use an environment reference such as \${ENV_VAR}.`);
      }
      for (const match of node.matchAll(envVarExtraction)) {
        const ref = match[1] ?? match[2];
        if (ref) refs.add(ref);
      }
      if (keyName && sensitiveKeyName.test(keyName)) {
        const trimmed = node.trim();
        const withoutBearer = trimmed.replace(/^Bearer\s+/i, '');
        if (trimmed.length >= 6 && !credentialReferencePattern.test(trimmed) && !credentialReferencePattern.test(withoutBearer)) {
          throw new Error(`Credential key "${currentPath}" must use a secret reference (e.g. \${ENV_VAR} or {env:ENV_VAR}), not a raw literal.`);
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
  return text
    .replace(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/g, '[REDACTED_TOKEN]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret|secret|token|authorization)\s*[:=]\s*["']?)(?!\$\{|\{env:|secret:\/\/)[^\s"',}]{8,}/gi, '$1[REDACTED]');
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

export function impliedPermissionsForKind(kind: CapabilityKind): string[] {
  switch (kind) {
    case 'skill':
      return ['data-only:instructions-on-demand'];
    case 'rule':
      return ['prompt-scope:always-on-or-directory-rule'];
    case 'workflow':
    case 'prompt-command':
      return ['prompt-scope:invoked-workflow-template'];
    case 'shell-command':
      return ['executable:shell-command-invocation'];
    case 'tool':
      return ['executable:harness-tool-module'];
    case 'hook':
      return ['executable:lifecycle-hook-command'];
    case 'mcp':
      return ['executable:mcp-server-process-or-remote-endpoint'];
    case 'plugin':
      return ['bundle:native-plugin-assets-and-declared-hooks-or-mcp'];
    case 'agent':
    case 'subagent':
      return ['disabled-by-policy:delegation-not-permitted'];
  }
}

/**
 * Harmless, isolated verification of rendered native config payloads before or after staging.
 * Never executes third-party commands and never touches live credentials or network endpoints.
 */
export function verifyNativeConfigHealth(
  harness: string,
  kind: CapabilityKind,
  payloads: { path: string; content: Buffer }[]
): NativeConfigHealthReport {
  const checks: NativeConfigHealthCheck[] = [];
  const referencedCredentials = new Set<string>();
  const impliedPermissions = impliedPermissionsForKind(kind);

  for (const payload of payloads) {
    const normalizedPath = payload.path.replaceAll('\\', '/');
    const isJson = normalizedPath.endsWith('.json');
    if (isJson) {
      try {
        const parsed = JSON.parse(payload.content.toString('utf8')) as unknown;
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
