import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { assessMcpRequestIdReservation } from './mcp_request_id_policy.js';
import { getSkill, importSkills, loadTrustedSkill, scanSkills, setSkillPermission, trustSkill } from './skills.js';
import { estimateTokens, readRegistry, recentSkillToolTraces, recordSkillToolTrace } from './store.js';
import { resolveSkills } from './resolver.js';
import { searchSkillBatch } from './routing.js';
import { dynamicToolDefinitions, dynamicToolNames, runtimeToolNames, tools } from './tool_catalog.js';
import { retrievalWorkflow } from './guidance.js';
import { temp, testSessionId, withReceiptSession, withMcpSession, createSkill } from './skills.test-helper.js';

test('MCP request ID reservation bounds count and UTF-8 bytes without changing state on refusal', () => {
  const limits = { maxIds: 3, maxEncodedBytes: 7 };
  const usedIds = new Set<string>();
  const first = assessMcpRequestIdReservation(usedIds, 0, 'a', limits);
  assert.equal(first.status, 'reserved');
  assert.equal(first.idBytes, 3);
  if (first.status !== 'reserved') return;
  usedIds.add(first.key);
  const second = assessMcpRequestIdReservation(usedIds, first.nextBytes, 'é', limits);
  assert.equal(second.status, 'reserved');
  assert.equal(second.idBytes, 4);
  if (second.status !== 'reserved') return;
  usedIds.add(second.key);
  assert.equal(assessMcpRequestIdReservation(usedIds, second.nextBytes, 'b', limits).status, 'byte-limit');
  assert.equal(assessMcpRequestIdReservation(usedIds, second.nextBytes, 'a', limits).status, 'duplicate');
  assert.equal(assessMcpRequestIdReservation(usedIds, second.nextBytes, 'c', { maxIds: 2, maxEncodedBytes: 100 }).status, 'count-limit');
  assert.equal(usedIds.size, 2);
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
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'skill_load_v1', arguments: { id: skill.id } } },
  ];
  const run = (input: Record<string, unknown>[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve', '--admin'], { encoding: 'utf8', input: `${withReceiptSession(input).map(message => JSON.stringify(message)).join('\n')}\n`, env: { ...process.env, HARNESS_BUDDY_HOME: home } });
  const untrusted = run(messages);
  assert.equal(untrusted.status, 0, untrusted.stderr);
  const firstReplies = untrusted.stdout.trim().split('\n').map(line => JSON.parse(line) as { id: number; result?: { tools?: { name: string; inputSchema?: { required?: string[] } }[]; instructions?: string; isError?: boolean } });
  const listedTools = firstReplies.find(reply => reply.id === 2)?.result?.tools ?? [];
  assert.ok(listedTools.some(tool => tool.name === 'skill_read_resource'));
  assert.ok(listedTools.some(tool => tool.name === 'skill_load'));
  assert.ok(listedTools.some(tool => tool.name === 'skill_load_v1'));
  assert.deepEqual(listedTools.find(tool => tool.name === 'skill_load')?.inputSchema?.required, ['id']);
  assert.deepEqual(listedTools.find(tool => tool.name === 'skill_load_v1')?.inputSchema?.required, ['id']);
  assert.deepEqual(listedTools.find(tool => tool.name === 'skill_read_resource')?.inputSchema?.required, ['id', 'path']);
  assert.deepEqual(['memory_search', 'memory_propose'].map(name => listedTools.some(tool => tool.name === name)), [true, true]);
  const legacyInstructions = firstReplies.find(reply => reply.id === 1)?.result?.instructions ?? '';
  assert.match(legacyInstructions, /native discovery and activation tools first/);
  assert.match(legacyInstructions, /skill_resolve.*skill_search.*skill_load_v1/);
  assert.match(legacyInstructions, /applying the complete instructions from each selected skill/);
  assert.match(legacyInstructions, /User-authorized or parent-authorized delegation/);
  assert.match(legacyInstructions, /Harness Buddy does not dispatch agents or grant delegation/);
  assert.match(legacyInstructions, /never submit raw task prompts/);
  assert.match(legacyInstructions, /memory_search.*approved user or project memories/);
  assert.match(legacyInstructions, /never submit raw prompts, transcripts, secrets, or credentials/);
  assert.match(legacyInstructions, /pending until approved in the local CLI/);
  assert.equal(firstReplies.find(reply => reply.id === 3)?.result?.isError, true);
  trustSkill(skill.id, home);
  const trusted = run([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'skill_load', arguments: { id: skill.id } } },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'skill_load_v1', arguments: { id: skill.id } } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'skill_read_resource', arguments: { id: skill.id, path: 'references/guide.md' } } }
  ]);
  assert.equal(trusted.status, 0, trusted.stderr);
  const secondReplies = trusted.stdout.trim().split('\n').map(line => JSON.parse(line) as { id: number; result?: { content?: { text?: string }[]; isError?: boolean } });
  assert.match(secondReplies.find(reply => reply.id === 4)?.result?.content?.[0]?.text ?? '', /A local MCP test capability/);
  const loaded = JSON.parse(secondReplies.find(reply => reply.id === 6)?.result?.content?.[0]?.text ?? '{}') as { formatVersion?: number; id?: string; name?: string; instructions?: string; resourcePaths?: string[] };
  assert.equal(loaded.formatVersion, 1);
  assert.equal(loaded.id, skill.id);
  assert.equal(loaded.name, 'mcp-skill');
  assert.match(loaded.instructions ?? '', /local MCP test capability/);
  assert.deepEqual(loaded.resourcePaths, []);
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
    { jsonrpc: '2.0', id: 7, method: 'tools/list', params: { _meta: modernMeta } },
    { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'skill_session_start', arguments: { sessionId: testSessionId }, _meta: modernMeta } },
    { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'skill_resolve', arguments: { query: 'A local MCP test capability.' }, _meta: modernMeta } },
    { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'skill_resolve', arguments: { query: 'A local MCP test capability.', requiredSkills: ['impeccable'] }, _meta: modernMeta } },
    { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'skill_load_v1', arguments: { id: skill.id, sessionId: testSessionId }, _meta: modernMeta } }
  ]);
  assert.equal(modern.status, 0, modern.stderr);
  const modernReplies = modern.stdout.trim().split('\n').map(line => JSON.parse(line) as { id: number; result?: { supportedVersions?: string[]; tools?: { name: string }[]; instructions?: string; resultType?: string; isError?: boolean; content?: { text?: string }[] } });
  assert.ok(modernReplies.find(reply => reply.id === 6)?.result?.supportedVersions?.includes('2026-07-28'));
  assert.equal(modernReplies.find(reply => reply.id === 6)?.result?.instructions, legacyInstructions);
  assert.equal(modernReplies.find(reply => reply.id === 7)?.result?.resultType, 'complete');
  const modernResolve = modernReplies.find(reply => reply.id === 8)?.result;
  assert.equal(modernResolve?.resultType, 'complete');
  assert.equal(modernResolve?.isError, false);
  assert.match(modernResolve?.content?.[0]?.text ?? '', new RegExp(skill.id));
  const modernRequiredResolve = modernReplies.find(reply => reply.id === 11)?.result;
  const requiredResult = JSON.parse(modernRequiredResolve?.content?.[0]?.text ?? '{}') as ReturnType<typeof resolveSkills>;
  assert.equal(requiredResult.resolutionStatus, 'required-unavailable');
  assert.equal(requiredResult.requirements[0]?.status, 'required-unavailable');
  assert.ok(requiredResult.recommendations.some(item => item.id === skill.id));
  const modernLoad = modernReplies.find(reply => reply.id === 9)?.result;
  assert.equal(modernLoad?.resultType, 'complete');
  assert.equal(modernLoad?.isError, false);
  assert.equal(JSON.parse(modernLoad?.content?.[0]?.text ?? '{}').id, skill.id);
});

