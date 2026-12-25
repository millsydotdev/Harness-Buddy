import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { piAgentDirectory, gooseConfigDirectory, activeGooseConfigDirectory } from './host_config_paths.js';
import { connectHarnessMcpAll, harnessStatus, connectGuardHooksAll, disconnectGuardHooksAll } from './harness.js';
import { discoverMcpConfigurations } from './mcp_discovery.js';

test('Goose root and XDG precedence and absolute-only override', () => {
  const home = join(tmpdir(), 'authored-home');
  const root = join(home, 'goose-root');
  const xdg = join(home, 'xdg');
  assert.equal(gooseConfigDirectory(home, { goosePathRoot: root, xdgConfigHome: xdg }, 'linux'), join(root, 'config'));
  assert.equal(gooseConfigDirectory(home, { goosePathRoot: 'relative', xdgConfigHome: xdg }, 'linux'), join(xdg, 'goose'));
  assert.equal(gooseConfigDirectory(home, { xdgConfigHome: 'relative' }, 'linux'), join(home, '.config/goose'));
  assert.equal(gooseConfigDirectory(home, {}, 'darwin'), join(home, '.config/goose'));
  assert.equal(gooseConfigDirectory(home, { appData: xdg }, 'win32'), join(xdg, 'Block/goose/config'));
  assert.equal(piAgentDirectory(home, root), root);
});

test('Pi and Goose route setup, status, discovery and hook removal use the same explicit roots', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-host-config-')));
  const keys = ['HOME', 'PI_CODING_AGENT_DIR', 'GOOSE_PATH_ROOT', 'XDG_CONFIG_HOME', 'HARNESS_BUDDY_HOME'] as const;
  const before = keys.map(key => process.env[key]);
  try {
    const home = join(root, 'home');
    const project = join(root, 'project');
    const pi = join(root, 'pi-agent');
    const goose = join(root, 'goose', 'config');
    process.env.HOME = home;
    process.env.PI_CODING_AGENT_DIR = pi;
    process.env.GOOSE_PATH_ROOT = join(root, 'goose');
    process.env.XDG_CONFIG_HOME = join(root, 'other-xdg');
    process.env.HARNESS_BUDDY_HOME = join(root, 'library');
    const isolated = join(root, 'separate-explicit-home');
    assert.equal(piAgentDirectory(isolated), join(isolated, '.pi/agent'));
    assert.equal(activeGooseConfigDirectory(isolated), gooseConfigDirectory(isolated));
    assert.equal(piAgentDirectory(home), pi);
    assert.equal(activeGooseConfigDirectory(home), goose);
    for (const dir of [home, project, goose, join(pi, 'skills/fixture')]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(pi, 'skills/fixture/SKILL.md'), '---\nname: fixture\ndescription: Authored route fixture.\n---\n');
    const setup = connectHarnessMcpAll(home, false, ['pi', 'goose']);
    assert.equal(setup.find(row => row.harness === 'pi')?.path, join(pi, 'mcp.json'));
    assert.equal(setup.find(row => row.harness === 'goose')?.path, join(goose, 'config.yaml'));
    assert.ok(setup.every(row => row.action === 'added'));
    const status = harnessStatus(home, project, join(root, 'library'));
    assert.equal(status.find(row => row.id === 'pi')?.connected, true);
    for (const id of ['pi', 'goose']) assert.equal(status.find(row => row.id === id)?.mcpConfigured, true);
    const inventory = discoverMcpConfigurations({ home, project, piAgentDir: pi, goosePathRoot: join(root, 'goose') });
    for (const id of ['pi', 'goose']) assert.ok(inventory.associations.some(row => row.harness === id && row.name === 'harness-buddy'));
    const hooks = connectGuardHooksAll(home, false, 'harness-buddy', ['pi', 'goose']);
    assert.equal(hooks.find(row => row.harness === 'pi')?.path, join(pi, 'hooks.json'));
    assert.equal(hooks.find(row => row.harness === 'goose')?.path, join(goose, 'hooks.yaml'));
    const removed = disconnectGuardHooksAll(home);
    for (const id of ['pi', 'goose']) assert.ok((removed.find(row => row.harness === id)?.removed ?? 0) > 0);
    assert.equal(existsSync(join(home, '.pi')), false);
    assert.equal(existsSync(join(home, '.config/goose')), false);
    assert.equal(existsSync(join(root, 'other-xdg')), false);
    const good = readFileSync(join(goose, 'config.yaml'), 'utf8');
    assert.equal(connectHarnessMcpAll(home, false, ['goose'])[0]?.action, 'already-configured');
    const mixed = good.replace('type: stdio', 'type: stdio\n    url: https://example.test/mcp');
    assert.notEqual(mixed, good);
    for (const bad of ['extensions: null\n', 'extensions: broken\n', 'extensions: []\n', mixed]) {
      const file = join(goose, 'config.yaml');
      writeFileSync(file, bad);
      assert.equal(connectHarnessMcpAll(home, true, ['goose'])[0]?.action, 'error');
      assert.equal(connectHarnessMcpAll(home, false, ['goose'])[0]?.action, 'error');
      assert.equal(readFileSync(file, 'utf8'), bad);
    }
  } finally {
    keys.forEach((key, index) => { const val = before[index]; if (val === undefined) delete process.env[key]; else process.env[key] = val; });
    rmSync(root, { force: true, recursive: true });
  }
});
