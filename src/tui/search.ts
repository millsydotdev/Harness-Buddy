import { createHash } from 'node:crypto';
import { captureProjectRootIdentity, cleanProjectFileDisplay, inspectProjectDirectory, readProjectTextSnapshot, type ProjectRootIdentity } from './files.js';

const generatedDirectories = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage', '.next', '.nuxt', '.cache', 'vendor', 'target', 'out']);
const maxFileBytes = 512 * 1024;
const defaultLimits = { maxFiles: 2_000, maxEntries: 4_000, maxBytes: 32 * 1024 * 1024, maxResults: 200, maxDepth: 12, maxElapsedMs: 5_000 } as const;

export interface ProjectSearchOptions {
  caseSensitive?: boolean;
  wholeWord?: boolean;
  maxFiles?: number;
  maxEntries?: number;
  maxBytes?: number;
  maxResults?: number;
  maxDepth?: number;
  maxElapsedMs?: number;
}

export interface ProjectSearchMatch {
  key: string;
  source: 'disk' | 'draft';
  path: string;
  line: number;
  column: number;
  matchedText: string;
  lineText: string;
  bufferId?: string;
  dirty?: boolean;
  version?: string;
}

export interface ProjectSearchResult {
  source: 'disk';
  matches: ProjectSearchMatch[];
  filesScanned: number;
  bytesRead: number;
  skipped: { generatedDirectories: number; ignored: number; unsupported: number; oversized: number; binary: number; unsafe: number; symlinks: number };
  truncated: boolean;
  cancelled: boolean;
  warning?: string;
}

export interface ProjectSearchControl {
  isCancelled?: () => boolean;
  onProgress?: (progress: { filesScanned: number; matches: number }) => void;
}

export interface SearchBuffer {
  id: string;
  path: string;
  text: string;
  dirty: boolean;
}

function validateQuery(query: string): string {
  if (query.length > 128 || cleanProjectFileDisplay(query) !== query || /[\r\n\0]/u.test(query)) throw new Error('Search query must be 1–128 safe single-line characters.');
  const normalized = query.trim();
  if (!normalized) throw new Error('Search query is empty. Enter text to search for.');
  if (Array.from(normalized).length > 128) throw new Error('Search query must be 1–128 safe single-line characters.');
  return normalized;
}

function escapeRegex(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function matcherFor(query: string, options: ProjectSearchOptions): RegExp {
  const body = escapeRegex(query);
  const expression = options.wholeWord ? `(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])` : body;
  return new RegExp(expression, options.caseSensitive ? 'gu' : 'giu');
}

function globRegex(pattern: string): RegExp | undefined {
  let source = '';
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!;
    if (char === '*') {
      if (pattern[index + 1] === '*') { source += '.*'; index++; }
      else source += '[^/]*';
    } else if (char === '?') source += '[^/]';
    else source += char.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
  }
  try { return new RegExp(source); } catch { return undefined; }
}

