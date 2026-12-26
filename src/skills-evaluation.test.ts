import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { importSkills, loadTrustedSkill, quarantineSkill, scanSkills, setPreferredPack, setPreferredSkill, setSkillPermission, skillDependencies, trustSkill, trustedSkill } from './skills.js';
import { readRegistry, recentSkillToolTraces, recordSkillToolTrace, summarizeSkillActivity, writeRegistry } from './store.js';
import { resolveSkills } from './resolver.js';
import { evaluateResolver, evaluateSkillUse, runSkillUseEvaluation } from './evaluation.js';
import { routeSkillTask } from './routing.js';
import { canonicalSource, logicalPackageId, packageVersionFor } from './packages.js';
import { applyPackageLifecycle, planPackageLifecycle } from './lifecycle.js';
import { tools } from './tool_catalog.js';
import { temp, createSkill } from './skills.test-helper.js';

test('resolver evaluation separates hits, misses, no-skill false positives, and missing trusted cases', () => {
  const root = temp();
  createSkill(root, 'code-review', 'code-review', 'Review TypeScript code for defects and edge cases.');
  createSkill(root, 'missing-tool', 'missing-tool', 'A capability not trusted in this evaluation.');
  const home = join(temp(), 'evaluation-data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  trustSkill(skills.find(skill => skill.name === 'code-review')!.id, home);
  const result = evaluateResolver([
    { task: 'Use code-review to review TypeScript edge cases.', expected: 'code-review' },
    { task: 'How many days are in a week?', expected: null },
    { task: 'Use missing-tool for a capability.', expected: 'missing-tool' }
  ], { home });
  assert.equal(result.top1, 1);
  assert.equal(result.topK, 1);
  assert.equal(result.precisionAtK, 0.2);
  assert.equal(result.recallAtK, 1);
  assert.equal(result.negativeFalsePositives, 0);
  assert.equal(result.skippedMissing, 1);
  assert.deepEqual(result.cases.map(item => item.result), ['top-1', 'correct-none', 'skipped-missing']);
});

test('required resolution reports unavailable separately from a similar trusted recommendation', () => {
  const root = temp();
  createSkill(root, 'antislop', 'antislop', 'Polish landing page interfaces with clear typography, spacing, color, and copy.');
  const home = join(temp(), 'required-missing-home');
  const antislop = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(antislop.id, home);

  const result = resolveSkills('Use the required Impeccable skill to polish this landing page interface, visual hierarchy, typography, spacing, color, and copy.', { home, requiredSkills: ['impeccable'] });
  assert.equal(result.resolutionStatus, 'required-unavailable');
  assert.equal(result.requirements[0]?.status, 'required-unavailable');
  assert.ok(result.recommendations.some(skill => skill.id === antislop.id));
  assert.equal(result.skills.some(skill => skill.required), false);
});

test('only an exact trusted required skill is marked as satisfying the requirement', () => {
  const root = temp();
  createSkill(root, 'impeccable', 'impeccable', 'Polish landing page interfaces with visual hierarchy and typography.');
  createSkill(root, 'antislop', 'antislop', 'Polish landing page copy and layout.');
  const home = join(temp(), 'required-exact-home');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  for (const skill of skills) trustSkill(skill.id, home);

  const result = resolveSkills('Use the required Impeccable skill to polish this landing page interface.', { home, requiredSkills: ['impeccable'] });
  assert.equal(result.resolutionStatus, 'exact-verified');
  assert.equal(result.requirements[0]?.status, 'exact-verified');
  assert.equal(result.skills.find(skill => skill.id === skills.find(item => item.name === 'impeccable')?.id)?.required, true);
  assert.ok(!result.recommendations.some(skill => skill.name === 'impeccable'));
});

test('an untrusted exact-name package cannot satisfy a required skill', () => {
  const root = temp();
  createSkill(root, 'impeccable', 'impeccable', 'Polish landing page interfaces and visual hierarchy.');
  createSkill(root, 'antislop', 'antislop', 'Polish landing page interfaces with typography, spacing, and color.');
  const home = join(temp(), 'required-untrusted-home');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  trustSkill(skills.find(skill => skill.name === 'antislop')!.id, home);

  const result = resolveSkills('Use the required Impeccable skill to polish this landing page interface.', { home, requiredSkills: ['impeccable'] });
  assert.equal(result.resolutionStatus, 'required-unavailable');
  assert.equal(result.requirements[0]?.status, 'required-unavailable');
  assert.ok(result.recommendations.some(skill => skill.name === 'antislop'));
  assert.ok(!result.skills.some(skill => skill.name === 'impeccable'));
});

test('required name resolution preserves a selected and pinned semantic version', () => {
  const root = temp();
  const directory = createSkill(root, 'pinned-skill', 'pinned-skill', 'Version one instructions.');
  const home = join(temp(), 'required-pin-home');
  const identity = `local:${'c'.repeat(64)}`;
  const provenance = (declaredVersion: string) => ({ sourceType: 'local' as const, canonicalSource: identity, declaredVersion, contentHash: '', acquiredAt: new Date().toISOString(), verification: 'content-hash' as const });
  const first = importSkills(scanSkills(root, [{ path: root, harness: 'fixture', provenance: provenance('1.0.0') }]), home).skills[0]!;
  trustSkill(first.id, home);
  writeFileSync(join(directory, 'SKILL.md'), '---\nname: pinned-skill\ndescription: Version two instructions.\n---\n\nVersion two instructions.\n');
  const second = importSkills(scanSkills(root, [{ path: root, harness: 'fixture', provenance: provenance('2.0.0') }]), home).skills.find(skill => skill.id !== first.id)!;
  trustSkill(second.id, home);
  const logicalId = logicalPackageId(identity, 'pinned-skill');
  const apply = (operation: 'select' | 'pin', contentId: string) => {
    const intent = { operation, logicalId, contentId };
    const plan = planPackageLifecycle(intent, home);
    applyPackageLifecycle(intent, plan.planId, home);
  };
  apply('select', first.id);
  apply('pin', first.id);

  const result = resolveSkills('Use the pinned-skill package instructions.', { home, requiredSkills: ['pinned-skill'] });
  assert.equal(result.resolutionStatus, 'exact-verified');
  assert.equal(result.requirements[0]?.contentId, first.id);
  assert.equal(result.requirements[0]?.version, '1.0.0');
});

test('required unavailable cases count as misses in resolver evaluation', () => {
  const root = temp();
  createSkill(root, 'antislop', 'antislop', 'Polish landing page interfaces with typography, spacing, color, and copy.');
  const home = join(temp(), 'required-evaluation-home');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  const result = evaluateResolver([{ task: 'Use the required Impeccable skill to polish this landing page interface.', expected: 'impeccable', requiredSkills: ['impeccable'] }], { home });
  assert.equal(result.evaluated, 1);
  assert.equal(result.requiredUnavailable, 1);
  assert.equal(result.cases[0]?.result, 'required-unavailable');
  assert.equal(result.cases[0]?.recallAtK, 0);
});

test('CLI resolve accepts an exact required selector and reports similar-only output separately', () => {
  const root = temp();
  createSkill(root, 'antislop', 'antislop', 'Polish landing page interfaces with typography, spacing, color, and copy.');
  const home = join(temp(), 'required-cli-home');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'resolve', 'polish this landing page', '--require', 'impeccable', '--json'], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home } });
  assert.equal(result.status, 0, result.stderr);
  const resolved = JSON.parse(result.stdout) as ReturnType<typeof resolveSkills>;
  assert.equal(resolved.resolutionStatus, 'required-unavailable');
  assert.equal(resolved.requirements[0]?.status, 'required-unavailable');
  assert.ok(resolved.recommendations.some(item => item.id === skill.id));
});

