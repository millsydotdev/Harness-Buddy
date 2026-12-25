import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('build identity tracks shipped runtime and production dependencies, not compiled tests', () => {
  const root = mkdtempSync(join(tmpdir(), 'harness-buddy-build-id-'));
  try {
    mkdirSync(join(root, 'dist'));
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'harness-buddy', version: '1.0.0', type: 'module', files: ['dist/cli.js', 'dist/build-info.json'], dependencies: { semver: '^7' }, devDependencies: { typescript: '^7' } }));
    writeFileSync(join(root, 'npm-shrinkwrap.json'), JSON.stringify({ lockfileVersion:3, packages: { '': { name: 'harness-buddy' }, 'node_modules/semver': { version: '7.8.0', resolved: 'https://registry.npmjs.org/semver.tgz', integrity: 'sha512-YWJjZA==', dev: false }, 'node_modules/typescript': { version: '7.0.0', dev: true } } }));
    writeFileSync(join(root, 'dist/cli.js'), 'console.log("runtime");');
    const script = new URL('./write-build-info.mjs', import.meta.url);
    const build = () => {
      const result = spawnSync(process.execPath, [fileURLToPath(script)], { cwd: root, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(readFileSync(join(root, 'dist/build-info.json'), 'utf8')).buildId;
    };
    const initial = build();
    writeFileSync(join(root, 'dist/cli.test.js'), 'test-only change');
    assert.equal(build(), initial);
    writeFileSync(join(root, 'dist/cli.js'), 'changed runtime');
    assert.notEqual(build(), initial);
    const runtimeChanged = build();
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    manifest.engines = { node: '^24.15.0' };
    writeFileSync(join(root, 'package.json'), JSON.stringify(manifest));
    const manifestChanged = build();
    assert.notEqual(manifestChanged, runtimeChanged);
    manifest.devDependencies.typescript = '^7.1.0';
    writeFileSync(join(root, 'package.json'), JSON.stringify(manifest));
    assert.equal(build(), manifestChanged);
    const lock = JSON.parse(readFileSync(join(root, 'npm-shrinkwrap.json'), 'utf8'));
    lock.packages['node_modules/semver'].resolved = 'https://registry.npmjs.org/semver-next.tgz';
    writeFileSync(join(root, 'npm-shrinkwrap.json'), JSON.stringify(lock));
    assert.notEqual(build(), manifestChanged);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
