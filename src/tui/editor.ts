export interface EditorHistoryEntry { text: string; cursor: number; selectionAnchor: number | null }
export interface EditorDocument {
  text: string;
  cursor: number;
  selectionAnchor: number | null;
  undo: EditorHistoryEntry[];
  redo: EditorHistoryEntry[];
}

export function initialEditorDocument(text = ''): EditorDocument {
  return { text, cursor: 0, selectionAnchor: null, undo: [], redo: [] };
}

export function editorSelection(document: EditorDocument): { start: number; end: number } | null {
  if (document.selectionAnchor === null || document.selectionAnchor === document.cursor) return null;
  return { start: Math.min(document.selectionAnchor, document.cursor), end: Math.max(document.selectionAnchor, document.cursor) };
}

function remember(document: EditorDocument): EditorHistoryEntry[] {
  return [...document.undo.slice(-7), { text: document.text, cursor: document.cursor, selectionAnchor: document.selectionAnchor }];
}

export function editEditorDocument(document: EditorDocument, inserted: string): EditorDocument {
  const points = Array.from(document.text);
  const selection = editorSelection(document);
  const start = selection?.start ?? document.cursor;
  const end = selection?.end ?? document.cursor;
  const added = Array.from(inserted);
  return { text: [...points.slice(0, start), ...added, ...points.slice(end)].join(''), cursor: start + added.length, selectionAnchor: null, undo: remember(document), redo: [] };
}

export function replaceEditorRange(document: EditorDocument, start: number, end: number, inserted: string): EditorDocument {
  const length=Array.from(document.text).length;
  const safeStart=Math.max(0,Math.min(length,Math.min(start,end)));
  const safeEnd=Math.max(safeStart,Math.min(length,Math.max(start,end)));
  return editEditorDocument({...document,cursor:safeEnd,selectionAnchor:safeStart},inserted);
}

export function moveEditorCursor(document: EditorDocument, next: number, extend: boolean): EditorDocument {
  const cursor = Math.max(0, Math.min(Array.from(document.text).length, next));
  return { ...document, cursor, selectionAnchor: extend ? document.selectionAnchor ?? document.cursor : null };
}

export function moveEditorVertical(document: EditorDocument, delta: -1 | 1, extend: boolean): EditorDocument {
  const points = Array.from(document.text);
  const before = points.slice(0, document.cursor).join('');
  const lineStart = before.lastIndexOf('\n') + 1;
  const column = points.slice(lineStart, document.cursor).length;
  const lines = document.text.split('\n');
  const line = before.split('\n').length - 1;
  const nextLine = Math.max(0, Math.min(lines.length - 1, line + delta));
  const nextLineStart = lines.slice(0, nextLine).reduce((total, row) => total + Array.from(row).length + 1, 0);
  return moveEditorCursor(document, nextLineStart + Math.min(column, Array.from(lines[nextLine] ?? '').length), extend);
}

export function selectEditorAll(document: EditorDocument): EditorDocument {
  return { ...document, cursor: Array.from(document.text).length, selectionAnchor: 0 };
}

export function undoEditorDocument(document: EditorDocument): EditorDocument {
  const previous = document.undo.at(-1);
  if (!previous) return document;
  return { text: previous.text, cursor: previous.cursor, selectionAnchor: previous.selectionAnchor, undo: document.undo.slice(0, -1), redo: [...document.redo.slice(-7), { text: document.text, cursor: document.cursor, selectionAnchor: document.selectionAnchor }] };
}

export function redoEditorDocument(document: EditorDocument): EditorDocument {
  const next = document.redo.at(-1);
  if (!next) return document;
  return { text: next.text, cursor: next.cursor, selectionAnchor: next.selectionAnchor, redo: document.redo.slice(0, -1), undo: [...document.undo.slice(-7), { text: document.text, cursor: document.cursor, selectionAnchor: document.selectionAnchor }] };
}

export function editorDirty(document: EditorDocument, savedText: string): boolean {
  return document.text !== savedText;
}

export function editorTextWithinLimit(text: string, maxBytes = 512 * 1024): boolean {
  return Buffer.byteLength(text, 'utf8') <= maxBytes;
}

export function editorCloseDecision(document: EditorDocument, savedText: string): 'close' | 'confirm-discard' {
  return editorDirty(document,savedText)?'confirm-discard':'close';
}

export function nextEditorTabIndex(index:number,count:number,delta:-1|1):number|null {
  if(count<=0)return null;
  return (Math.max(0,Math.min(count-1,index))+delta+count)%count;
}
