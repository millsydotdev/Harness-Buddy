import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { previewProjectBlueprint } from './blueprints.js';
import { capabilityActivationCurrent, impliedPermissionsForKind } from './native_config.js';
import { companionStatus, promptBudgetReport, reconcileNativeDrift } from './companion.js';
import { checkGoalAndVerificationGate, createGoal, getLatestCheckpoint, goalProjectKey, listGoals, listVerifications, updateGoal, type GoalStatus } from './goals.js';
import { diffPackageVersions } from './lifecycle.js';
import { approveLspServer, listLspServers } from './lsp.js';
import { approveProxyServer, listProxyServers } from './mcp_proxy.js';
import { installOnlinePack, listInstalledPacks, previewOnlinePack } from './packs.js';
import { listSecretBackends } from './secrets.js';
import { checkNativeDrift, clearLoopBreaker, getProjectSecurityPolicy, listAuditEvents, setProjectSecurityPolicy, type SecurityPolicyProfile } from './security_guard.js';
import { listTrustedPublisherKeys } from './signatures.js';
import { quarantineSkill, trustSkill } from './skills.js';
import { dataHome, readRegistry } from './store.js';
import { addTask, listTasks, updateTask, type TaskStatus } from './tasks.js';
import { buildTelemetrySummary } from './telemetry.js';
import { buildSessionReplay } from './flight_recorder.js';
import { approveTool, listTools } from './tool_runner.js';
import { listUiBaselines } from './ui_qa.js';
import { buildWorkspaceHandoff, listWorkspaceGroups } from './workspaces.js';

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
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Harness Buddy Companion Control Center</title>
<style>
  :root[data-theme="dark"] {
    --bg:#121316; --surface:#1a1c21; --surface-alt:#22252c; --border:#2e323c;
    --text:#edeff2; --muted:#9aa1ae; --accent:#d97706; --accent-fg:#111214;
    --ok:#4ade80; --warn:#fbbf24; --err:#f87171;
  }
  :root[data-theme="light"] {
    --bg:#f5f4f0; --surface:#ffffff; --surface-alt:#eeece6; --border:#d6d3cb;
    --text:#1c1d20; --muted:#575b66; --accent:#b45309; --accent-fg:#ffffff;
    --ok:#15803d; --warn:#a16207; --err:#b91c1c;
  }
  * { box-sizing:border-box; }
  body { margin:0; font:14px/1.55 system-ui,-apple-system,Segoe UI,sans-serif; background:var(--bg); color:var(--text); }
  header { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:12px; padding:14px 22px; border-bottom:1px solid var(--border); background:var(--surface); }
  h1 { margin:0; font-size:17px; font-weight:700; letter-spacing:-0.01em; }
  h2 { margin:0 0 10px; font-size:14px; font-weight:700; }
  h3 { margin:14px 0 8px; font-size:13px; font-weight:600; color:var(--muted); }
  main { max-width:1240px; margin:0 auto; padding:20px 22px 56px; display:grid; gap:18px; }
  .bar { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
  .metrics { display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:12px; }
  .card { background:var(--surface); border:1px solid var(--border); border-radius:6px; padding:16px; }
  .metric-val { font-size:22px; font-weight:700; margin:4px 0 2px; font-variant-numeric:tabular-nums; }
  .muted { color:var(--muted); font-size:12px; }
  .mono { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; }
  .ok { color:var(--ok); }
  .warn { color:var(--warn); }
  .err { color:var(--err); }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th, td { text-align:left; padding:8px 10px; border-bottom:1px solid var(--border); vertical-align:top; }
  th { color:var(--muted); font-weight:600; font-size:12px; }
  button { background:var(--surface-alt); color:var(--text); border:1px solid var(--border); border-radius:5px; padding:6px 11px; cursor:pointer; font-size:12px; font-weight:600; }
  button:hover { border-color:var(--accent); }
  button:focus-visible, input:focus-visible, select:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
  .btn-primary { background:var(--accent); border-color:var(--accent); color:var(--accent-fg); }
  input, select { background:var(--bg); color:var(--text); border:1px solid var(--border); border-radius:5px; padding:6px 9px; font-size:13px; min-width:180px; }
  form.inline { display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin-bottom:12px; }
  .panel { display:none; }
  .panel.active { display:grid; gap:16px; }
  pre.diff { background:var(--bg); border:1px solid var(--border); border-radius:5px; padding:12px; overflow:auto; max-height:360px; font-size:12px; margin:8px 0 0; }
  .status-line { font-size:12px; color:var(--muted); padding:4px 0; }
  .table-wrap { overflow-x:auto; }
</style>
</head>
<body>
<header>
  <div>
    <h1>Harness Buddy Companion Control Center</h1>
    <div class="muted">Loopback-only governance console. Live SSE stream: <span id="sseState">connecting</span></div>
  </div>
  <nav class="bar" aria-label="Console sections">
    <button type="button" class="btn-primary" data-tab="overview">Overview</button>
    <button type="button" data-tab="library">Skills, Packs &amp; Diff</button>
    <button type="button" data-tab="approvals">LSP, Proxy &amp; Tools</button>
    <button type="button" data-tab="work">Goals, Tasks &amp; Security</button>
    <button type="button" data-tab="replay">Flight Recorder &amp; Workspaces</button>
    <button type="button" id="themeBtn">Light theme</button>
    <button type="button" id="refreshBtn">Refresh</button>
  </nav>
</header>
<main>
  <div id="flash" class="status-line" role="status" aria-live="polite"></div>

  <section id="overview" class="panel active" aria-label="Overview">
    <div class="metrics" id="kpiGrid"></div>
    <div class="card">
      <h2>Native Drift Watchdog</h2>
      <div id="driftSummary" class="muted">Loading drift status...</div>
      <div class="bar" style="margin-top:10px">
        <button type="button" id="fixDriftBtn">Reconcile drifted files</button>
      </div>
    </div>
    <div class="card">
      <h2>Harness Prompt Budget</h2>
      <div class="table-wrap">
        <table id="budgetTable"><thead><tr><th>Harness</th><th>Native Files</th><th>Est. Prompt Tokens</th><th>Status</th></tr></thead><tbody></tbody></table>
      </div>
    </div>
  </section>

  <section id="library" class="panel" aria-label="Skills, Packs, and Package Diff">
    <div class="card">
      <h2>Pack Preview &amp; Digest-Bound Install</h2>
      <form class="inline" id="packForm">
        <label class="muted" for="packSource">Source path or URL</label>
        <input id="packSource" type="text" placeholder="/path/to/pack or github:org/repo" required>
        <button type="submit">Preview pack</button>
      </form>
      <div id="packPreviewBox" class="muted">Enter a local directory, archive, npm package, or HTTPS source to preview before installing.</div>
    </div>

    <div class="card">
      <h2>Central Skill Library</h2>
      <div class="table-wrap">
        <table id="skillsTable"><thead><tr><th>Name</th><th>Trust</th><th>SHA-256</th><th>Action</th></tr></thead><tbody></tbody></table>
      </div>
    </div>

    <div class="card">
      <h2>Package Version Diff Viewer</h2>
      <form class="inline" id="diffForm">
        <select id="diffOld" aria-label="Old package version"></select>
        <select id="diffNew" aria-label="New package version"></select>
        <button type="submit">Compare versions</button>
      </form>
      <pre id="diffOut" class="diff mono">Select two installed skill IDs to inspect file-level changes without executing scripts.</pre>
    </div>
  </section>

  <section id="approvals" class="panel" aria-label="LSP, MCP Proxy, and CLI Tool Approvals">
    <div class="card">
      <h2>Language Servers (LSP)</h2>
      <div class="table-wrap"><table id="lspTable"><thead><tr><th>Server</th><th>Command</th><th>Digest</th><th>Status</th><th>Action</th></tr></thead><tbody></tbody></table></div>
    </div>
    <div class="card">
      <h2>Lazy MCP Proxy Servers</h2>
      <div class="table-wrap"><table id="proxyTable"><thead><tr><th>Server</th><th>Transport</th><th>Digest</th><th>Status</th><th>Action</th></tr></thead><tbody></tbody></table></div>
    </div>
    <div class="card">
      <h2>Sandboxed CLI Tools</h2>
      <div class="table-wrap"><table id="toolsTable"><thead><tr><th>Tool</th><th>Command</th><th>Digest</th><th>Status</th><th>Action</th></tr></thead><tbody></tbody></table></div>
    </div>
  </section>

  <section id="work" class="panel" aria-label="Goals, Tasks, and Security Audit">
    <div class="card">
      <h2>Project Goals &amp; Verification Gate</h2>
      <div id="gateSummary" class="muted" style="margin-bottom:10px">Loading gate state...</div>
      <form class="inline" id="goalForm">
        <input id="goalTitle" type="text" placeholder="New goal title" required>
        <input id="goalChecks" type="text" placeholder="Required checks (e.g. tests,build)">
        <button type="submit" class="btn-primary">Add goal</button>
      </form>
      <div class="table-wrap"><table id="goalsTable"><thead><tr><th>Goal</th><th>Status</th><th>Required Checks</th><th>Action</th></tr></thead><tbody></tbody></table></div>
    </div>

    <div class="card">
      <h2>Tracked Tasks</h2>
      <form class="inline" id="taskForm">
        <input id="taskTitle" type="text" placeholder="New task title" required>
        <button type="submit">Add task</button>
      </form>
      <div class="table-wrap"><table id="tasksTable"><thead><tr><th>Task</th><th>Status</th><th>Action</th></tr></thead><tbody></tbody></table></div>
    </div>

    <div class="card">
      <h2>Security Policy &amp; Loop-Breaker</h2>
      <div class="bar">
        <label class="muted" for="policySelect">Profile</label>
        <select id="policySelect" aria-label="Security policy profile">
          <option value="strict">strict</option>
          <option value="balanced">balanced</option>
          <option value="fast">fast</option>
        </select>
        <button type="button" id="savePolicyBtn" class="btn-primary">Apply policy</button>
        <button type="button" id="resetLoopBtn">Reset loop-breaker</button>
      </div>
      <h3>Secret Backends &amp; Trusted Publisher Keys</h3>
      <div id="securityMetaBox" class="muted">Loading security metadata...</div>
    </div>

    <div class="card">
      <h2>Recent Security Audit Events</h2>
      <div class="table-wrap"><table id="auditTable"><thead><tr><th>Time</th><th>Harness</th><th>Category</th><th>Decision</th><th>Reason</th></tr></thead><tbody></tbody></table></div>
    </div>
  </section>

  <section id="replay" class="panel" aria-label="Flight Recorder, Workspaces, and UI Visual Diffs">
    <div class="card">
      <h2>Session Flight Recorder Replay</h2>
      <div class="bar" style="margin-bottom:10px">
        <label class="muted" for="replayFilter">Filter source</label>
        <select id="replayFilter">
          <option value="">All sources</option>
          <option value="hook">hook</option>
          <option value="skill-tool">skill-tool</option>
          <option value="receipt">receipt</option>
          <option value="audit">audit</option>
          <option value="verification">verification</option>
          <option value="checkpoint">checkpoint</option>
        </select>
      </div>
      <div class="table-wrap"><table id="replayTable"><thead><tr><th>Time</th><th>Source</th><th>Harness</th><th>Action</th><th>Outcome</th><th>Summary</th></tr></thead><tbody></tbody></table></div>
    </div>

    <div class="card">
      <h2>Multi-Repo Workspaces</h2>
      <div id="workspacesBox" class="muted">Loading workspaces...</div>
    </div>

    <div class="card">
      <h2>UI QA Baselines &amp; Visual Diffs</h2>
      <div id="uiBaselinesBox" class="muted">No UI baselines saved yet.</div>
    </div>
  </section>
</main>
<script>
const TOKEN = ${JSON.stringify(token)};
const headers = { 'X-Companion-Token': TOKEN, 'Content-Type': 'application/json' };
let lastPackPreview = null;

function notify(msg) { document.getElementById('flash').textContent = msg; }
async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { ...headers, ...(opts.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = String(text);
  if (cls) node.className = cls;
  return node;
}

async function loadAll() {
  try {
    const [ov, lib, gov, rep, ws, secMeta] = await Promise.all([
      api('/api/overview'), api('/api/library'), api('/api/governance'),
      api('/api/replay?limit=60'), api('/api/workspaces'), api('/api/security/meta')
    ]);
    document.getElementById('policySelect').value = gov.policy.profile;
    const secParts = [
      'Secret backends: ' + secMeta.secretBackends.map(b => b.provider + '(' + (b.available ? 'ready' : 'absent') + ')').join(', '),
      'Trusted publisher keys: ' + (secMeta.publisherKeys.length ? secMeta.publisherKeys.map(k => k.keyId + ':' + k.publisher).join(', ') : 'none')
    ];
    document.getElementById('securityMetaBox').textContent = secParts.join(' | ');

    const filterSrc = document.getElementById('replayFilter').value;
    const rt = document.querySelector('#replayTable tbody');
    rt.replaceChildren();
    const repRows = (rep.events || []).filter(e => !filterSrc || e.source === filterSrc);
    if (!repRows.length) {
      const tr = document.createElement('tr');
      const td = el('td', 'No flight recorder events yet.', 'muted'); td.colSpan = 6; tr.append(td); rt.append(tr);
    }
    for (const ev of repRows) {
      const tr = document.createElement('tr');
      tr.append(el('td', ev.timestamp.slice(0, 19), 'mono'), el('td', ev.source), el('td', ev.harness), el('td', ev.action, 'mono'), el('td', ev.outcome), el('td', ev.summary));
      rt.append(tr);
    }

    const wsBox = document.getElementById('workspacesBox');
    wsBox.replaceChildren();
    if (!ws.workspaces.length) {
      wsBox.textContent = 'No multi-repo workspace groups configured.';
    } else {
      for (const g of ws.workspaces) {
        wsBox.append(el('div', g.name + ': ' + g.repos.map(r => r.label).join(', ') + (g.description ? (' (' + g.description + ')') : '')));
      }
    }

    const uiBox = document.getElementById('uiBaselinesBox');
    uiBox.replaceChildren();
    if (!secMeta.uiBaselines.length) {
      uiBox.textContent = 'No UI QA baselines or visual diffs captured for this project yet.';
    } else {
      for (const img of secMeta.uiBaselines.slice(0, 8)) {
        const wrap = el('div', undefined, 'card');
        wrap.style.marginTop = '8px';
        wrap.append(el('div', img.file + (img.isDiff ? ' (visual diff)' : ' (baseline)'), 'mono'));
        const pic = document.createElement('img');
        pic.src = '/api/ui-baselines/image?file=' + encodeURIComponent(img.file) + '&token=' + encodeURIComponent(TOKEN);
        pic.alt = img.file;
        pic.style.maxWidth = '100%';
        pic.style.marginTop = '6px';
        wrap.append(pic);
        uiBox.append(wrap);
      }
    }
    const kpi = document.getElementById('kpiGrid');
    kpi.replaceChildren();
    const cards = [
      ['Trusted Assets', ov.status.antiOverload.totalTrustedAssets, ov.status.antiOverload.servedOnDemandViaCompanion + ' served on-demand'],
      ['Potential context reduction', ov.telemetry.tokenSavings.onDemandSkillTokensSavedPerTurn, 'estimated tokens per turn, not provider savings'],
      ['PreToolUse Blocks', ov.telemetry.guardrails.preToolDenied, ov.telemetry.guardrails.stopGateBlocked + ' stop-gate blocks'],
      ['Policy & Gate', gov.policy.profile.toUpperCase(), gov.gate.allowed ? 'Completion gate open' : 'Completion gate blocked']
    ];
    for (const [label, val, sub] of cards) {
      const c = el('div', undefined, 'card');
      c.append(el('div', label, 'muted'), el('div', val, 'metric-val'), el('div', sub, 'muted'));
      kpi.append(c);
    }

    document.getElementById('driftSummary').textContent = ov.drift.ok
      ? ('All ' + ov.drift.checkedFiles + ' managed native file(s) match recorded SHA-256 snapshots.')
      : (ov.drift.driftedCount + ' drifted, ' + ov.drift.missingCount + ' missing out of ' + ov.drift.checkedFiles + '.');

    const bt = document.querySelector('#budgetTable tbody');
    bt.replaceChildren();
    for (const h of ov.budget.harnesses) {
      const tr = document.createElement('tr');
      tr.append(el('td', h.harness), el('td', h.nativeFiles), el('td', h.estimatedPromptTokens), el('td', h.overBudget ? 'Over budget' : 'Within budget', h.overBudget ? 'err' : 'ok'));
      bt.append(tr);
    }

    const st = document.querySelector('#skillsTable tbody');
    const diffOld = document.getElementById('diffOld');
    const diffNew = document.getElementById('diffNew');
    st.replaceChildren(); diffOld.replaceChildren(); diffNew.replaceChildren();
    if (!lib.skills.length) {
      const tr = document.createElement('tr');
      const td = el('td', 'No skills imported yet.', 'muted'); td.colSpan = 4; tr.append(td); st.append(tr);
    }
    for (const s of lib.skills) {
      diffOld.append(new Option(s.name + ' (' + s.sha256.slice(0, 8) + ')', s.id));
      diffNew.append(new Option(s.name + ' (' + s.sha256.slice(0, 8) + ')', s.id));
      const tr = document.createElement('tr');
      const actTd = document.createElement('td');
      const btn = el('button', s.runtimeTrust === 'trusted' ? 'Quarantine' : 'Trust');
      btn.addEventListener('click', async () => {
        await api(s.runtimeTrust === 'trusted' ? '/api/skills/quarantine' : '/api/skills/trust', { method: 'POST', body: JSON.stringify({ id: s.id, sha256: s.sha256 }) });
        notify('Updated skill trust for ' + s.name);
        await loadAll();
      });
      actTd.append(btn);
      tr.append(el('td', s.name), el('td', s.runtimeTrust), el('td', s.sha256.slice(0, 12), 'mono'), actTd);
      st.append(tr);
    }

    const fillApprovalTable = (selector, rows, colsFn, endpoint, keyField) => {
      const tbody = document.querySelector(selector + ' tbody');
      tbody.replaceChildren();
      if (!rows.length) {
        const tr = document.createElement('tr');
        const td = el('td', 'None registered.', 'muted'); td.colSpan = 5; tr.append(td); tbody.append(tr); return;
      }
      for (const r of rows) {
        const tr = document.createElement('tr');
        const approved = Boolean(r.approved && (!r.approvedSha256 || r.approvedSha256 === r.sha256));
        const actTd = document.createElement('td');
        if (!approved) {
          const b = el('button', 'Approve digest', 'btn-primary');
          b.addEventListener('click', async () => {
            await api(endpoint, { method: 'POST', body: JSON.stringify({ [keyField]: r.name, sha256: r.sha256 }) });
            notify('Approved ' + r.name);
            await loadAll();
          });
          actTd.append(b);
        } else {
          actTd.append(el('span', 'Approved', 'ok'));
        }
        const [c1, c2] = colsFn(r);
        tr.append(el('td', c1), el('td', c2, 'mono'), el('td', (r.sha256 || '').slice(0, 12), 'mono'), el('td', approved ? 'Approved' : 'Pending', approved ? 'ok' : 'warn'), actTd);
        tbody.append(tr);
      }
    };
    fillApprovalTable('#lspTable', gov.lspServers, r => [r.name, r.command], '/api/lsp/approve', 'name');
    fillApprovalTable('#proxyTable', gov.proxyServers, r => [r.name, r.transport === 'http' ? (r.url || 'http') : (r.command || 'stdio')], '/api/proxy/approve', 'name');
    fillApprovalTable('#toolsTable', gov.tools, r => [r.name, r.command], '/api/tools/approve', 'name');

    document.getElementById('gateSummary').textContent = 'Gate: ' + (gov.gate.allowed ? 'PASS' : 'BLOCKED (' + gov.gate.reasons.join('; ') + ')');

    const gt = document.querySelector('#goalsTable tbody');
    gt.replaceChildren();
    for (const g of gov.goals) {
      const tr = document.createElement('tr');
      const actTd = document.createElement('td');
      const toggle = el('button', g.status === 'completed' ? 'Reopen' : 'Complete');
      toggle.addEventListener('click', async () => {
        await api('/api/goals/status', { method: 'POST', body: JSON.stringify({ id: g.id, status: g.status === 'completed' ? 'active' : 'completed' }) });
        await loadAll();
      });
      actTd.append(toggle);
      tr.append(el('td', g.title), el('td', g.status), el('td', (g.requiredChecks || []).join(', ') || 'none'), actTd);
      gt.append(tr);
    }

    const tt = document.querySelector('#tasksTable tbody');
    tt.replaceChildren();
    for (const t of gov.tasks) {
      const tr = document.createElement('tr');
      const actTd = document.createElement('td');
      const toggle = el('button', t.status === 'done' ? 'Mark pending' : 'Mark done');
      toggle.addEventListener('click', async () => {
        await api('/api/tasks/status', { method: 'POST', body: JSON.stringify({ id: t.id, status: t.status === 'done' ? 'pending' : 'done' }) });
        await loadAll();
      });
      actTd.append(toggle);
      tr.append(el('td', t.title), el('td', t.status), actTd);
      tt.append(tr);
    }

    const at = document.querySelector('#auditTable tbody');
    at.replaceChildren();
    for (const ev of gov.auditEvents) {
      const tr = document.createElement('tr');
      tr.append(el('td', ev.timestamp.slice(0, 19), 'mono'), el('td', ev.harness), el('td', ev.category), el('td', ev.decision), el('td', ev.reason));
      at.append(tr);
    }
  } catch (err) {
    notify('Error loading console state: ' + err.message);
  }
}

document.getElementById('packForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const src = document.getElementById('packSource').value.trim();
  const box = document.getElementById('packPreviewBox');
  box.textContent = 'Previewing pack...';
  try {
    const p = await api('/api/packs/preview', { method: 'POST', body: JSON.stringify({ source: src }) });
    lastPackPreview = { source: src, digest: p.packDigest };
    box.replaceChildren();
    box.append(el('div', p.packName + ': ' + p.componentCount + ' component(s), digest ' + p.packDigest.slice(0, 12)));
    const installBtn = el('button', 'Install untrusted pack', 'btn-primary');
    installBtn.style.marginTop = '8px';
    installBtn.addEventListener('click', async () => {
      const res = await api('/api/packs/install', { method: 'POST', body: JSON.stringify({ source: lastPackPreview.source, expectedDigest: lastPackPreview.digest }) });
      notify('Installed pack ' + res.packName + ' (' + res.components.length + ' components, untrusted until reviewed).');
      await loadAll();
    });
    box.append(installBtn);
  } catch (err) {
    box.textContent = 'Preview failed: ' + err.message;
  }
});

document.getElementById('diffForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const oldId = document.getElementById('diffOld').value;
  const newId = document.getElementById('diffNew').value;
  const out = document.getElementById('diffOut');
  try {
    const res = await api('/api/diff?old=' + encodeURIComponent(oldId) + '&new=' + encodeURIComponent(newId));
    out.textContent = JSON.stringify(res, null, 2);
  } catch (err) {
    out.textContent = 'Diff failed: ' + err.message;
  }
});

