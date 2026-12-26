import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, test } from 'node:test';
import { readRegistry } from './store.js';
import { reviewSkill } from './review.js';
import { tools } from './tool_catalog.js';

const temporaryDirectories: string[] = [];
export const temp = (): string => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'harness-buddy-test-')));
  temporaryDirectories.push(path);
  return path;
};

export const testSessionId = '123e4567-e89b-42d3-a456-426614174000';
export function withReceiptSession(messages: Record<string, unknown>[]): Record<string, unknown>[] {
  const reads = messages.filter(message => {
    const params = message.params as { name?: string; arguments?: Record<string, unknown> } | undefined;
    return message.method === 'tools/call' && ['skill_load', 'skill_load_v1', 'skill_read_resource'].includes(params?.name ?? '');
  });
  if (!reads.length || reads.every(message => ((message.params as { arguments?: Record<string, unknown> }).arguments?.sessionId))) return messages;
  const initialized = messages.findIndex(message => message.method === 'initialize');
  const result = messages.map(message => {
    const params = message.params as { name?: string; arguments?: Record<string, unknown> } | undefined;
    if (message.method !== 'tools/call' || !['skill_load', 'skill_load_v1', 'skill_read_resource'].includes(params?.name ?? '')) return message;
    return { ...message, params: { ...params, arguments: { ...params?.arguments, sessionId: testSessionId } } };
  });
  result.splice(initialized + 1, 0, { jsonrpc: '2.0', id: 70000, method: 'tools/call', params: { name: 'skill_session_start', arguments: { sessionId: testSessionId } } });
  return result;
}
afterEach(() => { for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true }); });

export async function withMcpSession(home: string, run: (request: (method: string, params?: Record<string, unknown>) => Promise<{ content?: { text?: string }[]; isError?: boolean } | undefined>) => Promise<void>): Promise<void> {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(process.cwd(), 'dist/cli.js'), 'mcp', 'serve', '--admin'], { cwd: temp(), env: { ...process.env, HARNESS_BUDDY_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout });
  const replies = lines[Symbol.asyncIterator]();
  let requestId = 0;
  const request = async (method: string, params?: Record<string, unknown>) => {
    const id = ++requestId;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`);
    const line = await replies.next();
    assert.equal(line.done, false);
    const reply = JSON.parse(line.value) as { id: number; result?: { content?: { text?: string }[]; isError?: boolean } };
    assert.equal(reply.id, id);
    return reply.result;
  };
  try {
    await request('initialize', { protocolVersion: '2025-06-18' });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    await run(request);
  } finally {
    lines.close();
    child.kill();
  }
}

export function createSkill(root: string, directory: string, name: string, description: string, extra: Record<string, string> = {}): string {
  const target = join(root, directory);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${description}\n`);
  for (const [path, content] of Object.entries(extra)) {
    mkdirSync(dirname(join(target, path)), { recursive: true });
    writeFileSync(join(target, path), content);
  }
  return target;
}

export function tarFile(name: string, content: string): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100); header.write('0000644\0', 100, 8); header.write('0000000\0', 108, 8); header.write('0000000\0', 116, 8);
  header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12); header.write('00000000000\0', 136, 12); header.fill(32, 148, 156);
  header[156] = 48; header.write('ustar\0', 257, 6); header.write('00', 263, 2);
  let checksum = 0; for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  const bytes = Buffer.from(content); const padded = Buffer.alloc(Math.ceil(bytes.length / 512) * 512); bytes.copy(padded);
  return gzipSync(Buffer.concat([header, padded, Buffer.alloc(1024)]));
}


// Distinguish a fixture eligibility failure from transaction/approval policy
// failures without changing any of the authority predicates in production.
export function assertRuntimeMigrationFixture(id: string, home: string): void {
  const skill = readRegistry(home).skills.find(row => row.id === id);
  const assessment = reviewSkill(id, home);
  assert.deepEqual({
    trust: skill?.runtimeTrust,
    digestMatches: skill?.sha256 === assessment.sha256,
    eligible: assessment.localRuntimeEligible,
    risk: assessment.risk,
    documentationOnly: assessment.documentationOnly,
    executableCount: assessment.executableResources.length,
  }, { trust: 'untrusted', digestMatches: true, eligible: true, risk: 'low', documentationOnly: true, executableCount: 0 },
  JSON.stringify({ fixture: id, provenance: assessment.provenance, sources: assessment.sources, findings: assessment.findings.map(row => row.code), reviewReasons: skill?.reviewReasons }));
}
