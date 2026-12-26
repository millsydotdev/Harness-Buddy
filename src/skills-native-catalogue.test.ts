import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { getSkill, importSkills, scanSkills, setSkillPermission, trustSkill, trustedSkill } from './skills.js';
import { readRegistry } from './store.js';
import { capabilitySupport, nativeCapabilityTarget, nativeSkillLinked, knownNativeSkillPublications, restoreWiring, unpublishNativeSkill, wireCapability } from './capabilities.js';
import { applyNativeCatalogue, applySavedNativeCataloguePlan, evaluateRequiredSkillPolicy, planNativeCatalogue, reconcileNativeCatalogue, saveNativeCataloguePlan, writeNativeCatalogue } from './native_catalogue.js';
import { canonicalSource } from './packages.js';
import { temp, createSkill } from './skills.test-helper.js';

test('trusted skills wire and restore across documented native skill harnesses', () => {
  const root = temp();
  createSkill(root, 'portable-skill', 'portable-skill', 'A portable skill.');
  const library = join(temp(), 'library');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), library).skills[0]!;
  trustSkill(skill.id, library);
  const harnessHome = temp();
  assert.equal(nativeCapabilityTarget('skill', 'gemini', harnessHome), join(harnessHome, '.agents/skills'));
  assert.equal(nativeCapabilityTarget('skill', 'goose', harnessHome), join(harnessHome, '.agents/skills'));
  assert.equal(capabilitySupport('skill', 'cursor'), 'native');
  for (const harness of ['codex', 'claude', 'gemini', 'opencode', 'antigravity', 'pi', 'goose'] as const) {
    const wired = wireCapability(skill.id, harness, harnessHome, library);
    const nativeSkill = join(wired.target, 'portable-skill', 'SKILL.md');
    assert.equal(existsSync(nativeSkill), true, `${harness} destination`);
    assert.equal(nativeSkillLinked(skill.id, harness, harnessHome, library), true, `${harness} exact hash`);
    writeFileSync(nativeSkill, 'tampered');
    assert.equal(nativeSkillLinked(skill.id, harness, harnessHome, library), false, `${harness} tampered hash`);
    writeFileSync(nativeSkill, getSkill(skill.id, library).content);
    restoreWiring(wired.transaction, library, harnessHome);
    assert.equal(existsSync(nativeSkill), false, `${harness} rollback`);
  }
});

test('shared native roots use one destination-owned publication record across harness labels', () => {
  const root = temp();
  createSkill(root, 'shared-root-skill', 'shared-root-skill', 'A skill for harnesses sharing .agents/skills.');
  const library = join(temp(), 'shared-root-library');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), library).skills[0]!;
  trustSkill(skill.id, library);
  const harnessHome = temp();
  const codex = wireCapability(skill.id, 'codex', harnessHome, library);
  const gemini = wireCapability(skill.id, 'gemini', harnessHome, library);
  assert.equal(codex.target, gemini.target);
  assert.deepEqual(knownNativeSkillPublications(skill.id, harnessHome, library), ['codex', 'gemini', 'goose', 'freebuff']);
  assert.equal(nativeSkillLinked(skill.id, 'goose', harnessHome, library), true);
  restoreWiring(gemini.transaction, library, harnessHome);
  assert.equal(nativeSkillLinked(skill.id, 'codex', harnessHome, library), true);
  restoreWiring(codex.transaction, library, harnessHome);
  assert.equal(existsSync(join(codex.target, skill.name)), false);
});

