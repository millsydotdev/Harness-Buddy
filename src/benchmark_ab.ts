import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataHome } from './store.js';

export type BenchmarkArmLabel = 'A' | 'B';
export type BenchmarkCondition = 'with-companion' | 'baseline';

export type BenchmarkArmObservation = {
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  usageSource?: 'codex-cli-json' | 'synthetic' | 'unavailable';
  testsPassed: boolean;
  guardrailBlocks: number;
  reviewerScore?: number;
  notes?: string;
  recordedAt: string;
};

export type BenchmarkTrial = {
  trialId: string;
  taskTitle: string;
  armMapping: Record<BenchmarkArmLabel, BenchmarkCondition>;
  observations: Partial<Record<BenchmarkArmLabel, BenchmarkArmObservation>>;
};

export type AbBenchmarkSuite = {
  schemaVersion: 1;
  suiteId: string;
  name: string;
  model: string;
  createdAt: string;
  trials: BenchmarkTrial[];
};

const benchmarksDir = (home: string): string => join(home, 'benchmarks');
const suitePath = (home: string, suiteId: string): string => {
  if (!/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(suiteId)) throw new Error(`Invalid benchmark suiteId: ${suiteId}`);
  return join(benchmarksDir(home), `${suiteId}.json`);
};

function readSuite(suiteId: string, home: string): AbBenchmarkSuite {
  const path = suitePath(home, suiteId);
  if (!existsSync(path) || lstatSync(path).isSymbolicLink()) throw new Error(`Benchmark suite not found: ${suiteId}`);
  return JSON.parse(readFileSync(path, 'utf8')) as AbBenchmarkSuite;
}

