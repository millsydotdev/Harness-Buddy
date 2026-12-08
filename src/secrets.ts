import { execFileSync } from 'node:child_process';
import { findExecutable } from './harness.js';

export type SecretProvider = 'env' | 'keyring' | 'op' | 'vault';

export type ParsedSecretRef =
  | { provider: 'env'; varName: string }
  | { provider: 'keyring'; service: string; account: string }
  | { provider: 'op'; vault: string; item: string; field: string }
  | { provider: 'vault'; path: string; field: string };

export type SecretExecFn = (command: string, args: string[], timeoutMs: number) => string;

const safeSegment = /^[A-Za-z0-9._:-]{1,128}$/;
const safeEnvName = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

const defaultExec: SecretExecFn = (command, args, timeoutMs) => execFileSync(command, args, {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
  timeout: timeoutMs,
  shell: false
}).trim();

/**
 * Parses a secret reference (`${ENV}`, `{env:ENV}`, `secret://env/...`,
 * `secret://keyring/<service>/<account>`, `secret://op/<vault>/<item>/<field>`,
 * `secret://vault/<path>#<field>`). Returns null if `raw` is not a secret reference.
 */
export function parseSecretReference(raw: string): ParsedSecretRef | null {
  const trimmed = raw.trim();
  const envMatch = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(trimmed)
    ?? /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(trimmed);
  if (envMatch?.[1]) {
    return { provider: 'env', varName: envMatch[1] };
  }
  if (!trimmed.startsWith('secret://')) return null;
  const body = trimmed.slice('secret://'.length);
  const slashIdx = body.indexOf('/');
  if (slashIdx <= 0) throw new Error(`Invalid secret URI: ${trimmed}`);
  const provider = body.slice(0, slashIdx).toLowerCase();
  const rest = body.slice(slashIdx + 1);

  if (provider === 'env') {
    if (!safeEnvName.test(rest)) throw new Error(`Invalid secret://env variable name: ${rest}`);
    return { provider: 'env', varName: rest };
  }
  if (provider === 'keyring') {
    const parts = rest.split('/');
    if (parts.length !== 2 || !safeSegment.test(parts[0]!) || !safeSegment.test(parts[1]!)) {
      throw new Error('secret://keyring URI must have the form secret://keyring/<service>/<account>.');
    }
    return { provider: 'keyring', service: parts[0]!, account: parts[1]! };
  }
  if (provider === 'op') {
    const parts = rest.split('/');
    if (parts.length !== 3 || parts.some(p => !safeSegment.test(p))) {
      throw new Error('secret://op URI must have the form secret://op/<vault>/<item>/<field>.');
    }
    return { provider: 'op', vault: parts[0]!, item: parts[1]!, field: parts[2]! };
  }
  if (provider === 'vault') {
    const hashIdx = rest.indexOf('#');
    if (hashIdx <= 0 || hashIdx === rest.length - 1) {
      throw new Error('secret://vault URI must have the form secret://vault/<mount/path>#<field>.');
    }
    const path = rest.slice(0, hashIdx);
    const field = rest.slice(hashIdx + 1);
    const segments = path.split('/');
    if (segments.length < 2 || segments.some(s => !safeSegment.test(s)) || !safeSegment.test(field)) {
      throw new Error('Invalid secret://vault path or field segment.');
    }
    return { provider: 'vault', path, field };
  }
  throw new Error(`Unsupported secret URI provider: ${provider}`);
}

/**
 * Resolves a single secret reference at runtime without persisting or logging its value.
 */
