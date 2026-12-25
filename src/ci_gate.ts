import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { previewProjectBlueprint } from './blueprints.js';
import { lintSkillDirectory } from './collections_lint.js';
import { checkGoalAndVerificationGate } from './goals.js';
import { checkNativeDrift } from './security_guard.js';
import { verifyDirectorySignature } from './signatures.js';
import { dataHome } from './store.js';

export type CiGateCheck = {
  name: string;
  passed: boolean;
  severity: 'error' | 'warning';
  detail: string;
};

export type CiGateReport = {
  schemaVersion: 1;
  passed: boolean;
  checks: CiGateCheck[];
  failures: string[];
};

const skippedDirs = new Set(['.git', 'node_modules', 'dist', '.cache', '__pycache__', '.next', 'target', 'build']);
const rawSecretPattern = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/;
const binaryExt = /\.(?:png|jpg|jpeg|gif|webp|ico|pdf|zip|tgz|gz|tar|woff2?|ttf|eot|sqlite|db|exe|dll|so|dylib|wasm|mp3|mp4|wav|ogg)$/i;
const testFixtureFile = /(?:^|\/)(?:__tests__|fixtures)\/|(?:\.test|\.spec)\.[cm]?[jt]sx?$/i;

function scanRepoForRawSecrets(root: string, options: { maxFiles?: number; includeTests?: boolean } = {}): string[] {
  const maxFiles = options.maxFiles ?? 1500;
  const includeTests = options.includeTests === true;
  const hits: string[] = [];
  let scanned = 0;
  const walk = (dir: string): void => {
    if (scanned >= maxFiles || hits.length >= 20) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (scanned >= maxFiles || hits.length >= 20) break;
      if (skippedDirs.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.isFile() || binaryExt.test(entry.name)) continue;
      const rel = relative(root, full).split(sep).join('/');
      if (!includeTests && testFixtureFile.test(rel)) continue;
      scanned++;
      try {
        const stat = lstatSync(full);
        if (stat.size > 512 * 1024) continue;
        const text = readFileSync(full, 'utf8');
        if (rawSecretPattern.test(text)) {
          hits.push(rel);
        }
      } catch { /* skip unreadable file */ }
    }
  };
  walk(root);
  return hits;
}

/**
 * One-command pre-commit & CI governance gate (`companion ci-gate`).
 * Runs raw-secret scan, blueprint/lockfile alignment, optional Ed25519 signature check,
 * optional skill directory lint, optional native drift check, and optional goal/verification gate.
 */
