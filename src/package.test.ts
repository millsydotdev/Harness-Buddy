import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

test('npm package includes every runtime module and excludes generated runtime reports', () => {
  const root = process.cwd();
  const files = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { files: string[] };
  const packaged = new Set(files.files);
  for (const source of readdirSync(join(root, 'src')).filter(path => path.endsWith('.ts') && !path.endsWith('.test.ts'))) {
    assert.ok(packaged.has(`dist/${source.replace(/\.ts$/, '.js')}`), `package files omits dist/${source.replace(/\.ts$/, '.js')}`);
  }
  assert.ok(packaged.has('!docs/INVENTORY.md'));
  assert.ok(packaged.has('!docs/MIGRATION.md'));
});
