import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { applyApprovedUpdate, applySourceRelocation, approveSource, approvedSources, diffApprovedUpdateCandidate, inspectApprovedUpdatePlan, installApprovedSkill, outdatedApprovedSource, planApprovedUpdate, planSourceRelocation, refreshApprovedSource, revokeSource, searchApprovedSources } from './approved_sources.js';
import { readRegistry } from './store.js';
import { applyPackageLifecycle, planPackageLifecycle } from './lifecycle.js';

const temporaryDirectories: string[] = [];
const temp = (): string => {
  const path = mkdtempSync(join(tmpdir(), 'skill-manager-approved-source-test-'));
  temporaryDirectories.push(path);
  return path;
};
afterEach(() => { for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true }); });

function makeSkill(root: string, name: string, description: string, instructions: string): void {
  const directory = join(root, name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n${instructions}\n`);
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

test('independent CLI processes preserve concurrent source registrations', async () => {
  const home = join(temp(), 'library');
  const sources = [temp(), temp()];
  const add = (path: string) => new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'sources', 'add', path, '--json'], { env: { ...process.env, SKILL_MANAGER_HOME: home }, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => stderr += chunk);
    child.once('error', reject); child.once('close', code => resolve({ code, stderr }));
  });
  const results = await Promise.all(sources.map(add));
  assert.deepEqual(results.map(result => result.code), [0, 0]);
  assert.equal(approvedSources(home).length, 2);
});

test('revocation racing source refresh discards the stale refresh result', async () => {
  const sourcePath = temp(); makeSkill(sourcePath, 'refresh-race', 'Fixture for a refresh race.', 'Safe instructions.');
  const home = join(temp(), 'library'); const source = approveSource(sourcePath, home);
  const refresh = refreshApprovedSource(source.id, home);
  assert.equal(revokeSource(source.id, home), true);
  await assert.rejects(refresh, /changed during refresh/);
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'approved-source-index.json'), 'utf8')), { version: 1, entries: [] });
});

test('planned candidate diff is read-only, exact, bounded, and path-private', async () => {
  const sourcePath = temp(); makeSkill(sourcePath, 'diff-candidate', 'Compare a staged candidate.', 'First revision.');
  const home = join(temp(), 'library'); const source = approveSource(sourcePath, home);
  const original = (await searchApprovedSources('staged candidate', { home })).candidates[0]!;
  await installApprovedSkill(source.id, original.id, home);
  makeSkill(sourcePath, 'diff-candidate', 'Compare a staged candidate.', 'Second revision with changed instructions.');
  await refreshApprovedSource(source.id, home);
  const candidate = (await searchApprovedSources('staged candidate', { home })).candidates[0]!;
  const plan = await planApprovedUpdate(source.id, candidate.id, home);
  const before = readRegistry(home);
  const diff = await diffApprovedUpdateCandidate(plan.planId, { home });
  assert.equal((diff.files as { status: string }[]).some(file => file.status === 'modified'), true);
  assert.equal(JSON.stringify(diff).includes(sourcePath), false);
  assert.deepEqual(readRegistry(home), before);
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
  const restarted = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'packages', 'update-plan', plan.planId, '--json'], { encoding: 'utf8', env: { ...process.env, SKILL_MANAGER_HOME: home } });
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.equal(JSON.parse(restarted.stdout).state, 'prepared');
  const updated = await applyApprovedUpdate(source.id, secondCandidate.id, plan.planId, home, plan.logicalId);
  assert.equal(inspectApprovedUpdatePlan(plan.planId, home).state, 'applied');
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
    env: { ...process.env, SKILL_MANAGER_HOME: home }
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
    input: `${JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18'}})}\n${JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})}\n${JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/list'})}\n${JSON.stringify({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'source_install',arguments:{}}})}\n`,
    env: { ...process.env, SKILL_MANAGER_HOME: home }
  });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line) as { id?: number; result?: { tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean } });
  const listed = replies.find(reply => reply.id === 2)?.result?.tools ?? [];
  assert.ok(listed.some(tool => tool.name === 'skill_resolve'));
  assert.ok(!listed.some(tool => tool.name === 'source_install' || tool.name === 'memory_propose' || tool.name === 'skill_create'));
  assert.equal(replies.find(reply => reply.id === 3)?.result?.isError, true);
});
