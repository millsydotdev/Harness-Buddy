import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { previewProjectBlueprint } from './blueprints.js';
import { companionStatus, promptBudgetReport, reconcileNativeDrift } from './companion.js';
import { checkGoalAndVerificationGate, getLatestCheckpoint, listGoals, listVerifications } from './goals.js';
import { listLspServers } from './lsp.js';
import { listProxyServers } from './mcp_proxy.js';
import { listInstalledPacks } from './packs.js';
import { checkNativeDrift, getProjectSecurityPolicy, listAuditEvents } from './security_guard.js';
import { quarantineSkill, trustSkill } from './skills.js';
import { dataHome, readRegistry } from './store.js';
import { listTasks } from './tasks.js';
import { buildTelemetrySummary } from './telemetry.js';
import { listTools } from './tool_runner.js';

const allowedLoopbackHosts = new Set(['127.0.0.1', 'localhost', '::1']);

function tokenValid(candidate: string | undefined, expected: string): boolean {
  if (!candidate) return false;
  const a = Buffer.from(candidate.trim(), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

function readJsonBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<Record<string, unknown>> {
  return new Promise((res, rej) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (c: Buffer) => {
      total += c.byteLength;
      if (total > maxBytes) { req.destroy(); rej(new Error('Request body too large.')); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('JSON object required.');
        res(parsed as Record<string, unknown>);
      } catch (err) { rej(err); }
    });
    req.on('error', rej);
  });
}

