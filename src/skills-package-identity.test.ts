import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { importSkills, quarantineSkill, scanSkills, trustSkill } from './skills.js';
import { readRegistry, writeRegistry } from './store.js';
import { resolveSkills } from './resolver.js';
import { applyRuntimeTrustPlan, restoreRuntimeTrustPlan } from './review.js';
import { capabilityStatus, capabilitySupport, importCapability, wireCapability } from './capabilities.js';
import { canonicalSource, logicalPackageId } from './packages.js';
import { assertHardTermination } from './test_hard_termination.test-helper.js';
import { temp, createSkill } from './skills.test-helper.js';

test('package identities retain multiple versions, source distinctions, aliases, and semver ordering', () => {
  const root = temp();
  const path = createSkill(root, 'versioned', 'versioned', 'First package content.');
  const home = join(temp(), 'package-version-data');
  const provenance = (namespace: string, declaredVersion: string) => ({ sourceType: 'npm' as const, canonicalSource: namespace, declaredVersion, contentHash: '', acquiredAt: '2026-12-04T00:00:00.000Z', verification: 'npm-integrity' as const });
  const firstScan = scanSkills(root, [{ path: root, harness: 'fixture', provenance: provenance('npm:@owner/versioned', '1.2.3') }]);
  importSkills(firstScan, home);
  importSkills(scanSkills(root, [{ path: root, harness: 'fixture', provenance: provenance('npm:@other/versioned', '1.2.3') }]), home);
  const first = readRegistry(home).skills[0]!;
  const countBeforeRepeat = readRegistry(home).packageVersions.length;
  importSkills(firstScan, home);
  assert.equal(readRegistry(home).packageVersions.length, countBeforeRepeat);
  trustSkill(first.id, home);
  writeFileSync(join(path, 'SKILL.md'), '---\nname: versioned\ndescription: Versioned fixture package.\n---\n\nSecond package content.\n');
  const secondScan = scanSkills(root, [{ path: root, harness: 'fixture', provenance: provenance('npm:@owner/versioned', '2.0.0-beta.1') }]);
  importSkills(secondScan, home);
  importSkills(scanSkills(root, [{ path: root, harness: 'fixture', provenance: provenance('npm:@owner/versioned', '3.0.0+build.5') }]), home);
  const registry = readRegistry(home);
  const versions = registry.packageVersions.filter(item => item.logicalId === logicalPackageId('npm:@owner/versioned', 'versioned'));
  assert.deepEqual(versions.map(item => item.version), ['3.0.0+build.5', '2.0.0-beta.1', '1.2.3']);
  assert.notEqual(registry.skills.find(item => item.id !== first.id)?.runtimeTrust, 'trusted');
  assert.equal(registry.skills.find(item => item.id === first.id)?.runtimeTrust, 'trusted');
  assert.equal(versions.every(item => item.contentHash === item.provenance[0]?.contentHash), true);
  const exactRange = resolveSkills('Use the versioned package instructions.', { home, requiredSkills: [{ logicalId: logicalPackageId('npm:@owner/versioned', 'versioned'), range: '1.x' }] });
  assert.equal(exactRange.resolutionStatus, 'exact-verified');
  assert.equal(exactRange.requirements[0]?.contentId, first.id);
  assert.equal(exactRange.requirements[0]?.version, '1.2.3');
  const other = importSkills(scanSkills(root, [{ path: root, harness: 'fixture', provenance: provenance('npm:@other/versioned', '2.0.0-beta.1') }]), home);
  const allVersions = readRegistry(home).packageVersions.filter(item => item.name === 'versioned');
  assert.equal(allVersions.length, 5);
  assert.equal(allVersions.filter(item => item.contentId === first.id).length, 2);
  assert.equal(other.failed, 0);
});

test('same logical identity and semantic version cannot silently replace different content', () => {
  const root = temp();
  createSkill(root, 'version-conflict', 'version-conflict', 'Original content.');
  const home = join(temp(), 'version-conflict-data');
  const source = { sourceType: 'git' as const, canonicalSource: 'https://github.com/example/repository/skills/version-conflict', repository: 'https://github.com/example/repository', subdirectory: 'skills/version-conflict', branchOrTag: 'main', sourceRevision: 'a'.repeat(40), contentHash: '', acquiredAt: new Date().toISOString(), verification: 'git-revision' as const };
  importSkills(scanSkills(root, [{ path: root, harness: 'fixture', provenance: { ...source, declaredVersion: '1.0.0' } }]), home);
  writeFileSync(join(root, 'version-conflict', 'SKILL.md'), '---\nname: version-conflict\ndescription: Version conflict fixture.\n---\n\nDifferent content.\n');
  const result = importSkills(scanSkills(root, [{ path: root, harness: 'fixture', provenance: { ...source, declaredVersion: '1.0.0' } }]), home);
  assert.equal(result.failed, 1);
  assert.equal(readRegistry(home).skills.length, 1);
  assert.equal(readRegistry(home).packageVersions[0]?.provenance[0]?.sourceRevision, 'a'.repeat(40));
});

