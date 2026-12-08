import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redactSecretsInText } from './native_config.js';
import { dataHome } from './store.js';

export type SecurityPolicyProfile = 'strict' | 'balanced' | 'fast';
export type AuditCategory = 'pre-tool' | 'stop-gate' | 'drift' | 'policy' | 'lsp';
export type GuardDecision = 'allow' | 'ask' | 'deny';

export type ProjectSecurityPolicy = {
  projectKey: string;
  profile: SecurityPolicyProfile;
  requireVerification: boolean;
  blockOutsideWorkspace: boolean;
  enforceTaskGate: boolean;
  updatedAt: string;
};

export type AuditEventRecord = {
  id: string;
  timestamp: string;
  projectKey: string | null;
  harness: string;
  category: AuditCategory;
  action: string;
  decision: string;
  reason: string;
  detail: string | null;
};

export type PreToolEvaluation = {
  decision: GuardDecision;
  profile: SecurityPolicyProfile;
  toolName: string;
  ruleId?: string;
  reason?: string;
};

export type DriftItem = {
  harness: string;
  scope: string;
  capabilityId: string;
  kind: string;
  relativePath: string;
  status: 'clean' | 'drifted' | 'missing';
  expectedSha256: string;
  actualSha256: string | null;
  transaction: string;
};

export type NativeDriftReport = {
  schemaVersion: 1;
  ok: boolean;
  checkedFiles: number;
  cleanCount: number;
  driftedCount: number;
  missingCount: number;
  items: DriftItem[];
};

const auditDbPath = (home: string): string => join(home, 'audit.sqlite');

export function securityProjectKey(projectPath = process.cwd()): string {
  const normalized = resolve(projectPath);
  const physical = existsSync(normalized) ? realpathSync(normalized) : normalized;
  return `proj--${createHash('sha256').update(physical).digest('hex').slice(0, 16)}`;
}

