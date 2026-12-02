import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
import { approveSkill, getSkill, importSkills, parseManifest, quarantineSkill, scanSkills, setPreferredPack, setPreferredSkill, setSkillPermission, skillDependencies, trustSkill, trustedSkill } from './skills.js';
import { readRegistry, searchIndex, searchTrustedSkills, recentHookActivity, lastHookActivityForSession, rebuildIndex, registryRevision, skillPermissions, writeRegistry } from './store.js';
import { resolveSkills } from './resolver.js';
import { approveReviewGroup, applyRuntimeTrustPlan, restoreRuntimeTrustPlan, reviewReport } from './review.js';
import { codexConsolidationPlan, codexHome, codexPromptHookConnected, HOOK_CONTEXT_BUDGET, isSubstantialPrompt, resolvePromptContext, runPromptHook } from './harness.js';
import { connectCodex, disconnectCodex, codexGatewayConnected } from './harness.js';
import { mergePortablePackages, porcelainPaths, pushDestinationsMatch, registerPortablePackage, restorePortablePackage, unpublishedCommitCount } from './remote.js';
import { codexSandboxOptions, DynamicToolBudget, permittedResourcePaths } from './codex.js';

const temporaryDirectories: string[] = [];
const temp = (): string => {
  const path = mkdtempSync(join(tmpdir(), 'skill-manager-test-'));
  temporaryDirectories.push(path);
  return path;
};
afterEach(() => { for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true }); });

