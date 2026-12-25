import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { afterEach, test } from 'node:test';
import { applyApprovedUpdate, applySourceRelocation, approveSource, approvedSources, diffApprovedUpdateCandidate, discoverRequiredSkill, inspectApprovedUpdatePlan, installApprovedSkill, outdatedApprovedSource, outdatedApprovedSources, planApprovedUpdate, planSourceRelocation, refreshApprovedSource, revokeSource, searchApprovedSources } from './approved_sources.js';
import { readRegistry } from './store.js';
import { importSkills, previewSource, scanSkills, trustSkill } from './skills.js';
import { applyPackageLifecycle, planPackageLifecycle } from './lifecycle.js';
import type { HttpsTransport } from './sources.js';

const temporaryDirectories: string[] = [];
const temp = (): string => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'harness-buddy-approved-source-test-')));
  temporaryDirectories.push(path);
  return path;
};
afterEach(() => { for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true }); });

async function waitForMarker(path: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for deterministic child-process barrier: ${path}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function runChild(code: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => stderr += chunk);
    child.once('error', reject);
    child.once('close', code => resolve({ code, stderr }));
  });
}

function makeSkill(root: string, name: string, description: string, instructions: string): void {
  const directory = join(root, name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n${instructions}\n`);
}

function tarSkill(content: string): Buffer {
  const name = 'package/npm-demo/SKILL.md'; const bytes = Buffer.from(content); const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8'); header.write('0000644\0', 100, 8); header.write('0000000\0', 108, 8); header.write('0000000\0', 116, 8);
  header.write(`${bytes.length.toString(8).padStart(11, '0')}\0`, 124, 12); header.write('00000000000\0', 136, 12); header.fill(32, 148, 156); header[156] = 48; header.write('ustar\0', 257, 6); header.write('00', 263, 2);
  let checksum = 0; for (const byte of header) checksum += byte; header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  const padded = Buffer.alloc(Math.ceil(bytes.length / 512) * 512); bytes.copy(padded);
  return gzipSync(Buffer.concat([header, padded, Buffer.alloc(1024)]));
}

test('harness source search only scans approved sources and installs only the selected exact hash', async () => {
  const source = temp();
  makeSkill(source, 'meeting-synthesis', 'Summarize meeting decisions and owners.', 'Extract decisions, owners, and deadlines.');
  makeSkill(source, 'database-migration', 'Plan database schema migrations.', 'Review schema compatibility and rollback.');
  const home = join(temp(), 'private-library');
  const sourceEntry = approveSource(source, home);
  assert.equal(approvedSources(home).length, 1);
  assert.equal(approveSource(source, home).id, sourceEntry.id);

  const results = await searchApprovedSources('summarize meeting outcomes', { home });
  assert.equal(results.candidates.length, 1);
  assert.equal(results.candidates[0]?.name, 'meeting-synthesis');
  assert.equal(JSON.stringify(results).includes(source), false);
  assert.equal(readRegistry(home).skills.length, 0);

  const installed = await installApprovedSkill(sourceEntry.id, results.candidates[0]!.id, home);
  assert.equal(installed.id, results.candidates[0]!.id);
  assert.equal(installed.runtimeTrust, 'untrusted');
  assert.deepEqual(readRegistry(home).skills.map(skill => skill.name), ['meeting-synthesis']);
});

test('required-skill discovery checks trusted local content first and stops before approved sources', async () => {
  const local = temp(), source = temp(), home = join(temp(), 'private-library');
  makeSkill(local, 'impeccable', 'Exact installed skill.', 'Use the exact local package.');
  const imported = importSkills(scanSkills(local, [{ path: local, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(imported.id, home);
  makeSkill(source, 'impeccable-copy', 'A similar remote candidate.', 'Similar content must remain a separate option.');
  approveSource(source, home);

  const result = await discoverRequiredSkill('impeccable', { home });
  assert.equal(result.status, 'already-available');
  assert.equal(result.requirement!.status, 'exact-verified');
  assert.equal(result.searchedSources, 0);
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(readRegistry(home).skills.map(skill => skill.id), [imported.id]);
});

test('missing-skill discovery returns exact-hash review metadata without installing or trusting', async () => {
  const source = temp(), home = join(temp(), 'private-library'), cliHome = temp();
  makeSkill(source, 'design-polish', 'Polish visual design and page hierarchy.', 'Review typography, spacing, and color.');
  const approved = approveSource(source, home);
  const result = await discoverRequiredSkill('impeccable', { home, query: 'impeccable visual design polish' });
  assert.equal(result.status, 'similar-candidates-only');
  assert.equal(result.requirement!.status, 'required-unavailable');
  assert.equal(result.automaticInstall, false);
  assert.equal(result.candidates.length, 1);
  const candidate = result.candidates[0]!;
  assert.equal(candidate.requiredMatch, 'similar-only');
  assert.equal(candidate.source.id, approved.id);
  assert.equal(candidate.metadata.license, 'not-declared');
  assert.equal(candidate.metadata.dependencies, 'not-inspected');
  assert.equal(candidate.metadata.destination, 'private-library-as-untrusted');
  assert.equal(readRegistry(home).skills.length, 0);
  assert.equal(JSON.stringify(result).includes(source), false);

  const cli = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'discover', 'impeccable', '--query', 'impeccable visual design polish', '--json'], { encoding: 'utf8', env: { ...process.env, HOME: cliHome, HARNESS_BUDDY_HOME: home } });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).status, 'similar-candidates-only');

  const messages = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'codex' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'skill_discover', arguments: { requiredSkill: 'impeccable', query: 'impeccable visual design polish' } } }
  ].map(message => JSON.stringify(message)).join('\n') + '\n';
  const mcp = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve'], { encoding: 'utf8', input: messages, env: { ...process.env, HOME: cliHome, HARNESS_BUDDY_HOME: home } });
  assert.equal(mcp.status, 0, mcp.stderr);
  const responses = mcp.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.ok(responses.find(item => item.id === 2).result.tools.some((tool: { name: string }) => tool.name === 'skill_discover'));
  const discovery = JSON.parse(responses.find(item => item.id === 3).result.content[0].text);
  assert.equal(discovery.status, 'similar-candidates-only');
  assert.equal(discovery.automaticInstall, false);
  assert.equal(readRegistry(home).skills.length, 0);

  rmSync(source, { recursive: true, force: true });
  const unavailable = await discoverRequiredSkill('impeccable', { home, query: 'impeccable visual design polish' });
  assert.equal(unavailable.status, 'source-unavailable');
  assert.deepEqual(unavailable.candidates, []);
  assert.ok(unavailable.failedSources.length > 0);
  assert.equal(readRegistry(home).skills.length, 0);
});

test('independent CLI processes preserve concurrent source registrations', async () => {
  for (let repetition = 0; repetition < 5; repetition++) {
    const home = join(temp(), `library-${repetition}`);
    const sources = [temp(), temp()];
    const add = (path: string) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'sources', 'add', path, '--json'], { env: { ...process.env, HARNESS_BUDDY_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = ''; let stderr = '';
      child.stdout.setEncoding('utf8').on('data', chunk => stdout += chunk);
      child.stderr.setEncoding('utf8').on('data', chunk => stderr += chunk);
      child.once('error', reject); child.once('close', code => resolve({ code, stdout, stderr }));
    });
    const results = await Promise.all(sources.map(add));
    assert.deepEqual(results.map(result => result.code), [0, 0]);
    assert.equal(approvedSources(home).length, 2);
    const duplicate = temp();
    const repeats = await Promise.all([add(duplicate), add(duplicate)]);
    assert.deepEqual(repeats.map(result => result.code), [0, 0]);
    assert.equal(JSON.parse(repeats[0]!.stdout).id, JSON.parse(repeats[1]!.stdout).id);
    assert.equal(approvedSources(home).length, 3);
  }
});

test('source registry interruption before atomic rename leaves the previous authoritative state intact', async () => {
  const home = join(temp(), 'library');
  const sourcePath = temp(); makeSkill(sourcePath, 'atomic-source', 'Atomic source fixture.', 'Safe instructions.');
  const moduleUrl = pathToFileURL(join(process.cwd(), 'dist/approved_sources.js')).href;
  const child = await runChild(`const { approveSource } = await import(${JSON.stringify(moduleUrl)}); approveSource(process.env.FIXTURE_SOURCE, process.env.HARNESS_BUDDY_HOME);`, {
    HARNESS_BUDDY_HOME: home, FIXTURE_SOURCE: sourcePath, HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_KILL_AT: 'source-registry-before-rename'
  });
  assert.notEqual(child.code, 0);
  assert.deepEqual(approvedSources(home), []);
  assert.equal(approveSource(sourcePath, home).source, sourcePath);
  assert.equal(approvedSources(home).length, 1);
});

test('relocation and revocation interruptions preserve the last complete source registry', async () => {
  const original = temp(); const moved = `${original}-moved`;
  makeSkill(original, 'crash-source', 'Source transaction fixture.', 'Safe instructions.');
  makeSkill(moved, 'crash-source', 'Source transaction fixture.', 'Safe instructions.');
  const home = join(temp(), 'library'); const source = approveSource(original, home);
  const relocation = await planSourceRelocation(source.id, moved, home);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `const { applySourceRelocation } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), 'dist/approved_sources.js')).href)}); await applySourceRelocation(process.env.FIXTURE_SOURCE_ID, process.env.FIXTURE_DESTINATION, process.env.FIXTURE_PLAN, process.env.HARNESS_BUDDY_HOME);`], {
      env: { ...process.env, HARNESS_BUDDY_HOME: home, FIXTURE_SOURCE_ID: source.id, FIXTURE_DESTINATION: moved, FIXTURE_PLAN: relocation.planId, HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_KILL_AT: 'source-relocation-before-rename' },
      stdio: 'ignore'
    });
    child.once('error', reject); child.once('close', () => resolve());
  });
  assert.equal(approvedSources(home)[0]?.configRevision, source.configRevision);
  assert.equal(approvedSources(home)[0]?.source, original);

  const readySource = temp(); makeSkill(readySource, 'revoke-cache', 'Cache invalidation crash fixture.', 'Safe instructions.');
  const second = approveSource(readySource, home); await searchApprovedSources('cache invalidation', { home });
  const killed = await runChild(`const { revokeSource } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), 'dist/approved_sources.js')).href)}); revokeSource(process.env.FIXTURE_SOURCE_ID, process.env.HARNESS_BUDDY_HOME);`, {
    HARNESS_BUDDY_HOME: home, FIXTURE_SOURCE_ID: second.id, HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_KILL_AT: 'source-index-before-rename'
  });
  assert.notEqual(killed.code, 0);
  assert.equal(approvedSources(home).some(item => item.id === second.id), false);
  assert.ok((JSON.parse(readFileSync(join(home, 'approved-source-index.json'), 'utf8')) as { entries: unknown[] }).entries.length >= 1);
  assert.equal((await searchApprovedSources('cache invalidation', { home })).candidates.some(item => item.sourceId === second.id), false);
});

test('revocation winning the deterministic admin-install race prevents package publication', async () => {
  const sourcePath = temp(); makeSkill(sourcePath, 'admin-race', 'Fixture for revocation race.', 'Safe instructions.');
  const home = join(temp(), 'library'); const source = approveSource(sourcePath, home);
  const candidateId = (await searchApprovedSources('Fixture for revocation race', { home })).candidates[0]!.id;
  const ready = join(temp(), 'ready'); const release = join(temp(), 'release');
  const moduleUrl = pathToFileURL(join(process.cwd(), 'dist/approved_sources.js')).href;
  const childPromise = runChild(`const { installApprovedSkill } = await import(${JSON.stringify(moduleUrl)}); await installApprovedSkill(process.env.FIXTURE_SOURCE_ID, process.env.FIXTURE_CANDIDATE, process.env.HARNESS_BUDDY_HOME);`, {
    HARNESS_BUDDY_HOME: home, FIXTURE_SOURCE_ID: source.id, FIXTURE_CANDIDATE: candidateId, HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_PAUSE_AT: 'admin-install-before-package-publication', HARNESS_BUDDY_TEST_READY_FILE: ready, HARNESS_BUDDY_TEST_RELEASE_FILE: release
  });
  await waitForMarker(ready);
  assert.equal(revokeSource(source.id, home), true);
  writeFileSync(release, 'continue');
  const child = await childPromise;
  assert.notEqual(child.code, 0);
  assert.match(child.stderr, /authorization changed before package publication/);
  assert.equal(readRegistry(home).skills.length, 0);
});

test('revocation winning the deterministic update-plan race prevents package publication', async () => {
  const sourcePath = temp(); makeSkill(sourcePath, 'planned-revoke', 'Fixture for planned revocation.', 'Version one.');
  const home = join(temp(), 'library'); const source = approveSource(sourcePath, home);
  let candidateId = (await searchApprovedSources('planned revocation', { home })).candidates[0]!.id;
  await installApprovedSkill(source.id, candidateId, home);
  makeSkill(sourcePath, 'planned-revoke', 'Fixture for planned revocation.', 'Version two.');
  await refreshApprovedSource(source.id, home);
  candidateId = (await searchApprovedSources('planned revocation', { home })).candidates[0]!.id;
  const plan = await planApprovedUpdate(source.id, candidateId, home);
  const ready = join(temp(), 'ready'); const release = join(temp(), 'release');
  const moduleUrl = pathToFileURL(join(process.cwd(), 'dist/approved_sources.js')).href;
  const childPromise = runChild(`const { applyApprovedUpdate } = await import(${JSON.stringify(moduleUrl)}); await applyApprovedUpdate(process.env.FIXTURE_SOURCE_ID, process.env.FIXTURE_CANDIDATE, process.env.FIXTURE_PLAN_ID, process.env.HARNESS_BUDDY_HOME);`, {
    HARNESS_BUDDY_HOME: home, FIXTURE_SOURCE_ID: source.id, FIXTURE_CANDIDATE: candidateId, FIXTURE_PLAN_ID: plan.planId, HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_PAUSE_AT: 'update-plan-before-package-publication', HARNESS_BUDDY_TEST_READY_FILE: ready, HARNESS_BUDDY_TEST_RELEASE_FILE: release
  });
  await waitForMarker(ready);
  assert.equal(revokeSource(source.id, home), true);
  writeFileSync(release, 'continue');
  const child = await childPromise;
  assert.notEqual(child.code, 0);
  assert.match(child.stderr, /Source authorization changed before update publication/);
  assert.equal(readRegistry(home).packageVersions.some(item => item.contentId === candidateId), false);
});

test('restart reconciles a package commit interrupted before its update plan records applied', async () => {
  const sourcePath = temp(); makeSkill(sourcePath, 'recover-update', 'Fixture for update recovery.', 'Version one.');
  const home = join(temp(), 'library'); const source = approveSource(sourcePath, home);
  const firstCandidateId = (await searchApprovedSources('Fixture for update recovery', { home })).candidates[0]!.id;
  const installed = await installApprovedSkill(source.id, firstCandidateId, home);
  makeSkill(sourcePath, 'recover-update', 'Fixture for update recovery.', 'Version two with a changed instruction.');
  await refreshApprovedSource(source.id, home);
  const candidateId = (await searchApprovedSources('Fixture for update recovery', { home })).candidates[0]!.id;
  const plan = await planApprovedUpdate(source.id, candidateId, home);
  const moduleUrl = pathToFileURL(join(process.cwd(), 'dist/approved_sources.js')).href;
  const applyCode = `const { applyApprovedUpdate } = await import(${JSON.stringify(moduleUrl)}); await applyApprovedUpdate(process.env.FIXTURE_SOURCE_ID, process.env.FIXTURE_CANDIDATE, process.env.FIXTURE_PLAN_ID, process.env.HARNESS_BUDDY_HOME);`;
  const childEnv = {
    HARNESS_BUDDY_HOME: home, FIXTURE_SOURCE_ID: source.id, FIXTURE_CANDIDATE: candidateId, FIXTURE_PLAN_ID: plan.planId, HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_KILL_AT: 'update-plan-after-package-publication'
  };
  const staged = await runChild(applyCode, { ...childEnv, HARNESS_BUDDY_TEST_KILL_AT: 'update-plan-before-package-publication' });
  assert.notEqual(staged.code, 0);
  assert.equal(readRegistry(home).packageVersions.some(item => item.contentId === candidateId), false);
  assert.equal(inspectApprovedUpdatePlan(plan.planId, home).state, 'prepared');
  const child = await runChild(applyCode, childEnv);
  assert.notEqual(child.code, 0);
  const registry = readRegistry(home);
  assert.equal(registry.skills.some(skill => skill.id === installed.id), true);
  assert.equal(registry.packageVersions.some(item => item.contentId === candidateId && item.provenance.some(item => item.updatePlanId === plan.planId)), true);
  assert.equal(inspectApprovedUpdatePlan(plan.planId, home).state, 'applied');
  assert.equal(inspectApprovedUpdatePlan(plan.planId, home).state, 'applied');
});

test('interrupted durable plan-file publication leaves no partial prepared plan', async () => {
  const sourcePath = temp(); makeSkill(sourcePath, 'plan-file-crash', 'Update plan file crash fixture.', 'Exact source content.');
  const home = join(temp(), 'library'); const source = approveSource(sourcePath, home);
  const candidateId = (await searchApprovedSources('update plan file crash', { home })).candidates[0]!.id;
  const moduleUrl = pathToFileURL(join(process.cwd(), 'dist/approved_sources.js')).href;
  const child = await runChild(`const { planApprovedUpdate } = await import(${JSON.stringify(moduleUrl)}); await planApprovedUpdate(process.env.FIXTURE_SOURCE_ID, process.env.FIXTURE_CANDIDATE, process.env.HARNESS_BUDDY_HOME);`, {
    HARNESS_BUDDY_HOME: home, FIXTURE_SOURCE_ID: source.id, FIXTURE_CANDIDATE: candidateId, HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_KILL_AT: 'update-plan-before-rename'
  });
  assert.notEqual(child.code, 0);
  assert.equal(existsSync(join(home, 'package-update-plans.json')), false);
  assert.deepEqual(readRegistry(home).skills, []);
});

test('revocation racing source refresh discards the stale refresh result', async () => {
  const sourcePath = temp(); makeSkill(sourcePath, 'refresh-race', 'Fixture for a refresh race.', 'Safe instructions.');
  const home = join(temp(), 'library'); const source = approveSource(sourcePath, home);
  const refresh = refreshApprovedSource(source.id, home);
  assert.equal(revokeSource(source.id, home), true);
  await assert.rejects(refresh, /changed during refresh/);
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'approved-source-index.json'), 'utf8')), { version: 1, entries: [] });
});

test('revocation in another process rejects a refresh paused before cache publication', async () => {
  const sourcePath = temp(); makeSkill(sourcePath, 'process-refresh-revoke', 'Process refresh revocation fixture.', 'Safe instructions.');
  const home = join(temp(), 'library'); const source = approveSource(sourcePath, home);
  const ready = join(temp(), 'ready'); const release = join(temp(), 'release');
  const moduleUrl = pathToFileURL(join(process.cwd(), 'dist/approved_sources.js')).href;
  const childPromise = runChild(`const { refreshApprovedSource } = await import(${JSON.stringify(moduleUrl)}); await refreshApprovedSource(process.env.FIXTURE_SOURCE_ID, process.env.HARNESS_BUDDY_HOME);`, {
    HARNESS_BUDDY_HOME: home, FIXTURE_SOURCE_ID: source.id, HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_PAUSE_AT: 'source-refresh-before-cache-publication', HARNESS_BUDDY_TEST_READY_FILE: ready, HARNESS_BUDDY_TEST_RELEASE_FILE: release
  });
  await waitForMarker(ready);
  assert.equal(revokeSource(source.id, home), true);
  writeFileSync(release, 'continue');
  const child = await childPromise;
  assert.notEqual(child.code, 0);
  assert.match(child.stderr, /Source changed during refresh/);
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'approved-source-index.json'), 'utf8')), { version: 1, entries: [] });
});

test('an older process refresh cannot overwrite a newer source cache publication', async () => {
  const sourcePath = temp(); makeSkill(sourcePath, 'ordered-refresh', 'Fixture for refresh ordering.', 'Stable content.');
  const home = join(temp(), 'library'); const source = approveSource(sourcePath, home);
  const ready = join(temp(), 'ready'); const release = join(temp(), 'release');
  const moduleUrl = pathToFileURL(join(process.cwd(), 'dist/approved_sources.js')).href;
  const childPromise = runChild(`const { refreshApprovedSource } = await import(${JSON.stringify(moduleUrl)}); await refreshApprovedSource(process.env.FIXTURE_SOURCE_ID, process.env.HARNESS_BUDDY_HOME);`, {
    HARNESS_BUDDY_HOME: home, FIXTURE_SOURCE_ID: source.id, HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_PAUSE_AT: 'source-refresh-before-cache-publication', HARNESS_BUDDY_TEST_READY_FILE: ready, HARNESS_BUDDY_TEST_RELEASE_FILE: release
  });
  await waitForMarker(ready);
  const newer = await refreshApprovedSource(source.id, home);
  const cache = readFileSync(join(home, 'approved-source-index.json'), 'utf8');
  writeFileSync(release, 'continue');
  const child = await childPromise;
  assert.notEqual(child.code, 0);
  assert.match(child.stderr, /newer source refresh already published/);
  assert.equal(JSON.parse(readFileSync(join(home, 'approved-source-index.json'), 'utf8')).entries[0].attemptedAt, newer.attemptedAt);
  assert.equal(readFileSync(join(home, 'approved-source-index.json'), 'utf8'), cache);
});

test('source configuration changes discard a process refresh before cache publication', async () => {
  const original = temp(); const destination = temp();
  makeSkill(original, 'config-refresh', 'Config race fixture.', 'Original instructions.');
  makeSkill(destination, 'config-refresh', 'Config race fixture.', 'Relocated instructions.');
  const home = join(temp(), 'library'); const source = approveSource(original, home);
  const ready = join(temp(), 'ready'); const release = join(temp(), 'release');
  const moduleUrl = pathToFileURL(join(process.cwd(), 'dist/approved_sources.js')).href;
  const childPromise = runChild(`const { refreshApprovedSource } = await import(${JSON.stringify(moduleUrl)}); await refreshApprovedSource(process.env.FIXTURE_SOURCE_ID, process.env.HARNESS_BUDDY_HOME);`, {
    HARNESS_BUDDY_HOME: home, FIXTURE_SOURCE_ID: source.id, HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_PAUSE_AT: 'source-refresh-before-cache-publication', HARNESS_BUDDY_TEST_READY_FILE: ready, HARNESS_BUDDY_TEST_RELEASE_FILE: release
  });
  await waitForMarker(ready);
  const plan = await planSourceRelocation(source.id, destination, home);
  await applySourceRelocation(source.id, destination, plan.planId, home);
  writeFileSync(release, 'continue');
  const child = await childPromise;
  assert.notEqual(child.code, 0);
  assert.match(child.stderr, /Source changed during refresh/);
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'approved-source-index.json'), 'utf8')), { version: 1, entries: [] });
});

test('planned candidate diff is read-only, exact, bounded, and path-private', async () => {
  const sourcePath = temp(); makeSkill(sourcePath, 'diff-candidate', 'Compare a staged candidate.', 'First revision.');
  const skillPath = join(sourcePath, 'diff-candidate');
  writeFileSync(join(skillPath, 'removed.md'), 'Remove this resource.\n');
  writeFileSync(join(skillPath, 'asset.png'), Buffer.from([0, 255, 1]));
  writeFileSync(join(skillPath, 'tool.txt'), 'safe helper notes\n');
  writeFileSync(join(skillPath, 'large.txt'), 'Short reference.\n');
  const home = join(temp(), 'library'); const source = approveSource(sourcePath, home);
  const original = (await searchApprovedSources('staged candidate', { home })).candidates[0]!;
  await installApprovedSkill(source.id, original.id, home);
  makeSkill(sourcePath, 'diff-candidate', 'Compare a staged candidate.', 'Second revision with changed instructions.');
  unlinkSync(join(skillPath, 'removed.md'));
  writeFileSync(join(skillPath, 'added.md'), 'Add this resource.\n');
  writeFileSync(join(skillPath, 'asset.png'), Buffer.from([0, 254, 1]));
  chmodSync(join(skillPath, 'tool.txt'), 0o755);
  writeFileSync(join(skillPath, 'large.txt'), `${'Bounded reference content. '.repeat(1300)}\n`);
  await refreshApprovedSource(source.id, home);
  const candidate = (await searchApprovedSources('staged candidate', { home })).candidates[0]!;
  const plan = await planApprovedUpdate(source.id, candidate.id, home);
  const before = readRegistry(home);
  const diff = await diffApprovedUpdateCandidate(plan.planId, { home });
  const files = diff.files as { path: string; status: string; before: { executable?: boolean } | null; after: { executable?: boolean } | null; textDiff?: { truncated: boolean } }[];
  assert.equal(files.some(file => file.path === 'SKILL.md' && file.status === 'modified' && file.textDiff), true);
  assert.equal(files.some(file => file.path === 'removed.md' && file.status === 'removed'), true);
  assert.equal(files.some(file => file.path === 'added.md' && file.status === 'added'), true);
  assert.equal(files.some(file => file.path === 'asset.png' && file.status === 'modified' && !file.textDiff), true);
  assert.equal(files.some(file => file.path === 'large.txt' && file.status === 'modified' && !file.textDiff), true);
  // A Windows chmod cannot toggle a POSIX execute bit. Do not invent a
  // changed executable classification for an unchanged physical file.
  const windows=process.platform==='win32';
  assert.equal(Boolean(statSync(join(skillPath,'tool.txt')).mode & 0o111),!windows);
  assert.equal(files.some(file => file.path === 'tool.txt' && file.status === 'modified' && !file.before?.executable && file.after?.executable), !windows);
  assert.equal((diff.summary as { changedExecutableClassification: number }).changedExecutableClassification, windows?0:1);
  const page = await diffApprovedUpdateCandidate(plan.planId, { home, offset: 1, limit: 2 });
  assert.equal(page.offset, 1);
  assert.equal(page.files instanceof Array && page.files.length, 2);
  assert.equal(page.truncated, true);
  assert.equal(page.nextOffset, 3);
  assert.equal(JSON.stringify(diff).includes(sourcePath), false);
  assert.deepEqual(readRegistry(home), before);
  const restartedDiff = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'packages', 'update-diff', '--plan-id', plan.planId, '--json'], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home } });
  assert.equal(restartedDiff.status, 0, restartedDiff.stderr);
  assert.equal(JSON.parse(restartedDiff.stdout).candidateId, candidate.id);
  assert.deepEqual(readRegistry(home), before);

  const planPath = join(home, 'package-update-plans.json');
  const expiredPlans = JSON.parse(readFileSync(planPath, 'utf8')) as { version: number; plans: Record<string, any>[] };
  expiredPlans.plans.find(item => item.planId === plan.planId)!.expiresAt = new Date(Date.now() - 1000).toISOString();
  writeFileSync(planPath, JSON.stringify(expiredPlans));
  await assert.rejects(diffApprovedUpdateCandidate(plan.planId, { home }), /expired/);

  const stalePlan = await planApprovedUpdate(source.id, candidate.id, home);
  const destination = temp();
  makeSkill(destination, 'diff-candidate', 'Compare a staged candidate.', 'Second revision with changed instructions.');
  writeFileSync(join(destination, 'diff-candidate', 'added.md'), 'Add this resource.\n');
  writeFileSync(join(destination, 'diff-candidate', 'asset.png'), Buffer.from([0, 254, 1]));
  writeFileSync(join(destination, 'diff-candidate', 'large.txt'), `${'Bounded reference content. '.repeat(1300)}\n`);
  writeFileSync(join(destination, 'diff-candidate', 'tool.txt'), 'safe helper notes\n');
  chmodSync(join(destination, 'diff-candidate', 'tool.txt'), 0o755);
  const relocation = await planSourceRelocation(source.id, destination, home);
  await applySourceRelocation(source.id, destination, relocation.planId, home);
  await assert.rejects(diffApprovedUpdateCandidate(stalePlan.planId, { home }), /stale/);
});

test('approved source entries reject unapproved remote forms, revoke cleanly, and reject stale candidate hashes', async () => {
  const home = join(temp(), 'private-library');
  assert.throws(() => approveSource('http://example.com/skills.git', home), /HTTPS/);
  assert.throws(() => approveSource('https://example.com/skills.git', home), /GitHub or GitLab/);
  assert.throws(() => approveSource('npm:some-skill@latest', home), /exact package version/);
  const source = temp();
  makeSkill(source, 'workflow-notes', 'Capture workflow notes.', 'Keep notes concise.');
  const approved = approveSource(source, home);
  await assert.rejects(installApprovedSkill(approved.id, 'workflow-notes--0000000000000000', home), /changed or no longer available/);
  assert.equal(revokeSource(approved.id, home), true);
  assert.deepEqual(approvedSources(home), []);
  assert.equal(existsSync(join(home, 'approved-sources.json')), true);
  assert.match(readFileSync(join(home, 'approved-sources.json'), 'utf8'), /"sources": \[\]/);
});

test('tracked npm registration is explicit and preserves exact-version registration identity', () => {
  const home = join(temp(), 'library');
  const tracked = approveSource('npm-track:@scope/example', home);
  const exact = approveSource('npm:@scope/example@1.2.3', home);
  assert.equal(tracked.type, 'npm-tracked');
  assert.equal(exact.type, 'npm');
  assert.notEqual(tracked.id, exact.id);
  assert.equal(tracked.canonicalNamespace, exact.canonicalNamespace);
});

test('approved source search reuses a private metadata index and purges it on revoke', async () => {
  const source = temp();
  makeSkill(source, 'meeting-synthesis', 'Summarize meeting decisions and owners.', 'Extract decisions and deadlines.');
  const home = join(temp(), 'private-library');
  const approved = approveSource(source, home);
  const first = await searchApprovedSources('meeting decisions', { home });
  assert.equal(first.candidates[0]?.id, 'meeting-synthesis--' + first.candidates[0]?.sha256.slice(0, 16));
  const cachedIndex = join(home, 'approved-source-index.json');
  assert.equal(existsSync(cachedIndex), true);
  const hidden = `${source}-offline`;
  renameSync(source, hidden);
  const cached = await searchApprovedSources('meeting decisions', { home });
  assert.equal(cached.candidates[0]?.id, first.candidates[0]?.id);
  assert.equal(revokeSource(approved.id, home), true);
  assert.deepEqual(JSON.parse(readFileSync(cachedIndex, 'utf8')), { version: 1, entries: [] });
});

test('source relocation preserves stable source and package identities while clearing discovery cache', async () => {
  const original = temp();
  makeSkill(original, 'portable-notes', 'Keep portable notes.', 'Original instructions.');
  const destination = `${original}-moved`;
  const home = join(temp(), 'relocation-library');
  const source = approveSource(original, home);
  const first = await searchApprovedSources('portable notes', { home });
  const installed = await installApprovedSkill(source.id, first.candidates[0]!.id, home);
  const namespace = readRegistry(home).packageVersions[0]!.namespace;
  renameSync(original, destination);
  const stalePlan = await planSourceRelocation(source.id, destination, home);
  makeSkill(destination, 'portable-notes', 'Keep portable notes.', 'Changed during relocation preview.');
  await assert.rejects(applySourceRelocation(source.id, destination, stalePlan.planId, home), /stale/);
  const plan = await planSourceRelocation(source.id, destination, home);
  const relocated = await applySourceRelocation(source.id, destination, plan.planId, home);
  assert.equal(relocated.id, source.id);
  assert.equal(relocated.configRevision, source.configRevision + 1);
  assert.equal(relocated.canonicalNamespace, namespace);
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'approved-source-index.json'), 'utf8')), { version: 1, entries: [] });
  await assert.rejects(applySourceRelocation(source.id, destination, plan.planId, home), /stale/);
  makeSkill(destination, 'portable-notes', 'Keep portable notes.', 'Changed instructions.');
  const refreshed = await searchApprovedSources('portable notes', { home });
  const next = await installApprovedSkill(source.id, refreshed.candidates[0]!.id, home);
  assert.notEqual(next.sha256, installed.sha256);
  assert.deepEqual(new Set(readRegistry(home).packageVersions.map(item => item.namespace)), new Set([namespace]));
  assert.equal(next.runtimeTrust, 'untrusted');
  assert.equal(readRegistry(home).packageLifecycle, undefined);
});

test('relocation rejects a destination registered after preview and re-registration gets a new generation', async () => {
  const original = temp(); const destination = temp();
  makeSkill(original, 'relocation-race', 'Relocation collision fixture.', 'Instructions.');
  const home = join(temp(), 'library'); const source = approveSource(original, home);
  const plan = await planSourceRelocation(source.id, destination, home);
  const ready = join(temp(), 'ready'); const release = join(temp(), 'release');
  const moduleUrl = pathToFileURL(join(process.cwd(), 'dist/approved_sources.js')).href;
  const childPromise = runChild(`const { applySourceRelocation } = await import(${JSON.stringify(moduleUrl)}); await applySourceRelocation(process.env.FIXTURE_SOURCE_ID, process.env.FIXTURE_DESTINATION, process.env.FIXTURE_PLAN, process.env.HARNESS_BUDDY_HOME);`, {
    HARNESS_BUDDY_HOME: home, FIXTURE_SOURCE_ID: source.id, FIXTURE_DESTINATION: destination, FIXTURE_PLAN: plan.planId, HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_PAUSE_AT: 'source-relocation-before-publication', HARNESS_BUDDY_TEST_READY_FILE: ready, HARNESS_BUDDY_TEST_RELEASE_FILE: release
  });
  await waitForMarker(ready);
  const destinationSource = approveSource(destination, home);
  writeFileSync(release, 'continue');
  const child = await childPromise;
  assert.notEqual(child.code, 0);
  assert.match(child.stderr, /already registered/);
  assert.equal(revokeSource(destinationSource.id, home), true);
  assert.equal(approveSource(destination, home).generation === destinationSource.generation, false);
});

test('two competing relocation processes commit only the first source configuration', async () => {
  const original = temp(); const firstDestination = temp(); const secondDestination = temp();
  makeSkill(original, 'competing-relocation', 'Competing relocation fixture.', 'Original.');
  makeSkill(firstDestination, 'competing-relocation', 'Competing relocation fixture.', 'Destination one.');
  makeSkill(secondDestination, 'competing-relocation', 'Competing relocation fixture.', 'Destination two.');
  const home = join(temp(), 'library'); const source = approveSource(original, home);
  const firstPlan = await planSourceRelocation(source.id, firstDestination, home);
  const secondPlan = await planSourceRelocation(source.id, secondDestination, home);
  const moduleUrl = pathToFileURL(join(process.cwd(), 'dist/approved_sources.js')).href;
  const launch = (destination: string, planId: string, ready: string, release: string) => runChild(`const { applySourceRelocation } = await import(${JSON.stringify(moduleUrl)}); await applySourceRelocation(process.env.FIXTURE_SOURCE_ID, process.env.FIXTURE_DESTINATION, process.env.FIXTURE_PLAN, process.env.HARNESS_BUDDY_HOME);`, {
    HARNESS_BUDDY_HOME: home, FIXTURE_SOURCE_ID: source.id, FIXTURE_DESTINATION: destination, FIXTURE_PLAN: planId, HARNESS_BUDDY_TESTING: '1', HARNESS_BUDDY_TEST_PAUSE_AT: 'source-relocation-before-publication', HARNESS_BUDDY_TEST_READY_FILE: ready, HARNESS_BUDDY_TEST_RELEASE_FILE: release
  });
  const readyOne = join(temp(), 'ready-one'); const releaseOne = join(temp(), 'release-one');
  const readyTwo = join(temp(), 'ready-two'); const releaseTwo = join(temp(), 'release-two');
  const firstRun = launch(firstDestination, firstPlan.planId, readyOne, releaseOne);
  const secondRun = launch(secondDestination, secondPlan.planId, readyTwo, releaseTwo);
  await Promise.all([waitForMarker(readyOne), waitForMarker(readyTwo)]);
  writeFileSync(releaseOne, 'commit first');
  const first = await firstRun;
  assert.equal(first.code, 0, first.stderr);
  writeFileSync(releaseTwo, 'commit second');
  const second = await secondRun;
  assert.notEqual(second.code, 0);
  assert.match(second.stderr, /plan is stale/);
  const final = approvedSources(home).find(item => item.id === source.id)!;
  assert.equal(final.source, firstDestination);
  assert.equal(final.configRevision, source.configRevision + 1);
});

test('approved update plans bind exact candidate and registry state without selecting or trusting it', async () => {
  const sourcePath = temp();
  makeSkill(sourcePath, 'release-notes', 'Summarize release notes.', 'Version one.');
  const home = join(temp(), 'update-library');
  const source = approveSource(sourcePath, home);
  const firstCandidate = (await searchApprovedSources('release notes', { home })).candidates[0]!;
  const first = await installApprovedSkill(source.id, firstCandidate.id, home);
  const logicalId = readRegistry(home).packageVersions[0]!.logicalId;
  const select = { operation: 'select' as const, logicalId, contentId: first.id };
  applyPackageLifecycle(select, planPackageLifecycle(select, home).planId, home);
  const pin = { operation: 'pin' as const, logicalId, contentId: first.id };
  applyPackageLifecycle(pin, planPackageLifecycle(pin, home).planId, home);
  makeSkill(sourcePath, 'release-notes', 'Summarize release notes.', 'Version two.');
  await refreshApprovedSource(source.id, home);
  const secondCandidate = (await searchApprovedSources('release notes', { home })).candidates[0]!;
  const stalePlan = await planApprovedUpdate(source.id, secondCandidate.id, home);
  makeSkill(sourcePath, 'release-notes', 'Summarize release notes.', 'Version changed after preview.');
  await assert.rejects(applyApprovedUpdate(source.id, secondCandidate.id, stalePlan.planId, home, stalePlan.logicalId), /changed|stale/);
  makeSkill(sourcePath, 'release-notes', 'Summarize release notes.', 'Version two.');
  const unpin = { operation: 'unpin' as const, logicalId };
  applyPackageLifecycle(unpin, planPackageLifecycle(unpin, home).planId, home);
  applyPackageLifecycle(pin, planPackageLifecycle(pin, home).planId, home);
  await assert.rejects(applyApprovedUpdate(source.id, secondCandidate.id, stalePlan.planId, home, stalePlan.logicalId), /stale/);
  const plan = await planApprovedUpdate(source.id, secondCandidate.id, home);
  assert.equal(inspectApprovedUpdatePlan(plan.planId, home).state, 'prepared');
  const restarted = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'packages', 'update-plan', plan.planId, '--json'], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home } });
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.equal(JSON.parse(restarted.stdout).state, 'prepared');
  const updated = await applyApprovedUpdate(source.id, secondCandidate.id, plan.planId, home, plan.logicalId);
  assert.equal(inspectApprovedUpdatePlan(plan.planId, home).state, 'applied');
  await assert.rejects(applyApprovedUpdate(source.id, secondCandidate.id, plan.planId, home, plan.logicalId), /applied/);
  const registry = readRegistry(home);
  assert.notEqual(updated.sha256, first.sha256);
  assert.equal(updated.runtimeTrust, 'untrusted');
  assert.equal(registry.packageVersions.filter(item => item.logicalId === plan.logicalId).length, 2);
  assert.equal(registry.packageLifecycle?.packages[plan.logicalId]?.selectedContentId, first.id);
  assert.equal(registry.packageLifecycle?.packages[plan.logicalId]?.pinnedContentId, first.id);
  assert.equal(registry.skills.find(item => item.id === first.id)?.runtimeTrust, 'untrusted');
  const outdated = await outdatedApprovedSource(source.id, { home, limit: 10 });
  assert.equal(outdated.complete, true);
  assert.equal(outdated.packages[0]?.status, 'up-to-date');
  assert.equal(revokeSource(source.id, home), true);
  assert.equal(readRegistry(home).skills.some(skill => skill.id === updated.id), true);
});

test('a matching package installed outside its update plan is stale, not reconciled as applied', async () => {
  const sourcePath = temp(); makeSkill(sourcePath, 'other-install', 'Other install recovery fixture.', 'Version one.');
  const home = join(temp(), 'library'); const source = approveSource(sourcePath, home);
  await installApprovedSkill(source.id, (await searchApprovedSources('other install recovery', { home })).candidates[0]!.id, home);
  makeSkill(sourcePath, 'other-install', 'Other install recovery fixture.', 'Version two.'); await refreshApprovedSource(source.id, home);
  const candidate = (await searchApprovedSources('other install recovery', { home })).candidates[0]!;
  const plan = await planApprovedUpdate(source.id, candidate.id, home);
  await installApprovedSkill(source.id, candidate.id, home);
  assert.equal(inspectApprovedUpdatePlan(plan.planId, home).state, 'stale');
});

test('update-plan expiry, corruption, count, and byte limits fail closed', async () => {
  const sourcePath = temp(); makeSkill(sourcePath, 'plan-limits', 'Update plan bounds fixture.', 'Exact source.');
  const home = join(temp(), 'library'); const source = approveSource(sourcePath, home);
  const candidateId = (await searchApprovedSources('update plan bounds fixture', { home })).candidates[0]!.id;
  const expired = await planApprovedUpdate(source.id, candidateId, home);
  const path = join(home, 'package-update-plans.json');
  const saved = JSON.parse(readFileSync(path, 'utf8')) as { version: number; plans: Record<string, unknown>[] };
  saved.plans[0]!.expiresAt = new Date(Date.now() - 1000).toISOString();
  writeFileSync(path, JSON.stringify(saved));
  assert.equal(inspectApprovedUpdatePlan(expired.planId, home).state, 'expired');
  await assert.rejects(applyApprovedUpdate(source.id, candidateId, expired.planId, home), /expired/);

  const recoveryHome = join(temp(), 'recovery-library'); const recoverySource = approveSource(sourcePath, recoveryHome);
  const recoveryPlan = await planApprovedUpdate(recoverySource.id, candidateId, recoveryHome);
  const recoveryPath = join(recoveryHome, 'package-update-plans.json');
  const recovery = JSON.parse(readFileSync(recoveryPath, 'utf8')) as { version: number; plans: Record<string, unknown>[] };
  recovery.plans[0]!.state = 'recovery-required';
  writeFileSync(recoveryPath, JSON.stringify(recovery));
  assert.equal(inspectApprovedUpdatePlan(recoveryPlan.planId, recoveryHome).state, 'recovery-required');
  await assert.rejects(applyApprovedUpdate(recoverySource.id, candidateId, recoveryPlan.planId, recoveryHome), /recovery-required/);

  const corruptedHome = join(temp(), 'corrupted-library'); const corruptedSource = approveSource(sourcePath, corruptedHome);
  const corruptedPlan = await planApprovedUpdate(corruptedSource.id, candidateId, corruptedHome);
  const corruptedPath = join(corruptedHome, 'package-update-plans.json');
  const corrupted = JSON.parse(readFileSync(corruptedPath, 'utf8')) as { version: number; plans: Record<string, unknown>[] };
  corrupted.plans[0]!.sha256 = '0'.repeat(64);
  writeFileSync(corruptedPath, JSON.stringify(corrupted));
  assert.throws(() => inspectApprovedUpdatePlan(corruptedPlan.planId, corruptedHome), /Invalid update plan store/);

  const boundedHome = join(temp(), 'bounded-library'); const boundedSource = approveSource(sourcePath, boundedHome);
  const boundedPlan = await planApprovedUpdate(boundedSource.id, candidateId, boundedHome);
  const base = (JSON.parse(readFileSync(join(boundedHome, 'package-update-plans.json'), 'utf8')) as { plans: Record<string, any>[] }).plans[0]!;
  const plans = Array.from({ length: 101 }, (_, index) => {
    const candidate = `${base.name}--${index.toString(16).padStart(16, '0')}`;
    const sha256 = index.toString(16).padStart(64, '0');
    const row: Record<string, any> = { ...base, candidateId: candidate, sha256 };
    const body = { version: 1, sourceId: row.sourceId, generation: row.generation, source: row.source, acquisitionSource: row.acquisitionSource, namespace: row.namespace, configRevision: row.configRevision, expectedRegistryRevision: row.expectedRegistryRevision, candidateId: row.candidateId, sha256: row.sha256, declaredVersion: row.declaredVersion, sourceRevision: row.sourceRevision, npmIntegrity: row.npmIntegrity, logicalId: row.logicalId, currentContentIds: row.currentContentIds, selectedContentId: row.selectedContentId, pinnedContentId: row.pinnedContentId };
    row.planId = `update--${createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 24)}`;
    return row;
  });
  writeFileSync(join(boundedHome, 'package-update-plans.json'), JSON.stringify({ version: 1, plans }));
  assert.throws(() => inspectApprovedUpdatePlan(boundedPlan.planId, boundedHome), /Invalid update plan store/);
  writeFileSync(join(boundedHome, 'package-update-plans.json'), Buffer.alloc(2 * 1024 * 1024 + 1));
  assert.throws(() => inspectApprovedUpdatePlan(boundedPlan.planId, boundedHome), /2 MiB limit/);
});

test('outdated reports preserve unavailable status and never infer missing packages from a failed refresh', async () => {
  const sourcePath = temp();
  makeSkill(sourcePath, 'cache-notes', 'Cache lifecycle notes.', 'Initial content.');
  const home = join(temp(), 'outdated-library');
  const source = approveSource(sourcePath, home);
  const candidate = (await searchApprovedSources('cache lifecycle', { home })).candidates[0]!;
  await installApprovedSkill(source.id, candidate.id, home);
  renameSync(sourcePath, `${sourcePath}-offline`);
  const report = await outdatedApprovedSource(source.id, { home });
  assert.equal(report.status, 'unavailable');
  assert.equal(report.complete, false);
  assert.equal(report.packages[0]?.status, 'source-unavailable');
});

test('large-source reporting separates scan, index-cap, and page truncation at the 1,000-candidate boundary', async () => {
  for (const count of [999, 1000, 1001, 1200]) {
    const sourcePath = temp();
    for (let i = 0; i < count; i++) makeSkill(sourcePath, `candidate-${String(i).padStart(4, '0')}`, `Synthetic candidate ${i}.`, `Instructions for candidate ${i}.`);
    const home = join(temp(), `library-${count}`); const source = approveSource(sourcePath, home);
    if (count === 1001) {
      const beyondIndex = (await previewSource(sourcePath)).valid.find(candidate => candidate.name === 'candidate-1000')!;
      await installApprovedSkill(source.id, beyondIndex.id, home);
      assert.ok(readRegistry(home).packageVersions.some(item => item.name === 'candidate-1000'), JSON.stringify(readRegistry(home).packageVersions.slice(-2)));
    }
    const report = await outdatedApprovedSource(source.id, { home, limit: 3 });
    assert.equal(report.scanComplete, true, `${count} scan`);
    assert.equal(report.indexComplete, count <= 1000, `${count} index`);
    assert.equal(report.truncated, count > 1000, `${count} index truncation`);
    assert.equal(report.pageTruncated, true, `${count} page truncation`);
    assert.equal(report.complete, count <= 1000, `${count} complete`);
    assert.equal(report.packages.length, 3);
    assert.equal(report.status, count > 1000 ? 'incomplete' : 'available');
    assert.equal(report.cacheFreshness, 'live');
    assert.equal(report.scanOutcome, 'complete');
    if (count === 1001) {
      const beyondIndexReports = [];
      for (let offset = 0; offset < report.total; offset += 100) beyondIndexReports.push(await outdatedApprovedSource(source.id, { home, offset, limit: 100 }));
      const visibleInstalled = beyondIndexReports.flatMap(page => page.packages).find(item => item.name === 'candidate-1000');
      assert.ok(visibleInstalled);
      assert.equal(visibleInstalled.status, 'incomplete-discovery');
    }
  }
});

test('all-source report is bounded, paginated, and keeps tracked npm catalogue-only outcomes explicit', async () => {
  const home = join(temp(), 'library');
  const local = temp(); makeSkill(local, 'all-source', 'All source report fixture.', 'Safe instructions.');
  approveSource(local, home);
  approveSource('npm-track:@scope/demo', home);
  const first = await outdatedApprovedSources({ home, offset: 0, limit: 1 });
  assert.equal(first.total, 2);
  assert.equal(first.sources.length, 1);
  assert.equal(first.nextOffset, 1);
  const second = await outdatedApprovedSources({ home, offset: 1, limit: 1 });
  assert.equal(second.sources[0]?.status, 'catalogue-only');
  assert.equal(second.sources[0]?.complete, false);
  assert.equal(second.sources[0]?.report?.scanOutcome, 'not-attempted');
  assert.match(second.sources[0]?.reason ?? '', /exact version/);
  assert.equal(second.nextOffset, null);
  await assert.rejects(outdatedApprovedSources({ home, limit: 21 }), /paging/);
  const cli = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'packages', 'outdated', '--all', '--limit', '1', '--json'], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home } });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).sources.length, 1);
});

test('legacy approved-source records migrate deterministically without changing their IDs', () => {
  const sourcePath = temp();
  const home = join(temp(), 'migration-library');
  const source = approveSource(sourcePath, home);
  writeFileSync(join(home, 'approved-sources.json'), JSON.stringify({ version: 1, sources: [{ id: source.id, source: source.source, approvedAt: source.approvedAt }] }));
  const migrated = approvedSources(home)[0]!;
  assert.equal(migrated.id, source.id);
  assert.equal(migrated.configRevision, 1);
  assert.equal(migrated.canonicalNamespace, source.canonicalNamespace);
  assert.equal(approveSource(sourcePath, home).id, source.id);
  assert.equal(JSON.parse(readFileSync(join(home, 'approved-sources.json'), 'utf8')).version, 3);
});

test('MCP exposes approved-source search and exact-candidate import without source paths', () => {
  const source = temp();
  makeSkill(source, 'release-checklist', 'Review release checklists and version changes.', 'Check package versions and release notes.');
  const home = join(temp(), 'mcp-library');
  const approved = approveSource(source, home);
  const call = (name: string, args: Record<string, unknown>) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve', '--admin'], {
    encoding: 'utf8',
    input: `${JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18'}})}\n${JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})}\n${JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name,arguments:args}})}\n`,
    env: { ...process.env, HARNESS_BUDDY_HOME: home }
  });
  const search = call('source_search', { query: 'review release package' });
  assert.equal(search.status, 0, search.stderr);
  const searchReply = JSON.parse(search.stdout.trim().split('\n').at(-1)!) as {result:{content:{text:string}[];isError?:boolean}};
  const matches = JSON.parse(searchReply.result.content[0]!.text) as {candidates:{sourceId:string;id:string}[]};
  assert.equal(matches.candidates.length, 1);
  assert.equal(JSON.stringify(matches).includes(source), false);
  const installed = call('source_install', { sourceId: approved.id, candidateId: matches.candidates[0]!.id });
  const installedReply = JSON.parse(installed.stdout.trim().split('\n').at(-1)!) as {result:{content:{text:string}[]}};
  assert.equal(JSON.parse(installedReply.result.content[0]!.text).runtimeTrust, 'untrusted');
  assert.equal(readRegistry(home).skills.length, 1);
});

