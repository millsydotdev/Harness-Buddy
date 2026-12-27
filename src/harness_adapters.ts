/** Shared adapter registry. Native configuration remains owned by each adapter implementation. */
export type HarnessAdapterId =
  | 'codex' | 'claude' | 'gemini' | 'opencode' | 'antigravity' | 'pi' | 'cursor' | 'goose' | 'freebuff'
  | 'aider' | 'copilot' | 'zed' | 'qwen' | 'kiro';


export type CapabilityPathKind = 'agent' | 'subagent' | 'rule' | 'prompt-command' | 'workflow' | 'shell-command' | 'tool' | 'skill' | 'plugin' | 'hook' | 'mcp' | 'lsp';
export type NativeHarness = Extract<HarnessAdapterId, 'codex' | 'claude' | 'gemini' | 'opencode' | 'antigravity' | 'pi' | 'cursor' | 'goose' | 'freebuff'>;

export const nativeRoots: Record<NativeHarness, Partial<Record<CapabilityPathKind, string>>> = {
  codex: { agent: '.codex/agents', subagent: '.codex/agents', rule: '.', 'prompt-command': '.codex/prompts', workflow: '.codex/prompts', skill: '.agents/skills', plugin: '.codex/plugins', hook: '.', mcp: '.', lsp: '.' },
  claude: { agent: '.claude/agents', subagent: '.claude/agents', 'prompt-command': '.claude/commands', rule: '.claude/rules', workflow: '.claude/workflows', skill: '.claude/skills', plugin: '.claude/skills', hook: '.', mcp: '.', lsp: '.' },
  gemini: { agent: '.gemini/agents', subagent: '.gemini/agents', rule: '.', 'prompt-command': '.gemini/commands', workflow: '.gemini/commands', skill: '.agents/skills', plugin: '.gemini/extensions', hook: '.', mcp: '.', lsp: '.' },
  opencode: { rule: '.', agent: '.config/opencode/agents', subagent: '.config/opencode/agents', 'prompt-command': '.config/opencode/commands', 'shell-command': '.config/opencode/commands', workflow: '.config/opencode/commands', tool: '.config/opencode/tools', skill: '.config/opencode/skills', plugin: '.config/opencode/plugins', hook: '.', mcp: '.', lsp: '.' },
  antigravity: { agent: '.gemini/config/agents', subagent: '.gemini/config/agents', skill: '.gemini/config/skills', rule: '.gemini/config/rules', workflow: '.gemini/config/workflows', 'prompt-command': '.gemini/config/workflows', plugin: '.gemini/config/plugins', hook: '.', mcp: '.', lsp: '.' },
  pi: { agent: '.pi/agent/agents', subagent: '.pi/agent/agents', skill: '.pi/agent/skills', rule: '.pi/agent', workflow: '.pi/agent/prompts', 'prompt-command': '.pi/agent/prompts', plugin: '.pi/agent/plugins', hook: '.', mcp: '.', lsp: '.' },
  cursor: { agent: '.cursor/agents', subagent: '.cursor/agents', skill: '.cursor/skills', rule: '.cursor/rules', workflow: '.cursor/commands', 'prompt-command': '.cursor/commands', plugin: '.cursor/plugins', hook: '.', mcp: '.', lsp: '.' },
  goose: { agent: '.config/goose/agents', subagent: '.config/goose/agents', skill: '.agents/skills', rule: '.', workflow: '.config/goose/recipes', 'prompt-command': '.config/goose/recipes', plugin: '.config/goose/plugins', hook: '.', mcp: '.', lsp: '.' },
  freebuff: { skill: '.agents/skills', mcp: '.agents' }
};
export const projectNativeRoots: Record<NativeHarness, Partial<Record<CapabilityPathKind, string>>> = {
  codex: { agent: '.codex/agents', subagent: '.codex/agents', rule: '.', skill: '.agents/skills', plugin: '.codex/plugins', hook: '.', mcp: '.', lsp: '.' },
  claude: { agent: '.claude/agents', subagent: '.claude/agents', 'prompt-command': '.claude/commands', rule: '.claude/rules', workflow: '.claude/workflows', skill: '.claude/skills', plugin: '.claude/skills', hook: '.', mcp: '.', lsp: '.' },
  gemini: { agent: '.gemini/agents', subagent: '.gemini/agents', rule: '.', 'prompt-command': '.gemini/commands', workflow: '.gemini/commands', skill: '.agents/skills', plugin: '.gemini/extensions', hook: '.', mcp: '.', lsp: '.' },
  opencode: { rule: '.', agent: '.opencode/agents', subagent: '.opencode/agents', 'prompt-command': '.opencode/commands', 'shell-command': '.opencode/commands', workflow: '.opencode/commands', tool: '.opencode/tools', skill: '.opencode/skills', plugin: '.opencode/plugins', hook: '.', mcp: '.', lsp: '.' },
  antigravity: { agent: '.agents/agents', subagent: '.agents/agents', skill: '.agents/skills', rule: '.agents/rules', workflow: '.agents/workflows', 'prompt-command': '.agents/workflows', plugin: '.agents/plugins', hook: '.', mcp: '.', lsp: '.' },
  pi: { agent: '.pi/agents', subagent: '.pi/agents', skill: '.pi/skills', rule: '.', workflow: '.pi/prompts', 'prompt-command': '.pi/prompts', plugin: '.pi/plugins', hook: '.', mcp: '.', lsp: '.' },
  cursor: { agent: '.cursor/agents', subagent: '.cursor/agents', skill: '.cursor/skills', rule: '.cursor/rules', workflow: '.cursor/commands', 'prompt-command': '.cursor/commands', plugin: '.cursor/plugins', hook: '.', mcp: '.', lsp: '.' },
  goose: { agent: '.goose/agents', subagent: '.goose/agents', skill: '.agents/skills', rule: '.', workflow: '.goose/recipes', 'prompt-command': '.goose/recipes', plugin: '.goose/plugins', hook: '.', mcp: '.', lsp: '.' },
  freebuff: { skill: '.agents/skills', rule: '.', mcp: '.agents' }
};