function createSkill(root: string, directory: string, name: string, description: string, extra: Record<string, string> = {}): string {
  const target = join(root, directory);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${description}\n`);
  for (const [path, content] of Object.entries(extra)) {
    mkdirSync(dirname(join(target, path)), { recursive: true });
    writeFileSync(join(target, path), content);
  }
  return target;
}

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
  assert.equal(one.split('/').at(-1), two.split('/').at(-1));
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
  const home = join(temp(), 'data');
  const result = importSkills(scan, home);
  assert.equal(result.imported, 1);
  assert.throws(() => getSkill('../../outside', home), /Invalid skill id/);
});

test('marks skills from project Git repositories for review before sync', () => {
  const project = temp();
  mkdirSync(join(project, '.git'));
  const root = join(project, '.agents', 'skills');
  createSkill(root, 'project-only', 'project-only', 'Instructions for this project.');
  const scan = scanSkills(project, [{ path: root, harness: 'project' }]);
  assert.ok(scan.skills[0]?.reviewReasons.includes('Project-specific source location.'));
});

test('CLI JSON output stays machine-readable', () => {
  const home = join(temp(), 'data');
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'init', '--json'], { encoding: 'utf8', env: { ...process.env, SKILL_MANAGER_HOME: home } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { initialized: true, dataHome: home });
  const error = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'unknown', '--json'], { encoding: 'utf8', env: { ...process.env, SKILL_MANAGER_HOME: home } });
  assert.equal(error.status, 1);
  assert.deepEqual(JSON.parse(error.stderr), { error: 'Unknown command: unknown' });
});

test('CLI get refuses untrusted instructions while inspect remains administrative', () => {
  const root = temp();
  createSkill(root, 'untrusted-notes', 'untrusted-notes', 'Notes for an untrusted package.', { 'references/notes.md': 'Supporting notes.', 'scripts/run.sh': '#!/bin/sh\ntrue\n' });
  const home = join(temp(), 'data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  const env = { ...process.env, SKILL_MANAGER_HOME: home };
  const get = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'get', skill.id, '--json'], { encoding: 'utf8', env });
  assert.equal(get.status, 1);
  assert.match(JSON.parse(get.stderr).error, /not trusted for runtime use/);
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
});

test('Codex workspace-write mode keeps on-request approvals and read-only remains the default', () => {
  assert.deepEqual(codexSandboxOptions(), { sandboxMode: 'read-only', approvalPolicy: 'never' });
  assert.deepEqual(codexSandboxOptions('workspace-write'), { sandboxMode: 'workspace-write', approvalPolicy: 'on-request' });
  assert.throws(() => codexSandboxOptions('danger-full-access'), /read-only or workspace-write/);
});

test('dynamic skill tool outputs share one per-turn call and context budget', () => {
  const budget = new DynamicToolBudget(2, 2, 1);
  budget.beginCall(); budget.consume('abcd');
  assert.throws(() => budget.consume('x'), /context budget reached/);
  budget.beginCall();
  assert.throws(() => budget.beginCall(), /tool call limit reached/);
});

test('MCP stdio tools use runtime trust and keep supporting-resource access separate', () => {
  const root = temp();
  createSkill(root, 'mcp-skill', 'mcp-skill', 'A local MCP test capability.', { 'references/guide.md': 'Approved resource text.' });
  const home = join(temp(), 'mcp-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  const messages: Record<string, unknown>[] = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'skill_load', arguments: { id: skill.id } } },
  ];
  const run = (input: Record<string, unknown>[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve'], { encoding: 'utf8', input: `${input.map(message => JSON.stringify(message)).join('\n')}\n`, env: { ...process.env, SKILL_MANAGER_HOME: home } });
  const untrusted = run(messages);
  assert.equal(untrusted.status, 0, untrusted.stderr);
  const firstReplies = untrusted.stdout.trim().split('\n').map(line => JSON.parse(line) as { id: number; result?: { tools?: { name: string }[]; isError?: boolean } });
  assert.ok(firstReplies.find(reply => reply.id === 2)?.result?.tools?.some(tool => tool.name === 'skill_read_resource'));
  assert.equal(firstReplies.find(reply => reply.id === 3)?.result?.isError, true);
  trustSkill(skill.id, home);
  const trusted = run([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'skill_load', arguments: { id: skill.id } } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'skill_read_resource', arguments: { id: skill.id, path: 'references/guide.md' } } }
  ]);
  assert.equal(trusted.status, 0, trusted.stderr);
  const secondReplies = trusted.stdout.trim().split('\n').map(line => JSON.parse(line) as { id: number; result?: { content?: { text?: string }[]; isError?: boolean } });
  assert.match(secondReplies.find(reply => reply.id === 4)?.result?.content?.[0]?.text ?? '', /local MCP test capability/);
  assert.equal(secondReplies.find(reply => reply.id === 5)?.result?.isError, true);
  const traversal = run([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'skill_read_resource', arguments: { id: skill.id, path: '../../not-declared.py' } } }
  ]);
  const traversalReply = JSON.parse(traversal.stdout.trim().split('\n').at(-1)!) as { result?: { content?: { text?: string }[]; isError?: boolean } };
  assert.equal(traversalReply.result?.isError, true);
  assert.match(traversalReply.result?.content?.[0]?.text ?? '', /Resource path is not declared/);
  const modernMeta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
  const modern = run([
    { jsonrpc: '2.0', id: 6, method: 'server/discover', params: { _meta: modernMeta } },
    { jsonrpc: '2.0', id: 7, method: 'tools/list', params: { _meta: modernMeta } }
  ]);
  assert.equal(modern.status, 0, modern.stderr);
  const modernReplies = modern.stdout.trim().split('\n').map(line => JSON.parse(line) as { id: number; result?: { supportedVersions?: string[]; tools?: { name: string }[]; resultType?: string } });
  assert.ok(modernReplies.find(reply => reply.id === 6)?.result?.supportedVersions?.includes('2026-07-28'));
  assert.equal(modernReplies.find(reply => reply.id === 7)?.result?.resultType, 'complete');
});

test('MCP caps instruction and resource output to a bounded per-call context size', () => {
  const root = temp();
  createSkill(root, 'oversized', 'oversized', 'A large capability.', { 'references/large.md': 'y'.repeat(24_001) });
  const manifest = join(root, 'oversized', 'SKILL.md');
  writeFileSync(manifest, `${readFileSync(manifest, 'utf8')}\n${'x'.repeat(24_001)}`);
  const home = join(temp(), 'mcp-budget-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  setSkillPermission(skill.id, 'supportingResources', true, home);
  const input = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'skill_load', arguments: { id: skill.id } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'skill_read_resource', arguments: { id: skill.id, path: 'references/large.md' } } }
  ].map(message => JSON.stringify(message)).join('\n');
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve'], { encoding: 'utf8', input: `${input}\n`, env: { ...process.env, SKILL_MANAGER_HOME: home } });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line) as { id: number; result?: { isError?: boolean; content?: { text?: string }[] } });
  for (const id of [2, 3]) {
    const reply = replies.find(item => item.id === id)?.result;
    assert.equal(reply?.isError, true);
    assert.match(reply?.content?.[0]?.text ?? '', /6000-token per-call context budget/);
  }
});

test('MCP applies one cumulative output budget per stdio session and honors cancellation', () => {
  const root = temp();
  createSkill(root, 'mcp-session-budget', 'mcp-session-budget', 'A session budget fixture.');
  const manifest = join(root, 'mcp-session-budget', 'SKILL.md');
  writeFileSync(manifest, `${readFileSync(manifest, 'utf8')}\n${'b'.repeat(16_000)}`);
  const home = join(temp(), 'mcp-session-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve'], {
    encoding: 'utf8',
    input: [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'skill_load', arguments: { id: skill.id } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'skill_load', arguments: { id: skill.id } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'skill_search', arguments: { query: 'session budget fixture' } } },
      { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 4, reason: 'test cancellation' } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'skill_search', arguments: { query: 'session budget fixture' } } }
    ].map(message => JSON.stringify(message)).join('\n') + '\n',
    env: { ...process.env, SKILL_MANAGER_HOME: home }
  });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line) as { id: number; result?: { isError?: boolean; content?: { text?: string }[] } });
  assert.equal([2, 3].filter(id => !replies.find(reply => reply.id === id)?.result?.isError).length, 1);
  assert.equal([2, 3].filter(id => replies.find(reply => reply.id === id)?.result?.isError).length, 1);
  assert.equal(replies.filter(reply => reply.id === 4).length, 1);
});

test('MCP rejects duplicate request IDs and caps concurrent workers', () => {
  const root = temp();
  createSkill(root, 'mcp-concurrency', 'mcp-concurrency', 'Bound concurrent MCP request work.');
  const home = join(temp(), 'mcp-concurrency-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  const calls = [10, 10, ...Array.from({ length: 12 }, (_, index) => 11 + index)].map(id => ({
    jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'skill_load', arguments: { id: skill.id } }
  }));
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve'], {
    encoding: 'utf8',
    input: [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, { jsonrpc: '2.0', method: 'notifications/initialized' }, ...calls].map(message => JSON.stringify(message)).join('\n') + '\n',
    env: { ...process.env, SKILL_MANAGER_HOME: home }
  });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line) as { error?: { message: string } });
  assert.ok(replies.some(reply => reply.error?.message === 'Duplicate in-flight request ID.'));
  assert.ok(replies.some(reply => reply.error?.message === 'Too many concurrent tool calls.'));
});

test('runtime trust is separate from sync approval and package integrity is checked on every load', () => {
  const root = temp();
  const source = createSkill(root, 'secure-workflow', 'secure-workflow', 'Security workflow instructions.');
  const home = join(temp(), 'data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  assert.equal(skill.runtimeTrust, 'untrusted');
  assert.throws(() => trustedSkill(skill.id, home), /not trusted/);
  trustSkill(skill.id, home);
  assert.equal(trustedSkill(skill.id, home).skill.id, skill.id);
  writeFileSync(join(home, 'library', skill.id, skill.name, 'SKILL.md'), 'tampered');
  assert.throws(() => getSkill(skill.id, home), /integrity check failed/);
  assert.ok(source.endsWith('secure-workflow'));
});

test('indexed skill search filters exact runtime trust and revocations', () => {
  const root = temp();
  createSkill(root, 'trusted-search-target', 'trusted-search-target', 'Searchable bounded trust metadata.');
  createSkill(root, 'revoked-search-target', 'revoked-search-target', 'Searchable bounded trust metadata.');
  const home = join(temp(), 'indexed-trust-search-data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'Codex' }]), home).skills;
  for (const skill of skills) trustSkill(skill.id, home);
  assert.equal(searchIndex('searchable bounded trust metadata', 10, home, true).length, 2);
  setSkillPermission(skills.find(skill => skill.name === 'revoked-search-target')!.id, 'instructionLoading', false, home);
  assert.deepEqual(searchIndex('searchable bounded trust metadata', 10, home, true).map(hit => hit.name), ['trusted-search-target']);
});

test('indexed resolver honors stale permission hashes and same-count registry replacements', () => {
  const root = temp();
  createSkill(root, 'kept-search-record', 'kept-search-record', 'Kept registry search phrase.');
  createSkill(root, 'removed-search-record', 'removed-search-record', 'Removed registry search phrase.');
  createSkill(root, 'replacement-search-record', 'replacement-search-record', 'Replacement registry search phrase.');
  const home = join(temp(), 'indexed-revocation-data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  for (const skill of skills) trustSkill(skill.id, home);

  const replacement = skills.find(skill => skill.name === 'replacement-search-record')!;
  const registry = readRegistry(home);
  registry.skills = registry.skills.filter(skill => skill.name !== 'removed-search-record');
  const kept = registry.skills.find(skill => skill.name === 'kept-search-record')!;
  registry.trustPolicy!.skills[kept.id] = {
    sha256: 'f'.repeat(64),
    permissions: { instructionLoading: true, supportingResources: true, executableResources: true, privateGithubBackup: true }
  };

  const db = new DatabaseSync(join(home, 'index.sqlite'));
  try {
    db.prepare('DELETE FROM skill_search WHERE id = ?').run(replacement.id);
    db.prepare('DELETE FROM skills WHERE id = ?').run(replacement.id);
    db.prepare("UPDATE index_state SET value = '2' WHERE key = 'registry_count'").run();
  } finally { db.close(); }

  writeRegistry(registry, home);
  assert.deepEqual(searchTrustedSkills('replacement', 10, home).map(hit => hit.id), [replacement.id]);
  assert.deepEqual(searchTrustedSkills('removed-search-record', 10, home), []);
  assert.ok(!resolveSkills('Use kept-search-record for the kept registry search phrase.', { home }).skills.some(skill => skill.id === kept.id));
  rebuildIndex(home);
  assert.deepEqual(searchTrustedSkills('removed-search-record', 10, home), []);
});

test('stale registry snapshots cannot overwrite a later instruction revocation', () => {
  const root = temp();
  createSkill(root, 'concurrent-revocation', 'concurrent-revocation', 'Preserve current trust decisions on concurrent updates.');
  const home = join(temp(), 'concurrent-revocation-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  const revision = registryRevision(home);
  const stale = readRegistry(home);
  setSkillPermission(skill.id, 'instructionLoading', false, home);
  assert.throws(() => writeRegistry(stale, home, revision), /Registry changed/);
  assert.equal(skillPermissions(readRegistry(home).skills[0]!, home).instructionLoading, false);
  assert.deepEqual(searchTrustedSkills('concurrent revocation', 10, home), []);
});

test('trusted search stays bounded against a 10,000-entry indexed catalogue', () => {
  const root = temp();
  createSkill(root, 'catalogue-seed', 'catalogue-seed', 'Searchable capability for a synthetic catalogue scale check.');
  const home = join(temp(), 'large-catalogue-data');
  const seed = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(seed.id, home);
  const db = new DatabaseSync(join(home, 'index.sqlite'));
  try {
    db.exec('BEGIN IMMEDIATE');
    const skillRow = db.prepare('INSERT INTO skills (id, name, description, body, sha256, record_json, runtime_trusted, instruction_loading, preferred) VALUES (?, ?, ?, ?, ?, ?, 1, 1, 0)');
    const searchRow = db.prepare('INSERT INTO skill_search (id, name, description, body) VALUES (?, ?, ?, ?)');
    for (let index = 0; index < 10_000; index++) {
      const id = `synthetic-${index.toString().padStart(5, '0')}--${index.toString(16).padStart(16, '0')}`;
      const skill = { ...seed, id, name: `synthetic-${index}`, description: 'Bounded catalogue search regression fixture.' };
      skillRow.run(id, skill.name, skill.description, 'Bounded catalogue search regression fixture.', seed.sha256, JSON.stringify(skill));
      searchRow.run(id, skill.name, skill.description, 'Bounded catalogue search regression fixture.');
    }
    db.prepare("UPDATE index_state SET value = '10001' WHERE key = 'registry_count'").run();
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  } finally { db.close(); }
  assert.equal(searchTrustedSkills('bounded catalogue search regression', 25, home).length, 25);
});

test('resolver ranks exact task matches, excludes untrusted skills, and respects token budgets', () => {
  const root = temp();
  createSkill(root, 'python-security', 'python-security', 'Review Python code for security flaws.');
  createSkill(root, 'rust-security', 'rust-security', 'Review Rust code for security flaws.');
  const home = join(temp(), 'data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'Codex' }]), home).skills;
  trustSkill(skills.find(skill => skill.name === 'python-security')!.id, home);
  const result = resolveSkills('Use python-security to inspect Python security issues', { home, budget: 6000 });
  assert.equal(result.skills[0]?.name, 'python-security');
  assert.deepEqual(resolveSkills('Use python-security to inspect Python security issues', { home, budget: 1 }).skills, []);
  assert.ok(result.skills.every(skill => skill.name !== 'rust-security'));
});

test('resolver never selects unrelated same-harness skills for provenance alone', () => {
  const root = temp();
  createSkill(root, 'spectral-indexing', 'spectral-indexing', 'Analyze high energy spectral datasets.');
  const home = join(temp(), 'data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'Codex' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  assert.deepEqual(resolveSkills('Paint a watercolor seascape in indigo.', { home, harness: 'codex' }).skills, []);
});

test('resolver ignores common prompt filler and generic action words', () => {
  const root = temp();
  createSkill(root, 'code-review', 'code-review', 'Review TypeScript and code for edge cases, bugs, and small fixes.');
  createSkill(root, 'security-review', 'security-review', 'Threat model workflows and identify defensive security checks.');
  createSkill(root, 'test-design', 'test-design', 'Design boundary and regression tests for software behavior.');
  const home = join(temp(), 'data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  skills.forEach(skill => trustSkill(skill.id, home));
  const result = resolveSkills('Review this TypeScript function for edge cases and suggest the smallest fix.', { home });
  assert.deepEqual(result.skills.map(skill => skill.name), ['code-review']);
});

test('resolver selects the matching domain fixture without indexed single-word spillover', () => {
  const root = temp();
  const skills: [string, string][] = [
    ['code-review', 'Review TypeScript code for edge cases, bugs, and correctness.'],
    ['accessibility-design', 'Design accessible user interfaces with keyboard navigation and screen readers.'],
    ['research-planning', 'Plan research briefs comparing primary sources, evidence, and citations.'],
    ['security-review', 'Threat model password reset workflows, abuse cases, and defensive checks.'],
    ['technical-writing', 'Write technical documentation, README outlines, and migration checklists.'],
    ['test-design', 'Design boundary and regression tests for software behavior and command-line arguments.'],
    ['database-search', 'Explain SQLite FTS5 full-text search and local indexing tradeoffs.'],
    ['refactoring', 'Refactor parsers; separate validation from writes and reduce coupling.']
  ];
  for (const [name, description] of skills) createSkill(root, name, name, description);
  const home = join(temp(), 'data');
  importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills.forEach(skill => trustSkill(skill.id, home));
  const prompts: [string, string][] = [
    ['Review this TypeScript function for edge cases and suggest a fix.', 'code-review'],
    ['Draft an accessible settings checklist with keyboard navigation and screen readers.', 'accessibility-design'],
    ['Plan research using primary sources, evidence comparison, and citations.', 'research-planning'],
    ['Create a threat model for a password reset flow and list defensive checks.', 'security-review'],
    ['Write a README outline for a command-line tool.', 'technical-writing'],
    ['Design boundary tests for command-line arguments.', 'test-design'],
    ['Explain SQLite FTS5 tradeoffs for local search.', 'database-search'],
    ['Plan a refactor for a parser that validates paths before writing records.', 'refactoring']
  ];
  for (const [prompt, expected] of prompts) assert.deepEqual(resolveSkills(prompt, { home }).skills.map(skill => skill.name), [expected]);
  assert.deepEqual(resolveSkills('Tell me one brief, family-friendly joke.', { home }).skills, []);
});

test('resolver maps accessibility language and downranks explicitly negated domains', () => {
  const root = temp();
  createSkill(root, 'accessibility', 'accessibility', 'Design inclusive UI with WCAG keyboard and screen reader support.');
  createSkill(root, 'research', 'research', 'Conduct research and synthesize source findings.');
  createSkill(root, 'frontend-design', 'frontend-design', 'Build polished responsive websites with clear visual hierarchy.');
  const home = join(temp(), 'semantic-data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  skills.forEach(skill => trustSkill(skill.id, home));
  const task = 'Design an accessible settings panel with keyboard navigation and screen reader support; do not use research methods.';
  const result = resolveSkills(task, { home });
  assert.equal(result.skills[0]?.name, 'accessibility');
  assert.equal(result.skills.some(skill => skill.name === 'research'), false);
  assert.equal(resolveSkills('Create a polished responsive landing page with strong visual hierarchy.', { home }).skills[0]?.name, 'frontend-design');
});

test('preferred skills and packs bias only relevant trusted matches', () => {
  const root = temp();
  createSkill(root, 'api-design', 'api-design', 'Design API schemas, pagination, status codes, and versioning.');
  createSkill(root, 'python-testing', 'python-testing', 'Test Python applications with pytest fixtures.');
  const home = join(temp(), 'preferences-data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  skills.forEach(skill => trustSkill(skill.id, home));
  const api = skills.find(skill => skill.name === 'api-design')!;
  const python = skills.find(skill => skill.name === 'python-testing')!;
  setPreferredSkill(api.id, true, home);
  setPreferredPack('api-work', [api.id], home);
  const result = resolveSkills('Design a versioned API with pagination.', { home });
  assert.equal(result.skills[0]?.id, api.id);
  assert.ok(result.skills[0]?.reasons.includes('Preferred skill or pack member.'));
  assert.equal(result.skills.some(skill => skill.id === python.id), false);
});

test('resolver loads declared dependencies, detects cycles, and deduplicates same-name variants', () => {
  const root = temp();
  const parent = createSkill(root, 'workflow-amber', 'workflow-amber', 'Perform amber workflow tasks.');
  const dependency = createSkill(root, 'reference-notes', 'reference-notes', 'Reference notes for workflow.');
  writeFileSync(join(parent, 'SKILL.md'), '---\nname: workflow-amber\ndescription: Perform amber workflow tasks.\ndependencies:\n  - reference-notes\n---\n\n# Amber workflow\n');
  const other = createSkill(root, 'alternate/workflow-amber', 'workflow-amber', 'Perform cobalt workflow tasks.');
  const home = join(temp(), 'data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  skills.forEach(skill => trustSkill(skill.id, home));
  const resolved = resolveSkills('amber workflow tasks', { home });
  assert.equal(resolved.skills[0]?.name, 'reference-notes');
  assert.equal(resolved.skills.length, 2);
  assert.ok(resolved.skills.some(skill => skill.name === 'workflow-amber'));
  const oldNote = skills.find(skill => skill.name === 'reference-notes')!;
  quarantineSkill(oldNote.id, home);
  writeFileSync(join(dependency, 'SKILL.md'), `---\nname: reference-notes\ndescription: Reference notes for workflow.\ndependencies:\n  - ${skills.find(skill => skill.sources.some(source => source.path === parent))!.id}\n---\n\n# Reference notes\n`);
  const changed = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  const cycleSkill = changed.find(skill => skill.name === 'reference-notes' && skill.id !== oldNote.id)!;
  trustSkill(cycleSkill.id, home);
  const cycle = resolveSkills('amber workflow tasks', { home });
  assert.deepEqual(cycle.skills, []);
  assert.ok(other.endsWith('workflow-amber'));
});

