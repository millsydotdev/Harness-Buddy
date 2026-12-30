import { impliedPermissionsForKind } from './native_config.js';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { applyProjectBlueprint, generateBlueprintLock, initProjectBlueprint, previewProjectBlueprint } from './blueprints.js';
import { applyBundlePlan, listBundleStatus, previewBundlePlan, rollbackBundle } from './bundles.js';
import { approveCapabilityActivation, approveCapabilitySync, capabilityStatus, discoverPlugins, importCapability, inspectCapability, loadTrustedCapability, openCodePluginScopedStatus, parseNativeEntrypoints, pluginStatus, previewCapabilityWiring, resolveTrustedCapabilities, restoreWiring, searchCapabilities, setPluginEnabled, trustCapability, wireCapability, type NativeHarness, type WiringScope } from './capabilities.js';
import type { CliCommandContext } from './cli_companion.js';
import { getProjectPreferences, lintSkillDirectory, listCollections, removeFromCollection, searchSkillsWithCollections, setProjectPreferences, upsertCollection } from './collections_lint.js';
import { generateShellCompletion, type ShellKind } from './completions.js';
import { connectGuardHooksAll, disconnectGuardHooksAll } from './harness.js';
import { removePreferredPack, setPreferredPack, setPreferredSkill } from './skills.js';
import { clearLoopBreaker, getProjectSecurityPolicy, listAuditEvents, setProjectSecurityPolicy, type AuditCategory, type SecurityPolicyProfile } from './security_guard.js';
import { readRegistry } from './store.js';
import type { CapabilityKind } from './types.js';
import { applyReviewedCandidate, previewReviewedCandidate } from './reviewed_candidate_intake.js';
import { planAiderRuleLaunch, verifyAiderRuleLaunchPlan } from './aider_rule.js';

const nativeHarnesses: NativeHarness[] = ['codex', 'claude', 'gemini', 'opencode', 'antigravity', 'pi', 'cursor', 'goose', 'freebuff'];

/**
 * Handles governance, guardrails, bundles, capabilities, plugins, blueprints, collections,
 * preferences, skill linting, and shell completion CLI commands.
 */
