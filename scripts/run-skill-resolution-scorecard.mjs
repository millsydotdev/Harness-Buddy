import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { evaluateResolver } from '../dist/evaluation.js';
import { resolveSkills } from '../dist/resolver.js';
import { importSkills, loadTrustedSkill, scanSkills, trustSkill } from '../dist/skills.js';

const root = resolve('fixtures/skill-resolution/catalogue');
const cases = JSON.parse(readFileSync(resolve('fixtures/skill-resolution/cases.json'), 'utf8'));
const home = mkdtempSync(join(tmpdir(), 'skill-manager-scorecard-'));

try {
  const imported = importSkills(scanSkills(root, [{ path: root, harness: 'Codex' }]), home).skills;
  for (const skill of imported) trustSkill(skill.id, home);
  const evaluatorCases = cases.map(({ task, expected, requiredSkills }) => ({ task, expected, ...(requiredSkills ? { requiredSkills } : {}) }));
  const metrics = evaluateResolver(evaluatorCases, { home, top: 5 });
  const requiredCase = cases.find(item => item.requiredSkills?.length);
  assert.ok(requiredCase, 'fixture includes the required-but-unavailable case');
  const before = resolveSkills(requiredCase.task, { home, harness: 'codex' });
  const after = resolveSkills(requiredCase.task, { home, harness: 'codex', requiredSkills: requiredCase.requiredSkills });
  const load = loadTrustedSkill(imported.find(skill => skill.name === 'antislop').id, home);
  assert.equal(load.name, 'antislop', 'exact trusted package load succeeds without executing its instructions');

  const crossHarness = ['codex', 'claude', 'gemini', 'cursor'].map(harness => {
    const result = resolveSkills(requiredCase.task, { home, harness, requiredSkills: requiredCase.requiredSkills });
    return {
      harness,
      status: result.resolutionStatus,
      requirementStatus: result.requirements?.[0]?.status,
      ids: result.skills.map(skill => skill.name)
    };
  });
  const signature = item => JSON.stringify({ ids: item.skills.map(skill => skill.id), status: item.resolutionStatus, requirements: item.requirements ?? [], reasons: item.skills.map(skill => skill.reasons) });
  const replay = cases.map(fixture => {
    const runs = Array.from({ length: 100 }, () => resolveSkills(fixture.task, { home, harness: 'codex', ...(fixture.requiredSkills ? { requiredSkills: fixture.requiredSkills } : {}) }));
    const stable = runs.every(item => signature(item) === signature(runs[0]));
    assert.ok(stable, `${fixture.caseId} ordered IDs, statuses, requirements, and reasons remain deterministic across replay`);
    return { caseId: fixture.caseId, runs: runs.length, stable, result: runs[0], latencyMs: runs.map(item => item.latencyMs).sort((a, b) => a - b) };
  });
  const requiredReplay = replay.find(item => item.caseId === requiredCase.caseId);
  assert.ok(requiredReplay, 'required case has a measured replay');
  const ordinaryRepeat = Array.from({ length: 100 }, () => resolveSkills(requiredCase.task, { home, harness: 'codex' }));
  const timings = ordinaryRepeat.map(item => item.latencyMs).sort((a, b) => a - b);

  console.log(JSON.stringify({
    schemaVersion: 1,
    fixtureSkills: imported.map(skill => ({ id: skill.id, name: skill.name, sha256: skill.sha256 })).sort((a, b) => a.name.localeCompare(b.name)),
    metrics: {
      total: metrics.total, evaluated: metrics.evaluated, skippedMissing: metrics.skippedMissing, requiredUnavailable: metrics.requiredUnavailable ?? 0,
      top1: metrics.top1, topK: metrics.topK, precisionAtK: metrics.precisionAtK,
      recallAtK: metrics.recallAtK, negativeFalsePositives: metrics.negativeFalsePositives,
      missingExpected: metrics.missingExpected,
      requiredMissingCase: metrics.cases.find(item => item.task === requiredCase.task)
    },
    requiredCase: {
      requested: requiredCase.requiredSkills,
      baselineStatus: before.resolutionStatus,
      baselineRecommendations: before.skills.map(skill => ({ name: skill.name, score: skill.score, reasons: skill.reasons })),
      explicitStatus: after.resolutionStatus,
      explicitRequirements: after.requirements ?? [],
      explicitRecommendations: (after.recommendations ?? after.skills).map(skill => ({ name: skill.name, score: skill.score, reasons: skill.reasons }))
    },
    crossHarness,
    repeat: { cases: replay.map(({ caseId, runs, stable }) => ({ caseId, runs, idsStatusesReasonsStable: stable })), requiredCaseStatus: requiredReplay.result.resolutionStatus, requiredCaseRequirement: requiredReplay.result.requirements?.[0]?.status },
    resourceCost: {
      medianLatencyMs: timings[Math.floor(timings.length * 0.5)],
      p95LatencyMs: timings[Math.ceil(timings.length * 0.95) - 1],
      estimatedContextTokens: before.estimatedTokens,
      requiredResolutionMedianLatencyMs: requiredReplay.latencyMs[Math.floor(requiredReplay.latencyMs.length * 0.5)]
    }
  }, null, 2));
} finally {
  rmSync(home, { recursive: true, force: true });
}