test('project native catalogue resolves selected versions and dependency closure without a receipt', () => {
  const root = temp();
  const parent = createSkill(root, 'catalogue-parent', 'catalogue-parent', 'A selected native skill.', { 'references/guide.md': 'allowed reference', 'scripts/run.sh': '#!/bin/sh\nexit 0\n' });
  writeFileSync(join(parent, 'SKILL.md'), '---\nname: catalogue-parent\ndescription: A selected native skill.\ndependencies:\n  - catalogue-dependency\n---\n\nComplete parent instructions.');
  chmodSync(join(parent, 'scripts/run.sh'), 0o755);
  createSkill(root, 'catalogue-dependency', 'catalogue-dependency', 'A required dependency.');
  const library = join(temp(), 'library');
  const imported = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), library).skills;
  imported.forEach(skill => trustSkill(skill.id, library));
  setSkillPermission(imported.find(skill => skill.name === 'catalogue-parent')!.id, 'supportingResources', true, library);
  const project = temp();
  const registry = readRegistry(library);
  const logicalId = registry.packageVersions.find(item => item.name === 'catalogue-parent')!.logicalId;
  const catalogue = { version: 1 as const, packages: [{ logicalId, required: true }] };
  writeNativeCatalogue(project, catalogue);
  const plan = planNativeCatalogue(catalogue, 'codex', project, library);
  assert.equal(plan.status, 'resolved');
  assert.equal(plan.packages.length, 2);
  const reviewed = saveNativeCataloguePlan(catalogue, 'codex', project, library);
  const applied = applySavedNativeCataloguePlan(reviewed.planId, 'codex', project, library);
  assert.equal(applied.packages.length, 2);
  assert.equal(readFileSync(join(project, '.agents/skills/catalogue-parent/SKILL.md'), 'utf8').includes('Complete parent instructions.'), true);
  assert.equal(readFileSync(join(project, '.agents/skills/catalogue-parent/references/guide.md'), 'utf8'), 'allowed reference');
  assert.equal(existsSync(join(project, '.agents/skills/catalogue-parent/scripts/run.sh')), false);
  assert.equal(existsSync(join(project, '.agents/skills/catalogue-dependency/SKILL.md')), true);
  const emptyCatalogue = { version: 1 as const, packages: [] };
  assert.deepEqual(reconcileNativeCatalogue(emptyCatalogue, 'codex', project, library).stalePublications, imported.map(skill => skill.id).sort());
  writeNativeCatalogue(project, emptyCatalogue);
  const reconciled = reconcileNativeCatalogue(emptyCatalogue, 'codex', project, library, true);
  assert.ok('unpublished' in reconciled);
  assert.equal(reconciled.unpublished.length, 2);
  assert.equal(existsSync(join(project, '.agents/skills/catalogue-parent')), false);
  assert.equal(existsSync(join(project, '.agents/skills/catalogue-dependency')), false);
});

