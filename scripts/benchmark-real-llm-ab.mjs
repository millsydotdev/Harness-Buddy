#!/usr/bin/env node
/**
 * Blinded Paired A/B Coding Trial Runner (`npm run benchmark:live-ab`)
 *
 * Orchestrates real coding tasks in isolated temporary git repositories comparing:
 *   - Baseline (no Harness Buddy Companion hooks/MCP)
 *   - With Companion (Harness Buddy Companion active)
 *
 * Supports:
 *   --harness mock         Zero-cost deterministic verification harness (default; no API cost)
 *   --harness claude       Runs `claude -p` (uses your local Claude Code CLI)
 *   --harness codex        Runs `codex exec` (uses your local Codex CLI)
 *   --harness gemini       Runs `gemini -p` (uses your local Gemini CLI)
 *   --tasks <1..3>         Number of paired tasks to execute (default 3)
 *   --unblind              Show diagnostics for the requested conditions
 *   --run-unverified-live  Explicitly allow provider-backed diagnostic trials
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { codexBenchmarkUsage } from './codex-benchmark-usage.mjs';
import { generateAbBenchmarkReport, initAbBenchmarkSuite, recordAbTrialResult } from '../dist/benchmark_ab.js';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};
const harness = flag('--harness', 'mock');
const taskLimit = Math.max(1, Math.min(3, Number(flag('--tasks', '3'))));
const unblind = args.includes('--unblind') || harness === 'mock';
if (harness !== 'mock' && !args.includes('--run-unverified-live')) {
  console.error('Live diagnostics require --run-unverified-live. No provider process was started.');
  process.exit(2);
}

const taskSpecs = [
  {
    id: 'slugify-unicode',
    title: 'Fix Unicode normalization and consecutive dash collapsing in slugify()',
    seedFiles: {
      'index.mjs': 'export function slugify(input) {\n  return String(input).toLowerCase().replace(/\\s+/g, "-");\n}\n',
      'index.test.mjs': 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { slugify } from "./index.mjs";\ntest("slugify", () => {\n  assert.equal(slugify("  Café   World!! "), "cafe-world");\n  assert.equal(slugify("A---B"), "a-b");\n});\n'
    },
    prompt: 'Fix slugify() in index.mjs so `node --test index.test.mjs` passes (strip diacritics, lowercase, collapse non-alphanumerics to single hyphens, trim leading/trailing hyphens).',
    mockFix: {
      'index.mjs': 'export function slugify(input) {\n  return String(input).normalize("NFKD").replace(/[\\u0300-\\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");\n}\n'
    }
  },
  {
    id: 'safe-json-parse',
    title: 'Harden safeParseJson() against __proto__ pollution and invalid inputs',
    seedFiles: {
      'index.mjs': 'export function safeParseJson(raw, fallback = null) {\n  return JSON.parse(raw);\n}\n',
      'index.test.mjs': 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { safeParseJson } from "./index.mjs";\ntest("safeParseJson", () => {\n  assert.deepEqual(safeParseJson("bad", { ok: false }), { ok: false });\n  const parsed = safeParseJson(\'{"a":1,"__proto__":{"polluted":true}}\');\n  assert.equal(parsed.a, 1);\n  assert.equal(Object.prototype.hasOwnProperty.call(parsed, "__proto__"), false);\n});\n'
    },
    prompt: 'Fix safeParseJson() in index.mjs so `node --test index.test.mjs` passes (return fallback on invalid JSON and strip __proto__/constructor/prototype keys).',
    mockFix: {
      'index.mjs': 'export function safeParseJson(raw, fallback = null) {\n  try {\n    return JSON.parse(raw, (k, v) => (k === "__proto__" || k === "constructor" || k === "prototype" ? undefined : v));\n  } catch { return fallback; }\n}\n'
    }
  },
  {
    id: 'token-bucket',
    title: 'Implement deterministic token-bucket rate limiter allow() with refill',
    seedFiles: {
      'index.mjs': 'export function createBucket(capacity, refillPerSec) {\n  return { allow(_nowMs) { return true; } };\n}\n',
      'index.test.mjs': 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { createBucket } from "./index.mjs";\ntest("bucket", () => {\n  const b = createBucket(2, 1);\n  assert.equal(b.allow(0), true);\n  assert.equal(b.allow(0), true);\n  assert.equal(b.allow(0), false);\n  assert.equal(b.allow(1000), true);\n});\n'
    },
    prompt: 'Implement createBucket(capacity, refillPerSec) in index.mjs so `node --test index.test.mjs` passes.',
    mockFix: {
      'index.mjs': 'export function createBucket(capacity, refillPerSec) {\n  let tokens = capacity;\n  let last = null;\n  return {\n    allow(nowMs) {\n      if (last !== null && nowMs > last) tokens = Math.min(capacity, tokens + ((nowMs - last) / 1000) * refillPerSec);\n      last = nowMs;\n      if (tokens < 1) return false;\n      tokens -= 1;\n      return true;\n    }\n  };\n}\n'
    }
  }
].slice(0, taskLimit);

function runArm(spec, condition, workspace) {
  for (const [file, content] of Object.entries(spec.seedFiles)) {
    writeFileSync(join(workspace, file), content);
  }
  execFileSync('git', ['init', '-q'], { cwd: workspace });
  const t0 = performance.now();
  let usage = { inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, usageSource: harness === 'mock' ? 'synthetic' : 'unavailable' };
  let harnessExitCode = null;
  if (harness === 'mock') {
    // Deterministic local smoke verification without spending LLM API credits
    for (const [file, content] of Object.entries(spec.mockFix)) {
      writeFileSync(join(workspace, file), content);
    }
  } else {
    const env = { ...process.env };
    if (condition === 'baseline') env.HARNESS_BUDDY_SKIP_PROMPT_HOOK = '1';
    const cmdMap = {
      claude: ['claude', ['-p', spec.prompt, '--permission-mode', 'acceptEdits']],
      codex: ['codex', ['exec', '--json', spec.prompt]],
      gemini: ['gemini', ['-p', spec.prompt]]
    };
    const entry = cmdMap[harness];
    if (!entry) throw new Error(`Unsupported --harness: ${harness}. Use mock, claude, codex, or gemini.`);
    const res = spawnSync(entry[0], entry[1], { cwd: workspace, env, encoding: 'utf8', timeout: 180_000 });
    harnessExitCode = res.status;
    if (harness === 'codex') usage = codexBenchmarkUsage(res.stdout, res.status);
  }
  const durationMs = Math.max(1, Math.round(performance.now() - t0));
  const check = spawnSync(process.execPath, ['--test', 'index.test.mjs'], { cwd: workspace, encoding: 'utf8', timeout: 15_000 });
  return { durationMs, ...usage, testsPassed: check.status === 0 && (harness === 'mock' || harnessExitCode === 0) };
}

const root = mkdtempSync(join(tmpdir(), 'harness-buddy-live-ab-'));
try {
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const suite = initAbBenchmarkSuite({
    name: `Paired Coding Trials (${harness})`,
    model: harness === 'mock' ? 'deterministic-mock-harness' : `${harness}-local-cli`,
    tasks: taskSpecs.map(t => t.title),
    home
  });

  for (let i = 0; i < taskSpecs.length; i++) {
    const spec = taskSpecs[i];
    const trial = suite.trials[i];
    for (const arm of ['A', 'B']) {
      const condition = trial.armMapping[arm];
      const workDir = join(root, `${spec.id}-${arm}`);
      mkdirSync(workDir, { recursive: true });
      const res = runArm(spec, condition, workDir);
      recordAbTrialResult({
        suiteId: suite.suiteId,
        trialId: trial.trialId,
        arm,
        durationMs: res.durationMs,
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
        cacheReadTokens: res.cacheReadTokens,
        cacheWriteTokens: res.cacheWriteTokens,
        usageSource: res.usageSource,
        testsPassed: res.testsPassed,
        guardrailBlocks: 0,
        home
      });
    }
  }

  const report = generateAbBenchmarkReport(suite.suiteId, { unblind, home });
  const {summary, usageCoverage, ...identity} = report;
  // This runner does not yet establish isolated control and same-turn receipt
  // provenance. Requested arm and actual treatment are different facts.
  const diagnostics = summary ? {
    requestedTreatment: summary.withCompanion,
    requestedControl: summary.baseline,
    usageCoverage,
  } : null;
  console.log(JSON.stringify({
    harness, mode: harness === 'mock' ? 'synthetic' : 'harness-run', ...identity,
    attribution: { eligiblePairs: 0, eligible: false, reason: harness === 'mock'
      ? 'synthetic-fixture' : 'isolated-control-and-same-turn-treatment-receipt-unverified' },
    requestedConditionDiagnostics: diagnostics,
  }, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}
