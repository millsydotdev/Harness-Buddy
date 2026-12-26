import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { currentGitSha, goalProjectKey, recordUiQaVerificationResult, recordVerificationResult, type VerificationRecord } from './goals.js';
import { redactSecretsInText } from './native_config.js';
import { dataHome } from './store.js';
import { ensureWindowsPrivateDirectory, prepareWindowsAclReplacement, replaceWindowsAclFile, windowsPrivateAcl, writePrivateNewFile } from './windows_acl.js';

export type UiQaViewportCheck = {
  name: string;
  width: number;
  height: number;
  horizontalOverflowPx: number;
  screenshotPng?: Buffer;
};

export type UiQaVisualDiff = {
  viewport: string;
  baselinePath: string;
  diffImagePath?: string;
  status: 'baseline-created' | 'baseline-updated' | 'matched' | 'regression';
  diffPct: number;
  changedPixels: number;
  totalPixels: number;
  dimensionsMatched: boolean;
};

export type UiQaFinding = {
  severity: 'error' | 'warning';
  code: string;
  message: string;
};

export type UiQaRunnerResult = {
  engine: 'playwright' | 'http-static' | 'custom';
  httpStatus: number;
  title: string;
  consoleErrors: string[];
  failedRequests: string[];
  viewports: UiQaViewportCheck[];
  a11yFindings: UiQaFinding[];
  axeEngineUsed?: boolean;
};

type BrowserUnavailableReason = 'module-missing' | 'browser-binary-missing';
type BrowserFailureReason = 'module-load-failed' | 'browser-launch-failed' | 'browser-check-failed';
export type UiQaBrowserStatus = 'checked' | BrowserUnavailableReason | BrowserFailureReason | 'custom';

type UiQaVerificationAuthority = {
  projectKey: string;
  checkName: string;
  gitSha: string | null;
  passed: boolean;
  coverage: 'browser' | 'visual' | null;
};
// The mint stays private to the actual UI service. Persisted authority cannot
// be supplied by custom runners or the generic goal verification API.
const uiQaAuthorities = new WeakMap<object, UiQaVerificationAuthority>();
export function consumeUiQaVerificationReceipt(receipt: object): UiQaVerificationAuthority | null {
  const value = uiQaAuthorities.get(receipt);
  if (!value) return null;
  uiQaAuthorities.delete(receipt);
  return value;
}

export type UiQaReport = {
  schemaVersion: 1;
  url: string;
  passed: boolean;
  engine: UiQaRunnerResult['engine'];
  browserStatus: UiQaBrowserStatus;
  browserEvidence: boolean;
  visualEvidence: boolean;
  axeEngineUsed: boolean;
  httpStatus: number;
  title: string;
  consoleErrorCount: number;
  failedRequestCount: number;
  overflowCount: number;
  a11yErrorCount: number;
  visualRegressionCount: number;
  visualDiffs: UiQaVisualDiff[];
  findings: UiQaFinding[];
  verification: VerificationRecord;
};

const rawSecretInHtml = /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16})\b/;
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const maxBaselineBytes = 64 * 1024 * 1024;
const missingPath = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

