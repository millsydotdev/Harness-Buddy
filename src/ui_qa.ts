import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { goalProjectKey, recordVerificationResult, type VerificationRecord } from './goals.js';
import { redactSecretsInText } from './native_config.js';
import { dataHome } from './store.js';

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

export type UiQaReport = {
  schemaVersion: 1;
  url: string;
  passed: boolean;
  engine: UiQaRunnerResult['engine'];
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
  if (buf.byteLength < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) return null;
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
    if (type === 'IHDR' && length >= 13) {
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
  if (!width || !height || width * height > 25_000_000 || bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    return null;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idatChunks));
  } catch {
    return null;
  }
  if (raw.byteLength < height * (stride + 1)) return null;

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

function loadOptionalPlaywright(): { chromium?: { launch: (opts: Record<string, unknown>) => Promise<unknown> } } | null {
  const req = createRequire(import.meta.url);
  for (const mod of ['playwright', 'playwright-core']) {
    try { return req(mod) as { chromium?: { launch: (opts: Record<string, unknown>) => Promise<unknown> } }; } catch { /* not installed */ }
  }
  return null;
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

async function tryPlaywrightCheck(
  url: string,
  viewports: { name: string; width: number; height: number }[],
  timeoutMs: number,
  captureScreenshots: boolean
): Promise<UiQaRunnerResult | null> {
  const pw = loadOptionalPlaywright();
  if (!pw?.chromium) return null;

  const browser = await pw.chromium.launch({ headless: true }) as {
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
    return { engine: 'playwright', httpStatus, title, consoleErrors, failedRequests, viewports: vpResults, a11yFindings, axeEngineUsed };
  } finally {
    await browser.close();
  }
}

/**
 * Runs a Visual/UI QA verification check (Playwright + axe-core WCAG 2.2 AA + PNG visual diffing when
 * available, otherwise HTTP structural/a11y check, or custom injected runner) and records a SHA-bound
 * verification into `goals.sqlite`.
 */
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
  timeoutMs?: number;
  runner?: (url: string) => Promise<UiQaRunnerResult>;
  home?: string;
}): Promise<UiQaReport> {
  const parsed = new URL(options.url.trim());
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('UI QA target URL must use http: or https:.');
  const url = parsed.toString();
  const home = options.home ?? dataHome();
  const checkName = (options.checkName ?? 'ui-qa').trim().toLowerCase();
  const timeoutMs = Math.max(2000, Math.min(60_000, options.timeoutMs ?? 15_000));
  const maxDiffPct = Math.max(0, Math.min(100, options.maxDiffPct ?? 1.0));
  const viewports = options.viewports ?? [
    { name: 'desktop', width: 1280, height: 800 },
    { name: 'mobile', width: 390, height: 844 }
  ];

  const raw = options.runner
    ? await options.runner(url)
    : (await tryPlaywrightCheck(url, viewports, timeoutMs, options.captureScreenshots !== false)) ?? await runHttpStaticCheck(url, timeoutMs);

  const findings: UiQaFinding[] = [...raw.a11yFindings];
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
  const routeHash = createHash('sha256').update(`${parsed.pathname}${parsed.search}`).digest('hex').slice(0, 12);
  const baselineDir = join(home, 'ui-baselines', projectKey);

  for (const vp of raw.viewports) {
    if (vp.horizontalOverflowPx > 2) {
      overflowCount++;
      findings.push({ severity: 'error', code: 'horizontal-overflow', message: `Viewport ${vp.name} (${vp.width}x${vp.height}) overflows horizontally by ${vp.horizontalOverflowPx}px.` });
    }
    if (vp.screenshotPng && vp.screenshotPng.byteLength > 0) {
      mkdirSync(baselineDir, { recursive: true, mode: 0o700 });
      const safeVp = vp.name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
      const baselineFile = join(baselineDir, `${routeHash}-${safeVp}.png`);
      if (options.updateBaselines || !existsSync(baselineFile)) {
        const existed = existsSync(baselineFile);
        writeFileSync(baselineFile, vp.screenshotPng, { mode: 0o600 });
        visualDiffs.push({
          viewport: vp.name,
          baselinePath: `${routeHash}-${safeVp}.png`,
          status: existed ? 'baseline-updated' : 'baseline-created',
          diffPct: 0,
          changedPixels: 0,
          totalPixels: decodePngRgba(vp.screenshotPng)?.width ? (decodePngRgba(vp.screenshotPng)!.width * decodePngRgba(vp.screenshotPng)!.height) : vp.screenshotPng.byteLength,
          dimensionsMatched: true
        });
      } else {
        const baselineBuf = readFileSync(baselineFile);
        const cmp = comparePngBuffers(baselineBuf, vp.screenshotPng);
        const regression = !cmp.dimensionsMatched || cmp.diffPct > maxDiffPct;
        if (regression) {
          visualRegressionCount++;
          findings.push({
            severity: 'error',
            code: 'visual-regression',
            message: `Viewport ${vp.name} screenshot drifted by ${cmp.diffPct}% (${cmp.changedPixels}/${cmp.totalPixels} px, threshold ${maxDiffPct}%).`
          });
        }
        visualDiffs.push({
          viewport: vp.name,
          baselinePath: `${routeHash}-${safeVp}.png`,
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
  const passed = findings.every(f => f.severity !== 'error');
  const summary = passed
    ? `UI QA passed (${raw.engine}${raw.axeEngineUsed ? '+axe' : ''}, HTTP ${raw.httpStatus}, ${raw.viewports.length} viewport(s)).`
    : `UI QA failed (${raw.engine}): ${findings.filter(f => f.severity === 'error').map(f => f.code).join(', ')}.`;

  const verification = recordVerificationResult({
    ...(options.projectPath ? { projectPath: options.projectPath } : {}),
    checkName,
    command: `ui-check ${url}`,
    passed,
    harness: `ui-qa:${raw.engine}`,
    summary,
    home
  });

  return {
    schemaVersion: 1,
    url,
    passed,
    engine: raw.engine,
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