test('project catalogue publishes, rolls back and reconciles each main host at its actual project native skill root', () => {
  const root = temp();
  createSkill(root, 'scoped-native', 'scoped-native', 'An authored native project fixture.');
  const library = join(temp(), 'library');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), library).skills[0]!;
  trustSkill(skill.id, library);
  const catalogue = { version: 1 as const, packages: [{ logicalId: readRegistry(library).packageVersions[0]!.logicalId, required: false }] };
  const empty = { version: 1 as const, packages: [] };
  for (const [harness, relativeRoot] of [
    ['codex', '.agents/skills'], ['claude', '.claude/skills'], ['gemini', '.agents/skills'],
    ['cursor', '.cursor/skills'], ['opencode', '.opencode/skills'], ['pi', '.pi/skills'],
    ['antigravity', '.agents/skills'],
  ] as const) {
    const project = temp();
    const target = join(project, relativeRoot);
    writeNativeCatalogue(project, catalogue);
    const plan = saveNativeCataloguePlan(catalogue, harness, project, library);
    assert.equal(plan.plan.scope, 'project');
    assert.equal(plan.plan.target, target);
    const result = applySavedNativeCataloguePlan(plan.planId, harness, project, library);
    assert.equal(result.transactions.length, 1);
    assert.ok(existsSync(join(target, 'scoped-native/SKILL.md')));
    assert.equal(nativeSkillLinked(skill.id, harness, project, library, 'project'), true);
    assert.equal(planNativeCatalogue(catalogue, harness, project, library).unchanged.length, 1);
    assert.equal(planNativeCatalogue(catalogue, harness, project, library).legacyProjectPublications.length, 0);
    restoreWiring(result.transactions[0]!, library, project);
    assert.equal(existsSync(join(target, 'scoped-native/SKILL.md')), false);
    assert.equal(nativeSkillLinked(skill.id, harness, project, library, 'project'), false);
    const again = saveNativeCataloguePlan(catalogue, harness, project, library);
    applySavedNativeCataloguePlan(again.planId, harness, project, library);
    writeFileSync(join(target, 'unrelated.txt'), 'Keep unrelated user content.');
    writeNativeCatalogue(project, empty);
    const remove = saveNativeCataloguePlan(empty, harness, project, library);
    assert.deepEqual(remove.plan.removals, [skill.id]);
    applySavedNativeCataloguePlan(remove.planId, harness, project, library);
    assert.equal(existsSync(join(target, 'scoped-native')), false);
    assert.equal(readFileSync(join(target, 'unrelated.txt'), 'utf8'), 'Keep unrelated user content.');
    if (harness === 'opencode') assert.equal(existsSync(join(project, '.config/opencode/skills')), false);
    if (harness === 'pi') assert.equal(existsSync(join(project, '.pi/agent/skills')), false);
    if (harness === 'antigravity') assert.equal(existsSync(join(project, '.gemini/config/skills')), false);
  }
  const oldProject = temp();
  wireCapability(skill.id, 'opencode', oldProject, library, 'global');
  writeNativeCatalogue(oldProject, catalogue);
  const legacy = planNativeCatalogue(catalogue, 'opencode', oldProject, library);
  assert.deepEqual(legacy.legacyProjectPublications, [skill.id]);
  assert.throws(() => saveNativeCataloguePlan(catalogue, 'opencode', oldProject, library), /conflicting/);
  assert.equal(existsSync(join(oldProject, '.config/opencode/skills/scoped-native/SKILL.md')), true);
  assert.equal(existsSync(join(oldProject, '.opencode/skills')), false);
  const legacyManifest = readdirSync(join(library, 'backups')).filter(name => /^native-skill-/.test(name)).map(name => join(library, 'backups', name)).find(path => JSON.parse(readFileSync(path, 'utf8')).homeDir === oldProject)!;
  const legacyBytes = readFileSync(legacyManifest, 'utf8');
  writeFileSync(legacyManifest, '{');
  assert.throws(() => planNativeCatalogue(catalogue, 'opencode', oldProject, library));
  assert.ok(existsSync(join(oldProject, '.config/opencode/skills/scoped-native/SKILL.md')));
  writeFileSync(legacyManifest, legacyBytes);

  const tampered = temp();
  writeNativeCatalogue(tampered, catalogue);
  const saved = saveNativeCataloguePlan(catalogue, 'opencode', tampered, library);
  const savedPath = join(library, 'native-catalogue-plans', saved.planId + '.json');
  const raw = JSON.parse(readFileSync(savedPath, 'utf8'));
  raw.plan.target = join(tampered, '.config/opencode/skills');
  writeFileSync(savedPath, JSON.stringify(raw));
  assert.throws(() => applySavedNativeCataloguePlan(saved.planId, 'opencode', tampered, library), /stale/);
  assert.equal(existsSync(join(tampered, '.opencode/skills')), false);
  const tamperedRemoval = saveNativeCataloguePlan(catalogue, 'opencode', tampered, library);
  applySavedNativeCataloguePlan(tamperedRemoval.planId, 'opencode', tampered, library);
  const noRemoval = saveNativeCataloguePlan(catalogue, 'opencode', tampered, library);
  const noRemovalPath = join(library, 'native-catalogue-plans', noRemoval.planId + '.json');
  const tamperedPlan = JSON.parse(readFileSync(noRemovalPath, 'utf8'));
  tamperedPlan.plan.removals = [skill.id];
  writeFileSync(noRemovalPath, JSON.stringify(tamperedPlan));
  assert.throws(() => applySavedNativeCataloguePlan(noRemoval.planId, 'opencode', tampered, library), /plan changed/);
  assert.equal(existsSync(join(tampered, '.opencode/skills/scoped-native/SKILL.md')), true);
});

test('unfinished native catalogue mutation fences another save or reconciliation', () => {
  const root = temp(); createSkill(root, 'recover-native', 'recover-native', 'An authored recovery fixture.');
  const library = join(temp(), 'library');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), library).skills[0]!;
  trustSkill(skill.id, library);
  const project = temp();
  const catalogue = { version: 1 as const, packages: [{ logicalId: readRegistry(library).packageVersions[0]!.logicalId, required: false }] };
  writeNativeCatalogue(project, catalogue);
  const prepared = saveNativeCataloguePlan(catalogue, 'codex', project, library);
  const path = join(library, 'native-catalogue-plans', prepared.planId + '.json');
  const receipt = JSON.parse(readFileSync(path, 'utf8'));
  receipt.state = 'applying';
  writeFileSync(path, JSON.stringify(receipt));
  for (const host of ['codex', 'gemini', 'antigravity', 'goose', 'freebuff'] as const) {
    assert.throws(() => saveNativeCataloguePlan(catalogue, host, project, library), /needs recovery/);
    assert.throws(() => applyNativeCatalogue(catalogue, host, project, library), /needs recovery/);
    assert.throws(() => reconcileNativeCatalogue(catalogue, host, project, library, true), /needs recovery/);
  }
  assert.equal(existsSync(join(project, '.agents/skills')), false);
  assert.equal(saveNativeCataloguePlan(catalogue, 'opencode', project, library).plan.target, join(project, '.opencode/skills'));
  delete receipt.plan.scope; // unresolved older receipt must fence the project
  writeFileSync(path, JSON.stringify(receipt));
  assert.throws(() => saveNativeCataloguePlan(catalogue, 'opencode', project, library), /legacy or unknown/);
  assert.equal(existsSync(join(project, '.opencode/skills')), false);
});