function renderControlCenterHtml(token: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Skill-Manager Companion Control Center</title>
<style>
  :root { --bg:#0f1419; --surface:#161d24; --border:#2a3542; --text:#eef2f6; --muted:#97a6b8; --accent:#3b82f6; --ok:#22c55e; --warn:#f59e0b; --err:#ef4444; }
  * { box-sizing: border-box; }
  body { margin:0; font: 14px/1.5 system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); }
  header { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:12px; padding:16px 24px; border-bottom:1px solid var(--border); background: var(--surface); }
  h1 { margin:0; font-size:18px; font-weight:600; }
  main { max-width: 1180px; margin: 0 auto; padding: 20px 24px 48px; display:grid; gap:20px; }
  .grid { display:grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap:12px; }
  .card { background: var(--surface); border:1px solid var(--border); border-radius:8px; padding:16px; }
  .card h2 { margin:0 0 10px; font-size:15px; font-weight:600; }
  .stat { font-size:24px; font-weight:700; margin:4px 0; }
  .muted { color: var(--muted); font-size:12px; }
  .badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:11px; font-weight:600; border:1px solid var(--border); }
  .ok { color:#86efac; border-color:#166534; }
  .warn { color:#fde68a; border-color:#92400e; }
  .err { color:#fca5a5; border-color:#991b1b; }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th, td { text-align:left; padding:8px 10px; border-bottom:1px solid var(--border); vertical-align:top; }
  th { color: var(--muted); font-weight:600; }
  button { background: var(--surface); color: var(--text); border:1px solid var(--border); border-radius:6px; padding:6px 12px; cursor:pointer; font-size:12px; font-weight:600; }
  button:hover { border-color: var(--accent); }
  button:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
  .btn-primary { background: var(--accent); border-color: var(--accent); color:#fff; }
  .tabs { display:flex; flex-wrap:wrap; gap:8px; }
  .panel { display:none; }
  .panel.active { display:block; }
</style>
</head>
<body>
<header>
  <div>
    <h1>Skill-Manager Companion Control Center</h1>
    <div class="muted">Loopback-only local governance &middot; zero cloud telemetry</div>
  </div>
  <nav class="tabs" aria-label="Dashboard sections">
    <button type="button" class="btn-primary" data-tab="overview">Overview</button>
    <button type="button" data-tab="library">Skills &amp; Packs</button>
    <button type="button" data-tab="governance">Guardrails, Goals &amp; LSP</button>
    <button type="button" id="refreshBtn">Refresh</button>
  </nav>
</header>
<main>
  <section id="overview" class="panel active" aria-label="Overview">
    <div class="grid" id="kpiGrid"></div>
    <div class="card" style="margin-top:16px">
      <h2>Native Drift Watchdog</h2>
      <div id="driftSummary" class="muted">Loading...</div>
      <div style="margin-top:10px"><button type="button" id="fixDriftBtn">Reconcile Drifted Files</button></div>
    </div>
    <div class="card" style="margin-top:16px">
      <h2>Harness Prompt Budget</h2>
      <div style="overflow-x:auto"><table id="budgetTable"><thead><tr><th>Harness</th><th>Native Files</th><th>Est. Prompt Tokens</th><th>Status</th></tr></thead><tbody></tbody></table></div>
    </div>
  </section>
  <section id="library" class="panel" aria-label="Skills and Packs">
    <div class="card">
      <h2>Central Skill Library</h2>
      <div style="overflow-x:auto"><table id="skillsTable"><thead><tr><th>Name</th><th>Trust</th><th>SHA-256</th><th>Action</th></tr></thead><tbody></tbody></table></div>
    </div>
  </section>
  <section id="governance" class="panel" aria-label="Governance">
    <div class="card">
      <h2>Active Goals &amp; Verification Gate</h2>
      <div id="goalSummary" class="muted">Loading...</div>
    </div>
    <div class="card" style="margin-top:16px">
      <h2>Recent Security Audit Events</h2>
      <div style="overflow-x:auto"><table id="auditTable"><thead><tr><th>Time</th><th>Harness</th><th>Category</th><th>Decision</th><th>Reason</th></tr></thead><tbody></tbody></table></div>
    </div>
  </section>
</main>
<script>
const TOKEN = ${JSON.stringify(token)};
const headers = { 'X-Companion-Token': TOKEN, 'Content-Type': 'application/json' };
async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { ...headers, ...(opts.headers || {}) } });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = String(text);
  if (cls) node.className = cls;
  return node;
}
async function loadAll() {
  const [ov, lib, gov] = await Promise.all([api('/api/overview'), api('/api/library'), api('/api/governance')]);
  const kpi = document.getElementById('kpiGrid');
  kpi.replaceChildren();
  const cards = [
    ['Trusted Assets', ov.status.antiOverload.totalTrustedAssets, ov.status.antiOverload.servedOnDemandViaCompanion + ' served on-demand'],
    ['Est. Tokens Saved', ov.telemetry.tokenSavings.estimatedCumulativeTokensSaved, ov.telemetry.tokenSavings.onDemandSkillTokensSavedPerTurn + '/turn saved'],
    ['PreToolUse Denies', ov.telemetry.guardrails.preToolDenied, ov.telemetry.guardrails.stopGateBlocked + ' stop-gate blocks'],
    ['Security Profile', gov.policy.profile.toUpperCase(), 'Gate: ' + (gov.gate.allowed ? 'PASS' : 'BLOCKED')]
  ];
  for (const [label, val, sub] of cards) {
    const c = el('div', undefined, 'card');
    c.append(el('div', label, 'muted'), el('div', val, 'stat'), el('div', sub, 'muted'));
    kpi.append(c);
  }
  const driftEl = document.getElementById('driftSummary');
  driftEl.textContent = ov.drift.ok ? ('All ' + ov.drift.checkedFiles + ' managed native file(s) clean.') : (ov.drift.driftedCount + ' drifted, ' + ov.drift.missingCount + ' missing out of ' + ov.drift.checkedFiles + '.');
  const bt = document.querySelector('#budgetTable tbody');
  bt.replaceChildren();
  for (const h of ov.budget.harnesses) {
    const tr = document.createElement('tr');
    tr.append(el('td', h.harness), el('td', h.nativeFiles), el('td', h.estimatedPromptTokens), el('td', h.overBudget ? 'Over Budget' : 'Healthy', h.overBudget ? 'err' : 'ok'));
    bt.append(tr);
  }
  const st = document.querySelector('#skillsTable tbody');
  st.replaceChildren();
  for (const s of lib.skills) {
    const tr = document.createElement('tr');
    const actTd = document.createElement('td');
    const trustBtn = el('button', s.runtimeTrust === 'trusted' ? 'Quarantine' : 'Trust');
    trustBtn.addEventListener('click', async () => {
      await api(s.runtimeTrust === 'trusted' ? '/api/skills/quarantine' : '/api/skills/trust', { method: 'POST', body: JSON.stringify({ id: s.id, sha256: s.sha256 }) });
      await loadAll();
    });
    actTd.append(trustBtn);
    tr.append(el('td', s.name), el('td', s.runtimeTrust), el('td', s.sha256.slice(0, 12)), actTd);
    st.append(tr);
  }
  document.getElementById('goalSummary').textContent = 'Active goals: ' + gov.goals.length + ' | Open tasks: ' + gov.tasks.filter(t => t.status === 'pending' || t.status === 'in_progress').length + ' | LSPs: ' + gov.lspServers.length + ' | Proxy MCPs: ' + gov.proxyServers.length + ' | Vetted CLIs: ' + gov.tools.length;
  const at = document.querySelector('#auditTable tbody');
  at.replaceChildren();
  for (const ev of gov.auditEvents) {
    const tr = document.createElement('tr');
    tr.append(el('td', ev.timestamp.slice(0, 19)), el('td', ev.harness), el('td', ev.category), el('td', ev.decision), el('td', ev.reason));
    at.append(tr);
  }
}
for (const btn of document.querySelectorAll('[data-tab]')) {
  btn.addEventListener('click', () => {
    for (const p of document.querySelectorAll('.panel')) p.classList.remove('active');
    for (const b of document.querySelectorAll('[data-tab]')) b.classList.remove('btn-primary');
    document.getElementById(btn.dataset.tab).classList.add('active');
    btn.classList.add('btn-primary');
  });
}
document.getElementById('refreshBtn').addEventListener('click', () => { void loadAll(); });
document.getElementById('fixDriftBtn').addEventListener('click', async () => { await api('/api/doctor/fix', { method: 'POST', body: '{}' }); await loadAll(); });
void loadAll();
</script>
</body>
</html>`;
}

/**
 * Starts the local loopback-only Companion Control Center web UI protected by a random CSRF/session token.
 */
export async function startControlCenterServer(options: {
  host?: string;
  port?: number;
  projectPath?: string;
  home?: string;
  token?: string;
} = {}): Promise<{
  server: Server;
  host: string;
  port: number;
  url: string;
  token: string;
  close: () => Promise<void>;
}> {
  const host = (options.host ?? '127.0.0.1').trim();
  if (!allowedLoopbackHosts.has(host)) {
    throw new Error(`Control Center UI only binds to loopback (127.0.0.1, ::1, localhost); refused "${host}".`);
  }
  const home = options.home ?? dataHome();
  const projectPath = options.projectPath ?? process.cwd();
  const token = options.token?.trim() || randomBytes(24).toString('hex');

  const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`${JSON.stringify(body)}\n`);
  };

  const server = createServer((req, res) => {
    void (async () => {
      const parsedUrl = new URL(req.url ?? '/', `http://${host}`);
      const pathname = parsedUrl.pathname;
      const providedToken = (req.headers['x-companion-token'] as string | undefined) ?? parsedUrl.searchParams.get('token') ?? undefined;

      if (req.method === 'GET' && pathname === '/') {
        if (!tokenValid(providedToken, token)) {
          res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('Unauthorized: open the exact URL with ?token=... printed by `skill-manager ui`.\n');
          return;
        }
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'"
        });
        res.end(renderControlCenterHtml(token));
        return;
      }

      if (!tokenValid(providedToken, token)) {
        sendJson(res, 401, { error: 'Unauthorized: valid X-Companion-Token header required.' });
        return;
      }

      try {
        if (req.method === 'GET' && pathname === '/api/overview') {
          sendJson(res, 200, {
            status: companionStatus({ projectPath, home }),
            budget: promptBudgetReport({ projectPath, home }),
            telemetry: buildTelemetrySummary({ projectPath, home }),
            drift: checkNativeDrift(home),
            blueprint: previewProjectBlueprint(projectPath, home)
          });
          return;
        }
        if (req.method === 'GET' && pathname === '/api/library') {
          const registry = readRegistry(home);
          sendJson(res, 200, {
            skills: registry.skills.map(({ id, name, description, sha256, runtimeTrust, reviewRequired }) => ({ id, name, description, sha256, runtimeTrust, reviewRequired })),
            capabilities: registry.capabilities.map(({ id, kind, name, description, sha256, runtimeTrust, activationHash }) => ({ id, kind, name, description, sha256, runtimeTrust, activationApproved: activationHash === sha256 })),
            packs: listInstalledPacks(home).packs
          });
          return;
        }
        if (req.method === 'GET' && pathname === '/api/governance') {
          sendJson(res, 200, {
            policy: getProjectSecurityPolicy(projectPath, home),
            gate: checkGoalAndVerificationGate(projectPath, home),
            goals: listGoals({ projectPath, home }),
            verifications: listVerifications({ projectPath, limit: 20, home }),
            tasks: listTasks({ projectPath, limit: 50, home }),
            checkpoint: getLatestCheckpoint(projectPath, home),
            auditEvents: listAuditEvents({ limit: 40, home }),
            lspServers: listLspServers(home),
            proxyServers: listProxyServers(home),
            tools: listTools(home)
          });
          return;
        }
        if (req.method === 'POST' && (pathname === '/api/skills/trust' || pathname === '/api/skills/quarantine')) {
          const body = await readJsonBody(req);
          if (typeof body.id !== 'string' || typeof body.sha256 !== 'string') {
            sendJson(res, 400, { error: 'Both id and exact sha256 are required.' });
            return;
          }
          const existing = readRegistry(home).skills.find(s => s.id === body.id);
          if (!existing || existing.sha256 !== body.sha256) {
            sendJson(res, 409, { error: 'Skill ID or exact SHA-256 mismatch.' });
            return;
          }
          const updated = pathname.endsWith('/trust') ? trustSkill(body.id, home) : quarantineSkill(body.id, home);
          sendJson(res, 200, { ok: true, id: updated.id, runtimeTrust: updated.runtimeTrust });
          return;
        }
        if (req.method === 'POST' && pathname === '/api/doctor/fix') {
          sendJson(res, 200, reconcileNativeDrift({ apply: true, home }));
          return;
        }
        sendJson(res, 404, { error: 'Not found.' });
      } catch (err) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : 'Internal server error.' });
      }
    })();
  });

  await new Promise<void>((res, rej) => {
    server.once('error', rej);
    server.listen(options.port ?? 0, host, () => res());
  });
  const addr = server.address() as { port: number };
  return {
    server,
    host,
    port: addr.port,
    url: `http://${host}:${addr.port}/?token=${token}`,
    token,
    close: () => new Promise<void>(res => server.close(() => res()))
  };
}
