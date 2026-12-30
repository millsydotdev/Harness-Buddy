import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { test } from 'node:test';
import { getSkill, importSkills, parseManifest, scanSkills, setSkillPermission, trustSkill, trustedSkill, trustedSkillDirectoryExposure, temporaryBytes } from './skills.js';
import { readRegistry, searchIndex, writeRegistry } from './store.js';
import { resolveSkills } from './resolver.js';
import { codexHome } from './harness.js';
import { canonicalSource, packageVersionFor } from './packages.js';
import { SkillRetrievalService } from './retrieval_service.js';
import { temp, createSkill } from './skills.test-helper.js';

test('Git storage monitor tolerates only listed in-flight metadata locks that actually vanish', () => {
  const root = temp();
  const gitDir = join(root, '.git'); mkdirSync(gitDir);
  const lock = join(gitDir, 'config.lock');
  const data = join(root, 'stable'); writeFileSync(data, '12345678');
  writeFileSync(lock, 'temporary');
  const vanish = (target: string) => (path: string) => {
    if (path === target) rmSync(path);
    return lstatSync(path);
  };
  assert.equal(temporaryBytes(root, 100, true, vanish(lock)), 8);
  assert.equal(temporaryBytes(root, 7), 8);
  writeFileSync(lock, 'still here');
  assert.equal(temporaryBytes(root, 100, true), 18);
  assert.throws(() => temporaryBytes(root, 100, false, vanish(lock)), { code: 'ENOENT' });
  const objects = join(gitDir, 'objects'); mkdirSync(objects);
  const maintenanceLock = join(objects, 'maintenance.lock'); writeFileSync(maintenanceLock, 'late background lock');
  // The actual ARM CI failure was a post-child-exit maintenance lock. Do not
  // make the final scan ignore this race; prevent detached maintenance instead.
  assert.throws(() => temporaryBytes(root, 100, false, vanish(maintenanceLock)), { code: 'ENOENT' });
  writeFileSync(lock, 'permission denied');
  assert.throws(() => temporaryBytes(root, 100, true, path => {
    if (path === lock) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    return lstatSync(path);
  }), { code: 'EACCES' });
  rmSync(lock);
  const outside = temp(); writeFileSync(join(outside, 'secret-fixture'), 'x'.repeat(100));
  symlinkSync(outside, join(gitDir, 'outside.lock'), 'dir');
  assert.equal(temporaryBytes(root, 100), 8); // never follows symlink
  assert.throws(() => temporaryBytes(root, 100, true, vanish(join(gitDir, 'outside.lock'))), { code: 'ENOENT' });
  assert.throws(() => temporaryBytes(root, 100, true, vanish(data)), { code: 'ENOENT' });
});

test('Git storage monitor resamples renamed packed refs without dropping bytes or relaxing the final scan', () => {
  const root = temp();
  const gitDir = join(root, '.git'); mkdirSync(gitDir);
  const pending = join(gitDir, 'packed-refs.new');
  const published = join(gitDir, 'packed-refs');
  writeFileSync(join(root, 'stable'), '12345678');
  const publishDuringLookup = (path: string) => {
    if (path === pending) renameSync(pending, published);
    return lstatSync(path);
  };
  writeFileSync(pending, '123456');
  assert.equal(temporaryBytes(root, 100, true, publishDuringLookup), 14);
  assert.equal(temporaryBytes(root, 100), 14);
  writeFileSync(pending, 'x'.repeat(12));
  // The previous complete destination is below the cap; the renamed bytes exceed it.
  assert.ok(temporaryBytes(root, 18, true, publishDuringLookup) > 18);
  assert.equal(temporaryBytes(root, 100), 20);
  writeFileSync(pending, 'x');
  assert.throws(() => temporaryBytes(root, 100, false, publishDuringLookup), { code: 'ENOENT' });
  assert.equal(temporaryBytes(root, 100), 9);

  // Repeated actual renames must not produce an indefinitely incomplete sample.
  let renames = 0;
  assert.throws(() => temporaryBytes(root, 100, true, path => {
    if (path === gitDir) writeFileSync(pending, 'x');
    if (path === pending) { renameSync(pending, published); renames++; }
    return lstatSync(path);
  }), { code: 'ENOENT' });
  assert.equal(renames, 3);
  assert.equal(temporaryBytes(root, 100), 9);

  for (const ordinary of [join(gitDir, 'other.new'), join(root, 'packed-refs.new')]) {
    writeFileSync(ordinary, 'x');
    assert.throws(() => temporaryBytes(root, 100, true, path => {
      if (path === ordinary) rmSync(path);
      return lstatSync(path);
    }), { code: 'ENOENT' });
  }
});