export type HarnessAdapter = {
  id: string;
  integration: 'native' | 'mcp-only' | 'manual-native' | 'inventory-only';
  capabilities: readonly ('skills' | 'mcp' | 'hooks' | 'native-config' | 'rules')[];
};

const builtIns: HarnessAdapter[] = [
  { id: 'codex', integration: 'native', capabilities: ['skills', 'mcp', 'hooks', 'native-config'] },
  { id: 'claude', integration: 'native', capabilities: ['skills', 'mcp', 'hooks', 'native-config'] },
  { id: 'gemini', integration: 'native', capabilities: ['skills', 'mcp', 'hooks', 'native-config'] },
  { id: 'opencode', integration: 'native', capabilities: ['skills', 'mcp', 'hooks', 'native-config'] },
  { id: 'antigravity', integration: 'native', capabilities: ['skills', 'mcp', 'hooks', 'native-config'] },
  { id: 'pi', integration: 'native', capabilities: ['skills', 'mcp', 'hooks', 'native-config'] },
  { id: 'cursor', integration: 'native', capabilities: ['skills', 'mcp', 'hooks', 'native-config'] },
  { id: 'goose', integration: 'native', capabilities: ['skills', 'mcp', 'hooks', 'native-config'] },
  { id: 'freebuff', integration: 'native', capabilities: ['skills', 'mcp', 'native-config'] },
  // Qwen and Kiro are exposed by harness status as bounded read-only
  // inventory only. Neither has native roots or runtime capabilities here.
  { id: 'qwen', integration: 'inventory-only', capabilities: [] },
  { id: 'kiro', integration: 'inventory-only', capabilities: [] },
  { id: 'copilot', integration: 'mcp-only', capabilities: ['mcp'] },
  { id: 'zed', integration: 'mcp-only', capabilities: ['mcp'] },
  { id: 'aider', integration: 'manual-native', capabilities: ['rules'] }
];

const adapters = new Map<string, HarnessAdapter>();
const disabled = new Set<string>();
for (const adapter of builtIns) adapters.set(adapter.id, Object.freeze({ ...adapter, capabilities: Object.freeze([...adapter.capabilities]) }));

export function registerHarnessAdapter(adapter: HarnessAdapter): void {
  if (!adapter || !/^[a-z][a-z0-9-]{0,63}$/.test(adapter.id) || !['native', 'mcp-only', 'manual-native', 'inventory-only'].includes(adapter.integration) || !Array.isArray(adapter.capabilities)) throw new Error('Invalid harness adapter registration.');
  if (adapter.integration === 'inventory-only' && adapter.capabilities.length) throw new Error('Inventory-only harness adapters cannot declare runtime capabilities.');
  if ((adapter.id==='qwen'||adapter.id==='kiro')&&adapter.integration!=='inventory-only')throw new Error('Reserved inventory-only host cannot declare a native integration.');
  if (adapters.has(adapter.id)) throw new Error(`Harness adapter is already registered: ${adapter.id}.`);
  adapters.set(adapter.id, Object.freeze({ ...adapter, capabilities: Object.freeze([...adapter.capabilities]) }));
  disabled.delete(adapter.id);
}
export function unregisterHarnessAdapter(id: string): boolean {
  disabled.delete(id);
  return adapters.delete(id);
}

export function setHarnessAdapterEnabled(id: string, enabled: boolean): void {
  if (!adapters.has(id)) throw new Error(`Unknown harness adapter: ${id}.`);
  if (enabled) disabled.delete(id); else disabled.add(id);
}

function environmentDisabled(env: NodeJS.ProcessEnv): Set<string> {
  return new Set((env.HARNESS_BUDDY_DISABLED_ADAPTERS ?? '').split(',').map(value => value.trim()).filter(Boolean));
}

export function harnessAdapterEnabled(id: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return adapters.has(id) && !disabled.has(id) && !environmentDisabled(env).has(id);
}

export function getHarnessAdapter(id: string): HarnessAdapter | undefined {
  return adapters.get(id as HarnessAdapterId);
}

export function listHarnessAdapters(options: { includeDisabled?: boolean; env?: NodeJS.ProcessEnv } = {}): HarnessAdapter[] {
  const env = options.env ?? process.env;
  return [...adapters.values()].filter(adapter => options.includeDisabled || harnessAdapterEnabled(adapter.id, env)).map(adapter => ({ ...adapter, capabilities: [...adapter.capabilities] }));
}

export function listNativeHarnessAdapters(env: NodeJS.ProcessEnv = process.env): HarnessAdapter[] {
  return listHarnessAdapters({ env }).filter(adapter => adapter.integration === 'native');
}

export function detectActiveHarness(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const active = new Set<HarnessAdapterId>();
  if (env.FREEBUFF_APP_VERSION || env.FREEBUFF_GIT_DIR || env.FREEBUFF_BUN || env.FREEBUFF_DESKTOP_STATE_PATH) active.add('freebuff');
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) active.add('claude');
  if (env.GEMINI_CLI) active.add('gemini');
  if (env.CODEX_ACTIVE === '1') active.add('codex');
  const candidates = [...active].filter(id => harnessAdapterEnabled(id, env));
  return candidates.length === 1 ? candidates[0] : undefined;
}