interface IgnoreRule { base: string; regex: RegExp; directoryOnly: boolean; directoryPrefix: RegExp }
function parseIgnoreRules(text: string, basePath: string): { rules: IgnoreRule[]; warning?: string } {
  const patterns = text.split(/\r?\n/u).map(row => row.trim()).filter(row => row && !row.startsWith('#'));
  if (patterns.some(row => row.startsWith('!'))) return { rules: [], warning: 'Project .gitignore contains negation rules; only standard generated folders are skipped.' };
  const rules: IgnoreRule[] = [];
  for (let pattern of patterns) {
    if (pattern.includes('\\')) continue;
    const directoryOnly = pattern.endsWith('/');
    const anchored = pattern.startsWith('/');
    pattern = pattern.replace(/^\//u, '').replace(/\/$/u, '');
    if (!pattern || pattern.startsWith('!')) continue;
    const slash = pattern.includes('/');
    const glob = globRegex(pattern);
    if (!glob) continue;
    const prefix = slash || anchored ? `^(?:${glob.source})` : `(?:^|/)(?:${glob.source})`;
    const expression = new RegExp(`${prefix}${directoryOnly ? '(?:/.*)?' : ''}$`);
    const directoryPrefix = new RegExp(`${prefix}/.+$`);
    rules.push({ base:basePath, regex: expression, directoryOnly, directoryPrefix });
  }
  return { rules };
}

function ignored(path: string, directory: boolean, rules: readonly IgnoreRule[]): boolean {
  return rules.some(rule => {
    const relative = !rule.base ? path : path === rule.base ? '' : path.startsWith(`${rule.base}/`) ? path.slice(rule.base.length + 1) : undefined;
    if (relative === undefined || !relative) return false;
    return directory ? rule.regex.test(relative) : rule.directoryOnly ? rule.directoryPrefix.test(relative) : rule.regex.test(relative);
  });
}

function lineMatches(text: string, query: string, options: ProjectSearchOptions, cap: number): Omit<ProjectSearchMatch, 'key' | 'source' | 'path' | 'bufferId' | 'dirty' | 'version'>[] {
  const rows: Omit<ProjectSearchMatch, 'key' | 'source' | 'path' | 'bufferId' | 'dirty' | 'version'>[] = [];
  const regex = matcherFor(query, options);
  const lines = text.split('\n');
  for (let lineIndex = 0; lineIndex < lines.length && rows.length < cap; lineIndex++) {
    const line = lines[lineIndex]!;
    regex.lastIndex = 0;
    for (let match = regex.exec(line); match && rows.length < cap; match = regex.exec(line)) {
      if (!match[0].length) { regex.lastIndex++; continue; }
      const before = Array.from(line.slice(0, match.index)).length;
      const points = Array.from(line);
      const start = Math.max(0, Math.min(before - 60, points.length - 180));
      const end = Math.min(points.length, start + 180);
      const excerpt = `${start > 0 ? '…' : ''}${points.slice(start, end).join('')}${end < points.length ? '…' : ''}`;
      rows.push({ line: lineIndex + 1, column: before + 1, matchedText: cleanProjectFileDisplay(match[0]), lineText: cleanProjectFileDisplay(excerpt) });
    }
  }
  return rows;
}

export function searchTextBuffer(bufferId: string, path: string, text: string, rawQuery: string, options: ProjectSearchOptions = {}, dirty = false, maxResults = 200): ProjectSearchMatch[] {
  const query = validateQuery(rawQuery);
  const version=createHash('sha256').update(text,'utf8').digest('hex');
  return lineMatches(text, query, options, maxResults).map((match, index) => ({ ...match, key: `draft:${bufferId}:${match.line}:${match.column}:${index}`, source: 'draft', path: cleanProjectFileDisplay(path), bufferId, dirty, version }));
}

export async function searchProjectText(projectPath: string, expectedRoot: ProjectRootIdentity, rawQuery: string, options: ProjectSearchOptions = {}, control: ProjectSearchControl = {}): Promise<ProjectSearchResult> {
  const query = validateQuery(rawQuery);
  const limits = {
    maxFiles: Math.max(1, Math.min(options.maxFiles ?? defaultLimits.maxFiles, defaultLimits.maxFiles)),
    maxEntries: Math.max(1, Math.min(options.maxEntries ?? defaultLimits.maxEntries, defaultLimits.maxEntries)),
    maxBytes: Math.max(1, Math.min(options.maxBytes ?? defaultLimits.maxBytes, defaultLimits.maxBytes)),
    maxResults: Math.max(1, Math.min(options.maxResults ?? defaultLimits.maxResults, defaultLimits.maxResults)),
    maxDepth: Math.max(0, Math.min(options.maxDepth ?? defaultLimits.maxDepth, defaultLimits.maxDepth)),
    maxElapsedMs: Math.max(1, Math.min(options.maxElapsedMs ?? defaultLimits.maxElapsedMs, defaultLimits.maxElapsedMs))
  };
  const start = Date.now();
  const result: ProjectSearchResult = { source: 'disk', matches: [], filesScanned: 0, bytesRead: 0, skipped: { generatedDirectories: 0, ignored: 0, unsupported: 0, oversized: 0, binary: 0, unsafe: 0, symlinks: 0 }, truncated: false, cancelled: false };
  const initial = captureProjectRootIdentity(projectPath);
  if (initial.dev !== expectedRoot.dev || initial.ino !== expectedRoot.ino) throw new Error('The selected project changed. Refresh Files before searching.');
  const stack: { path: string; depth: number; rules: IgnoreRule[] }[] = [{ path: '', depth: 0, rules: [] }];
  let entriesVisited = 0;
  let ignoreBytesRead = 0;
  let shouldStop = false;
  while (stack.length && !shouldStop) {
    if (control.isCancelled?.()) { result.cancelled = true; break; }
    if (Date.now() - start > limits.maxElapsedMs) { result.truncated = true; break; }
    const directory = stack.pop()!;
    let listing;
    try { listing = inspectProjectDirectory(projectPath, directory.path, expectedRoot); }
    catch { result.skipped.unsafe++; continue; }
    result.skipped.symlinks += listing.symlinks;
    const activeRules=[...directory.rules];
    const ignoreFile=listing.entries.find(entry=>entry.name==='.gitignore'&&entry.kind==='text');
    if(ignoreFile){
      if(ignoreFile.bytes>maxFileBytes||ignoreBytesRead+ignoreFile.bytes>1024*1024)result.warning='Some .gitignore files exceeded the 1 MiB configuration budget; remaining custom ignore rules were not loaded.';
      else try{
        const ignorePath=directory.path?`${directory.path}/.gitignore`:'.gitignore';
        const parsed=parseIgnoreRules(readProjectTextSnapshot(projectPath,ignorePath,expectedRoot).text,directory.path);
        ignoreBytesRead+=ignoreFile.bytes;activeRules.push(...parsed.rules);
        if(parsed.warning)result.warning=parsed.warning;
      }catch{result.warning='A project .gitignore file was unreadable; standard generated folders remain excluded.';}
    }
    for (const entry of listing.entries) {
      if (Date.now() - start > limits.maxElapsedMs) { result.truncated = true; shouldStop = true; break; }
      if (control.isCancelled?.()) { result.cancelled = true; shouldStop = true; break; }
      entriesVisited++;
      if (entriesVisited > limits.maxEntries) { result.truncated = true; shouldStop = true; break; }
      const path = directory.path ? `${directory.path}/${entry.name}` : entry.name;
      if (entry.kind === 'directory') {
        if (generatedDirectories.has(entry.name.toLowerCase())) { result.skipped.generatedDirectories++; continue; }
        if (ignored(path, true, activeRules)) { result.skipped.ignored++; continue; }
        if (directory.depth >= limits.maxDepth) { result.truncated = true; continue; }
        stack.push({ path, depth: directory.depth + 1, rules: activeRules });
        continue;
      }
      if (ignored(path, false, activeRules)) { result.skipped.ignored++; continue; }
      if (entry.kind !== 'text') { result.skipped.unsupported++; continue; }
      if (entry.bytes > maxFileBytes) { result.skipped.oversized++; continue; }
      if (result.filesScanned >= limits.maxFiles || result.bytesRead + entry.bytes > limits.maxBytes) { result.truncated = true; shouldStop = true; break; }
      result.filesScanned++;
      try {
        const snapshot = readProjectTextSnapshot(projectPath, path, expectedRoot);
        const bytes = Buffer.byteLength(snapshot.text, 'utf8');
        if (bytes > maxFileBytes) { result.skipped.oversized++; continue; }
        if (result.bytesRead + bytes > limits.maxBytes) { result.truncated = true; shouldStop = true; break; }
        result.bytesRead += bytes;
        const remaining = limits.maxResults - result.matches.length;
        const matches = lineMatches(snapshot.text, query, options, remaining + 1);
        if (matches.length > remaining) { result.matches.push(...matches.slice(0, remaining).map((match, index) => ({ ...match, key: `disk:${path}:${match.line}:${match.column}:${index}`, source: 'disk' as const, path, version: snapshot.version }))); result.truncated = true; shouldStop = true; break; }
        result.matches.push(...matches.map((match, index) => ({ ...match, key: `disk:${path}:${match.line}:${match.column}:${index}`, source: 'disk' as const, path, version: snapshot.version })));
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (/Binary-looking/u.test(message)) result.skipped.binary++;
        else if (/limited to/u.test(message)) result.skipped.oversized++;
        else result.skipped.unsafe++;
      }
      if (result.filesScanned===1 || (result.filesScanned & 7) === 0) {
        control.onProgress?.({ filesScanned: result.filesScanned, matches: result.matches.length });
        await new Promise<void>(resolve => setImmediate(resolve));
        if (control.isCancelled?.()) { result.cancelled = true; shouldStop = true; break; }
      }
    }
  }
  const finalRoot = captureProjectRootIdentity(projectPath);
  if (finalRoot.dev !== expectedRoot.dev || finalRoot.ino !== expectedRoot.ino) throw new Error('The selected project changed during search. Refresh Files before using results.');
  control.onProgress?.({ filesScanned: result.filesScanned, matches: result.matches.length });
  return result;
}