test('parses Agent Skills metadata and rejects invalid folder names', () => {
  const root = temp();
  const skill = createSkill(root, 'pdf-analysis', 'pdf-analysis', 'Extract tables from PDF documents.');
  assert.deepEqual(parseManifest(join(skill, 'SKILL.md')), { name: 'pdf-analysis', description: 'Extract tables from PDF documents.' });
  const invalid = createSkill(root, 'Wrong_Name', 'Wrong_Name', 'Bad name');
  assert.throws(() => parseManifest(join(invalid, 'SKILL.md')));
});

test('does not traverse explicitly excluded skill subtrees', () => {
  const root = temp();
  createSkill(root, 'keep/keep', 'keep', 'A package to import.');
  createSkill(root, 'canva/private-skill', 'private-skill', 'Must not be inspected.');
  const scan = scanSkills(root, [{ path: root, harness: 'fixture' }], [join(root, 'canva')]);
  assert.deepEqual(scan.skills.map(skill => skill.name), ['keep']);
});

test('excluded-root aliases resolve to the physical traversal path', () => {
  const root = temp();
  createSkill(root, 'excluded-alias', 'excluded-alias', 'An excluded alias fixture.');
  const aliasParent = temp();
  const alias = join(aliasParent, 'root-alias');
  symlinkSync(root, alias, 'dir');
  assert.equal(scanSkills(process.cwd(), [{ path: root, harness: 'fixture' }], [alias]).skills.length, 0);
});

test('does not inspect skill roots excluded by local environment policy', () => {
  const home = temp();
  const root = join(home, 'plugins');
  createSkill(root, 'keep/keep', 'keep', 'A package to import.');
  createSkill(root, 'excluded/excluded', 'excluded', 'Must not be inspected.');
  const oldExclusions = process.env.HARNESS_BUDDY_EXCLUDED_ROOTS;
  process.env.HARNESS_BUDDY_EXCLUDED_ROOTS = join(root, 'excluded');
  try {
    const scan = scanSkills(temp(), [{ path: root, harness: 'fixture' }]);
    assert.deepEqual(scan.skills.map(skill => skill.name), ['keep']);
  } finally {
    if (oldExclusions === undefined) delete process.env.HARNESS_BUDDY_EXCLUDED_ROOTS;
    else process.env.HARNESS_BUDDY_EXCLUDED_ROOTS = oldExclusions;
  }
});

test('loads persistent excluded roots from the private library data home', () => {
  const home = temp();
  const data = join(temp(), 'data');
  const root = join(home, 'plugins');
  createSkill(root, 'keep/keep', 'keep', 'A package to import.');
  createSkill(root, 'excluded/excluded', 'excluded', 'Must not be inspected.');
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, 'excluded-roots.txt'), `${join(root, 'excluded')}\n`);
  const oldHome = process.env.HOME;
  const oldDataHome = process.env.HARNESS_BUDDY_HOME;
  process.env.HOME = home;
  process.env.HARNESS_BUDDY_HOME = data;
  try {
    const scan = scanSkills(temp(), [{ path: root, harness: 'fixture' }]);
    assert.deepEqual(scan.skills.map(skill => skill.name), ['keep']);
  } finally {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    if (oldDataHome === undefined) delete process.env.HARNESS_BUDDY_HOME; else process.env.HARNESS_BUDDY_HOME = oldDataHome;
  }
});

