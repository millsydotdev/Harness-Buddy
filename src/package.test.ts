import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

test('npm package includes every runtime module and excludes generated runtime reports', () => {
  const root = process.cwd();
  const files = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { files: string[]; bundleDependencies: string[]; private?:boolean; license?:string; repository?:{type:string;url:string}; homepage?:string; bugs?:{url:string} };
  const packaged = new Set(files.files);
  assert.deepEqual(files.bundleDependencies, ['ink', 'react', 'semver', 'yaml']);
  assert.ok(packaged.has('licenses/third-party'));
  assert.ok(packaged.has('npm-shrinkwrap.json'), 'package files must explicitly include the canonical consumer lock');
  assert.equal(files.private,true,'Public npm publication remains fenced pending explicit release approval.');
  assert.equal(files.license,'UNLICENSED','Do not invent a first-party SPDX license before the owner grants one.');
  assert.deepEqual(files.repository,{type:'git',url:'git+https://github.com/millsydotdev/Harness-Buddy.git'});
  assert.equal(files.homepage,'https://github.com/millsydotdev/Harness-Buddy#readme');
  assert.deepEqual(files.bugs,{url:'https://github.com/millsydotdev/Harness-Buddy/issues'});
  assert.deepEqual(files.files.filter(path=>path==='skills'||path.startsWith('skills/')),['skills/harness-buddy/SKILL.md'],'Only the first-party worker guidance belongs in the distributable archive.');
  const sourceNames=readdirSync(join(root,'src'));
  const testOnly=new Set(['test_hard_termination.test-helper.ts','test_native_host_fixture.test-helper.ts','skills.test-helper.ts']);
  for(const name of testOnly)assert.ok(sourceNames.includes(name),`Missing maintained test-only helper: ${name}`);
  for (const source of sourceNames.filter(path => path.endsWith('.ts') && !path.endsWith('.test.ts'))) {
    const emitted=`dist/${source.replace(/\.ts$/, '.js')}`;
    if(testOnly.has(source)){
      assert.ok(!packaged.has(emitted),`Test-only helper must not be shipped: ${emitted}`);
      continue;
    }
    assert.ok(packaged.has(emitted), `package files omits ${emitted}`);
    assert.doesNotMatch(readFileSync(join(root,'src',source),'utf8'),/\.test-helper\.js(?:['"])/,'Runtime source imports a test-only helper: '+source);
  }
  assert.ok(packaged.has('!docs/INVENTORY.md'));
  assert.ok(packaged.has('!docs/MIGRATION.md'));
});
