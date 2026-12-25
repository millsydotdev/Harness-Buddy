import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, parse, resolve, sep } from 'node:path';
import { gunzipSync, inflateRawSync } from 'node:zlib';

const maxFiles = 500;
const maxFileSize = 5_000_000;
const maxTotalSize = 25_000_000;
const maxExpandedSize = 100_000_000;

function safePath(name: string): string {
  if (!name || name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name) || /[\0\r\n]/.test(name)) throw new Error('Archive contains an unsafe path.');
  const parts = name.replace(/\/$/, '').split('/');
  if (!parts.length || parts.some(part => !part || part === '.' || part === '..' ||
      /[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) ||
      /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³]) *(?:\.|$)/i.test(part))) throw new Error('Archive contains an unsafe path.');
  return parts.join('/');
}

function writeEntry(root: string, relativePath: string, paths: Map<string, string>, bytes?: Buffer): void {
  // Archive names are portable slash paths. Refuse ambiguous case aliases
  // (including implicit parent directories) before any filesystem write.
  const parts=relativePath.split('/');
  for(let i=1;i<=parts.length;i++){
    const exact=parts.slice(0,i).join('/');
    const key=exact.toUpperCase();
    const previous=paths.get(key);
    if(previous!==undefined && previous!==exact)throw new Error('Archive contains an unsafe path alias.');
    paths.set(key,exact);
  }
  const target = resolve(root, ...parts);
  if (!target.startsWith(`${resolve(root)}${sep}`)) throw new Error('Archive entry escapes its extraction directory.');
  if (bytes) {
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 });
  } else mkdirSync(target, { recursive: true, mode: 0o700 });
}

function octal(header: Buffer, start: number, length: number): number {
  const text = header.toString('ascii', start, start + length).replace(/\0.*$/, '').trim();
  if (!/^[0-7]+$/.test(text)) throw new Error('Archive has an invalid tar size or checksum.');
  return Number.parseInt(text, 8);
}

function paxPath(data: Buffer): string | undefined {
  let offset = 0;
  let path: string | undefined;
  while (offset < data.length) {
    const space = data.indexOf(32, offset);
    if (space < 0) throw new Error('Archive PAX metadata is malformed.');
    const lengthText = data.toString('ascii', offset, space);
    if (!/^\d+$/.test(lengthText)) throw new Error('Archive PAX metadata is malformed.');
    const length = Number(lengthText);
    const end = offset + length;
    if (length <= space - offset + 2 || end > data.length || data[end - 1] !== 10) throw new Error('Archive PAX metadata is malformed.');
    const record = data.toString('utf8', space + 1, end - 1);
    const equals = record.indexOf('=');
    if (equals < 1) throw new Error('Archive PAX metadata is malformed.');
    const key = record.slice(0, equals);
    if (key === 'path') path = record.slice(equals + 1);
    else if (!['mtime', 'atime', 'ctime', 'uid', 'gid', 'uname', 'gname'].includes(key)) throw new Error(`Archive PAX metadata field is not supported: ${key}.`);
    offset = end;
  }
  return path;
}

