import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { requireRegisteredProject } from './registrations.js';

// Only the launcher selects scope. Snapshot the physical project directory so a
// renamed/replaced root is never silently rebound; not a hostile filesystem sandbox.
export class McpProjectScopeError extends Error {}
export type McpProjectBinding = Readonly<{ path: string; device: string; inode: string; birthtimeNs: string; requireRegistration: boolean }> | Readonly<{ path: null }>;
export function bindMcpProject(path?: string | null, requireRegistration = path !== undefined && path !== null): McpProjectBinding {
  if (path === null) return Object.freeze({ path: null });
  // Named enrollment is exact physical authority, never a path alias. Old
  // stdio launch cwd compatibility still canonicalizes its inherited context.
  if (requireRegistration && (path === undefined || !isAbsolute(path) || resolve(path) !== path)) throw new McpProjectScopeError('Named MCP project requires an exact absolute canonical path.');
  const canonical = realpathSync(resolve(path ?? process.cwd()));
  if (requireRegistration && canonical !== path) throw new McpProjectScopeError('Named MCP project requires an exact absolute canonical path, not an alias.');
  const info = lstatSync(canonical, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(canonical) !== canonical) throw new McpProjectScopeError('MCP project must be an existing ordinary directory.');
  if (requireRegistration && (info.ino === 0n || info.birthtimeNs <= 0n)) throw new McpProjectScopeError('Named MCP project filesystem cannot establish a stable physical directory identity.');
  return Object.freeze({ path: canonical, device: String(info.dev), inode: String(info.ino), birthtimeNs: String(info.birthtimeNs), requireRegistration });
}
export function assertBoundMcpProject(binding: McpProjectBinding): string | undefined {
  if (binding.path === null) return undefined;
  try {
    const info = lstatSync(binding.path, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(binding.path) !== binding.path || String(info.dev) !== binding.device || String(info.ino) !== binding.inode || String(info.birthtimeNs) !== binding.birthtimeNs || binding.requireRegistration && (info.ino === 0n || info.birthtimeNs <= 0n)) throw new Error();
  } catch { throw new McpProjectScopeError('The launcher-bound MCP project changed or is unavailable; restart with an explicit project selection.'); }
  return binding.path;
}
export function requireMcpRegistration(binding: McpProjectBinding, home: string): void {
  if (binding.path !== null && binding.requireRegistration) {
    try {
      assertBoundMcpProject(binding);
      const registered = requireRegisteredProject(binding.path, home);
      if (registered.root !== binding.path || registered.project.dev !== binding.device || registered.project.ino !== binding.inode || registered.project.birthtimeNs !== binding.birthtimeNs) throw new Error();
      assertBoundMcpProject(binding);
    } catch { throw new McpProjectScopeError('Named MCP project is not enrolled or its registered identity changed. Register the exact project through the owner CLI before using project tools; a replaced root also requires a new launcher.'); }
  }
}
export function mcpRegistrationState(binding: McpProjectBinding, home: string): 'registered' | 'unverified' | 'legacy-cwd' | 'global' {
  if (!binding.path) return 'global';
  if (!binding.requireRegistration) return 'legacy-cwd';
  try { requireMcpRegistration(binding, home); return 'registered'; }
  catch { return 'unverified'; }
}
export function boundMcpProjectId(binding: McpProjectBinding): string | undefined {
  const projectPath = assertBoundMcpProject(binding);
  return projectPath ? createHash('sha256').update(projectPath).digest('hex').slice(0, 24) : undefined;
}