test('project publication fences global CLI uninstall and immutable inventory refuses foreign-file manifest tampering', () => {
  const source = temp(); createSkill(source, 'publication-fence', 'publication-fence', 'An authored managed publication.');
  const library = join(temp(), 'library');
  const skill = importSkills(scanSkills(source, [{ path: source, harness: 'fixture' }]), library).skills[0]!;
  trustSkill(skill.id, library);
  const logical = readRegistry(library).packageVersions.find(row => row.contentId === skill.id)!.logicalId;
  const project = temp(); const other = temp();
  const catalogue = { version: 1 as const, packages: [{ logicalId: logical, required: false }] };
  writeNativeCatalogue(project, catalogue);
  applySavedNativeCataloguePlan(saveNativeCataloguePlan(catalogue, 'opencode', project, library).planId, 'opencode', project, library);
  const installed = join(project, '.opencode/skills/publication-fence/SKILL.md');
  const manifestPath = join(library, 'backups', readdirSync(join(library, 'backups')).find(name => name.startsWith('native-skill-'))!);
  const original = readFileSync(manifestPath, 'utf8');
  const foreign = join(project, '.opencode/skills/publication-fence/foreign.md');
  writeFileSync(foreign, 'Unrelated user content.');
  const tampered = JSON.parse(original);
  tampered.files.push({ path: 'publication-fence/foreign.md', sha256: createHash('sha256').update(readFileSync(foreign)).digest('hex') });
  writeFileSync(manifestPath, JSON.stringify(tampered));
  assert.throws(() => unpublishNativeSkill(skill.id, 'opencode', project, library, 'project'), process.platform === 'win32' ? /Windows skill receipt does not match the publication owner/ : /immutable historical package/);
  assert.ok(existsSync(installed));
  assert.equal(readFileSync(foreign, 'utf8'), 'Unrelated user content.');
  writeFileSync(manifestPath, original);
  const cli = join(process.cwd(), 'dist/cli.js');
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, 'packages', 'uninstall', logical, skill.id, '--json', ...args], { cwd: other, encoding: 'utf8', env: { ...process.env, HOME: other, HARNESS_BUDDY_HOME: library } });
  const blocked = JSON.parse(run('--dry-run').stdout);
  assert.match(blocked.blockers.join(' '), /managed native publications/);
  assert.notEqual(run('--apply', '--plan-id', blocked.planId).status, 0);
  assert.ok(readRegistry(library).skills.some(row => row.id === skill.id));
  writeFileSync(manifestPath, '{');
  const uncertain = JSON.parse(run('--dry-run').stdout);
  assert.match(uncertain.blockers.join(' '), /inventory is incomplete or malformed/);
  writeFileSync(manifestPath, original);
  assert.equal(unpublishNativeSkill(skill.id, 'opencode', project, library, 'project'), 1);
  assert.equal(existsSync(installed), false);
  assert.equal(readFileSync(foreign, 'utf8'), 'Unrelated user content.');
  const ready = JSON.parse(run('--dry-run').stdout);
  assert.equal(ready.blockers.length, 0, ready.blockers.join(' '));
  assert.equal(run('--apply', '--plan-id', ready.planId).status, 0);
  assert.equal(readRegistry(library).skills.some(row => row.id === skill.id), false);
  assert.equal(readFileSync(foreign, 'utf8'), 'Unrelated user content.');
});