function canonicalBaselineDirectory(path: string, create: boolean): boolean {
  const full=resolve(path), chain:string[]=[];
  for(let cursor=full;;cursor=dirname(cursor)){chain.push(cursor);if(cursor===dirname(cursor))break;}
  for(const directory of chain.reverse()){
    try {
      const stat=lstatSync(directory);
      if(!stat.isDirectory()||stat.isSymbolicLink()||realpathSync(directory)!==directory)throw new Error('UI baseline directory is not ordinary and canonical.');
    } catch(error) {
      if(!missingPath(error))throw error;
      if(!create)return false;
      if(process.platform==='win32')ensureWindowsPrivateDirectory(directory);
      else {try{mkdirSync(directory,{mode:0o700});}catch(failure){if((failure as NodeJS.ErrnoException).code!=='EEXIST')throw failure;}}
      const stat=lstatSync(directory);
      if(!stat.isDirectory()||stat.isSymbolicLink()||realpathSync(directory)!==directory)throw new Error('UI baseline directory authority changed.');
    }
  }
  if(process.platform!=='win32'){
    const privateDirectory=lstatSync(full);
    if(privateDirectory.uid!==process.getuid?.()||(privateDirectory.mode&0o077)!==0)throw new Error('UI baseline directory is not private to the current owner.');
  }
  windowsPrivateAcl(full,'directory',true);
  return true;
}
type CheckedBaseline = {bytes:Buffer; stat:BigIntStats; acl:string|undefined};
function sameBaselineFile(a:BigIntStats,b:BigIntStats):boolean {
  return a.isFile()&&b.isFile()&&a.nlink===1n&&b.nlink===1n&&a.dev===b.dev&&a.ino===b.ino&&
    a.birthtimeNs===b.birthtimeNs&&a.ctimeNs===b.ctimeNs&&a.mtimeNs===b.mtimeNs&&a.size===b.size&&a.mode===b.mode;
}
function readCheckedBaseline(path:string):CheckedBaseline|undefined {
  path=resolve(path);
  if(!canonicalBaselineDirectory(dirname(path),false))return undefined;
  let initial:BigIntStats;
  try{initial=lstatSync(path,{bigint:true});}catch(error){if(missingPath(error))return undefined;throw error;}
  if(!initial.isFile()||initial.nlink!==1n||initial.size<0n||initial.size>BigInt(maxBaselineBytes)||realpathSync(path)!==path)
    throw new Error('UI baseline must be an ordinary canonical single-link file within the bounded size.');
  if(process.platform!=='win32'&&(initial.uid!==BigInt(process.getuid?.()??-1)||(initial.mode&0o077n)!==0n))throw new Error('UI baseline file is not private to the current owner.');
  const acl=windowsPrivateAcl(path);
  const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try{
    if(!sameBaselineFile(initial,fstatSync(fd,{bigint:true})))throw new Error('UI baseline changed before checked read.');
    const bytes=Buffer.alloc(Number(initial.size));let offset=0;
    while(offset<bytes.length){const count=readSync(fd,bytes,offset,bytes.length-offset,offset);if(!count)throw new Error('UI baseline truncated during checked read.');offset+=count;}
    if(readSync(fd,Buffer.alloc(1),0,1,offset)!==0||!sameBaselineFile(initial,fstatSync(fd,{bigint:true}))||
      !sameBaselineFile(initial,lstatSync(path,{bigint:true}))||realpathSync(path)!==path||windowsPrivateAcl(path)!==acl)
      throw new Error('UI baseline changed during checked read.');
    return {bytes,stat:initial,acl};
  }finally{closeSync(fd);}
}
function matchesBaseline(expected:CheckedBaseline|undefined,actual:CheckedBaseline|undefined):boolean {
  return expected===undefined?actual===undefined:actual!==undefined&&expected.acl===actual.acl&&sameBaselineFile(expected.stat,actual.stat)&&expected.bytes.equals(actual.bytes);
}
/** Checked path-based publication; no same-UID/noncooperating editor CAS claim.
 * Native Windows replacements reuse the established exact private ACL gate. */
function writeCheckedBaseline(path:string,bytes:Buffer,expected:CheckedBaseline|undefined):void {
  path=resolve(path);
  if(bytes.length>maxBaselineBytes||!bytes.subarray(0,PNG_SIG.length).equals(PNG_SIG))throw new Error('UI baseline PNG is invalid or oversized.');
  if(!matchesBaseline(expected,readCheckedBaseline(path)))throw new Error('UI baseline changed before publication.');
  canonicalBaselineDirectory(dirname(path),true);
  if(expected===undefined){
    writePrivateNewFile(path,bytes);
  } else {
    if(process.platform==='win32'&&(bytes.length>2*1024*1024||expected.bytes.length>2*1024*1024))
      throw new Error('UI baseline replacement exceeds the qualified Windows private replacement size; original baseline retained.');
    const temporary=join(dirname(path),'.hb-ui-baseline-'+randomUUID()+'.tmp');
    const fd=openSync(temporary,'wx',0o600);
    const owned=fstatSync(fd,{bigint:true});
    try{
      try{prepareWindowsAclReplacement(temporary,expected.acl);writeFileSync(fd,bytes);if(process.platform!=='win32')fchmodSync(fd,Number(expected.stat.mode&0o777n));fsyncSync(fd);}finally{closeSync(fd);}
      if(!matchesBaseline(expected,readCheckedBaseline(path)))throw new Error('UI baseline changed before replacement.');
      const staged=readCheckedBaseline(temporary);
      if(!staged||staged.stat.dev!==owned.dev||staged.stat.ino!==owned.ino||!staged.bytes.equals(bytes))throw new Error('UI baseline staging authority changed.');
      if(process.platform==='win32')replaceWindowsAclFile(temporary,path,expected.acl,expected.bytes,bytes);
      else renameSync(temporary,path);
    }finally{
      try{const stat=lstatSync(temporary,{bigint:true});if(stat.isFile()&&stat.nlink===1n&&stat.dev===owned.dev&&stat.ino===owned.ino)unlinkSync(temporary);else throw new Error('UI baseline staging ownership changed; cleanup refused.');}
      catch(error){if(!missingPath(error))throw error;}
    }
  }
  const saved=readCheckedBaseline(path);
  if(!saved||!saved.bytes.equals(bytes)||(expected&&(process.platform==='win32'?saved.acl!==expected.acl:(saved.stat.mode&0o777n)!==(expected.stat.mode&0o777n))))
    throw new Error('UI baseline publication could not be confirmed.');
}

type DecodedPng = { width: number; height: number; rgba: Uint8Array };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * Pure-Node decoder for standard 8-bit RGB/RGBA PNG buffers (zero native image dependencies).
 * Returns null for unsupported PNG bit depths/color types so callers can fall back cleanly.
 */