test('MCP loads trusted instructions and permitted references without a receipt', () => {
  const root = temp();
  createSkill(root, 'receipt-optional', 'receipt-optional', 'Reads do not need a receipt.', { 'references/guide.md': 'A permitted reference.' });
  const home = join(temp(), 'receipt-required-home');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  setSkillPermission(skill.id, 'supportingResources', true, home);
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve', '--admin'], {
    encoding: 'utf8', input: [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'skill_load', arguments: { id: skill.id } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'skill_load_v1', arguments: { id: skill.id } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'skill_read_resource', arguments: { id: skill.id, path: 'references/guide.md' } } }
    ].map(message => JSON.stringify(message)).join('\n') + '\n', env: { ...process.env, HARNESS_BUDDY_HOME: home }
  });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line) as { id: number; result?: { isError?: boolean; content?: { text: string }[] } });
  assert.equal(replies.find(reply => reply.id === 2)?.result?.isError, false);
  assert.match(replies.find(reply => reply.id === 2)?.result?.content?.[0]?.text ?? '', /Reads do not need a receipt/);
  assert.equal(JSON.parse(replies.find(reply => reply.id === 3)?.result?.content?.[0]?.text ?? '{}').id, skill.id);
  assert.equal(replies.find(reply => reply.id === 4)?.result?.isError, false);
  assert.equal(replies.find(reply => reply.id === 4)?.result?.content?.[0]?.text, 'A permitted reference.');
});

test('MCP tool traces persist a case label and metadata without task or tool output text', () => {
  const root = temp();
  createSkill(root, 'trace-skill', 'trace-skill', 'Sensitive task text must not enter traces.', { 'references/guide.md': 'Sensitive resource text must not enter traces.' });
  const home = join(temp(), 'mcp-trace-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve', '--admin'], {
    encoding: 'utf8',
    input: withReceiptSession([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'skill_load', arguments: { id: skill.id } } }
    ]).map(message => JSON.stringify(message)).join('\n') + '\n',
    env: { ...process.env, HARNESS_BUDDY_HOME: home, HARNESS_BUDDY_TRACE_CASE_ID: 'trace-case-1' }
  });
  assert.equal(result.status, 0, result.stderr);
  const traces = recentSkillToolTraces(10, home).filter(trace => trace.tool === 'skill_load');
  assert.equal(traces.length, 1);
  assert.equal(traces[0]?.caseId, 'trace-case-1');
  assert.equal(traces[0]?.harness, 'mcp');
  assert.equal(traces[0]?.tool, 'skill_load');
  assert.deepEqual(traces[0]?.skillIds, [skill.id]);
  assert.equal(traces[0]?.success, true);
  assert.ok((traces[0]?.budgetUsedTokens ?? 0) > 0);
  assert.ok(!JSON.stringify(traces).includes('Sensitive task text'));
  assert.ok(!JSON.stringify(traces).includes('Sensitive resource text'));
});

test('MCP search exposes bounded trusted candidates for harness-side semantic selection', () => {
  const root = temp();
  for (let index = 0; index < 25; index++) createSkill(root, `candidate-${index}`, `candidate-${index}`, `MCP metadata candidate ${index}`);
  const home = join(temp(), 'candidate-home');
  const imported = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  imported.forEach(skill => trustSkill(skill.id, home));
  const messages = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'skill_search', arguments: { query: 'metadata candidate' } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'skill_search', arguments: { queries: ['metadata candidate', 'candidate 24'] } } }
  ];
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve', '--admin'], { encoding: 'utf8', input: `${withReceiptSession(messages).map(message => JSON.stringify(message)).join('\n')}\n`, env: { ...process.env, HARNESS_BUDDY_HOME: home } });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line) as {id:number;result?:{tools?:{name:string;description:string}[];content?:{text:string}[]}});
  const description = replies.find(reply => reply.id === 2)?.result?.tools?.find(tool => tool.name === 'skill_search')?.description ?? '';
  assert.match(description, /compare candidates by meaning, domain, and intended outcome/i);
  const candidates = JSON.parse(replies.find(reply => reply.id === 3)?.result?.content?.[0]?.text ?? '[]') as unknown[];
  assert.equal(candidates.length, 20);
  const batch = JSON.parse(replies.find(reply => reply.id === 4)?.result?.content?.[0]?.text ?? '{}') as { results: { query: string; candidates: { id: string }[] }[] };
  assert.deepEqual(batch.results.map(item => item.query), ['metadata candidate', 'candidate 24']);
  assert.ok(batch.results.every(item => item.candidates.length <= 5));
  assert.equal(searchSkillBatch(['metadata candidate'], home)[0]?.candidates.length, 5);
  assert.throws(() => searchSkillBatch(['a', 'b', 'c', 'd', 'e'], home), /one to four/);
});

test('MCP skill_resolve returns a compact, explicitly truncated shortlist for large matching libraries', () => {
  const root = temp();
  const description = 'Resolve a shared token budget workflow and verify the output size and dependency behavior.';
  for (let index = 0; index < 60; index++) createSkill(root, `budget-fixture-${index}`, `budget-fixture-${index}`, description);
  createSkill(root, 'reference-manual', 'reference-manual', 'Supplementary package reference material.');
  writeFileSync(join(root, 'budget-fixture-0', 'SKILL.md'), `---\nname: budget-fixture-0\ndescription: ${description}\ndependencies:\n  - reference-manual\n---\n\nRoot fixture instructions.\n`);
  const home = join(temp(), 'resolve-budget-home');
  const imported = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  imported.forEach(skill => trustSkill(skill.id, home));
  const query = 'Resolve the shared token budget workflow, verify output size and dependency behavior.';
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve'], {
    encoding: 'utf8',
    input: `${withReceiptSession([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'skill_resolve', arguments: { query } } }
    ]).map(message => JSON.stringify(message)).join('\n')}\n`,
    env: { ...process.env, HARNESS_BUDDY_HOME: home }
  });
  assert.equal(result.status, 0, result.stderr);
  const reply = JSON.parse(result.stdout.trim().split('\n').at(-1)!) as { result?: { isError?: boolean; content?: { text?: string }[] } };
  assert.equal(reply.result?.isError, false);
  const output = reply.result?.content?.[0]?.text ?? '';
  assert.ok(estimateTokens(output) <= 750, `Shortlist used ${estimateTokens(output)} estimated tokens.`);
  const shortlist = JSON.parse(output) as { candidateTotal: number; candidatesTruncated: boolean; candidates: { contentId: string; contentHash: string; logicalId: string; runtimeEligible: boolean; reasons: string[]; namespace?: string; resolvedRoot?: boolean }[]; skills: { id: string; role?: string }[]; dependencyPlan: { status: string; packageTotal: number } | null };
  assert.equal(shortlist.candidateTotal, 60);
  assert.equal(shortlist.candidatesTruncated, true);
  assert.equal(shortlist.candidates.length, 5);
  assert.ok(shortlist.candidates.every(candidate => candidate.contentId && /^[a-f0-9]{64}$/.test(candidate.contentHash) && candidate.logicalId && candidate.runtimeEligible && candidate.reasons.length <= 1));
  assert.ok(shortlist.candidates.every(candidate => candidate.namespace !== `unknown:${candidate.contentId}`));
  assert.ok(shortlist.candidates.some(candidate => candidate.resolvedRoot));
  assert.equal(shortlist.skills.length, 1);
  assert.equal(shortlist.skills[0]?.id, imported.find(skill => skill.name === 'reference-manual')?.id);
  assert.equal(shortlist.skills[0]?.role, 'required-dependency');
  assert.equal(shortlist.dependencyPlan?.status, 'resolved');
  assert.equal(shortlist.candidates.filter(candidate => candidate.resolvedRoot).length + shortlist.skills.length, shortlist.dependencyPlan?.packageTotal);
});