test('named dependencies use the best same-name variant and never add a duplicate variant', () => {
  const root = temp();
  createSkill(root, 'amber-workflow', 'amber-workflow', 'Run amber orchestration workflows.');
  const parent = join(root, 'amber-workflow');
  writeFileSync(join(parent, 'SKILL.md'), '---\nname: amber-workflow\ndescription: Run amber orchestration workflows.\ndependencies:\n  - notes\n---\n\n# Amber workflow\n');
  createSkill(root, 'notes-a/notes', 'notes', 'General reference notes for unrelated topics.');
  createSkill(root, 'notes-z/notes', 'notes', 'Amber workflow reference notes for deployment procedures.');
  const home = join(temp(), 'data');
  const imported = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  imported.forEach(skill => trustSkill(skill.id, home));
  const parentRecord = imported.find(skill => skill.name === 'amber-workflow')!;
  assert.deepEqual(skillDependencies(parentRecord.id, home), ['notes']);
  assert.ok(resolveSkills('amber-workflow', { home }).skills.length > 0);
  const preferred = imported.find(skill => skill.description.includes('Amber workflow reference'))!;
  const resolved = resolveSkills('Run the amber workflow using reference notes for deployment.', { home });
  assert.ok(resolved.skills.length > 0, JSON.stringify(resolved));
  assert.equal(resolved.skills.filter(skill => skill.name === 'notes').length, 1);
  assert.ok(resolved.skills.some(skill => skill.id === preferred.id));
  assert.ok(resolved.skills.find(skill => skill.name === 'amber-workflow')?.dependencies.includes(preferred.id));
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
  assert.equal(migrated.version, 3);
  assert.equal(migrated.skills[0]?.runtimeTrust, 'untrusted');
  assert.equal(migrated.skills[0]?.syncApprovalHash, imported.sha256);
  assert.equal(JSON.parse(readFileSync(join(home, 'registry.json'), 'utf8')).version, 3);
});

