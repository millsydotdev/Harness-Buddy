import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { getSkill, importSkills, loadTrustedSkill, PACKAGE_LIMITS, quarantineSkill, readTrustedSkillResource, scanSkills, setSkillPermission, trustSkill } from './skills.js';
import { estimateTokens, registryRevision } from './store.js';
import { resolvePromptContext } from './harness.js';
import { agentWorkflowInstruction, codexSandboxOptions, codexTextPage, DynamicToolBudget } from './codex.js';
import { SkillSessions } from './skill_sessions.js';
import { SkillRetrievalService } from './retrieval_service.js';
import { createDependencyCatalog } from './dependency_service.js';
import { temp, testSessionId, createSkill } from './skills.test-helper.js';

test('Codex workspace-write mode keeps on-request approvals and read-only remains the default', () => {
  assert.deepEqual(codexSandboxOptions(), { sandboxMode: 'read-only', approvalPolicy: 'never' });
  assert.deepEqual(codexSandboxOptions('workspace-write'), { sandboxMode: 'workspace-write', approvalPolicy: 'on-request' });
  assert.throws(() => codexSandboxOptions('danger-full-access'), /read-only or workspace-write/);
});

test('Codex preserves scoped worker ownership and explicit orchestration authority', () => {
  assert.equal(agentWorkflowInstruction(1, []), '');
  const instruction = agentWorkflowInstruction(3, ['plan', 'implement', 'verify']);
  assert.match(instruction, /current worker completes its assigned research, implementation, and review/i);
  assert.match(instruction, /User-authorized or parent-authorized delegation/i);
  assert.match(instruction, /Harness Buddy itself never dispatches agents or grants authority/i);
  assert.doesNotMatch(instruction, /no delegation or agent-dispatch path/i);
  assert.match(instruction, /plan → implement → verify/);
});

test('dynamic skill tool outputs share one per-turn call and context budget', () => {
  const budget = new DynamicToolBudget(2, 2, 1);
  budget.beginCall(); budget.consume('abcd');
  assert.throws(() => budget.consume('x'), /context budget reached/);
  budget.beginCall();
  assert.throws(() => budget.beginCall(), /tool call limit reached/);
});

test('token estimates include Unicode conservatively and reflect full rendered hook context', () => {
  assert.equal(estimateTokens('🙂🙂'), 2);
  assert.ok(estimateTokens('é'.repeat(40)) >= 40);
  const root = temp(); createSkill(root, 'unicode', 'unicode', 'unicode task handling');
  writeFileSync(join(root, 'unicode', 'SKILL.md'), `---\nname: unicode\ndescription: unicode task handling\n---\n# Unicode\n${'漢字🙂 '.repeat(90)}`);
  const home = join(temp(), 'unicode-home');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!; trustSkill(skill.id, home);
  const result = resolvePromptContext('Please implement the unicode task handling workflow with detailed instructions.', home);
  assert.ok(result);
  assert.equal(result.estimatedTokens, estimateTokens(result.context));
});

test('Codex dynamic skill pages preserve Unicode and carry a verifiable complete checksum', () => {
  const source = '🙂漢字 instruction '.repeat(250);
  const sha = createHash('sha256').update(source).digest('hex');
  let offset = 0;
  let assembled = '';
  let complete = false;
  while (!complete) {
    const page = JSON.parse(codexTextPage(source, { id: 'sample' }, 'sha256', offset, 320)) as { offset: number; chunk: string; nextOffset: number | null; complete: boolean; sha256: string; totalCharacters: number };
    assert.equal(page.offset, offset);
    assert.equal(page.sha256, sha);
    assert.equal(page.totalCharacters, source.length);
    assert.ok(estimateTokens(JSON.stringify(page)) <= 320);
    assembled += page.chunk;
    complete = page.complete;
    if (page.nextOffset !== null) offset = page.nextOffset;
  }
  assert.equal(assembled, source);
});

