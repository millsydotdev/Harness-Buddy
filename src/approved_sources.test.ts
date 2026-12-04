import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { approveSource, approvedSources, installApprovedSkill, revokeSource, searchApprovedSources } from './approved_sources.js';
import { readRegistry } from './store.js';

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
