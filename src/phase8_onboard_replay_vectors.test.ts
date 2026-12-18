import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generateAbBenchmarkReport, initAbBenchmarkSuite, listAbBenchmarkSuites, recordAbTrialResult } from './benchmark_ab.js';
import { addContext } from './context.js';
import { buildSessionReplay } from './flight_recorder.js';
import { createGoal, recordVerificationResult, saveCheckpoint } from './goals.js';
import { onboardProject } from './onboard.js';
import { recordAuditEvent } from './security_guard.js';
import { importSkills, scanSkills, trustSkill } from './skills.js';
import { addTask } from './tasks.js';
import { hybridSearchSkills, indexSkillVectors, localNgramEmbed, vectorIndexStatus } from './vector_search.js';
import { addRepoToWorkspace, buildWorkspaceHandoff, createWorkspaceGroup, deleteWorkspaceGroup, listWorkspaceGroups, removeRepoFromWorkspace } from './workspaces.js';

const tempDir = (prefix: string): string => mkdtempSync(join(tmpdir(), `sm-p8-${prefix}-`));

test('Phase 8: guided repo onboarding detects stack, recommends skills/LSP/policies, and scaffolds companion.json + lockfile', () => {
  const home = tempDir('onboard-home');
  const project = tempDir('onboard-proj');
  const skillSrc = tempDir('onboard-skills');
  try {
    mkdirSync(join(skillSrc, 'typescript-testing'), { recursive: true });
    writeFileSync(join(skillSrc, 'typescript-testing/SKILL.md'), '---\nname: typescript-testing\ndescription: TypeScript and React testing guidelines.\n---\n\nWrite strict tests.\n');
    const skill = importSkills(scanSkills(skillSrc, [{ path: skillSrc, harness: 'fixture' }]), home).skills[0]!;
    trustSkill(skill.id, home);

    writeFileSync(join(project, 'package.json'), JSON.stringify({
      name: 'demo-web',
      scripts: { test: 'vitest', build: 'vite build', lint: 'eslint .' },
      dependencies: { react: '^19.0.0' },
      devDependencies: { typescript: '^5.7.0' }
    }));
    mkdirSync(join(project, 'migrations'), { recursive: true });

    // Dry-run does not write files.
    const dry = onboardProject({ projectPath: project, apply: false, home });
    assert.equal(dry.applied, false);
    assert.ok(dry.detectedStacks.includes('typescript'));
    assert.ok(dry.detectedStacks.includes('react'));
    assert.ok(dry.detectedStacks.includes('database'));
    assert.equal(dry.recommendedSecurityProfile, 'strict');
    assert.ok(dry.recommendedLspPresets.includes('typescript'));
    assert.ok(dry.recommendedChecks.includes('tests'));
    assert.ok(dry.recommendedPolicyRules.some(r => r.id === 'protect-migrations'));
    assert.equal(dry.recommendedSkills[0]?.name, 'typescript-testing');
    assert.equal(existsSync(join(project, 'companion.json')), false);

    // Apply writes companion.json and companion.lock.json.
    const applied = onboardProject({ projectPath: project, apply: true, home });
    assert.equal(applied.applied, true);
    assert.ok(existsSync(join(project, 'companion.json')));
    assert.ok(existsSync(join(project, 'companion.lock.json')));
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
    rmSync(skillSrc, { recursive: true, force: true });
  }
});

