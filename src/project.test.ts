import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { initializeProject } from './project.js';

const temporaryDirectories: string[] = [];
const temp = (): string => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'harness-buddy-project-test-')));
  temporaryDirectories.push(path);
  return path;
};
afterEach(() => { for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true }); });
// This fixture intentionally tests HB configuration without accessing the real
// account or launching any actual external host binary.
function isolatedHostEnvironment(harnessHome: string, codexHome: string, library: string, skillRoot: string): NodeJS.ProcessEnv {
  return { ...process.env, HOME: harnessHome, USERPROFILE: harnessHome, HARNESS_BUDDY_HOME: library,
    HARNESS_BUDDY_SKILL_ROOTS: skillRoot, CODEX_HOME: codexHome, CODEX_CLI_PATH: join(codexHome, 'missing-fixture-codex'),
    CLAUDE_CONFIG_DIR: undefined, XDG_CONFIG_HOME: join(harnessHome, '.config'), APPDATA: join(harnessHome, 'AppData/Roaming'),
    GOOSE_PATH_ROOT: undefined, PI_CODING_AGENT_DIR: join(harnessHome, '.pi/agent'),
    OPENCODE_CONFIG: undefined, OPENCODE_CONFIG_DIR: undefined, OPENCODE_CONFIG_CONTENT: undefined, HARNESS_BUDDY_OPENCODE_SCHEMA: undefined,
    FREEBUFF_APP_VERSION: undefined, FREEBUFF_GIT_DIR: undefined, FREEBUFF_BUN: undefined, FREEBUFF_DESKTOP_STATE_PATH: undefined,
    CLAUDECODE: undefined, CLAUDE_CODE_ENTRYPOINT: undefined, GEMINI_CLI: undefined, CODEX_ACTIVE: undefined, HARNESS_BUDDY_DISABLED_ADAPTERS: undefined };
}


test('project init preserves AGENTS.md, supports dry-run, and updates idempotently', () => {
  const root = temp();
  const file = join(root, 'AGENTS.md');
  const original = '# Existing project guidance\n\nKeep this text.\n';
  writeFileSync(file, original);

  assert.equal(initializeProject(root, true).action, 'update');
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.equal(initializeProject(root).action, 'update');
  const configured = readFileSync(file, 'utf8');
  assert.ok(configured.startsWith(original));
  assert.equal(configured.split('<!-- harness-buddy:begin -->').length - 1, 1);
  assert.match(configured, /skill_resolve/);
  assert.match(configured, /native discovery and activation tools first/);
  assert.match(configured, /native loading does not require a Harness Buddy receipt/);
  assert.match(configured, /skill_load_v1/);
  assert.match(configured, /current worker completes its assigned scope/);
  assert.match(configured, /User-authorized or parent-authorized delegation/);
  assert.match(configured, /Harness Buddy does not dispatch agents or grant delegation/);
  assert.match(configured, /never submit raw task prompts/);
  assert.doesNotMatch(configured, /delegation and agent dispatch are disabled/);
  assert.match(configured, /applying the complete instructions from each selected skill/);
  assert.doesNotMatch(configured, /memory_search|memory_propose/);
  assert.equal(initializeProject(root).action, 'unchanged');
  assert.equal(readFileSync(file, 'utf8'), configured);
});

test('project init creates AGENTS.md and rejects malformed managed markers', () => {
  const root = temp();
  assert.equal(initializeProject(root).action, 'create');
  assert.equal(existsSync(join(root, 'AGENTS.md')), true);
  const broken = temp();
  writeFileSync(join(broken, 'AGENTS.md'), '<!-- harness-buddy:begin -->\n');
  assert.throws(() => initializeProject(broken), /incomplete or duplicated/);
  const outOfOrder = temp();
  writeFileSync(join(outOfOrder, 'AGENTS.md'), '<!-- harness-buddy:end -->\n<!-- harness-buddy:begin -->\n');
  assert.throws(() => initializeProject(outOfOrder), /incomplete or duplicated/);
});

test('init configures only the active Freebuff harness and leaves Codex, Claude, and Gemini untouched', () => {
  const root = temp();
  const harnessHome = temp();
  const codexHome = temp();
  const library = join(temp(), 'data');
  mkdirSync(join(harnessHome, '.claude'), { recursive: true });
  mkdirSync(join(harnessHome, '.gemini'), { recursive: true });
  writeFileSync(join(harnessHome, '.claude/CLAUDE.md'), '# keep claude\n');
  writeFileSync(join(harnessHome, '.gemini/GEMINI.md'), '# keep gemini\n');
  const cli = join(process.cwd(), 'dist/cli.js');
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'init', '--json'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...isolatedHostEnvironment(harnessHome, codexHome, library, temp()), FREEBUFF_APP_VERSION: '0.0.211' }
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout) as { activeHarness: string; codexMcp: { connected: boolean }; harnessMcp: { harness: string }[]; userGateways: unknown[]; promptHooks: unknown[] };
  assert.equal(output.activeHarness, 'freebuff');
  assert.equal(output.codexMcp.connected, false);
  assert.deepEqual(output.harnessMcp.map(item => item.harness), ['freebuff']);
  assert.deepEqual(output.userGateways, []);
  assert.deepEqual(output.promptHooks, []);
  assert.equal(existsSync(join(codexHome, 'AGENTS.md')), false);
  assert.equal(existsSync(join(codexHome, 'hooks.json')), false);
  assert.equal(readFileSync(join(harnessHome, '.claude/CLAUDE.md'), 'utf8'), '# keep claude\n');
  assert.equal(readFileSync(join(harnessHome, '.gemini/GEMINI.md'), 'utf8'), '# keep gemini\n');
  assert.equal(existsSync(join(harnessHome, '.claude.json')), false);
  assert.equal(existsSync(join(harnessHome, '.gemini/settings.json')), false);
  assert.equal(existsSync(join(harnessHome, '.claude/skills')), false);
  assert.equal(existsSync(join(harnessHome, '.gemini/config/skills')), false);
});