test('native cleanup uses current ownership records and catalogue writes reject symlink targets', () => {
  const root = temp();
  createSkill(root, 'guarded-native', 'guarded-native', 'Guarded reconciliation fixture.');
  const library = join(temp(), 'library');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), library).skills[0]!;
  trustSkill(skill.id, library);
  const project = temp();
  const catalogue = { version: 1 as const, packages: [{ logicalId: readRegistry(library).packageVersions[0]!.logicalId, required: false }] };
  writeNativeCatalogue(project, catalogue);
  applyNativeCatalogue(catalogue, 'codex', project, library);
  const manifestPath = join(library, 'backups', readdirSync(join(library, 'backups')).find(name => name.startsWith('native-skill-'))!);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { transaction: string };
  const backupPath = join(library, 'backups', `capability-wire-${manifest.transaction}.json`);
  const originalSnapshot = readFileSync(backupPath);
  const snapshot = JSON.parse(originalSnapshot.toString('utf8')) as { id: string };
  snapshot.id = 'different--0000000000000000';
  writeFileSync(backupPath, JSON.stringify(snapshot));
  if (process.platform === 'win32') {
    // The active Windows snapshot is part of the current owner/DACL receipt,
    // not optional publication history. Corruption must stop cleanup.
    const installed = join(project, '.agents/skills/guarded-native/SKILL.md');
    const before = readFileSync(installed);
    assert.throws(() => unpublishNativeSkill(skill.id, 'codex', project, library, 'global', true), /Windows skill receipt does not match the publication owner/);
    assert.throws(() => unpublishNativeSkill(skill.id, 'codex', project, library), /Windows skill receipt does not match the publication owner/);
    assert.deepEqual(readFileSync(installed), before);
    assert.equal(JSON.parse(readFileSync(backupPath,'utf8')).id, snapshot.id);
    // Restore only the exact authored fixture's original snapshot bytes.
    writeFileSync(backupPath, originalSnapshot);
  }
  assert.equal(unpublishNativeSkill(skill.id, 'codex', project, library), 1);
  assert.equal(existsSync(join(project, '.agents/skills/guarded-native/SKILL.md')), false);

  const linkedProject = temp();
  const outside = temp();
  symlinkSync(outside, join(linkedProject, '.harness-buddy'));
  assert.throws(() => writeNativeCatalogue(linkedProject, { version: 1, packages: [] }), /symlinked .harness-buddy path/);
  assert.equal(existsSync(join(outside, 'native-catalogue.json')), false);
});

test('managed native cleanup is independent of publication history length and oversized file snapshots', () => {
  const root = temp();
  createSkill(root, 'long-native-history', 'long-native-history', 'Repeated managed publication fixture.');
  createSkill(root, 'large-native-resource', 'large-native-resource', 'Large resource cleanup fixture.', { 'references/large.md': 'x'.repeat(700_000) });
  const library = join(temp(), 'history-cleanup-library');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), library).skills;
  skills.forEach(skill => trustSkill(skill.id, library));
  const homeDir = temp();
  const smallSkill = skills.find(skill => skill.name === 'long-native-history')!;
  for (let index = 0; index < 105; index++) wireCapability(smallSkill.id, 'codex', homeDir, library);
  assert.equal(unpublishNativeSkill(smallSkill.id, 'codex', homeDir, library), 1);
  assert.equal(existsSync(join(homeDir, '.agents/skills/long-native-history')), false);

  const largeSkill = skills.find(skill => skill.name === 'large-native-resource')!;
  setSkillPermission(largeSkill.id, 'supportingResources', true, library);
  wireCapability(largeSkill.id, 'codex', homeDir, library);
  assert.equal(unpublishNativeSkill(largeSkill.id, 'codex', homeDir, library), 2);
  assert.equal(existsSync(join(homeDir, '.agents/skills/large-native-resource')), false);
});

test('saved native publication plans reject changed catalogue and destination state', () => {
  const root = temp();
  createSkill(root, 'stale-plan-skill', 'stale-plan-skill', 'A stale plan fixture.');
  const library = join(temp(), 'stale-plan-library');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), library).skills[0]!;
  trustSkill(skill.id, library);
  const project = temp();
  const catalogue = { version: 1 as const, packages: [{ logicalId: readRegistry(library).packageVersions[0]!.logicalId, required: false }] };
  writeNativeCatalogue(project, catalogue);
  const reviewed = saveNativeCataloguePlan(catalogue, 'codex', project, library);
  mkdirSync(join(project, '.agents/skills'), { recursive: true });
  writeFileSync(join(project, '.agents/skills/foreign.txt'), 'leave me alone');
  assert.throws(() => applySavedNativeCataloguePlan(reviewed.planId, 'codex', project, library), /stale/);
  assert.equal(readFileSync(join(project, '.agents/skills/foreign.txt'), 'utf8'), 'leave me alone');
});