test('MCP skill_resolve deduplicates same-name copies and returns the runtime-trusted copy first', () => {
  const home = join(temp(), 'resolve-trusted-first-home');
  const query = 'current-runtime resolver workflow token budget verify output size';
  for (let index = 0; index < 5; index++) {
    const oldRoot = temp();
    createSkill(oldRoot, 'current-runtime', 'current-runtime', `Old unverified resolver workflow token budget verify output size copy ${index}.`);
    importSkills(scanSkills(oldRoot, [{ path: oldRoot, harness: 'fixture' }]), home);
  }
  const trustedRoot = temp();
  createSkill(trustedRoot, 'current-runtime', 'current-runtime', 'Current trusted copy.');
  importSkills(scanSkills(trustedRoot, [{ path: trustedRoot, harness: 'fixture' }]), home);
  const trusted = readRegistry(home).skills.find(skill => skill.description === 'Current trusted copy.')!;
  trustSkill(trusted.id, home);
  const resolved = resolveSkills(query, { home, maxCandidates: 5 });
  assert.equal(resolved.candidates.length, 6);
  assert.equal(resolved.candidates[0]?.contentId, trusted.id);
  assert.equal(resolved.candidates[0]?.runtimeEligible, true);

  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve'], {
    encoding: 'utf8',
    input: `${[
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'skill_resolve', arguments: { query } } }
    ].map(message => JSON.stringify(message)).join('\n')}\n`,
    env: { ...process.env, HARNESS_BUDDY_HOME: home }
  });
  assert.equal(result.status, 0, result.stderr);
  const reply = JSON.parse(result.stdout.trim().split('\n').at(-1)!) as { result?: { isError?: boolean; content?: { text?: string }[] } };
  assert.equal(reply.result?.isError, false);
  const shortlist = JSON.parse(reply.result?.content?.[0]?.text ?? '') as { candidateTotal: number; candidatesTruncated: boolean; candidates: { name: string; contentId: string; runtimeEligible: boolean }[] };
  assert.equal(shortlist.candidateTotal, 1);
  assert.equal(shortlist.candidatesTruncated, false);
  assert.equal(shortlist.candidates.length, 1);
  assert.equal(shortlist.candidates[0]?.name, 'current-runtime');
  assert.equal(shortlist.candidates[0]?.contentId, trusted.id);
  assert.equal(shortlist.candidates[0]?.runtimeEligible, true);
});

test('MCP skill_resolve with requiredSkills returns the trusted copy among same-name copies', () => {
  const home = join(temp(), 'resolve-required-trusted-home');
  const query = 'current-runtime';
  for (let index = 0; index < 5; index++) {
    const oldRoot = temp();
    createSkill(oldRoot, 'current-runtime', 'current-runtime', `Old unverified copy ${index}.`);
    importSkills(scanSkills(oldRoot, [{ path: oldRoot, harness: 'fixture' }]), home);
  }
  const trustedRoot = temp();
  createSkill(trustedRoot, 'current-runtime', 'current-runtime', 'Current trusted copy.');
  importSkills(scanSkills(trustedRoot, [{ path: trustedRoot, harness: 'fixture' }]), home);
  const trusted = readRegistry(home).skills.find(skill => skill.description === 'Current trusted copy.')!;
  trustSkill(trusted.id, home);

  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve'], {
    encoding: 'utf8',
    input: `${[
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'skill_resolve', arguments: { query, requiredSkills: ['current-runtime'] } } }
    ].map(message => JSON.stringify(message)).join('\n')}\n`,
    env: { ...process.env, HARNESS_BUDDY_HOME: home }
  });
  assert.equal(result.status, 0, result.stderr);
  const reply = JSON.parse(result.stdout.trim().split('\n').at(-1)!) as { result?: { isError?: boolean; content?: { text?: string }[] } };
  assert.equal(reply.result?.isError, false);
  const resolved = JSON.parse(reply.result?.content?.[0]?.text ?? '') as {
    resolutionStatus: string;
    candidates: { contentId: string; runtimeEligible: boolean }[];
    requirements: { status: string; contentId?: string; logicalId?: string }[];
    skills: { id: string; name: string; required?: boolean; logicalId?: string }[];
  };
  assert.equal(resolved.resolutionStatus, 'exact-verified');
  assert.equal(resolved.requirements.length, 1);
  assert.equal(resolved.requirements[0]?.status, 'exact-verified');
  assert.equal(resolved.requirements[0]?.contentId, trusted.id);
  assert.equal(resolved.skills.length, 1);
  assert.equal(resolved.skills[0]?.id, trusted.id);
  assert.equal(resolved.skills[0]?.required, true);
  assert.equal(resolved.candidates[0]?.contentId, trusted.id);
  assert.equal(resolved.candidates[0]?.runtimeEligible, true);
});

