import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatAntigravityPreInvocation } from './harness.js';
import { applyPackageLifecycle, dedupeDuplicateSkillGroups, planPackageLifecycle } from './lifecycle.js';
import { readRegistry, registryRevision } from './store.js';
import { resolveSkills } from './resolver.js';
import { importSkills, scanSkills, trustSkill } from './skills.js';

const tempDir = (): string => mkdtempSync(join(tmpdir(), 'harness-buddy-precision-'));

function seedSkill(root: string, folder: string, name: string, description: string, body = 'Follow best practices.'): void {
  const dir = join(root, folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${body}\n`);
}

test('Resolver Precision: ecosystem gates block Unreal Engine, React Native, and generic single-word false positives', () => {
  const root = tempDir();
  try {
    const src = join(root, 'skills');
    const home = join(root, 'home');
    const tauriProj = join(root, 'tauri-app');
    const ueProj = join(root, 'ue-game');
    mkdirSync(join(tauriProj, 'src-tauri'), { recursive: true });
    writeFileSync(join(tauriProj, 'src-tauri', 'tauri.conf.json'), '{}');
    writeFileSync(join(tauriProj, 'package.json'), JSON.stringify({ dependencies: { react: '^19.0.0', tailwindcss: '^4.0.0' } }));
    mkdirSync(ueProj, { recursive: true });
    writeFileSync(join(ueProj, 'MyGame.uproject'), '{}');

    seedSkill(src, 'ue-enhanced-input', 'ue-enhanced-input', 'Configure Unreal Engine input mapping contexts, desktop vs console settings, and input type bindings.');
    seedSkill(src, 'ue-serialization-savegames', 'ue-serialization-savegames', 'Use when implementing save/load, slot management, or binary serialization in Unreal Engine C++ USaveGame.');
    seedSkill(src, 'ue-memory-and-gc', 'ue-memory-and-gc', 'Debug Unreal Engine UObject memory leaks, garbage collection, and asset type references.');
    seedSkill(src, 'ue-animation-system', 'ue-animation-system', 'Unreal Engine character animation graphs and player state machines.');
    seedSkill(src, 'react-native-patterns', 'react-native-patterns', 'React Native mobile app patterns with Expo and native modules.');
    seedSkill(src, 'index', 'index', 'Generic document index helper for listing project files.');
    seedSkill(src, 'tauri-v2', 'tauri-v2', 'Build Tauri v2 desktop apps with Rust backend, IPC commands, and portable settings.');
    seedSkill(src, 'tailwind-expert', 'tailwind-expert', 'Tailwind CSS v4 responsive mobile layouts, sidebar overflow, and design tokens.');
    seedSkill(src, 'database-migration-versioning-expert', 'database-migration-versioning-expert', 'Zero-downtime PostgreSQL migrations, concurrent indexes, and rollback strategies.');
    seedSkill(src, 'godot-gdscript-patterns', 'godot-gdscript-patterns', 'Godot 4 GDScript patterns for CharacterBody2D player state machines and AnimationTree.');

    const imported = importSkills(scanSkills(src, [{ path: src, harness: 'fixture' }]), home);
    for (const s of imported.skills) trustSkill(s.id, home);

    // 1. Frustrated conversational message containing "unreal" MUST stay silent (0 UE skills!)
    const frustrated = 'its picking the wrong skills. we have lots of issues. can you fix please. there just lots of issues its unreal. wrong responses.';
    const frustratedRes = resolveSkills(frustrated, { home, cwd: tauriProj });
    assert.equal(frustratedRes.candidates.length, 0);
    const frustratedHook = formatAntigravityPreInvocation({ conversationId: 'c1', invocationNum: 1, lastUserInput: frustrated, cwd: tauriProj }, home);
    assert.deepEqual(frustratedHook, {});

    // 2. Tauri + TypeScript + settings prompt MUST NOT leak UE skills ("type" must not match "typescript")
    const tauriRes = resolveSkills('Implement Tauri desktop settings, input handling, and TypeScript IPC in our app', { home, cwd: tauriProj });
    assert.ok(tauriRes.candidates.some(c => c.name === 'tauri-v2'));
    assert.ok(!tauriRes.candidates.some(c => c.name.startsWith('ue-')), `Leaked UE skills: ${tauriRes.candidates.map(c => c.name).join(', ')}`);

    // 3. Web React + Tailwind mobile responsive prompt MUST NOT leak React Native
    const webRes = resolveSkills('Fix mobile responsive sidebar overflow in React Tailwind app', { home, cwd: tauriProj });
    assert.equal(webRes.candidates[0]?.name, 'tailwind-expert');
    assert.ok(!webRes.candidates.some(c => c.name === 'react-native-patterns'));

    // 4. PostgreSQL concurrent index migration MUST rank database-migration-versioning-expert #1, NOT generic `index`
    const pgRes = resolveSkills('Add a zero-downtime PostgreSQL migration with concurrent index and rollback', { home, cwd: tauriProj });
    assert.equal(pgRes.candidates[0]?.name, 'database-migration-versioning-expert');

    // 5. Godot 4 prompt MUST NOT leak Unreal Engine (`characterbody2d` / `animationtree` must not prefix-match UE!)
    const godotRes = resolveSkills('Implement a Godot 4 CharacterBody2D player state machine with AnimationTree', { home });
    assert.equal(godotRes.candidates[0]?.name, 'godot-gdscript-patterns');
    assert.ok(!godotRes.candidates.some(c => c.name.startsWith('ue-')));

    // 6. Real Unreal Engine prompt (or .uproject workspace) DOES match Unreal Engine skills!
    const uePromptRes = resolveSkills('Fix Unreal Engine 5 C++ USaveGame binary serialization crash', { home });
    assert.equal(uePromptRes.candidates[0]?.name, 'ue-serialization-savegames');
    const ueWorkspaceRes = resolveSkills('Debug memory leak in save serialization', { home, cwd: ueProj });
    assert.ok(ueWorkspaceRes.candidates.some(c => c.name.startsWith('ue-')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('dedupeDuplicateSkillGroups resolves same-name duplicate ambiguities without deleting packages', () => {
  const root = tempDir();
  try {
    const srcA = join(root, 'src-a');
    const srcB = join(root, 'src-b');
    const home = join(root, 'home');
    seedSkill(srcA, 'db-migrations', 'db-migrations', 'Zero-downtime PostgreSQL database migrations and rollbacks.');
    seedSkill(srcB, 'db-migrations', 'db-migrations', 'Migraciones de base de datos PostgreSQL sin tiempo de inactividad.', 'Contenido en español.');
    writeFileSync(join(srcA,'db-migrations','reference.md'),'PostgreSQL migration rollback details.');

    const impA = importSkills(scanSkills(srcA, [{ path: srcA, harness: 'source-a' }]), home);
    const impB = importSkills(scanSkills(srcB, [{ path: srcB, harness: 'source-b' }]), home);
    for (const s of [...impA.skills, ...impB.skills]) trustSkill(s.id, home);

    // Before dedupe: ambiguous (2 logicalIds sharing name `db-migrations`)
    const before = resolveSkills('zero-downtime PostgreSQL migrations', { home });
    assert.equal(before.ambiguities.length, 1);

    // Dry-run previews 1 duplicate group without mutating
    const dry = dedupeDuplicateSkillGroups(home, { apply: false });
    assert.equal(dry.totalDuplicateGroups, 1);
    assert.equal(dry.resolvedNow, 0);

    // Apply picks the richer exact package; selection alone never creates relevance.
    const applied = dedupeDuplicateSkillGroups(home, { apply: true });
    assert.equal(applied.resolvedNow, 1);
    const after = resolveSkills('zero-downtime PostgreSQL migrations', { home });
    assert.equal(after.ambiguities.length, 0);
    assert.equal(after.skills[0]?.id, impA.skills[0]?.id);
    assert.equal(readRegistry(home).skills.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('explicitly excluded skill cannot return through topic matches or continuation', () => {
  const root = tempDir();
  try {
    const src = join(root, 'skills');
    const home = join(root, 'home');
    seedSkill(src, 'component-cleanup', 'component-cleanup', 'Refactor React rendering, component state and lifecycle.');
    seedSkill(src, 'render-metrics', 'render-metrics', 'Measure rendering latency and React render cost.');
    const { skills } = importSkills(scanSkills(src, [{ path: src, harness: 'fixture' }]), home);
    for (const skill of skills) trustSkill(skill.id, home);
    const excluded = skills.find(skill => skill.name === 'component-cleanup')!;
    const selected = resolveSkills('Measure React rendering latency and cost; do not use `component-cleanup`.', { home, cwd: root, preferredIds: [excluded.id] });
    assert.equal(selected.skills[0]?.name, 'render-metrics');
    assert.ok(!selected.candidates.some(skill => skill.name === excluded.name));
    const noMatch = resolveSkills('Just say hello; skip the component cleanup skill.', { home, cwd: root, preferredIds: [excluded.id] });
    assert.equal(noMatch.skills.length, 0);
    assert.equal(resolveSkills('Use component-cleanup to refactor React state.', { home, cwd: root }).skills[0]?.id, excluded.id);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test('same-name alternatives retain their own evidence and never inherit another owner\'s relevance', () => {
  const root = tempDir();
  try {
    const sourceA = join(root, 'source-a');
    const sourceB = join(root, 'source-b');
    const sourceC = join(root, 'source-c');
    const sourceD = join(root, 'source-d');
    const home = join(root, 'home');
    const reversedHome = join(root, 'reversed-home');
    seedSkill(sourceA, 'diagnostics', 'diagnostics', 'PostgreSQL vacuum bloat transactional indexes migration deadlocks recovery.', 'Inspect PostgreSQL vacuum bloat and transactional index migration deadlocks before recovery.');
    seedSkill(sourceB, 'diagnostics', 'diagnostics', 'PostgreSQL vacuum indexes migration overview.', 'Inspect PostgreSQL indexes during migration.');
    seedSkill(sourceC, 'diagnostics', 'diagnostics', 'Astronomy telescope optical spectroscopy calibration.', 'Inspect telescope calibration.');
    seedSkill(sourceD,'diagnostics','diagnostics','PostgreSQL backup basics.','Check backups.');
    const task = 'Investigate PostgreSQL vacuum bloat transactional indexes migration deadlocks recovery';
    const install = (src: string, targetHome: string) => {
      const scan=scanSkills(src,[{path:src,harness:'fixture'}]);
      assert.equal(scan.skills.length,1);assert.equal(scan.skills[0]?.valid,true);
      const skill=importSkills(scan,targetHome).skills.find(item=>item.sha256===scan.skills[0]?.sha256);
      assert.ok(skill);
      trustSkill(skill.id, targetHome);
      return skill.id;
    };
    const a = install(sourceA, home);
    const initial = resolveSkills(task, { home, maxRootCandidates: 10 });
    const initialA = initial.candidates.find(item => item.contentId === a)!;
    assert.ok(initialA.score > 0);
    const b = install(sourceB, home);
    const c = install(sourceC, home);
    const d = install(sourceD, home);
    assert.equal(new Set([a,b,c,d]).size,4);
    assert.ok(readRegistry(home).skills.every(skill=>skill.runtimeTrust==='trusted'&&skill.trustHash===skill.sha256));
    const full = resolveSkills(task, { home, maxRootCandidates: 10 });
    const matchedA = full.candidates.find(item => item.contentId === a)!;
    const matchedB = full.candidates.find(item => item.contentId === b)!;
    const unmatchedC = full.candidates.find(item => item.contentId === c)!;
    const weakD=full.candidates.find(item=>item.contentId===d)!;
    // The original strongest score/reasons must survive a later weaker content hit.
    assert.equal(matchedA.score, initialA.score);
    assert.deepEqual(matchedA.reasons, initialA.reasons);
    assert.ok(matchedB.score > 0 && matchedB.score < matchedA.score);
    assert.ok(weakD.score>0&&weakD.score<matchedB.score);
    assert.ok(weakD.reasons.some(reason=>reason.includes('postgresql')));
    assert.equal(unmatchedC.score, 0);
    assert.ok(unmatchedC.reasons.some(reason => reason.includes('no independent relevance match')));
    assert.equal(unmatchedC.description, 'Astronomy telescope optical spectroscopy calibration.');
    assert.equal(full.skills.length, 0);
    assert.equal(full.ambiguities[0]?.logicalIds.length, 4);

    // Reversing the import order cannot change identities, scores or evidence.
    install(sourceD, reversedHome);
    install(sourceC, reversedHome);
    install(sourceB, reversedHome);
    install(sourceA, reversedHome);
    const reverse = resolveSkills(task, { home: reversedHome, maxRootCandidates: 10 });
    assert.deepEqual(reverse.candidates, full.candidates);
    assert.deepEqual(reverse.ambiguities, full.ambiguities);

    const select = (contentId: string, logicalId: string, targetHome=home) => {
      const intent = { operation: 'select' as const, contentId, logicalId };
      applyPackageLifecycle(intent, planPackageLifecycle(intent, targetHome).planId, targetHome);
    };
    // Below relative selection threshold: positive evidence is visible but a
    // canonical preference cannot promote it into an automatic load.
    select(d,weakD.logicalId,reversedHome);
    const weakSelected=resolveSkills(task,{home:reversedHome,maxRootCandidates:10});
    assert.equal(weakSelected.ambiguities.length,0);
    assert.equal(weakSelected.skills.length,0);
    assert.equal(weakSelected.candidates.find(item=>item.contentId===d)?.score,weakD.score);
    select(a, matchedA.logicalId);
    const chosen = resolveSkills(task, { home, maxRootCandidates: 10 });
    assert.equal(chosen.ambiguities.length, 0);
    assert.deepEqual(chosen.skills.map(item => item.id), [a]);
    assert.ok(chosen.candidates.some(item => item.contentId === b), 'The other owner remains visible, not selected.');

    // An explicit exact requirement remains available without semantic substitution.
    const exact = resolveSkills(task, { home, requiredSkills: [{ logicalId: unmatchedC.logicalId, contentId: c }] });
    assert.equal(exact.requirements[0]?.status, 'exact-verified');
    assert.equal(exact.requirements[0]?.contentId, c);
    assert.equal(exact.skills.find(item => item.id === c)?.required, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('required roots and optional recommendation use one registry revision and complete verified closure', () => {
  const root = tempDir();
  try {
    const src = join(root, 'skills');
    const home = join(root, 'home');
    seedSkill(src, 'transaction-review', 'transaction-review', 'Review transactional rollback and migration failures.');
    seedSkill(src, 'schema-check', 'schema-check', 'Inspect schema versioning and migration compatibility.');
    seedSkill(src, 'migration-bench', 'migration-bench', 'Benchmark PostgreSQL migration throughput and deadlocks.');
    const { skills } = importSkills(scanSkills(src, [{ path: src, harness: 'fixture' }]), home);
    skills.forEach(skill => trustSkill(skill.id, home));
    const revision = registryRevision(home);
    const required = ['schema-check', 'transaction-review'];
    const result = resolveSkills('Benchmark PostgreSQL migration throughput and deadlocks', { home, requiredSkills: required });
    assert.equal(result.resolutionStatus, 'exact-verified');
    assert.ok(result.requirements.every(item => item.status === 'exact-verified'));
    assert.deepEqual(result.skills.filter(item => item.required).map(item => item.name).sort(), [...required].sort());
    assert.ok(result.recommendations.some(item => item.name === 'migration-bench'));
    assert.equal(result.dependencyPlan?.registryRevision, revision);
    assert.equal(registryRevision(home), revision);
    assert.ok(result.estimatedTokens <= result.budget);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
