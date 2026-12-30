import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { captureProjectRootIdentity, childProjectPath, cleanProjectFileDisplay, createProjectTextFile, listProjectFiles, projectFileItems, readProjectTextFile, readProjectTextSnapshot } from './files.js';

function fixture(run: (root: string, outside: string) => void): void {
  const parent = mkdtempSync(join(tmpdir(), 'hb-tui-files-'));
  const root = join(parent, 'project');
  const outside = join(parent, 'outside');
  mkdirSync(root); mkdirSync(outside);
  try { run(root, outside); } finally { rmSync(parent, { recursive: true, force: true }); }
}

test('lists real project entries and previews recognized UTF-8 text read only', () => fixture(root => {
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'main.ts'), 'const answer = 42;\n');
  writeFileSync(join(root, 'picture.png'), Buffer.from([0x89, 0x50]));
  const rows = listProjectFiles(root);
  assert.deepEqual(rows.map(row => [row.name, row.kind]), [['src', 'directory'], ['picture.png', 'unsupported']]);
  assert.equal(readProjectTextFile(root, 'src/main.ts'), 'const answer = 42;\n');
  assert.equal(readFileSync(join(root, 'src', 'main.ts'), 'utf8'), 'const answer = 42;\n');
  assert.match(projectFileItems(root, 'src')[0]!.detail, /read-only/);
}));

test('rejects traversal, absolute and malformed paths', () => fixture(root => {
  for (const path of ['../outside.txt', '/etc/passwd', 'a/../outside.txt', 'a\\..\\outside.txt']) {
    assert.throws(() => readProjectTextFile(root, path));
  }
  assert.throws(() => listProjectFiles(root, '../outside'));
  assert.equal(childProjectPath('src/deep', '..'), 'src');
  assert.throws(() => childProjectPath('', '../outside'));
}));

test('does not follow static symlinks in directory entries or preview paths', () => fixture((root, outside) => {
  writeFileSync(join(outside, 'secret.txt'), 'outside-root secret');
  symlinkSync(outside, join(root, 'linked-dir'), 'dir');
  symlinkSync(join(outside, 'secret.txt'), join(root, 'linked.txt'));
  assert.deepEqual(listProjectFiles(root), []);
  assert.throws(() => readProjectTextFile(root, 'linked.txt'));
  assert.throws(() => listProjectFiles(root, 'linked-dir'));
}));

test('caps directory entries even when every entry is filtered out', () => fixture(root => {
  for (let index = 0; index < 501; index++) symlinkSync('/does-not-exist', join(root, `hidden-${index}.txt`));
  assert.throws(() => listProjectFiles(root), /more than 500 entries/);
}));

test('rejects binary, invalid UTF-8 and oversized text', () => fixture(root => {
  writeFileSync(join(root, 'binary.txt'), Buffer.from([0x61, 0, 0x62]));
  writeFileSync(join(root, 'invalid.txt'), Buffer.from([0xff, 0xfe]));
  writeFileSync(join(root, 'large.txt'), Buffer.alloc(512 * 1024 + 1, 0x61));
  assert.throws(() => readProjectTextFile(root, 'binary.txt'), /Binary-looking/);
  assert.throws(() => readProjectTextFile(root, 'invalid.txt'), /UTF-8/);
  assert.throws(() => readProjectTextFile(root, 'large.txt'), /limited/);
  assert.throws(() => readProjectTextFile(root, 'nope.png'), /not supported/);
}));

test('nonblocking open refuses a listed text path swapped to a FIFO', { skip: process.platform !== 'linux' }, () => fixture(root => {
  execFileSync('mkfifo', [join(root, 'pipe.txt')]);
  assert.throws(() => readProjectTextFile(root, 'pipe.txt'), /limited/);
}));

test('escapes terminal controls and bidi marks in displayed file contents', () => fixture(root => {
  writeFileSync(join(root, 'sample.txt'), 'safe\u001b[31m\u202Ename');
  const preview = readProjectTextFile(root, 'sample.txt');
  assert.equal(preview, 'safe⟦U+001B⟧[31m⟦U+202E⟧name');
}));

test('escapes control and bidi text in filesystem error messages', () => {
  assert.equal(cleanProjectFileDisplay('bad\u001b[31m\u202Epath'), 'bad⟦U+001B⟧[31m⟦U+202E⟧path');
});

test('creates new UTF-8 text files with private mode and exact bytes', () => fixture(root => {
  mkdirSync(join(root, 'src'));
  const path = createProjectTextFile(root, 'src', 'new.ts', 'export const note = "café";\n');
  assert.equal(path, 'src/new.ts');
  assert.equal(readFileSync(join(root, path), 'utf8'), 'export const note = "café";\n');
  assert.equal(statSync(join(root, path)).mode & 0o777, 0o600);
  assert.equal(listProjectFiles(root, 'src').filter(row => row.kind === 'text').length, 1);
}));

