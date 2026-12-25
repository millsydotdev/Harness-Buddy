import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { parseJsoncObject } from './native_config.js';
import { connectOpenCodeMcp } from './opencode_setup.js';

test('OpenCode setup preserves V1 and V2 shape, environment, comments, and exact launcher authority', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hb-opencode-schema-')));
  try {
    const path = join(home, 'opencode.jsonc');
    const launch = { command: '/qualified/node', args: ['/qualified/cli.js', 'mcp', 'serve'], env: { HARNESS_BUDDY_HOME: join(home, 'registry') } };
    const write = (target: string, content: string, mode: number) => writeFileSync(target, content, { mode });
    const env = { OPENCODE_CONFIG: path };
    for (const [schema, initial] of [
      ['v1', '{ "mcp": { /* retain peer */ "peer": { "type":"remote", "url":"https://example.test/mcp" } } }'],
      ['v2', '{ "mcp": { "timeout": {"startup": 123}, "servers": { /* retain peer */ "peer": { "type":"remote", "url":"https://example.test/mcp" } } } }'],
    ] as const) {
      writeFileSync(path, initial);
      assert.equal(connectOpenCodeMcp(home, launch, true, write, env).action, 'would-add');
      assert.equal(readFileSync(path, 'utf8'), initial);
      const result = connectOpenCodeMcp(home, launch, false, write, env);
      assert.equal(result.action, 'added');
      assert.equal(result.schema, schema);
      const source = readFileSync(path, 'utf8');
      assert.match(source, /retain peer/);
      const mcp = parseJsoncObject(source).mcp as Record<string, unknown>;
      const servers = schema === 'v1' ? mcp : mcp.servers as Record<string, unknown>;
      assert.deepEqual(servers['harness-buddy'], { type: 'local', command: [launch.command, ...launch.args], environment: launch.env });
      assert.deepEqual(servers.peer, { type: 'remote', url: 'https://example.test/mcp' });
      if (schema === 'v1') assert.equal(Object.hasOwn(mcp, 'servers'), false);
      else assert.deepEqual(mcp.timeout, { startup: 123 });
      assert.equal(connectOpenCodeMcp(home, launch, false, write, env).action, 'already-configured');
      assert.equal(readFileSync(path, 'utf8'), source);
    }
    const managed = { type: 'local', command: [launch.command, ...launch.args], environment: launch.env };
    for (const [schema, flags, expected] of [
      ['v2', { enabled: true }, 'error'], ['v2', { disabled: true }, 'error'],
      ['v2', { disabled: false }, 'already-configured'], ['v1', { enabled: true }, 'already-configured'],
      ['v1', { enabled: false }, 'error'], ['v1', { disabled: false }, 'error'],
    ] as const) {
      const servers = { 'harness-buddy': { ...managed, ...flags } };
      const source = JSON.stringify({ mcp: schema === 'v2' ? { servers } : servers });
      writeFileSync(path, source);
      assert.equal(connectOpenCodeMcp(home, launch, false, write, env).action, expected);
      assert.equal(readFileSync(path, 'utf8'), source);
    }
    const legacy = { type: 'local', command: [launch.command, ...launch.args], env: launch.env };
    writeFileSync(path, JSON.stringify({ mcp: { servers: { 'harness-buddy': legacy } } }));
    assert.equal(connectOpenCodeMcp(home, launch, true, write, env).action, 'would-update');
    assert.equal(connectOpenCodeMcp(home, launch, false, write, env).action, 'updated');
    assert.equal(connectOpenCodeMcp(home, launch, false, write, env).action, 'already-configured');
    for (const source of [
      '{"mcp": {"servers": {}, "flat": {"type":"local","command":["other"]}}}',
      '{"mcp": {"servers": []}}',
      '{"mcp": {"servers": {"harness-buddy":{"type":"local","command":["other"],"env":{}}}}}',
      '{"mcp": {"servers": {"x": {}, "x": {}}}}',
      '{}',
    ]) {
      writeFileSync(path, source);
      assert.equal(connectOpenCodeMcp(home, launch, false, write, env).action, 'error');
      assert.equal(readFileSync(path, 'utf8'), source);
    }
    assert.equal(connectOpenCodeMcp(home, launch, false, write, { ...env, HARNESS_BUDDY_OPENCODE_SCHEMA: 'v1' }).action, 'added');
    assert.equal(connectOpenCodeMcp(home, launch, false, write, { ...env, HARNESS_BUDDY_OPENCODE_SCHEMA: 'v2' }).action, 'error');
    const defaultRoot = join(home, 'xdg/opencode'); mkdirSync(defaultRoot, { recursive: true });
    writeFileSync(join(defaultRoot, 'opencode.json'), '{}');
    writeFileSync(join(defaultRoot, 'opencode.jsonc'), '{}');
    assert.equal(connectOpenCodeMcp(home, launch, false, write, { XDG_CONFIG_HOME: dirname(defaultRoot) }).action, 'error');
    const link = join(home, 'linked.jsonc'); symlinkSync(path, link, 'file');
    assert.equal(connectOpenCodeMcp(home, launch, false, write, { OPENCODE_CONFIG: link }).action, 'error');
    assert.equal(connectOpenCodeMcp(home, launch, false, write, { ...env, OPENCODE_CONFIG_CONTENT: '{}' }).action, 'error');
  } finally { rmSync(home, { recursive: true, force: true }); }
});