function untar(input: Buffer, root: string): void {
  let offset = 0;
  let entries = 0;
  let files = 0;
  let total = 0;
  let pendingPath: string | undefined;
  const paths = new Map<string,string>();
  while (offset + 512 <= input.length) {
    const header = input.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) return;
    if (++entries > maxFiles) throw new Error('Archive exceeds its entry-count limit.');
    const expectedChecksum = octal(header, 148, 8);
    let checksum = 0;
    for (let index = 0; index < header.length; index++) checksum += index >= 148 && index < 156 ? 32 : header[index]!;
    if (checksum !== expectedChecksum) throw new Error('Archive tar checksum failed.');
    const name = header.toString('utf8', 0, 100).replace(/\0.*$/, '');
    const prefix = header.toString('utf8', 345, 500).replace(/\0.*$/, '');
    const headerPath = prefix ? `${prefix}/${name}` : name;
    const size = octal(header, 124, 12);
    const type = header[156] === 0 ? '0' : String.fromCharCode(header[156]!);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > input.length) throw new Error('Archive tar is truncated.');
    if (type === 'x' || type === 'L') {
      if (size > 1_000_000) throw new Error('Archive extended path metadata is too large.');
      const data = input.subarray(dataStart, dataEnd);
      pendingPath = type === 'x' ? paxPath(data) ?? pendingPath : data.toString('utf8').replace(/\0.*$/, '');
      offset = dataStart + Math.ceil(size / 512) * 512;
      continue;
    }
    const path = safePath(pendingPath ?? headerPath);
    pendingPath = undefined;
    if (size > maxFileSize || !['0', '5'].includes(type)) throw new Error('Archive contains an unsupported entry or exceeds its size limit.');
    if (type === '5') {
      if (size !== 0) throw new Error('Archive directory entry has unexpected content.');
      writeEntry(root, path, paths);
    } else {
      if (++files > maxFiles || (total += size) > maxTotalSize) throw new Error('Archive exceeds its file-count or total-size limit.');
      writeEntry(root, path, paths, input.subarray(dataStart, dataEnd));
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  throw new Error('Archive tar is truncated.');
}

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function unzip(input: Buffer, root: string): void {
  const minimum = Math.max(0, input.length - 65_557);
  let eocd = -1;
  for (let offset = input.length - 22; offset >= minimum; offset--) if (input.readUInt32LE(offset) === 0x06054b50) { eocd = offset; break; }
  if (eocd < 0 || input.readUInt16LE(eocd + 4) !== 0 || input.readUInt16LE(eocd + 6) !== 0) throw new Error('Archive is not a supported single-disk ZIP file.');
  const count = input.readUInt16LE(eocd + 10);
  const directorySize = input.readUInt32LE(eocd + 12);
  const directoryStart = input.readUInt32LE(eocd + 16);
  if (input.readUInt16LE(eocd + 8) !== count || count > maxFiles || directoryStart + directorySize > eocd) throw new Error('ZIP exceeds its entry limit or has an invalid directory.');
  let offset = directoryStart;
  let total = 0;
  const names = new Set<string>();
  const paths = new Map<string,string>();
  for (let index = 0; index < count; index++) {
    if (input.readUInt32LE(offset) !== 0x02014b50) throw new Error('ZIP central directory is invalid.');
    const flags = input.readUInt16LE(offset + 8);
    const method = input.readUInt16LE(offset + 10);
    const checksum = input.readUInt32LE(offset + 16);
    const compressedSize = input.readUInt32LE(offset + 20);
    const size = input.readUInt32LE(offset + 24);
    const nameLength = input.readUInt16LE(offset + 28);
    const extraLength = input.readUInt16LE(offset + 30);
    const commentLength = input.readUInt16LE(offset + 32);
    const attributes = input.readUInt32LE(offset + 38);
    const localOffset = input.readUInt32LE(offset + 42);
    const rawName = input.subarray(offset + 46, offset + 46 + nameLength);
    if (!(flags & 0x800) && [...rawName].some(byte => byte > 0x7f)) throw new Error('ZIP filenames must be UTF-8 or ASCII.');
    const name = rawName.toString('utf8');
    const path = safePath(name);
    const mode = attributes >>> 16;
    const fileType = mode & 0o170000;
    const directory = name.endsWith('/');
    if (names.has(path) || flags & 1 || ![0, 8].includes(method) || (fileType !== 0 && fileType !== (directory ? 0o040000 : 0o100000)) || size > maxFileSize) throw new Error('ZIP contains a duplicate, encrypted, unsupported, or oversized entry.');
    names.add(path);
    if (directory) {
      if (size !== 0) throw new Error('ZIP directory entry has unexpected content.');
      writeEntry(root, path, paths);
    } else {
      if ((total += size) > maxTotalSize || input.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('ZIP exceeds its total-size limit or has an invalid local header.');
      const localNameLength = input.readUInt16LE(localOffset + 26);
      const localExtraLength = input.readUInt16LE(localOffset + 28);
      if (!input.subarray(localOffset + 30, localOffset + 30 + localNameLength).equals(rawName)) throw new Error('ZIP local and central filenames do not match.');
      const dataStart = localOffset + 30 + localNameLength + localExtraLength;
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > directoryStart) throw new Error('ZIP entry data overlaps its central directory.');
      const packed = input.subarray(dataStart, dataEnd);
      const content = method === 0 ? packed : inflateRawSync(packed, { maxOutputLength: maxFileSize });
      if (content.byteLength !== size || crc32(content) !== checksum) throw new Error('ZIP entry integrity check failed.');
      writeEntry(root, path, paths, content);
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
}

export function unpackSkillArchive(archive: Buffer, destination: string): void {
  if (!archive.length || archive.byteLength > maxTotalSize || resolve(destination) === parse(resolve(destination)).root) throw new Error('Archive is empty, too large, or has an invalid destination.');
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  const expanded = archive[0] === 0x1f && archive[1] === 0x8b ? gunzipSync(archive, { maxOutputLength: maxExpandedSize }) : archive;
  if (expanded.byteLength > maxExpandedSize) throw new Error('Expanded archive exceeds its size limit.');
  if (expanded.length >= 4 && expanded.readUInt32LE(0) === 0x04034b50) unzip(expanded, destination);
  else untar(expanded, destination);
}

export function verifyNpmIntegrity(archive: Buffer, integrity: string): boolean {
  const match = integrity.match(/^sha512-([A-Za-z0-9+/=]+)$/);
  return Boolean(match && createHash('sha512').update(archive).digest('base64') === match[1]);
}
