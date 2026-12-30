import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, opendirSync, readSync, realpathSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import type { TuiItem } from './components.js';

const textExtensions = new Set([
  '.txt', '.md', '.mdx', '.json', '.jsonc', '.yaml', '.yml', '.toml', '.ini', '.csv', '.ts', '.tsx', '.js', '.jsx',
  '.mjs', '.cjs', '.py', '.rs', '.go', '.java', '.kt', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.rb', '.php', '.sh',
  '.bash', '.zsh', '.fish', '.ps1', '.sql', '.html', '.css', '.scss', '.xml', '.svg', '.graphql', '.proto', '.gitignore',
  '.editorconfig', '.env.example'
]);
const maxPreviewBytes = 512 * 1024;
const maxDirectoryEntries = 500;

function supportedTextName(name: string): boolean {
  return textExtensions.has(extname(name).toLowerCase()) || textExtensions.has(name.toLowerCase());
}

export interface ProjectFileEntry {
  name: string;
  kind: 'directory' | 'text' | 'unsupported';
  bytes: number;
}

export interface ProjectRootIdentity { dev: bigint; ino: bigint }

function requireLinuxFdTraversal(): void {
  if (process.platform !== 'linux' || !constants.O_NOFOLLOW || !constants.O_DIRECTORY) {
    throw new Error('Safe project file viewing is unavailable on this platform; no file was opened.');
  }
}

export function cleanProjectFileDisplay(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu,
    char => `⟦U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}⟧`);
}

function segments(relativePath: string): string[] {
  if (isAbsolute(relativePath) || relativePath.includes('\\') || relativePath.includes('\0')) throw new Error('Path is outside the selected project.');
  if (!relativePath) return [];
  const parts = relativePath.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) throw new Error('Path is outside the selected project.');
  return parts;
}

function openProjectDirectory(projectPath: string, relativePath: string, expected?: ProjectRootIdentity): number {
  requireLinuxFdTraversal();
  const root = resolve(projectPath);
  if (realpathSync(root) !== root) throw new Error('The selected project path is not canonical or has changed.');
  const namedBefore = lstatSync(root, { bigint: true });
  if (!namedBefore.isDirectory() || namedBefore.isSymbolicLink()) throw new Error('The selected project is not a regular directory.');
  let fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd, { bigint: true });
    const namedAfter = lstatSync(root, { bigint: true });
    if (!opened.isDirectory() || opened.dev !== namedBefore.dev || opened.ino !== namedBefore.ino || namedAfter.dev !== opened.dev || namedAfter.ino !== opened.ino) {
      throw new Error('The selected project directory changed while it was being opened.');
    }
    if (expected && (opened.dev !== expected.dev || opened.ino !== expected.ino)) throw new Error('The selected project directory changed; refresh before using Files.');
    for (const part of segments(relativePath)) {
      const next = openSync(`/proc/self/fd/${fd}/${part}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      closeSync(fd);
      fd = next;
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function captureProjectRootIdentity(projectPath: string): ProjectRootIdentity {
  const fd = openProjectDirectory(projectPath, '');
  try { const stat = fstatSync(fd, { bigint: true }); return { dev: stat.dev, ino: stat.ino }; }
  finally { closeSync(fd); }
}

export interface ProjectDirectoryListing { entries: ProjectFileEntry[]; symlinks: number }

export function inspectProjectDirectory(projectPath: string, relativeDirectory = '', expected?: ProjectRootIdentity): ProjectDirectoryListing {
  const fd = openProjectDirectory(projectPath, relativeDirectory, expected);
  try {
    const directory = opendirSync(`/proc/self/fd/${fd}`);
    try {
    const rows: ProjectFileEntry[] = [];
    let symlinks = 0;
    let seen = 0;
    for (;;) {
      const entry = directory.readSync();
      if (!entry) break;
      if (++seen > maxDirectoryEntries) throw new Error(`This folder has more than ${maxDirectoryEntries} entries; narrow the view first.`);
      const name = entry.name;
      if (name === '.' || name === '..') continue;
      if (cleanProjectFileDisplay(name) !== name) continue;
      let stat;
      try { stat = lstatSync(`/proc/self/fd/${fd}/${name}`); } catch { continue; }
      if (stat.isSymbolicLink()) { symlinks++; continue; }
      if (stat.isDirectory()) rows.push({ name, kind: 'directory', bytes: 0 });
      else if (stat.isFile()) rows.push({ name, kind: supportedTextName(name) ? 'text' : 'unsupported', bytes: stat.size });
    }
    return { entries: rows.sort((left, right) => Number(right.kind === 'directory') - Number(left.kind === 'directory') || left.name.localeCompare(right.name)), symlinks };
    } finally { directory.closeSync(); }
  } finally { closeSync(fd); }
}

export function listProjectFiles(projectPath: string, relativeDirectory = '', expected?: ProjectRootIdentity): ProjectFileEntry[] {
  return inspectProjectDirectory(projectPath, relativeDirectory, expected).entries;
}

export function readProjectTextFile(projectPath: string, relativePath: string, expected?: ProjectRootIdentity): string {
  const parts = segments(relativePath);
  if (!parts.length) throw new Error('Choose a file to preview.');
  const name = parts.at(-1)!;
  if (!supportedTextName(name)) throw new Error('This file type is not supported for text preview.');
  const parent = parts.slice(0, -1).join('/');
  const fd = openProjectDirectory(projectPath, parent, expected);
  let fileFd: number | undefined;
  try {
    fileFd = openSync(`/proc/self/fd/${fd}/${name}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fileFd);
    if (!stat.isFile() || stat.size > maxPreviewBytes) throw new Error(`Text preview is limited to ${maxPreviewBytes} bytes.`);
    const bytes = Buffer.allocUnsafe(maxPreviewBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fileFd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > maxPreviewBytes) throw new Error(`Text preview is limited to ${maxPreviewBytes} bytes.`);
    const after = fstatSync(fileFd);
    if (stat.dev !== after.dev || stat.ino !== after.ino || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs) {
      throw new Error('File changed while it was being previewed. Reopen it to read the current version.');
    }
    const content = bytes.subarray(0, length);
    if (content.includes(0)) throw new Error('Binary-looking files are not shown in the text preview.');
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(content); }
    catch { throw new Error('File is not valid UTF-8 text.'); }
    return cleanProjectFileDisplay(text);
  } finally {
    if (fileFd !== undefined) closeSync(fileFd);
    closeSync(fd);
  }
}