document.getElementById('goalForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const title = document.getElementById('goalTitle').value.trim();
  const checks = document.getElementById('goalChecks').value.split(',').map(s => s.trim()).filter(Boolean);
  await api('/api/goals', { method: 'POST', body: JSON.stringify({ title, requiredChecks: checks }) });
  document.getElementById('goalTitle').value = '';
  document.getElementById('goalChecks').value = '';
  notify('Goal created.');
  await loadAll();
});

document.getElementById('taskForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const title = document.getElementById('taskTitle').value.trim();
  await api('/api/tasks', { method: 'POST', body: JSON.stringify({ title }) });
  document.getElementById('taskTitle').value = '';
  notify('Task created.');
  await loadAll();
});

for (const btn of document.querySelectorAll('[data-tab]')) {
  btn.addEventListener('click', () => {
    for (const p of document.querySelectorAll('.panel')) p.classList.remove('active');
    for (const b of document.querySelectorAll('[data-tab]')) b.classList.remove('btn-primary');
    document.getElementById(btn.dataset.tab).classList.add('active');
    btn.classList.add('btn-primary');
  });
}

document.getElementById('themeBtn').addEventListener('click', () => {
  const root = document.documentElement;
  const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
  root.dataset.theme = next;
  document.getElementById('themeBtn').textContent = next === 'dark' ? 'Light theme' : 'Dark theme';
});
document.getElementById('refreshBtn').addEventListener('click', () => { void loadAll(); });
document.getElementById('replayFilter').addEventListener('change', () => { void loadAll(); });
document.getElementById('savePolicyBtn').addEventListener('click', async () => {
  const profile = document.getElementById('policySelect').value;
  await api('/api/policy', { method: 'POST', body: JSON.stringify({ profile }) });
  notify('Project security policy set to ' + profile + '.');
  await loadAll();
});
document.getElementById('resetLoopBtn').addEventListener('click', async () => {
  const res = await api('/api/guard/reset-loop', { method: 'POST', body: '{}' });
  notify('Cleared ' + (res.cleared || 0) + ' loop-breaker attempt record(s).');
  await loadAll();
});
document.getElementById('fixDriftBtn').addEventListener('click', async () => { await api('/api/doctor/fix', { method: 'POST', body: '{}' }); notify('Drift reconciliation complete.'); await loadAll(); });

