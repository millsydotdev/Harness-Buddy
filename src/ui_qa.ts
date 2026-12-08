import { createRequire } from 'node:module';
import { recordVerificationResult, type VerificationRecord } from './goals.js';
import { redactSecretsInText } from './native_config.js';
import { dataHome } from './store.js';

export type UiQaViewportCheck = {
  name: string;
  width: number;
  height: number;
  horizontalOverflowPx: number;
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
};

export type UiQaReport = {
  schemaVersion: 1;
  url: string;
  passed: boolean;
  engine: UiQaRunnerResult['engine'];
  httpStatus: number;
  title: string;
  consoleErrorCount: number;
  failedRequestCount: number;
  overflowCount: number;
  a11yErrorCount: number;
  findings: UiQaFinding[];
  verification: VerificationRecord;
};

const rawSecretInHtml = /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16})\b/;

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
      a11yFindings: findings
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

async function tryPlaywrightCheck(
  url: string,
  viewports: { name: string; width: number; height: number }[],
  timeoutMs: number
): Promise<UiQaRunnerResult | null> {
  const pw = loadOptionalPlaywright();
  if (!pw?.chromium) return null;

  const browser = await pw.chromium.launch({ headless: true }) as {
    newPage: (opts?: Record<string, unknown>) => Promise<{
      setViewportSize: (v: { width: number; height: number }) => Promise<void>;
      on: (event: string, fn: (...args: unknown[]) => void) => void;
      goto: (u: string, o?: Record<string, unknown>) => Promise<{ status: () => number } | null>;
      title: () => Promise<string>;
      evaluate: <T>(fn: () => T) => Promise<T>;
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
      vpResults.push({ name: vp.name, width: vp.width, height: vp.height, horizontalOverflowPx: overflow });
    }

    const domAudit = await page.evaluate(() => {
      const doc = (globalThis as unknown as { document?: { documentElement?: { lang?: string }; querySelectorAll: (s: string) => Iterable<{ getAttribute: (n: string) => string | null; textContent?: string | null }> } }).document;
      if (!doc) return { hasLang: false, imgsNoAlt: 0, emptyButtons: 0 };
      const imgsNoAlt = [...doc.querySelectorAll('img')].filter(img => img.getAttribute('alt') === null).length;
      const emptyButtons = [...doc.querySelectorAll('button')].filter(btn => !(btn.textContent?.trim() || btn.getAttribute('aria-label')?.trim())).length;
      return { hasLang: Boolean(doc.documentElement?.lang?.trim()), imgsNoAlt, emptyButtons };
    });

    const a11yFindings: UiQaFinding[] = [];
    if (!title) a11yFindings.push({ severity: 'error', code: 'missing-title', message: 'Page has no title.' });
    if (!domAudit.hasLang) a11yFindings.push({ severity: 'warning', code: 'missing-html-lang', message: '<html> is missing a lang attribute.' });
    if (domAudit.imgsNoAlt > 0) a11yFindings.push({ severity: 'error', code: 'img-missing-alt', message: `${domAudit.imgsNoAlt} image(s) missing alt attribute.` });
    if (domAudit.emptyButtons > 0) a11yFindings.push({ severity: 'error', code: 'button-missing-label', message: `${domAudit.emptyButtons} button(s) missing accessible text or aria-label.` });

    await page.close();
    return { engine: 'playwright', httpStatus, title, consoleErrors, failedRequests, viewports: vpResults, a11yFindings };
  } finally {
    await browser.close();
  }
}

/**
 * Runs a Visual/UI QA verification check (Playwright headless browser when available, otherwise HTTP
 * structural/a11y check, or custom injected runner) and records a SHA-bound verification into `goals.sqlite`.
 */
export async function runUiQaCheck(options: {
  url: string;
  projectPath?: string;
  checkName?: string;
  viewports?: { name: string; width: number; height: number }[];
  maxConsoleErrors?: number;
  maxFailedRequests?: number;
  timeoutMs?: number;
  runner?: (url: string) => Promise<UiQaRunnerResult>;
  home?: string;
}): Promise<UiQaReport> {
  const parsed = new URL(options.url.trim());
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('UI QA target URL must use http: or https:.');
  const url = parsed.toString();
  const checkName = (options.checkName ?? 'ui-qa').trim().toLowerCase();
  const timeoutMs = Math.max(2000, Math.min(60_000, options.timeoutMs ?? 15_000));
  const viewports = options.viewports ?? [
    { name: 'desktop', width: 1280, height: 800 },
    { name: 'mobile', width: 390, height: 844 }
  ];

  const raw = options.runner
    ? await options.runner(url)
    : (await tryPlaywrightCheck(url, viewports, timeoutMs)) ?? await runHttpStaticCheck(url, timeoutMs);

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
  for (const vp of raw.viewports) {
    if (vp.horizontalOverflowPx > 2) {
      overflowCount++;
      findings.push({ severity: 'error', code: 'horizontal-overflow', message: `Viewport ${vp.name} (${vp.width}x${vp.height}) overflows horizontally by ${vp.horizontalOverflowPx}px.` });
    }
  }

  const a11yErrorCount = raw.a11yFindings.filter(f => f.severity === 'error').length;
  const passed = findings.every(f => f.severity !== 'error');
  const summary = passed
    ? `UI QA passed (${raw.engine}, HTTP ${raw.httpStatus}, ${raw.viewports.length} viewport(s)).`
    : `UI QA failed (${raw.engine}): ${findings.filter(f => f.severity === 'error').map(f => f.code).join(', ')}.`;

  const verification = recordVerificationResult({
    ...(options.projectPath ? { projectPath: options.projectPath } : {}),
    checkName,
    command: `ui-check ${url}`,
    passed,
    harness: `ui-qa:${raw.engine}`,
    summary,
    ...(options.home ? { home: options.home } : {})
  });

  return {
    schemaVersion: 1,
    url,
    passed,
    engine: raw.engine,
    httpStatus: raw.httpStatus,
    title: raw.title,
    consoleErrorCount: raw.consoleErrors.length,
    failedRequestCount: raw.failedRequests.length,
    overflowCount,
    a11yErrorCount,
    findings,
    verification
  };
}