test('native catalogue identifies a same-name version replacement and refuses the unsafe plan', () => {
  const root = temp();
  const packagePath = createSkill(root, 'native-version-slot', 'native-version-slot', 'Native version one.');
  const library = join(temp(), 'native-version-slot-library');
  const source = { sourceType: 'git' as const, canonicalSource: 'https://github.com/example/native-version-slot', repository: 'https://github.com/example/native-version-slot', subdirectory: 'skills/native-version-slot', branchOrTag: 'main', sourceRevision: 'a'.repeat(40), contentHash: '', acquiredAt: '2026-12-06T00:00:00.000Z', verification: 'git-revision' as const };
  const v1 = importSkills(scanSkills(root, [{ path: root, harness: 'fixture', provenance: { ...source, declaredVersion: '1.0.0' } }]), library).skills[0]!;
  trustSkill(v1.id, library);
  const project = temp();
  const logicalId = readRegistry(library).packageVersions[0]!.logicalId;
  const first = { version: 1 as const, packages: [{ logicalId, contentId: v1.id, required: false }] };
  writeNativeCatalogue(project, first);
  const firstPlan = saveNativeCataloguePlan(first, 'codex', project, library);
  applySavedNativeCataloguePlan(firstPlan.planId, 'codex', project, library);
  writeFileSync(join(packagePath, 'SKILL.md'), '---\nname: native-version-slot\ndescription: Native version two.\n---\n\nNative version two.\n');
  const v2 = importSkills(scanSkills(root, [{ path: root, harness: 'fixture', provenance: { ...source, declaredVersion: '2.0.0', sourceRevision: 'b'.repeat(40) } }]), library).skills[0]!;
  trustSkill(v2.id, library);
  const second = { version: 1 as const, packages: [{ logicalId, contentId: v2.id, required: false }] };
  writeNativeCatalogue(project, second);
  const plan = planNativeCatalogue(second, 'codex', project, library);
  assert.equal(plan.replacements.length, 1);
  assert.equal(plan.replacements[0]?.previousContentId, v1.id);
  assert.throws(() => saveNativeCataloguePlan(second, 'codex', project, library), /conflicting/);
  assert.equal(readFileSync(join(project, '.agents/skills/native-version-slot/SKILL.md'), 'utf8').includes('Native version one.'), true);
});

test('byte-equivalent external native skills remain foreign and are not adopted', () => {
  const root = temp();
  createSkill(root, 'external-native', 'external-native', 'A byte-equivalent external skill.');
  const library = join(temp(), 'external-native-library');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), library).skills[0]!;
  trustSkill(skill.id, library);
  const project = temp();
  const nativeSkill = join(project, '.agents/skills/external-native');
  mkdirSync(dirname(nativeSkill), { recursive: true });
  cpSync(trustedSkill(skill.id, library).path, nativeSkill, { recursive: true });
  assert.equal(nativeSkillLinked(skill.id, 'codex', project, library), false);
  const catalogue = { version: 1 as const, packages: [{ logicalId: readRegistry(library).packageVersions[0]!.logicalId, contentId: skill.id, required: false }] };
  writeNativeCatalogue(project, catalogue);
  const plan = planNativeCatalogue(catalogue, 'codex', project, library);
  assert.equal(plan.publicationConflicts.some(item => item.reason.includes('without a matching manager ownership record')), true);
  assert.throws(() => saveNativeCataloguePlan(catalogue, 'codex', project, library), /conflicting/);
  assert.equal(existsSync(join(nativeSkill, 'SKILL.md')), true);
});

test('required skill policy is exact, explicit, advisory by default, and leaves skill loading available', () => {
  const required = ['required-skill--0123456789abcdef'];
  assert.deepEqual(evaluateRequiredSkillPolicy({ mode: 'guided', requiredContentIds: required, observedContentIds: [], protectedOperation: true, enforcementSupported: false }), { state: 'missing', decision: 'advisory', missing: required });
  assert.equal(evaluateRequiredSkillPolicy({ mode: 'strict', requiredContentIds: required, observedContentIds: [], protectedOperation: true, enforcementSupported: true }).decision, 'advisory');
  assert.equal(evaluateRequiredSkillPolicy({ mode: 'strict', requiredContentIds: required, protectedOperation: true, enforcementSupported: true }).state, 'unknown');
  assert.equal(evaluateRequiredSkillPolicy({ mode: 'strict', requiredContentIds: required, observedContentIds: [], protectedOperation: true, skillLoadingOperation: true, enforcementSupported: true }).decision, 'continue');
  assert.equal(evaluateRequiredSkillPolicy({ mode: 'strict', requiredContentIds: [], observedContentIds: [], protectedOperation: true, enforcementSupported: true }).decision, 'continue');
});