test('discovers Gemini plugin skill roots without treating them as project-local', () => {
  const home = temp();
  const project = temp();
  const pluginRoot = join(home, '.gemini/config/plugins/example/skills');
  createSkill(pluginRoot, 'plugin-skill', 'plugin-skill', 'A skill supplied by a Gemini plugin.');
  const oldHome = process.env.HOME;
  const oldDataHome = process.env.HARNESS_BUDDY_HOME;
  process.env.HOME = home;
  process.env.HARNESS_BUDDY_HOME = join(home, '.local/share/harness-buddy');
  try {
    const scan = scanSkills(project);
    const plugin = scan.skills.find(skill => skill.name === 'plugin-skill');
    assert.equal(plugin?.harness, 'Gemini plugins');
    assert.equal(plugin?.reviewReasons.includes('Project-specific source location.'), false);
  } finally {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    if (oldDataHome === undefined) delete process.env.HARNESS_BUDDY_HOME; else process.env.HARNESS_BUDDY_HOME = oldDataHome;
  }
});

test('imports complete packages, deduplicates identical content, rebuilds FTS, and stays idempotent', () => {
  const root = temp();
  const one = createSkill(root, 'skills/paper-summary', 'paper-summary', 'Summarize research papers.', { 'references/style.md': 'Keep citations attached to claims.\n', 'assets/template.md': 'Summary template\n' });
  const two = createSkill(root, 'duplicate/paper-summary', 'paper-summary', 'Summarize research papers.', { 'references/style.md': 'Keep citations attached to claims.\n', 'assets/template.md': 'Summary template\n' });
  const home = join(temp(), 'data');
  const scan = scanSkills(root, [{ path: root, harness: 'fixture' }]);
  assert.equal(scan.skills.length, 2);
  assert.equal(scan.duplicates, 1);
  const result = importSkills(scan, home);
  assert.equal(result.imported, 1);
  assert.equal(result.duplicated, 1);
  const skill = result.skills[0]!;
  assert.deepEqual(getSkill(skill.id, home).resources.sort(), ['assets/template.md', 'references/style.md']);
  assert.equal(readFileSync(join(home, 'library', skill.id, skill.name, 'references/style.md'), 'utf8'), 'Keep citations attached to claims.\n');
  assert.equal(searchIndex('citations claims', 5, home)[0]?.id, skill.id);
  const repeated = importSkills(scan, home);
  assert.equal(repeated.imported, 0);
  assert.equal(repeated.duplicated, 1);
  assert.equal(repeated.skills[0]?.sources.length, 2);
  assert.equal(basename(one), basename(two));
});

test('skill import progress is bounded metadata and never exposes package identity or content', () => {
  const root = temp(), home = join(temp(), 'data');
  createSkill(root, 'private-looking-fixture-name', 'private-looking-fixture-name', 'Authored diagnostic fixture only.');
  const scan = scanSkills(root, [{ path: root, harness: 'fixture' }]);
  const events: Parameters<NonNullable<Parameters<typeof importSkills>[4]>>[0][] = [];
  const result = importSkills(scan, home, undefined, false, event => events.push(event));
  assert.equal(result.imported, 1);
  assert.deepEqual(events.filter(event => event.phase === 'item').map(event => event.state), ['begin', 'done']);
  assert.deepEqual(events.filter(event => event.phase === 'registry-publish').map(event => event.state), ['begin', 'done']);
  assert.deepEqual(events.filter(event => event.phase === 'index-rebuild').map(event => event.state), ['begin', 'done']);
  assert.ok(events.every(event => Object.keys(event).every(key => ['phase', 'state', 'index', 'total', 'fileCount', 'packageBytes', 'elapsedMs', 'imported', 'duplicated', 'excluded', 'failed'].includes(key))));
  assert.ok(events.every(event => event.elapsedMs >= 0));
  assert.ok(!JSON.stringify(events).includes('private-looking-fixture-name'));
});

