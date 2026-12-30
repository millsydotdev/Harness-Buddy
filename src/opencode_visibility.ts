import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { openCodeGlobalConfigRoot } from './opencode_setup.js';
import { parseJsoncObject } from './native_config.js';

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const matchesPattern = (pattern: string, value: string): boolean =>
  new RegExp(`^${pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\?/g, '.')).join('.*')}$`).test(value);

function requireOrdinaryPath(path: string): void {
  const target = resolve(path);
  for (let current = target; ; current = dirname(current)) {
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || (current === target ? !stat.isFile() || stat.size > 2 * 1024 * 1024 : !stat.isDirectory()) || realpathSync(current) !== current) {
        throw new Error('OpenCode visibility target is linked, non-regular, or too large.');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (current === dirname(current)) break;
  }
}

function validatePermissionConfig(config: Record<string, unknown>): void {
  const hasLegacy = config.permission !== undefined;
  const hasV2 = config.permissions !== undefined;
  if (hasLegacy && hasV2) throw new Error('OpenCode has both permission formats. Review the configuration manually.');
  if (hasV2) {
    if (!Array.isArray(config.permissions)) throw new Error('OpenCode V2 permissions must be an ordered rule array.');
    for (const rule of config.permissions) {
      if (!object(rule) || typeof rule.action !== 'string' || typeof rule.resource !== 'string' ||
          !['allow', 'ask', 'deny'].includes(String(rule.effect))) throw new Error('OpenCode V2 permissions contain an unsupported rule.');
    }
  }
  if (hasLegacy && !object(config.permission)) throw new Error('OpenCode permission must be an object.');
  for (const agents of [config.agent, config.agents]) {
    if (!object(agents)) continue;
    for (const agent of Object.values(agents)) {
      if (!object(agent)) continue;
      const legacyOverride = hasLegacy && object(agent.permission) && (agent.permission.skill !== undefined || agent.permission['*'] !== undefined);
      const v2Override = hasV2 && Array.isArray(agent.permissions) && agent.permissions.some(rule => object(rule) && typeof rule.action === 'string' && matchesPattern(rule.action, 'skill'));
      const toolOverride = object(agent.tools) && (agent.tools.skill !== undefined || agent.tools['*'] !== undefined);
      if (legacyOverride || v2Override || toolOverride) throw new Error('An OpenCode agent overrides skill visibility. Review its permissions manually.');
    }
  }
}

function readConfig(path: string, label: string): { text: string; config: Record<string, unknown> } {
  requireOrdinaryPath(path);
  if (!existsSync(path)) return { text: '{}\n', config: {} };
  const text = readFileSync(path, 'utf8');
  if (path.endsWith('.json')) JSON.parse(text);
  const config = parseJsoncObject(text, label);
  validatePermissionConfig(config);
  return { text, config };
}

function readGlobalConfig(userHome: string): Record<string, unknown> {
  const directory = openCodeGlobalConfigRoot(userHome);
  const json = join(directory, 'opencode.json');
  const jsonc = join(directory, 'opencode.jsonc');
  if (existsSync(json) && existsSync(jsonc)) throw new Error('Both OpenCode JSON and JSONC configurations exist. Resolve the active configuration first.');
  return readConfig(existsSync(jsonc) ? jsonc : json, 'Global OpenCode configuration').config;
}

function legacyProjectSkillPermissions(globalConfig: Record<string, unknown>, project: Record<string, unknown>): Record<string, string> {
  const globalPermissions = object(globalConfig.permission) ? globalConfig.permission : {};
  const projectPermissions = object(project.permission) ? project.permission : {};
  const order = Object.keys({ ...globalPermissions, ...projectPermissions, skill: {} });
  if (order.indexOf('*') > order.indexOf('skill')) throw new Error('An inherited OpenCode wildcard overrides skill permissions. Review them manually.');
  const skill = object(globalConfig.permission) ? globalConfig.permission.skill : undefined;
  const inherited = object(skill) ? Object.keys(skill) : [];
  const permissions = { '*': 'deny', ...Object.fromEntries(inherited.map(pattern => [pattern, 'deny'])), 'harness-buddy': 'allow' };
  const mergedOrder = [...new Set([...inherited, ...Object.keys(permissions)])];
  if (mergedOrder.filter(pattern => matchesPattern(pattern, 'harness-buddy')).at(-1) !== 'harness-buddy') {
    throw new Error('Inherited OpenCode skill rules override the gateway. Review them manually.');
  }
  return permissions;
}