export function decodePngRgba(buf: Buffer): DecodedPng | null {
  if (buf.byteLength < 33 || buf.byteLength > maxBaselineBytes || !buf.subarray(0, 8).equals(PNG_SIG)) return null;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks: Buffer[] = [];
  let pos = 8;
  while (pos + 12 <= buf.byteLength) {
    const length = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    const dataStart = pos + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.byteLength) return null;
    if (type === 'IHDR') {
      if (length !== 13 || pos !== PNG_SIG.length) return null;
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8]!;
      colorType = buf[dataStart + 9]!;
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    pos = dataEnd + 4;
  }
  if (!width || !height || width > 32768 || height > 32768 || width * height > 25_000_000 || bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    return null;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const expectedRawBytes = height * (stride + 1);
  if (!Number.isSafeInteger(expectedRawBytes) || expectedRawBytes <= 0 || expectedRawBytes > 125_000_000) return null;
  let raw: Buffer;
  try {
    // Compressed input size alone does not bound decompression. Refuse extra
    // bytes at the zlib boundary, before allocating an oversized result.
    raw = inflateSync(Buffer.concat(idatChunks), { maxOutputLength: expectedRawBytes });
  } catch {
    return null;
  }
  if (raw.byteLength !== expectedRawBytes) return null;

  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[srcOff + x]!;
      const left = x >= bpp ? recon[dstOff + x - bpp]! : 0;
      const up = y > 0 ? recon[dstOff - stride + x]! : 0;
      const upLeft = y > 0 && x >= bpp ? recon[dstOff - stride + x - bpp]! : 0;
      let out = val;
      if (filter === 1) out = (val + left) & 0xff;
      else if (filter === 2) out = (val + up) & 0xff;
      else if (filter === 3) out = (val + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) out = (val + paeth(left, up, upLeft)) & 0xff;
      else if (filter !== 0) return null;
      recon[dstOff + x] = out;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = recon[i * bpp]!;
    rgba[i * 4 + 1] = recon[i * bpp + 1]!;
    rgba[i * 4 + 2] = recon[i * bpp + 2]!;
    rgba[i * 4 + 3] = bpp === 4 ? recon[i * bpp + 3]! : 255;
  }
  return { width, height, rgba };
}

/**
 * Computes pixel-level visual diff percentage between two PNG screenshot buffers.
 */
export function comparePngBuffers(
  baseline: Buffer,
  current: Buffer,
  channelTolerance = 4
): { diffPct: number; changedPixels: number; totalPixels: number; dimensionsMatched: boolean } {
  if (baseline.equals(current)) {
    const dec = decodePngRgba(baseline);
    const total = dec ? dec.width * dec.height : baseline.byteLength;
    return { diffPct: 0, changedPixels: 0, totalPixels: total, dimensionsMatched: true };
  }
  const a = decodePngRgba(baseline);
  const b = decodePngRgba(current);
  if (!a || !b) {
    // Non-8bit/indexed fallback: binary inequality counts as 100% changed.
    return { diffPct: 100, changedPixels: current.byteLength, totalPixels: Math.max(1, current.byteLength), dimensionsMatched: false };
  }
  if (a.width !== b.width || a.height !== b.height) {
    const total = Math.max(a.width * a.height, b.width * b.height);
    return { diffPct: 100, changedPixels: total, totalPixels: total, dimensionsMatched: false };
  }
  const totalPixels = a.width * a.height;
  let changedPixels = 0;
  for (let i = 0; i < totalPixels; i++) {
    const o = i * 4;
    if (
      Math.abs(a.rgba[o]! - b.rgba[o]!) > channelTolerance ||
      Math.abs(a.rgba[o + 1]! - b.rgba[o + 1]!) > channelTolerance ||
      Math.abs(a.rgba[o + 2]! - b.rgba[o + 2]!) > channelTolerance ||
      Math.abs(a.rgba[o + 3]! - b.rgba[o + 3]!) > channelTolerance
    ) {
      changedPixels++;
    }
  }
  const diffPct = totalPixels > 0 ? Number(((changedPixels / totalPixels) * 100).toFixed(3)) : 0;
  return { diffPct, changedPixels, totalPixels, dimensionsMatched: true };
}