test('MCP exposes read-only harness state, capability state, and skill-use traces', () => {
  const home = join(temp(), 'mcp-observability-home');
  recordSkillToolTrace({ runId: '123e4567-e89b-12d3-a456-426614174000', harness: 'codex', tool: 'skill_resolve', skillIds: [], budgetUsedTokens: 100, budgetLimitTokens: 6000, success: true }, home);
  const run = (messages: Record<string, unknown>[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve', '--admin'], {
    encoding: 'utf8', input: `${withReceiptSession(messages).map(message => JSON.stringify(message)).join('\n')}\n`, env: { ...process.env, HARNESS_BUDDY_HOME: home }
  });
  const listedResult = run([
    { jsonrpc:'2.0', id:1, method:'initialize', params:{protocolVersion:'2025-06-18'} },
    { jsonrpc:'2.0', method:'notifications/initialized' },
    { jsonrpc:'2.0', id:2, method:'tools/list' }
  ]);
  assert.equal(listedResult.status, 0, listedResult.stderr);
  const listedReplies = listedResult.stdout.trim().split('\n').map(line => JSON.parse(line) as {id:number;result?:{tools?:{name:string}[]}});
  const listed = listedReplies.find(reply => reply.id === 2)?.result?.tools ?? [];
  assert.ok(['harness_status', 'capability_status', 'skill_activity'].every(name => listed.some(tool => tool.name === name)));
  const call = (name: string) => {
    const result = run([
      { jsonrpc:'2.0', id:1, method:'initialize', params:{protocolVersion:'2025-06-18'} },
      { jsonrpc:'2.0', method:'notifications/initialized' },
      { jsonrpc:'2.0', id:2, method:'tools/call', params:{name, arguments:{}} }
    ]);
    assert.equal(result.status, 0, result.stderr);
    const reply = JSON.parse(result.stdout.trim().split('\n').at(-1)!) as {result:{content:{text:string}[];isError?:boolean}};
    assert.equal(reply.result.isError, false);
    return JSON.parse(reply.result.content[0]!.text) as unknown;
  };
  assert.ok((call('harness_status') as unknown[]).length > 0);
  assert.deepEqual(call('capability_status'), {offset:0,total:0,results:[],nextOffset:null});
  const activity = call('skill_activity') as {results:Record<string, unknown>[]};
  const trace = activity.results.find(item => item.tool === 'skill_resolve');
  assert.ok(trace);
  assert.equal('query' in trace, false);
  assert.equal('content' in trace, false);
});

test('MCP receipts verify complete paged skill and resource delivery and project registration', async () => {
  const root = temp();
  const source = createSkill(root, 'receipt-skill', 'receipt-skill', 'Large receipt test instructions.', { 'references/large.md': 'Reference text 🙂 漢字 '.repeat(5000) });
  writeFileSync(join(source, 'SKILL.md'), `---\nname: receipt-skill\ndescription: Large receipt test instructions.\n---\n\n${'Apply every instruction before completing the task. 🙂 漢字 '.repeat(800)}`);
  const home = join(temp(), 'mcp-receipt-home');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  setSkillPermission(skill.id, 'supportingResources', true, home);
  await withMcpSession(home, async requestRaw => {
    const request = async (method: string, params?: Record<string, unknown>) => {
      const result = await requestRaw(method, params);
      if (method === 'tools/call') assert.equal(result?.isError, false, result?.content?.[0]?.text);
      return result;
    };
    const projectBefore = JSON.parse((await request('tools/call', { name: 'project_status', arguments: {} }))!.content![0]!.text!) as { projectId: string; registered: boolean; action: string };
    assert.equal(projectBefore.registered, false);
    const preview = JSON.parse((await request('tools/call', { name: 'project_register', arguments: {} }))!.content![0]!.text!) as { action: string; applied: boolean; registered: boolean };
    assert.equal(preview.action, 'create');
    assert.equal(preview.applied, false);
    assert.equal(preview.registered, false);
    const applied = JSON.parse((await request('tools/call', { name: 'project_register', arguments: { apply: true } }))!.content![0]!.text!) as { registered: boolean; applied: boolean };
    assert.equal(applied.registered, true);
    assert.equal(applied.applied, true);
    const projectAfter = JSON.parse((await request('tools/call', { name: 'project_status', arguments: {} }))!.content![0]!.text!) as { projectId: string; registered: boolean };
    assert.equal(projectAfter.projectId, projectBefore.projectId);
    assert.equal(projectAfter.registered, true);

    const session = JSON.parse((await request('tools/call', { name: 'skill_session_start', arguments: {} }))!.content![0]!.text!) as { sessionId: string; projectId: string };
    assert.equal(session.projectId, projectBefore.projectId);
    const logicalId = readRegistry(home).packageVersions.find(item => item.contentId === skill.id)!.logicalId;
    const required = JSON.parse((await request('tools/call', { name: 'skill_session_require', arguments: { sessionId: session.sessionId, roots: [{ logicalId, contentId: skill.id }] } }))!.content![0]!.text!) as { plan: { status: string }; requirements: { registered: boolean } };
    assert.equal(required.plan.status, 'resolved');
    assert.equal(required.requirements.registered, true);
    let packagePage = JSON.parse((await request('tools/call', { name: 'skill_load_v1', arguments: { id: skill.id, logicalId, sessionId: session.sessionId } }))!.content![0]!.text!) as { chunk: string; nextOffset: number | null; complete: boolean };
    while (!packagePage.complete) {
      packagePage = JSON.parse((await request('tools/call', { name: 'skill_load_v1', arguments: { id: skill.id, logicalId, sessionId: session.sessionId, offset: packagePage.nextOffset } }))!.content![0]!.text!) as typeof packagePage;
    }
    let resourcePage = JSON.parse((await request('tools/call', { name: 'skill_read_resource', arguments: { id: skill.id, logicalId, path: 'references/large.md', sessionId: session.sessionId } }))!.content![0]!.text!) as { chunk: string; nextOffset: number | null; complete: boolean };
    while (!resourcePage.complete) {
      resourcePage = JSON.parse((await request('tools/call', { name: 'skill_read_resource', arguments: { id: skill.id, logicalId, path: 'references/large.md', sessionId: session.sessionId, offset: resourcePage.nextOffset } }))!.content![0]!.text!) as typeof resourcePage;
    }
    const receipt = JSON.parse((await request('tools/call', { name: 'skill_session_status', arguments: { sessionId: session.sessionId } }))!.content![0]!.text!) as { state: string; requirements: { state: string }; readCount: number; allReadsComplete: boolean; reads: { kind: string; complete: boolean; calls: number; path?: string }[] };
    assert.equal(receipt.readCount, 2);
    assert.equal(receipt.allReadsComplete, true);
    assert.equal(receipt.state, 'complete-closure');
    assert.equal(receipt.requirements.state, 'complete-closure');
    assert.ok(receipt.reads.every(read => read.complete && read.calls > 1));
    assert.ok(receipt.reads.some(read => read.kind === 'resource' && read.path === 'references/large.md'));
  });
});

test('malformed project guidance does not block MCP skill retrieval', () => {
  const root = temp();
  createSkill(root, 'retrieval-survives-project-error', 'retrieval-survives-project-error', 'Available despite malformed project guidance.');
  const home = join(temp(), 'malformed-project-mcp-home');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  const cwd = temp();
  writeFileSync(join(cwd, 'AGENTS.md'), '<!-- harness-buddy:begin -->\n');
  const messages = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'skill_session_start', arguments: { sessionId: testSessionId } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'skill_load_v1', arguments: { id: skill.id, sessionId: testSessionId } } }
  ];
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(process.cwd(), 'dist/cli.js'), 'mcp', 'serve'], {
    encoding: 'utf8', input: `${messages.map(message => JSON.stringify(message)).join('\n')}\n`, cwd,
    env: { ...process.env, HARNESS_BUDDY_HOME: home }
  });
  assert.equal(result.status, 0, result.stderr);
  const reply = result.stdout.trim().split('\n').map(line => JSON.parse(line) as { id?: number; result?: { content?: { text?: string }[]; isError?: boolean } }).find(item => item.id === 2);
  assert.equal(reply?.result?.isError, false);
  assert.match(reply?.result?.content?.[0]?.text ?? '', /Available despite malformed project guidance/);
});

