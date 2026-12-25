import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectProjectConfiguration } from './project_inventory.js';

function temp(): string { return mkdtempSync(join(tmpdir(), 'harness-buddy-project-inventory-')); }

test('project inventory reports known cross-harness paths without reading or changing content', () => {
  const root = temp();
  try {
    mkdirSync(join(root, '.github', 'instructions'), { recursive: true });
    mkdirSync(join(root, '.windsurf', 'rules'), { recursive: true });
    writeFileSync(join(root, 'AGENTS.md'), 'project instructions');
    writeFileSync(join(root, '.mcp.json'), '{"mcpServers":{"local":{"env":{"TOKEN":"secret"}}}}');
    writeFileSync(join(root, '.github', 'instructions', 'typescript.instructions.md'), 'private content');
    writeFileSync(join(root, '.windsurf', 'rules', 'guardrails.md'), 'guardrails');

    const before = readFileSync(join(root, '.mcp.json'), 'utf8');
    const result = inspectProjectConfiguration(root);

    assert.equal(result.readOnly, true);
    assert.equal(result.contentRead, false);
    assert.deepEqual(result.entries.map(entry => entry.path).sort(), ['.github/instructions', '.mcp.json', '.windsurf/rules', 'AGENTS.md'].sort());
    assert.deepEqual(result.entries.find(entry => entry.path === '.github/instructions')?.entries, ['typescript.instructions.md']);
    assert.equal(result.entries.find(entry => entry.path === '.mcp.json')?.metadataOnly, true);
    assert.equal(JSON.stringify(result).includes('secret'), false);
    assert.equal(readFileSync(join(root, '.mcp.json'), 'utf8'), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('project inventory reports symlinks without following them and bounds directory names', () => {
  const root = temp();
  const outside = temp();
  try {
    writeFileSync(join(outside, 'copilot-instructions.md'), 'outside');
    symlinkSync(outside, join(root, '.github'), 'dir');
    mkdirSync(join(root, '.windsurf', 'rules'), { recursive: true });
    writeFileSync(join(root, '.windsurf', 'rules', 'a.md'), 'a');
    writeFileSync(join(root, '.windsurf', 'rules', 'b.md'), 'b');

    const result = inspectProjectConfiguration(root, { maxEntriesPerDirectory: 1 });
    assert.equal(result.entries.some(entry => entry.path === '.github/instructions' || entry.path === '.github/copilot-instructions.md'), false);
    assert.equal(result.entries.find(entry => entry.path === '.github')?.state, 'symlink');
    assert.equal(result.entries.find(entry => entry.path === '.windsurf/rules')?.entriesTruncated, true);
    assert.equal(result.entries.find(entry => entry.path === '.windsurf/rules')?.entries?.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('CLI exposes project inventory as a read-only command', () => {
  const root = temp();
  const aliasHome = temp();
  try {
    writeFileSync(join(root, 'AGENTS.md'), 'local');
    const alias = join(aliasHome, 'selected-project');
    symlinkSync(root, alias, 'dir');
    const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
    for (const project of [root, alias]) {
      const result = spawnSync(process.execPath, [cli, 'harness', 'inventory', '--project', project, '--json'], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      const report = JSON.parse(result.stdout) as ReturnType<typeof inspectProjectConfiguration>;
      assert.equal(report.project, realpathSync(root));
      assert.equal(report.entries.find(entry => entry.path === 'AGENTS.md')?.state, 'file');
      assert.equal(report.readOnly, true);
      assert.equal(report.contentRead, false);
    }
    assert.equal(readFileSync(join(root, 'AGENTS.md'), 'utf8'), 'local');
  } finally {
    rmSync(aliasHome, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