test('MCP runtime hides administration tools and rejects direct admin dispatch', () => {
  const home = join(temp(), 'runtime-library');
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve'], {
    encoding: 'utf8',
    input: `${JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18'}})}\n${JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})}\n${JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/list'})}\n${JSON.stringify({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'source_install',arguments:{}}})}\n${JSON.stringify({jsonrpc:'2.0',id:4,method:'tools/call',params:{name:'dependency_resolve',arguments:{roots:[{logicalId:'pkg--00000000000000000000000000000001'}]}}})}\n`,
    env: { ...process.env, HARNESS_BUDDY_HOME: home }
  });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line) as { id?: number; result?: { tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean } });
  const listed = replies.find(reply => reply.id === 2)?.result?.tools ?? [];
  assert.ok(listed.some(tool => tool.name === 'skill_resolve'));
  assert.ok(listed.some(tool => tool.name === 'dependency_resolve'));
  assert.ok(!listed.some(tool => tool.name === 'source_install' || tool.name === 'memory_propose' || tool.name === 'skill_create'));
  assert.equal(replies.find(reply => reply.id === 3)?.result?.isError, true);
  const plan = JSON.parse(replies.find(reply => reply.id === 4)?.result?.content?.[0]?.text ?? '{}') as { status?: string; conflicts?: { kind: string }[]; registryRevision?: string };
  assert.equal(replies.find(reply => reply.id === 4)?.result?.isError, false);
  assert.equal(plan.status, 'conflict');
  assert.equal(plan.conflicts?.[0]?.kind, 'missing');
  assert.equal(typeof plan.registryRevision, 'string');
});