test('MCP rejects arguments that violate the advertised tool schema before dispatch', () => {
  const messages = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'skill_session_start', arguments: { sessionId: testSessionId, unexpected: true } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'harness_status', arguments: 'invalid-object' } },
    ...['__proto__', 'constructor', 'prototype', 'toString'].map((key, index) => ({ jsonrpc: '2.0', id: 4 + index, method: 'tools/call', params: { name: 'skill_session_start', arguments: JSON.parse(`{"${key}":true}`) } }))
  ];
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve'], {
    encoding: 'utf8', input: `${messages.map(message => JSON.stringify(message)).join('\n')}\n`, env: { ...process.env, HARNESS_BUDDY_HOME: join(temp(), 'schema-validation-home') }
  });
  assert.equal(result.status, 0, result.stderr);
  const reply = result.stdout.trim().split('\n').map(line => JSON.parse(line) as { id?: number; result?: { content?: { text?: string }[]; isError?: boolean } }).find(item => item.id === 2);
  assert.equal(reply?.result?.isError, true);
  assert.match(reply?.result?.content?.[0]?.text ?? '', /arguments\.unexpected is not allowed/);
  const primitiveReply = result.stdout.trim().split('\n').map(line => JSON.parse(line) as { id?: number; result?: { content?: { text?: string }[]; isError?: boolean } }).find(item => item.id === 3);
  assert.equal(primitiveReply?.result?.isError, true);
  assert.match(primitiveReply?.result?.content?.[0]?.text ?? '', /arguments has an invalid type/);
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line) as { id?: number; result?: { content?: { text?: string }[]; isError?: boolean } });
  for (const id of [4, 5, 6, 7]) {
    const invalid = replies.find(item => item.id === id);
    assert.equal(invalid?.result?.isError, true);
    assert.match(invalid?.result?.content?.[0]?.text ?? '', /is not allowed/);
  }
});

test('retrieval guidance mentions only tools in its supplied capability subset', () => {
  const searchOnly = retrievalWorkflow(['source_search']);
  assert.match(searchOnly, /source_search/);
  assert.doesNotMatch(searchOnly, /source_install/);
  const installOnly = retrievalWorkflow(['source_install']);
  assert.match(installOnly, /source_install/);
  assert.doesNotMatch(installOnly, /source_search/);
  const empty = retrievalWorkflow([]);
  assert.doesNotMatch(empty, /skill_resolve|skill_search|skill_load|sessionId/);
  const managed = retrievalWorkflow(runtimeToolNames);
  assert.match(managed, /Native-first skill workflow/);
  assert.match(managed, /does not require a Harness Buddy receipt/);
  assert.match(managed, /Follow explicit paging through complete=true/);
  assert.match(managed, /optional transfer diagnostics/);
  assert.match(managed, /minimal non-sensitive technical categories/);
  assert.match(managed, /never submit raw task prompts/);
  assert.match(managed, /without duplicating native skill activation/);
});

test('bundled Harness Buddy skill and SDK example use native-first retrieval with optional receipts', () => {
  const instructions = readFileSync('skills/harness-buddy/SKILL.md', 'utf8');
  for (const name of ['skill_session_start', 'skill_session_require', 'skill_session_status', 'skill_load_v1', 'skill_read_resource']) assert.match(instructions, new RegExp(name));
  assert.match(instructions, /harness-buddy resource/);
  assert.match(instructions, /dependencies resolve/);
  assert.match(instructions, /Native discovery and activation need no Harness Buddy receipt/);
  assert.match(instructions, /Receipts are optional transfer diagnostics/);
  assert.match(instructions, /--logical-id/);
  assert.match(instructions, /never execute imported scripts/i);
  const sdkExample = readFileSync('examples/openai-agents-sdk/harness_buddy_agent.py', 'utf8');
  assert.match(sdkExample, /Receipts are optional transfer/);
});

test('runtime and Codex dynamic profiles are subsets of the shared schema catalogue', () => {
  const names = new Set(tools.map(tool => tool.name));
  assert.equal(names.size, tools.length);
  for (const name of runtimeToolNames) assert.ok(names.has(name));
  assert.deepEqual(dynamicToolDefinitions.map(tool => tool.name).sort(), [...dynamicToolNames].sort());
  assert.ok(dynamicToolDefinitions.every(tool => tool.inputSchema.type === 'object'));
});

test('MCP rejects oversized input lines before parsing and continues with the next request', () => {
  const tooLarge = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { pad: 'x'.repeat(1024 * 1024) } });
  const valid = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve'], {
    encoding: 'utf8', input: `${tooLarge}\n${valid}\n`, env: { ...process.env, HARNESS_BUDDY_HOME: join(temp(), 'mcp-input-bounds') }
  });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line) as { id?: number | null; error?: { code: number; message: string }; result?: { protocolVersion?: string } });
  assert.match(replies[0]?.error?.message ?? '', /input limit/);
  assert.equal(replies[1]?.id, 2);
  assert.equal(replies[1]?.result?.protocolVersion, '2025-06-18');
});

test('MCP reports exact runtime and administrative tool availability and matching guidance', () => {
  const messages = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'product_status', arguments: {} } }
  ];
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve'], {
    encoding: 'utf8', input: `${messages.map(message => JSON.stringify(message)).join('\n')}\n`, env: { ...process.env, HARNESS_BUDDY_HOME: join(temp(), 'tool-availability-home') }
  });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line) as { id?: number; result?: { tools?: { name: string }[]; instructions?: string; content?: { text?: string }[] } });
  const runtimeTools = replies.find(item => item.id === 2)?.result?.tools ?? [];
  const report = JSON.parse(replies.find(item => item.id === 3)?.result?.content?.[0]?.text ?? '{}') as { toolAvailability: { name: string; available: boolean; requiredMode: string }[] };
  assert.equal(runtimeTools.length, runtimeToolNames.length);
  assert.equal(report.toolAvailability.length, tools.length);
  assert.equal(report.toolAvailability.filter(item => item.available).length, runtimeToolNames.length);
  assert.equal(report.toolAvailability.filter(item => !item.available).length, tools.length - runtimeToolNames.length);
  assert.ok(!report.toolAvailability.filter(item => !item.available).some(item => runtimeTools.some(tool => tool.name === item.name)));
  const instructions = replies.find(item => item.id === 1)?.result?.instructions ?? '';
  assert.match(instructions, /optional transfer diagnostics/);
  assert.doesNotMatch(instructions, /memory_search|project_register|source_install/);
});

test('OpenAI Agents SDK examples allowlist only tools exposed by the runtime server', () => {
  const runtimeNames = new Set(runtimeToolNames);
  for (const path of ['examples/openai-agents-sdk/harness_buddy_agent.py', 'examples/openai-agents-sdk/harness_buddy_mcp_check.py']) {
    const source = readFileSync(path, 'utf8');
    const allowlist = source.match(/ALLOWED_TOOLS = \[([\s\S]*?)\]/)?.[1];
    assert.ok(allowlist, `${path} must declare its MCP allowlist`);
    const names = [...allowlist.matchAll(/"([a-z0-9_]+)"/g)].map(match => match[1]!);
    assert.deepEqual(new Set(names), runtimeNames, `${path} must match the runtime MCP catalogue`);
  }
});