function dbFor(home: string): DatabaseSync {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(auditDbPath(home));
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS audit_events (
      id TEXT PRIMARY KEY,
      timestamp TEXT NOT NULL,
      project_key TEXT,
      harness TEXT NOT NULL,
      category TEXT NOT NULL,
      action TEXT NOT NULL,
      decision TEXT NOT NULL,
      reason TEXT NOT NULL,
      detail TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_events(timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_project ON audit_events(project_key, timestamp DESC);
    CREATE TABLE IF NOT EXISTS project_policies (
      project_key TEXT PRIMARY KEY,
      profile TEXT NOT NULL,
      require_verification INTEGER NOT NULL,
      block_outside_workspace INTEGER NOT NULL,
      enforce_task_gate INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  return db;
}

function readDbFor(home: string): DatabaseSync | null {
  if (!existsSync(auditDbPath(home))) return null;
  return dbFor(home);
}

function defaultsForProfile(profile: SecurityPolicyProfile): {
  requireVerification: boolean;
  blockOutsideWorkspace: boolean;
  enforceTaskGate: boolean;
} {
  if (profile === 'strict') {
    return { requireVerification: true, blockOutsideWorkspace: true, enforceTaskGate: true };
  }
  if (profile === 'fast') {
    return { requireVerification: false, blockOutsideWorkspace: false, enforceTaskGate: false };
  }
  return { requireVerification: false, blockOutsideWorkspace: false, enforceTaskGate: false };
}

export function setProjectSecurityPolicy(options: {
  projectPath?: string;
  profile: SecurityPolicyProfile;
  requireVerification?: boolean;
  blockOutsideWorkspace?: boolean;
  enforceTaskGate?: boolean;
  home?: string;
}): ProjectSecurityPolicy {
  if (!['strict', 'balanced', 'fast'].includes(options.profile)) {
    throw new Error(`Invalid security policy profile: ${options.profile}. Use strict, balanced, or fast.`);
  }
  const home = options.home ?? dataHome();
  const projectKey = securityProjectKey(options.projectPath);
  const defaults = defaultsForProfile(options.profile);
  const requireVerification = options.requireVerification ?? defaults.requireVerification;
  const blockOutsideWorkspace = options.blockOutsideWorkspace ?? defaults.blockOutsideWorkspace;
  const enforceTaskGate = options.enforceTaskGate ?? defaults.enforceTaskGate;
  const updatedAt = new Date().toISOString();

  const db = dbFor(home);
  try {
    db.prepare(`
      INSERT INTO project_policies (project_key, profile, require_verification, block_outside_workspace, enforce_task_gate, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_key) DO UPDATE SET
        profile = excluded.profile,
        require_verification = excluded.require_verification,
        block_outside_workspace = excluded.block_outside_workspace,
        enforce_task_gate = excluded.enforce_task_gate,
        updated_at = excluded.updated_at
    `).run(projectKey, options.profile, requireVerification ? 1 : 0, blockOutsideWorkspace ? 1 : 0, enforceTaskGate ? 1 : 0, updatedAt);
  } finally {
    db.close();
  }
  recordAuditEvent({
    projectPath: options.projectPath ?? process.cwd(),
    harness: 'companion',
    category: 'policy',
    action: 'set-policy',
    decision: options.profile,
    reason: `Project security policy set to ${options.profile}.`,
    detail: `verify=${requireVerification}, confine=${blockOutsideWorkspace}, taskGate=${enforceTaskGate}`,
    home
  });
  return { projectKey, profile: options.profile, requireVerification, blockOutsideWorkspace, enforceTaskGate, updatedAt };
}

export function getProjectSecurityPolicy(projectPath = process.cwd(), home = dataHome()): ProjectSecurityPolicy {
  const projectKey = securityProjectKey(projectPath);
  const db = readDbFor(home);
  if (!db) {
    return { projectKey, profile: 'balanced', ...defaultsForProfile('balanced'), updatedAt: new Date(0).toISOString() };
  }
  try {
    const row = db.prepare('SELECT * FROM project_policies WHERE project_key = ?').get(projectKey) as {
      project_key: string;
      profile: SecurityPolicyProfile;
      require_verification: number;
      block_outside_workspace: number;
      enforce_task_gate: number;
      updated_at: string;
    } | undefined;
    if (!row) {
      return { projectKey, profile: 'balanced', ...defaultsForProfile('balanced'), updatedAt: new Date(0).toISOString() };
    }
    return {
      projectKey: row.project_key,
      profile: row.profile,
      requireVerification: row.require_verification !== 0,
      blockOutsideWorkspace: row.block_outside_workspace !== 0,
      enforceTaskGate: row.enforce_task_gate !== 0,
      updatedAt: row.updated_at
    };
  } finally {
    db.close();
  }
}

export function recordAuditEvent(options: {
  projectPath?: string;
  projectKey?: string;
  harness: string;
  category: AuditCategory;
  action: string;
  decision: string;
  reason: string;
  detail?: string;
  home?: string;
}): AuditEventRecord {
  const home = options.home ?? dataHome();
  const id = `aud--${randomUUID().slice(0, 12)}`;
  const timestamp = new Date().toISOString();
  const projectKey = options.projectKey ?? (options.projectPath ? securityProjectKey(options.projectPath) : null);
  const harness = options.harness.trim().slice(0, 32) || 'unknown';
  const action = redactSecretsInText(options.action.trim()).slice(0, 120);
  const decision = options.decision.trim().slice(0, 32);
  const reason = redactSecretsInText(options.reason.trim()).slice(0, 400);
  const detail = options.detail ? redactSecretsInText(options.detail.trim()).slice(0, 800) : null;

  const db = dbFor(home);
  try {
    db.prepare(`
      INSERT INTO audit_events (id, timestamp, project_key, harness, category, action, decision, reason, detail)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, timestamp, projectKey, harness, options.category, action, decision, reason, detail);
  } finally {
    db.close();
  }
  return { id, timestamp, projectKey, harness, category: options.category, action, decision, reason, detail };
}

export function listAuditEvents(options: {
  projectPath?: string;
  category?: AuditCategory;
  limit?: number;
  home?: string;
} = {}): AuditEventRecord[] {
  const home = options.home ?? dataHome();
  const db = readDbFor(home);
  if (!db) return [];
  try {
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    const pKey = options.projectPath ? securityProjectKey(options.projectPath) : undefined;
    let rows: {
      id: string;
      timestamp: string;
      project_key: string | null;
      harness: string;
      category: AuditCategory;
      action: string;
      decision: string;
      reason: string;
      detail: string | null;
    }[];
    if (pKey && options.category) {
      rows = db.prepare('SELECT * FROM audit_events WHERE project_key = ? AND category = ? ORDER BY timestamp DESC LIMIT ?').all(pKey, options.category, limit) as typeof rows;
    } else if (pKey) {
      rows = db.prepare('SELECT * FROM audit_events WHERE project_key = ? ORDER BY timestamp DESC LIMIT ?').all(pKey, limit) as typeof rows;
    } else if (options.category) {
      rows = db.prepare('SELECT * FROM audit_events WHERE category = ? ORDER BY timestamp DESC LIMIT ?').all(options.category, limit) as typeof rows;
    } else {
      rows = db.prepare('SELECT * FROM audit_events ORDER BY timestamp DESC LIMIT ?').all(limit) as typeof rows;
    }
    return rows.map(r => ({
      id: r.id,
      timestamp: r.timestamp,
      projectKey: r.project_key,
      harness: r.harness,
      category: r.category,
      action: r.action,
      decision: r.decision,
      reason: r.reason,
      detail: r.detail
    }));
  } finally {
    db.close();
  }
}

const shellToolNames = new Set(['run_command', 'bash', 'shell', 'exec_command', 'terminal', 'execute_command', 'run_shell_command']);
const writeToolNames = new Set(['write_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content', 'write', 'edit', 'multiedit', 'create_file', 'replace', 'notebookedit']);

const catastrophicCommandRules: { id: string; pattern: RegExp; reason: string }[] = [
  { id: 'cmd-rm-root-or-home', pattern: /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|-r\s+-f|-f\s+-r)\s+(?:\/(?:\s|$|\*)|~(?:\/|\s|$)|\$HOME(?:\/|\s|$)|\.\.(?:\/|\s|$))/i, reason: 'Blocked catastrophic recursive delete targeting root, home, or parent directory.' },
  { id: 'cmd-pipe-to-shell', pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/i, reason: 'Blocked piping remote script directly into a shell interpreter.' },
  { id: 'cmd-disk-wipe', pattern: /\b(?:mkfs(?:\.[a-z0-9]+)?|wipefs|dd\s+[^\n]*of=\/dev\/(?:sd|nvme|hd|vd|disk))/i, reason: 'Blocked raw block-device formatting or disk overwrite command.' },
  { id: 'cmd-fork-bomb', pattern: /:\(\)\s*\{\s*:\|:\s*&\s*\}\s*;\s*:/, reason: 'Blocked shell fork-bomb pattern.' },
  { id: 'cmd-raw-secret-cli', pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/, reason: 'Blocked raw secret token or private key literal on command line.' }
];

const riskyCommandRules: { id: string; pattern: RegExp; reason: string }[] = [
  { id: 'cmd-git-force-push', pattern: /\bgit\s+push\b[^\n]*(?:--force(?:-with-lease)?|\s-f(?:\s|$))/i, reason: 'Force-pushing git history requires explicit confirmation.' },
  { id: 'cmd-git-hard-reset', pattern: /\bgit\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*f[a-zA-Z]*d|clean\s+-[a-zA-Z]*d[a-zA-Z]*f)/i, reason: 'Destructive git reset/clean discards uncommitted work.' },
  { id: 'cmd-sql-destructive', pattern: /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i, reason: 'Destructive SQL schema/data command requires confirmation.' },
  { id: 'cmd-chmod-777', pattern: /\bchmod\s+(?:-R\s+)?0?777\b/, reason: 'World-writable chmod 777 is discouraged.' }
];

const hardSensitiveFilePattern = /(?:^|\/)(?:\.ssh\/|id_(?:rsa|ed25519|ecdsa)(?:\.pub)?$|\.aws\/credentials$|\.npmrc$|\.pypirc$|\.netrc$|[^/]*private[-_]?key[^/]*$)/i;
const envOrSecretFilePattern = /(?:^|\/)(?:\.env(?:\.[^/]+)?$|credentials?(?:\.[^/]+)?$|secrets?(?:\.[^/]+)?$)/i;

function extractCommandString(args: Record<string, unknown>): string {
  for (const key of ['CommandLine', 'command', 'cmd', 'script']) {
    if (typeof args[key] === 'string' && args[key].trim()) return args[key] as string;
  }
  return '';
}

function extractTargetPath(args: Record<string, unknown>): string {
  for (const key of ['Path', 'TargetFile', 'file_path', 'path', 'filePath', 'target']) {
    if (typeof args[key] === 'string' && args[key].trim()) return args[key] as string;
  }
  return '';
}

function extractWrittenContent(args: Record<string, unknown>): string {
  const chunks: string[] = [];
  for (const key of ['Content', 'Replacement', 'ReplacementContent', 'content', 'new_string', 'new_str']) {
    if (typeof args[key] === 'string' && args[key]) chunks.push(args[key] as string);
  }
  if (Array.isArray(args.Edits)) {
    for (const edit of args.Edits) {
      if (edit && typeof edit === 'object' && typeof (edit as { Replacement?: unknown }).Replacement === 'string') {
        chunks.push((edit as { Replacement: string }).Replacement);
      }
    }
  }
  return chunks.join('\n');
}

/**
 * Deterministic PreToolUse guardrail evaluator supporting Antigravity, Claude Code, and Gemini CLI.
 * Evaluates shell commands and file writes against the project's policy profile and logs blocks/prompts.
 */
export function evaluatePreToolUse(
  harness: string,
  payload: {
    toolCall?: { name?: unknown; args?: unknown };
    tool_name?: unknown;
    tool_input?: unknown;
    cwd?: unknown;
    workspacePaths?: unknown;
  },
  home = dataHome()
): PreToolEvaluation {
  const rawName = typeof payload.toolCall?.name === 'string'
    ? payload.toolCall.name
    : typeof payload.tool_name === 'string'
      ? payload.tool_name
      : '';
  const normalizedName = rawName.toLowerCase().replace(/[^a-z_]/g, '');
  const args = (payload.toolCall?.args && typeof payload.toolCall.args === 'object'
    ? payload.toolCall.args
    : payload.tool_input && typeof payload.tool_input === 'object'
      ? payload.tool_input
      : {}) as Record<string, unknown>;
  const cwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd : process.cwd();
  const policy = getProjectSecurityPolicy(cwd, home);

  const finalize = (decision: GuardDecision, ruleId?: string, reason?: string, detail?: string): PreToolEvaluation => {
    if (decision !== 'allow') {
      recordAuditEvent({
        projectPath: cwd,
        harness,
        category: 'pre-tool',
        action: `${rawName || 'tool'}:${ruleId ?? 'guard'}`,
        decision,
        reason: reason ?? 'Blocked by Companion security guardrail.',
        ...(detail ? { detail } : {}),
        home
      });
    }
    return {
      decision,
      profile: policy.profile,
      toolName: rawName,
      ...(ruleId ? { ruleId } : {}),
      ...(reason ? { reason } : {})
    };
  };

  if (shellToolNames.has(normalizedName)) {
    const cmd = extractCommandString(args);
    if (cmd) {
      for (const rule of catastrophicCommandRules) {
        if (rule.pattern.test(cmd)) {
          return finalize('deny', rule.id, rule.reason, cmd.slice(0, 200));
        }
      }
      for (const rule of riskyCommandRules) {
        if (rule.pattern.test(cmd)) {
          if (policy.profile === 'fast') return finalize('allow');
          return finalize(policy.profile === 'strict' ? 'deny' : 'ask', rule.id, rule.reason, cmd.slice(0, 200));
        }
      }
    }
    return finalize('allow');
  }

  if (writeToolNames.has(normalizedName)) {
    const targetPath = extractTargetPath(args);
    const written = extractWrittenContent(args);
    if (written && /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(written)) {
      return finalize('deny', 'write-raw-secret', 'Blocked writing a raw secret token or private key into a file; use an environment variable reference instead.', basename(targetPath || 'file'));
    }
    if (targetPath) {
      const normalizedSlashes = targetPath.replaceAll('\\', '/');
      if (hardSensitiveFilePattern.test(normalizedSlashes)) {
        return finalize(policy.profile === 'fast' ? 'ask' : 'deny', 'write-credential-file', `Blocked modifying sensitive credential/key file (${basename(targetPath)}).`, basename(targetPath));
      }
      if (envOrSecretFilePattern.test(normalizedSlashes)) {
        if (policy.profile === 'strict') {
          return finalize('deny', 'write-env-strict', `Strict policy blocks modifying ${basename(targetPath)}.`, basename(targetPath));
        }
        if (policy.profile === 'balanced') {
          return finalize('ask', 'write-env-balanced', `Modifying secret/env file (${basename(targetPath)}) requires confirmation.`, basename(targetPath));
        }
      }
      if (policy.blockOutsideWorkspace) {
        const roots = [
          resolve(cwd),
          ...(Array.isArray(payload.workspacePaths) ? payload.workspacePaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map(p => resolve(p)) : [])
        ];
        const resolvedTarget = resolve(cwd, targetPath);
        const insideAny = roots.some(root => resolvedTarget === root || resolvedTarget.startsWith(`${root}${sep}`));
        if (!insideAny) {
          return finalize('deny', 'write-outside-workspace', `Strict workspace confinement blocked writing outside project workspace (${basename(targetPath)}).`, basename(targetPath));
        }
      }
    }
    return finalize('allow');
  }

  return finalize('allow');
}

export function formatPreToolHookOutput(
  harness: 'antigravity' | 'claude' | 'gemini',
  payload: {
    toolCall?: { name?: unknown; args?: unknown };
    tool_name?: unknown;
    tool_input?: unknown;
    cwd?: unknown;
    workspacePaths?: unknown;
  },
  home = dataHome()
): Record<string, unknown> {
  const result = evaluatePreToolUse(harness, payload, home);
  if (result.decision === 'allow') return {};
  const reason = `Companion security guardrail (${result.profile}${result.ruleId ? `/${result.ruleId}` : ''}): ${result.reason ?? 'Tool invocation blocked.'}`;
  if (harness === 'gemini') {
    // Gemini BeforeTool hooks only support allow|deny, so a confirmation request is a conservative deny.
    return { decision: 'deny', reason: result.decision === 'ask' ? `${reason} Confirmation is not available in this harness; ask the user or relax the project policy (guard policy set --profile fast).` : reason };
  }
  if (harness === 'claude') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: result.decision,
        permissionDecisionReason: reason
      }
    };
  }
  return {
    decision: result.decision,
    reason
  };
}

type StoredWiringSnapshot = {
  version: 1;
  id: string;
  kind: string;
  harness: string;
  scope?: string;
  homeDir: string;
  target: string;
  createdAt: string;
  operation?: string;
  files?: { path: string; afterSha256?: string }[];
};

/**
 * Native Drift & Tamper Watchdog (`companion doctor`).
 * Compares the latest managed wiring snapshots on disk against their recorded SHA-256 digests.
 */
export function checkNativeDrift(home = dataHome()): NativeDriftReport {
  const backupDir = join(home, 'backups');
  if (!existsSync(backupDir)) {
    return { schemaVersion: 1, ok: true, checkedFiles: 0, cleanCount: 0, driftedCount: 0, missingCount: 0, items: [] };
  }

  const snapshots: { transaction: string; data: StoredWiringSnapshot }[] = [];
  for (const entry of readdirSync(backupDir)) {
    if (!entry.startsWith('capability-wire-') || !entry.endsWith('.json')) continue;
    const full = join(backupDir, entry);
    try {
      if (lstatSync(full).isSymbolicLink()) continue;
      const parsed = JSON.parse(readFileSync(full, 'utf8')) as StoredWiringSnapshot;
      if (parsed && parsed.version === 1 && Array.isArray(parsed.files) && parsed.target && parsed.operation !== 'plugin-state') {
        const tx = entry.slice('capability-wire-'.length, -'.json'.length);
        snapshots.push({ transaction: tx, data: parsed });
      }
    } catch { /* ignore unreadable backup */ }
  }

  // Sort oldest -> newest so latest wiring transaction wins per managed destination path.
  snapshots.sort((a, b) => a.data.createdAt.localeCompare(b.data.createdAt));
  const latestByFile = new Map<string, {
    transaction: string;
    harness: string;
    scope: string;
    capabilityId: string;
    kind: string;
    fullPath: string;
    relativePath: string;
    expectedSha256: string;
  }>();

  for (const snap of snapshots) {
    for (const file of snap.data.files ?? []) {
      if (!file.afterSha256) continue;
      const fullPath = resolve(snap.data.target, file.path);
      const rel = relative(snap.data.homeDir, fullPath).split(sep).join('/');
      latestByFile.set(fullPath, {
        transaction: snap.transaction,
        harness: snap.data.harness,
        scope: snap.data.scope ?? 'global',
        capabilityId: snap.data.id,
        kind: snap.data.kind,
        fullPath,
        relativePath: rel.startsWith('..') ? basename(fullPath) : rel,
        expectedSha256: file.afterSha256
      });
    }
  }

  const items: DriftItem[] = [];
  let cleanCount = 0;
  let driftedCount = 0;
  let missingCount = 0;

  for (const entry of latestByFile.values()) {
    if (!existsSync(entry.fullPath)) {
      missingCount++;
      items.push({
        harness: entry.harness,
        scope: entry.scope,
        capabilityId: entry.capabilityId,
        kind: entry.kind,
        relativePath: entry.relativePath,
        status: 'missing',
        expectedSha256: entry.expectedSha256,
        actualSha256: null,
        transaction: entry.transaction
      });
      continue;
    }
    const actualSha256 = createHash('sha256').update(readFileSync(entry.fullPath)).digest('hex');
    if (actualSha256 === entry.expectedSha256) {
      cleanCount++;
      items.push({
        harness: entry.harness,
        scope: entry.scope,
        capabilityId: entry.capabilityId,
        kind: entry.kind,
        relativePath: entry.relativePath,
        status: 'clean',
        expectedSha256: entry.expectedSha256,
        actualSha256,
        transaction: entry.transaction
      });
    } else {
      driftedCount++;
      items.push({
        harness: entry.harness,
        scope: entry.scope,
        capabilityId: entry.capabilityId,
        kind: entry.kind,
        relativePath: entry.relativePath,
        status: 'drifted',
        expectedSha256: entry.expectedSha256,
        actualSha256,
        transaction: entry.transaction
      });
    }
  }

  const ok = driftedCount === 0 && missingCount === 0;
  if (!ok) {
    recordAuditEvent({
      harness: 'companion',
      category: 'drift',
      action: 'companion-doctor',
      decision: 'drift',
      reason: `Detected ${driftedCount} drifted and ${missingCount} missing managed native config file(s).`,
      detail: items.filter(i => i.status !== 'clean').slice(0, 10).map(i => `${i.harness}:${i.relativePath}=${i.status}`).join(', '),
      home
    });
  }

  return {
    schemaVersion: 1,
    ok,
    checkedFiles: items.length,
    cleanCount,
    driftedCount,
    missingCount,
    items
  };
}
