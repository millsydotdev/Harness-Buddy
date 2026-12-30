import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('OpenCode visibility inspection reports effective permissions without skill contents', { skip: process.platform === 'win32' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'hb-visibility-inspect-'));
  try {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const executable = join(bin, 'opencode');
    writeFileSync(executable, '#!/usr/bin/env node\n' + [
      "const http = require('node:http');",
      "const args = process.argv.slice(2);",
      "if (args[0] === 'debug' && args[1] === 'agents') {",
      "  const mode = require('node:fs').readFileSync(require('node:path').join(__dirname, '.test-mode'), 'utf8');",
      "  const permissions = mode === 'unknown' ? [{ action: 'skill', resource: '*' }]",
      "    : mode === 'restricted' ? [{ action: '*', resource: '*', effect: 'allow' }, { action: 'skill', resource: '*', effect: 'deny' }, { action: 'skill', resource: 'harness-buddy', effect: 'allow' }]",
      "    : mode === 'ask' ? [{ action: 'skill', resource: '*', effect: 'deny' }, { action: 'skill', resource: 'harness-buddy', effect: 'ask' }]",
      "    : [{ action: '*', resource: '*', effect: 'allow' }, { action: 'skill', resource: '*', effect: 'allow' }];",
      "  process.stdout.write(JSON.stringify([{ id: 'build', permissions }]));",
      "  process.exit(0);",
      "}",
      "if (args[0] === 'serve') {",
      "  const password = 'test-password';",
      "  const server = http.createServer((request, response) => {",
      "    if (request.headers.authorization !== 'Basic ' + Buffer.from('opencode:' + password).toString('base64')) { response.writeHead(401); response.end(); return; }",
      "    if (request.url?.startsWith('/api/skill')) {",
      "      const mode = require('node:fs').readFileSync(require('node:path').join(__dirname, '.test-mode'), 'utf8');",
      "      const skills = mode === 'disabled' ? [] : [{ id: 'harness-buddy', name: 'harness-buddy', description: 'Gateway', content: 'private' }, { id: 'private-skill', name: 'private-skill', description: 'Private', content: 'secret' }, { id: 'another-skill', name: 'another-skill', description: 'Another', content: 'secret' }];",
      "      response.writeHead(200, { 'content-type': 'application/json' });",
      "      response.end(JSON.stringify({ data: skills }));",
      "      return;",
      "    }",
      "    response.writeHead(404); response.end();",
      "  });",
      "  server.listen(0, '127.0.0.1', () => {",
      "    const port = server.address().port;",
      "    process.stdout.write('server listening on http://127.0.0.1:' + port + '\\n');",
      "    process.stdout.write('server password ' + password + '\\n');",
      "  });",
      "} else process.exit(1);"
    ].join('\n'));
    chmodSync(executable, 0o700);
    const run = (mode: string, extra: string[] = []) => {
      writeFileSync(join(bin, '.test-mode'), mode);
      return spawnSync(process.execPath, [
        join(process.cwd(), 'dist/cli.js'), 'harness', 'visibility', 'opencode', '--inspect', '--agent', 'build', '--project', root, '--json', ...extra
      ], { cwd: process.cwd(), encoding: 'utf8', env: { HOME: root, PATH: bin, HARNESS_BUDDY_HOME: join(root, 'data') } });
    };
    const open = run('open');
    assert.equal(open.status, 0, `${open.stderr}\n${open.stdout}`);
    const unrestricted = JSON.parse(open.stdout);
    assert.equal(unrestricted.status, 'other-skills-permitted');
    assert.equal(unrestricted.discoveredSkills, 3);
    assert.equal(unrestricted.otherPermittedSkills, 2);
    assert.equal(unrestricted.gatewayPermission, 'allow');
    assert.doesNotMatch(open.stdout, /private-skill|another-skill|secret/);
    const restricted = run('restricted');
    assert.equal(restricted.status, 0, restricted.stderr);
    assert.equal(JSON.parse(restricted.stdout).status, 'gateway-only');
    assert.equal(JSON.parse(run('ask').stdout).status, 'gateway-requires-approval');
    assert.equal(JSON.parse(run('unknown').stdout).status, 'indeterminate');
    assert.equal(JSON.parse(run('disabled').stdout).status, 'gateway-unavailable');
    assert.notEqual(run('restricted', ['--apply']).status, 0);
    assert.deepEqual(readdirSync(root), ['bin']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