test('runtime MCP keeps contentId and logicalId distinct across discover, resolve, and load', async () => {
  const root = temp();
  createSkill(root, 'gateway-identity', 'gateway-identity', 'Native gateway identity schema fixture.');
  const home = join(temp(), 'gateway-identity-home');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  await withMcpSession(home, async request => {
    const listed = await request('tools/list');
    const entries = (listed as unknown as { tools: { name: string; inputSchema: { properties?: Record<string, { pattern?: string; description?: string }> } }[] }).tools;
    assert.deepEqual(new Set(entries.map(item => item.name)), new Set(runtimeToolNames), 'stdio MCP must expose exactly its documented runtime profile');
    for (const name of ['skill_discover', 'skill_resolve', 'skill_load_v1', 'skill_load', 'skill_read_resource']) assert.ok(entries.some(item => item.name === name), `${name} must be present in the runtime profile`);
    for (const name of ['skill_load', 'skill_load_v1', 'skill_read_resource']) {
      const schema = entries.find(item => item.name === name)?.inputSchema.properties;
      assert.equal(schema?.id?.pattern, '^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$');
      assert.match(schema?.id?.description ?? '', /contentId/);
      assert.match(schema?.logicalId?.description ?? '', /package logicalId/);
    }

    const discovered = await request('tools/call', { name: 'skill_discover', arguments: { requiredSkill: 'gateway-identity' } });
    assert.equal(discovered?.isError, false);
    assert.equal((JSON.parse(discovered?.content?.[0]?.text ?? '{}') as { status?: string }).status, 'already-available');

    const resolved = await request('tools/call', { name: 'skill_resolve', arguments: { query: 'Native gateway identity schema fixture.' } });
    assert.equal(resolved?.isError, false);
    const shortlist = JSON.parse(resolved?.content?.[0]?.text ?? '{}') as { candidates?: { contentId: string; logicalId: string }[] };
    const candidate = shortlist.candidates?.find(item => item.contentId === skill.id);
    assert.ok(candidate, 'resolver should expose the exact content and package identities');

    const loaded = await request('tools/call', { name: 'skill_load_v1', arguments: { id: candidate!.contentId, logicalId: candidate!.logicalId } });
    assert.equal(loaded?.isError, false);
    assert.match(loaded?.content?.[0]?.text ?? '', /Native gateway identity schema fixture/);

    const compatibility = await request('tools/call', { name: 'skill_load', arguments: { id: candidate!.contentId, logicalId: candidate!.logicalId } });
    assert.equal(compatibility?.isError, false, 'the legacy tool name retains its exact-ID contract');
    assert.match(compatibility?.content?.[0]?.text ?? '', /Native gateway identity schema fixture/);

    const swapped = await request('tools/call', { name: 'skill_load_v1', arguments: { id: candidate!.logicalId, logicalId: candidate!.contentId } });
    assert.equal(swapped?.isError, true);
    assert.match(swapped?.content?.[0]?.text ?? '', /id is a package logicalId.*contentId as id/i);
    const displayName = await request('tools/call', { name: 'skill_load_v1', arguments: { id: 'gateway-identity' } });
    assert.equal(displayName?.isError, true);
    assert.match(displayName?.content?.[0]?.text ?? '', /exact contentId.*not a display name/i);
  }, 'runtime');
});

test('MCP pages large trusted skill packages without splitting Unicode or exceeding budget', async () => {
  const root = temp();
  const source = createSkill(root, 'large-skill', 'large-skill', 'Large MCP package instructions.');
  const instructions = `---\nname: large-skill\ndescription: Large MCP package instructions.\n---\n\n${'Follow every complete instruction. 🙂 漢字 '.repeat(3000)}`;
  writeFileSync(join(source, 'SKILL.md'), instructions);
  const home = join(temp(), 'mcp-large-skill-home');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  await withMcpSession(home, async request => {
    const session = JSON.parse((await request('tools/call', { name: 'skill_session_start', arguments: {} }))!.content![0]!.text!) as { sessionId: string };
    let offset: number | undefined;
    let page: { packageSha256: string; offset: number; chunk: string; nextOffset: number | null; totalCharacters: number; complete: boolean };
    let assembled = '';
    do {
      const text = (await request('tools/call', { name: 'skill_load_v1', arguments: { id: skill.id, sessionId: session.sessionId, ...(offset === undefined ? {} : { offset }) } }))!.content![0]!.text!;
      assert.ok(estimateTokens(text) <= 6000);
      page = JSON.parse(text) as typeof page;
      assert.equal(page.offset, assembled.length);
      assembled += page.chunk;
      if (!page.complete) { assert.ok(page.nextOffset !== null); offset = page.nextOffset!; }
    } while (!page.complete);
    assert.equal(assembled.length, page.totalCharacters);
    assert.equal(page.nextOffset, null);
    assert.equal(createHash('sha256').update(assembled).digest('hex'), page.packageSha256);
    assert.deepEqual(JSON.parse(assembled), loadTrustedSkill(skill.id, home));
    const receipt = JSON.parse((await request('tools/call', { name: 'skill_session_status', arguments: { sessionId: session.sessionId } }))!.content![0]!.text!) as { allReadsComplete: boolean };
    assert.equal(receipt.allReadsComplete, true);
  });
});

test('MCP memory proposals stay pending and invisible to search', () => {
  const home = join(temp(), 'mcp-memory-home');
  const call = (name: string, args: Record<string, string>, id: number) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve', '--admin'], {
    encoding: 'utf8', input: `${JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18'}})}\n${JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})}\n${JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:args}})}\n`, env: { ...process.env, HARNESS_BUDDY_HOME: home }
  });
  const proposal = call('memory_propose', {scope:'user',title:'Timezone preference',body:'The user prefers UTC.'}, 2);
  assert.equal(proposal.status, 0, proposal.stderr);
  const search = call('memory_search', {query:'UTC'}, 3);
  assert.equal(search.status, 0, search.stderr);
  const reply = JSON.parse(search.stdout.trim().split('\n').at(-1)!) as {result:{content:{text:string}[]}};
  assert.deepEqual(JSON.parse(reply.result.content[0]!.text), []);
});