test('unversioned source revisions coexist under one logical identity', () => {
  const root = temp();
  createSkill(root, 'revisioned', 'revisioned', 'Revision one content.');
  const home = join(temp(), 'revisioned-source-data');
  const source = { sourceType: 'git' as const, canonicalSource: 'https://github.com/example/revisioned', contentHash: '', acquiredAt: new Date().toISOString(), verification: 'git-revision' as const };
  importSkills(scanSkills(root, [{ path: root, harness: 'fixture', provenance: { ...source, sourceRevision: 'a'.repeat(40) } }]), home);
  writeFileSync(join(root, 'revisioned', 'SKILL.md'), '---\nname: revisioned\ndescription: Revisioned source fixture.\n---\n\nRevision two content.\n');
  importSkills(scanSkills(root, [{ path: root, harness: 'fixture', provenance: { ...source, sourceRevision: 'b'.repeat(40) } }]), home);
  const versions = readRegistry(home).packageVersions.filter(item => item.namespace === source.canonicalSource);
  assert.equal(versions.length, 2);
  assert.deepEqual(versions.map(item => item.version), [null, null]);
  assert.deepEqual(versions.map(item => item.contentId), versions.map(item => item.contentId).slice().sort());
  assert.deepEqual(versions.flatMap(item => item.provenance.map(provenance => provenance.sourceRevision)).sort(), ['a'.repeat(40), 'b'.repeat(40)]);
});

test('invalid declared SemVer fails before package publication', () => {
  const root = temp();
  createSkill(root, 'invalid-version', 'invalid-version', 'Invalid version fixture.');
  const home = join(temp(), 'invalid-version-data');
  const scan = scanSkills(root, [{ path: root, harness: 'fixture', provenance: { sourceType: 'npm', canonicalSource: 'npm:example/invalid-version', declaredVersion: '1.2', contentHash: '', acquiredAt: new Date().toISOString(), verification: 'npm-integrity' } }]);
  const result = importSkills(scan, home);
  assert.equal(result.failed, 1);
  assert.equal(readRegistry(home).skills.length, 0);
});

test('canonical package source identities reject credentials and secret-bearing URL components', () => {
  assert.throws(() => canonicalSource('https://user:token@example.com/skills'), /credentials/);
  assert.throws(() => canonicalSource('https://example.com/skills?access_token=secret'), /queries/);
  assert.equal(canonicalSource('https://GITHUB.com/Owner/Repo.git/'), 'https://github.com/owner/repo');
});

test('exact package-ID dependencies are not replaced by a selected same-name variant', () => {
  const root = temp();
  const parent = createSkill(root, 'z-workflow', 'z-workflow', 'Amber workflow instructions.');
  createSkill(root, 'notes-a/notes', 'notes', 'Notes about general topics.');
  createSkill(root, 'notes-z/notes', 'notes', 'Amber deployment reference notes for release checks.');
  const firstHome = join(temp(), 'first-data');
  const firstImport = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), firstHome).skills;
  const pinned = firstImport.find(skill => skill.name === 'notes' && skill.description.startsWith('Notes about'))!;
  writeFileSync(join(parent, 'SKILL.md'), `---\nname: z-workflow\ndescription: Amber workflow instructions.\ndependencies:\n  - ${pinned.id}\n---\n\n# Workflow\n`);
  const home = join(temp(), 'data');
  const imported = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  imported.forEach(skill => trustSkill(skill.id, home));
  const resolved = resolveSkills('Use amber workflow notes for deployment reference planning.', { home });
  const winner = imported.find(skill => skill.name === 'notes' && skill.description.startsWith('Amber deployment'))!;
  assert.ok(resolved.skills.some(skill => skill.id === winner.id));
  assert.ok(!resolved.skills.some(skill => skill.name === 'z-workflow'));
});

test('registry v1 migrates without granting runtime trust and retains old sync approval hashes', () => {
  const root = temp();
  createSkill(root, 'legacy-package', 'legacy-package', 'Legacy skill package.');
  const home = join(temp(), 'data');
  const imported = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  const legacy = { ...imported, reviewRequired: false } as Record<string, unknown>;
  delete legacy.runtimeTrust; delete legacy.trustHash; delete legacy.syncApprovalHash;
  writeFileSync(join(home, 'registry.json'), `${JSON.stringify({ version: 1, skills: [legacy] })}\n`);
  const migrated = readRegistry(home);
  assert.equal(migrated.version, 4);
  assert.deepEqual(migrated.capabilities, []);
  assert.equal(migrated.skills[0]?.runtimeTrust, 'untrusted');
  assert.equal(migrated.skills[0]?.syncApprovalHash, imported.sha256);
  assert.equal(JSON.parse(readFileSync(join(home, 'registry.json'), 'utf8')).version, 4);
});