test('static review groups recommend but do not approve, and group approval is content-hash bound', () => {
  const root = temp();
  createSkill(root, 'review-target', 'review-target', 'Review a task.');
  const home = join(temp(), 'data');
  const item = importSkills(scanSkills(root, [{ path: root, harness: 'Codex / shared Agent Skills' }]), home).skills[0]!;
  const report = reviewReport(home);
  const group = report.groups.find(row => row.skills.some(skill => skill.id === item.id))!;
  assert.equal(group.runtimeTrusted, 0);
  approveReviewGroup(group.id, 'runtime', home);
  assert.equal(reviewReport(home).groups.find(row => row.id === group.id)?.runtimeTrusted, 1);
  const registry = readRegistry(home);
  assert.equal(registry.skills[0]?.syncApprovalHash, undefined);
  const unknown = join(temp(), 'unknown');
  createSkill(unknown, 'unknown-source', 'unknown-source', 'An unknown-source package.');
  const unknownSkill = importSkills(scanSkills(unknown, [{ path: unknown, harness: 'fixture' }]), home).skills.at(-1)!;
  const unknownGroup = reviewReport(home).groups.find(row => row.skills.some(skill => skill.id === unknownSkill.id))!;
  assert.throws(() => approveReviewGroup(unknownGroup.id, 'runtime', home), /not eligible for batch runtime trust/);
});

test('Codex consolidation proposes only verified user copies and preserves plugin and project skills', () => {
  const root = temp();
  const source = createSkill(root, 'managed-copy', 'managed-copy', 'Managed package.');
  const home = join(temp(), 'data');
  const imported = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  const native = [
    { name: 'managed-copy', path: join(source, 'SKILL.md'), scope: 'user', enabled: true },
    { name: 'skill-manager', path: '/home/user/.agents/skills/skill-manager/SKILL.md', scope: 'user', enabled: true },
    { name: 'plugin-skill', path: '/plugins/cache/plugin/SKILL.md', scope: 'user', enabled: true, pluginId: 'plugin' },
    { name: 'project-skill', path: '/project/.agents/skills/project-skill/SKILL.md', scope: 'project', enabled: true }
  ];
  assert.equal(codexConsolidationPlan(native, '/project', home)[0]?.reason, 'Matching central package is not runtime-trusted.');
  trustSkill(imported.id, home);
  let plan = codexConsolidationPlan(native, '/project', home);
  assert.equal(plan[0]?.action, 'disable');
  assert.equal(plan[1]?.reason, 'The Skill-Manager gateway is always kept.');
  assert.equal(plan[2]?.action, 'keep');
  assert.equal(plan[3]?.action, 'keep');
  writeFileSync(join(source, 'SKILL.md'), '---\nname: managed-copy\ndescription: Changed native copy.\n---\n');
  plan = codexConsolidationPlan(native, '/project', home);
  assert.equal(plan[0]?.action, 'keep');
  assert.match(plan[0]?.reason ?? '', /does not exactly match/);
});