test('keeps one package identity for identical harness-root copies and hides legacy local duplicates from resolve', () => {
  const root = temp();
  const home = join(temp(), 'data');
  createSkill(root, 'root-a/shared-skill', 'shared-skill', 'Shared harness instructions.');
  createSkill(root, 'root-b/shared-skill', 'shared-skill', 'Shared harness instructions.');
  const scan = scanSkills(root, [
    { path: join(root, 'root-a'), harness: 'Codex' },
    { path: join(root, 'root-b'), harness: 'Claude Code' }
  ]);
  const imported = importSkills(scan, home);
  assert.equal(imported.imported, 1);
  const skill = imported.skills[0]!;
  assert.equal(skill.sources.length, 2);
  assert.equal(readRegistry(home).packageVersions.filter(item => item.contentId === skill.id).length, 1);

  const registry = readRegistry(home);
  registry.packageVersions.push(packageVersionFor(skill, { sourceType: 'local', canonicalSource: `local:${'a'.repeat(64)}`, contentHash: skill.sha256, acquiredAt: new Date().toISOString(), verification: 'content-hash' }));
  writeRegistry(registry, home);
  assert.equal(readRegistry(home).packageVersions.filter(item => item.contentId === skill.id).length, 2);
  trustSkill(skill.id, home);
  const beforeCleanup = resolveSkills('use shared-skill instructions', { home, requiredSkills: ['shared-skill'] });
  assert.equal(beforeCleanup.candidates.filter(candidate => candidate.contentId === skill.id).length, 1);

  importSkills(scan, home);
  assert.equal(readRegistry(home).packageVersions.filter(item => item.contentId === skill.id).length, 1);
  const afterCleanup = resolveSkills('use shared-skill instructions', { home, requiredSkills: ['shared-skill'] });
  assert.equal(afterCleanup.candidates.filter(candidate => candidate.contentId === skill.id).length, 1);
});

test('keeps distinct skills with a shared name and excludes invalid or secret-bearing packages', () => {
  const root = temp();
  createSkill(root, 'one/shared-name', 'shared-name', 'First description.');
  createSkill(root, 'two/shared-name', 'shared-name', 'Different instructions.');
  createSkill(root, 'bad-name', 'Bad_Name', 'Invalid Agent Skills name.');
  createSkill(root, 'secret-skill', 'secret-skill', 'Contains a credential file.', { 'references/.env': 'synthetic placeholder' });
  const home = join(temp(), 'data');
  const scan = scanSkills(root, [{ path: root, harness: 'fixture' }]);
  assert.equal(scan.skills.length, 4);
  assert.equal(scan.invalid, 2);
  const result = importSkills(scan, home);
  assert.equal(result.imported, 2);
  assert.equal(result.excluded, 2);
  assert.equal(new Set(result.skills.map(skill => skill.id)).size, 2);
});

test('bounds symlink traversal to the configured root and avoids cycles', () => {
  const root = temp();
  const outside = temp();
  createSkill(root, 'safe-skill', 'safe-skill', 'A safe skill.');
  createSkill(outside, 'outside-skill', 'outside-skill', 'Outside the root.');
  symlinkSync(join(root, 'safe-skill'), join(root, 'safe-skill', 'loop'), 'dir');
  symlinkSync(outside, join(root, 'outside'), 'dir');
  const scan = scanSkills(root, [{ path: root, harness: 'fixture' }]);
  assert.deepEqual(scan.skills.map(skill => skill.name), ['safe-skill']);
  assert.equal(scan.circularLinks, 1);
  assert.equal(scan.skills[0]?.valid, false, 'packages containing links are excluded');
  const home = join(temp(), 'data');
  const result = importSkills(scan, home);
  assert.equal(result.imported, 0);
  assert.throws(() => getSkill('../../outside', home), /Skill content ID is invalid/);
});

