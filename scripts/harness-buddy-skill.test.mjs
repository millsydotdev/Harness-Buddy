import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { upsertGatewaySkill } from '../dist/harness.js';

test('the packaged, project and generated Harness Buddy skills agree', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const canonical = readFileSync(join(root, 'skills/harness-buddy/SKILL.md'), 'utf8');
  assert.match(canonical, /^---\nname: harness-buddy\n/);
  assert.equal(readFileSync(join(root, '.agents/skills/harness-buddy/SKILL.md'), 'utf8'), canonical);
  // macOS exposes /var as an OS alias of /private/var; the writer must still refuse arbitrary symlink ancestors.
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'harness-buddy-skill-')));
  try {
    const generated = join(temporary, 'harness-buddy', 'SKILL.md');
    assert.equal(upsertGatewaySkill(generated, false), 'create');
    assert.equal(readFileSync(generated, 'utf8'), canonical);
    assert.equal(upsertGatewaySkill(generated, true), 'unchanged');
    const outside = join(temporary, 'symlink-target');
    mkdirSync(outside);
    const alias = join(temporary, 'symlink-ancestor');
    symlinkSync(outside, alias, process.platform==='win32'?'junction':'dir');
    assert.equal(upsertGatewaySkill(join(alias, 'harness-buddy', 'SKILL.md'), false), 'skipped');
    assert.equal(existsSync(join(outside, 'harness-buddy', 'SKILL.md')), false);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