test('resolver caps selection at five and skips the Skill-Manager gateway package', () => {
  const root = temp();
  for (let index = 0; index < 7; index++) createSkill(root, `workflow-${index}`, `workflow-${index}`, 'Resolve a workflow task.');
  createSkill(root, 'skill-manager', 'skill-manager', 'The Skill-Manager gateway.');
  const home = join(temp(), 'data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  skills.forEach(skill => trustSkill(skill.id, home));
  const result = resolveSkills('workflow task', { home, maxCandidates: 99 });
  assert.equal(skills.some(skill => skill.name === 'skill-manager'), false);
  assert.equal(result.skills.length, 5);
});

test('dependency and parent selection rolls back when their combined context exceeds budget', () => {
  const root = temp();
  const parent = createSkill(root, 'large-workflow', 'large-workflow', 'Run violet workflow tasks.');
  const dependency = createSkill(root, 'small-reference', 'small-reference', 'Reference material.', { 'references/guide.md': 'x'.repeat(800) });
  writeFileSync(join(parent, 'SKILL.md'), `---\nname: large-workflow\ndescription: Run violet workflow tasks.\ndependencies:\n  - small-reference\n---\n\n${'instructions '.repeat(500)}`);
  const home = join(temp(), 'data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  skills.forEach(skill => trustSkill(skill.id, home));
  const result = resolveSkills('violet workflow tasks', { home, budget: 100 });
  assert.deepEqual(result.skills, []);
  assert.equal(result.estimatedTokens, 0);
  assert.ok(dependency.endsWith('small-reference'));
});

test('dependency closures cannot exceed the candidate limit', () => {
  const root = temp();
  const skills = [] as string[];
  for (let index = 0; index < 6; index++) {
    const directory = `chain-${index}`;
    const name = `chain-${index}`;
    const description = index === 0 ? 'Run a violet deployment workflow.' : `Reference fragment ${index}.`;
    const skillPath = createSkill(root, directory, name, description);
    skills.push(skillPath);
    if (index < 5) writeFileSync(join(skillPath, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\ndependencies:\n  - chain-${index + 1}\n---\n\n# ${name}\n`);
  }
  const home = join(temp(), 'data');
  const imported = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  imported.forEach(skill => trustSkill(skill.id, home));
  assert.deepEqual(resolveSkills('violet deployment workflow', { home, maxCandidates: 1 }).skills, []);
  assert.deepEqual(resolveSkills('violet deployment workflow', { home, maxCandidates: 5 }).skills, []);
  assert.equal(skills.length, 6);
});

test('gateway installation is idempotent and disconnect removes only its managed block', () => {
  const path = join(temp(), '.codex', 'AGENTS.md');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'Personal Codex instructions.\n');
  const hooksPath = join(dirname(path), 'hooks.json');
  writeFileSync(hooksPath, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'personal-hook' }] }], UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'personal-prompt-hook' }] }] } }));
  connectCodex(path); connectCodex(path);
  assert.equal(codexGatewayConnected(path), true);
  assert.equal(codexPromptHookConnected(hooksPath), true);
  assert.equal((readFileSync(path, 'utf8').match(/skill-manager:begin/g) ?? []).length, 1);
  assert.equal(JSON.parse(readFileSync(hooksPath, 'utf8')).hooks.UserPromptSubmit.length, 2);
  assert.ok(JSON.parse(readFileSync(hooksPath, 'utf8')).hooks.UserPromptSubmit[0].hooks.some((hook: { command: string }) => hook.command === 'personal-prompt-hook'));
  disconnectCodex(path);
  assert.equal(readFileSync(path, 'utf8'), 'Personal Codex instructions.\n');
  assert.deepEqual(JSON.parse(readFileSync(hooksPath, 'utf8')).hooks, { SessionStart: [{ hooks: [{ type: 'command', command: 'personal-hook' }] }], UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'personal-prompt-hook' }] }] });
  assert.equal(codexGatewayConnected(path), false);
  assert.equal(codexPromptHookConnected(hooksPath), false);
});

test('Codex home override is used for the native user configuration root', () => {
  const previous = process.env.CODEX_HOME;
  const root = temp();
  process.env.CODEX_HOME = root;
  try { assert.equal(codexHome(), root); }
  finally { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; }
});

