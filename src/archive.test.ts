import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { unpackSkillArchive, verifyNpmIntegrity } from './archive.js';

const roots: string[] = [];
const temp = (): string => { const path = mkdtempSync(join(tmpdir(), 'harness-buddy-archive-test-')); roots.push(path); return path; };
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1; }
  return (crc ^ 0xffffffff) >>> 0;
}

function zip(name: string, content: string): Buffer {
  const filename = Buffer.from(name);
  const bytes = Buffer.from(content);
  const crc = crc32(bytes);
  const local = Buffer.alloc(30 + filename.length + bytes.length);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x800, 6); local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(bytes.length, 18); local.writeUInt32LE(bytes.length, 22); local.writeUInt16LE(filename.length, 26); filename.copy(local, 30); bytes.copy(local, 30 + filename.length);
  const central = Buffer.alloc(46 + filename.length);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(0x0314, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x800, 8);
  central.writeUInt32LE(crc, 16); central.writeUInt32LE(bytes.length, 20); central.writeUInt32LE(bytes.length, 24); central.writeUInt16LE(filename.length, 28); filename.copy(central, 46);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(central.length, 12); end.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, central, end]);
}

function tar(name: string, content: string, type = '0'): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8); header.write('0000000\0', 108, 8); header.write('0000000\0', 116, 8);
  header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12); header.write('00000000000\0', 136, 12);
  header.fill(32, 148, 156); header[156] = type.charCodeAt(0); header.write('ustar\0', 257, 6); header.write('00', 263, 2);
  let checksum = 0; for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  const bytes = Buffer.from(content);
  const padded = Buffer.alloc(Math.ceil(bytes.length / 512) * 512); bytes.copy(padded);
  return Buffer.concat([header, padded, Buffer.alloc(1024)]);
}

function paxTar(name: string, content: string): Buffer {
  const payload = Buffer.from(`path=${name}\n`);
  let recordLength = payload.length + 2;
  while (String(recordLength).length + 1 + payload.length !== recordLength) recordLength = String(recordLength).length + 1 + payload.length;
  const pax = Buffer.from(`${recordLength} ${payload.toString('utf8')}`);
  const paxHeader = Buffer.alloc(512);
  paxHeader.write('PaxHeaders/file', 0, 100); paxHeader.write('0000644\0', 100, 8); paxHeader.write('0000000\0', 108, 8); paxHeader.write('0000000\0', 116, 8);
  paxHeader.write(`${pax.length.toString(8).padStart(11, '0')}\0`, 124, 12); paxHeader.write('00000000000\0', 136, 12); paxHeader.fill(32, 148, 156); paxHeader[156] = 120;
  paxHeader.write('ustar\0', 257, 6); paxHeader.write('00', 263, 2);
  let checksum = 0; for (const byte of paxHeader) checksum += byte;
  paxHeader.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  const paddedPax = Buffer.alloc(Math.ceil(pax.length / 512) * 512); pax.copy(paddedPax);
  return gzipSync(Buffer.concat([paxHeader, paddedPax, tar('placeholder', content), Buffer.alloc(1024)]));
}

test('ZIP extraction writes inert package files and rejects traversal paths', () => {
  const root = temp();
  const destination = join(root, 'out');
  unpackSkillArchive(zip('package/SKILL.md', '---\nname: package\ndescription: Test package.\n---\n'), destination);
  assert.match(readFileSync(join(destination, 'package', 'SKILL.md'), 'utf8'), /name: package/);
  assert.throws(() => unpackSkillArchive(zip('../escape', 'nope'), join(root, 'bad')), /unsafe path/);
  assert.equal(existsSync(join(root, 'escape')), false);
});

test('tar extraction rejects links and traversal paths', () => {
  const root = temp();
  const destination = join(root, 'tar-out');
  unpackSkillArchive(gzipSync(tar('package/SKILL.md', 'frontmatter')), destination);
  assert.equal(readFileSync(join(destination, 'package', 'SKILL.md'), 'utf8'), 'frontmatter');
  assert.throws(() => unpackSkillArchive(gzipSync(tar('../escape', 'x')), join(root, 'bad-tar')), /unsafe path/);
  assert.throws(() => unpackSkillArchive(gzipSync(tar('package/link', 'target', '2')), join(root, 'bad-link')), /unsupported entry/);
  const longPath = `package/${'a'.repeat(110)}/SKILL.md`;
  unpackSkillArchive(paxTar(longPath, 'pax path'), join(root, 'pax-out'));
  assert.equal(readFileSync(join(root, 'pax-out', longPath), 'utf8'), 'pax path');
});

test('npm SHA-512 integrity is checked against exact archive bytes', () => {
  const bytes = Buffer.from('package archive');
  const valid = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  assert.equal(verifyNpmIntegrity(bytes, valid), true);
  assert.equal(verifyNpmIntegrity(Buffer.from('changed'), valid), false);
});

test('portable archive extraction refuses Windows aliases and unsafe names on every actual platform', () => {
  const root=temp();
  for(const [index,name] of ['package/SKILL.md:extra','package/AUX.txt','package/COM¹.txt','package/CONIN$.txt','package/CONOUT$','package/NUL .txt','package/aux  .extension','package/dir./file','package/dir /file','package/bad?name','package/a:b/file'].entries()){
    assert.throws(()=>unpackSkillArchive(zip(name,'inert'),join(root,'zip-'+index)),/unsafe path/);
    assert.throws(()=>unpackSkillArchive(tar(name,'inert'),join(root,'tar-'+index)),/unsafe path/);
  }
  const alias=Buffer.concat([tar('package/Folder/guide.md','first').subarray(0,-1024),tar('package/folder/second.md','second')]);
  const out=join(root,'alias');
  assert.throws(()=>unpackSkillArchive(alias,out),/unsafe path alias/);
  assert.equal(readFileSync(join(out,'package','Folder','guide.md'),'utf8'),'first');
  assert.equal(existsSync(join(out,'package','folder','second.md')),false);
});