// Live SSE stream for automatic UI refresh on mutations
try {
  const es = new EventSource('/api/events?token=' + encodeURIComponent(TOKEN));
  es.addEventListener('ready', () => { document.getElementById('sseState').textContent = 'connected'; });
  es.addEventListener('update', () => { void loadAll(); });
  es.onerror = () => { document.getElementById('sseState').textContent = 'reconnecting'; };
} catch {
  document.getElementById('sseState').textContent = 'unavailable';
}

void loadAll();
</script>
</body>
</html>`;
}

/**
 * Starts the local loopback-only Companion Control Center web UI protected by a random CSRF/session token,
 * with live SSE updates, pack preview/install, LSP/proxy/tool digest approvals, goal/task editors, and package diff viewer.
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
  const sseClients = new Set<ServerResponse>();

  const broadcastUpdate = (reason: string): void => {
    const payload = `event: update\ndata: ${JSON.stringify({ reason, timestamp: new Date().toISOString() })}\n\n`;
    for (const client of sseClients) {
      try { client.write(payload); } catch { sseClients.delete(client); }
    }
  };

  const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`${JSON.stringify(body)}\n`);
  };

  const server = createServer((req, res) => {
    void (async () => {
      let parsedUrl: URL;
      try {
        const rawUrl = (req.url ?? '/').replace(/^\/+/, '/');
        parsedUrl = new URL(rawUrl, `http://${host}`);
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Bad Request\n');
        return;
      }
      const pathname = parsedUrl.pathname;
      const providedToken = (req.headers['x-companion-token'] as string | undefined) ?? parsedUrl.searchParams.get('token') ?? undefined;

      if (req.method === 'GET' && pathname === '/') {
        if (!tokenValid(providedToken, token)) {
          res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('Unauthorized: open the exact URL with ?token=... printed by `harness-buddy ui`.\n');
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
        if (req.method === 'GET' && pathname === '/api/events') {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-store',
            connection: 'keep-alive'
          });
          sseClients.add(res);
          res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, timestamp: new Date().toISOString() })}\n\n`);
          const ping = setInterval(() => {
            try { res.write(': keepalive\n\n'); } catch { clearInterval(ping); }
          }, 25_000);
          ping.unref();
          req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/overview') {
          sendJson(res, 200, {
            status: companionStatus({ projectPath, home }),
            budget: promptBudgetReport({ projectPath, home }),
            telemetry: buildTelemetrySummary({ projectPath, home }),
            drift: checkNativeDrift(home,{projectRoot:projectPath}),
            blueprint: previewProjectBlueprint(projectPath, home)
          });
          return;
        }
        if (req.method === 'GET' && pathname === '/api/library') {
          const registry = readRegistry(home);
          sendJson(res, 200, {
            skills: registry.skills.map(({ id, name, description, sha256, runtimeTrust, reviewRequired }) => ({ id, name, description, sha256, runtimeTrust, reviewRequired })),
            capabilities: registry.capabilities.map(item => ({id:item.id,kind:item.kind,name:item.name,description:item.description,sha256:item.sha256,runtimeTrust:item.runtimeTrust,activationApproved:capabilityActivationCurrent(item),permissions:impliedPermissionsForKind(item.kind)})),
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
        if (req.method === 'GET' && pathname === '/api/replay') {
          const sessionId = parsedUrl.searchParams.get('sessionId') ?? undefined;
          const limit = Number(parsedUrl.searchParams.get('limit') ?? '50');
          sendJson(res, 200, buildSessionReplay({ projectPath, ...(sessionId ? { sessionId } : {}), limit: Number.isFinite(limit) ? limit : 50, home }));
          return;
        }
        if (req.method === 'GET' && pathname === '/api/workspaces') {
          const groups = listWorkspaceGroups(home);
          const handoffs = groups.map(g => {
            try { return buildWorkspaceHandoff(g.name, home); } catch { return null; }
          }).filter(Boolean);
          sendJson(res, 200, { workspaces: groups, handoffs });
          return;
        }
        if (req.method === 'GET' && pathname === '/api/security/meta') {
          sendJson(res, 200, {
            secretBackends: listSecretBackends(),
            publisherKeys: listTrustedPublisherKeys(home).map(({ keyId, publisher, fingerprintSha256, addedAt }) => ({ keyId, publisher, fingerprintSha256, addedAt })),
            uiBaselines: listUiBaselines(projectPath, home)
          });
          return;
        }
        if (req.method === 'GET' && pathname === '/api/ui-baselines/image') {
          const file = parsedUrl.searchParams.get('file') ?? '';
          if (!/^[a-z0-9._-]+\.png$/i.test(file)) { sendJson(res, 400, { error: 'Invalid PNG filename.' }); return; }
          const full = join(home, 'ui-baselines', goalProjectKey(projectPath), file);
          if (!existsSync(full) || lstatSync(full).isSymbolicLink()) { sendJson(res, 404, { error: 'Baseline image not found.' }); return; }
          res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
          res.end(readFileSync(full));
          return;
        }
        if (req.method === 'POST' && pathname === '/api/policy') {
          const body = await readJsonBody(req);
          if (typeof body.profile !== 'string' || !['strict', 'balanced', 'fast'].includes(body.profile)) {
            sendJson(res, 400, { error: 'profile must be strict, balanced, or fast.' });
            return;
          }
          const updated = setProjectSecurityPolicy({ projectPath, profile: body.profile as SecurityPolicyProfile, home });
          broadcastUpdate('policy-update');
          sendJson(res, 200, updated);
          return;
        }
        if (req.method === 'POST' && pathname === '/api/guard/reset-loop') {
          const cleared = clearLoopBreaker(projectPath, home);
          broadcastUpdate('loop-reset');
          sendJson(res, 200, cleared);
          return;
        }
        if (req.method === 'GET' && pathname === '/api/diff') {
          const oldId = parsedUrl.searchParams.get('old') ?? '';
          const newId = parsedUrl.searchParams.get('new') ?? '';
          if (!oldId || !newId) { sendJson(res, 400, { error: 'Both old and new package IDs are required.' }); return; }
          sendJson(res, 200, diffPackageVersions(oldId, newId, home));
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
          broadcastUpdate('skill-trust');
          sendJson(res, 200, { ok: true, id: updated.id, runtimeTrust: updated.runtimeTrust });
          return;
        }
        if (req.method === 'POST' && pathname === '/api/doctor/fix') {
          const fixed = reconcileNativeDrift({ apply: true, home, authority:{projectRoot:projectPath} });
          broadcastUpdate('drift-fix');
          sendJson(res, 200, fixed);
          return;
        }
        if (req.method === 'POST' && pathname === '/api/packs/preview') {
          const body = await readJsonBody(req);
          if (typeof body.source !== 'string' || !body.source.trim()) { sendJson(res, 400, { error: 'Pack source is required.' }); return; }
          sendJson(res, 200, await previewOnlinePack(body.source.trim(), { home }));
          return;
        }
        if (req.method === 'POST' && pathname === '/api/packs/install') {
          const body = await readJsonBody(req);
          if (typeof body.source !== 'string' || !body.source.trim() || typeof body.expectedDigest !== 'string' || !body.expectedDigest.trim()) {
            sendJson(res, 400, { error: 'Both source and expectedDigest are required for pack install.' });
            return;
          }
          const installed = await installOnlinePack(body.source.trim(), { expectedDigest: body.expectedDigest.trim(), home });
          broadcastUpdate('pack-install');
          sendJson(res, 200, installed);
          return;
        }
        if (req.method === 'POST' && pathname === '/api/lsp/approve') {
          const body = await readJsonBody(req);
          if (typeof body.name !== 'string' || typeof body.sha256 !== 'string') { sendJson(res, 400, { error: 'name and exact sha256 are required.' }); return; }
          const rec = approveLspServer(body.name, body.sha256, home);
          broadcastUpdate('lsp-approve');
          sendJson(res, 200, rec);
          return;
        }
        if (req.method === 'POST' && pathname === '/api/proxy/approve') {
          const body = await readJsonBody(req);
          if (typeof body.name !== 'string' || typeof body.sha256 !== 'string') { sendJson(res, 400, { error: 'name and exact sha256 are required.' }); return; }
          const rec = approveProxyServer(body.name, body.sha256, home);
          broadcastUpdate('proxy-approve');
          sendJson(res, 200, rec);
          return;
        }
        if (req.method === 'POST' && pathname === '/api/tools/approve') {
          const body = await readJsonBody(req);
          if (typeof body.name !== 'string' || typeof body.sha256 !== 'string') { sendJson(res, 400, { error: 'name and exact sha256 are required.' }); return; }
          const rec = approveTool(body.name, body.sha256, home);
          broadcastUpdate('tool-approve');
          sendJson(res, 200, rec);
          return;
        }
        if (req.method === 'POST' && pathname === '/api/goals') {
          const body = await readJsonBody(req);
          if (typeof body.title !== 'string' || !body.title.trim()) { sendJson(res, 400, { error: 'Goal title is required.' }); return; }
          const requiredChecks = Array.isArray(body.requiredChecks) ? body.requiredChecks.filter((c): c is string => typeof c === 'string') : [];
          const goal = createGoal({ projectPath, title: body.title.trim(), requiredChecks, enforceGate: body.enforceGate !== false, home });
          broadcastUpdate('goal-create');
          sendJson(res, 200, goal);
          return;
        }
        if (req.method === 'POST' && pathname === '/api/goals/status') {
          const body = await readJsonBody(req);
          if (typeof body.id !== 'string' || typeof body.status !== 'string') { sendJson(res, 400, { error: 'Goal id and status are required.' }); return; }
          const updated = updateGoal(body.id, { status: body.status as GoalStatus }, home);
          broadcastUpdate('goal-update');
          sendJson(res, 200, updated);
          return;
        }
        if (req.method === 'POST' && pathname === '/api/tasks') {
          const body = await readJsonBody(req);
          if (typeof body.title !== 'string' || !body.title.trim()) { sendJson(res, 400, { error: 'Task title is required.' }); return; }
          const task = addTask({ projectPath, title: body.title.trim(), sourceHarness: 'web-ui', home });
          broadcastUpdate('task-create');
          sendJson(res, 200, task);
          return;
        }
        if (req.method === 'POST' && pathname === '/api/tasks/status') {
          const body = await readJsonBody(req);
          if (typeof body.id !== 'string' || typeof body.status !== 'string') { sendJson(res, 400, { error: 'Task id and status are required.' }); return; }
          const updated = updateTask({ id: body.id, status: body.status as TaskStatus, home });
          broadcastUpdate('task-update');
          sendJson(res, 200, updated);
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
    close: async () => {
      for (const client of sseClients) { try { client.end(); } catch { /* ignore */ } }
      sseClients.clear();
      await new Promise<void>(res => server.close(() => res()));
    }
  };
}
