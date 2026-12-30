import assert from 'node:assert/strict';
import test from 'node:test';
import { editEditorDocument, editorCloseDecision, editorDirty, editorSelection, editorTextWithinLimit, nextEditorTabIndex, initialEditorDocument, moveEditorCursor, moveEditorVertical, redoEditorDocument, replaceEditorRange, selectEditorAll, undoEditorDocument } from './editor.js';

test('draft edits are in-memory, dirty-tracked, and undo/redo preserve cursor and text', () => {
  const clean = initialEditorDocument('one');
  const changed = editEditorDocument(clean, '!');
  assert.equal(changed.text, '!one');
  assert.equal(editorDirty(changed, 'one'), true);
  assert.equal(undoEditorDocument(changed).text, 'one');
  assert.equal(redoEditorDocument(undoEditorDocument(changed)).text, '!one');
  assert.equal(editorDirty(undoEditorDocument(changed), 'one'), false);
});

test('selection replacement and code-point cursor movement preserve Unicode text', () => {
  const base = initialEditorDocument('a😀c');
  const selected = moveEditorCursor(moveEditorCursor(base, 1, false), 2, true);
  assert.deepEqual(editorSelection(selected), { start: 1, end: 2 });
  const replaced = editEditorDocument(selected, 'é');
  assert.equal(replaced.text, 'aéc');
  assert.equal(replaced.cursor, 2);
  assert.equal(editorSelection(replaced), null);
});

test('replace preview can apply one code-point range to a draft and undo restores the original', () => {
  const base=initialEditorDocument('a😀c');
  const replaced=replaceEditorRange(base,1,2,'é');
  assert.equal(replaced.text,'aéc');
  assert.equal(undoEditorDocument(replaced).text,'a😀c');
  assert.equal(base.text,'a😀c');
});

test('vertical movement keeps the nearest column and selection extension', () => {
  const base = moveEditorCursor(initialEditorDocument('abcd\nxy\nwxyz'), 3, false);
  const down = moveEditorVertical(base, 1, false);
  assert.equal(down.cursor, 7);
  const extended = moveEditorVertical(down, 1, true);
  assert.equal(extended.cursor, 10);
  assert.deepEqual(editorSelection(extended), { start: 7, end: 10 });
});

test('editor size checks use UTF-8 bytes before accepting an edit', () => {
  assert.equal(editorTextWithinLimit('é', 2), true);
  assert.equal(editorTextWithinLimit('é', 1), false);
});

test('undo history is bounded', () => {
  let document = initialEditorDocument('');
  for (let index = 0; index < 30; index++) document = editEditorDocument(document, 'x');
  assert.equal(document.undo.length, 8);
});

test('dirty close asks before discard and tab navigation is bounded and cyclic', () => {
  const clean=initialEditorDocument('saved');const dirty=editEditorDocument(clean,'x');
  assert.equal(editorCloseDecision(clean,'saved'),'close');
  assert.equal(editorCloseDecision(dirty,'saved'),'confirm-discard');
  assert.equal(nextEditorTabIndex(0,3,-1),2);
  assert.equal(nextEditorTabIndex(2,3,1),0);
  assert.equal(nextEditorTabIndex(0,0,1),null);
});