test('resolver evaluation can shadow-test an untrusted draft without granting or loading runtime trust', () => {
  const root = temp();
  createSkill(root, 'draft-checklist', 'draft-checklist', 'Review release readiness and deployment checklists.');
  const home = join(temp(), 'draft-eval-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  const result = evaluateResolver([
    { task: 'Review deployment release readiness and rollback plans.', expected: 'draft-checklist' }
  ], { home, candidateIds: [skill.id] });
  assert.equal(result.top1, 1);
  assert.equal(result.cases[0]?.selected[0], skill.name);
  assert.equal(readRegistry(home).skills[0]?.runtimeTrust, 'untrusted');
  assert.throws(() => trustedSkill(skill.id, home), /not trusted/);
});

test('MCP skill evaluation dry-runs an untrusted draft without changing its trust', () => {
  const root = temp();
  createSkill(root, 'release-readiness', 'release-readiness', 'Review release readiness and deployments.');
  const home = join(temp(), 'mcp-draft-eval');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve', '--admin'], {
    encoding: 'utf8',
    input: `${JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18'}})}\n${JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})}\n${JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'skill_evaluate',arguments:{candidateId:skill.id,cases:[{task:'Check release readiness and deployment rollback plans.',expected:'release-readiness'}]}}})}\n`,
    env: { ...process.env, HARNESS_BUDDY_HOME: home }
  });
  assert.equal(result.status, 0, result.stderr);
  const reply = JSON.parse(result.stdout.trim().split('\n').at(-1)!) as {result:{content:{text:string}[]}};
  assert.equal(JSON.parse(reply.result.content[0]!.text).top1, 1);
  assert.equal(readRegistry(home).skills[0]?.runtimeTrust, 'untrusted');
});