test('Phase 8: session flight recorder merges audits, verifications, and checkpoints chronologically with secret redaction', () => {
  const home = tempDir('replay-home');
  const project = tempDir('replay-proj');
  try {
    recordAuditEvent({
      projectPath: project,
      harness: 'claude',
      category: 'pre-tool',
      action: 'Bash:cmd-raw-secret-cli',
      decision: 'deny',
      reason: 'Blocked secret sk-1234567890abcdefghijklmnop in command.',
      home
    });
    recordVerificationResult({
      projectPath: project,
      checkName: 'tests',
      command: 'npm test',
      passed: true,
      harness: 'claude',
      summary: '330 passed',
      home
    });
    saveCheckpoint({
      projectPath: project,
      sourceHarness: 'claude',
      summary: 'Implemented flight recorder',
      nextAction: 'Run final verification',
      home
    });

    const replay = buildSessionReplay({ projectPath: project, limit: 50, home });
    assert.equal(replay.schemaVersion, 1);
    assert.ok(replay.totalEvents >= 3);
    assert.equal(replay.countsBySource.audit >= 1, true);
    assert.equal(replay.countsBySource.verification >= 1, true);
    assert.equal(replay.countsBySource.checkpoint >= 1, true);
    // Secret token must be redacted in timeline output.
    assert.equal(JSON.stringify(replay).includes('sk-1234567890abcdefghijklmnop'), false);
    // Strictly chronological ascending order.
    for (let i = 1; i < replay.events.length; i++) {
      assert.ok(replay.events[i - 1]!.timestamp <= replay.events[i]!.timestamp);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test('Phase 8: optional local hybrid vector search indexes trusted skills and fuses FTS5 + vector similarity via RRF', async () => {
  const home = tempDir('vec-home');
  const src = tempDir('vec-skills');
  try {
    mkdirSync(join(src, 'postgresql-indexing'), { recursive: true });
    writeFileSync(join(src, 'postgresql-indexing/SKILL.md'), '---\nname: postgresql-indexing\ndescription: Optimize PostgreSQL queries with btree and gin indexes.\n---\n\nAnalyze explain plans.\n');
    mkdirSync(join(src, 'godot-shaders'), { recursive: true });
    writeFileSync(join(src, 'godot-shaders/SKILL.md'), '---\nname: godot-shaders\ndescription: Author Godot spatial and canvas_item fragment shaders.\n---\n\nWrite shader code.\n');

    const imported = importSkills(scanSkills(src, [{ path: src, harness: 'fixture' }]), home).skills;
    for (const s of imported) trustSkill(s.id, home);

    assert.equal(localNgramEmbed('postgres').length, 256);
    const idx = await indexSkillVectors({ provider: 'local-ngrams', home });
    assert.equal(idx.indexed, 2);
    assert.equal(vectorIndexStatus(home).count, 2);

    // Paraphrased / morphological query ("postgres indexing") ranks postgresql-indexing first via RRF.
    const hits = await hybridSearchSkills('postgres index optimization', { home });
    assert.ok(hits.length >= 1);
    assert.equal(hits[0]?.name, 'postgresql-indexing');
    assert.ok((hits[0]?.vectorScore ?? 0) > 0);
    assert.ok(hits[0]!.rrfScore > 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(src, { recursive: true, force: true });
  }
});

test('Phase 8: multi-repo workspace groups aggregate goals, tasks, verifications, checkpoints, and pinned context without leaking host paths', () => {
  const home = tempDir('ws-home');
  const frontend = tempDir('ws-frontend');
  const backend = tempDir('ws-backend');
  try {
    createWorkspaceGroup({ name: 'shop-stack', description: 'Fullstack e-commerce monorepo split', repos: [{ path: frontend, label: 'web-ui' }], home });
    addRepoToWorkspace('shop-stack', backend, 'api-server', home);
    assert.equal(listWorkspaceGroups(home).length, 1);

    createGoal({ projectPath: frontend, title: 'Ship checkout UI', requiredChecks: ['ui-qa'], enforceGate: true, home });
    addTask({ projectPath: backend, title: 'Add Stripe webhook idempotency', home });
    addContext({ scope: 'project', projectPath: backend, kind: 'architecture', title: 'API Contract', body: 'All money fields use integer cents.', pinned: true, home });
    saveCheckpoint({ projectPath: frontend, sourceHarness: 'antigravity', summary: 'Checkout form wired', nextAction: 'Run UI QA check', home });

    const handoff = buildWorkspaceHandoff('shop-stack', home);
    assert.equal(handoff.repoCount, 2);
    assert.equal(handoff.allGatesAllowed, false);
    assert.equal(handoff.repos.find(r => r.label === 'web-ui')?.activeGoals.length, 1);
    assert.equal(handoff.repos.find(r => r.label === 'api-server')?.openTasks.length, 1);
    assert.equal(handoff.repos.find(r => r.label === 'api-server')?.pinnedContext.length, 1);
    // No raw host paths leaked into MCP-safe handoff payload.
    const serialized = JSON.stringify(handoff);
    assert.equal(serialized.includes(frontend), false);
    assert.equal(serialized.includes(backend), false);

    removeRepoFromWorkspace('shop-stack', 'api-server', home);
    assert.equal(buildWorkspaceHandoff(frontend, home).repoCount, 1);
    assert.equal(deleteWorkspaceGroup('shop-stack', home), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(frontend, { recursive: true, force: true });
    rmSync(backend, { recursive: true, force: true });
  }
});

test('Phase 8: paired A/B impact benchmark harness randomizes blinded arms and computes unblinded impact deltas', () => {
  const home = tempDir('ab-home');
  try {
    const suite = initAbBenchmarkSuite({
      name: 'Auth Refactor Trial',
      model: 'claude-sonnet-4',
      tasks: ['Fix JWT refresh race', 'Add rate-limit middleware'],
      seed: 'deterministic-seed-42',
      home
    });
    assert.equal(listAbBenchmarkSuites(home).length, 1);
    assert.equal(suite.trials.length, 2);

    for (const trial of suite.trials) {
      const compArm = trial.armMapping.A === 'with-companion' ? 'A' : 'B';
      const baseArm = compArm === 'A' ? 'B' : 'A';
      recordAbTrialResult({
        suiteId: suite.suiteId, trialId: trial.trialId, arm: compArm,
        durationMs: 42_000, inputTokens: 18_000, outputTokens: 2_000,
        testsPassed: true, guardrailBlocks: 1, reviewerScore: 5, home
      });
      recordAbTrialResult({
        suiteId: suite.suiteId, trialId: trial.trialId, arm: baseArm,
        durationMs: 65_000, inputTokens: 45_000, outputTokens: 5_000,
        testsPassed: false, guardrailBlocks: 0, reviewerScore: 3, home
      });
    }

    // Blinded report hides armMapping.
    const blinded = generateAbBenchmarkReport(suite.suiteId, { unblind: false, home }) as { blinded: boolean };
    assert.equal(blinded.blinded, true);
    assert.equal(JSON.stringify(blinded).includes('with-companion'), false);

    // Manual counts without structured provenance are not measured savings.
    const report = generateAbBenchmarkReport(suite.suiteId, { unblind: true, home }) as {
      blinded: boolean;
      summary: {
        withCompanion: { passRate: number; guardrailBlocks: number };
        baseline: { passRate: number };
        deltas: { tokenDeltaPct: number | null; passRateDelta: number; reviewerWins: { withCompanion: number; baseline: number } };
      };
    };
    assert.equal(report.blinded, false);
    assert.equal(report.summary.withCompanion.passRate, 1);
    assert.equal(report.summary.baseline.passRate, 0);
    assert.equal(report.summary.withCompanion.guardrailBlocks, 2);
    assert.equal(report.summary.deltas.tokenDeltaPct, null);
    assert.equal(report.summary.deltas.reviewerWins.withCompanion, 2);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