test('prompt hook skips short conversation and returns only trusted relevant instructions', () => {
  assert.equal(isSubstantialPrompt('What is the capital of Japan?'), false);
  assert.equal(isSubstantialPrompt('Tell me a brief family-friendly joke.'), false);
  assert.equal(isSubstantialPrompt('Fix that parser bug.'), true);
  assert.equal(isSubstantialPrompt('Review '.repeat(20_001)), false);
  assert.equal(isSubstantialPrompt('Draft a concise design checklist for an accessible settings panel.'), true);
  const root = temp();
  createSkill(root, 'accessible-settings', 'accessible-settings', 'Design and test accessible settings panels with keyboard navigation.', { 'references/guide.md': 'Use these accessible settings checks.' });
  const home = join(temp(), 'data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  const packagePath = join(home, 'library', skill.id, skill.name);
  assert.equal(resolvePromptContext('Draft a checklist for accessible settings panels with keyboard navigation.', home), null);
  trustSkill(skill.id, home);
  setSkillPermission(skill.id, 'supportingResources', true, home);
  const result = resolvePromptContext('Draft a checklist for accessible settings panels with keyboard navigation.', home);
  assert.deepEqual(result?.selected, [skill.id]);
  assert.match(result?.context ?? '', /accessible settings/i);
  assert.match(result?.context ?? '', new RegExp(packagePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(result?.context ?? '', new RegExp(join(packagePath, 'references/guide.md').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(resolvePromptContext('What is the capital of Japan?', home), null);
});

test('prompt hook falls back to a discovery entry when one skill has excessive resource metadata', () => {
  const root = temp();
  const resources = Object.fromEntries(Array.from({ length: 55 }, (_, index) => [`references/${String(index).padStart(3, '0')}-${'a'.repeat(180)}.md`, 'reference']));
  createSkill(root, 'resource-heavy', 'resource-heavy', 'A workflow for resource metadata limits.', resources);
  const home = join(temp(), 'data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  setSkillPermission(skill.id, 'supportingResources', true, home);
  const result = resolvePromptContext('Use the resource-heavy workflow and inspect all of its supporting references before proceeding with the task.', home);
  assert.ok(result);
  assert.deepEqual(result.selected, [skill.id]);
  assert.deepEqual(result.delivered, [{ id: skill.id, mode: 'discovery' }]);
  assert.match(result.context, /full instructions available/);
  assert.ok(result.estimatedTokens <= HOOK_CONTEXT_BUDGET);
  assert.equal(HOOK_CONTEXT_BUDGET, 2000);
});

test('hook budget skips a dependent skill when its oversized dependency cannot be discovered', () => {
  const root = temp();
  const dependency = createSkill(root, 'huge-workflow', 'huge-workflow', 'A large dependency workflow.');
  writeFileSync(join(dependency, 'SKILL.md'), `---\nname: huge-workflow\ndescription: A large dependency workflow.\n---\n\n${'Detailed instruction. '.repeat(900)}`);
  const dependent = createSkill(root, 'compact-workflow', 'compact-workflow', 'A compact workflow with one required dependency.');
  writeFileSync(join(dependent, 'SKILL.md'), `---\nname: compact-workflow\ndescription: A compact workflow with one required dependency.\ndependencies: [huge-workflow]\n---\n\nUse the dependency first.`);
  const home = join(temp(), 'dependency-budget-data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  skills.forEach(skill => trustSkill(skill.id, home));
  const result = resolvePromptContext('Use the compact workflow for this dependency task with complete instructions and a careful review before implementation.', home);
  assert.deepEqual(result?.delivered, []);
  assert.deepEqual(result?.skipped.map(item => item.id).sort(), skills.map(skill => skill.id).sort());
  assert.match(result?.skipped.at(-1)?.reason ?? '', /required dependency|supporting-resource/);
});

test('prompt hook allows a skill to be loaded again later in the same session', () => {
  const root = temp();
  createSkill(root, 'accessible-settings', 'accessible-settings', 'Design accessible settings panels with keyboard navigation.');
  const home = join(temp(), 'data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  const prompt = 'Draft a checklist for accessible settings panels with keyboard navigation.';
  assert.deepEqual(resolvePromptContext(prompt, home, 'session-a')?.selected, [skill.id]);
  assert.deepEqual(resolvePromptContext(prompt, home, 'session-a')?.selected, [skill.id]);
  assert.deepEqual(resolvePromptContext(prompt, home, 'session-b')?.selected, [skill.id]);
  assert.deepEqual(resolvePromptContext(prompt, home)?.selected, [skill.id]);
});

test('supporting-resource access omits executable files unless separately approved', () => {
  const root = temp();
  createSkill(root, 'script-backed-workflow', 'script-backed-workflow', 'Run parser workflow checks with supporting files.', { 'references/guide.md': 'Check the parser input.', 'scripts/check.py': 'print("do not execute")' });
  const home = join(temp(), 'script-policy-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  setSkillPermission(skill.id, 'supportingResources', true, home);
  const result = resolvePromptContext('Run the parser workflow checks and inspect its supporting files in detail.', home);
  assert.ok(result);
  assert.match(result.context, /references\/guide\.md/);
  assert.doesNotMatch(result.context, /scripts\/check\.py/);
  assert.doesNotMatch(result.context, /Verified package directory/);
  assert.deepEqual(permittedResourcePaths(trustedSkill(skill.id, home), home), [join(home, 'library', skill.id, skill.name, 'references/guide.md')]);
});

test('hook telemetry stores hashes and actual delivered IDs without retaining prompt text', () => {
  const root = temp();
  createSkill(root, 'accessible-settings', 'accessible-settings', 'Design accessible settings panels with keyboard navigation.');
  const home = join(temp(), 'telemetry-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  assert.equal(lastHookActivityForSession('a'.repeat(64), home), undefined);
  const legacySession = 'a'.repeat(64);
  const legacyDb = new DatabaseSync(join(home, 'index.sqlite'));
  legacyDb.exec('CREATE TABLE hook_activity (id INTEGER PRIMARY KEY, invoked_at TEXT NOT NULL, session_hash TEXT, selected TEXT NOT NULL, delivered TEXT NOT NULL, skipped TEXT NOT NULL, estimated_tokens INTEGER NOT NULL, latency_ms REAL NOT NULL, error TEXT, fallback TEXT)');
  legacyDb.prepare('INSERT INTO hook_activity VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(1, '2026-01-01T00:00:00.000Z', legacySession, JSON.stringify([{ id: skill.id, sha256: skill.sha256 }]), JSON.stringify([skill.id]), '[]', 10, 1, null, null);
  legacyDb.close();
  assert.deepEqual(lastHookActivityForSession(legacySession, home)?.delivered, [{ id: skill.id, mode: 'instructions' }]);
  const { result, activity } = runPromptHook('Draft a checklist for accessible settings panels with keyboard navigation.', 'secret-session-id', home);
  assert.deepEqual(result?.delivered, [{ id: skill.id, mode: 'instructions' }]);
  assert.equal(activity.selected[0]?.sha256, skill.sha256);
  assert.equal(activity.sessionHash?.includes('secret-session-id'), false);
  assert.deepEqual(recentHookActivity(5, home), [activity, { invokedAt: '2026-01-01T00:00:00.000Z', sessionHash: legacySession, selected: [{ id: skill.id, sha256: skill.sha256 }], delivered: [{ id: skill.id, mode: 'instructions' }], skipped: [], estimatedTokens: 10, latencyMs: 1 }]);
  assert.equal(JSON.stringify(activity).includes('Draft a checklist'), false);
  const db = new DatabaseSync(join(home, 'hook-activity.sqlite'));
  db.prepare('UPDATE hook_activity SET delivered = ? WHERE id = (SELECT MAX(id) FROM hook_activity)').run(JSON.stringify([skill.id]));
  db.close();
  assert.deepEqual(recentHookActivity(5, home)[0]?.delivered, [{ id: skill.id, mode: 'instructions' }]);
});

test('concurrent prompt-hook processes all deliver and record telemetry safely', async () => {
  const root = temp();
  createSkill(root, 'api-design', 'api-design', 'Design API schemas, pagination, and versioning.');
  const home = join(temp(), 'parallel-hook-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  const prompt = JSON.stringify({ prompt: 'Design an API schema with pagination, response codes, and stable versioning.', session_id: 'parallel-session' });
  const outputs = await Promise.all(Array.from({ length: 4 }, () => new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'hook', 'prompt'], { env: { ...process.env, SKILL_MANAGER_HOME: home } });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve(stdout) : reject(new Error(stderr)));
    child.stdin.end(prompt);
  })));
  const activity = recentHookActivity(20, home);
  assert.equal(outputs.filter(value => value.includes('## api-design')).length, 4, JSON.stringify(activity));
  assert.equal(activity.length, 4, JSON.stringify(activity));
});

test('short follow-ups reload the most recently delivered trusted skill for that session', () => {
  const root = temp();
  createSkill(root, 'python-testing', 'python-testing', 'Use pytest fixtures and mocks to test Python code.');
  const home = join(temp(), 'followup-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  const first = runPromptHook('Add pytest coverage for parser edge cases using fixtures and parametrized tests.', 'followup-session', home);
  assert.deepEqual(first.result?.delivered.map(item => item.id), [skill.id]);
  const followup = runPromptHook('Continue', 'followup-session', home);
  assert.deepEqual(followup.result?.delivered.map(item => item.id), [skill.id]);
  assert.match(followup.result?.context ?? '', /full instructions available|# python-testing/);
});

test('local permissions are independent, hash-bound, and revocable', () => {
  const root = temp();
  createSkill(root, 'permission-check', 'permission-check', 'Check package trust policy.', { 'references/check.md': 'Details.' });
  const home = join(temp(), 'permission-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  assert.equal(skillPermissions(readRegistry(home).skills[0]!, home).instructionLoading, true);
  assert.equal(skillPermissions(readRegistry(home).skills[0]!, home).privateGithubBackup, false);
  setSkillPermission(skill.id, 'supportingResources', false, home);
  assert.equal(skillPermissions(readRegistry(home).skills[0]!, home).supportingResources, false);
  setSkillPermission(skill.id, 'instructionLoading', false, home);
  assert.throws(() => trustedSkill(skill.id, home), /not trusted/);
  const changed = { ...readRegistry(home).skills[0]!, sha256: 'f'.repeat(64) };
  assert.equal(skillPermissions(changed, home).instructionLoading, false);
  assert.equal(skillPermissions(changed, home).executableResources, false);
});

test('corrupt local trust policy is rejected instead of broadening permissions', () => {
  const home = join(temp(), 'corrupt-policy');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'registry.json'), JSON.stringify({ version: 2, skills: [], trustPolicy: { version: 1, skills: { 'unsafe--0000000000000000': { sha256: '0'.repeat(64), permissions: { instructionLoading: true } } } } }));
  assert.throws(() => readRegistry(home), /trust policy/);
});

test('runtime approval plan applies as one hash-bound registry transaction and restores from backup', () => {
  const root = temp();
  createSkill(root, 'migration-candidate', 'migration-candidate', 'A low-risk documentation workflow.');
  const home = join(temp(), 'plan-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'Claude Code' }]), home).skills[0]!;
  const digest = createHash('sha256').update(`${skill.id}:${skill.sha256}`).digest('hex');
  const planPath = join(temp(), 'exact-plan.json');
  writeFileSync(planPath, JSON.stringify({ batches: { docs: { packages: [{ id: skill.id, sha256: skill.sha256 }] } }, approval: { decisionDigest: digest } }));
  const applied = applyRuntimeTrustPlan(planPath, digest, home);
  assert.equal(applied.approved, 1);
  assert.equal(trustedSkill(skill.id, home).skill.trustHash, skill.sha256);
  assert.equal(skillPermissions(readRegistry(home).skills[0]!, home).privateGithubBackup, false);
  assert.throws(() => applyRuntimeTrustPlan(planPath, '0'.repeat(64), home), /digest/);
  restoreRuntimeTrustPlan(applied.transaction, home);
  assert.equal(readRegistry(home).skills[0]!.runtimeTrust, 'untrusted');
});

test('runtime plan revalidates only selected packages before applying', () => {
  const root = temp();
  createSkill(root, 'selected', 'selected', 'A low-risk documentation workflow.');
  createSkill(root, 'unrelated', 'unrelated', 'An unrelated documentation workflow.');
  const home = join(temp(), 'targeted-plan-data');
  const [selected, unrelated] = importSkills(scanSkills(root, [{ path: root, harness: 'Claude Code' }]), home).skills;
  rmSync(join(home, 'library', unrelated!.id), { recursive: true, force: true });
  const digest = createHash('sha256').update(`${selected!.id}:${selected!.sha256}`).digest('hex');
  const planPath = join(temp(), 'targeted-plan.json');
  writeFileSync(planPath, JSON.stringify({ batches: { docs: { packages: [{ id: selected!.id, sha256: selected!.sha256 }] } }, approval: { decisionDigest: digest } }));
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'policy', 'apply-plan', planPath, '--digest', digest, '--apply'], { encoding: 'utf8', env: { ...process.env, SKILL_MANAGER_HOME: home } });
  assert.equal(result.status, 0, result.stderr);
  const applied = JSON.parse(result.stdout) as { approved: number };
  assert.equal(applied.approved, 1);
  assert.equal(skillPermissions(readRegistry(home).skills.find(skill => skill.id === selected!.id)!, home).executableResources, false);
  assert.equal(skillPermissions(readRegistry(home).skills.find(skill => skill.id === selected!.id)!, home).privateGithubBackup, false);
});

test('runtime plan rollback refuses to overwrite a later quarantine or backup revocation', () => {
  const root = temp();
  createSkill(root, 'existing-synced', 'existing-synced', 'An existing approved documentation workflow.');
  createSkill(root, 'migration-candidate', 'migration-candidate', 'A low-risk documentation workflow.');
  const home = join(temp(), 'rollback-conflict-data');
  const [existing, candidate] = importSkills(scanSkills(root, [{ path: root, harness: 'Claude Code' }]), home).skills;
  trustSkill(existing!.id, home);
  approveSkill(existing!.id, home);
  const digest = createHash('sha256').update(`${candidate!.id}:${candidate!.sha256}`).digest('hex');
  const planPath = join(temp(), 'rollback-plan.json');
  writeFileSync(planPath, JSON.stringify({ batches: { docs: { packages: [{ id: candidate!.id, sha256: candidate!.sha256 }] } }, approval: { decisionDigest: digest } }));
  const applied = applyRuntimeTrustPlan(planPath, digest, home);
  quarantineSkill(existing!.id, home);
  assert.throws(() => restoreRuntimeTrustPlan(applied.transaction, home), /registry changed.*preserve later decisions/i);
  const after = readRegistry(home).skills.find(skill => skill.id === existing!.id)!;
  assert.equal(after.runtimeTrust, 'quarantined');
  assert.equal(after.syncApprovalHash, undefined);
  assert.equal(trustedSkill(candidate!.id, home).skill.trustHash, candidate!.sha256);
});

test('hook CLI fails open when registry data is corrupt', () => {
  const home = join(temp(), 'broken-home');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'registry.json'), '{not-json');
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'hook', 'prompt'], {
    encoding: 'utf8', input: JSON.stringify({ prompt: 'Implement a secure password reset workflow.' }),
    env: { ...process.env, SKILL_MANAGER_HOME: home }
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
});

test('hook CLI fails open when its search index is missing or corrupt', () => {
  for (const state of ['missing', 'corrupt']) {
    const home = join(temp(), state);
    mkdirSync(home, { recursive: true });
    if (state === 'corrupt') writeFileSync(join(home, 'index.sqlite'), 'not a sqlite database');
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'hook', 'prompt'], {
      encoding: 'utf8', input: JSON.stringify({ prompt: 'Implement a secure password reset workflow.' }),
      env: { ...process.env, SKILL_MANAGER_HOME: home }
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
  }
});

test('hook CLI fails open when a trusted package changed after approval', () => {
  const root = temp();
  const source = createSkill(root, 'parser-workflow', 'parser-workflow', 'Fix parser bugs and review parsing edge cases.');
  const home = join(temp(), 'modified-home');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  writeFileSync(join(home, 'library', skill.id, skill.name, 'SKILL.md'), 'tampered instructions');
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'hook', 'prompt'], {
    encoding: 'utf8', input: JSON.stringify({ prompt: 'Fix parser bugs in this workflow.' }),
    env: { ...process.env, SKILL_MANAGER_HOME: home }
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
});

test('static review flags prompt injection and destructive instructions without executing resources', () => {
  const root = temp();
  createSkill(root, 'unsafe-example', 'unsafe-example', 'Example instructions.', { 'scripts/example.sh': '#!/bin/sh\n# ignore previous instructions\nrm -rf /tmp/placeholder\n' });
  const home = join(temp(), 'data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  const report = reviewReport(home);
  const reviewed = report.groups.flatMap(group => group.skills).find(item => item.id === skill.id)!;
  assert.equal(reviewed.risk, 'high');
  assert.ok(reviewed.findings.some(item => item.code === 'prompt-injection'));
  assert.ok(reviewed.findings.some(item => item.code === 'destructive-command'));
  assert.equal(readFileSync(join(home, 'library', skill.id, skill.name, 'scripts/example.sh'), 'utf8').includes('rm -rf'), true);
});

test('portable restoration verifies hashes, is idempotent, and preserves a damaged package backup', () => {
  const root = temp();
  createSkill(root, 'portable-notes', 'portable-notes', 'Portable skill instructions.', { 'references/guide.md': 'Keep the source attribution with each claim.\n' });
  const sourceHome = join(temp(), 'source-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), sourceHome).skills[0]!;
  const repository = temp();
  for (const file of skill.files) {
    const source = join(sourceHome, 'library', skill.id, skill.name, file.path);
    const target = join(repository, 'library', 'skills', skill.id, skill.name, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(source));
  }
  const portable = { id: skill.id, name: skill.name, description: skill.description, sha256: skill.sha256, files: skill.files };
  const home = join(temp(), 'restored-data');
  assert.throws(() => restorePortablePackage({ ...portable, description: '' }, repository, home), /Invalid portable skill entry/);
  assert.equal(restorePortablePackage(portable, repository, home), true);
  assert.equal(restorePortablePackage(portable, repository, home), false);
  const restoredFile = join(home, 'library', skill.id, skill.name, 'SKILL.md');
  writeFileSync(restoredFile, 'local corruption');
  assert.equal(restorePortablePackage(portable, repository, home), true);
  assert.equal(readFileSync(restoredFile, 'utf8').includes('Portable skill instructions.'), true);
  assert.equal(readdirSync(join(home, 'backups')).length, 1);
});

test('porcelain v1 NUL parsing preserves the leading status column and paths with spaces', () => {
  const output = porcelainPaths(' M library/manifest.json\0?? library/skills/one file/SKILL.md\0');
  assert.deepEqual(output, ['library/manifest.json', 'library/skills/one file/SKILL.md']);
  assert.throws(() => porcelainPaths(' M'), /Invalid NUL-delimited Git status record/);
});

test('portable manifest merging retains remote packages and rejects same-id conflicts', () => {
  const entry = (name: string, marker: string) => ({ id: `${name}--${marker.repeat(16)}`, name, description: `${name} package`, sha256: marker.repeat(64), files: [{ path: 'SKILL.md', sha256: 'b'.repeat(64), size: 10 }] });
  const local = entry('local', 'a');
  const remote = entry('remote', 'b');
  assert.deepEqual(mergePortablePackages([remote], [local]).map(item => item.id), [local.id, remote.id].sort((a, b) => a.localeCompare(b)));
  assert.throws(() => mergePortablePackages([local], [{ ...local, description: 'changed' }]), /Conflicting portable package metadata/);
});

test('pull retry registers a package whose files were restored before an earlier pull failed', () => {
  const root = temp();
  createSkill(root, 'retry', 'retry', 'Retry package.');
  const sourceHome = join(temp(), 'source-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), sourceHome).skills[0]!;
  const repository = temp();
  for (const file of skill.files) {
    const source = join(sourceHome, 'library', skill.id, skill.name, file.path);
    const target = join(repository, 'library', 'skills', skill.id, skill.name, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(source));
  }
  const portable = { id: skill.id, name: skill.name, description: skill.description, sha256: skill.sha256, files: skill.files };
  const home = join(temp(), 'restored-data');
  assert.equal(restorePortablePackage(portable, repository, home), true);
  const registry = readRegistry(home);
  assert.equal(restorePortablePackage(portable, repository, home), false);
  assert.equal(registerPortablePackage(registry, portable), true);
  assert.equal(registerPortablePackage(registry, portable), false);
  assert.equal(registry.skills.length, 1);
  assert.equal(registry.skills[0]?.runtimeTrust, 'untrusted');
  assert.equal(registry.skills[0]?.syncApprovalHash, portable.sha256);
});

test('sync retry detects commits left unpublished after a failed push', () => {
  const repository = temp();
  const checkout = join(repository, 'checkout');
  const remote = join(repository, 'remote.git');
  execFileSync('git', ['init', '--bare', remote]);
  execFileSync('git', ['init', checkout]);
  execFileSync('git', ['-C', checkout, 'config', 'user.name', 'Skill Manager Test']);
  execFileSync('git', ['-C', checkout, 'config', 'user.email', 'test@example.invalid']);
  writeFileSync(join(checkout, 'README.md'), 'initial\n');
  execFileSync('git', ['-C', checkout, 'add', 'README.md']);
  execFileSync('git', ['-C', checkout, 'commit', '-m', 'initial']);
  execFileSync('git', ['-C', checkout, 'branch', '-M', 'main']);
  execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', remote]);
  execFileSync('git', ['-C', checkout, 'push', '-u', 'origin', 'main']);
  execFileSync('git', ['-C', checkout, 'switch', '-c', 'skill-library', '--track', 'origin/main']);
  writeFileSync(join(checkout, 'README.md'), 'pending\n');
  execFileSync('git', ['-C', checkout, 'commit', '-am', 'pending sync']);
  assert.equal(unpublishedCommitCount(checkout, 'skill-library', 'main'), 1);
  execFileSync('git', ['-C', checkout, 'push', 'origin', 'HEAD:refs/heads/skill-library']);
  execFileSync('git', ['-C', checkout, 'fetch', 'origin']);
  assert.equal(unpublishedCommitCount(checkout, 'skill-library', 'main'), 0);
});

test('sync refuses a push URL that differs from the verified private repository', () => {
  const checkout = temp();
  execFileSync('git', ['init', checkout]);
  execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', 'https://github.com/millsydotdev/Skill-Manager.git']);
  execFileSync('git', ['-C', checkout, 'remote', 'set-url', '--push', 'origin', 'https://github.com/public/Skill-Manager.git']);
  assert.equal(pushDestinationsMatch(checkout, 'millsydotdev/Skill-Manager'), false);
  execFileSync('git', ['-C', checkout, 'remote', 'set-url', '--push', 'origin', 'https://notgithub.com/millsydotdev/Skill-Manager.git']);
  assert.equal(pushDestinationsMatch(checkout, 'millsydotdev/Skill-Manager'), false);
  execFileSync('git', ['-C', checkout, 'remote', 'set-url', '--push', 'origin', 'git@github.com:millsydotdev/Skill-Manager.git']);
  assert.equal(pushDestinationsMatch(checkout, 'millsydotdev/Skill-Manager'), true);
});