function appendGatewaySkillRules(current: unknown): { value: { action: 'skill'; resource: string; effect: 'allow' | 'deny' }[]; unchanged: boolean } {
  const rules = Array.isArray(current) ? current : [];
  const tail = rules.slice(-2);
  const unchanged = tail.length === 2 && tail[0]?.action === 'skill' && tail[0]?.resource === '*' && tail[0]?.effect === 'deny' &&
    tail[1]?.action === 'skill' && tail[1]?.resource === 'harness-buddy' && tail[1]?.effect === 'allow';
  return { value: unchanged ? rules as ReturnType<typeof appendGatewaySkillRules>['value'] : [...rules, { action: 'skill', resource: '*', effect: 'deny' }, { action: 'skill', resource: 'harness-buddy', effect: 'allow' }], unchanged };
}

/** Read-only plan for native skill visibility. OpenCode MCP setup remains owned by opencode_setup.ts. */
export function opencodeGatewayVisibility(options: { projectDir?: string; userHome?: string } = {}) {
  if (process.env.OPENCODE_CONFIG || process.env.OPENCODE_CONFIG_DIR || process.env.OPENCODE_CONFIG_CONTENT !== undefined) {
    throw new Error('OpenCode uses a custom or inline configuration. Visibility preview is unavailable for that scope.');
  }
  const userHome = resolve(options.userHome ?? process.env.HOME ?? homedir());
  const projectDir = options.projectDir ? resolve(options.projectDir) : undefined;
  if (projectDir) {
    const stat = lstatSync(projectDir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(projectDir) !== projectDir) throw new Error('OpenCode project directory must be an existing canonical directory.');
  }
  const configRoot = projectDir ?? openCodeGlobalConfigRoot(userHome);
  const json = join(configRoot, 'opencode.json');
  const jsonc = join(configRoot, 'opencode.jsonc');
  if (existsSync(json) && existsSync(jsonc)) throw new Error('Both OpenCode JSON and JSONC configurations exist. Resolve the active configuration first.');
  const path = resolve(existsSync(jsonc) ? jsonc : json);
  const { config } = readConfig(path, 'OpenCode configuration');
  const gatewayPaths = projectDir
    ? [join(configRoot, '.opencode', 'skills', 'harness-buddy', 'SKILL.md'), join(configRoot, '.agents', 'skills', 'harness-buddy', 'SKILL.md')]
    : [join(configRoot, 'skills', 'harness-buddy', 'SKILL.md'), join(userHome, '.agents', 'skills', 'harness-buddy', 'SKILL.md')];
  const gatewayInstalled = gatewayPaths.some(candidate => {
    try {
      const stat = lstatSync(candidate);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024 || realpathSync(candidate) !== candidate) return false;
      const content = readFileSync(candidate, 'utf8');
      const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)?.[1] ?? '';
      return /^name:\s*harness-buddy\s*$/m.test(frontmatter) && content.includes('<!-- harness-buddy -->');
    } catch { return false; }
  });
  if (!gatewayInstalled) throw new Error('Install the OpenCode Harness Buddy gateway before previewing native skill visibility.');
  const globalConfig = projectDir ? readGlobalConfig(userHome) : config;
  const useV2 = config.permission === undefined && (config.permissions !== undefined || !projectDir || globalConfig.permission === undefined);
  let changed: boolean;
  if (useV2) changed = !appendGatewaySkillRules(config.permissions).unchanged;
  else {
    const current = object(config.permission) ? config.permission : {};
    const desired = projectDir ? legacyProjectSkillPermissions(globalConfig, config) : { '*': 'deny', 'harness-buddy': 'allow' };
    changed = JSON.stringify(current.skill) !== JSON.stringify(desired);
  }
  return { scope: projectDir ? 'project' as const : 'global' as const, path, state: changed ? 'preview' as const : 'unchanged' as const,
    desiredVisibility: 'gateway-only' as const, runtimeState: 'unobserved' as const,
    permissionFormat: useV2 ? 'ordered-v2' as const : 'legacy' as const, gatewayInstalled: true,
    mcpConfiguration: 'managed separately by the qualified OpenCode setup flow' as const,
    applyAvailable: false as const, reason: 'Native config apply and restore await the branch native-writer transaction lease.' };
}