test('save as accepts empty, Unicode and exact byte-limit drafts', () => fixture(root => {
  const emptyPath = createProjectTextFile(root, '', 'empty.txt', '');
  assert.equal(readFileSync(join(root, emptyPath)).byteLength, 0);
  const unicodePath = createProjectTextFile(root, '', 'unicode.md', '東京 — café 🐈');
  assert.equal(readFileSync(join(root, unicodePath), 'utf8'), '東京 — café 🐈');
  const boundary = 'x'.repeat(512 * 1024);
  const largePath = createProjectTextFile(root, '', 'boundary.txt', boundary);
  assert.equal(readFileSync(join(root, largePath), 'utf8'), boundary);
}));

test('save as refuses an existing destination without changing its contents', () => fixture(root => {
  writeFileSync(join(root, 'keep.txt'), 'original bytes');
  assert.throws(() => createProjectTextFile(root, '', 'keep.txt', 'replacement bytes'));
  assert.equal(readFileSync(join(root, 'keep.txt'), 'utf8'), 'original bytes');
  assert.equal(createProjectTextFile(root, '', 'retry.txt', 'fresh draft'), 'retry.txt');
  assert.equal(readFileSync(join(root, 'retry.txt'), 'utf8'), 'fresh draft');
}));

test('save as refuses to replace a symbolic-link destination', () => fixture((root, outside) => {
  writeFileSync(join(outside, 'keep.txt'), 'outside original');
  symlinkSync(join(outside, 'keep.txt'), join(root, 'link.txt'));
  assert.throws(() => createProjectTextFile(root, '', 'link.txt', 'replacement bytes'));
  assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'outside original');
}));

test('save as rejects traversal, symlink parents, unsafe names, controls and oversized drafts', () => fixture((root, outside) => {
  symlinkSync(outside, join(root, 'linked'), 'dir');
  assert.throws(() => createProjectTextFile(root, '../outside', 'new.txt', 'draft'));
  assert.throws(() => createProjectTextFile(root, 'linked', 'new.txt', 'draft'));
  assert.throws(() => createProjectTextFile(root, '', '../outside.txt', 'draft'));
  assert.throws(() => createProjectTextFile(root, '', 'new.bin', 'draft'));
  assert.throws(() => createProjectTextFile(root, '', 'new.txt', 'bad\u001btext'));
  assert.throws(() => createProjectTextFile(root, '', 'large.txt', 'x'.repeat(512 * 1024 + 1)));
  assert.deepEqual(listProjectFiles(outside), []);
}));

test('save as refuses a project root replaced after it was selected', () => fixture((root, outside) => {
  const binding = captureProjectRootIdentity(root);
  const moved = `${root}-original`;
  renameSync(root, moved);
  symlinkSync(outside, root, 'dir');
  assert.throws(() => createProjectTextFile(root, '', 'new.txt', 'draft', binding), /canonical|changed/);
  assert.deepEqual(listProjectFiles(outside), []);
}));


test('editor snapshots bind raw safe UTF-8 bytes to file identity and detect external changes', () => fixture(root => {
  writeFileSync(join(root, 'note.md'), 'first café\n');
  const identity = captureProjectRootIdentity(root);
  const before = readProjectTextSnapshot(root, 'note.md', identity);
  assert.equal(before.text, 'first café\n');
  assert.equal(before.fileIdentity.ino > 0n, true);
  writeFileSync(join(root, 'note.md'), 'second café\n');
  const after = readProjectTextSnapshot(root, 'note.md', identity);
  assert.notEqual(after.version, before.version);
  assert.throws(() => readProjectTextSnapshot(root, 'note.md', { dev: identity.dev, ino: identity.ino + 1n }), /directory changed/);
}));

test('editable snapshot refuses display-sanitized control and bidi content instead of silently changing bytes', () => fixture(root => {
  writeFileSync(join(root, 'unsafe.txt'), 'safe\u001b[31m\u202Ename');
  assert.equal(readProjectTextFile(root, 'unsafe.txt'), 'safe⟦U+001B⟧[31m⟦U+202E⟧name');
  assert.throws(() => readProjectTextSnapshot(root, 'unsafe.txt'), /remains read-only/);
}));


test('external change refuses stale save state while preserving draft and allows create-only Save As', () => fixture(root => {
  const original='export const answer = 1;\n';
  writeFileSync(join(root,'main.ts'),original);
  const identity=captureProjectRootIdentity(root);
  const opened=readProjectTextSnapshot(root,'main.ts',identity);
  const draft=opened.text.replace('1','2');
  writeFileSync(join(root,'main.ts'),'export const answer = 3;\n');
  const latest=readProjectTextSnapshot(root,'main.ts',identity);
  assert.notEqual(latest.version,opened.version,'external edit invalidates the source version');
  assert.equal(draft,'export const answer = 2;\n','the in-memory draft remains available');
  assert.throws(()=>createProjectTextFile(root,'','main.ts',draft,identity),/exist|file/);
  const saved=createProjectTextFile(root,'','copy.ts',draft,identity);
  assert.equal(readFileSync(join(root,'main.ts'),'utf8'),'export const answer = 3;\n');
  assert.equal(readFileSync(join(root,saved),'utf8'),draft);
}));