test('marks skills from project Git repositories for review before sync', () => {
  const project = temp();
  execFileSync('git', ['init', '--quiet', project], { stdio: 'pipe' });
  const root = join(project, '.agents', 'skills');
  createSkill(root, 'project-only', 'project-only', 'Instructions for this project.');
  const scan = scanSkills(project, [{ path: root, harness: 'project' }]);
  assert.ok(scan.skills[0]?.reviewReasons.includes('Project-specific source location.'));
});

test('empty project-marker directories are not repositories, but ambiguous and real markers remain high risk', () => {
  const root = temp();
  const marker = join(root, '.git');
  mkdirSync(marker);
  const skills = join(root, 'skills');
  createSkill(skills, 'ordinary-source', 'ordinary-source', 'Standalone authored fixture.');
  const scan = () => scanSkills(root, [{ path: skills, harness: 'fixture' }]).skills[0]!;
  const reason = 'Project-specific source location.';
  assert.equal(scan().reviewReasons.includes(reason), false);
  writeFileSync(join(marker, 'partial-marker'), 'incomplete fixture');
  assert.equal(scan().reviewReasons.includes(reason), true);
  rmSync(marker, { recursive: true });
  writeFileSync(marker, 'gitdir: missing-worktree-authority');
  assert.equal(scan().reviewReasons.includes(reason), true);
  rmSync(marker);
  execFileSync('git', ['init', '--quiet', root], { stdio: 'pipe' });
  assert.equal(scan().reviewReasons.includes(reason), true);
  const imported = importSkills(scanSkills(root, [{ path: skills, harness: 'fixture' }]), join(temp(), 'library')).skills[0]!;
  assert.equal(imported.runtimeTrust, 'untrusted');
  assert.equal(imported.reviewReasons.includes(reason), true);
});

test('CLI JSON output stays machine-readable', () => {
  const home = join(temp(), 'data');
  const codexHome = temp();
  const harnessHome = temp();
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'init', '--json'], { encoding: 'utf8', env: { ...process.env, HOME: harnessHome, HARNESS_BUDDY_HOME: home, CODEX_HOME: codexHome } });
  assert.equal(result.status, 0, result.stderr);
  const initialized = JSON.parse(result.stdout);
  assert.equal(initialized.initialized, true);
  assert.equal(initialized.scope, 'user');
  assert.equal(initialized.dataHome, home);
  assert.equal(typeof initialized.codexMcp.connected, 'boolean');
  const error = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'unknown', '--json'], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home } });
  assert.equal(error.status, 1);
  assert.deepEqual(JSON.parse(error.stdout), { schemaVersion: 1, error: { code: 'OPERATION_FAILED', message: 'Unknown command: unknown' } });
});

test('scan reports stay private by default and --no-report creates no project docs', () => {
  const root = temp();
  createSkill(root, 'report-fixture', 'report-fixture', 'A private report fixture.');
  const project = temp();
  const home = join(temp(), 'private-data');
  const env = { ...process.env, HOME: join(temp(), 'empty-user'), HARNESS_BUDDY_HOME: home, HARNESS_BUDDY_SKILL_ROOTS: root };
  const cli = join(process.cwd(), 'dist/cli.js');
  const noReport = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'scan', '--no-report', '--json'], { cwd: project, encoding: 'utf8', env });
  assert.equal(noReport.status, 0, noReport.stderr);
  assert.equal(JSON.parse(noReport.stdout).skills.length, 1);
  assert.equal(existsSync(join(project, 'docs')), false);
  const saved = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'scan'], { cwd: project, encoding: 'utf8', env });
  assert.equal(saved.status, 0, saved.stderr);
  assert.match(saved.stdout, /reportDirectory/);
  assert.equal(existsSync(join(home, 'reports', 'INVENTORY.md')), true);
  assert.equal(existsSync(join(project, 'docs')), false);
});

