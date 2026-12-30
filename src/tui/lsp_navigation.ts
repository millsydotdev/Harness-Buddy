import { queryLspServer, type LspOperation } from '../lsp.js';
import { captureProjectRootIdentity, cleanProjectFileDisplay, readProjectTextSnapshot, type ProjectRootIdentity } from './files.js';

export type LspNavigationOperation = 'hover' | 'definition' | 'references' | 'symbols' | 'code_actions' | 'prepare_rename';
export interface LspNavigationLocation { file: string; line: number; character: number; version: string; name?: string }
export interface LspNavigationResult {
  operation: LspNavigationOperation;
  projectPath: string;
  sourceFile: string;
  sourceVersion: string;
  server: string;
  text: string;
  locations: LspNavigationLocation[];
}

function sameRoot(left: ProjectRootIdentity, right: ProjectRootIdentity): boolean { return left.dev === right.dev && left.ino === right.ino; }
function safePosition(value: unknown): number | undefined { return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : undefined; }
function normalizeFile(value: unknown): string {
  if (typeof value !== 'string' || !value || value === 'unknown' || value.startsWith('/') || value.includes('\\') || value.includes('\0')) throw new Error('Language server returned an unsafe file location.');
  const parts = value.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) throw new Error('Language server returned an unsafe file location.');
  return parts.join('/');
}

/** Query an explicitly requested saved-file operation and bind its answer to the exact disk/root snapshot. */
export async function queryProjectLspNavigation(options: {
  projectPath: string; expectedRoot: ProjectRootIdentity; filePath: string; operation: LspNavigationOperation;
  line?: number; character?: number; home?: string;
}): Promise<LspNavigationResult> {
  const beforeRoot = captureProjectRootIdentity(options.projectPath);
  if (!sameRoot(beforeRoot, options.expectedRoot)) throw new Error('Project changed before the language-server request.');
  const sourceBefore = readProjectTextSnapshot(options.projectPath, options.filePath, options.expectedRoot);
  const query = await queryLspServer({
    projectPath: options.projectPath, filePath: options.filePath, operation: options.operation as LspOperation,
    ...(options.operation === 'symbols' ? {} : { line: options.line ?? 0, character: options.character ?? 0 }),
    persistent: false, timeoutMs: 8000, ...(options.home ? { home: options.home } : {})
  });
  const afterRoot = captureProjectRootIdentity(options.projectPath);
  const sourceAfter = readProjectTextSnapshot(options.projectPath, options.filePath, options.expectedRoot);
  if (!sameRoot(beforeRoot, afterRoot) || sourceBefore.version !== sourceAfter.version || sourceBefore.fileIdentity.dev !== sourceAfter.fileIdentity.dev || sourceBefore.fileIdentity.ino !== sourceAfter.fileIdentity.ino) {
    throw new Error('The saved file or project changed during the language-server request. Refresh and try again.');
  }
  if (query.file !== options.filePath || !query.server) throw new Error('Language server response did not match the requested saved file.');
  const locations: LspNavigationLocation[] = [];
  let text = '';
  if (options.operation === 'hover') {
    const result = query.result && typeof query.result === 'object' ? query.result as Record<string, unknown> : {};
    text = typeof result.text === 'string' ? cleanProjectFileDisplay(result.text.slice(0, 4000)) : '';
  } else if (options.operation === 'code_actions') {
    const actions = Array.isArray(query.result) ? query.result.slice(0, 30) : [];
    text = actions.length ? actions.map((raw, index) => {
      const row = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      const flags = [row.hasEdit ? 'edit available' : '', row.hasCommand ? 'command available' : ''].filter(Boolean).join(' · ');
      return `${index + 1}. ${typeof row.title === 'string' ? cleanProjectFileDisplay(row.title) : 'Action'}${flags ? ` · ${flags} (preview only)` : ''}`;
    }).join('\n') : 'No code actions at this position.';
  } else if (options.operation === 'prepare_rename') {
    const row = query.result && typeof query.result === 'object' ? query.result as Record<string, unknown> : {};
    text = typeof row.placeholder === 'string' ? `Rename is supported here: ${cleanProjectFileDisplay(row.placeholder)}\nPreview only; no rename was applied.` : 'Rename is unavailable at this position.';
  } else if (Array.isArray(query.result)) {
    for (const raw of query.result.slice(0, 50)) {
      if (!raw || typeof raw !== 'object') throw new Error('Language server returned a malformed navigation result.');
      const row = raw as Record<string, unknown>;
      const file = options.operation === 'symbols' ? options.filePath : normalizeFile(row.file);
      const line = safePosition(row.line);
      const character = safePosition(row.character);
      if (line === undefined || character === undefined) throw new Error('Language server returned a location without a usable line and column.');
      const target = readProjectTextSnapshot(options.projectPath, file, options.expectedRoot);
      const lines = target.text.split('\n');
      if (line >= lines.length || character > lines[line]!.length) throw new Error('Language server returned a location outside the current saved file.');
      locations.push({ file, line, character, version: target.version, ...(options.operation === 'symbols' && typeof row.name === 'string' ? { name: cleanProjectFileDisplay(row.name.slice(0, 120)) } : {}) });
    }
  }
  return { operation: options.operation, projectPath: options.projectPath, sourceFile: options.filePath, sourceVersion: sourceBefore.version, server: query.server, text, locations };
}

export function readCurrentLspNavigationTarget(projectPath: string, expectedRoot: ProjectRootIdentity, location: LspNavigationLocation): string {
  const before = captureProjectRootIdentity(projectPath);
  if (!sameRoot(before, expectedRoot)) throw new Error('Project changed before navigation.');
  const current = readProjectTextSnapshot(projectPath, location.file, expectedRoot);
  const after = captureProjectRootIdentity(projectPath);
  if (!sameRoot(before, after) || current.version !== location.version) throw new Error('The target file changed after the language-server response. Refresh and try again.');
  const lines = current.text.split('\n');
  if (location.line >= lines.length || location.character > lines[location.line]!.length) throw new Error('The target location is no longer in the saved file.');
  return current.text;
}

export function lspNavigationOperationLabel(operation: LspNavigationOperation): string {
  return operation === 'hover' ? 'Hover' : operation === 'definition' ? 'Definitions' : operation === 'references' ? 'References' : operation === 'symbols' ? 'Document symbols' : operation === 'code_actions' ? 'Code-action preview' : 'Rename preview';
}
