import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { opencodeGatewayVisibility } from './opencode_visibility.js';

function fixture() {
  // macOS may expose the temporary directory through a /var -> /private/var alias.
  // These fixtures exercise canonical paths, so anchor them at the physical root.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-opencode-visibility-')));
  const home = join(root, 'home');
  const data = join(root, 'data');
  const config = join(home, '.config', 'opencode');
  mkdirSync(join(config, 'skills', 'harness-buddy'), { recursive: true });
  writeFileSync(join(config, 'skills', 'harness-buddy', 'SKILL.md'), '---\nname: harness-buddy\ndescription: Gateway.\n---\n<!-- harness-buddy -->\n');
  return { root, home, data, config };
}

test('OpenCode visibility is a read-only global preview and reports the permission format', () => {
  const f = fixture();
  try {
    const path = join(f.config, 'opencode.json');
    const original = '{\n  "permission": { "edit": "ask" },\n  "mcp": { "timeout": 10000 }\n}\n';
    writeFileSync(path, original);
    const result = opencodeGatewayVisibility({ userHome: f.home });
    assert.equal(result.scope, 'global');
    assert.equal(result.state, 'preview');
    assert.equal(result.desiredVisibility, 'gateway-only');
    assert.equal(result.runtimeState, 'unobserved');
    assert.equal(result.permissionFormat, 'legacy');
    assert.equal(result.applyAvailable, false);
    assert.equal(readFileSync(path, 'utf8'), original);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('OpenCode visibility still rejects an explicit config-file or project-directory symlink', { skip: process.platform === 'win32' ? 'POSIX symlink fixture is unavailable on Windows' : false }, () => {
  const f = fixture();
  try {
    // Canonicalize this negative fixture independently so it exercises the
    // intended file/directory symlink rejection even when tmpdir() is /var.
    const root = realpathSync(f.root);
    const home = join(root, 'home');
    const configDir = join(home, '.config', 'opencode');
    const config = join(configDir, 'opencode.json');
    const outside = join(root, 'outside.json');
    mkdirSync(join(configDir, 'skills', 'harness-buddy'), { recursive: true });
    writeFileSync(join(configDir, 'skills', 'harness-buddy', 'SKILL.md'), '---\nname: harness-buddy\ndescription: Gateway.\n---\n<!-- harness-buddy -->\n');
    writeFileSync(outside, '{}\n');
    symlinkSync(outside, config);
    assert.throws(() => opencodeGatewayVisibility({ userHome: home }), /linked, non-regular, or too large/);
    rmSync(config);

    const project = join(root, 'real-project');
    const linkedProject = join(root, 'linked-project');
    mkdirSync(project);
    symlinkSync(project, linkedProject, 'dir');
    assert.throws(() => opencodeGatewayVisibility({ userHome: home, projectDir: linkedProject }), /existing canonical directory/);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('OpenCode visibility refuses ambiguous config and preserves JSONC comments and user bytes', () => {
  const f = fixture();
  try {
    const json = join(f.config, 'opencode.json');
    const jsonc = join(f.config, 'opencode.jsonc');
    const commented = '{\n  // Keep this comment\n  "permissions": [{"action":"skill","resource":"*","effect":"deny"}]\n}\n';
    writeFileSync(jsonc, commented);
    const result = opencodeGatewayVisibility({ userHome: f.home });
    assert.equal(result.permissionFormat, 'ordered-v2');
    assert.equal(result.state, 'preview');
    assert.equal(readFileSync(jsonc, 'utf8'), commented);
    writeFileSync(json, '{}\n');
    assert.throws(() => opencodeGatewayVisibility({ userHome: f.home }), /Both OpenCode JSON and JSONC/);
    assert.equal(readFileSync(jsonc, 'utf8'), commented);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('OpenCode project visibility previews scoped permissions and leaves MCP/user config untouched', () => {
  const f = fixture();
  try {
    const project = join(f.root, 'project');
    const gateway = join(project, '.agents', 'skills', 'harness-buddy');
    mkdirSync(gateway, { recursive: true });
    writeFileSync(join(gateway, 'SKILL.md'), '---\nname: harness-buddy\ndescription: Gateway.\n---\n<!-- harness-buddy -->\n');
    const path = join(project, 'opencode.json');
    const original = '{\n  "mcp": {"other": {"type":"local"}}\n}\n';
    writeFileSync(path, original);
    const result = opencodeGatewayVisibility({ userHome: f.home, projectDir: project });
    assert.equal(result.scope, 'project');
    assert.equal(result.state, 'preview');
    assert.equal(result.mcpConfiguration, 'managed separately by the qualified OpenCode setup flow');
    assert.equal(readFileSync(path, 'utf8'), original);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('OpenCode visibility CLI keeps apply and restore unavailable until the safe writer lease exists', () => {
  const f = fixture();
  try {
    const path = join(f.config, 'opencode.json');
    writeFileSync(path, '{}\n');
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: f.home, HARNESS_BUDDY_HOME: f.data };
    delete env.OPENCODE_CONFIG;
    delete env.OPENCODE_CONFIG_DIR;
    const project = join(f.root, 'project');
    mkdirSync(join(project, '.agents', 'skills', 'harness-buddy'), { recursive: true });
    writeFileSync(join(project, '.agents', 'skills', 'harness-buddy', 'SKILL.md'), '---\nname: harness-buddy\ndescription: Gateway.\n---\n<!-- harness-buddy -->\n');
    const run = (mode: string) => spawnSync(process.execPath, [join(process.cwd(), 'dist/cli.js'), 'harness', 'visibility', 'opencode', mode, '--project', project, '--json'], { env, encoding: 'utf8' });
    const preview = run('--dry-run');
    assert.equal(preview.status, 0, preview.stderr);
    assert.equal(JSON.parse(preview.stdout).applyAvailable, false);
    for (const mode of ['--apply', '--restore']) {
      const result = run(mode);
      assert.notEqual(result.status, 0);
      assert.match(`${result.stdout}\n${result.stderr}`, /preview-only until its configuration writer has a native transaction lease/i);
      assert.equal(readFileSync(path, 'utf8'), '{}\n');
    }
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