test('skill receipt sessions reject untracked reads and report gaps until every page arrives', () => {
  const sessions = new SkillSessions();
  assert.throws(() => sessions.require(testSessionId), /Start a skill receipt session/);
  sessions.start('project-id', testSessionId);
  assert.throws(() => sessions.start(undefined, testSessionId), /new UUID/);
  const args = { id: 'sample--1234567890abcdef', sessionId: testSessionId };
  const packageDelivery = (offset: number, deliveredCharacters: number) => ({ kind: 'package' as const, skillId: args.id, sha256: 'a'.repeat(64), totalCharacters: 12, offset, deliveredCharacters });
  sessions.recordDelivery(testSessionId, args, packageDelivery(0, 4));
  sessions.recordDelivery(testSessionId, args, packageDelivery(8, 4));
  const incomplete = sessions.status(testSessionId) as { allReadsComplete: boolean; reads: { receivedCharacters: number; complete: boolean }[] };
  assert.equal(incomplete.allReadsComplete, false);
  assert.equal(incomplete.reads[0]?.receivedCharacters, 8);
  sessions.recordDelivery(testSessionId, args, packageDelivery(4, 4));
  const complete = sessions.status(testSessionId) as { allReadsComplete: boolean; reads: { calls: number; complete: boolean }[] };
  assert.equal(complete.allReadsComplete, true);
  assert.equal(complete.reads[0]?.calls, 3);
  assert.equal((sessions.status(testSessionId, 0, 20, () => 'revoked') as { state: string }).state, 'revoked');
  assert.equal((sessions.status(testSessionId, 0, 20, () => 'identity-changed') as { state: string }).state, 'identity-changed');
  const resourceSession = sessions.start(undefined, '123e4567-e89b-42d3-a456-426614174001').sessionId;
  const jsonResource = JSON.stringify({ resourceSha256: 'b'.repeat(64), packageSha256: 'c'.repeat(64), offset: 17, complete: false });
  sessions.recordDelivery(resourceSession, { id: args.id, path: 'private/guide.md' }, { kind: 'resource', skillId: args.id, path: 'private/guide.md', sha256: createHash('sha256').update(jsonResource).digest('hex'), totalCharacters: jsonResource.length, offset: 0, deliveredCharacters: jsonResource.length });
  const deniedPage = sessions.status(resourceSession, 0, 20, () => 'revoked') as { reads: { path?: string; authorization: string }[] };
  assert.equal(deniedPage.reads[0]?.authorization, 'revoked');
  assert.equal('path' in deniedPage.reads[0]!, false);
});