test('MCP lets the harness create and review a skill without granting runtime trust', () => {
  const home = join(temp(), 'mcp-authored-skill-home');
  const run = (calls: Record<string, unknown>[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve', '--admin'], {
    encoding: 'utf8', input: `${withReceiptSession([{jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18'}},{jsonrpc:'2.0',method:'notifications/initialized'},...calls]).map(call => JSON.stringify(call)).join('\n')}\n`, env: { ...process.env, HARNESS_BUDDY_HOME: home }
  });
  const created = run([
    { jsonrpc:'2.0', id:2, method:'tools/list' },
    { jsonrpc:'2.0', id:3, method:'tools/call', params:{ name:'skill_create', arguments:{ name:'meeting-notes', description:'Turn a meeting into concise notes.', instructions:'# Meeting notes\n\nCapture decisions, owners, and dates.', resources:{ 'references/checklist.md':'Record decisions, owners, and dates.' } } } }
  ]);
  assert.equal(created.status, 0, created.stderr);
  const replies = created.stdout.trim().split('\n').map(line => JSON.parse(line) as { id:number; result?:{tools?:{name:string}[];content?:{text:string}[];isError?:boolean} });
  const listed = replies.find(reply => reply.id === 2)?.result?.tools ?? [];
  assert.ok(listed.some(tool => tool.name === 'skill_create'));
  assert.ok(listed.some(tool => tool.name === 'skill_review'));
  const skill = JSON.parse(replies.find(reply => reply.id === 3)?.result?.content?.[0]?.text ?? '{}') as {id:string;runtimeTrust:string;sha256:string;source?:string};
  assert.equal(skill.runtimeTrust, 'untrusted');
  assert.equal(skill.source, undefined);
  assert.match(skill.id, new RegExp(`^meeting-notes--${skill.sha256.slice(0,16)}$`));
  assert.deepEqual(getSkill(skill.id, home).resources, ['references/checklist.md']);
  assert.match(readFileSync(join(getSkill(skill.id, home).path, 'references/checklist.md'), 'utf8'), /Record decisions/);

  const checked = run([
    { jsonrpc:'2.0', id:4, method:'tools/call', params:{ name:'skill_review', arguments:{ id:skill.id } } },
    { jsonrpc:'2.0', id:5, method:'tools/call', params:{ name:'skill_load', arguments:{ id:skill.id } } }
  ]);
  const checks = checked.stdout.trim().split('\n').map(line => JSON.parse(line) as {id:number;result?:{content?:{text:string}[];isError?:boolean}});
  const assessment = JSON.parse(checks.find(reply => reply.id === 4)?.result?.content?.[0]?.text ?? '{}') as {runtimePermission:string;findings:{code:string}[]};
  assert.equal(assessment.runtimePermission, 'untrusted');
  assert.ok(assessment.findings.some(finding => finding.code === 'license-unknown'));
  assert.equal(checks.find(reply => reply.id === 5)?.result?.isError, true);

  trustSkill(skill.id, home);
  setSkillPermission(skill.id, 'supportingResources', true, home);
  const resourceReply = run([{ jsonrpc:'2.0', id:7, method:'tools/call', params:{ name:'skill_read_resource', arguments:{ id:skill.id, path:'references/checklist.md' } } }]);
  const resource = JSON.parse(resourceReply.stdout.trim().split('\n').at(-1)!) as {result?:{content?:{text?:string}[];isError?:boolean}};
  assert.equal(resource.result?.isError, false);
  assert.match(resource.result?.content?.[0]?.text ?? '', /Record decisions/);

  const unsafe = run([
    { jsonrpc:'2.0', id:8, method:'tools/call', params:{ name:'skill_create', arguments:{ name:'unsafe-resource', description:'Reject traversal paths.', instructions:'Keep paths relative.', resources:{ '../outside.md':'must not be written' } } } },
    { jsonrpc:'2.0', id:10, method:'tools/call', params:{ name:'skill_create', arguments:{ name:'unsafe-resource', description:'Reject protected paths.', instructions:'Keep package metadata separate.', resources:{ 'references/.GIT/config':'must not be written' } } } },
    { jsonrpc:'2.0', id:11, method:'tools/call', params:{ name:'skill_create', arguments:{ name:'unsafe-resource', description:'Bound resource size.', instructions:'Keep resources small.', resources:{ 'references/large.md':'x'.repeat(50_001) } } } },
    { jsonrpc:'2.0', id:12, method:'tools/call', params:{ name:'skill_create', arguments:{ name:'unsafe-resource', description:'Bound resource count.', instructions:'Keep resource count small.', resources:Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`references/${index}.md`, 'text'])) } } },
    { jsonrpc:'2.0', id:13, method:'tools/call', params:{ name:'skill_create', arguments:{ name:'unsafe-resource', description:'Bound total resource size.', instructions:'Keep total resource size small.', resources:{ 'references/a.md':'x'.repeat(40_000), 'references/b.md':'x'.repeat(40_000), 'references/c.md':'x'.repeat(40_000) } } } }
  ]);
  const unsafeReplies = unsafe.stdout.trim().split('\n').map(line => JSON.parse(line) as {id:number;result?:{isError?:boolean}});
  for (const id of [8, 10, 11, 12, 13]) assert.equal(unsafeReplies.find(reply => reply.id === id)?.result?.isError, true, `request ${id} must be rejected`);
  assert.equal(readdirSync(join(home, 'authored')).length, 1);

  const rejected = run([{ jsonrpc:'2.0', id:9, method:'tools/call', params:{ name:'skill_create', arguments:{ name:'secret-skill', description:'Must be rejected.', instructions:'-----BEGIN PRIVATE KEY-----' } } }]);
  const rejection = JSON.parse(rejected.stdout.trim().split('\n').at(-1)!) as {result?:{isError?:boolean}};
  assert.equal(rejection.result?.isError, true);
  assert.equal(readdirSync(join(home, 'authored')).length, 1);
});

test('MCP keeps legacy loads bounded and pages large permitted resources', async () => {
  const root = temp();
  const resource = 'y'.repeat(24_001);
  createSkill(root, 'oversized', 'oversized', 'A large capability.', { 'references/large.md': resource });
  const manifest = join(root, 'oversized', 'SKILL.md');
  writeFileSync(manifest, `${readFileSync(manifest, 'utf8')}\n${'x'.repeat(24_001)}`);
  const home = join(temp(), 'mcp-budget-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  setSkillPermission(skill.id, 'supportingResources', true, home);
  await withMcpSession(home, async request => {
    const session = JSON.parse((await request('tools/call', { name: 'skill_session_start', arguments: {} }))!.content![0]!.text!) as { sessionId: string };
    const legacy = await request('tools/call', { name: 'skill_load', arguments: { id: skill.id, sessionId: session.sessionId } });
    assert.equal(legacy?.isError, true);
    assert.match(legacy?.content?.[0]?.text ?? '', /6000-token per-call context budget/);
    let offset: number | undefined;
    let assembled = '';
    let expectedHash = '';
    let page: { resourceSha256: string; offset: number; chunk: string; nextOffset: number | null; complete: boolean };
    do {
      const text = (await request('tools/call', { name: 'skill_read_resource', arguments: { id: skill.id, path: 'references/large.md', sessionId: session.sessionId, ...(offset === undefined ? {} : { offset }) } }))!.content![0]!.text!;
      assert.ok(estimateTokens(text) <= 6000);
      page = JSON.parse(text) as typeof page;
      if (!expectedHash) expectedHash = page.resourceSha256;
      assert.equal(page.offset, assembled.length);
      assembled += page.chunk;
      if (!page.complete) { assert.ok(page.nextOffset !== null); offset = page.nextOffset!; }
    } while (!page.complete);
    assert.equal(assembled, resource);
    assert.equal(createHash('sha256').update(assembled).digest('hex'), expectedHash);
    const receipt = JSON.parse((await request('tools/call', { name: 'skill_session_status', arguments: { sessionId: session.sessionId } }))!.content![0]!.text!) as { allReadsComplete: boolean };
    assert.equal(receipt.allReadsComplete, true);
  });
});

test('MCP enforces per-call output budgets without exhausting long sessions and honors cancellation', () => {
  const root = temp();
  createSkill(root, 'mcp-session-budget', 'mcp-session-budget', 'A session budget fixture.');
  const manifest = join(root, 'mcp-session-budget', 'SKILL.md');
  writeFileSync(manifest, `${readFileSync(manifest, 'utf8')}\n${'b'.repeat(16_000)}`);
  const home = join(temp(), 'mcp-session-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve', '--admin'], {
    encoding: 'utf8',
    input: withReceiptSession([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'skill_load', arguments: { id: skill.id } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'skill_load', arguments: { id: skill.id } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'skill_search', arguments: { query: 'session budget fixture' } } },
      { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 4, reason: 'test cancellation' } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'skill_search', arguments: { query: 'session budget fixture' } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'skill_search', arguments: { query: 'session budget fixture' } } }
    ]).map(message => JSON.stringify(message)).join('\n') + '\n',
    env: { ...process.env, HARNESS_BUDDY_HOME: home }
  });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line) as { id: number; result?: { isError?: boolean; content?: { text?: string }[] } });
  assert.ok([2, 3].every(id => !replies.find(reply => reply.id === id)?.result?.isError));
  assert.equal(replies.filter(reply => reply.id === 4).length, 0);
  assert.equal(replies.find(reply => reply.id === 5)?.result?.isError, false);
  assert.equal(replies.find(reply => reply.id === 6)?.result?.isError, false);
});