test('exact mocked npm acquisition applies through a durable plan without changing selection, pin, or trust', async () => {
  const originalTesting = process.env.HARNESS_BUDDY_TESTING;
  process.env.HARNESS_BUDDY_TESTING = '1';
  const name = '@scope/demo-skill';
  const archiveFor = (version: string) => tarSkill(`---\nname: npm-demo\ndescription: Mocked npm skill.\n---\n\nInstructions ${version}.\n`);
  const conflictingArchive = tarSkill('---\nname: npm-demo\ndescription: Mocked npm skill.\n---\n\nDifferent bytes for the same declared version.\n');
  let conflictSameVersion = false;
  const transport: HttpsTransport = {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }] as never,
    request: async url => {
      if (url.pathname.endsWith('.tgz')) {
        const version = url.pathname.split('/').at(-1)!.replace('.tgz', '');
        return { status: 200, location: undefined, bytes: version === '1.0.0' && conflictSameVersion ? conflictingArchive : archiveFor(version) };
      }
      const version = url.pathname.split('/').at(-1)!;
      const archive = version === '1.0.0' && conflictSameVersion ? conflictingArchive : archiveFor(version);
      const integrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
      return { status: 200, location: undefined, bytes: Buffer.from(JSON.stringify({ name, version, dist: { tarball: `https://registry.npmjs.org/${name}/-/${version}.tgz`, integrity } })) };
    }
  };
  try {
    const home = join(temp(), 'npm-library');
    const initialSource = approveSource(`npm:${name}@1.0.0`, home);
    const { previewSource } = await import('./skills.js');
    const preview = await previewSource(initialSource.source, transport);
    assert.ok(preview.valid[0], JSON.stringify(preview));
    const initial = preview.valid[0]!;
    const installed = await installApprovedSkill(initialSource.id, initial.id, home, transport);
    const logicalId = readRegistry(home).packageVersions[0]!.logicalId;
    for (const operation of ['select', 'pin'] as const) {
      const intent = { operation, logicalId, contentId: installed.id };
      applyPackageLifecycle(intent, planPackageLifecycle(intent, home).planId, home);
    }
    conflictSameVersion = true;
    const beforeConflictReport = readRegistry(home);
    const conflictReport = await outdatedApprovedSource(initialSource.id, { home, transport });
    assert.equal(conflictReport.packages[0]?.status, 'conflicting-declared-version');
    assert.deepEqual(readRegistry(home), beforeConflictReport);
    conflictSameVersion = false;
    const tracked = approveSource(`npm-track:${name}`, home);
    const plan = await planApprovedUpdate(tracked.id, '', home, '1.2.0', transport);
    const beforeDiff = readRegistry(home);
    const diff = await diffApprovedUpdateCandidate(plan.planId, { home, transport });
    assert.ok((diff.files as { status: string }[]).some(file => file.status === 'modified'));
    assert.deepEqual(readRegistry(home), beforeDiff);
    const updated = await applyApprovedUpdate(tracked.id, plan.candidate.id, plan.planId, home, plan.logicalId, transport);
    const registry = readRegistry(home);
    assert.equal(updated.runtimeTrust, 'untrusted');
    assert.equal(inspectApprovedUpdatePlan(plan.planId, home).state, 'applied');
    assert.equal(registry.packageVersions.some(item => item.contentId === updated.id && item.version === '1.2.0' && item.provenance.some(item => item.npmIntegrity && item.updatePlanId === plan.planId)), true);
    assert.equal(registry.packageLifecycle?.packages[logicalId]?.selectedContentId, installed.id);
    assert.equal(registry.packageLifecycle?.packages[logicalId]?.pinnedContentId, installed.id);
  } finally {
    if (originalTesting === undefined) delete process.env.HARNESS_BUDDY_TESTING;
    else process.env.HARNESS_BUDDY_TESTING = originalTesting;
  }
});