test('registry v2 migrates to typed v4 without changing existing skill approvals', () => {
  const root = temp();
  const source = createSkill(root, 'typed-migration', 'typed-migration', 'Keep exact trust and sync hashes.');
  const home = join(temp(), 'typed-migration-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  const before = readRegistry(home).skills[0]!;
  writeFileSync(join(home, 'registry.json'), `${JSON.stringify({ version: 2, skills: [before] })}\n`);
  const after = readRegistry(home);
  assert.equal(after.version, 4);
  assert.deepEqual(after.skills[0], before);
  assert.deepEqual(after.capabilities, []);
  assert.equal(JSON.parse(readFileSync(join(home, 'registry.json'), 'utf8')).version, 4);
  assert.ok(source.endsWith('typed-migration'));
});

test('registry v3 migration preserves immutable content IDs, trust hashes, source history, and capabilities', () => {
  const root = temp();
  createSkill(root, 'v3-package', 'v3-package', 'Version three compatibility fixture.');
  const home = join(temp(), 'registry-v3-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  const current = readRegistry(home);
  const before = current.skills[0]!;
  writeFileSync(join(home, 'registry.json'), JSON.stringify({ version: 3, skills: [before], capabilities: current.capabilities, trustPolicy: current.trustPolicy }));
  const migrated = readRegistry(home);
  assert.equal(migrated.version, 4);
  assert.equal(migrated.skills[0]?.id, before.id);
  assert.equal(migrated.skills[0]?.sha256, before.sha256);
  assert.equal(migrated.skills[0]?.trustHash, before.trustHash);
  assert.deepEqual(migrated.skills[0]?.sources, before.sources);
  assert.equal(migrated.packageVersions[0]?.version, null);
  assert.equal(migrated.packageVersions[0]?.contentHash, before.sha256);
});

test('package migration dry-run leaves a legacy registry untouched before explicit apply', () => {
  const home = join(temp(), 'migration-preview-data');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'registry.json'), JSON.stringify({ version: 3, skills: [], capabilities: [] }));
  const env = { ...process.env, HARNESS_BUDDY_HOME: home };
  const preview = spawnSync(process.execPath, ['dist/cli.js', 'packages', 'migrate', '--dry-run', '--json'], { encoding: 'utf8', env });
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(readFileSync(join(home, 'registry.json'), 'utf8')).version, 3);
  const applied = spawnSync(process.execPath, ['dist/cli.js', 'packages', 'migrate', '--apply', '--json'], { encoding: 'utf8', env });
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(JSON.parse(readFileSync(join(home, 'registry.json'), 'utf8')).version, 4);
});

test('registry v3 migration recovers after process termination during transaction publication', () => {
  const home = join(temp(), 'migration-crash-data');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'registry.json'), JSON.stringify({ version: 3, skills: [], capabilities: [] }));
  const script = `import {readRegistry} from ${JSON.stringify(new URL('./store.js', import.meta.url).href)}; readRegistry(process.env.HARNESS_BUDDY_HOME);`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home, HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_FAULT: 'after-registry-publication', HARNESS_BUDDY_TEST_FAULT_MODE: 'kill' } });
  assertHardTermination(child, 'after-registry-publication');
  assert.equal(existsSync(join(home, 'registry-transaction.json')), true);
  assert.equal(readRegistry(home).version, 4);
  assert.equal(existsSync(join(home, 'registry-transaction.json')), false);
});