test('receipt requirements distinguish exact closure completion, revision staleness, identity change, and permission loss', () => {
  const sessions = new SkillSessions();
  const sessionId = sessions.start().sessionId;
  const dependency = { logicalId: `pkg--${'3'.repeat(32)}`, contentId: `receipt-leaf--${'4'.repeat(16)}`, contentHash: 'd'.repeat(64), dependencies: [] };
  const pkg = { logicalId: `pkg--${'1'.repeat(32)}`, contentId: `receipt-root--${'2'.repeat(16)}`, contentHash: 'a'.repeat(64), dependencies: [{ logicalId: dependency.logicalId, contentId: dependency.contentId }] };
  const plan = { status: 'resolved', registryRevision: 'b'.repeat(64), roots: [{ logicalId: pkg.logicalId, contentId: pkg.contentId }], packages: [pkg, dependency] };
  assert.deepEqual(sessions.registerRequirements(sessionId, plan), { registered: true, changed: false, attempt: 0, roots: plan.roots, packageCount: 2, registryRevision: plan.registryRevision });
  assert.equal((sessions.status(sessionId) as { state: string; requirements: { state: string } }).requirements.state, 'required-package-missing');
  const args = { id: pkg.contentId, logicalId: pkg.logicalId, sessionId };
  sessions.recordDelivery(sessionId, args, { kind: 'package', skillId: pkg.contentId, logicalId: pkg.logicalId, sha256: 'c'.repeat(64), totalCharacters: 5, offset: 0, deliveredCharacters: 5 });
  const partial = sessions.status(sessionId, 0, 20, () => 'authorized', plan.registryRevision, () => 'authorized') as { requirements: { state: string; completePackageCount: number } };
  assert.equal(partial.requirements.state, 'partial-closure');
  assert.equal(partial.requirements.completePackageCount, 1);
  sessions.recordDelivery(sessionId, { ...args, id: dependency.contentId, logicalId: dependency.logicalId }, { kind: 'package', skillId: dependency.contentId, logicalId: dependency.logicalId, sha256: 'e'.repeat(64), totalCharacters: 4, offset: 0, deliveredCharacters: 4 });
  const complete = sessions.status(sessionId, 0, 20, () => 'authorized', plan.registryRevision, () => 'authorized') as { state: string; requirements: { state: string; completePackageCount: number } };
  assert.equal(complete.state, 'complete-closure');
  assert.equal(complete.requirements.completePackageCount, 2);
  const edgePage = sessions.status(sessionId, 0, 20, () => 'authorized', plan.registryRevision, () => 'authorized', 'edges') as { total: number; edges: { fromLogicalId: string; logicalId: string }[] };
  assert.equal(edgePage.total, 1);
  assert.equal(edgePage.edges[0]?.logicalId, dependency.logicalId);
  assert.equal(edgePage.edges[0]?.fromLogicalId, pkg.logicalId);
  assert.equal((sessions.status(sessionId, 0, 20, () => 'authorized', 'd'.repeat(64), () => 'authorized') as { requirements: { state: string } }).requirements.state, 'stale-plan');
  assert.equal((sessions.status(sessionId, 0, 20, () => 'authorized', plan.registryRevision, () => 'identity-changed') as { requirements: { state: string } }).requirements.state, 'identity-changed');
  assert.equal((sessions.status(sessionId, 0, 20, () => 'authorized', plan.registryRevision, () => 'revoked') as { requirements: { state: string } }).requirements.state, 'permission-revoked');
  assert.deepEqual(sessions.invalidateRequirements(sessionId), { registered: false, previousRequirements: 'invalidated', attempt: 1 });
  assert.equal((sessions.status(sessionId) as { requirements: { state: string } }).requirements.state, 'not-registered');
  const changed = sessions.registerRequirements(sessionId, { ...plan, packages: [{ ...pkg, contentHash: 'f'.repeat(64) }, dependency] });
  assert.equal(changed.changed, true);
  assert.equal(changed.attempt, 1);
});

test('typed receipt delivery records JSON resource bytes without parsing their contents as protocol metadata', () => {
  const sessions = new SkillSessions();
  const sessionId = sessions.start().sessionId;
  const id = 'json-resource--1234567890abcdef';
  const content = JSON.stringify({ resourceSha256: 'a'.repeat(64), packageSha256: 'b'.repeat(64), offset: 0, complete: true });
  sessions.recordDelivery(sessionId, { id, path: 'references/metadata.json' }, { kind: 'resource', skillId: id, path: 'references/metadata.json', sha256: createHash('sha256').update(content).digest('hex'), totalCharacters: content.length, offset: 0, deliveredCharacters: content.length });
  const status = sessions.status(sessionId) as { reads: { kind: string; sha256: string; totalCharacters: number; complete: boolean }[] };
  assert.deepEqual(status.reads[0], { kind: 'resource', skillId: id, path: 'references/metadata.json', sha256: createHash('sha256').update(content).digest('hex'), totalCharacters: content.length, receivedCharacters: content.length, calls: 1, complete: true, authorization: 'authorized' });
});

