import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { approveSkill, getSkill, importSkills, scanSkills, trustSkill } from './skills.js';
import { readRegistry, searchIndex, transactionDiagnostics, writeRegistry } from './store.js';
import { restorePortablePackage, restorePortablePackages } from './remote.js';
import { legacyPackageVersions } from './packages.js';
import { assertHardTermination } from './test_hard_termination.test-helper.js';
import { temp, createSkill } from './skills.test-helper.js';

test('registry journal recovers a committed snapshot and rebuilds the derived index', () => {
  const home = join(temp(), 'journal-recovery');
  const base = { version: 4 as const, skills: [], capabilities: [], packageVersions: [] };
  writeRegistry(base, home);
  const before = readFileSync(join(home, 'registry.json'), 'utf8');
  const next = `${JSON.stringify({ ...base, trustPolicy: { version: 1, skills: {} } }, null, 2)}\n`;
  writeFileSync(join(home, 'registry-transaction.json'), JSON.stringify({ id: `transaction-${'d'.repeat(8)}-${'e'.repeat(4)}-${'4'.repeat(4)}-${'8'.repeat(4)}-${'f'.repeat(12)}`, before, after: next, moves: [] }), { mode: 0o600 });
  writeFileSync(join(home, 'registry.json'), next, { mode: 0o600 });
  assert.deepEqual(readRegistry(home).trustPolicy, { version: 1, skills: {} });
  assert.equal(existsSync(join(home, 'registry-transaction.json')), false);
  assert.deepEqual(searchIndex('nothing', 1, home), []);
});