function pngCrc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.byteLength, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(pngCrc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/**
 * Pure-Node RGBA PNG encoder (zero native image dependencies).
 */
export function encodePngRgba(width: number, height: number, rgba: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  return Buffer.concat([PNG_SIG, makePngChunk('IHDR', ihdr), makePngChunk('IDAT', deflateSync(raw)), makePngChunk('IEND', Buffer.alloc(0))]);
}

/**
 * Generates a red-highlighted visual diff PNG comparing `baseline` and `current` RGBA images.
 */
export function renderVisualDiffPng(baseline: Buffer, current: Buffer, channelTolerance = 4): Buffer | null {
  const a = decodePngRgba(baseline);
  const b = decodePngRgba(current);
  if (!a || !b || a.width !== b.width || a.height !== b.height) return null;
  const out = new Uint8Array(a.width * a.height * 4);
  const total = a.width * a.height;
  for (let i = 0; i < total; i++) {
    const o = i * 4;
    const changed = Math.abs(a.rgba[o]! - b.rgba[o]!) > channelTolerance
      || Math.abs(a.rgba[o + 1]! - b.rgba[o + 1]!) > channelTolerance
      || Math.abs(a.rgba[o + 2]! - b.rgba[o + 2]!) > channelTolerance
      || Math.abs(a.rgba[o + 3]! - b.rgba[o + 3]!) > channelTolerance;
    if (changed) {
      out[o] = 220; out[o + 1] = 38; out[o + 2] = 38; out[o + 3] = 255;
    } else {
      const gray = Math.round((b.rgba[o]! * 0.3 + b.rgba[o + 1]! * 0.59 + b.rgba[o + 2]! * 0.11) * 0.45);
      out[o] = gray; out[o + 1] = gray; out[o + 2] = gray; out[o + 3] = 255;
    }
  }
  return encodePngRgba(a.width, a.height, out);
}

/**
 * Lists saved UI QA baseline and visual diff PNG files for a project.
 */
export function listUiBaselines(projectPath = process.cwd(), home = dataHome()): {
  file: string;
  sizeBytes: number;
  isDiff: boolean;
  provenance: 'playwright' | 'custom' | 'legacy-unqualified';
  modifiedAt: string;
}[] {
  const dir = join(home, 'ui-baselines', goalProjectKey(projectPath));
  if (!canonicalBaselineDirectory(dir,false)) return [];
  return readdirSync(dir)
    .filter(f => /^[a-z0-9._-]+\.png$/i.test(f))
    .map(file => {
      const full = join(dir, file);
      const st = lstatSync(full);
      if (!st.isFile() || st.nlink !== 1 || realpathSync(full) !== resolve(full) || st.size > maxBaselineBytes ||
        (process.platform !== 'win32' && (st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0))) return null;
      const provenance = file.startsWith('browser-v2-') ? 'playwright' : file.startsWith('custom-v2-') ? 'custom' : 'legacy-unqualified';
      return { file, sizeBytes: st.size, isDiff: file.endsWith('-diff.png'), provenance,
        modifiedAt: st.mtime.toISOString() } as const;
    })
    .filter((item): item is NonNullable<typeof item> => Boolean(item))
    .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
}

async function runHttpStaticCheck(url: string, timeoutMs: number): Promise<UiQaRunnerResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: 'follow' });
    const html = await res.text();
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    const title = (titleMatch?.[1] ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const findings: UiQaFinding[] = [];
    if (!title) findings.push({ severity: 'error', code: 'missing-title', message: 'Document is missing a non-empty <title>.' });
    if (!/<html[^>]*\blang\s*=/i.test(html)) findings.push({ severity: 'warning', code: 'missing-html-lang', message: 'Document <html> element is missing a lang attribute.' });
    if (!/<meta[^>]*name=["']viewport["']/i.test(html)) findings.push({ severity: 'warning', code: 'missing-viewport-meta', message: 'Missing responsive <meta name="viewport"> tag.' });
    const imgsWithoutAlt = [...html.matchAll(/<img\b(?![^>]*\balt\s*=)[^>]*>/gi)].length;
    if (imgsWithoutAlt > 0) findings.push({ severity: 'error', code: 'img-missing-alt', message: `${imgsWithoutAlt} <img> element(s) missing alt text.` });
    if (rawSecretInHtml.test(html)) findings.push({ severity: 'error', code: 'secret-in-html', message: 'Potential raw secret token detected in rendered HTML.' });
    return {
      engine: 'http-static',
      httpStatus: res.status,
      title,
      consoleErrors: [],
      failedRequests: res.ok ? [] : [`GET ${url} -> ${res.status}`],
      viewports: [],
      a11yFindings: findings,
      axeEngineUsed: false
    };
  } finally {
    clearTimeout(timer);
  }
}

type OptionalPlaywright = { chromium: { launch: (opts: Record<string, unknown>) => Promise<unknown> } };
type PlaywrightAttempt =
  | { kind: 'completed'; result: UiQaRunnerResult }
  | { kind: 'unavailable'; reason: BrowserUnavailableReason }
  | { kind: 'failed'; reason: BrowserFailureReason };

/** Node MODULE_NOT_FOUND also occurs for a present package with a broken
 * main/entry. Check the actual resolver search roots before calling it absent. */
export function resolveOptionalModule(req: NodeRequire, mod: string): string | null {
  try { return req.resolve(mod); } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw err;
    const roots = req.resolve.paths(mod);
    if (!roots) throw err;
    for (const root of roots) {
      for (const extension of ['', '.js', '.json', '.node']) {
        try { lstatSync(join(root, mod + extension)); }
        catch (statError) {
          if ((statError as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw statError;
        }
        // A package, symlink or legacy entry exists: resolution failed, not absent.
        throw err;
      }
    }
    return null;
  }
}

export function loadOptionalPlaywright(req = createRequire(import.meta.url), names: readonly string[] = ['playwright', 'playwright-core']): OptionalPlaywright | null {
  for (const mod of names) {
    const resolved = resolveOptionalModule(req, mod);
    if (!resolved) continue;
    // A resolved but broken dependency is not an absent optional capability.
    const pw = req(resolved) as OptionalPlaywright;
    if (typeof pw?.chromium?.launch !== 'function') throw new Error('Playwright Chromium is not usable.');
    return pw;
  }
  return null;
}

/** Only Playwright's exact browser-registry missing-executable diagnostic,
 * corroborated by an absent expected Chromium revision executable, permits
 * static fallback. Permission, sandbox, dependencies, crashes and navigation
 * failures are genuine browser failures, even if their text mentions a file. */
export function isMissingPlaywrightChromium(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const first = error.message.split(/\r?\n/, 1)[0] ?? '';
  const executable = /^browserType\.launch: Executable doesn't exist at (.+)$/.exec(first)?.[1];
  if (!executable || !isAbsolute(executable) ||
      !/\/(?:chromium_headless_shell|chromium)-[0-9]+\/.+\/(?:chrome-headless-shell(?:\.exe)?|headless_shell(?:\.exe)?|chrome(?:\.exe)?|Chromium|Google Chrome for Testing)$/.test(executable.replaceAll('\\', '/'))) return false;
  try { lstatSync(executable); return false; }
  catch (err) { return (err as NodeJS.ErrnoException).code === 'ENOENT'; }
}

function loadOptionalAxeSource(): string | null {
  const req = createRequire(import.meta.url);
  try {
    const axe = req('axe-core') as { source?: string };
    return typeof axe?.source === 'string' && axe.source.length > 0 ? axe.source : null;
  } catch {
    return null;
  }
}

export async function tryPlaywrightCheck(
  url: string,
  viewports: { name: string; width: number; height: number }[],
  timeoutMs: number,
  captureScreenshots: boolean,
  load: () => OptionalPlaywright | null = loadOptionalPlaywright
): Promise<PlaywrightAttempt> {
  let pw: OptionalPlaywright | null;
  try { pw = load(); } catch { return { kind: 'failed', reason: 'module-load-failed' }; }
  if (!pw) return { kind: 'unavailable', reason: 'module-missing' };

  let launched: unknown;
  try { launched = await pw.chromium.launch({ headless: true, chromiumSandbox: true }); } catch (err) {
    return isMissingPlaywrightChromium(err)
      ? { kind: 'unavailable', reason: 'browser-binary-missing' }
      : { kind: 'failed', reason: 'browser-launch-failed' };
  }
  const browser = launched as {
    newPage: (opts?: Record<string, unknown>) => Promise<{
      setViewportSize: (v: { width: number; height: number }) => Promise<void>;
      on: (event: string, fn: (...args: unknown[]) => void) => void;
      goto: (u: string, o?: Record<string, unknown>) => Promise<{ status: () => number } | null>;
      title: () => Promise<string>;
      evaluate: <T>(fn: () => T | Promise<T>) => Promise<T>;
      addScriptTag: (opts: { content: string }) => Promise<unknown>;
      screenshot: (opts?: Record<string, unknown>) => Promise<Buffer>;
      close: () => Promise<void>;
    }>;
    close: () => Promise<void>;
  };

  try {
    const page = await browser.newPage();
    const consoleErrors: string[] = [];
    const failedRequests: string[] = [];
    page.on('console', (msg: unknown) => {
      const m = msg as { type?: () => string; text?: () => string };
      if (m.type?.() === 'error') consoleErrors.push(redactSecretsInText(m.text?.() ?? 'console error').slice(0, 240));
    });
    page.on('pageerror', (err: unknown) => {
      consoleErrors.push(redactSecretsInText(err instanceof Error ? err.message : String(err)).slice(0, 240));
    });
    page.on('response', (res: unknown) => {
      const r = res as { status?: () => number; url?: () => string };
      const st = r.status?.() ?? 200;
      if (st >= 400) failedRequests.push(`${st} ${r.url?.() ?? ''}`.slice(0, 200));
    });

    await page.setViewportSize(viewports[0] ?? { width: 1280, height: 800 });
    const nav = await page.goto(url, { waitUntil: 'networkidle', timeout: timeoutMs });
    const httpStatus = nav?.status() ?? 0;
    const title = (await page.title()).slice(0, 120);

    const vpResults: UiQaViewportCheck[] = [];
    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      const overflow = await page.evaluate(() => {
        const doc = (globalThis as unknown as { document?: { documentElement?: { scrollWidth: number; clientWidth: number } } }).document?.documentElement;
        return doc ? Math.max(0, doc.scrollWidth - doc.clientWidth) : 0;
      });
      const screenshotPng = captureScreenshots ? await page.screenshot({ fullPage: true, type: 'png' }) : undefined;
      vpResults.push({
        name: vp.name,
        width: vp.width,
        height: vp.height,
        horizontalOverflowPx: overflow,
        ...(screenshotPng ? { screenshotPng } : {})
      });
    }

    const a11yFindings: UiQaFinding[] = [];
    if (!title) a11yFindings.push({ severity: 'error', code: 'missing-title', message: 'Page has no title.' });

    // Run full axe-core WCAG 2.2 AA audit when axe-core is available; otherwise fall back to built-in DOM checks.
    const axeSource = loadOptionalAxeSource();
    let axeEngineUsed = false;
    if (axeSource) {
      try {
        await page.addScriptTag({ content: axeSource });
        const axeViolations = await page.evaluate(async () => {
          const axe = (globalThis as unknown as { axe?: { run: (ctx: unknown, opts: unknown) => Promise<{ violations: { id: string; impact?: string; help: string; nodes: unknown[] }[] }> } }).axe;
          if (!axe) return [];
          const res = await axe.run((globalThis as unknown as { document: unknown }).document, {
            runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] }
          });
          return res.violations.map(v => ({ id: v.id, impact: v.impact ?? 'moderate', help: v.help, count: v.nodes.length }));
        });
        axeEngineUsed = true;
        for (const v of axeViolations) {
          const severity: 'error' | 'warning' = v.impact === 'critical' || v.impact === 'serious' ? 'error' : 'warning';
          a11yFindings.push({ severity, code: `axe:${v.id}`, message: `${v.help} (${v.count} element(s), impact=${v.impact})` });
        }
      } catch {
        axeEngineUsed = false;
      }
    }

    if (!axeEngineUsed) {
      const domAudit = await page.evaluate(() => {
        const doc = (globalThis as unknown as { document?: { documentElement?: { lang?: string }; querySelectorAll: (s: string) => Iterable<{ getAttribute: (n: string) => string | null; textContent?: string | null }> } }).document;
        if (!doc) return { hasLang: false, imgsNoAlt: 0, emptyButtons: 0 };
        const imgsNoAlt = [...doc.querySelectorAll('img')].filter(img => img.getAttribute('alt') === null).length;
        const emptyButtons = [...doc.querySelectorAll('button')].filter(btn => !(btn.textContent?.trim() || btn.getAttribute('aria-label')?.trim())).length;
        return { hasLang: Boolean(doc.documentElement?.lang?.trim()), imgsNoAlt, emptyButtons };
      });
      if (!domAudit.hasLang) a11yFindings.push({ severity: 'warning', code: 'missing-html-lang', message: '<html> is missing a lang attribute.' });
      if (domAudit.imgsNoAlt > 0) a11yFindings.push({ severity: 'error', code: 'img-missing-alt', message: `${domAudit.imgsNoAlt} image(s) missing alt attribute.` });
      if (domAudit.emptyButtons > 0) a11yFindings.push({ severity: 'error', code: 'button-missing-label', message: `${domAudit.emptyButtons} button(s) missing accessible text or aria-label.` });
    }

    await page.close();
    return { kind: 'completed', result: { engine: 'playwright', httpStatus, title, consoleErrors, failedRequests, viewports: vpResults, a11yFindings, axeEngineUsed } };
  } catch {
    return { kind: 'failed', reason: 'browser-check-failed' };
  } finally {
    try { await browser.close(); } catch { return { kind: 'failed', reason: 'browser-check-failed' }; }
  }
}