test('skill receipt sessions do not evict live sessions and expose explicit close state', () => {
  const sessions = new SkillSessions();
  for (let index = 0; index < 32; index++) sessions.start(undefined, `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
  assert.throws(() => sessions.start(), /capacity reached/);
  const first = '00000000-0000-4000-8000-000000000000';
  assert.equal((sessions.status(first) as { state: string }).state, 'no-reads');
  assert.equal((sessions.status(first) as { allReadsComplete: boolean }).allReadsComplete, false);
  sessions.close(first);
  assert.equal((sessions.status(first) as { state: string }).state, 'closed');
  assert.throws(() => sessions.start(undefined, first), /not been used before/);
  assert.doesNotThrow(() => sessions.start());
  let now = 1_000;
  const expiring = new SkillSessions(() => now);
  const id = expiring.start().sessionId;
  now += 30 * 60_000;
  assert.equal((expiring.status(id) as { state: string }).state, 'expired');
  assert.throws(() => expiring.require(id), /closed or expired/);
  assert.throws(() => expiring.start(undefined, id), /not been used before/);
});

test('receipt terminal metadata stays bounded while closed and expired IDs cannot be reused', () => {
  const sessions = new SkillSessions();
  for (let index = 0; index < 1000; index++) {
    const id = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
    sessions.start(undefined, id);
    sessions.close(id);
    sessions.status(id);
  }
  const diagnostics = sessions.diagnostics();
  assert.equal(diagnostics.activeSessions, 0);
  assert.ok(diagnostics.retainedTerminalSessions <= 64);
  assert.equal(diagnostics.tombstoneBytes, 128 * 1024);
  assert.throws(() => sessions.start(undefined, '00000000-0000-4000-8000-000000000000'), /new UUID/);
});

test('retrieval service pages large requirement closures and binds continuation to session and registry revision', () => {
  const root = temp();
  for (let index = 0; index < 12; index++) {
    const name = `paged-chain-${String(index).padStart(2, '0')}`;
    const dir = createSkill(root, name, name, index === 0 ? 'Run the pagination workflow.' : `Required workflow reference ${index}.`);
    if (index < 11) writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Required workflow reference ${index}.\ndependencies: [paged-chain-${String(index + 1).padStart(2, '0')}]\n---\n\n${name}\n`);
  }
  const home = join(temp(), 'data');
  const imported = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  imported.forEach(skill => trustSkill(skill.id, home));
  const rootPackage = createDependencyCatalog(home).candidates.find(pkg => pkg.name === 'paged-chain-00')!;
  const sessions = new SkillSessions();
  const sessionId = sessions.start().sessionId;
  const service = new SkillRetrievalService(home, sessions);
  let value = service.require(sessionId, [{ logicalId: rootPackage.logicalId, contentId: rootPackage.contentId }], 1200);
  assert.equal(value.plan.status, 'resolved');
  assert.equal(value.requirements.registered, true);
  assert.equal(value.plan.packageTotal, 12);
  assert.equal(value.plan.complete, false);
  assert.ok(value.plan.continuationId);
  const otherSession = sessions.start().sessionId;
  assert.throws(() => service.require(otherSession, undefined, 1200, value.plan.continuationId, value.plan.nextPackageOffset!, value.plan.nextEdgeOffset ?? 0), { code: 'INVALID_CONTINUATION' });
  const packageIds = [...value.plan.packages.map(pkg => pkg.contentId)];
  while (!value.plan.complete) {
    value = service.require(sessionId, undefined, 1200, value.plan.continuationId, value.plan.nextPackageOffset ?? value.plan.packageOffset, value.plan.nextEdgeOffset ?? value.plan.edgeOffset);
    packageIds.push(...value.plan.packages.map(pkg => pkg.contentId));
  }
  assert.equal(new Set(packageIds).size, 12);
  assert.equal(value.requirements.registered, true);

  const dependencyPage = service.resolveDependencies([{ logicalId: rootPackage.logicalId, contentId: rootPackage.contentId }], undefined, 0, 0, 1200);
  assert.equal(dependencyPage.complete, false);
  quarantineSkill(imported[1]!.id, home); // A registry publication invalidates the old dependency cursor.
  assert.throws(() => service.resolveDependencies([], dependencyPage.continuationId, dependencyPage.nextPackageOffset ?? 0, dependencyPage.nextEdgeOffset ?? 0, 1200), { code: 'STALE_PLAN' });
});

test('package ingestion rejects oversized resources with an explicit exclusion reason', () => {
  const root = temp();
  const dir = createSkill(root, 'bounded-skill', 'bounded-skill', 'A bounded ingestion fixture.');
  writeFileSync(join(dir, 'large.txt'), Buffer.alloc(2 * 1024 * 1024 + 1, 65));
  const scan = scanSkills(root, [{ path: root, harness: 'fixture' }]);
  assert.equal(scan.skills[0]?.valid, false);
  assert.match(scan.skills[0]?.errors.join(' ') ?? '', /file or total byte limit exceeded|ingestion limit/);
});