test('Git update plans retrieve the recorded commit after the tracked branch advances', async () => {
  const originalTesting = process.env.HARNESS_BUDDY_TESTING; const originalRemote = process.env.HARNESS_BUDDY_TEST_GIT_REMOTE;
  const originalTrace = process.env.GIT_TRACE2_EVENT;
  process.env.HARNESS_BUDDY_TESTING = '1';
  const root = temp(); const bare = join(root, 'remote.git'); const working = join(root, 'working');
  const trace = join(root, 'authored-git-trace.jsonl');
  process.env.GIT_TRACE2_EVENT = trace;
  const git = (...args: string[]) => {
    // Trace only the product's actual subprocesses, not fixture setup commands.
    const result = spawnSync('git', args, { encoding: 'utf8', env: { ...process.env, GIT_TRACE2_EVENT: '0' } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  try {
    git('init', '--bare', bare);
    git('init', '-b', 'main', working);
    git('-C', working, 'config', 'user.email', 'fixture@example.invalid');
    git('-C', working, 'config', 'user.name', 'Synthetic Fixture');
    const skillDirectory = join(working, 'git-demo'); mkdirSync(skillDirectory);
    const file = join(skillDirectory, 'SKILL.md');
    const write = (instructions: string) => writeFileSync(file, `---\nname: git-demo\ndescription: Git source fixture.\n---\n\n${instructions}\n`);
    write('Version one.'); git('-C', working, 'add', '.'); git('-C', working, 'commit', '-m', 'v1');
    git('-C', working, 'remote', 'add', 'origin', bare); git('-C', working, 'push', '-u', 'origin', 'main'); git('--git-dir', bare, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    process.env.HARNESS_BUDDY_TEST_GIT_REMOTE = bare;
    const home = join(temp(), 'git-library'); const source = approveSource('https://github.com/example/synthetic.git', home);
    const first = (await searchApprovedSources('Git source fixture', { home })).candidates[0]!;
    await installApprovedSkill(source.id, first.id, home);
    write('Version two.'); git('-C', working, 'add', '.'); git('-C', working, 'commit', '-m', 'v2');
    const plannedRevision = git('-C', working, 'rev-parse', 'HEAD'); git('-C', working, 'push', 'origin', 'main');
    await refreshApprovedSource(source.id, home);
    const second = (await searchApprovedSources('Git source fixture', { home })).candidates[0]!;
    const plan = await planApprovedUpdate(source.id, second.id, home);
    assert.equal(plan.candidate.sourceRevision, plannedRevision);
    write('Version three after the plan.'); git('-C', working, 'add', '.'); git('-C', working, 'commit', '-m', 'v3'); git('-C', working, 'push', 'origin', 'main');
    const before = readRegistry(home);
    const diff = await diffApprovedUpdateCandidate(plan.planId, { home });
    assert.ok((diff.files as { status: string }[]).some(item => item.status === 'modified'));
    assert.deepEqual(readRegistry(home), before);
    const updated = await applyApprovedUpdate(source.id, second.id, plan.planId, home, plan.logicalId);
    assert.equal(updated.sha256, plan.candidate.sha256);
    const installed = readRegistry(home).packageVersions.find(item => item.contentId === updated.id)!;
    assert.equal(installed.sourceRevision, plannedRevision);
    assert.equal(installed.provenance.some(item => item.sourceRevision === plannedRevision), true);
    // Actual Git Trace2 process starts prove every private-clone write disables
    // auto-maintenance; no detached --auto descendant can mutate the final scan.
    type TraceEvent = { event?: string; sid?: string; argv?: string[] };
    const events = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line) as TraceEvent);
    const commands = ['clone', 'init', 'remote', 'fetch', 'checkout'];
    const boundedStarts = events.filter(row => row.event === 'start' && row.argv?.some(arg => /^harness-buddy-[A-Za-z0-9]{6}$/.test(basename(arg))) && commands.some(command => row.argv?.includes(command)));
    for (const command of commands) assert.ok(boundedStarts.some(row => row.argv?.includes(command)), `Missing actual bounded Git ${command} process`);
    const options = ['-c', 'maintenance.auto=false', '-c', 'maintenance.autoDetach=false', '-c', 'gc.auto=0', '-c', 'gc.autoDetach=false'];
    for (const start of boundedStarts) {
      assert.deepEqual(start.argv?.slice(1, 9), options);
      assert.ok(start.sid);
      assert.equal(events.some(row => row.sid && start.sid && (row.sid === start.sid || row.sid.startsWith(`${start.sid}/`)) && row.event === 'child_start' && row.argv?.includes('--auto') && (row.argv.includes('maintenance') || row.argv.includes('gc'))), false);
    }
  } finally {
    if (originalTesting === undefined) delete process.env.HARNESS_BUDDY_TESTING; else process.env.HARNESS_BUDDY_TESTING = originalTesting;
    if (originalRemote === undefined) delete process.env.HARNESS_BUDDY_TEST_GIT_REMOTE; else process.env.HARNESS_BUDDY_TEST_GIT_REMOTE = originalRemote;
    if (originalTrace === undefined) delete process.env.GIT_TRACE2_EVENT; else process.env.GIT_TRACE2_EVENT = originalTrace;
  }
});