export interface ProjectTextSnapshot {
  text: string;
  version: string;
  fileIdentity: { dev: bigint; ino: bigint };
}

/** Read one bounded UTF-8 file through an anchored descriptor for editable draft seeding/conflict checks. */
export function readProjectTextSnapshot(projectPath: string, relativePath: string, expected?: ProjectRootIdentity): ProjectTextSnapshot {
  const parts = segments(relativePath);
  if (!parts.length) throw new Error('Choose a file to open.');
  const name = parts.at(-1)!;
  if (!supportedTextName(name)) throw new Error('This file type is not supported for text editing.');
  const parentFd = openProjectDirectory(projectPath, parts.slice(0, -1).join('/'), expected);
  let fileFd: number | undefined;
  try {
    fileFd = openSync(`/proc/self/fd/${parentFd}/${name}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = fstatSync(fileFd, { bigint: true });
    if (!before.isFile() || before.size > BigInt(maxPreviewBytes)) throw new Error(`Text editing is limited to ${maxPreviewBytes} bytes.`);
    const bytes = Buffer.allocUnsafe(maxPreviewBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fileFd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > maxPreviewBytes) throw new Error(`Text editing is limited to ${maxPreviewBytes} bytes.`);
    const after = fstatSync(fileFd, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error('File changed while being opened. Reopen it before editing.');
    }
    const content = bytes.subarray(0, length);
    if (content.includes(0)) throw new Error('Binary-looking files are not opened in the text editor.');
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(content); }
    catch { throw new Error('File is not valid UTF-8 text.'); }
    if (cleanProjectFileDisplay(text) !== text) throw new Error('This file contains terminal control or bidirectional formatting characters and remains read-only.');
    const digest = createHash('sha256').update(content).digest('hex');
    return { text, version: `${before.dev}:${before.ino}:${before.size}:${digest}`, fileIdentity: { dev: before.dev, ino: before.ino } };
  } finally {
    if (fileFd !== undefined) closeSync(fileFd);
    closeSync(parentFd);
  }
}

export function validateProjectTextFileName(name: string): string {
  const normalized = name.trim();
  if (!normalized || normalized === '.' || normalized === '..' || normalized.includes('/') || normalized.includes('\\') || normalized.includes('\0') || cleanProjectFileDisplay(normalized) !== normalized) {
    throw new Error('Choose a plain file name without path separators or terminal control characters.');
  }
  if (!supportedTextName(normalized)) throw new Error('Save as supports only recognized UTF-8 text file names.');
  return normalized;
}

/** Create a new project text file without ever replacing an existing directory entry. */
export function createProjectTextFile(projectPath: string, relativeDirectory: string, name: string, text: string, expected?: ProjectRootIdentity): string {
  requireLinuxFdTraversal();
  name = validateProjectTextFileName(name);
  if (text.includes('\0') || cleanProjectFileDisplay(text) !== text) throw new Error('Draft contains unsupported control or bidirectional formatting characters.');
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.byteLength > maxPreviewBytes) throw new Error(`New text files are limited to ${maxPreviewBytes} bytes.`);
  try {
    if (new TextDecoder('utf-8', { fatal: true }).decode(bytes) !== text) throw new Error('Draft is not valid UTF-8 text.');
  } catch { throw new Error('Draft is not valid UTF-8 text.'); }

  const dirFd = openProjectDirectory(projectPath, relativeDirectory, expected);
  const destinationPath = `/proc/self/fd/${dirFd}/${name}`;
  let fileFd: number | undefined;
  let created = false;
  let createdIdentity: { dev: number; ino: number } | undefined;
  let completedWrite = false;
  let resultPath: string | undefined;
  let operationError: Error | undefined;
  try {
    // O_EXCL creates only a missing directory entry; an existing file or symlink is never replaced.
    fileFd = openSync(destinationPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    created = true;
    const initial = fstatSync(fileFd);
    if (!initial.isFile()) throw new Error('The new project entry is not a regular file.');
    createdIdentity = { dev: initial.dev, ino: initial.ino };
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(fileFd, bytes, offset, bytes.length - offset, null);
      if (written <= 0) throw new Error('Could not finish writing the new text file.');
      offset += written;
    }
    fsyncSync(fileFd);
    completedWrite = true;
    const identity = fstatSync(fileFd);
    const entry = lstatSync(destinationPath);
    if (!identity.isFile() || identity.dev !== initial.dev || identity.ino !== initial.ino || identity.size !== bytes.length || entry.dev !== identity.dev || entry.ino !== identity.ino || !entry.isFile()) {
      throw new Error(`New file ${name} changed while saving. Inspect it before retrying.`);
    }
    fsyncSync(dirFd);
    resultPath = childProjectPath(relativeDirectory, name);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not create the new project file.';
    operationError = created
      ? new Error(`${completedWrite ? 'The new file may have been created' : 'The new file may be partial'} (${name}). Inspect it before retrying. ${message}`)
      : error instanceof Error ? error : new Error(message);
  } finally {
    if (fileFd !== undefined) {
      const toClose = fileFd;
      fileFd = undefined;
      try { closeSync(toClose); }
      catch (error) {
        const message = error instanceof Error ? error.message : 'file close failed';
        operationError = operationError
          ? new Error(`${operationError.message} File close also failed: ${message}`)
          : new Error(`The new file may ${completedWrite ? 'exist but close reported an error' : 'be partial after a write/close error'} (${name}). Inspect it before retrying. ${message}`);
      }
    }
    try { closeSync(dirFd); }
    catch (error) {
      const message = error instanceof Error ? error.message : 'project directory close failed';
      operationError = operationError
        ? new Error(`${operationError.message} Project directory close also failed: ${message}`)
        : new Error(`The new file may have been created, but project directory close reported an error (${name}). Inspect before retrying. ${message}`);
    }
  }
  if (operationError) throw operationError;
  if (resultPath === undefined) throw new Error('The new project file was not confirmed. Inspect the project before retrying.');
  return resultPath;
}

export function projectFileItems(projectPath: string, relativeDirectory = '', expected?: ProjectRootIdentity): TuiItem[] {
  return listProjectFiles(projectPath, relativeDirectory, expected).map(entry => ({
    key: `${entry.kind}:${entry.name}`,
    title: entry.name,
    status: entry.kind === 'directory' ? 'Folder' : entry.kind === 'text' ? 'Text preview' : 'Unsupported',
    subtitle: entry.kind === 'directory' ? 'Project folder' : `${entry.bytes} bytes · ${entry.kind === 'text' ? 'existing file read only' : 'not previewed'}`,
    detail: entry.kind === 'directory'
      ? 'Press Enter to open this project folder.'
      : entry.kind === 'text'
        ? 'Press Enter to preview this existing file. It remains read-only; press n to create a separate new text file in this folder.'
        : 'This file is not opened because its format is outside the supported text preview list.',
    kind: entry.kind === 'directory' ? 'folder' : 'file',
    tone: entry.kind === 'unsupported' ? 'muted' : 'success'
  }));
}

export function childProjectPath(relativeDirectory: string, name: string): string {
  const current = segments(relativeDirectory);
  if (name === '..') return current.slice(0, -1).join('/');
  if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') throw new Error('Invalid project entry.');
  return [...current, name].join('/');
}

export function projectFilePathLabel(projectPath: string, relativePath: string): string {
  const root = realpathSync(projectPath);
  const candidate = resolve(root, ...segments(relativePath));
  const rel = relative(root, candidate);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('Path is outside the selected project.');
  return cleanProjectFileDisplay(relativePath || '.');
}