export function handleGovernanceCliCommand(ctx: CliCommandContext): boolean {
  const { command, rest, home, flagValue, flagValues, taskText, output } = ctx;

  switch (command) {
    case 'aider-rule': {
      const [action, id] = rest;
      const project = flagValue('--project', process.cwd());
      if (!id || !['plan', 'verify'].includes(action ?? '')) throw new Error('Usage: harness-buddy aider-rule plan|verify ID [--project DIR] [--plan-id SHA256]');
      output(action === 'plan' ? planAiderRuleLaunch(id, project, home) : verifyAiderRuleLaunchPlan(id, project, flagValue('--plan-id', ''), home));
      return true;
    }
    case 'reviewed-intake': {
      const [action,snapshot,manifest]=rest;
      const manifestSha256=flagValue('--manifest-sha256',''),reviewReceipt=flagValue('--review-receipt',''),acquisitionReceipt=flagValue('--acquisition-receipt','');
      if(!snapshot||!manifest||!manifestSha256||!reviewReceipt||!acquisitionReceipt)throw new Error('Usage: harness-buddy reviewed-intake preview|apply SNAPSHOT MANIFEST --manifest-sha256 SHA256 --review-receipt FILE --acquisition-receipt FILE [--allow-declarative-agents] [--apply --plan-id SHA256]');
      const input={snapshot,manifest,manifestSha256,reviewReceipt,acquisitionReceipt,home,allowDeclarativeAgents:rest.includes('--allow-declarative-agents')};
      if(action==='preview'){output(previewReviewedCandidate(input));return true;}
      if(action==='apply'&&rest.includes('--apply')){output(applyReviewedCandidate({...input,planId:flagValue('--plan-id','')}));return true;}
      throw new Error('Reviewed intake apply requires explicit --apply and exact --plan-id.');
    }
    case 'guard': {
      const [action, sub] = rest;
      const projectPath = flagValue('--project', '') || process.cwd();
      if (action === 'policy') {
        if (sub === 'get' || !sub) {
          output(getProjectSecurityPolicy(projectPath, home));
          return true;
        }
        if (sub === 'set') {
          const profile = flagValue('--profile', 'balanced') as SecurityPolicyProfile;
          output(setProjectSecurityPolicy({ projectPath, profile, home }));
          return true;
        }
        throw new Error('Usage: harness-buddy guard policy get|set [--profile strict|balanced|fast] [--project <dir>]');
      }
      if (action === 'reset-loop') {
        output(clearLoopBreaker(projectPath, home));
        return true;
      }
      if (action === 'install') {
        output(connectGuardHooksAll(undefined, rest.includes('--dry-run')));
        return true;
      }
      if (action === 'uninstall') {
        output(disconnectGuardHooksAll());
        return true;
      }
      if (action === 'audit') {
        const category = flagValue('--category', '') as AuditCategory | '';
        const limit = Number(sub && !sub.startsWith('--') ? sub : flagValue('--limit', '30'));
        output(listAuditEvents({
          ...(rest.includes('--project') ? { projectPath } : {}),
          ...(category ? { category } : {}),
          limit: Number.isFinite(limit) ? limit : 30,
          home
        }));
        return true;
      }
      throw new Error('Usage: harness-buddy guard install [--dry-run] | uninstall | reset-loop | policy get|set --profile strict|balanced|fast | guard audit [limit] [--category pre-tool|stop-gate|drift|policy|lsp]');
    }
    case 'bundle': {
      const [action, first] = rest;
      if (action === 'status') { output(listBundleStatus(home)); return true; }
      if (action === 'preview' && first) {
        const harness = flagValue('--harness', '') as NativeHarness;
        if (!nativeHarnesses.includes(harness)) throw new Error(`Supported bundle harnesses: ${nativeHarnesses.join(', ')}.`);
        const scope = flagValue('--scope', 'global') as WiringScope;
        if (!['global', 'project'].includes(scope)) throw new Error('Scope must be global or project.');
        const baseDir = scope === 'project' ? (flagValue('--project', '') || process.cwd()) : (process.env.HOME ?? process.cwd());
        const hostVersion = flagValue('--host-version', '');
        const includeOptional = flagValues('--include');
        const excludeOptional = flagValues('--exclude');
        output(previewBundlePlan(first, { harness, scope, ...(rest.includes('--allow-declarative-agents') ? { allowDeclarativeAgents: true } : {}), ...(hostVersion ? { hostVersion } : {}), ...(includeOptional.length ? { includeOptional } : {}), ...(excludeOptional.length ? { excludeOptional } : {}), homeDir: baseDir, home }));
        return true;
      }
      if (action === 'apply') {
        const planId = flagValue('--plan-id', '');
        if (!planId) throw new Error('Applying a bundle requires --plan-id <id> from `bundle preview`.');
        const approvals = flagValues('--approve');
        const approveComponentHashes: Record<string, string> = {};
        for (const pair of approvals) {
          const [id, sha] = String(pair).split('=');
          if (!id || !sha) throw new Error('Each --approve flag must use <component-id>=<sha256>.');
          approveComponentHashes[id] = sha;
        }
        const projectDir = flagValue('--project', '');
        output(applyBundlePlan(planId, { approveComponentHashes, ...(projectDir ? { homeDir: projectDir } : {}), home }));
        return true;
      }
      if (action === 'rollback' && first) {
        output(rollbackBundle(first, { home }));
        return true;
      }
      throw new Error('Usage: harness-buddy bundle preview <dir> --harness <harness> [--scope global|project] [--project <dir>] [--host-version <ver>] [--include <id>] [--exclude <id>] | apply --plan-id <id> --approve <component>=<sha256>... | status | rollback <transaction-id>');
    }
    case 'capability': {
      const [action, first, second] = rest;
      if (action === 'list' || action === 'status') { output(capabilityStatus(readRegistry())); return true; }
      if (action === 'search') { output(searchCapabilities(rest.slice(1).join(' '), readRegistry())); return true; }
      if (action === 'resolve') {
        const kindArg = flagValue('--kind', '');
        const query = taskText(rest.slice(1), ['--kind']);
        output(resolveTrustedCapabilities(query, { ...(kindArg ? { kind: kindArg as CapabilityKind } : {}), home }));
        return true;
      }
      if (action === 'load' && first) { output(loadTrustedCapability(first, home)); return true; }
      if (action === 'inspect' && first) { output(inspectCapability(first, home)); return true; }
      if (action === 'preview' && first && second) {
        if (!nativeHarnesses.includes(second as NativeHarness)) throw new Error(`Supported harnesses: ${nativeHarnesses.join(', ')}.`);
        const scope = flagValue('--scope', 'global') as WiringScope;
        if (!['global', 'project'].includes(scope)) throw new Error('Scope must be global or project.');
        const baseDir = scope === 'project' ? (flagValue('--project', '') || process.cwd()) : (process.env.HOME ?? process.cwd());
        output(previewCapabilityWiring(first, second as NativeHarness, baseDir, home, scope, rest.includes('--allow-declarative-agents')));
        return true;
      }
      if (action === 'import') {
        const kind = first as CapabilityKind;
        const source = second ?? '';
        if (!kind || !source) throw new Error('Usage: harness-buddy capability import <kind> <directory> [--name <name>] [--description <text>] [--native-entrypoints <version-1-json>] [--allow-declarative-agents]');
        const name = flagValue('--name', '');
        const description = flagValue('--description', '');
        const nativeRaw=flagValue('--native-entrypoints','');
        const nativeEntrypoints=nativeRaw?parseNativeEntrypoints(JSON.parse(nativeRaw) as unknown,kind):undefined;
        output(importCapability(kind, source, { ...(name ? { name } : {}), ...(description ? { description } : {}), ...(nativeEntrypoints?{nativeEntrypoints}:{}), allowDeclarativeAgents: rest.includes('--allow-declarative-agents'), home }));
        return true;
      }
      if (action === 'trust' && first) { output(trustCapability(first, home)); return true; }
      if (action === 'approve-activation' && first) {
        const {capability}=inspectCapability(first,home);
        if ((capability.kind==='workflow'||capability.kind==='prompt-command') && !rest.includes('--approve-workflow-execution')) throw new Error('Review the exact package and native workflow execution permissions first: '+impliedPermissionsForKind(capability.kind).join(', ')+'. Explicitly acknowledge with --approve-workflow-execution; this does not execute the workflow.');
        output(approveCapabilityActivation(first, home)); return true;
      }
      if (action === 'approve-sync' && first) { output(approveCapabilitySync(first, home)); return true; }
      if (action === 'wire' && first && second) {
        if (!nativeHarnesses.includes(second as NativeHarness)) throw new Error(`Supported harnesses: ${nativeHarnesses.join(', ')}.`);
        const scope = flagValue('--scope', 'global') as WiringScope;
        if (!['global', 'project'].includes(scope)) throw new Error('Scope must be global or project.');
        const baseDir = scope === 'project' ? (flagValue('--project', '') || process.cwd()) : (process.env.HOME ?? process.cwd());
        output(wireCapability(first, second as NativeHarness, baseDir, home, scope, rest.includes('--allow-declarative-agents')));
        return true;
      }
      if (action === 'restore' && first) {
        const baseDir = flagValue('--project', '') || (process.env.HOME ?? process.cwd());
        output(restoreWiring(first, home, baseDir));
        return true;
      }
      throw new Error('Usage: harness-buddy capability list | resolve <query> [--kind <kind>] | load <id> | import <kind> <directory> | preview <id> <harness> [--scope global|project] | trust <id> | approve-activation <id> | wire <id> <harness> [--scope global|project] | restore <transaction>');
    }
    case 'plugin': {
      const [action, first, second] = rest;
      if (action === 'discover' && first === 'claude') {
        const result = execFileSync('claude', ['plugin', 'list', '--json', '--available'], { encoding: 'utf8' });
        try { output(JSON.parse(result)); } catch { output(result.trim()); }
        return true;
      }
      if (action === 'discover') { output(discoverPlugins(home, process.env.HOME ?? process.cwd())); return true; }
      if (action === 'marketplace' && first === 'list') {
        const result = execFileSync('claude', ['plugin', 'marketplace', 'list', '--json'], { encoding: 'utf8' });
        try { output(JSON.parse(result)); } catch { output(result.trim()); }
        return true;
      }
      if (action === 'status' && first === 'opencode') {
        const selectedScope = flagValue('--scope', '');
        if (selectedScope !== 'global' && selectedScope !== 'project') throw new Error('OpenCode plugin status requires --scope global|project.');
        const project = flagValue('--project', '');
        if (selectedScope === 'global' && project) throw new Error('Use --project only with --scope project.');
        if (selectedScope === 'project' && !project) throw new Error('OpenCode project status requires --project <path>.');
        const baseDir = selectedScope === 'project' ? project : (process.env.HOME ?? process.env.USERPROFILE ?? homedir());
        output(openCodePluginScopedStatus(selectedScope, baseDir, home));
        return true;
      }
      if (['list', 'status'].includes(action ?? '')) { output(pluginStatus(home, process.env.HOME ?? process.cwd())); return true; }
      if (action === 'review' && first) { output(inspectCapability(first, home)); return true; }
      if (action === 'install' && first && second) {
        if (!nativeHarnesses.includes(second as NativeHarness)) throw new Error(`Supported plugin harnesses: ${nativeHarnesses.join(', ')}.`);
        const record = readRegistry(home).capabilities.find(item => item.id === first && item.kind === 'plugin');
        if (!record) throw new Error(`Unknown plugin capability: ${first}`);
        const scope = flagValue('--scope', 'global') as WiringScope;
        const baseDir = scope === 'project' ? (flagValue('--project', '') || process.cwd()) : (process.env.HOME ?? process.cwd());
        output(wireCapability(first, second as NativeHarness, baseDir, home, scope));
        return true;
      }
      if (['enable', 'disable'].includes(action ?? '') && first && second) {
        if (!['claude', 'gemini', 'opencode', 'codex', 'antigravity', 'pi', 'cursor'].includes(second)) throw new Error('Unknown plugin harness.');
        if (second === 'opencode') {
          const selectedScope = flagValue('--scope', '');
          if (selectedScope !== 'global' && selectedScope !== 'project') throw new Error('OpenCode plugin enable/disable requires --scope global|project.');
          if (selectedScope === 'project') throw new Error('Project-scoped OpenCode plugin activation is unavailable; no configuration was changed.');
          if (flagValue('--project', '')) throw new Error('Use --project only with --scope project.');
        }
        output(setPluginEnabled(first, second as NativeHarness, action === 'enable', home, process.env.HOME ?? process.cwd()));
        return true;
      }
      if (action === 'rollback' && first) { output(restoreWiring(first, home)); return true; }
      throw new Error('Usage: harness-buddy plugin discover [claude] | marketplace list | list | status [opencode --scope global|project --project <path>] | review <id> | install <id> <harness> | enable|disable <id> <harness> [--scope global|project] | rollback <transaction>');
    }
    case 'blueprint': {
      const [action] = rest;
      const projectPath = flagValue('--project', '') || process.cwd();
      if (action === 'init') {
        const profile = flagValue('--profile', '') as SecurityPolicyProfile | '';
        output(initProjectBlueprint(projectPath, { ...(profile ? { securityProfile: profile } : {}), home }));
        return true;
      }
      if (action === 'lock') {
        output(generateBlueprintLock(projectPath, home));
        return true;
      }
      if (action === 'preview' || action === 'status') {
        output(previewProjectBlueprint(projectPath, home));
        return true;
      }
      if (action === 'apply') {
        output(applyProjectBlueprint(projectPath, home));
        return true;
      }
      throw new Error('Usage: harness-buddy blueprint init [--profile strict|balanced|fast] | lock | preview | apply [--project <dir>]');
    }
    case 'lint': {
      if (!rest[0]) throw new Error('Usage: harness-buddy lint <skill-directory>');
      const report = lintSkillDirectory(rest[0]);
      output(report);
      if (!report.ok) process.exitCode = 1;
      return true;
    }
    case 'collection': {
      const [action, first] = rest;
      if (action === 'list') { output(listCollections(home)); return true; }
      if ((action === 'create' || action === 'add') && first) {
        const tagsRaw = flagValue('--tags', '');
        const aliasesRaw = flagValue('--aliases', '');
        const items = flagValues('--item');
        const description = flagValue('--description', '');
        output(upsertCollection({
          name: first,
          ...(description ? { description } : {}),
          ...(tagsRaw ? { tags: tagsRaw.split(',').map(s => s.trim()).filter(Boolean) } : {}),
          ...(aliasesRaw ? { aliases: aliasesRaw.split(',').map(s => s.trim()).filter(Boolean) } : {}),
          ...(items.length ? { itemIds: items } : {}),
          home
        }));
        return true;
      }
      if (action === 'remove' && first) {
        output(removeFromCollection(first, flagValues('--item'), home));
        return true;
      }
      if (action === 'search' && first) {
        output(searchSkillsWithCollections(first, {
          projectPath: flagValue('--project', '') || process.cwd(),
          ...(flagValue('--collection', '') ? { collection: flagValue('--collection', '') } : {}),
          ...(flagValue('--tag', '') ? { tag: flagValue('--tag', '') } : {}),
          home
        }));
        return true;
      }
      throw new Error('Usage: harness-buddy collection list | create|add <name> [--tags a,b] [--aliases x,y] [--item <id>] | remove <name> --item <id> | search <query>');
    }
    case 'prefer': {
      const [kind, name, action] = rest;
      if (kind === 'project') {
        const sub = name ?? 'get';
        const projectPath = flagValue('--project', '') || process.cwd();
        if (sub === 'get') { output(getProjectPreferences(projectPath, home)); return true; }
        if (sub === 'set') {
          const skills = flagValues('--skill');
          const collections = flagValues('--collection');
          const tags = flagValues('--tag');
          output(setProjectPreferences({
            projectPath,
            ...(skills.length ? { preferredSkills: skills } : {}),
            ...(collections.length ? { preferredCollections: collections } : {}),
            ...(tags.length ? { preferredTags: tags } : {}),
            home
          }));
          return true;
        }
        throw new Error('Usage: harness-buddy prefer project get|set [--skill <id-or-name>] [--collection <name>] [--tag <tag>] [--project <dir>]');
      }
      if (kind === 'skill' && name && ['--add', '--remove'].includes(action ?? '')) {
        setPreferredSkill(name, action === '--add', home);
        output({ preferredSkill: name, preferred: action === '--add' });
        return true;
      }
      if (kind === 'pack' && name && action === '--remove') {
        removePreferredPack(name, home);
        output({ preferredPack: name, removed: true });
        return true;
      }
      if (kind === 'pack' && name && action === '--add') {
        const ids = rest.slice(3).filter(value => !value.startsWith('--'));
        setPreferredPack(name, ids, home);
        output({ preferredPack: name, skills: ids });
        return true;
      }
      throw new Error('Usage: harness-buddy prefer project get|set [...] | prefer skill <id> --add|--remove | prefer pack <name> --add <trusted-id>... | prefer pack <name> --remove');
    }
    case 'completion': {
      const shell = (rest[0] ?? 'bash') as ShellKind;
      if (!['bash', 'zsh', 'fish'].includes(shell)) throw new Error('Usage: harness-buddy completion bash|zsh|fish');
      console.log(generateShellCompletion(shell));
      return true;
    }
    default:
      return false;
  }
}