test('explain reports an actionable resolver gap without granting trust', () => {
  const root = temp();
  createSkill(root, 'security-review', 'security-review', 'Review code for security vulnerabilities.');
  const home = join(temp(), 'explain-gap-data');
  importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home);
  const env = { ...process.env, HARNESS_BUDDY_HOME: home };
  const explain = (task: string) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'explain', task, '--json'], { encoding: 'utf8', env });

  const candidate = explain('Review code for security vulnerabilities');
  assert.equal(candidate.status, 0, candidate.stderr);
  const candidateGap = JSON.parse(candidate.stdout).gap;
  assert.equal(candidateGap.status, 'possible-untrusted-candidates');
  assert.equal(candidateGap.candidateIds.length, 1);
  trustSkill(candidateGap.candidateIds[0], home);
  const constrained = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'explain', 'Review code for security vulnerabilities', '--budget', '1', '--json'], { encoding: 'utf8', env });
  assert.equal(constrained.status, 0, constrained.stderr);
  assert.equal(JSON.parse(constrained.stdout).gap.status, 'candidates-not-selected');

  const absent = explain('Compose a sonnet about Saturn');
  assert.equal(absent.status, 0, absent.stderr);
  assert.equal(JSON.parse(absent.stdout).gap.status, 'no-trusted-match');
});

test('migrate command rejects unsupported directions with usage', () => {
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'migrate', 'unsupported', '--json'], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: temp() } });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).schemaVersion, 1);
  assert.equal(JSON.parse(result.stdout).error.code, 'INVALID_INPUT');
  assert.match(JSON.parse(result.stdout).error.message, /Usage: harness-buddy migrate in/);
});

test('migrate imports from configured roots and exports with a reversible transaction', () => {
  const sourceRoot = temp();
  createSkill(sourceRoot, 'round-trip', 'round-trip', 'A portable round-trip skill.');
  const data = temp();
  const harnessHome = temp();
  const project = temp();
  const env = { ...process.env, HARNESS_BUDDY_HOME: data, HARNESS_BUDDY_SKILL_ROOTS: sourceRoot, HOME: harnessHome };
  const cli = join(process.cwd(), 'dist/cli.js');
  const run = (...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'migrate', ...args, '--json'], { encoding: 'utf8', env, cwd: project });
  const imported = run('in', 'all', '--apply');
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(JSON.parse(imported.stdout).imported, 1);
  const skill = readRegistry(data).skills[0]!;
  trustSkill(skill.id, data);
  const exported = run('out', 'pi', skill.id, '--apply');
  assert.equal(exported.status, 0, exported.stderr);
  const transaction = JSON.parse(exported.stdout).transaction as string;
  const native = join(harnessHome, '.pi/agent/skills', 'round-trip', 'SKILL.md');
  assert.equal(existsSync(native), true);
  const restored = run('restore', transaction);
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(existsSync(native), false);
  assert.equal(existsSync(join(sourceRoot, 'round-trip', 'SKILL.md')), true);
});