function writeSuite(suite: AbBenchmarkSuite, home: string): void {
  mkdirSync(benchmarksDir(home), { recursive: true, mode: 0o700 });
  writeFileSync(suitePath(home, suite.suiteId), `${JSON.stringify(suite, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Initializes a paired A/B real-world coding impact benchmark suite (Rank 7) with randomized
 * blinded A/B condition assignments so reviewers score runs without knowing which arm used Companion.
 */
export function initAbBenchmarkSuite(options: {
  name: string;
  model: string;
  tasks: string[];
  seed?: string;
  home?: string;
}): AbBenchmarkSuite {
  const home = options.home ?? dataHome();
  const name = options.name.trim().slice(0, 80);
  const model = options.model.trim().slice(0, 80);
  if (!name || !model || !options.tasks.length) {
    throw new Error('Benchmark suite requires name, model, and at least one task title.');
  }
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'suite';
  const suffix = (options.seed ? createHash('sha256').update(options.seed).digest('hex') : randomBytes(4).toString('hex')).slice(0, 8);
  const suiteId = `ab-${slug}-${suffix}`;

  const trials: BenchmarkTrial[] = options.tasks.map((taskTitle, index) => {
    const entropy = options.seed
      ? createHash('sha256').update(`${options.seed}:${index}:${taskTitle}`).digest()[0]!
      : randomBytes(1)[0]!;
    const companionIsA = (entropy & 1) === 0;
    return {
      trialId: `trial-${String(index + 1).padStart(2, '0')}`,
      taskTitle: taskTitle.trim().slice(0, 200),
      armMapping: companionIsA
        ? { A: 'with-companion', B: 'baseline' }
        : { A: 'baseline', B: 'with-companion' },
      observations: {}
    };
  });

  const suite: AbBenchmarkSuite = {
    schemaVersion: 1,
    suiteId,
    name,
    model,
    createdAt: new Date().toISOString(),
    trials
  };
  writeSuite(suite, home);
  return suite;
}

export function recordAbTrialResult(options: {
  suiteId: string;
  trialId: string;
  arm: BenchmarkArmLabel;
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  usageSource?: 'codex-cli-json' | 'synthetic' | 'unavailable';
  testsPassed: boolean;
  guardrailBlocks?: number;
  reviewerScore?: number;
  notes?: string;
  home?: string;
}): BenchmarkTrial {
  const home = options.home ?? dataHome();
  const suite = readSuite(options.suiteId, home);
  const trial = suite.trials.find(t => t.trialId === options.trialId);
  if (!trial) throw new Error(`Unknown trialId "${options.trialId}" in suite "${options.suiteId}".`);
  if (options.arm !== 'A' && options.arm !== 'B') throw new Error('arm must be "A" or "B".');
  const count = (value: number | null | undefined): number | null =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
  trial.observations[options.arm] = {
    durationMs: Math.max(0, Math.round(options.durationMs)),
    inputTokens: count(options.inputTokens),
    outputTokens: count(options.outputTokens),
    cacheReadTokens: count(options.cacheReadTokens),
    cacheWriteTokens: count(options.cacheWriteTokens),
    ...(options.usageSource ? { usageSource: options.usageSource } : {}),
    testsPassed: Boolean(options.testsPassed),
    guardrailBlocks: Math.max(0, Math.round(options.guardrailBlocks ?? 0)),
    ...(options.reviewerScore !== undefined ? { reviewerScore: options.reviewerScore } : {}),
    ...(options.notes ? { notes: options.notes.trim().slice(0, 400) } : {}),
    recordedAt: new Date().toISOString()
  };
  writeSuite(suite, home);
  return trial;
}

export function listAbBenchmarkSuites(home = dataHome()): { suiteId: string; name: string; model: string; trials: number; completedPairs: number }[] {
  const dir = benchmarksDir(home);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(f => f.endsWith('.json'))
    .map(f => {
      const s = JSON.parse(readFileSync(join(dir, f), 'utf8')) as AbBenchmarkSuite;
      const completedPairs = s.trials.filter(t => Boolean(t.observations.A && t.observations.B)).length;
      return { suiteId: s.suiteId, name: s.name, model: s.model, trials: s.trials.length, completedPairs };
    })
    .sort((a, b) => a.suiteId.localeCompare(b.suiteId));
}

/**
 * Generates either a blinded review summary (default, hiding which arm is Companion) or
 * an unblinded paired impact report (`unblind: true`) computing token, latency, pass-rate,
 * guardrail-save, and reviewer-win deltas.
 */
export function generateAbBenchmarkReport(
  suiteId: string,
  options: { unblind?: boolean; home?: string } = {}
): Record<string, unknown> {
  const home = options.home ?? dataHome();
  const suite = readSuite(suiteId, home);
  const completed = suite.trials.filter(t => Boolean(t.observations.A && t.observations.B));

  if (!options.unblind) {
    return {
      schemaVersion: 1,
      suiteId: suite.suiteId,
      name: suite.name,
      model: suite.model,
      blinded: true,
      totalTrials: suite.trials.length,
      completedPairs: completed.length,
      trials: suite.trials.map(t => ({
        trialId: t.trialId,
        taskTitle: t.taskTitle,
        armA: t.observations.A ?? null,
        armB: t.observations.B ?? null
      }))
    };
  }

  const measured = completed.flatMap(t => {
    const c = t.observations[t.armMapping.A === 'with-companion' ? 'A' : 'B']!;
    const b = t.observations[t.armMapping.A === 'baseline' ? 'A' : 'B']!;
    const usable = (arm: BenchmarkArmObservation) => arm.usageSource === 'codex-cli-json' &&
      Number.isSafeInteger(arm.inputTokens) && Number.isSafeInteger(arm.outputTokens) &&
      arm.inputTokens! >= 0 && arm.outputTokens! >= 0;
    return usable(c) && usable(b) ? [{ c, b }] : [];
  });
  const measuredPairs = measured.length;
  const measuredCount = (arm: 'c' | 'b', key: 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens') => {
    const known = measured.map(pair => pair[arm][key]).filter((n): n is number => typeof n === 'number');
    return { total: known.length === measuredPairs && known.length > 0 ? known.reduce((sum, n) => sum + n, 0) : null, measuredArms: known.length };
  };
  const usage = (arm: 'c' | 'b') => ({
    inputTokens: measuredCount(arm, 'inputTokens'),
    outputTokens: measuredCount(arm, 'outputTokens'),
    cacheReadTokens: measuredCount(arm, 'cacheReadTokens'),
    cacheWriteTokens: measuredCount(arm, 'cacheWriteTokens'),
  });
  const usageSources: Record<string, number> = {};
  const compTokens = measured.reduce((sum, pair) => sum + pair.c.inputTokens! + pair.c.outputTokens!, 0);
  const baseTokens = measured.reduce((sum, pair) => sum + pair.b.inputTokens! + pair.b.outputTokens!, 0);
  let compDuration = 0;
  let baseDuration = 0;
  let compPasses = 0;
  let basePasses = 0;
  let compGuardrailSaves = 0;
  let compWins = 0;
  let baseWins = 0;
  let ties = 0;

  for (const t of completed) {
    const compArm: BenchmarkArmLabel = t.armMapping.A === 'with-companion' ? 'A' : 'B';
    const baseArm: BenchmarkArmLabel = compArm === 'A' ? 'B' : 'A';
    const c = t.observations[compArm]!;
    const b = t.observations[baseArm]!;
    for (const arm of [c, b]) {
      const source = arm.usageSource ?? 'legacy-unverified';
      usageSources[source] = (usageSources[source] ?? 0) + 1;
    }
    compDuration += c.durationMs;
    baseDuration += b.durationMs;
    if (c.testsPassed) compPasses++;
    if (b.testsPassed) basePasses++;
    compGuardrailSaves += c.guardrailBlocks;
    if (c.reviewerScore !== undefined && b.reviewerScore !== undefined) {
      if (c.reviewerScore > b.reviewerScore) compWins++;
      else if (b.reviewerScore > c.reviewerScore) baseWins++;
      else ties++;
    }
  }

  const pairCount = completed.length;
  const tokenDeltaPct = baseTokens > 0 ? Number((((compTokens - baseTokens) / baseTokens) * 100).toFixed(2)) : null;
  const durationDeltaPct = baseDuration > 0 ? Number((((compDuration - baseDuration) / baseDuration) * 100).toFixed(2)) : 0;

  return {
    schemaVersion: 1,
    suiteId: suite.suiteId,
    name: suite.name,
    model: suite.model,
    blinded: false,
    totalTrials: suite.trials.length,
    completedPairs: pairCount,
    usageCoverage: { measuredPairs, completedPairs: pairCount, armsBySource: usageSources },
    summary: {
      withCompanion: {
        totalTokens: measuredPairs ? compTokens : null,
        usage: usage('c'),
        avgDurationMs: pairCount ? Math.round(compDuration / pairCount) : 0,
        passRate: pairCount ? Number((compPasses / pairCount).toFixed(3)) : 0,
        guardrailBlocks: compGuardrailSaves
      },
      baseline: {
        totalTokens: measuredPairs ? baseTokens : null,
        usage: usage('b'),
        avgDurationMs: pairCount ? Math.round(baseDuration / pairCount) : 0,
        passRate: pairCount ? Number((basePasses / pairCount).toFixed(3)) : 0
      },
      deltas: {
        tokenDeltaPct,
        durationDeltaPct,
        passRateDelta: pairCount ? Number(((compPasses - basePasses) / pairCount).toFixed(3)) : 0,
        reviewerWins: { withCompanion: compWins, baseline: baseWins, ties }
      }
    }
  };
}
