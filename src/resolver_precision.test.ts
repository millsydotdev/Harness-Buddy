import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatAntigravityPreInvocation } from './harness.js';
import { dedupeDuplicateSkillGroups } from './lifecycle.js';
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

    // Apply selects the canonical English winner cleanly -> ambiguity gone!
    const applied = dedupeDuplicateSkillGroups(home, { apply: true });
    assert.equal(applied.resolvedNow, 1);
    const after = resolveSkills('zero-downtime PostgreSQL migrations', { home });
    assert.equal(after.ambiguities.length, 0);
    assert.equal(after.skills[0]?.name, 'db-migrations');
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
