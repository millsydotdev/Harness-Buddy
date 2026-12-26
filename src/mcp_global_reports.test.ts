import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { harnessCapabilityMatrix, harnessStatus, runtimeLaunchDescriptor } from './harness.js';
import { companionStatus, setCompanionProfile } from './companion.js';
import { writeRegistry } from './store.js';

test('global report does not count a real project-only native config or project profile', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-global-report-')));
  try {
    const userHome = join(root, 'user'), project = join(root, 'project'), home = join(root, 'library');
    mkdirSync(userHome); mkdirSync(join(project, '.agents'), { recursive: true });
    writeRegistry({ version: 4, skills: [], capabilities: [], packageVersions: [] }, home);
    const launch = runtimeLaunchDescriptor(undefined, home);
    writeFileSync(join(project, '.agents', 'mcp.json'), JSON.stringify({ mcpServers: { 'harness-buddy': { command: launch.node, args: [launch.entryPoint, 'mcp', 'serve'], env: launch.env } } }));
    const global = harnessStatus(userHome, null, home);
    const local = harnessStatus(userHome, project, home);
    assert.ok(global.every(row => row.observedScope === 'global'));
    assert.ok(local.every(row => row.observedScope === 'project+global'));
    assert.notEqual(global.find(row => row.id === 'freebuff')?.mcpConfigured, true);
    assert.equal(local.find(row => row.id === 'freebuff')?.mcpConfigured, true);
    assert.equal(harnessCapabilityMatrix(userHome, null, home).observedScope, 'global');
    assert.equal(harnessCapabilityMatrix(userHome, project, home).observedScope, 'project+global');
    setCompanionProfile({ scope: 'global', harnesses: ['claude'], home });
    setCompanionProfile({ scope: 'project', projectPath: project, harnesses: ['pi'], home });
    const globalCompanion = companionStatus({ projectPath: null, homeDir: userHome, home });
    const projectCompanion = companionStatus({ projectPath: project, homeDir: userHome, home });
    assert.equal(globalCompanion.observedScope, 'global');
    assert.equal((globalCompanion.profiles as { project: unknown }).project, null);
    assert.deepEqual((projectCompanion.profiles as { project: { harnesses: string[] } }).project.harnesses, ['pi']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