test('resolver evaluation measures precision and recall for multiple trusted labels', () => {
  const root = temp();
  createSkill(root, 'code-review', 'code-review', 'Review TypeScript code for defects and edge cases.');
  createSkill(root, 'security-review', 'security-review', 'Review code for security vulnerabilities and threat risks.');
  createSkill(root, 'missing-tool', 'missing-tool', 'An unavailable capability.');
  const home = join(temp(), 'multi-label-evaluation-data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  trustSkill(skills.find(skill => skill.name === 'code-review')!.id, home);
  trustSkill(skills.find(skill => skill.name === 'security-review')!.id, home);

  const result = evaluateResolver([
    { task: 'Use code-review for edge cases and security-review for vulnerabilities.', expected: ['code-review', 'security-review', 'missing-tool'] }
  ], { home, top: 1 });
  assert.equal(result.top1, 1);
  assert.equal(result.topK, 1);
  assert.equal(result.precisionAtK, 1);
  assert.equal(result.recallAtK, 0.5);
  assert.equal(result.missingExpected, 1);
  assert.equal(result.skippedMissing, 0);
  assert.deepEqual(result.cases[0]?.missingExpected, ['missing-tool']);
  assert.equal(result.cases[0]?.precisionAtK, 1);
  assert.equal(result.cases[0]?.recallAtK, 0.5);
  assert.throws(() => evaluateResolver([{ task: 'test', expected: [] }], { home }), /Invalid resolver evaluation case/);
});

test('skill load exposes a versioned contract and only permitted resource paths', () => {
  const root = temp();
  createSkill(root, 'load-contract', 'load-contract', 'Instructions for contract testing.', { 'references/guide.md': 'Supporting guidance.' });
  const home = join(temp(), 'load-contract-home');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  setSkillPermission(skill.id, 'supportingResources', true, home);
  const loaded = loadTrustedSkill(skill.id, home);
  assert.deepEqual(Object.keys(loaded), ['formatVersion', 'id', 'name', 'instructions', 'resourcePaths']);
  assert.equal(loaded.formatVersion, 1);
  assert.equal(loaded.id, skill.id);
  assert.deepEqual(loaded.resourcePaths, ['references/guide.md']);
  assert.deepEqual(resolveSkills('instructions for contract testing', { home }).skills.find(item => item.id === skill.id)?.resourcePaths, ['references/guide.md']);
  setSkillPermission(skill.id, 'supportingResources', false, home);
  assert.deepEqual(loadTrustedSkill(skill.id, home).resourcePaths, []);
  assert.deepEqual(resolveSkills('instructions for contract testing', { home }).skills.find(item => item.id === skill.id)?.resourcePaths, []);
});

test('harness-neutral skill-use evaluation excludes discovery recommendations from loaded skills', () => {
  const home = join(temp(), 'skill-use-trace-home');
  const runId = '123e4567-e89b-12d3-a456-426614174000';
  recordSkillToolTrace({ runId, caseId: 'claude-review-01', harness: 'claude', tool: 'skill_load_v1', skillIds: ['code-review--1111111111111111'], delivery: { kind: 'package', skillId: 'code-review--1111111111111111', logicalId: 'pkg--11111111111111111111111111111111', sha256: '1'.repeat(64), totalCharacters: 100, offset: 0, deliveredCharacters: 100 }, budgetUsedTokens: 150, budgetLimitTokens: 6000, success: true, event: 'instructions-completely-delivered' }, home);
  recordSkillToolTrace({ runId, caseId: 'claude-review-01', harness: 'claude', tool: 'skill_read_resource', skillIds: ['code-review--1111111111111111'], resourcePath: 'references/checklist.md', delivery: { kind: 'resource', skillId: 'code-review--1111111111111111', logicalId: 'pkg--11111111111111111111111111111111', path: 'references/checklist.md', sha256: '2'.repeat(64), totalCharacters: 50, offset: 0, deliveredCharacters: 50 }, budgetUsedTokens: 330, budgetLimitTokens: 6000, success: true, event: 'resource-completely-delivered' }, home);
  recordSkillToolTrace({ runId: '223e4567-e89b-12d3-a456-426614174000', caseId: 'claude-no-skill-01', harness: 'claude', tool: 'skill_resolve', skillIds: [], budgetUsedTokens: 45, budgetLimitTokens: 6000, success: true }, home);
  recordSkillToolTrace({ runId: '323e4567-e89b-12d3-a456-426614174000', caseId: 'codex-review-01', harness: 'codex', tool: 'skill_load', skillIds: ['code-review--2222222222222222'], delivery: { kind: 'instructions', skillId: 'code-review--2222222222222222', logicalId: 'pkg--11111111111111111111111111111111', sha256: '5'.repeat(64), totalCharacters: 40, offset: 0, deliveredCharacters: 40 }, budgetUsedTokens: 220, budgetLimitTokens: 6000, success: true }, home);
  recordSkillToolTrace({ runId: '423e4567-e89b-12d3-a456-426614174000', caseId: 'codex-partial-01', harness: 'codex', tool: 'skill_load_v1', skillIds: ['code-review--1111111111111111'], delivery: { kind: 'package', skillId: 'code-review--1111111111111111', logicalId: 'pkg--11111111111111111111111111111111', sha256: '3'.repeat(64), totalCharacters: 100, offset: 50, deliveredCharacters: 50 }, budgetUsedTokens: 220, budgetLimitTokens: 6000, success: true, event: 'instructions-partially-delivered' }, home);
  const pagedRun = '523e4567-e89b-12d3-a456-426614174000';
  for (const [offset, deliveredCharacters] of [[0, 50], [50, 50]]) recordSkillToolTrace({ runId: pagedRun, caseId: 'codex-paged-01', harness: 'codex', tool: 'skill_load_v1', skillIds: ['code-review--1111111111111111'], delivery: { kind: 'package', skillId: 'code-review--1111111111111111', logicalId: 'pkg--11111111111111111111111111111111', sha256: '4'.repeat(64), totalCharacters: 100, offset: offset!, deliveredCharacters: deliveredCharacters! }, budgetUsedTokens: 220, budgetLimitTokens: 6000, success: true, event: 'instructions-completely-delivered' }, home);
  const traces = recentSkillToolTraces(20, home);
  assert.equal(traces.length, 7);
  assert.ok(traces.every(trace => !('task' in trace) && !('query' in trace) && !('content' in trace)));
  const summaries = summarizeSkillActivity(traces);
  const summary = summaries.find(item => item.caseId === 'claude-review-01')!;
  assert.deepEqual(summary.completeInstructions, [{ skillId: 'code-review--1111111111111111', logicalId: 'pkg--11111111111111111111111111111111' }]);
  assert.equal(summary.completeResources[0]?.path, 'references/checklist.md');
  assert.equal('runId' in summary, false);
  const result = evaluateSkillUse([
    { caseId: 'claude-review-01', task: 'Review code for defects.', expectedSkills: ['code-review'], expectedPackages: [{ logicalId: 'pkg--11111111111111111111111111111111', contentId: 'code-review--1111111111111111' }], expectedResources: [{ skill: 'code-review', path: 'references/checklist.md' }], outcome: 'pass' },
    { caseId: 'claude-no-skill-01', task: 'Tell me a joke.', expectedSkills: [], outcome: 'fail' },
    { caseId: 'codex-review-01', task: 'Review code for defects.', expectedSkills: ['code-review'], expectedPackages: [{ logicalId: 'pkg--11111111111111111111111111111111', contentId: 'code-review--1111111111111111' }] },
    { caseId: 'codex-partial-01', task: 'Review code for defects.', expectedSkills: ['code-review'] },
    { caseId: 'codex-paged-01', task: 'Review code for defects.', expectedSkills: ['code-review'] }
  ], traces);
  assert.equal(result.passed, 3);
  assert.deepEqual(result.outcomes, { evaluated: 2, passed: 1, passRate: 0.5 });
  assert.deepEqual(result.cases.map(item => item.status), ['pass', 'pass', 'skill-mismatch', 'skill-mismatch', 'pass']);
  assert.deepEqual(result.cases[0]?.budget, { usedTokens: 330, limitTokens: 6000 });
});

test('shared skill-use runner checks answer criteria without persisting answer text', async () => {
  const cases = [{ caseId: 'answer-case-01', task: 'Explain this change.', expectedSkills: [], answerChecks: { mustContain: ['verified'], mustNotContain: ['guaranteed'] } }];
  let invoked = 0;
  const result = await runSkillUseEvaluation(cases, async ({ caseId, task }) => {
    invoked++;
    assert.equal(caseId, 'answer-case-01');
    assert.equal(task, 'Explain this change.');
    return {
      answer: 'The behavior was verified from the available evidence.',
      traces: [{ id: '123e4567-e89b-12d3-a456-426614174000', runId: '223e4567-e89b-12d3-a456-426614174000', caseId, occurredAt: new Date().toISOString(), harness: 'sample-harness', tool: 'skill_resolve', skillIds: [], budgetUsedTokens: 12, budgetLimitTokens: 6000, success: true }]
    };
  });
  assert.equal(invoked, 1);
  assert.equal(result.passed, 1);
  assert.equal(result.fullyPassed, 1);
  assert.deepEqual(result.cases[0]?.answerChecks, { status: 'pass', failedMustContain: [], matchedMustNotContain: [] });
  assert.equal(JSON.stringify(result).includes('The behavior was verified'), false);
});

test('skill-use evaluator reports answer checks as not evaluated when no answer is supplied', () => {
  const result = evaluateSkillUse([{ caseId: 'offline-case-01', task: 'Task.', expectedSkills: [], answerChecks: { mustContain: ['answer'] } }], []);
  assert.equal(result.cases[0]?.answerChecks?.status, 'not-evaluated');
  assert.equal(result.fullyPassed, 0);
});

test('eval-use CLI reads a shared case file and trace export', () => {
  const root = temp();
  const casesPath = join(root, 'cases.json');
  const tracesPath = join(root, 'traces.json');
  writeFileSync(casesPath, JSON.stringify([{ caseId: 'gemini-case-01', task: 'Review code.', expectedSkills: ['code-review'] }]));
  writeFileSync(tracesPath, JSON.stringify([{ id: '323e4567-e89b-12d3-a456-426614174000', runId: '423e4567-e89b-12d3-a456-426614174000', caseId: 'gemini-case-01', occurredAt: new Date().toISOString(), harness: 'gemini', tool: 'skill_load', skillIds: ['code-review--1111111111111111'], delivery: { kind: 'instructions', skillId: 'code-review--1111111111111111', sha256: '6'.repeat(64), totalCharacters: 20, offset: 0, deliveredCharacters: 20 }, budgetUsedTokens: 90, budgetLimitTokens: 6000, success: true, activityVersion: 2, event: 'instructions-completely-delivered' }]));
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'eval-use', casesPath, tracesPath, '--json'], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: join(root, 'library') } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).passed, 1);
});

