import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
  const temporary = mkdtempSync(join(tmpdir(), 'harness-buddy-skill-'));
  try {
    const generated = join(temporary, 'harness-buddy', 'SKILL.md');
    assert.equal(upsertGatewaySkill(generated, false), 'create');
    assert.equal(readFileSync(generated, 'utf8'), canonical);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