test('a fresh process completes journal recovery before reading registry state', () => {
  const home = join(temp(), 'journal-child-recovery');
  const base = { version: 4 as const, skills: [], capabilities: [], packageVersions: [] };
  writeRegistry(base, home);
  const before = readFileSync(join(home, 'registry.json'), 'utf8');
  const after = `${JSON.stringify({ ...base, trustPolicy: { version: 1, skills: {} } }, null, 2)}\n`;
  const id = `transaction-${'9'.repeat(8)}-${'a'.repeat(4)}-${'4'.repeat(4)}-${'8'.repeat(4)}-${'b'.repeat(12)}`;
  writeFileSync(join(home, 'registry-transaction.json'), JSON.stringify({ id, before, after, moves: [] }), { mode: 0o600 });
  writeFileSync(join(home, 'registry.json'), after, { mode: 0o600 });
  const script = `import {readRegistry} from ${JSON.stringify(new URL('./store.js', import.meta.url).href)}; process.stdout.write(JSON.stringify(readRegistry(process.env.REGISTRY_HOME).trustPolicy));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, REGISTRY_HOME: home } });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { version: 1, skills: {} });
  assert.equal(existsSync(join(home, 'registry-transaction.json')), false);
});

test('real import process termination recovers each add-publication boundary', () => {
  const fixture = temp();
  createSkill(fixture, 'crash-add', 'crash-add', 'Crash-boundary import fixture.');
  const importScript = `import {scanSkills,importSkills} from ${JSON.stringify(new URL('./skills.js', import.meta.url).href)}; importSkills(scanSkills(process.env.FIXTURE_ROOT,[{path:process.env.FIXTURE_ROOT,harness:'fixture'}]),process.env.HARNESS_BUDDY_HOME);`;
  const restartScript = `import {readRegistry} from ${JSON.stringify(new URL('./store.js', import.meta.url).href)}; process.stdout.write(JSON.stringify(readRegistry(process.env.HARNESS_BUDDY_HOME).skills.map(x=>x.id)));`;
  const points = ['after-staging','after-journal-publication','after-package-published','before-registry-publication','after-registry-publication','during-index-rebuild','before-transaction-cleanup','after-transaction-cleanup'];
  for (const point of points) {
    const home = join(temp(), `add-${point}`);
    writeRegistry({ version: 4, skills: [], capabilities: [], packageVersions: [] }, home);
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', importScript], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home, FIXTURE_ROOT: fixture, HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_FAULT: point, HARNESS_BUDDY_TEST_FAULT_MODE: 'kill' } });
    assertHardTermination(child, point);
    if (point === 'after-staging') assert.equal(transactionDiagnostics(home).suspectedOrphanStages.length, 1);
    const restarted = spawnSync(process.execPath, ['--input-type=module', '-e', restartScript], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home } });
    assert.equal(restarted.status, 0, `${point}: ${restarted.stderr}`);
    const ids = JSON.parse(restarted.stdout) as string[];
    if (['after-staging','after-journal-publication'].includes(point)) {
      assert.deepEqual(ids, [], point);
      assert.equal(existsSync(join(home, 'library')), false, point);
    } else {
      assert.equal(ids.length, 1, point);
      assert.match(readFileSync(join(home, 'library', ids[0]!, 'crash-add', 'SKILL.md'), 'utf8'), /Crash-boundary/);
      assert.equal(getSkill(ids[0]!, home).skill.runtimeTrust, 'untrusted');
    }
    const repeated = spawnSync(process.execPath, ['--input-type=module', '-e', restartScript], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home } });
    assert.equal(repeated.status, 0, `${point} repeated recovery: ${repeated.stderr}`);
    assert.deepEqual(JSON.parse(repeated.stdout), ids, `${point} repeated recovery`);
    if (point === 'after-staging') assert.equal(transactionDiagnostics(home).suspectedOrphanStages.length, 1, 'diagnostic leaves suspected staging untouched');
  }
});

test('package transactions verify staged bytes before moving or journaling them', () => {
  const source = temp();
  const directory = createSkill(source, 'verified-stage', 'verified-stage', 'Expected staged package.');
  const recordHome = join(temp(), 'record-source');
  const record = importSkills(scanSkills(source, [{ path: source, harness: 'fixture' }]), recordHome).skills[0]!;
  const recordVersions = readRegistry(recordHome).packageVersions;
  const home = join(temp(), 'invalid-staged-tree');
  writeRegistry({ version: 4, skills: [], capabilities: [], packageVersions: [] }, home);
  const id = 'transaction-123e4567-e89b-42d3-a456-426614174000';
  const staged = join(home, 'transactions', id, 'staged', record.id, record.name);
  mkdirSync(staged, { recursive: true });
  writeFileSync(join(staged, 'SKILL.md'), 'bytes do not match the registry');
  const next = readRegistry(home);
  next.skills.push(record);
  next.packageVersions.push(...recordVersions);
  assert.throws(() => writeRegistry(next, home, undefined, { id, operations: [{ kind: 'add', staged: `transactions/${id}/staged/${record.id}/${record.name}`, target: `library/${record.id}/${record.name}` }] }), /failed registry verification/);
  assert.equal(existsSync(join(home, 'library', record.id)), false);
  assert.equal(existsSync(join(home, 'registry-transaction.json')), false);

  const linkedHome = join(temp(), 'linked-transaction-home');
  writeRegistry({ version: 4, skills: [], capabilities: [], packageVersions: [] }, linkedHome);
  const outside = temp();
  symlinkSync(outside, join(linkedHome, 'library'));
  const linkedRegistry = readRegistry(linkedHome);
  linkedRegistry.skills.push(record);
  linkedRegistry.packageVersions.push(...recordVersions);
  const validStage = join(linkedHome, 'transactions', id, 'staged', record.id, record.name);
  mkdirSync(validStage, { recursive: true });
  writeFileSync(join(validStage, 'SKILL.md'), readFileSync(join(directory, 'SKILL.md')));
  assert.throws(() => writeRegistry(linkedRegistry, linkedHome, undefined, { id, operations: [{ kind: 'add', staged: `transactions/${id}/staged/${record.id}/${record.name}`, target: `library/${record.id}/${record.name}` }] }), /symbolic link/);
  assert.equal(existsSync(join(outside, record.id)), false);
});

test('real replacement and removal termination recover registry, package trees, and permissions', () => {
  const source = temp();
  createSkill(source, 'replace-me', 'replace-me', 'Recoverable replacement fixture.');
  const script = `import {mkdirSync,writeFileSync} from 'node:fs'; import {dirname,join} from 'node:path'; import {readRegistry,writeRegistry} from ${JSON.stringify(new URL('./store.js', import.meta.url).href)}; const home=process.env.HARNESS_BUDDY_HOME; const registry=readRegistry(home); const id=process.env.PACKAGE_ID; const kind=process.env.OP_KIND; const tx='transaction-123e4567-e89b-42d3-a456-426614174000'; const target='library/'+id+'/replace-me'; const rollback='transactions/'+tx+'/rollback/'+id+'/replace-me'; let operations; if(kind==='replace'){ const staged='transactions/'+tx+'/staged/'+id+'/replace-me'; mkdirSync(join(home,staged),{recursive:true}); writeFileSync(join(home,staged,'SKILL.md'),process.env.PACKAGE_TEXT); operations=[{kind,staged,target,rollback}]; } else { registry.skills=registry.skills.filter(x=>x.id!==id); registry.packageVersions=registry.packageVersions.filter(x=>x.contentId!==id); operations=[{kind,target,rollback}]; } writeRegistry(registry,home,undefined,{id:tx,operations});`;
  const points = ['after-staging', 'after-journal-publication', 'after-original-moved', 'after-package-published', 'before-registry-publication', 'after-registry-publication', 'during-index-reconciliation', 'before-transaction-cleanup', 'after-transaction-cleanup'];
  for (const kind of ['replace', 'remove']) for (const point of (kind === 'replace' ? points : points.filter(item => item !== 'after-package-published'))) {
    const home = join(temp(), `${kind}-${point}`);
    const skill = importSkills(scanSkills(source, [{ path: source, harness: 'fixture' }]), home).skills[0]!;
    trustSkill(skill.id, home);
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home, PACKAGE_ID: skill.id, PACKAGE_TEXT: readFileSync(join(home, 'library', skill.id, skill.name, 'SKILL.md'), 'utf8'), OP_KIND: kind, HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_FAULT: point, HARNESS_BUDDY_TEST_FAULT_MODE: 'kill' } });
    assertHardTermination(child, point);
    const registry = readRegistry(home);
    if (['after-staging', 'after-journal-publication'].includes(point)) {
      assert.equal(registry.skills[0]?.id, skill.id, `${point} prepared registry`);
      assert.equal(getSkill(skill.id, home).skill.runtimeTrust, 'trusted', `${point} prepared package`);
    } else if (kind === 'replace') {
      assert.equal(registry.skills[0]?.id, skill.id, `${point} registry`);
      assert.equal(registry.skills[0]?.runtimeTrust, 'trusted', `${point} trust`);
      assert.equal(getSkill(skill.id, home).skill.runtimeTrust, 'trusted', `${point} package`);
      assert.match(readFileSync(join(home, 'library', skill.id, skill.name, 'SKILL.md'), 'utf8'), /Recoverable replacement/);
      assert.ok(searchIndex('Recoverable replacement fixture', 10, home).some(hit => hit.id === skill.id), `${point} indexed replacement`);
    } else {
      assert.equal(registry.skills.length, 0, `${point} registry`);
      assert.equal(existsSync(join(home, 'library', skill.id, skill.name)), false, `${point} removal`);
      assert.equal(searchIndex('Recoverable replacement fixture', 10, home).some(hit => hit.id === skill.id), false, `${point} removed from index`);
    }
    assert.equal(existsSync(join(home, 'registry-transaction.json')), false, `${point} journal cleanup`);
    readRegistry(home);
  }
});

test('portable pull and repair recover real process termination without transferring trust', () => {
  const source = temp();
  createSkill(source, 'remote-skill', 'remote-skill', 'Portable crash recovery fixture.');
  const sourceHome = join(temp(), 'portable-crash-source');
  const skill = importSkills(scanSkills(source, [{ path: source, harness: 'fixture' }]), sourceHome).skills[0]!;
  const repository = temp();
  for (const file of skill.files) {
    const target = join(repository, 'library', 'skills', skill.id, skill.name, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(join(sourceHome, 'library', skill.id, skill.name, file.path)));
  }
  const sourceVersions = readRegistry(sourceHome).packageVersions.filter(item => item.contentId === skill.id);
  const portable = { id: skill.id, name: skill.name, description: skill.description, sha256: skill.sha256, packageFormatVersion: 2 as const, files: skill.files, packageVersions: sourceVersions };
  const moduleUrl = JSON.stringify(new URL('./remote.js', import.meta.url).href);
  const restart = `import {readRegistry} from ${JSON.stringify(new URL('./store.js', import.meta.url).href)}; process.stdout.write(JSON.stringify(readRegistry(process.env.HARNESS_BUDDY_HOME).skills.map(x=>x.id)));`;
  const pull = `import {restorePortablePackages} from ${moduleUrl}; const p=JSON.parse(process.env.PORTABLE); restorePortablePackages([p],process.env.REPOSITORY,process.env.HARNESS_BUDDY_HOME);`;
  const pullPoints = ['after-staging', 'after-journal-publication', 'after-package-published', 'before-registry-publication', 'after-registry-publication', 'during-index-rebuild', 'during-index-reconciliation', 'before-transaction-cleanup', 'after-transaction-cleanup'];
  for (const point of pullPoints) {
    const pullHome = join(temp(), `portable-pull-${point}`);
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', pull], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: pullHome, REPOSITORY: repository, PORTABLE: JSON.stringify(portable), HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_FAULT: point, HARNESS_BUDDY_TEST_FAULT_MODE: 'kill' } });
    assertHardTermination(child, point);
    const recovered = spawnSync(process.execPath, ['--input-type=module', '-e', restart], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: pullHome } });
    assert.equal(recovered.status, 0, `${point}: ${recovered.stderr}`);
    const expectedIds = ['after-staging', 'after-journal-publication'].includes(point) ? [] : [skill.id];
    assert.deepEqual(JSON.parse(recovered.stdout), expectedIds, point);
    if (expectedIds.length) {
      assert.equal(readRegistry(pullHome).skills[0]?.runtimeTrust, 'untrusted');
      assert.match(readFileSync(join(pullHome, 'library', skill.id, skill.name, 'SKILL.md'), 'utf8'), /Portable crash recovery/);
    }
  }

  const repairScript = `import {restorePortablePackage} from ${moduleUrl}; restorePortablePackage(JSON.parse(process.env.PORTABLE),process.env.REPOSITORY,process.env.HARNESS_BUDDY_HOME);`;
  for (const point of ['after-staging', 'after-journal-publication', 'after-original-moved', 'after-package-published', 'before-registry-publication', 'after-registry-publication', 'during-index-reconciliation', 'before-transaction-cleanup', 'after-transaction-cleanup']) {
    const home = join(temp(), `portable-repair-${point}`);
    const installed = importSkills(scanSkills(source, [{ path: source, harness: 'fixture' }]), home).skills[0]!;
    trustSkill(installed.id, home);
    approveSkill(installed.id, home);
    writeFileSync(join(home, 'library', installed.id, installed.name, 'SKILL.md'), 'local damage');
    const repair = spawnSync(process.execPath, ['--input-type=module', '-e', repairScript], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home, REPOSITORY: repository, PORTABLE: JSON.stringify(portable), HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_FAULT: point, HARNESS_BUDDY_TEST_FAULT_MODE: 'kill' } });
    assertHardTermination(repair, point);
    const final = readRegistry(home).skills[0]!;
    assert.equal(final.runtimeTrust, 'trusted', `${point} runtime trust`);
    assert.equal(final.trustHash, final.sha256, `${point} trust hash`);
    assert.equal(final.syncApprovalHash, final.sha256, `${point} sync approval`);
    if (['after-staging', 'after-journal-publication'].includes(point)) assert.equal(readFileSync(join(home, 'library', final.id, final.name, 'SKILL.md'), 'utf8'), 'local damage');
    else assert.match(readFileSync(join(home, 'library', final.id, final.name, 'SKILL.md'), 'utf8'), /Portable crash recovery/);
  }
});

test('concurrent portable repairs serialize or fail stale without damaging the approved package', async () => {
  const source = temp();
  createSkill(source, 'repair-race', 'repair-race', 'Concurrent repair fixture.');
  const home = join(temp(), 'portable-repair-race');
  const skill = importSkills(scanSkills(source, [{ path: source, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  approveSkill(skill.id, home);
  const repository = temp();
  for (const file of skill.files) {
    const target = join(repository, 'library', 'skills', skill.id, skill.name, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(join(home, 'library', skill.id, skill.name, file.path)));
  }
  writeFileSync(join(home, 'library', skill.id, skill.name, 'SKILL.md'), 'damaged before competing repairs');
  const portable = { id: skill.id, name: skill.name, description: skill.description, sha256: skill.sha256, packageFormatVersion: 2 as const, files: skill.files };
  const script = `import {restorePortablePackage} from ${JSON.stringify(new URL('./remote.js', import.meta.url).href)}; restorePortablePackage(JSON.parse(process.env.PORTABLE),process.env.REPOSITORY,process.env.HARNESS_BUDDY_HOME);`;
  const run = (pause: boolean): Promise<{ code: number | null; stderr: string }> => new Promise(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, HARNESS_BUDDY_HOME: home, REPOSITORY: repository, PORTABLE: JSON.stringify(portable), ...(pause ? { HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_PAUSE_AT: 'after-staging', HARNESS_BUDDY_TEST_DELAY_MS: '1500' } : {}) }, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = ''; child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({ code, stderr }));
  });
  const first = run(true);
  await new Promise(resolve => setTimeout(resolve, 250));
  const second = run(false);
  const outcomes = await Promise.all([first, second]);
  const succeeded = outcomes.filter(item => item.code === 0).length;
  const staleFailed = outcomes.filter(item => item.code !== 0 && /Registry changed during this operation/.test(item.stderr)).length;
  assert.ok((succeeded === 1 && staleFailed === 1) || (succeeded === 2 && staleFailed === 0), outcomes.map(item => item.stderr).join('\n'));
  assert.equal(getSkill(skill.id, home).skill.runtimeTrust, 'trusted');
  assert.equal(readRegistry(home).skills[0]?.syncApprovalHash, skill.sha256);
  assert.match(readFileSync(join(home, 'library', skill.id, skill.name, 'SKILL.md'), 'utf8'), /Concurrent repair fixture/);
});

test('pending journals reject stale writers and independent processes retain both imports', async () => {
  const home = join(temp(), 'concurrent-import-home');
  const stale = readRegistry(home);
  const abandonedRoot = temp();
  createSkill(abandonedRoot, 'abandoned', 'abandoned', 'Interrupted import fixture.');
  const importScript = `import {scanSkills,importSkills} from ${JSON.stringify(new URL('./skills.js', import.meta.url).href)}; importSkills(scanSkills(process.env.FIXTURE_ROOT,[{path:process.env.FIXTURE_ROOT,harness:'fixture'}]),process.env.HARNESS_BUDDY_HOME);`;
  const abandoned = spawnSync(process.execPath, ['--input-type=module', '-e', importScript], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home, FIXTURE_ROOT: abandonedRoot, HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_FAULT: 'after-journal-publication', HARNESS_BUDDY_TEST_FAULT_MODE: 'kill' } });
  assertHardTermination(abandoned, 'after-journal-publication');
  assert.equal(transactionDiagnostics(home).pendingRecovery, true);
  assert.throws(() => writeRegistry(stale, home), /pending recovery/);
  const recoveryScript = `import {readRegistry} from ${JSON.stringify(new URL('./store.js', import.meta.url).href)}; readRegistry(process.env.HARNESS_BUDDY_HOME);`;
  const interruptedRecovery = spawnSync(process.execPath, ['--input-type=module', '-e', recoveryScript], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home, HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_FAULT: 'during-restart-recovery', HARNESS_BUDDY_TEST_FAULT_MODE: 'kill' } });
  assertHardTermination(interruptedRecovery, 'during-restart-recovery');
  assert.equal(transactionDiagnostics(home).pendingRecovery, true);
  const recoveryWriter = spawnSync(process.execPath, ['--input-type=module', '-e', importScript], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home, FIXTURE_ROOT: abandonedRoot } });
  assert.equal(recoveryWriter.status, 0, recoveryWriter.stderr);
  assert.equal(readRegistry(home).skills[0]?.name, 'abandoned');
  assert.equal(existsSync(join(home, 'registry-transaction.json')), false);

  const one = temp(); const two = temp();
  createSkill(one, 'concurrent-one', 'concurrent-one', 'First concurrent fixture.');
  createSkill(two, 'concurrent-two', 'concurrent-two', 'Second concurrent fixture.');
  const run = (fixture: string, pause: boolean): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> => new Promise(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', importScript], { env: { ...process.env, HARNESS_BUDDY_HOME: home, FIXTURE_ROOT: fixture, ...(pause ? { HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_PAUSE_AT: 'after-staging', HARNESS_BUDDY_TEST_DELAY_MS: '700' } : {}) }, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = ''; child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('close', (code, signal) => resolve({ code, signal, stderr }));
  });
  const first = run(one, true);
  await new Promise(resolve => setTimeout(resolve, 120));
  const second = run(two, false);
  const outcomes = await Promise.all([first, second]);
  assert.deepEqual(outcomes.map(item => item.code), [0, 0], outcomes.map(item => item.stderr).join('\n'));
  assert.deepEqual(readRegistry(home).skills.map(skill => skill.name).sort(), ['abandoned', 'concurrent-one', 'concurrent-two']);
  assert.ok(searchIndex('concurrent fixture', 10, home).length >= 2);

  const sameA = temp(); const sameB = temp();
  createSkill(sameA, 'same-skill', 'same-skill', 'Conflicting identity fixture.');
  createSkill(sameB, 'same-skill', 'same-skill', 'Conflicting identity fixture.');
  const identical = await Promise.all([run(sameA, true), run(sameB, false)]);
  assert.deepEqual(identical.map(item => item.code), [0, 0], identical.map(item => item.stderr).join('\n'));
  assert.equal(readRegistry(home).skills.filter(skill => skill.name === 'same-skill').length, 1, JSON.stringify(readRegistry(home).skills.map(skill => ({ id: skill.id, name: skill.name }))));
});

test('a trust writer racing an import fails stale without losing the accepted import', async () => {
  const existingRoot = temp();
  createSkill(existingRoot, 'existing', 'existing', 'Existing untrusted fixture.');
  const home = join(temp(), 'trust-import-race');
  const existing = importSkills(scanSkills(existingRoot, [{ path: existingRoot, harness: 'fixture' }]), home).skills[0]!;
  const incomingRoot = temp();
  createSkill(incomingRoot, 'incoming', 'incoming', 'Incoming concurrent fixture.');
  const importer = `import {scanSkills,importSkills} from ${JSON.stringify(new URL('./skills.js', import.meta.url).href)}; importSkills(scanSkills(process.env.FIXTURE_ROOT,[{path:process.env.FIXTURE_ROOT,harness:'fixture'}]),process.env.HARNESS_BUDDY_HOME);`;
  const ready = join(home, 'trust-snapshot-ready'); const release = join(home, 'trust-writer-release');
  const trust = `import {existsSync,writeFileSync} from 'node:fs'; import {readRegistry,writeRegistry} from ${JSON.stringify(new URL('./store.js', import.meta.url).href)}; const home=process.env.HARNESS_BUDDY_HOME; const registry=readRegistry(home); const skill=registry.skills.find(item=>item.id===process.env.PACKAGE_ID); skill.runtimeTrust='trusted'; skill.trustHash=skill.sha256; registry.trustPolicy??={version:1,skills:{}}; registry.trustPolicy.skills[skill.id]={sha256:skill.sha256,permissions:{instructionLoading:true,supportingResources:false,executableResources:false,privateGithubBackup:false}}; writeFileSync(process.env.SNAPSHOT_READY,'ready'); while(!existsSync(process.env.RELEASE_WRITE)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10); writeRegistry(registry,home);`;
  const run = (script: string, env: Record<string, string>): Promise<{ code: number | null; stderr: string }> => new Promise(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, HARNESS_BUDDY_HOME: home, ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = ''; child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({ code, stderr }));
  });
  const second = run(trust, { PACKAGE_ID: existing.id, SNAPSHOT_READY: ready, RELEASE_WRITE: release });
  const deadline = Date.now() + 10_000;
  while (!existsSync(ready) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  const captured = existsSync(ready);
  if (!captured) writeFileSync(release, 'write');
  assert.equal(captured, true, 'trust writer should capture its snapshot before import');
  const importResult = await run(importer, { FIXTURE_ROOT: incomingRoot });
  assert.equal(importResult.code, 0, importResult.stderr);
  writeFileSync(release, 'write');
  const trustResult = await second;
  assert.notEqual(trustResult.code, 0);
  assert.match(trustResult.stderr, /Registry changed during this operation/);
  const registry = readRegistry(home);
  assert.equal(registry.skills.length, 2);
  assert.equal(registry.skills.find(item => item.id === existing.id)?.runtimeTrust, 'untrusted');
});

test('a reader waits through replacement and receives the verified package', async () => {
  const source = temp();
  createSkill(source, 'reader-skill', 'reader-skill', 'Reader replacement fixture.');
  const home = join(temp(), 'reader-during-replacement');
  const skill = importSkills(scanSkills(source, [{ path: source, harness: 'fixture' }]), home).skills[0]!;
  const writer = `import {mkdirSync,writeFileSync} from 'node:fs'; import {join} from 'node:path'; import {readRegistry,writeRegistry} from ${JSON.stringify(new URL('./store.js', import.meta.url).href)}; const home=process.env.HARNESS_BUDDY_HOME; const id=process.env.PACKAGE_ID; const tx='transaction-123e4567-e89b-42d3-a456-426614174000'; const target='library/'+id+'/reader-skill'; const staged='transactions/'+tx+'/staged/'+id+'/reader-skill'; const rollback='transactions/'+tx+'/rollback/'+id+'/reader-skill'; mkdirSync(join(home,staged),{recursive:true}); writeFileSync(join(home,staged,'SKILL.md'),process.env.PACKAGE_TEXT); writeRegistry(readRegistry(home),home,undefined,{id:tx,operations:[{kind:'replace',staged,target,rollback}]});`;
  const reader = `import {getSkill} from ${JSON.stringify(new URL('./skills.js', import.meta.url).href)}; process.stdout.write(getSkill(process.env.PACKAGE_ID,process.env.HARNESS_BUDDY_HOME).skill.name);`;
  const run = (script: string, env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> => new Promise(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, HARNESS_BUDDY_HOME: home, PACKAGE_ID: skill.id, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
  const writerResult = run(writer, { PACKAGE_TEXT: readFileSync(join(home, 'library', skill.id, skill.name, 'SKILL.md'), 'utf8'), HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_PAUSE_AT: 'after-original-moved', HARNESS_BUDDY_TEST_DELAY_MS: '700' });
  await new Promise(resolve => setTimeout(resolve, 120));
  const readerResult = await run(reader, {});
  const completedWriter = await writerResult;
  assert.equal(completedWriter.code, 0, completedWriter.stderr);
  assert.equal(readerResult.code, 0, readerResult.stderr);
  assert.equal(readerResult.stdout, 'reader-skill');
  assert.equal(getSkill(skill.id, home).skill.sha256, skill.sha256);
});

test('registry journal rolls back moved package directories when publication stops before registry commit', () => {
  const home = join(temp(), 'journal-package-rollback');
  const source = temp();
  const directory = createSkill(source, 'example', 'example', 'Synthetic journal package.');
  const record = importSkills(scanSkills(source, [{ path: source, harness: 'fixture' }]), join(temp(), 'journal-source')).skills[0]!;
  const base = { version: 4 as const, skills: [], capabilities: [], packageVersions: [] };
  writeRegistry(base, home);
  const before = readFileSync(join(home, 'registry.json'), 'utf8');
  const after = `${JSON.stringify({ ...base, skills: [record], packageVersions: legacyPackageVersions([record]) }, null, 2)}\n`;
  const id = `transaction-${'a'.repeat(8)}-${'b'.repeat(4)}-${'4'.repeat(4)}-${'8'.repeat(4)}-${'c'.repeat(12)}`;
  const staged = `transactions/${id}/staged/${record.id}/${record.name}`;
  const target = `library/${record.id}/${record.name}`;
  mkdirSync(join(home, target), { recursive: true });
  writeFileSync(join(home, target, 'SKILL.md'), readFileSync(join(directory, 'SKILL.md')));
  writeFileSync(join(home, 'registry-transaction.json'), JSON.stringify({ id, before, after, moves: [{ staged, target }] }), { mode: 0o600 });
  assert.deepEqual(readRegistry(home).trustPolicy, undefined);
  assert.equal(existsSync(join(home, target)), false);
});

test('registry journal finishes staged package publication after the registry commit point', () => {
  const home = join(temp(), 'journal-package-commit');
  const source = temp();
  const directory = createSkill(source, 'example', 'example', 'Synthetic journal package.');
  const record = importSkills(scanSkills(source, [{ path: source, harness: 'fixture' }]), join(temp(), 'journal-source')).skills[0]!;
  const base = { version: 4 as const, skills: [], capabilities: [], packageVersions: [] };
  writeRegistry(base, home);
  const before = readFileSync(join(home, 'registry.json'), 'utf8');
  const after = `${JSON.stringify({ ...base, skills: [record], packageVersions: legacyPackageVersions([record]) }, null, 2)}\n`;
  const id = `transaction-${'1'.repeat(8)}-${'2'.repeat(4)}-${'4'.repeat(4)}-${'8'.repeat(4)}-${'3'.repeat(12)}`;
  const staged = `transactions/${id}/staged/${record.id}/${record.name}`;
  const target = `library/${record.id}/${record.name}`;
  mkdirSync(join(home, staged), { recursive: true });
  writeFileSync(join(home, staged, 'SKILL.md'), readFileSync(join(directory, 'SKILL.md')));
  writeFileSync(join(home, 'registry-transaction.json'), JSON.stringify({ id, before, after, moves: [{ staged, target }] }), { mode: 0o600 });
  writeFileSync(join(home, 'registry.json'), after, { mode: 0o600 });
  assert.deepEqual(readRegistry(home).skills.map(skill => skill.id), [record.id]);
  assert.equal(existsSync(join(home, target, 'SKILL.md')), true);
  assert.equal(existsSync(join(home, `transactions/${id}`)), false);
});