test('CLI get refuses untrusted instructions while inspect remains administrative', () => {
  const root = temp();
  createSkill(root, 'untrusted-notes', 'untrusted-notes', 'Notes for an untrusted package.', { 'references/notes.md': 'Supporting notes.', 'scripts/run.sh': '#!/bin/sh\ntrue\n' });
  const home = join(temp(), 'data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  const env = { ...process.env, HARNESS_BUDDY_HOME: home };
  const get = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'get', skill.id, '--json'], { encoding: 'utf8', env });
  assert.equal(get.status, 1);
  assert.equal(JSON.parse(get.stdout).schemaVersion, 1);
  assert.match(JSON.parse(get.stdout).error.message, /not trusted for runtime use/);
  const inspect = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'inspect', skill.id, '--json'], { encoding: 'utf8', env });
  assert.equal(inspect.status, 0, inspect.stderr);
  assert.equal(JSON.parse(inspect.stdout).runtimeTrust, 'untrusted');
  assert.match(JSON.parse(inspect.stdout).warning, /do not follow/);
  trustSkill(skill.id, home);
  const denied = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'get', skill.id, '--json'], { encoding: 'utf8', env });
  assert.equal(denied.status, 0, denied.stderr);
  const deniedResult = JSON.parse(denied.stdout);
  assert.equal('path' in deniedResult, false);
  assert.equal('sources' in deniedResult.skill, false);
  assert.deepEqual(deniedResult.skill.files.map((file: { path: string }) => file.path), ['SKILL.md']);
  setSkillPermission(skill.id, 'supportingResources', true, home);
  const restricted = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'get', skill.id, '--json'], { encoding: 'utf8', env });
  assert.equal(restricted.status, 0, restricted.stderr);
  const restrictedResult = JSON.parse(restricted.stdout);
  assert.equal('path' in restrictedResult, false);
  assert.deepEqual(restrictedResult.resources, ['references/notes.md']);
  assert.deepEqual(restrictedResult.skill.files.map((file: { path: string }) => file.path), ['references/notes.md', 'SKILL.md']);
  assert.equal(trustedSkillDirectoryExposure(trustedSkill(skill.id, home), home), false);
  const resource = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'resource', skill.id, 'references/notes.md', '--json'], { encoding: 'utf8', env });
  assert.equal(resource.status, 0, resource.stderr);
  assert.equal(JSON.parse(resource.stdout).content, 'Supporting notes.');
  const registry = readRegistry(home);
  const alias = packageVersionFor(skill, { sourceType: 'npm', canonicalSource: 'npm:archived-alias', contentHash: skill.sha256, acquiredAt: new Date().toISOString(), verification: 'content-hash' });
  registry.packageVersions.push(alias);
  registry.packageLifecycle = { version: 1, packages: { [alias.logicalId]: { selectionManaged: true, archivedContentIds: [skill.id] } }, history: [] };
  writeRegistry(registry, home);
  const scopedArchived = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'get', skill.id, '--logical-id', alias.logicalId, '--json'], { encoding: 'utf8', env });
  assert.equal(scopedArchived.status, 1);
  const scopedResource = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'resource', skill.id, 'references/notes.md', '--logical-id', alias.logicalId, '--json'], { encoding: 'utf8', env });
  assert.equal(scopedResource.status, 1);
  const compatibleUnscoped = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'get', skill.id, '--json'], { encoding: 'utf8', env });
  assert.equal(compatibleUnscoped.status, 0, compatibleUnscoped.stderr);
  setSkillPermission(skill.id, 'supportingResources', false, home);
  const revokedResource = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'resource', skill.id, 'references/notes.md', '--json'], { encoding: 'utf8', env });
  assert.equal(revokedResource.status, 1);
  setSkillPermission(skill.id, 'supportingResources', true, home);
  setSkillPermission(skill.id, 'executableResources', true, home);
  assert.equal(trustedSkillDirectoryExposure(trustedSkill(skill.id, home), home), true);
});

test('retrieval service returns stable trust, permission, unknown-package, and integrity errors', () => {
  const root = temp();
  createSkill(root, 'typed-errors', 'typed-errors', 'A typed retrieval error fixture.', { 'references/notes.md': 'Private notes.' });
  const home = join(temp(), 'typed-errors-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  const service = new SkillRetrievalService(home);
  assert.throws(() => service.getPackage('missing--0000000000000000'), { code: 'UNKNOWN_PACKAGE' });
  assert.throws(() => service.readInstructions(skill.id), { code: 'RUNTIME_TRUST_REQUIRED' });
  trustSkill(skill.id, home);
  assert.throws(() => service.readResource(skill.id, 'references/notes.md'), { code: 'PERMISSION_DENIED' });
  setSkillPermission(skill.id, 'supportingResources', true, home);
  writeFileSync(join(home, 'library', skill.id, skill.name, 'SKILL.md'), 'changed after trust');
  assert.throws(() => service.readInstructions(skill.id), { code: 'INTEGRITY_FAILURE' });
});
