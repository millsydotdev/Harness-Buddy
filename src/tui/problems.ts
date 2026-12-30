import { queryLspServer } from '../lsp.js';
import { cleanProjectFileDisplay } from './files.js';
import type { TuiItem } from './components.js';

export type DiagnosticFreshness = 'versioned-push' | 'unversioned-push' | 'pull-current' | 'unavailable';
export type ProblemFilter = 'all' | 'error' | 'warning' | 'information' | 'hint';
export type ProblemSort = 'severity' | 'file';

export interface ProjectProblem {
  file: string;
  line: number | null;
  character: number | null;
  severity: number | null;
  code: string;
  source: string;
  message: string;
}

export interface ProjectProblemsSnapshot {
  projectPath: string;
  filePath: string;
  server: string;
  freshness: DiagnosticFreshness;
  diagnostics: ProjectProblem[];
  refreshedAt: number;
}

const severityNames: Record<number, string> = { 1: 'Error', 2: 'Warning', 3: 'Information', 4: 'Hint' };
const severityPriority: Record<number, number> = { 1: 0, 2: 1, 3: 2, 4: 3 };

export function diagnosticSeverityName(severity: number | null): string {
  return severity === null ? 'Unspecified' : severityNames[severity] ?? 'Unspecified';
}

export function projectProblemCounts(diagnostics: readonly ProjectProblem[]): Record<'error' | 'warning' | 'information' | 'hint' | 'unspecified', number> {
  const counts = { error: 0, warning: 0, information: 0, hint: 0, unspecified: 0 };
  for (const item of diagnostics) {
    if (item.severity === 1) counts.error++;
    else if (item.severity === 2) counts.warning++;
    else if (item.severity === 3) counts.information++;
    else if (item.severity === 4) counts.hint++;
    else counts.unspecified++;
  }
  return counts;
}

export function filterAndSortProblems(diagnostics: readonly ProjectProblem[], filter: ProblemFilter, sort: ProblemSort): ProjectProblem[] {
  const filterSeverity: Record<Exclude<ProblemFilter, 'all'>, number> = { error: 1, warning: 2, information: 3, hint: 4 };
  return diagnostics.filter(item => filter === 'all' || item.severity === filterSeverity[filter])
    .slice()
    .sort((left, right) => {
      const fileOrder = left.file.localeCompare(right.file) || (left.line ?? Number.MAX_SAFE_INTEGER) - (right.line ?? Number.MAX_SAFE_INTEGER) || (left.character ?? Number.MAX_SAFE_INTEGER) - (right.character ?? Number.MAX_SAFE_INTEGER);
      if (sort === 'file') return fileOrder || (severityPriority[left.severity ?? 99] ?? 4) - (severityPriority[right.severity ?? 99] ?? 4);
      return (severityPriority[left.severity ?? 99] ?? 4) - (severityPriority[right.severity ?? 99] ?? 4) || fileOrder;
    });
}

export function projectProblemItem(problem: ProjectProblem, index: number): TuiItem {
  const severity = diagnosticSeverityName(problem.severity);
  const location = `${problem.file}:${problem.line === null ? '?' : problem.line + 1}:${problem.character === null ? '?' : problem.character + 1}`;
  return {
    key: `problem:${index}:${location}`,
    title: `${location} · ${severity}`,
    status: severity,
    subtitle: `${problem.source || 'Language server'}${problem.code ? ` · ${problem.code}` : ''}`,
    detail: `${location}\n${severity}${problem.code ? ` · ${problem.code}` : ''}${problem.source ? ` · ${problem.source}` : ''}\n${cleanProjectFileDisplay(problem.message)}`,
    tone: problem.severity === 1 ? 'error' : problem.severity === 2 ? 'warning' : problem.severity === 3 ? 'success' : 'muted',
    kind: 'problem',
    problemLocation: { file: problem.file, line: problem.line, character: problem.character }
  };
}

/** Query one explicitly selected project file through Harness Buddy's approved LSP boundary. */
export async function queryProjectProblems(projectPath: string, filePath: string, home?: string): Promise<ProjectProblemsSnapshot> {
  const result = await queryLspServer({ projectPath, filePath, operation: 'diagnostics', persistent: false, timeoutMs: 8000, ...(home ? { home } : {}) });
  if (result.file !== filePath) throw new Error('The language server returned diagnostics for a different project file.');
  const freshness = result.diagnosticsFreshness ?? 'unavailable';
  const diagnostics = freshness === 'unavailable' || !Array.isArray(result.result) ? [] : result.result.map((item): ProjectProblem => {
    const row = item && typeof item === 'object' ? item as Record<string, unknown> : {};
    const position = (value: unknown): number | null => Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : null;
    const severity = position(row.severity);
    return {
      file: filePath,
      line: position(row.line),
      character: position(row.character),
      severity,
      code: typeof row.code === 'string' || typeof row.code === 'number' ? cleanProjectFileDisplay(String(row.code).slice(0, 80)) : '',
      source: typeof row.source === 'string' ? cleanProjectFileDisplay(row.source.slice(0, 80)) : '',
      message: typeof row.message === 'string' ? cleanProjectFileDisplay(row.message.slice(0, 400)) : ''
    };
  });
  return { projectPath, filePath, server: result.server, freshness, diagnostics, refreshedAt: Date.now() };
}

export function problemsMatchDocument(snapshot: ProjectProblemsSnapshot | undefined, sourceText: string | undefined, projectPath: string, filePath: string | undefined, currentText: string | undefined, snapshotRoot: { dev: bigint; ino: bigint } | undefined, currentRoot: { dev: bigint; ino: bigint } | null, hasDirtyBuffer = false): snapshot is ProjectProblemsSnapshot {
  return Boolean(snapshot && !hasDirtyBuffer && filePath && currentText !== undefined && snapshotRoot && currentRoot && snapshotRoot.dev === currentRoot.dev && snapshotRoot.ino === currentRoot.ino && snapshot.projectPath === projectPath && snapshot.filePath === filePath && sourceText === currentText);
}

export function diagnosticFreshnessLabel(freshness: DiagnosticFreshness): string {
  return freshness === 'pull-current' ? 'Current · pull response'
    : freshness === 'versioned-push' ? 'Current · versioned server push'
      : freshness === 'unversioned-push' ? 'Current · unversioned server push'
        : 'Unavailable · no current diagnostics';
}