test('resolver ranks exact task matches, excludes untrusted skills, and respects token budgets', () => {
  const root = temp();
  createSkill(root, 'python-security', 'python-security', 'Review Python code for security flaws.');
  createSkill(root, 'rust-security', 'rust-security', 'Review Rust code for security flaws.');
  const home = join(temp(), 'data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'Codex' }]), home).skills;
  trustSkill(skills.find(skill => skill.name === 'python-security')!.id, home);
  const result = resolveSkills('Use python-security to inspect Python security issues', { home, budget: 6000 });
  assert.equal(result.skills[0]?.name, 'python-security');
  assert.deepEqual(resolveSkills('Use python-security to inspect Python security issues', { home, budget: 1 }).skills, []);
  assert.ok(result.skills.every(skill => skill.name !== 'rust-security'));
});

test('resolver keeps relevant same-name logical packages as exact candidates and does not load every alternative', () => {
  const root = temp();
  const north = createSkill(root, 'north/code-check', 'code-check', 'Review secure TypeScript code formatting and repository rules.');
  const south = createSkill(root, 'south/code-check', 'code-check', 'Review secure TypeScript code formatting and repository rules.');
  writeFileSync(join(north, 'SKILL.md'), `${readFileSync(join(north, 'SKILL.md'), 'utf8')}\nNorth namespace implementation.\n`);
  writeFileSync(join(south, 'SKILL.md'), `${readFileSync(join(south, 'SKILL.md'), 'utf8')}\nSouth namespace implementation.\n`);
  const home = join(temp(), 'same-name-logical-candidates');
  const provenance = (canonicalSource: string) => ({ sourceType: 'npm' as const, canonicalSource, contentHash: '', acquiredAt: '2026-12-05T00:00:00.000Z', verification: 'npm-integrity' as const });
  const skills = importSkills(scanSkills(root, [{ path: north, harness: 'fixture', provenance: provenance('npm:@north/code-check') }, { path: south, harness: 'fixture', provenance: provenance('npm:@south/code-check') }]), home).skills;
  skills.forEach(skill => trustSkill(skill.id, home));

  const result = resolveSkills('Review secure TypeScript code formatting and repository rules.', { home });
  assert.equal(result.candidates.filter(item => item.name === 'code-check').length, 2);
  assert.equal(new Set(result.candidates.filter(item => item.name === 'code-check').map(item => item.logicalId)).size, 2);
  assert.ok(result.candidates.every(item => item.runtimeEligible && item.contentHash.length === 64 && item.namespace));
  assert.equal(result.skills.some(item => item.name === 'code-check'), false);
  assert.ok(result.ambiguities.some(item => item.displayName === 'code-check' && item.logicalIds.length === 2));
});

test('resolver reports shared immutable content under every logical relationship without choosing one alphabetically', () => {
  const root = temp();
  createSkill(root, 'tool/checker', 'checker', 'Validate package identity across source namespaces and manifests.');
  const home = join(temp(), 'shared-content-relationships');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  const registry = readRegistry(home);
  registry.packageVersions.push(packageVersionFor(skill, { sourceType: 'npm', canonicalSource: 'npm:@alternate/checker', contentHash: skill.sha256, acquiredAt: '2026-12-05T00:00:00.000Z', verification: 'npm-integrity' }));
  writeRegistry(registry, home);

  const result = resolveSkills('Validate package identity across source namespaces and manifests.', { home });
  const aliases = result.candidates.filter(item => item.contentId === skill.id);
  assert.equal(new Set(aliases.map(item => item.logicalId)).size, 2);
  assert.equal(result.skills.some(item => item.id === skill.id), false);
  assert.ok(result.ambiguities.some(item => item.displayName === 'checker' && item.logicalIds.length === 2));
});

test('resolver never selects unrelated same-harness skills for provenance alone', () => {
  const root = temp();
  createSkill(root, 'spectral-indexing', 'spectral-indexing', 'Analyze high energy spectral datasets.');
  const home = join(temp(), 'data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'Codex' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  assert.deepEqual(resolveSkills('Paint a watercolor seascape in indigo.', { home, harness: 'codex' }).skills, []);
});

test('resolver ignores common prompt filler and generic action words', () => {
  const root = temp();
  createSkill(root, 'code-review', 'code-review', 'Review TypeScript and code for edge cases, bugs, and small fixes.');
  createSkill(root, 'security-review', 'security-review', 'Threat model workflows and identify defensive security checks.');
  createSkill(root, 'test-design', 'test-design', 'Design boundary and regression tests for software behavior.');
  const home = join(temp(), 'data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  skills.forEach(skill => trustSkill(skill.id, home));
  const result = resolveSkills('Review this TypeScript function for edge cases and suggest the smallest fix.', { home });
  assert.deepEqual(result.skills.map(skill => skill.name), ['code-review']);
});

test('resolver ignores generic Codex skill-resolver wording instead of matching incidental package text', () => {
  const root = temp();
  createSkill(root, 'workspace-surface-audit', 'workspace-surface-audit', 'Audit Codex skill resolver workflows and local workspaces.');
  createSkill(root, 'cloudflare-email-service', 'cloudflare-email-service', 'Build email services that work with local Codex skill workflows.');
  const home = join(temp(), 'generic-resolver-query');
  importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills.forEach(skill => trustSkill(skill.id, home));

  assert.deepEqual(resolveSkills('Update my local Codex skill resolver to work.', { home }).skills, []);
});

test('resolver drops a one-term distractor below half the strongest match', () => {
  const root = temp();
  createSkill(root, 'typescript-review', 'typescript-review', 'Review TypeScript changes carefully.');
  createSkill(root, 'history-index', 'history-index', 'Track change history for records.');
  const home = join(temp(), 'data');
  importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills.forEach(skill => trustSkill(skill.id, home));

  const result = resolveSkills('Review the TypeScript change and mention defects.', { home });
  assert.deepEqual(result.skills.map(skill => skill.name), ['typescript-review']);
});

test('resolver selects the matching domain fixture without indexed single-word spillover', () => {
  const root = temp();
  const skills: [string, string][] = [
    ['code-review', 'Review TypeScript code for edge cases, bugs, and correctness.'],
    ['accessibility-design', 'Design accessible user interfaces with keyboard navigation and screen readers.'],
    ['research-planning', 'Plan research briefs comparing primary sources, evidence, and citations.'],
    ['security-review', 'Threat model password reset workflows, abuse cases, and defensive checks.'],
    ['technical-writing', 'Write technical documentation, README outlines, and migration checklists.'],
    ['test-design', 'Design boundary and regression tests for software behavior and command-line arguments.'],
    ['database-search', 'Explain SQLite FTS5 full-text search and local indexing tradeoffs.'],
    ['refactoring', 'Refactor parsers; separate validation from writes and reduce coupling.']
  ];
  for (const [name, description] of skills) createSkill(root, name, name, description);
  const home = join(temp(), 'data');
  importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills.forEach(skill => trustSkill(skill.id, home));
  const prompts: [string, string][] = [
    ['Review this TypeScript function for edge cases and suggest a fix.', 'code-review'],
    ['Draft an accessible settings checklist with keyboard navigation and screen readers.', 'accessibility-design'],
    ['Plan research using primary sources, evidence comparison, and citations.', 'research-planning'],
    ['Create a threat model for a password reset flow and list defensive checks.', 'security-review'],
    ['Write a README outline for a command-line tool.', 'technical-writing'],
    ['Design boundary tests for command-line arguments.', 'test-design'],
    ['Explain SQLite FTS5 tradeoffs for local search.', 'database-search'],
    ['Plan a refactor for a parser that validates paths before writing records.', 'refactoring']
  ];
  for (const [prompt, expected] of prompts) assert.deepEqual(resolveSkills(prompt, { home }).skills.map(skill => skill.name), [expected]);
  assert.deepEqual(resolveSkills('Tell me one brief, family-friendly joke.', { home }).skills, []);
});

test('resolver uses multiple package-text matches without selecting on one shared word', () => {
  const root = temp();
  const directory = createSkill(root, 'data-notes', 'data-notes', 'A general capability guide.');
  writeFileSync(join(directory, 'SKILL.md'), '---\nname: data-notes\ndescription: A general capability guide.\n---\n\nUse SQLite WAL checkpoints to manage database files for concurrent writers.\n');
  const home = join(temp(), 'package-text-search');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);

  const result = resolveSkills('Checkpoint a WAL database for concurrent writers.', { home });
  assert.equal(result.skills[0]?.name, 'data-notes');
  assert.ok(result.skills[0]?.reasons.some(reason => reason.startsWith('Package text matches:')));
  assert.deepEqual(resolveSkills('Use one WAL.', { home }).skills, []);
});

test('resolver maps accessibility language and downranks explicitly negated domains', () => {
  const root = temp();
  createSkill(root, 'accessibility', 'accessibility', 'Design inclusive UI with WCAG keyboard and screen reader support.');
  createSkill(root, 'research', 'research', 'Conduct research and synthesize source findings.');
  createSkill(root, 'frontend-design', 'frontend-design', 'Build polished responsive websites with clear visual hierarchy.');
  const home = join(temp(), 'semantic-data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  skills.forEach(skill => trustSkill(skill.id, home));
  const task = 'Design an accessible settings panel with keyboard navigation and screen reader support; do not use research methods.';
  const result = resolveSkills(task, { home });
  assert.equal(result.skills[0]?.name, 'accessibility');
  assert.equal(result.skills.some(skill => skill.name === 'research'), false);
  assert.equal(resolveSkills('Create a polished responsive landing page with strong visual hierarchy.', { home }).skills[0]?.name, 'frontend-design');
});

test('resolver keeps RAG guidance alongside MCP skills in mixed-domain prompts', () => {
  const root = temp();
  createSkill(root, 'vector-db-rag-expert', 'vector-db-rag-expert', 'Design RAG systems, vector search, semantic retrieval, and embeddings.');
  createSkill(root, 'mcp-server-architect', 'mcp-server-architect', 'Design MCP servers, tools, and agent integrations.');
  const home = join(temp(), 'mixed-rag-data');
  importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills.forEach(skill => trustSkill(skill.id, home));

  const result = resolveSkills('Improve the RAG system and MCP tool set to help an AI retrieve the right skill workflows.', { home });
  assert.ok(result.skills.some(skill => skill.name === 'vector-db-rag-expert'));
  assert.ok(result.skills.some(skill => skill.name === 'mcp-server-architect'));
  const route = routeSkillTask('Improve the RAG system and MCP tool set to help an AI retrieve the right skill workflows.', { home });
  assert.equal(route.mode, 'semantic');
  assert.ok(route.candidates.some(skill => skill.name === 'vector-db-rag-expert'));
  assert.ok(route.candidates.some(skill => skill.name === 'mcp-server-architect'));
});

test('shared routing uses direct injection only for one clear match and keeps semantic candidates trusted', () => {
  const root = temp();
  createSkill(root, 'api-design', 'api-design', 'Design API schemas, pagination, and versioning.');
  createSkill(root, 'api-security', 'api-security', 'Review API authentication and authorization security.');
  createSkill(root, 'untrusted-rag', 'untrusted-rag', 'Design RAG semantic retrieval and vector search.');
  const home = join(temp(), 'routing-data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  trustSkill(skills.find(skill => skill.name === 'api-design')!.id, home);
  trustSkill(skills.find(skill => skill.name === 'api-security')!.id, home);
  const direct = routeSkillTask('Design an API schema with pagination, response codes, and stable versioning.', { home });
  assert.equal(direct.mode, 'direct');
  if (direct.mode === 'direct') assert.equal(direct.skill.name, 'api-design');
  const ambiguous = routeSkillTask('Review the API design and API security approach, including authentication and versioning.', { home });
  assert.equal(ambiguous.mode, 'semantic');
  assert.ok(ambiguous.candidates.every(candidate => candidate.id !== skills.find(skill => skill.name === 'untrusted-rag')!.id));
  const noMatch = routeSkillTask('Compose a short birthday greeting for my neighbor.', { home });
  assert.equal(noMatch.mode, 'semantic');
});

test('preferred skills and packs bias only relevant trusted matches', () => {
  const root = temp();
  createSkill(root, 'api-design', 'api-design', 'Design API schemas, pagination, status codes, and versioning.');
  createSkill(root, 'python-testing', 'python-testing', 'Test Python applications with pytest fixtures.');
  const home = join(temp(), 'preferences-data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  skills.forEach(skill => trustSkill(skill.id, home));
  const api = skills.find(skill => skill.name === 'api-design')!;
  const python = skills.find(skill => skill.name === 'python-testing')!;
  setPreferredSkill(api.id, true, home);
  setPreferredPack('api-work', [api.id], home);
  const result = resolveSkills('Design a versioned API with pagination.', { home });
  assert.equal(result.skills[0]?.id, api.id);
  assert.ok(result.skills[0]?.reasons.includes('Preferred skill or pack member.'));
  assert.equal(result.skills.some(skill => skill.id === python.id), false);
});

test('explicit packs route by frontmatter tags, avoid conflicts, and return workflow stages', () => {
  const root = temp();
  const researchDir = createSkill(root, 'release-research', 'release-research', 'A general research guide.');
  writeFileSync(join(researchDir, 'SKILL.md'), '---\nname: release-research\ndescription: A general research guide.\nmetadata:\n  tags: ["database migrations"]\n  stage: investigate\n---\n\nCheck migration compatibility.\n');
  const planDir = createSkill(root, 'migration-plan', 'migration-plan', 'A general planning guide.');
  writeFileSync(join(planDir, 'SKILL.md'), '---\nname: migration-plan\ndescription: A general planning guide.\nmetadata:\n  tags: ["database migration"]\n  stage: plan\n  conflicts: [migration-implementation]\n---\n\nPlan a safe migration.\n');
  const implementDir = createSkill(root, 'migration-implementation', 'migration-implementation', 'A general implementation guide.');
  writeFileSync(join(implementDir, 'SKILL.md'), '---\nname: migration-implementation\ndescription: A general implementation guide.\nmetadata:\n  tags: ["database migrations"]\n  stage: implement\n---\n\nImplement the migration.\n');
  createSkill(root, 'copywriting', 'copywriting', 'Write product copy and headlines.');
  const home = join(temp(), 'pack-router-data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  skills.forEach(skill => trustSkill(skill.id, home));
  setPreferredPack('release-engineering', skills.map(skill => skill.id), home);

  const result = resolveSkills('Database migrations implementation', { home, pack: 'release-engineering' });
  const selected = result.skills.map(skill => skill.name);
  assert.ok(selected.includes('release-research'));
  assert.equal(selected.includes('copywriting'), false);
  assert.equal(selected.includes('migration-plan') && selected.includes('migration-implementation'), false);
  assert.deepEqual(result.stages.map(stage => stage.stage), result.stages.map(stage => stage.stage).slice().sort((a, b) => ['plan', 'investigate', 'implement', 'verify'].indexOf(a) - ['plan', 'investigate', 'implement', 'verify'].indexOf(b)));
  assert.ok(result.skills.some(skill => skill.stage === 'investigate'));
  assert.throws(() => resolveSkills('Database migrations', { home, pack: 'missing-pack' }), /Unknown preferred pack/);
});

test('resolver loads declared dependencies, detects cycles, and deduplicates same-name variants', () => {
  const root = temp();
  const parent = createSkill(root, 'workflow-amber', 'workflow-amber', 'Perform amber workflow tasks.');
  const dependency = createSkill(root, 'reference-notes', 'reference-notes', 'Reference notes for workflow.');
  writeFileSync(join(parent, 'SKILL.md'), '---\nname: workflow-amber\ndescription: Perform amber workflow tasks.\ndependencies:\n  - reference-notes\n---\n\n# Amber workflow\n');
  const other = createSkill(root, 'alternate/workflow-amber', 'workflow-amber', 'Perform cobalt workflow tasks.');
  const home = join(temp(), 'data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  skills.forEach(skill => trustSkill(skill.id, home));
  const resolved = resolveSkills('amber workflow tasks', { home });
  assert.equal(resolved.skills[0]?.name, 'reference-notes');
  assert.equal(resolved.skills.length, 2);
  assert.ok(resolved.skills.some(skill => skill.name === 'workflow-amber'));
  const oldNote = skills.find(skill => skill.name === 'reference-notes')!;
  quarantineSkill(oldNote.id, home);
  writeFileSync(join(dependency, 'SKILL.md'), `---\nname: reference-notes\ndescription: Reference notes for workflow.\ndependencies:\n  - ${skills.find(skill => skill.sources.some(source => source.path === parent))!.id}\n---\n\n# Reference notes\n`);
  const changed = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  const cycleSkill = changed.find(skill => skill.name === 'reference-notes' && skill.id !== oldNote.id)!;
  trustSkill(cycleSkill.id, home);
  const cycle = resolveSkills('amber workflow tasks', { home });
  assert.deepEqual(cycle.skills, []);
  assert.ok(other.endsWith('workflow-amber'));
});

test('named dependencies use the best same-name variant and never add a duplicate variant', () => {
  const root = temp();
  createSkill(root, 'amber-workflow', 'amber-workflow', 'Run amber orchestration workflows.');
  const parent = join(root, 'amber-workflow');
  writeFileSync(join(parent, 'SKILL.md'), '---\nname: amber-workflow\ndescription: Run amber orchestration workflows.\ndependencies:\n  - notes\n---\n\n# Amber workflow\n');
  createSkill(root, 'notes-a/notes', 'notes', 'General reference notes for unrelated topics variant 0');
  createSkill(root, 'notes-z/notes', 'notes', 'Amber workflow reference notes for deployment procedures variant 0');
  const home = join(temp(), 'data');
  const imported = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  imported.forEach(skill => trustSkill(skill.id, home));
  const parentRecord = imported.find(skill => skill.name === 'amber-workflow')!;
  assert.deepEqual(skillDependencies(parentRecord.id, home), ['notes']);
  assert.ok(resolveSkills('amber-workflow', { home }).skills.length > 0);
  const preferred = imported.find(skill => skill.description.includes('Amber workflow reference'))!;
  const resolved = resolveSkills('Run the amber workflow using reference notes for deployment.', { home });
  assert.ok(resolved.skills.length > 0, JSON.stringify(resolved));
  assert.equal(resolved.skills.filter(skill => skill.name === 'notes').length, 1);
  assert.ok(resolved.skills.some(skill => skill.id === preferred.id));
  assert.ok(resolved.skills.find(skill => skill.name === 'amber-workflow')?.dependencies.includes(preferred.id));
});

test('named dependency fallback is deterministic when the task ranks no same-name variant', () => {
  const root = temp();
  const parent = createSkill(root, 'amber-workflow', 'amber-workflow', 'Run amber orchestration workflows.');
  writeFileSync(join(parent, 'SKILL.md'), '---\nname: amber-workflow\ndescription: Run amber orchestration workflows.\ndependencies: [notes]\n---\n\n# Amber workflow\n');
  createSkill(root, 'notes-z/notes', 'notes', 'Unrelated general notes.');
  createSkill(root, 'notes-a/notes', 'notes', 'Also unrelated notes.');
  const home = join(temp(), 'fallback-variant-data');
  const imported = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  imported.forEach(skill => trustSkill(skill.id, home));
  const workflow = imported.find(skill => skill.name === 'amber-workflow')!;
  const expected = imported.filter(skill => skill.name === 'notes').map(skill => skill.id).sort()[0]!;
  const resolved = resolveSkills('Use the amber workflow.', { home, preferredIds: [workflow.id] });
  assert.ok(resolved.skills.some(skill => skill.id === workflow.id));
  assert.ok(resolved.skills.find(skill => skill.id === workflow.id)?.dependencies.includes(expected));
});

test('exact-ID dependencies load the pinned content even when same-name variants exist', () => {
  const root = temp();
  const parent = createSkill(root, 'pinned-workflow', 'pinned-workflow', 'Run pinned amber workflows.');
  createSkill(root, 'notes-a/notes', 'notes', 'Generic reference notes.');
  createSkill(root, 'notes-z/notes', 'notes', 'Unrelated alternate notes.');
  const firstHome = join(temp(), 'pinned-workflow-first');
  const first = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), firstHome).skills;
  const pinned = first.find(skill => skill.name === 'notes')!;
  writeFileSync(join(parent, 'SKILL.md'), `---\nname: pinned-workflow\ndescription: Run pinned amber workflows.\ndependencies: [${pinned.id}]\n---\n\n# Workflow\n`);
  const home = join(temp(), 'pinned-workflow-data');
  const imported = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  imported.forEach(skill => trustSkill(skill.id, home));
  const workflow = imported.find(skill => skill.name === 'pinned-workflow')!;
  const pinnedById = imported.find(skill => skill.id === pinned.id)!;
  const resolved = resolveSkills('Use the pinned amber workflow.', { home, preferredIds: [workflow.id] });
  assert.ok(resolved.skills.some(skill => skill.id === workflow.id));
  assert.deepEqual(resolved.skills.find(skill => skill.id === workflow.id)?.dependencies, [pinnedById.id]);
});

test('resolver keeps bounded metadata matches outside the FTS candidate set', () => {
  const root = temp();
  createSkill(root, 'database', 'database', 'Database performance tuning.');
  const home = join(temp(), 'plural-recall-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  const result = resolveSkills('Optimize databases', { home });
  assert.ok(result.skills.some(item => item.id === skill.id), JSON.stringify(result));
});