export function resolveSecretReference(
  raw: string,
  options: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    timeoutMs?: number;
    exec?: SecretExecFn;
  } = {}
): string | undefined {
  const parsed = parseSecretReference(raw);
  if (!parsed) return raw;
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const timeoutMs = Math.max(500, Math.min(15_000, options.timeoutMs ?? 5000));
  const run = options.exec ?? defaultExec;

  if (parsed.provider === 'env') {
    return env[parsed.varName];
  }
  if (parsed.provider === 'keyring') {
    if (platform === 'darwin') {
      return run('security', ['find-generic-password', '-s', parsed.service, '-a', parsed.account, '-w'], timeoutMs);
    }
    if (platform === 'linux') {
      return run('secret-tool', ['lookup', 'service', parsed.service, 'account', parsed.account], timeoutMs);
    }
    if (platform === 'win32') {
      const target = `${parsed.service}:${parsed.account}`.replace(/'/g, "''");
      const psScript = [
        "$sig = '[DllImport(\"advapi32.dll\", SetLastError=true, CharSet=CharSet.Unicode)] public static extern bool CredRead(string target, int type, int reservedFlag, out IntPtr credentialPtr); [DllImport(\"advapi32.dll\")] public static extern void CredFree(IntPtr cred); [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct CREDENTIAL { public int Flags; public int Type; public string TargetName; public string Comment; public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist; public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName; }';",
        "$t = Add-Type -MemberDefinition $sig -Name WinCred -Namespace SkillManager -PassThru;",
        `$ptr = [IntPtr]::Zero; if (-not $t::CredRead('${target}', 1, 0, [ref]$ptr)) { throw 'Credential not found'; }`,
        "try { $c = [Runtime.InteropServices.Marshal]::PtrToStructure($ptr, [Type]($t.GetNestedType('CREDENTIAL'))); if ($c.CredentialBlob -eq [IntPtr]::Zero -or $c.CredentialBlobSize -le 0) { '' } else { [Runtime.InteropServices.Marshal]::PtrToStringUni($c.CredentialBlob, [int]($c.CredentialBlobSize / 2)) } } finally { $t::CredFree($ptr) }"
      ].join(' ');
      return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], timeoutMs);
    }
    throw new Error(`OS keyring lookup is not natively supported on platform ${platform}; use env, op, or vault.`);
  }
  if (parsed.provider === 'op') {
    return run('op', ['read', `op://${parsed.vault}/${parsed.item}/${parsed.field}`], timeoutMs);
  }
  return run('vault', ['kv', 'get', `-field=${parsed.field}`, parsed.path], timeoutMs);
}

/**
 * Resolves a map of environment variables or HTTP headers containing `${ENV}`, `{env:ENV}`,
 * or `secret://...` references (including `Bearer secret://...` prefixes).
 */
export function resolveSecretMap(
  map?: Record<string, string>,
  options: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    timeoutMs?: number;
    exec?: SecretExecFn;
  } = {}
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!map) return out;
  for (const [k, raw] of Object.entries(map)) {
    const bearerMatch = /^(Bearer\s+)(.+)$/i.exec(raw.trim());
    if (bearerMatch) {
      const resolved = resolveSecretReference(bearerMatch[2]!, options);
      if (resolved !== undefined) out[k] = `${bearerMatch[1]!}${resolved}`;
    } else {
      const resolved = resolveSecretReference(raw, options);
      if (resolved !== undefined) out[k] = resolved;
    }
  }
  return out;
}

/**
 * Reports which local OS Keyring and secret manager CLIs are available on PATH.
 */
export function listSecretBackends(platform = process.platform): {
  provider: SecretProvider;
  command: string | null;
  available: boolean;
  uriExample: string;
}[] {
  const keyringBin = platform === 'darwin' ? 'security' : platform === 'linux' ? 'secret-tool' : platform === 'win32' ? 'powershell.exe' : null;
  return [
    { provider: 'env', command: null, available: true, uriExample: 'secret://env/MY_API_KEY' },
    { provider: 'keyring', command: keyringBin, available: Boolean(keyringBin && findExecutable(keyringBin)), uriExample: 'secret://keyring/skill-manager/github-token' },
    { provider: 'op', command: 'op', available: Boolean(findExecutable('op')), uriExample: 'secret://op/Personal/GitHub/token' },
    { provider: 'vault', command: 'vault', available: Boolean(findExecutable('vault')), uriExample: 'secret://vault/secret/app#api_key' }
  ];
}