/**
 * Runs a Visual/UI QA verification check (Playwright + axe-core WCAG 2.2 AA + PNG visual diffing when
 * available, otherwise HTTP structural/a11y check, or custom injected runner) and records a SHA-bound
 * verification into `goals.sqlite`.
 */
/** Exact origin, route and viewport tuple; custom and legacy baselines are
 * deliberately ineligible as actual Playwright references. */
export function uiQaBaselineName(engine: 'playwright' | 'custom', url: URL, viewport: Pick<UiQaViewportCheck, 'name' | 'width' | 'height'>): string {
  const route = createHash('sha256').update(JSON.stringify([url.origin, url.pathname, url.search])).digest('hex').slice(0, 16);
  const vp = createHash('sha256').update(JSON.stringify([viewport.name, viewport.width, viewport.height])).digest('hex').slice(0, 16);
  return `${engine === 'playwright' ? 'browser' : 'custom'}-v2-${route}-${vp}.png`;
}

export async function runUiQaCheck(options: {
  url: string;
  projectPath?: string;
  checkName?: string;
  viewports?: { name: string; width: number; height: number }[];
  maxConsoleErrors?: number;
  maxFailedRequests?: number;
  maxDiffPct?: number;
  updateBaselines?: boolean;
  captureScreenshots?: boolean;
  requireBrowser?: boolean;
  requireVisual?: boolean;
  timeoutMs?: number;
  runner?: (url: string) => Promise<UiQaRunnerResult>;
  home?: string;
}): Promise<UiQaReport> {
  const parsed = new URL(options.url.trim());
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('UI QA target URL must use http: or https:.');
  const url = parsed.toString();
  const home = options.home ?? dataHome();
  const requestedName = options.checkName?.trim().toLowerCase();
  // Explicit visual operations cannot be silently satisfied by HTTP-only.
  // The reserved check names retain their required coverage on later runs.
  const requireVisual = Boolean(options.requireVisual || requestedName === 'ui-qa-visual' ||
    (!options.runner && (options.updateBaselines || options.maxDiffPct !== undefined)));
  const requireBrowser = Boolean(options.requireBrowser || requestedName === 'ui-qa-browser' || requireVisual);
  const checkName = requestedName ?? (requireVisual ? 'ui-qa-visual' : requireBrowser ? 'ui-qa-browser' : 'ui-qa');
  if ((requireVisual && checkName !== 'ui-qa-visual') || (requireBrowser && !requireVisual && checkName !== 'ui-qa-browser')) {
    throw new Error('Required UI coverage must use its reserved ui-qa-browser or ui-qa-visual check name.');
  }
  const startingSha = currentGitSha(options.projectPath);
  const timeoutMs = Math.max(2000, Math.min(60_000, options.timeoutMs ?? 15_000));
  if (options.maxDiffPct !== undefined && !Number.isFinite(options.maxDiffPct)) throw new Error('Visual diff threshold must be a finite number.');
  const maxDiffPct = Math.max(0, Math.min(100, options.maxDiffPct ?? 1.0));
  const viewports = options.viewports ?? [
    { name: 'desktop', width: 1280, height: 800 },
    { name: 'mobile', width: 390, height: 844 }
  ];

  let raw: UiQaRunnerResult;
  let browserStatus: UiQaBrowserStatus;
  const capabilityFindings: UiQaFinding[] = [];
  if (options.runner) {
    // An injected/custom runner is useful for authored checks but is not
    // proof that Harness Buddy performed an actual Playwright browser run.
    raw = { ...await options.runner(url), engine: 'custom' };
    browserStatus = 'custom';
  } else {
    const attempt = await tryPlaywrightCheck(url, viewports, timeoutMs, options.captureScreenshots !== false);
    if (attempt.kind === 'completed') {
      raw = attempt.result;
      browserStatus = 'checked';
    } else if (attempt.kind === 'unavailable') {
      raw = await runHttpStaticCheck(url, timeoutMs);
      browserStatus = attempt.reason;
      capabilityFindings.push({ severity: 'warning', code: 'browser-unavailable',
        message: `HTTP structural checks only (${attempt.reason}); no browser layout, console, viewport, screenshot or rendered accessibility evidence.` });
    } else {
      browserStatus = attempt.reason;
      raw = { engine: 'playwright', httpStatus: 0, title: '', consoleErrors: [], failedRequests: [],
        viewports: [], a11yFindings: [], axeEngineUsed: false };
      capabilityFindings.push({ severity: 'error', code: attempt.reason,
        message: 'Playwright failed; no HTTP fallback was substituted. Check the browser installation and runtime prerequisites.' });
    }
  }

  const browserEvidence = browserStatus === 'checked' && raw.engine === 'playwright' && raw.viewports.length > 0;
  const visualEvidence = browserEvidence && viewports.length > 0 && viewports.every(expected =>
    raw.viewports.some(v => v.name === expected.name && v.width === expected.width && v.height === expected.height &&
      Boolean(v.screenshotPng?.byteLength) && v.screenshotPng!.subarray(0, PNG_SIG.length).equals(PNG_SIG)));
  const findings: UiQaFinding[] = [...raw.a11yFindings, ...capabilityFindings];
  if (requireBrowser && !browserEvidence) findings.push({ severity: 'error', code: 'browser-required', message: 'Actual Playwright browser evidence is required for this check.' });
  if (requireVisual && !visualEvidence) findings.push({ severity: 'error', code: 'visual-required', message: 'Actual screenshot evidence for every requested browser viewport is required for this check.' });
  if (raw.httpStatus < 200 || raw.httpStatus >= 400) {
    findings.push({ severity: 'error', code: 'http-status', message: `Target URL returned HTTP ${raw.httpStatus}.` });
  }
  const maxConsole = options.maxConsoleErrors ?? 0;
  if (raw.consoleErrors.length > maxConsole) {
    findings.push({ severity: 'error', code: 'console-errors', message: `${raw.consoleErrors.length} console/page error(s): ${raw.consoleErrors.slice(0, 3).join('; ')}` });
  }
  const maxFailed = options.maxFailedRequests ?? 0;
  if (raw.failedRequests.length > maxFailed) {
    findings.push({ severity: 'error', code: 'failed-requests', message: `${raw.failedRequests.length} failed network request(s): ${raw.failedRequests.slice(0, 3).join('; ')}` });
  }
  let overflowCount = 0;
  const visualDiffs: UiQaVisualDiff[] = [];
  let visualRegressionCount = 0;

  const projectKey = goalProjectKey(options.projectPath);
  const baselineDir = join(home, 'ui-baselines', projectKey);

  for (const vp of raw.viewports) {
    if (vp.horizontalOverflowPx > 2) {
      overflowCount++;
      findings.push({ severity: 'error', code: 'horizontal-overflow', message: `Viewport ${vp.name} (${vp.width}x${vp.height}) overflows horizontally by ${vp.horizontalOverflowPx}px.` });
    }
    // Failed strict capability admission cannot create/update even one
    // baseline using a fixture, incomplete browser coverage or a fake raster.
    if ((requireBrowser && !browserEvidence) || (requireVisual && !visualEvidence)) continue;
    if (vp.screenshotPng && vp.screenshotPng.byteLength > 0) {
      const baselineName = uiQaBaselineName(browserEvidence ? 'playwright' : 'custom', parsed, vp);
      const baselineFile = join(baselineDir, baselineName);
      const prior = readCheckedBaseline(baselineFile);
      if (!options.runner && options.maxDiffPct !== undefined && !options.updateBaselines && !prior) {
        findings.push({ severity: 'error', code: 'visual-baseline-missing',
          message: `Actual browser baseline is missing for viewport ${vp.name}; explicitly approve a baseline update before comparing.` });
        continue;
      }
      if (options.updateBaselines || !prior) {
        const existed = Boolean(prior);
        writeCheckedBaseline(baselineFile, vp.screenshotPng, prior);
        visualDiffs.push({
          viewport: vp.name,
          baselinePath: baselineName,
          status: existed ? 'baseline-updated' : 'baseline-created',
          diffPct: 0,
          changedPixels: 0,
          totalPixels: decodePngRgba(vp.screenshotPng)?.width ? (decodePngRgba(vp.screenshotPng)!.width * decodePngRgba(vp.screenshotPng)!.height) : vp.screenshotPng.byteLength,
          dimensionsMatched: true
        });
      } else {
        const baselineBuf = prior.bytes;
        const cmp = comparePngBuffers(baselineBuf, vp.screenshotPng);
        const regression = !cmp.dimensionsMatched || cmp.diffPct > maxDiffPct;
        let diffImagePath: string | undefined;
        if (regression) {
          visualRegressionCount++;
          const diffPng = renderVisualDiffPng(baselineBuf, vp.screenshotPng);
          if (diffPng) {
            const diffFileName = baselineName.replace(/\.png$/, '-diff.png');
            const diffFile = join(baselineDir, diffFileName);
            writeCheckedBaseline(diffFile, diffPng, readCheckedBaseline(diffFile));
            diffImagePath = diffFileName;
          }
          findings.push({
            severity: 'error',
            code: 'visual-regression',
            message: `Viewport ${vp.name} screenshot drifted by ${cmp.diffPct}% (${cmp.changedPixels}/${cmp.totalPixels} px, threshold ${maxDiffPct}%).`
          });
        }
        visualDiffs.push({
          viewport: vp.name,
          baselinePath: baselineName,
          ...(diffImagePath ? { diffImagePath } : {}),
          status: regression ? 'regression' : 'matched',
          diffPct: cmp.diffPct,
          changedPixels: cmp.changedPixels,
          totalPixels: cmp.totalPixels,
          dimensionsMatched: cmp.dimensionsMatched
        });
      }
    }
  }

  const a11yErrorCount = raw.a11yFindings.filter(f => f.severity === 'error').length;
  if (requireBrowser && currentGitSha(options.projectPath) !== startingSha) findings.push({
    severity: 'error', code: 'ui-verification-head-changed', message: 'The project Git HEAD changed during the browser check; run it again on the intended revision.'
  });
  const passed = findings.every(f => f.severity !== 'error');
  const summary = passed
    ? raw.engine === 'http-static'
      ? `HTTP structural UI check passed (${browserStatus}, HTTP ${raw.httpStatus}); no browser, viewport or visual evidence.`
      : `UI QA passed (${raw.engine}${raw.axeEngineUsed ? '+axe' : ''}, HTTP ${raw.httpStatus}, ${raw.viewports.length} viewport(s)).`
    : `UI QA failed (${raw.engine}, ${browserStatus}): ${findings.filter(f => f.severity === 'error').map(f => f.code).join(', ')}.`;

  const verificationInput = {
    ...(options.projectPath ? { projectPath: options.projectPath } : {}),
    checkName,
    command: `ui-check ${url}${requireVisual ? ' --require-visual' : requireBrowser ? ' --require-browser' : ''}`,
    passed,
    harness: `ui-qa:${raw.engine}`,
    summary,
    home
  };
  let verification: VerificationRecord;
  if (requireBrowser) {
    const receipt = {};
    uiQaAuthorities.set(receipt, {
      projectKey, checkName, gitSha: startingSha, passed,
      coverage: passed && browserEvidence ? (visualEvidence ? 'visual' : 'browser') : null
    });
    verification = recordUiQaVerificationResult({ ...verificationInput, gitSha: startingSha }, receipt);
  } else verification = recordVerificationResult(verificationInput);

  return {
    schemaVersion: 1,
    url,
    passed,
    engine: raw.engine,
    browserStatus,
    browserEvidence,
    visualEvidence,
    axeEngineUsed: Boolean(raw.axeEngineUsed),
    httpStatus: raw.httpStatus,
    title: raw.title,
    consoleErrorCount: raw.consoleErrors.length,
    failedRequestCount: raw.failedRequests.length,
    overflowCount,
    a11yErrorCount,
    visualRegressionCount,
    visualDiffs,
    findings,
    verification
  };
}
