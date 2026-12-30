import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { captureProjectRootIdentity } from './files.js';
import { searchProjectText, searchTextBuffer } from './search.js';

async function fixture(run: (root: string, outside: string) => Promise<void>): Promise<void> {
  const parent = mkdtempSync(join(tmpdir(), 'hb-tui-search-'));
  const root = join(parent, 'project');
  const outside = join(parent, 'outside');
  mkdirSync(root); mkdirSync(outside);
  try { await run(root, outside); } finally { rmSync(parent, { recursive: true, force: true }); }
}

test('project search finds bounded line and column matches with case and whole-word controls', async () => fixture(async root => {
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'main.ts'), 'const Foo = 1;\nfood Foo\n');
  const result = await searchProjectText(root, captureProjectRootIdentity(root), 'foo', { caseSensitive: false, wholeWord: true });
  assert.deepEqual(result.matches.map(row => [row.path, row.line, row.column, row.matchedText]), [
    ['src/main.ts', 1, 7, 'Foo'], ['src/main.ts', 2, 6, 'Foo']
  ]);
  assert.equal(result.source, 'disk');
  const exactCase = await searchProjectText(root, captureProjectRootIdentity(root), 'Foo', { caseSensitive: true, wholeWord: false });
  assert.equal(exactCase.matches.length, 2);
}));

test('project search skips generated and simple root ignore patterns and reports exclusions', async () => fixture(async root => {
  mkdirSync(join(root, 'node_modules')); mkdirSync(join(root, 'dist')); mkdirSync(join(root, 'src'));
  writeFileSync(join(root, '.gitignore'), '*.snap\nprivate/\n');
  mkdirSync(join(root, 'private'));
  writeFileSync(join(root, 'node_modules', 'dep.ts'), 'needle');
  writeFileSync(join(root, 'dist', 'bundle.ts'), 'needle');
  writeFileSync(join(root, 'private', 'hidden.ts'), 'needle');
  writeFileSync(join(root, 'src', 'visible.ts'), 'needle');
  writeFileSync(join(root, 'src', 'fixture.snap'), 'needle');
  const result = await searchProjectText(root, captureProjectRootIdentity(root), 'needle');
  assert.deepEqual(result.matches.map(row => row.path), ['src/visible.ts']);
  assert.ok(result.skipped.generatedDirectories >= 2);
  assert.ok(result.skipped.ignored >= 2);
}));

test('project search applies nested .gitignore patterns within their directory scope', async () => fixture(async root => {
  mkdirSync(join(root, 'src')); mkdirSync(join(root, 'src', 'generated'));
  writeFileSync(join(root, 'src', '.gitignore'), 'generated/\n*.snap\n');
  writeFileSync(join(root, 'src', 'generated', 'hidden.ts'), 'needle');
  writeFileSync(join(root, 'src', 'fixture.snap'), 'needle');
  writeFileSync(join(root, 'src', 'visible.ts'), 'needle');
  const result = await searchProjectText(root, captureProjectRootIdentity(root), 'needle');
  assert.deepEqual(result.matches.map(row => row.path), ['src/visible.ts']);
  assert.ok(result.skipped.ignored >= 2);
}));

test('project search refuses symlinks, binary, unsupported and oversized entries without crossing root', async () => fixture(async (root, outside) => {
  writeFileSync(join(outside, 'secret.ts'), 'needle outside');
  symlinkSync(join(outside, 'secret.ts'), join(root, 'linked.ts'));
  writeFileSync(join(root, 'binary.ts'), Buffer.from([0x6e, 0, 0x65]));
  writeFileSync(join(root, 'large.ts'), 'needle'.repeat(100_000));
  writeFileSync(join(root, 'image.png'), 'needle');
  writeFileSync(join(root, 'okay.ts'), 'needle inside');
  const result = await searchProjectText(root, captureProjectRootIdentity(root), 'needle');
  assert.deepEqual(result.matches.map(row => row.path), ['okay.ts']);
  assert.ok(result.skipped.symlinks >= 1);
  assert.ok(result.skipped.binary >= 1);
  assert.ok(result.skipped.oversized >= 1);
  assert.ok(result.skipped.unsupported >= 1);
}));

test('project search respects result, file, byte, and cancellation bounds', async () => fixture(async root => {
  mkdirSync(join(root, 'src'));
  for (let index = 0; index < 12; index++) writeFileSync(join(root, 'src', `f${index}.ts`), `needle ${index}\n`);
  const cancelled = await searchProjectText(root, captureProjectRootIdentity(root), 'needle', { maxFiles: 100, maxResults: 5, maxBytes: 1_000_000 }, { isCancelled: () => false });
  assert.equal(cancelled.matches.length, 5);
  assert.equal(cancelled.truncated, true);
  const fileLimited=await searchProjectText(root,captureProjectRootIdentity(root),'needle',{maxFiles:2});
  assert.equal(fileLimited.filesScanned,2);assert.equal(fileLimited.truncated,true);
  const byteLimited=await searchProjectText(root,captureProjectRootIdentity(root),'needle',{maxBytes:4});
  assert.equal(byteLimited.truncated,true);assert.equal(byteLimited.bytesRead,0);
  let yielded = false;
  const stopped = await searchProjectText(root, captureProjectRootIdentity(root), 'needle', { maxFiles: 100 }, { isCancelled: () => yielded, onProgress: () => { yielded = true; } });
  assert.equal(stopped.cancelled, true);
  assert.ok(stopped.matches.length <= 8);
}));

test('draft buffer search is separate from disk results and preserves the supplied text', () => {
  const text = 'const answer = 0;\nneedle in memory';
  const [result] = searchTextBuffer('draft:one', 'main.ts', text, 'needle', { caseSensitive: false, wholeWord: true }, true);
  assert.ok(result);
  assert.equal(result.source, 'draft');
  assert.equal(result.dirty, true);
  assert.equal(result.line, 2);
  assert.equal(result.column, 1);
  assert.equal(text, 'const answer = 0;\nneedle in memory');
  const changed=searchTextBuffer('draft:one','main.ts',`${text}!`,'needle',{caseSensitive:false,wholeWord:true},true);
  assert.notEqual(changed[0]?.version,result.version);
});

test('project search refuses a replaced project root before returning paths', async () => fixture(async (root,outside) => {
  writeFileSync(join(outside,'secret.ts'),'needle outside');
  const binding=captureProjectRootIdentity(root);const moved=`${root}-old`;
  const { renameSync }=await import('node:fs');renameSync(root,moved);symlinkSync(outside,root,'dir');
  await assert.rejects(searchProjectText(root,binding,'needle'),/changed|canonical|symlink|directory/i);
}));

test('project search rejects empty, oversized, and terminal-control queries', async () => fixture(async root => {
  for (const query of ['', 'x'.repeat(129), 'bad\u001bquery']) {
    await assert.rejects(searchProjectText(root, captureProjectRootIdentity(root), query), /query/i);
  }
}));