test('MCP keeps a cancelled request ID retired and closes without a duplicate response', () => {
  const home = join(temp(), 'mcp-cancelled-id-data');
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve', '--admin'], {
    encoding: 'utf8',
    input: [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'skill_search', arguments: { query: 'cancelled id fixture' } } },
      { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 9, reason: 'fixture cancellation' } },
      { jsonrpc: '2.0', id: 9, method: 'ping' },
      { jsonrpc: '2.0', id: 10, method: 'ping' }
    ].map(message => JSON.stringify(message)).join('\n') + '\n',
    env: { ...process.env, HARNESS_BUDDY_HOME: home }
  });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { id: number; result?: unknown; error?: unknown });
  assert.equal(replies.some(reply => reply.id === 9), false);
  assert.equal(replies.some(reply => reply.id === 10), false);
  assert.match(result.stderr, /MCP session closed after request ID reuse\./);
});

test('MCP keeps numeric and string request IDs distinct, then closes on numeric reuse', () => {
  const home = join(temp(), 'mcp-id-types-data');
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve', '--admin'], {
    encoding: 'utf8',
    input: [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 7, method: 'ping' },
      { jsonrpc: '2.0', id: '7', method: 'ping' },
      { jsonrpc: '2.0', id: 7, method: 'ping' },
      { jsonrpc: '2.0', id: 8, method: 'ping' }
    ].map(message => JSON.stringify(message)).join('\n') + '\n',
    env: { ...process.env, HARNESS_BUDDY_HOME: home }
  });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { id: string | number; result?: unknown });
  assert.equal(replies.filter(reply => reply.id === 7).length, 1);
  assert.equal(replies.filter(reply => reply.id === '7').length, 1);
  assert.equal(replies.some(reply => reply.id === 8), false);
});

test('MCP rejects null, fractional, and unsafe-integer request IDs', () => {
  const home = join(temp(), 'mcp-invalid-id-shape-data');
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve', '--admin'], {
    encoding: 'utf8',
    input: [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: null, method: 'ping' },
      { jsonrpc: '2.0', id: 1.5, method: 'ping' },
      { jsonrpc: '2.0', id: 9007199254740992, method: 'ping' },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { jsonrpc: '2.0', id: '2', method: 'ping' }
    ].map(message => JSON.stringify(message)).join('\n') + '\n',
    env: { ...process.env, HARNESS_BUDDY_HOME: home }
  });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { id: string | number | null; error?: { code?: number }; result?: unknown });
  assert.equal(replies.filter(reply => reply.id === null && reply.error?.code === -32600).length, 1);
  assert.equal(replies.filter(reply => reply.id === 1.5 && reply.error?.code === -32600).length, 1);
  assert.equal(replies.filter(reply => reply.id === 9007199254740992 && reply.error?.code === -32600).length, 1);
  assert.ok(replies.find(reply => reply.id === 2)?.result !== undefined);
  assert.ok(replies.find(reply => reply.id === '2')?.result !== undefined);
});

test('MCP closes on cross-method duplicate IDs without an ambiguous response and drains admitted work', () => {
  const home = join(temp(), 'mcp-cross-method-id-data');
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve', '--admin'], {
    encoding: 'utf8',
    input: [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 'same-id', method: 'tools/call', params: { name: 'skill_search', arguments: { query: 'correlation fixture' } } },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { jsonrpc: '2.0', id: 'same-id', method: 'ping' },
      { jsonrpc: '2.0', id: 3, method: 'ping' }
    ].map(message => JSON.stringify(message)).join('\n') + '\n',
    env: { ...process.env, HARNESS_BUDDY_HOME: home }
  });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { id: string | number; result?: unknown; error?: unknown });
  assert.equal(replies.filter(reply => reply.id === 'same-id').length, 1);
  assert.ok(replies.find(reply => reply.id === 'same-id')?.result !== undefined);
  assert.ok(replies.find(reply => reply.id === 2)?.result !== undefined);
  assert.equal(replies.some(reply => reply.id === 3), false);
  assert.match(result.stderr, /MCP session closed after request ID reuse\./);
});

test('MCP reserves a valid ID before rejecting a malformed JSON-RPC request', () => {
  const home = join(temp(), 'mcp-malformed-id-data');
  for (const malformed of [
    { jsonrpc: '2.0', id: 'reserved-id', method: 17 },
    { jsonrpc: '1.0', id: 'reserved-id', method: 'ping' }
  ]) {
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve', '--admin'], {
      encoding: 'utf8',
      input: [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 'reserved-id', method: 'ping' },
        malformed,
        { jsonrpc: '2.0', id: 2, method: 'ping' }
      ].map(message => JSON.stringify(message)).join('\n') + '\n',
      env: { ...process.env, HARNESS_BUDDY_HOME: home }
    });
    assert.equal(result.status, 0, result.stderr);
    const replies = result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { id: string | number; result?: unknown; error?: unknown });
    assert.equal(replies.filter(reply => reply.id === 'reserved-id').length, 1);
    assert.ok(replies.find(reply => reply.id === 'reserved-id')?.result !== undefined);
    assert.equal(replies.some(reply => reply.id === 2), false);
    assert.match(result.stderr, /MCP session closed after request ID reuse\./);
  }
});

test('MCP caps concurrent workers for distinct request IDs', () => {
  const root = temp();
  createSkill(root, 'mcp-concurrency', 'mcp-concurrency', 'Bound concurrent MCP request work.');
  const home = join(temp(), 'mcp-concurrency-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  const calls = Array.from({ length: 14 }, (_, index) => 10 + index).map(id => ({
    jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'skill_load', arguments: { id: skill.id } }
  }));
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve', '--admin'], {
    encoding: 'utf8',
    input: withReceiptSession([{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, { jsonrpc: '2.0', method: 'notifications/initialized' }, ...calls]).map(message => JSON.stringify(message)).join('\n') + '\n',
    env: { ...process.env, HARNESS_BUDDY_HOME: home }
  });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line) as { error?: { message: string } });
  assert.ok(replies.some(reply => reply.error?.message === 'Too many concurrent tool calls.'));
});