test('legacy version-2 runtime rollback snapshots migrate and still reject intervening decisions', () => {
  const root = temp();
  createSkill(root, 'legacy-rollback', 'legacy-rollback', 'Legacy rollback snapshot fixture.');
  const home = join(temp(), 'legacy-rollback-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'Claude Code' }]), home).skills[0]!;
  const registry = readRegistry(home);
  writeFileSync(join(home, 'registry.json'), JSON.stringify({ version: 2, skills: registry.skills }));
  readRegistry(home);
  const digest = createHash('sha256').update(`${skill.id}:${skill.sha256}`).digest('hex');
  const plan = join(temp(), 'legacy-rollback-plan.json');
  writeFileSync(plan, JSON.stringify({ batches: { docs: { packages: [{ id: skill.id, sha256: skill.sha256 }] } }, approval: { decisionDigest: digest } }));
  const applied = applyRuntimeTrustPlan(plan, digest, home);
  const backup = join(home, 'backups', `trust-policy-${applied.transaction}.json`);
  const snapshot = JSON.parse(readFileSync(backup, 'utf8')) as { before: Record<string, unknown>; after: Record<string, unknown> };
  for (const value of [snapshot.before, snapshot.after]) { value.version = 2; delete value.capabilities; delete value.packageVersions; }
  writeFileSync(backup, JSON.stringify({ version: 1, ...snapshot }));
  restoreRuntimeTrustPlan(applied.transaction, home);
  assert.equal(readRegistry(home).skills[0]?.runtimeTrust, 'untrusted');

  const second = applyRuntimeTrustPlan(plan, digest, home);
  quarantineSkill(skill.id, home);
  const secondBackup = join(home, 'backups', `trust-policy-${second.transaction}.json`);
  const changed = JSON.parse(readFileSync(secondBackup, 'utf8')) as { before: Record<string, unknown>; after: Record<string, unknown> };
  for (const value of [changed.before, changed.after]) { value.version = 2; delete value.capabilities; delete value.packageVersions; }
  writeFileSync(secondBackup, JSON.stringify({ version: 1, ...changed }));
  assert.throws(() => restoreRuntimeTrustPlan(second.transaction, home), /registry changed.*preserve later decisions/i);
  assert.equal(readRegistry(home).skills[0]?.runtimeTrust, 'quarantined');
});

test('package metadata CLI exposes bounded path-free identity and version details', () => {
  const root = temp();
  createSkill(root, 'cli-package', 'cli-package', 'CLI package metadata fixture.');
  const home = join(temp(), 'package-cli-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  const result = spawnSync(process.execPath, ['dist/cli.js', 'packages', 'list', '--json'], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /"namespace": "local:[a-f0-9]{64}"/);
  assert.ok(!result.stdout.includes(root));
  const details = spawnSync(process.execPath, ['dist/cli.js', 'packages', 'provenance', skill.id, '--json'], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home } });
  assert.equal(details.status, 0, details.stderr);
  assert.match(details.stdout, /"verification": "content-hash"/);
  assert.ok(!details.stdout.includes(root));
});

test('agent and subagent imports and wiring are disabled', () => {
  const source = temp();
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'reviewer.toml'), 'name = "reviewer"\n');
  const home = join(temp(), 'capability-data');
  assert.throws(() => importCapability('agent', source, { home, name: 'reviewer', description: 'Review changes.' }), /delegation is not supported/);
  assert.throws(() => importCapability('subagent', source, { home, name: 'reviewer', description: 'Review changes.' }), /delegation is not supported/);
  assert.equal(capabilitySupport('agent', 'codex'), 'unsupported');
  assert.equal(capabilitySupport('subagent', 'claude'), 'unsupported');

  const content = readFileSync(join(source, 'reviewer.toml'));
  const fileHash = createHash('sha256').update(content).digest('hex');
  const size = content.byteLength;
  const sha256 = createHash('sha256').update(`reviewer.toml\0${fileHash}\0${size}`).digest('hex');
  const id = `subagent--reviewer--${sha256.slice(0, 16)}`;
  const packageRoot = join(home, 'library', 'capabilities', id, 'reviewer');
  mkdirSync(packageRoot, { recursive: true });
  writeFileSync(join(packageRoot, 'reviewer.toml'), content);
  const registry = readRegistry(home);
  registry.capabilities.push({ id, kind:'subagent', name:'reviewer', description:'Legacy subagent.', sha256, files:[{path:'reviewer.toml',sha256:fileHash,size}], sources:[], reviewRequired:false, reviewReasons:[], runtimeTrust:'trusted', trustHash:sha256, activationHash:sha256, importedAt:new Date().toISOString() });
  writeRegistry(registry, home);
  const harnessHome = temp();
  assert.throws(() => wireCapability(id, 'codex', harnessHome, home), /Legacy capability lacks mode\/classification integrity/);
  const current=importCapability('subagent',source,{home,name:'current-reviewer',description:'Review changes.',allowDeclarativeAgents:true});
  assert.throws(() => wireCapability(current.id,'codex',harnessHome,home),/delegation is not supported/);
  assert.equal(capabilityStatus(readRegistry(home))[0]?.targets.codex, 'unsupported');
  assert.equal(existsSync(join(harnessHome, '.codex/agents')), false);

  const secret = join(source, 'secret-agent');
  mkdirSync(secret);
  writeFileSync(join(secret, 'agent.md'), 'token: ghp_012345678901234567890123456789012345');
  assert.throws(() => importCapability('tool', secret, { home }), /Credential-like content/);
});