test('legitimate catalogue reads above the aggregate scan budget remain complete', () => {
  const root = temp();
  for (let index = 0; index < 34; index++) {
    const dir = createSkill(root, `large-${index}`, `large-${index}`, 'A bounded large-catalogue fixture.');
    mkdirSync(join(dir, 'references'));
    writeFileSync(join(dir, 'references', 'large.txt'), 'x'.repeat(2 * 1024 * 1024));
  }
  const scan = scanSkills(root, [{ path: root, harness: 'fixture' }]);
  assert.equal(scan.complete, true);
  assert.equal(scan.skills.length, 34);
  assert.equal(scan.invalid, 0);
});

test('aggregate scan limits report incomplete discovery separately from invalid packages', () => {
  const root = temp();
  createSkill(root, 'limited-scan', 'limited-scan', 'A discovery limit fixture.');
  const limits = PACKAGE_LIMITS as { aggregateScanBytes: number };
  const original = limits.aggregateScanBytes;
  try {
    limits.aggregateScanBytes = 1;
    const scan = scanSkills(root, [{ path: root, harness: 'fixture' }]);
    assert.equal(scan.complete, false);
    assert.equal(scan.invalid, 0);
    assert.ok(scan.incompleteReasons.length > 0);
  } finally { limits.aggregateScanBytes = original; }
});

test('new package identity binds executable mode and keeps its read permission separate', () => {
  const root = temp();
  const dir = createSkill(root, 'mode-bound-skill', 'mode-bound-skill', 'A mode-bound package.', { 'references/run.txt': 'read as inert text', 'scripts/native.cmd': '@rem inert fixture; never execute' });
  chmodSync(join(dir, 'references/run.txt'), 0o700);
  const home = join(temp(), 'mode-bound-home');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  assert.equal(skill.packageFormatVersion, 2);
  const windows=process.platform==='win32';
  const nativeMode=statSync(join(dir,'references/run.txt')).mode & 0o111;
  assert.equal(Boolean(nativeMode),!windows,'actual filesystem executable mode must match platform contract');
  assert.equal(skill.files.find(file => file.path === 'references/run.txt')?.classification, windows?'text-reference':'executable');
  assert.equal(skill.files.find(file => file.path === 'scripts/native.cmd')?.classification, 'executable');
  trustSkill(skill.id, home);
  setSkillPermission(skill.id, 'supportingResources', true, home);
  assert.deepEqual(loadTrustedSkill(skill.id, home).resourcePaths, windows?['references/run.txt']:[]);
  setSkillPermission(skill.id, 'executableResources', true, home);
  assert.deepEqual(loadTrustedSkill(skill.id, home).resourcePaths, ['references/run.txt','scripts/native.cmd']);
  if(windows)writeFileSync(join(home,'library',skill.id,skill.name,'scripts/native.cmd'),'changed native executable bytes');
  else chmodSync(join(home, 'library', skill.id, skill.name, 'references/run.txt'), 0o600);
  assert.throws(() => getSkill(skill.id, home), /integrity check failed/);
});

test('format 2 classifies package files and withholds binary and unknown resources', () => {
  const root = temp();
  const dir = createSkill(root, 'classified-skill', 'classified-skill', 'A classified package.', { 'references/guide.md': '# Guide', 'templates/mail.j2': 'Hello {{ name }}', 'payload.custom': 'unsupported format' });
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'assets/icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
  const home = join(temp(), 'classification-home');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  const classes = new Map(skill.files.map(file => [file.path, file.classification]));
  assert.equal(classes.get('SKILL.md'), 'instructions');
  assert.equal(classes.get('references/guide.md'), 'documentation');
  assert.equal(classes.get('templates/mail.j2'), 'template');
  assert.equal(classes.get('assets/icon.png'), 'binary');
  assert.equal(classes.get('payload.custom'), 'unknown');
  trustSkill(skill.id, home);
  setSkillPermission(skill.id, 'supportingResources', true, home);
  assert.deepEqual(loadTrustedSkill(skill.id, home).resourcePaths, ['references/guide.md', 'templates/mail.j2']);
  assert.throws(() => readTrustedSkillResource(skill.id, 'assets/icon.png', home), /not approved/);
  assert.throws(() => readTrustedSkillResource(skill.id, 'payload.custom', home), /not approved/);
});