test('project init initializes the shared library on first use and dry-run leaves both untouched', () => {
  const root = temp();
  const home = join(temp(), 'library');
  const codexHome = temp();
  const harnessHome = temp();
  mkdirSync(join(harnessHome, '.claude'));
  const sourceRoot = join(temp(), 'skills');
  const sourceSkill = join(sourceRoot, 'example-skill');
  mkdirSync(sourceSkill, { recursive: true });
  writeFileSync(join(sourceSkill, 'SKILL.md'), '---\nname: example-skill\ndescription: A test package for first-time setup.\n---\n\n# Example\n');
  const cli = join(process.cwd(), 'dist/cli.js');
  const run = (...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'init', '--project', ...args, '--json'], {
    cwd: root,
    encoding: 'utf8',
    env: isolatedHostEnvironment(harnessHome, codexHome, home, sourceRoot)
  });

  const preview = run('--dry-run', '--all');
  assert.equal(preview.status, 0, preview.stderr);
  const previewJson = JSON.parse(preview.stdout);
  assert.equal(previewJson.action, 'create');
  assert.equal(previewJson.skills.discovered, 1);
  assert.equal(previewJson.harnessMcp.find((item: {harness:string}) => item.harness === 'claude').action, 'would-add');
  assert.ok(previewJson.harnessMcp.some((item: {harness:string}) => item.harness === 'freebuff'));
  assert.equal(existsSync(join(harnessHome, '.claude.json')), false);
  assert.equal(existsSync(home), false);
  assert.equal(existsSync(join(codexHome, 'config.toml')), false);
  assert.equal(existsSync(join(root, 'AGENTS.md')), false);

  const applied = run('--all');
  assert.equal(applied.status, 0, applied.stderr);
  const appliedJson = JSON.parse(applied.stdout);
  assert.equal(appliedJson.libraryInitialized, true);
  assert.equal(appliedJson.imported, 1);
  assert.ok(appliedJson.userGateways.some((item: {harness:string}) => item.harness === 'claude'));
  assert.deepEqual(appliedJson.promptHooks, []);
  assert.equal(appliedJson.hooksRequested, false);
  assert.equal(existsSync(join(harnessHome, '.claude/settings.json')), false);
  assert.equal(existsSync(join(codexHome, 'hooks.json')), false);
  assert.deepEqual(appliedJson.harnessMcp.map((item: {harness:string}) => item.harness), ['antigravity', 'gemini', 'claude', 'cursor', 'pi', 'opencode', 'freebuff', 'goose']);
  assert.equal(typeof appliedJson.codexGateway.connected, 'boolean');
  const codexMcp = appliedJson.codexMcp;
  assert.equal(typeof codexMcp.connected, 'boolean');
  const claudeMcp = appliedJson.harnessMcp.find((item: {harness:string}) => item.harness === 'claude');
  assert.equal(claudeMcp.action, 'added');
  assert.deepEqual(JSON.parse(readFileSync(join(harnessHome, '.claude.json'), 'utf8')).mcpServers['harness-buddy'].args, [cli, 'mcp', 'serve']);
  const mcp = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'mcp', 'serve', '--admin'], {
    cwd: root, encoding: 'utf8',
    input: `${JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18'}})}\n${JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})}\n${JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/list'})}\n`,
    env: isolatedHostEnvironment(harnessHome, codexHome, home, sourceRoot)
  });
  const mcpReply = JSON.parse(mcp.stdout.trim().split('\n').at(-1)!) as {result:{tools:{name:string}[]}};
  assert.ok(mcpReply.result.tools.some(tool => tool.name === 'skill_create'));
  assert.ok(mcpReply.result.tools.some(tool => tool.name === 'skill_review'));
  assert.equal(JSON.parse(readFileSync(join(home, 'registry.json'), 'utf8')).version, 4);
  assert.match(readFileSync(join(root, 'AGENTS.md'), 'utf8'), /Harness Buddy/);
  const rerun = JSON.parse(run('--all').stdout);
  assert.equal(rerun.action, 'unchanged');
  if (codexMcp.connected) assert.equal(rerun.codexMcp.alreadyConfigured, true);
  const opted = run('--all', '--enable-hooks');
  assert.equal(opted.status, 0, opted.stderr);
  const optedJson = JSON.parse(opted.stdout);
  assert.equal(optedJson.hooksRequested, true);
  assert.deepEqual(optedJson.promptHooks.map((item: {harness:string}) => item.harness), ['claude', 'gemini']);
  assert.ok(JSON.parse(readFileSync(join(harnessHome, '.claude/settings.json'), 'utf8')).hooks.UserPromptSubmit);
  assert.ok(JSON.parse(readFileSync(join(codexHome, 'hooks.json'), 'utf8')).hooks.UserPromptSubmit);
});