export function runCiGovernanceGate(options: {
  projectPath?: string;
  strictLock?: boolean;
  requireSignature?: boolean;
  checkDrift?: boolean;
  checkGoals?: boolean;
  includeTests?: boolean;
  lintDir?: string;
  home?: string;
} = {}): CiGateReport {
  const root = resolve(options.projectPath ?? process.cwd());
  const home = options.home ?? dataHome();
  const checks: CiGateCheck[] = [];

  // 1. Raw secret scan
  const secretHits = scanRepoForRawSecrets(root, { includeTests: options.includeTests === true });
  checks.push({
    name: 'secret-scan',
    passed: secretHits.length === 0,
    severity: 'error',
    detail: secretHits.length === 0 ? 'No raw secret tokens or private keys detected.' : `Potential raw secret literal found in: ${secretHits.join(', ')}`
  });

  // 2. Blueprint & lockfile check
  try {
    const bp = previewProjectBlueprint(root, home);
    if (bp.present) {
      const hashOk = bp.hashMismatches.length === 0;
      const lockOk = !options.strictLock || (bp.lockfilePresent && bp.lockfileInSync && bp.untrusted.length === 0);
      checks.push({
        name: 'blueprint-lock',
        passed: hashOk && lockOk,
        severity: 'error',
        detail: !hashOk
          ? `Lockfile SHA-256 mismatch: ${bp.hashMismatches.map(m => `${m.kind}/${m.name}`).join(', ')}`
          : !lockOk
            ? `Strict lock check failed (lockfilePresent=${bp.lockfilePresent}, inSync=${bp.lockfileInSync}, untrusted=${bp.untrusted.length}).`
            : `Blueprint "${bp.blueprintName}" aligned (${bp.matched.length} matched).`
      });
    } else if (options.strictLock) {
      checks.push({ name: 'blueprint-lock', passed: false, severity: 'error', detail: 'Strict lock requested but companion.json is missing.' });
    } else {
      checks.push({ name: 'blueprint-lock', passed: true, severity: 'warning', detail: 'No companion.json present; skipped.' });
    }
  } catch (err) {
    checks.push({ name: 'blueprint-lock', passed: false, severity: 'error', detail: err instanceof Error ? err.message : 'Blueprint validation failed.' });
  }

  // 3. Publisher signature check (when companion.sig.json exists or --require-signature is set)
  const sig = verifyDirectorySignature(root, home);
  if (sig.present || options.requireSignature) {
    checks.push({
      name: 'publisher-signature',
      passed: sig.verified,
      severity: 'error',
      detail: sig.reason
    });
  }

  // 4. Skill lint (when --lint-dir passed or ./skills exists)
  const lintTarget = options.lintDir ? resolve(root, options.lintDir) : (existsSync(join(root, 'skills')) ? join(root, 'skills') : null);
  if (lintTarget && existsSync(lintTarget)) {
    const skillDirs: string[] = [];
    if (existsSync(join(lintTarget, 'SKILL.md'))) {
      skillDirs.push(lintTarget);
    } else {
      for (const entry of readdirSync(lintTarget, { withFileTypes: true })) {
        if (entry.isDirectory() && existsSync(join(lintTarget, entry.name, 'SKILL.md'))) {
          skillDirs.push(join(lintTarget, entry.name));
        }
      }
    }
    const lintErrors: string[] = [];
    for (const dir of skillDirs) {
      const res = lintSkillDirectory(dir);
      if (!res.ok) {
        lintErrors.push(`${relative(root, dir)}: ${res.errors.join(', ')}`);
      }
    }
    checks.push({
      name: 'skill-lint',
      passed: lintErrors.length === 0,
      severity: 'error',
      detail: lintErrors.length === 0 ? `Linted ${skillDirs.length} skill package(s) cleanly.` : lintErrors.join('; ')
    });
  }

  // 5. Optional native drift watchdog
  if (options.checkDrift) {
    const drift = checkNativeDrift(home,{projectRoot:root});
    checks.push({
      name: 'native-drift',
      passed: drift.ok,
      severity: 'error',
      detail: drift.ok ? `All ${drift.checkedFiles} managed native file(s) clean.` : `${drift.driftedCount} drifted, ${drift.missingCount} missing native config file(s).`
    });
  }

  // 6. Optional goal & verification gate
  if (options.checkGoals) {
    const gate = checkGoalAndVerificationGate(root, home);
    checks.push({
      name: 'goal-gate',
      passed: gate.allowed,
      severity: 'error',
      detail: gate.allowed ? 'Goal & verification completion gate passed.' : gate.reasons.join('; ')
    });
  }

  const failures = checks.filter(c => !c.passed && c.severity === 'error').map(c => `${c.name}: ${c.detail}`);
  return {
    schemaVersion: 1,
    passed: failures.length === 0,
    checks,
    failures
  };
}

const HOOK_BEGIN = '# harness-buddy-ci-gate:begin';
const HOOK_END = '# harness-buddy-ci-gate:end';

/**
 * Installs a non-destructive pre-commit hook block inside `.git/hooks/pre-commit`.
 */
export function installGitPreCommitHook(projectPath = process.cwd(), options: { strictLock?: boolean; dryRun?: boolean } = {}): {
  path: string;
  action: 'added' | 'updated' | 'would-add' | 'already-configured';
} {
  const root = resolve(projectPath);
  const gitDir = join(root, '.git');
  if (!existsSync(gitDir)) throw new Error('No .git directory found in project root.');
  const hooksDir = join(gitDir, 'hooks');
  const hookPath = join(hooksDir, 'pre-commit');
  const cmd = `harness-buddy companion ci-gate${options.strictLock ? ' --strict-lock' : ''}`;
  const block = `${HOOK_BEGIN}\n${cmd} || exit 1\n${HOOK_END}`;

  const existing = existsSync(hookPath) ? readFileSync(hookPath, 'utf8') : '';
  let next: string;
  let hadPrev = false;
  if (existing.includes(HOOK_BEGIN) && existing.includes(HOOK_END)) {
    hadPrev = true;
    const s = existing.indexOf(HOOK_BEGIN);
    const e = existing.indexOf(HOOK_END) + HOOK_END.length;
    next = `${existing.slice(0, s)}${block}${existing.slice(e)}`;
  } else if (existing.trim()) {
    next = `${existing.trimEnd()}\n\n${block}\n`;
  } else {
    next = `#!/bin/sh\n${block}\n`;
  }

  if (next === existing) return { path: hookPath, action: 'already-configured' };
  if (options.dryRun) return { path: hookPath, action: 'would-add' };
  mkdirSync(hooksDir, { recursive: true, mode: 0o755 });
  writeFileSync(hookPath, next, { mode: 0o755 });
  try { chmodSync(hookPath, 0o755); } catch { /* Windows no-op */ }
  return { path: hookPath, action: hadPrev ? 'updated' : 'added' };
}
