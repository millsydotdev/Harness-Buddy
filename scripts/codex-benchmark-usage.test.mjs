import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { codexBenchmarkUsage } from './codex-benchmark-usage.mjs';
import { generateAbBenchmarkReport, initAbBenchmarkSuite, recordAbTrialResult } from '../dist/benchmark_ab.js';

const line = (input = 40, cache = 12, output = 5) => JSON.stringify({
  type: 'turn.completed', usage: { input_tokens: input, cached_input_tokens: cache, output_tokens: output }
});
test('Codex JSONL counts are verbatim; cache reads and writes are recorded separately', () => {
  const result = codexBenchmarkUsage('{"type":"turn.started"}\n' + line() + '\n', 0);
  assert.deepEqual(result, { inputTokens: 40, outputTokens: 5, cacheReadTokens: 12, cacheWriteTokens: null, usageSource: 'codex-cli-json' });
  const event = JSON.parse(line());
  event.usage.cache_write_input_tokens = 7;
  assert.equal(codexBenchmarkUsage(JSON.stringify(event), 0).cacheWriteTokens, 7);
  assert.equal(codexBenchmarkUsage(line(0, 0, 0), 0).cacheReadTokens, 0);
  for (const [stdout, status] of [[line(), 1], [line(40, 41), 0], [line()+'\n'+line(), 0], ['{', 0], ['', 0]])
    assert.equal(codexBenchmarkUsage(stdout, status).inputTokens, null);
});

test('paired usage savings exclude unmatched, legacy and synthetic counts', () => {
  const home = mkdtempSync(join(tmpdir(), 'hb-usage-report-'));
  try {
    const suite = initAbBenchmarkSuite({ name: 'Usage', model: 'Fixture', tasks: ['Measured', 'Unmeasured'], home });
    const observe = (trial, condition, counts) => recordAbTrialResult({ suiteId: suite.suiteId, trialId: trial.trialId,
      arm: trial.armMapping.A === condition ? 'A' : 'B', durationMs: 20, testsPassed: true, ...counts, home });
    observe(suite.trials[0], 'baseline', codexBenchmarkUsage(line(40, 12, 10), 0));
    observe(suite.trials[0], 'with-companion', codexBenchmarkUsage(line(20, 11, 5), 0));
    observe(suite.trials[1], 'baseline', {inputTokens: 100, outputTokens: 50});
    observe(suite.trials[1], 'with-companion', {inputTokens: 1, outputTokens: 1, usageSource: 'synthetic'});
    const report = generateAbBenchmarkReport(suite.suiteId, { home, unblind: true });
    assert.deepEqual(report.usageCoverage, { measuredPairs: 1, completedPairs: 2, armsBySource: {
      'codex-cli-json': 2, 'legacy-unverified': 1, synthetic: 1,
    } });
    assert.deepEqual(report.summary.baseline.usage.cacheReadTokens, { total: 12, measuredArms: 1 });
    assert.deepEqual(report.summary.baseline.usage.cacheWriteTokens, { total: null, measuredArms: 0 });
    assert.equal(report.summary.baseline.totalTokens, 50);
    assert.equal(report.summary.withCompanion.totalTokens, 25);
    assert.equal(report.summary.deltas.tokenDeltaPct, -50);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('default offline benchmark runs the real task fixtures without fabricated token savings', () => {
  const result = spawnSync(process.execPath, ['scripts/benchmark-real-llm-ab.mjs', '--tasks', '1'], {encoding:'utf8'});
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.mode, 'synthetic');
  assert.equal(report.completedPairs, 1);
  assert.equal(report.requestedConditionDiagnostics.usageCoverage.measuredPairs, 0);
  assert.equal(report.requestedConditionDiagnostics.requestedTreatment.passRate, 1);
  assert.equal(report.requestedConditionDiagnostics.requestedControl.passRate, 1);
  assert.deepEqual(report.attribution, { eligiblePairs: 0, eligible:false, reason:'synthetic-fixture' });
  assert.equal(report.summary, undefined);
});


test('provider-backed diagnostic runner requires explicit opt-in before launching a harness', () => {
  const result = spawnSync(process.execPath, ['scripts/benchmark-real-llm-ab.mjs','--harness','codex','--tasks','1'], {encoding:'utf8'});
  assert.equal(result.status, 2);
  assert.match(result.stderr, /No provider process was started/);
  assert.equal(result.stdout, '');
});
