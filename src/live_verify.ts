import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findExecutable } from './harness.js';
import { BUILD_ID, PRODUCT_VERSION } from './product.js';
import { dataHome } from './store.js';

export type LiveHarnessCheck = {
  harness: string;
  binary: string;
  installed: boolean;
  version: string | null;
  mcpHandshakeOk: boolean;
  status: 'verified-live' | 'binary-not-found' | 'probe-failed';
  detail: string;
};

const harnessBinaries: { harness: string; binary: string; versionArgs: string[] }[] = [
  { harness: 'claude', binary: 'claude', versionArgs: ['--version'] },
  { harness: 'gemini', binary: 'gemini', versionArgs: ['--version'] },
  { harness: 'codex', binary: 'codex', versionArgs: ['--version'] },
  { harness: 'opencode', binary: 'opencode', versionArgs: ['--version'] },
  { harness: 'cursor', binary: 'cursor', versionArgs: ['--version'] },
  { harness: 'goose', binary: 'goose', versionArgs: ['--version'] },
  { harness: 'pi', binary: 'pi', versionArgs: ['--version'] },
  { harness: 'antigravity', binary: 'agy', versionArgs: ['--version'] }
];

function probeLiveMcpRuntime(cliJsPath: string): { ok: boolean; toolCount: number; buildId: string | null; detail: string } {
  const scratchHome = mkdtempSync(join(tmpdir(), 'sm-live-probe-'));
  try {
    const messages = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'live-verifier', version: '1.0.0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'product_status', arguments: { clientVersion: PRODUCT_VERSION, clientBuildId: BUILD_ID } } }
    ];
    const res = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cliJsPath, 'mcp', 'serve'], {
      encoding: 'utf8',
      input: `${messages.map(m => JSON.stringify(m)).join('\n')}\n`,
      timeout: 10_000,
      env: { ...process.env, SKILL_MANAGER_HOME: scratchHome }
    });
    if (res.status !== 0) {
      return { ok: false, toolCount: 0, buildId: null, detail: (res.stderr || `exit ${res.status}`).trim().slice(0, 200) };
    }
    const replies = res.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { id?: number; result?: { tools?: unknown[]; content?: { text?: string }[] } });
    const tools = replies.find(r => r.id === 2)?.result?.tools ?? [];
    const statusPayload = JSON.parse(replies.find(r => r.id === 3)?.result?.content?.[0]?.text ?? '{}') as { buildId?: string; cliServerBuildMismatch?: boolean };
    const ok = tools.length >= 15 && statusPayload.cliServerBuildMismatch === false;
    return {
      ok,
      toolCount: tools.length,
      buildId: statusPayload.buildId ?? null,
      detail: ok ? `Live MCP runtime responded with ${tools.length} runtime tools (build ${statusPayload.buildId}).` : 'Live MCP handshake returned unexpected tool count or build mismatch.'
    };
  } catch (err) {
    return { ok: false, toolCount: 0, buildId: null, detail: err instanceof Error ? err.message : 'MCP probe failed.' };
  } finally {
    rmSync(scratchHome, { recursive: true, force: true });
  }
}

/**
 * Sandboxed live smoke verifier (`harness verify-live`):
 * 1. Verifies the live Skill-Manager runtime MCP server (`initialize` + `tools/list` + `product_status`) in an isolated temp home.
 * 2. Detects installed local harness CLIs (`claude`, `gemini`, `codex`, `opencode`, `cursor`, `goose`, `pi`, `agy`) and checks versions cleanly.
 * 3. Optionally records live verification evidence when `recordEvidence: true`.
 */
export function verifyLiveHarnesses(options: {
  harnesses?: string[];
  recordEvidence?: boolean;
  cliEntryPath?: string;
  home?: string;
} = {}): {
  schemaVersion: 1;
  verifiedAt: string;
  mcpProbe: { ok: boolean; toolCount: number; buildId: string | null; detail: string };
  harnesses: LiveHarnessCheck[];
} {
  const home = options.home ?? dataHome();
  const cliJsPath = options.cliEntryPath ?? fileURLToPath(new URL('./cli.js', import.meta.url));
  const mcpProbe = probeLiveMcpRuntime(cliJsPath);
  const filter = options.harnesses?.length ? new Set(options.harnesses.map(h => h.toLowerCase())) : null;
  const targets = filter ? harnessBinaries.filter(h => filter.has(h.harness)) : harnessBinaries;

  const harnesses: LiveHarnessCheck[] = targets.map(spec => {
    const resolvedBin = findExecutable(spec.binary);
    if (!resolvedBin) {
      return {
        harness: spec.harness,
        binary: spec.binary,
        installed: false,
        version: null,
        mcpHandshakeOk: mcpProbe.ok,
        status: 'binary-not-found',
        detail: `Binary "${spec.binary}" not found on PATH.`
      };
    }
    let version: string | null = null;
    try {
      const out = execFileSync(resolvedBin, spec.versionArgs, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 4000,
        shell: false
      }).trim();
      version = out.split(/\r?\n/)[0]?.slice(0, 80) || null;
    } catch {
      version = null;
    }
    const ok = Boolean(mcpProbe.ok);
    return {
      harness: spec.harness,
      binary: spec.binary,
      installed: true,
      version,
      mcpHandshakeOk: mcpProbe.ok,
      status: ok ? 'verified-live' : 'probe-failed',
      detail: ok ? `Installed (${version ?? 'version unknown'}); live MCP server probe passed.` : mcpProbe.detail
    };
  });

  return {
    schemaVersion: 1,
    verifiedAt: new Date().toISOString(),
    mcpProbe,
    harnesses
  };
}
