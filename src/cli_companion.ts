import { exportCloudHandoff, restoreCloudHandoff } from './cloud_handoff.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { generateAbBenchmarkReport, initAbBenchmarkSuite, listAbBenchmarkSuites, recordAbTrialResult, type BenchmarkArmLabel } from './benchmark_ab.js';
import { installGitPreCommitHook, runCiGovernanceGate } from './ci_gate.js';
import { applyCompanionSync, companionStatus, getCompanionProfile, previewCompanionSync, promptBudgetReport, reconcileNativeDrift, rollbackCompanionSync, setCompanionProfile } from './companion.js';
import { addContext, buildCrossHarnessHandoff, deleteContext, listContext, searchContext, setContextEnabled, type ContextKind, type ContextScope } from './context.js';
import { buildSessionReplay } from './flight_recorder.js';
import { addMilestone, checkGoalAndVerificationGate, createGoal, getLatestCheckpoint, listCheckpoints, listGoals, listVerifications, recordVerificationResult, runVerificationCheck, saveCheckpoint, updateGoal, updateMilestone, type GoalStatus, type MilestoneStatus } from './goals.js';
import { approveLspServer, detectProjectLsp, listLspServers, queryLspServer, registerLspPreset, registerLspServer, removeLspServer, type LspOperation } from './lsp.js';
import { approveProxyServer, callProxyTool, discoverProxyTools, listProxyServerMetadata, listProxyServers, registerProxyServer, removeProxyServer } from './mcp_proxy.js';
import { approveMemory, deleteMemory, listMemories, listMemoryConsent, proposeMemory, pruneExpiredMemories, rejectMemory, searchMemories, setMemoryConsent, setMemoryEnabled, type MemoryScope } from './memory.js';
import { generatePendingMemoryProposals } from './memory_digest.js';
import { onboardProject } from './onboard.js';
import { listPackCatalogs, registerSignedPackCatalog, removePackCatalog, searchPackCatalogs } from './pack_catalog.js';
import { approveInstalledPack, installOnlinePack, listInstalledPacks, previewOnlinePack } from './packs.js';
import { checkNativeDrift, type SecurityPolicyProfile } from './security_guard.js';
import { signDirectory, verifyDirectorySignature } from './signatures.js';
import { exportEncryptedStateBundle, importEncryptedStateBundle, inspectEncryptedStateBundle } from './state_sync.js';
import { addTask, checkTaskCompletionGate, deleteTask, listTasks, setTaskGatePolicy, updateTask, type TaskPriority, type TaskStatus } from './tasks.js';
import { buildTelemetrySummary } from './telemetry.js';
import { approveTool, listTools, registerTool, removeTool, runApprovedTool } from './tool_runner.js';
import { runInteractiveTui, type TuiTab } from './tui.js';
import { runUiQaCheck } from './ui_qa.js';
import { hybridSearchSkills, indexSkillVectors, vectorIndexStatus, type VectorProvider } from './vector_search.js';
import { startControlCenterServer } from './web_ui.js';
import { addRepoToWorkspace, buildWorkspaceHandoff, createWorkspaceGroup, deleteWorkspaceGroup, listWorkspaceGroups, removeRepoFromWorkspace } from './workspaces.js';
import type { NativeHarness, WiringScope } from './capabilities.js';

export type CliCommandContext = {
  command: string;
  rest: string[];
  home: string;
  json: boolean;
  flagValue: (name: string, fallback: string) => string;
  flagValues: (name: string) => string[];
  taskText: (values: string[], valueFlags?: string[], booleanFlags?: string[]) => string;
  output: (value: unknown) => void;
};

const lspOperations: LspOperation[] = [
  'symbols',
  'workspace_symbols',
  'hover',
  'definition',
  'references',
  'diagnostics',
  'code_actions',
  'prepare_rename'
];

/**
 * Handles Companion runtime, state, LSP, proxy, tool, goal, telemetry, and UI CLI commands.
 * Returns true if the command was handled, false to fall through to core CLI dispatch.
 */
export async function handleCompanionCliCommand(ctx: CliCommandContext): Promise<boolean> {
  const { command, rest, home, flagValue, flagValues, taskText, output } = ctx;

  switch (command) {
    case 'memory': {
      const [action, first] = rest;
      if (action === 'consent') {
        if (first === 'list') { output(listMemoryConsent(home)); return true; }
        if (first === 'set') {
          const scopeArg = flagValue('--scope', 'user');
          if (!['user', 'project', 'profile'].includes(scopeArg)) throw new Error('Memory scope must be user, project, or profile.');
          const optIn = rest.includes('--opt-in') ? true : rest.includes('--opt-out') ? false : undefined;
          if (optIn === undefined) throw new Error('Specify --opt-in or --opt-out.');
          const rawHarnesses = flagValue('--harnesses', '');
          const allowedHarnesses = rawHarnesses ? rawHarnesses.split(',').map(s => s.trim()).filter(Boolean) : [];
          output(setMemoryConsent({ scope: scopeArg as MemoryScope, ...(scopeArg === 'project' ? { projectPath: flagValue('--project', '') } : {}), ...(scopeArg === 'profile' ? { profileName: flagValue('--profile', '') } : {}), optIn, allowedHarnesses, home }));
          return true;
        }
        throw new Error('Usage: harness-buddy memory consent list | set --scope user|project|profile [--project <path>] [--profile <name>] --opt-in|--opt-out [--harnesses h1,h2]');
      }
      if (action === 'enable' && first) { output(setMemoryEnabled(first, true, home)); return true; }
      if (action === 'disable' && first) { output(setMemoryEnabled(first, false, home)); return true; }
      if (action === 'prune') { output(pruneExpiredMemories(home)); return true; }
      const scopeArg = flagValue('--scope', 'user');
      if (!['user', 'project', 'profile'].includes(scopeArg)) throw new Error('Memory scope must be user, project, or profile.');
      const scope = scopeArg as MemoryScope;
      const projectPath = flagValue('--project', '');
      const profileName = flagValue('--profile', '');
      const options = { scope, ...(scope === 'project' ? { projectPath } : {}), ...(scope === 'profile' ? { profileName } : {}), home };
      if (action === 'list' || action === 'proposals') { output(listMemories({ ...options, pending: action === 'proposals', includeDisabled: rest.includes('--include-disabled'), includeExpired: rest.includes('--include-expired') })); return true; }
      if (action === 'search') {
        const harness = flagValue('--harness', '');
        output(searchMemories(taskText(rest.slice(1), ['--scope', '--project', '--profile', '--harness'], ['--require-consent']), { ...options, ...(harness ? { harness } : {}), ...(rest.includes('--require-consent') ? { requireConsent: true } : {}) }));
        return true;
      }
      if (action === 'approve' && first) { output(approveMemory(first, home)); return true; }
      if (action === 'reject' && first) { output({ rejected: rejectMemory(first, home) }); return true; }
      if (action === 'delete' && first) { output({ deleted: deleteMemory(first, home) }); return true; }
      if (action === 'propose') {
        const body = flagValue('--body', '');
        const provenance = flagValue('--provenance', 'cli');
        const expiresAt = flagValue('--expires-at', '');
        const title = taskText(rest.slice(1), ['--body', '--scope', '--project', '--profile', '--provenance', '--expires-at']);
        output({ id: proposeMemory({ scope, title, body, ...(scope === 'project' ? { projectPath } : {}), ...(scope === 'profile' ? { profileName } : {}), provenance, ...(expiresAt ? { expiresAt } : {}), home }), status: 'pending' });
        return true;
      }
      throw new Error('Usage: harness-buddy memory list|proposals [--scope user|project|profile] [--project path] [--profile name] | search <query> | propose <title> --body <summary> | approve|reject|enable|disable|delete <id> | prune | consent list|set');
    }
    case 'task': {
      const [action, first] = rest;
      const projectPath = flagValue('--project', '') || process.cwd();
      if (action === 'list') {
        const statusArg = flagValue('--status', '');
        output(listTasks({ projectPath, ...(statusArg ? { status: statusArg as TaskStatus } : {}), home }));
        return true;
      }
      if (action === 'add') {
        const title = taskText(rest.slice(1), ['--project', '--status', '--priority', '--acceptance', '--harness'], ['--optional']);
        const status = flagValue('--status', 'pending') as TaskStatus;
        const priority = flagValue('--priority', 'normal') as TaskPriority;
        const acceptanceCheck = flagValue('--acceptance', '');
        const sourceHarness = flagValue('--harness', 'cli');
        output(addTask({ projectPath, title, status, priority, required: !rest.includes('--optional'), sourceHarness, ...(acceptanceCheck ? { acceptanceCheck } : {}), home }));
        return true;
      }
      if (action === 'update' && first) {
        const status = flagValue('--status', '');
        const priority = flagValue('--priority', '');
        const acceptanceCheck = flagValue('--acceptance', '');
        output(updateTask({ id: first, ...(status ? { status: status as TaskStatus } : {}), ...(priority ? { priority: priority as TaskPriority } : {}), ...(acceptanceCheck ? { acceptanceCheck } : {}), home }));
        return true;
      }
      if (['done', 'block', 'skip'].includes(action ?? '') && first) {
        const mapped: Record<string, TaskStatus> = { done: 'done', block: 'blocked', skip: 'skipped' };
        output(updateTask({ id: first, status: mapped[action!]!, home }));
        return true;
      }
      if (action === 'delete' && first) { output({ deleted: deleteTask(first, home) }); return true; }
      if (action === 'gate') {
        const enforce = flagValue('--enforce', '');
        if (enforce === 'on' || enforce === 'off') {
          output(setTaskGatePolicy(projectPath, enforce === 'on', home));
          return true;
        }
        output(checkTaskCompletionGate(projectPath, home));
        return true;
      }
      throw new Error('Usage: harness-buddy task list|add <title>|update <id> --status <s...>|done|block|skip|delete <id>|gate [--enforce on|off] [--project <dir>]');
    }
    case 'context': {
      const [action, first] = rest;
      const projectPath = flagValue('--project', '') || process.cwd();
      if (action === 'handoff') { output(buildCrossHarnessHandoff(projectPath, home)); return true; }
      if (action === 'add') {
        const scope = flagValue('--scope', 'project') as ContextScope;
        const kind = flagValue('--kind', 'convention') as ContextKind;
        const body = flagValue('--body', '');
        const title = taskText(rest.slice(1), ['--scope', '--project', '--kind', '--body', '--harness'], ['--pin']);
        output(addContext({ scope, ...(scope === 'project' ? { projectPath } : {}), kind, title, body, pinned: rest.includes('--pin'), sourceHarness: flagValue('--harness', 'cli'), home }));
        return true;
      }
      if (action === 'list') {
        const scopeArg = flagValue('--scope', '');
        const kindArg = flagValue('--kind', '');
        output(listContext({ ...(scopeArg ? { scope: scopeArg as ContextScope } : {}), projectPath, ...(kindArg ? { kind: kindArg as ContextKind } : {}), includeDisabled: rest.includes('--include-disabled'), home }));
        return true;
      }
      if (action === 'search') {
        const scopeArg = flagValue('--scope', '');
        const kindArg = flagValue('--kind', '');
        const query = taskText(rest.slice(1), ['--scope', '--project', '--kind']);
        output(searchContext(query, { ...(scopeArg ? { scope: scopeArg as ContextScope } : {}), projectPath, ...(kindArg ? { kind: kindArg as ContextKind } : {}), home }));
        return true;
      }
      if (action === 'enable' && first) { output(setContextEnabled(first, true, home)); return true; }
      if (action === 'disable' && first) { output(setContextEnabled(first, false, home)); return true; }
      if (action === 'delete' && first) { output({ deleted: deleteContext(first, home) }); return true; }
      throw new Error('Usage: harness-buddy context add <title> --body <text> [--scope global|project] [--kind architecture|convention|goal|doc-ref|handoff|constraint] [--pin] | list | search <query> | handoff | enable|disable|delete <id>');
    }
    case 'pack': {
      const [action, source] = rest;
      const allowAgents = rest.includes('--allow-declarative-agents');
      if (action === 'list') { output(listInstalledPacks(home)); return true; }
      if (action === 'preview' && source) { output(await previewOnlinePack(source, { allowDeclarativeAgents: allowAgents, home })); return true; }
      if (action === 'sign' && source) {
        const keyFile = flagValue('--key', '');
        const keyId = flagValue('--key-id', '');
        const publisher = flagValue('--publisher', '') || undefined;
        if (!keyFile || !keyId) throw new Error('Usage: harness-buddy pack sign <dir> --key <private.pem> --key-id <id> [--publisher <name>]');
        output(signDirectory({ directory: source, privateKeyPem: readFileSync(resolve(keyFile), 'utf8'), keyId, ...(publisher ? { publisher } : {}) }));
        return true;
      }
      if (action === 'verify' && source) {
        output(verifyDirectorySignature(source, home));
        return true;
      }
      if (action === 'catalog') {
        const subAction = rest[1];
        const arg = rest[2];
        if (subAction === 'list' || !subAction) { output({ catalogs: listPackCatalogs(home) }); return true; }
        if (subAction === 'add' && arg) { output(registerSignedPackCatalog(arg, home)); return true; }
        if (subAction === 'remove' && arg) { output({ catalogId: arg, removed: removePackCatalog(arg, home) }); return true; }
        throw new Error('Usage: harness-buddy pack catalog list|add <signed-catalog.json>|remove <catalog-id>');
      }
      if (action === 'search') {
        const query = rest.slice(1).filter((a, i, arr) => !a.startsWith('--') && arr[i - 1] !== '--tag' && arr[i - 1] !== '--kind').join(' ');
        const tag = flagValue('--tag', '') || undefined;
        const kind = flagValue('--kind', '') || undefined;
        output({ results: searchPackCatalogs(query, { ...(tag ? { tag } : {}), ...(kind ? { kind } : {}), home }) });
        return true;
      }
      if (action === 'install' && source) {
        const expectedDigest = flagValue('--expected-digest', '');
        output(await installOnlinePack(source, { home, ...(expectedDigest ? { expectedDigest } : {}), allowDeclarativeAgents: allowAgents }));
        return true;
      }
      if (action === 'approve' && source) {
        const expectedDigest = flagValue('--digest', '');
        if (!expectedDigest) throw new Error('Approving an installed pack requires --digest <pack-sha256>.');
        output(approveInstalledPack(source, { expectedDigest, approveActivation: rest.includes('--activation'), home }));
        return true;
      }
      throw new Error('Usage: harness-buddy pack preview <url|github:o/r|npm:pkg@ver|path> [--allow-declarative-agents] | install <source> [--expected-digest <sha256>] [--allow-declarative-agents] | approve <pack-id> --digest <sha256> [--activation] | list');
    }
    case 'companion': {
      const [action, sub] = rest;
      if (action === 'status') {
        const projectPath = flagValue('--project', '') || process.cwd();
        output(companionStatus({ projectPath, home }));
        return true;
      }
      if (action === 'doctor') {
        const authority={projectRoot:resolve(flagValue('--project','')||process.cwd())};
        if (rest.includes('--plan') || rest.includes('--fix')) {
          output(reconcileNativeDrift({ apply: rest.includes('--fix'), home, authority }));
          return true;
        }
        output(checkNativeDrift(home,authority));
        return true;
      }
      if (action === 'budget') {
        const projectPath = flagValue('--project', '') || process.cwd();
        const budgetRaw = flagValue('--budget', '');
        const budgetTokens = budgetRaw ? Number(budgetRaw) : undefined;
        output(promptBudgetReport({ projectPath, ...(budgetTokens && Number.isFinite(budgetTokens) ? { budgetTokens } : {}), home }));
        return true;
      }
      if (action === 'telemetry') {
        output(buildTelemetrySummary({ projectPath: flagValue('--project', '') || process.cwd(), home }));
        return true;
      }
      if (action === 'onboard') {
        const projectPath = flagValue('--project', '') || process.cwd();
        const profile = flagValue('--profile', '') as SecurityPolicyProfile | '';
        output(onboardProject({ projectPath, apply: rest.includes('--apply'), ...(profile ? { securityProfile: profile } : {}), home }));
        return true;
      }
      if (action === 'replay') {
        const projectPath = flagValue('--project', '') || process.cwd();
        const sessionId = flagValue('--session', '') || undefined;
        const limitRaw = flagValue('--limit', '');
        output(buildSessionReplay({ projectPath, ...(sessionId ? { sessionId } : {}), ...(limitRaw ? { limit: Number(limitRaw) } : {}), home }));
        return true;
      }
      if (action === 'vectors') {
        const provider = (flagValue('--provider', 'local-ngrams') as VectorProvider);
        const endpoint = flagValue('--endpoint', '') || undefined;
        const model = flagValue('--model', '') || undefined;
        if (sub === 'status' || !sub) { output(vectorIndexStatus(home)); return true; }
        if (sub === 'index') { output(await indexSkillVectors({ provider, ...(endpoint ? { endpoint } : {}), ...(model ? { model } : {}), home })); return true; }
        if (sub === 'search') {
          const query = rest.slice(2).filter(a => !a.startsWith('--')).join(' ');
          if (!query) throw new Error('Usage: harness-buddy companion vectors search <query> [--provider local-ngrams|ollama]');
          output(await hybridSearchSkills(query, { provider, ...(endpoint ? { endpoint } : {}), ...(model ? { model } : {}), home }));
          return true;
        }
        throw new Error('Usage: harness-buddy companion vectors status|index|search <query> [--provider local-ngrams|ollama]');
      }
      if (action === 'workspace') {
        const wsName = rest[2] ?? '';
        const wsArg = rest[3] ?? '';
        if (sub === 'list' || !sub) { output({ workspaces: listWorkspaceGroups(home) }); return true; }
        if (sub === 'create' && wsName) {
          const desc = flagValue('--description', '');
          const repos = flagValues('--repo').map(p => ({ path: p }));
          output(createWorkspaceGroup({ name: wsName, ...(desc ? { description: desc } : {}), repos, home }));
          return true;
        }
        if (sub === 'add' && wsName && wsArg) { output(addRepoToWorkspace(wsName, wsArg, flagValue('--label', '') || undefined, home)); return true; }
        if (sub === 'remove' && wsName && wsArg) { output(removeRepoFromWorkspace(wsName, wsArg, home)); return true; }
        if (sub === 'delete' && wsName) { output({ name: wsName, deleted: deleteWorkspaceGroup(wsName, home) }); return true; }
        if (sub === 'handoff') { output(buildWorkspaceHandoff(wsName || process.cwd(), home)); return true; }
        throw new Error('Usage: harness-buddy companion workspace list|create <name> [--repo <dir>]|add <name> <dir>|remove <name> <dir|label>|delete <name>|handoff [name|dir]');
      }
      if (action === 'benchmark') {
        if (sub === 'list' || !sub) { output({ suites: listAbBenchmarkSuites(home) }); return true; }
        if (sub === 'init') {
          const name = flagValue('--name', '');
          const model = flagValue('--model', '');
          const tasks = flagValues('--task');
          if (!name || !model || !tasks.length) throw new Error('Usage: harness-buddy companion benchmark init --name <name> --model <model> --task "<title>" [--task ...]');
          output(initAbBenchmarkSuite({ name, model, tasks, home }));
          return true;
        }
        if (sub === 'record') {
          const suiteId = flagValue('--suite', '');
          const trialId = flagValue('--trial', '');
          const arm = flagValue('--arm', '') as BenchmarkArmLabel;
          if (!suiteId || !trialId || !arm) throw new Error('Usage: harness-buddy companion benchmark record --suite <id> --trial <id> --arm A|B --duration-ms <n> --input-tokens <n> --output-tokens <n> --passed|--failed [--score <n>]');
          const scoreRaw = flagValue('--score', '');
          output(recordAbTrialResult({
            suiteId, trialId, arm,
            durationMs: Number(flagValue('--duration-ms', '0')),
            inputTokens: Number(flagValue('--input-tokens', '0')),
            outputTokens: Number(flagValue('--output-tokens', '0')),
            testsPassed: !rest.includes('--failed'),
            guardrailBlocks: Number(flagValue('--guardrail-blocks', '0')),
            ...(scoreRaw ? { reviewerScore: Number(scoreRaw) } : {}),
            home
          }));
          return true;
        }
        if (sub === 'report' && rest[2]) {
          output(generateAbBenchmarkReport(rest[2], { unblind: rest.includes('--unblind'), home }));
          return true;
        }
        throw new Error('Usage: harness-buddy companion benchmark list|init|record|report <suite-id> [--unblind]');
      }
      if (action === 'profile') {
        const scope = flagValue('--scope', 'global') as WiringScope;
        if (!['global', 'project'].includes(scope)) throw new Error('Scope must be global or project.');
        const projectPath = scope === 'project' ? (flagValue('--project', '') || process.cwd()) : undefined;
        if (sub === 'get' || !sub) { output(getCompanionProfile({ scope, ...(projectPath ? { projectPath } : {}), home })); return true; }
        if (sub === 'set') {
          const rawHarnesses = flagValue('--harnesses', '');
          const harnesses = rawHarnesses ? rawHarnesses.split(',').map(h => h.trim()).filter(Boolean) as NativeHarness[] : undefined;
          const addIds = flagValues('--add');
          const removeIds = flagValues('--remove');
          output(setCompanionProfile({ scope, ...(projectPath ? { projectPath } : {}), ...(harnesses?.length ? { harnesses } : {}), ...(addIds.length ? { addIds } : {}), ...(removeIds.length ? { removeIds } : {}), ...(rest.includes('--allow-declarative-agents') ? { allowDeclarativeAgents: true } : {}), home }));
          return true;
        }
        throw new Error('Usage: harness-buddy companion profile get|set --scope global|project [--project <dir>] [--harnesses a,b] [--add <id>] [--remove <id>] [--allow-declarative-agents]');
      }
      if (action === 'sync') {
        if (rest.includes('--apply')) {
          const planId = flagValue('--plan-id', '');
          if (!planId) throw new Error('Applying Companion sync requires --plan-id <id> from --dry-run.');
          output(applyCompanionSync(planId, { home }));
          return true;
        }
        if (!rest.includes('--dry-run')) throw new Error('Usage: harness-buddy companion sync --scope global|project [--project <dir>] [--harnesses a,b] [--allow-declarative-agents] --dry-run | --apply --plan-id <id>');
        const scope = flagValue('--scope', 'global') as WiringScope;
        if (!['global', 'project'].includes(scope)) throw new Error('Scope must be global or project.');
        const projectPath = scope === 'project' ? (flagValue('--project', '') || process.cwd()) : undefined;
        const rawHarnesses = flagValue('--harnesses', '');
        const harnesses = rawHarnesses ? rawHarnesses.split(',').map(h => h.trim()).filter(Boolean) as NativeHarness[] : undefined;
        output(previewCompanionSync({ scope, ...(projectPath ? { projectPath } : {}), ...(harnesses?.length ? { harnesses } : {}), ...(rest.includes('--allow-declarative-agents') ? { allowDeclarativeAgents: true } : {}), home }));
        return true;
      }
      if (action === 'ci-gate') {
        const projectPath = flagValue('--project', '') || process.cwd();
        if (sub === 'install-hook') {
          output(installGitPreCommitHook(projectPath, { strictLock: rest.includes('--strict-lock'), dryRun: rest.includes('--dry-run') }));
          return true;
        }
        const lintDir = flagValue('--lint-dir', '') || undefined;
        const report = runCiGovernanceGate({
          projectPath,
          strictLock: rest.includes('--strict-lock'),
          requireSignature: rest.includes('--require-signature'),
          checkDrift: rest.includes('--check-drift'),
          checkGoals: rest.includes('--check-goals'),
          includeTests: rest.includes('--include-tests'),
          ...(lintDir ? { lintDir } : {}),
          home
        });
        output(report);
        if (!report.passed) process.exitCode = 1;
        return true;
      }
      if (action === 'digest') {
        const projectPath = flagValue('--project', '') || process.cwd();
        const maxRaw = flagValue('--max', '');
        output(generatePendingMemoryProposals({ projectPath, apply: rest.includes('--apply'), ...(maxRaw ? { maxProposals: Number(maxRaw) } : {}), home }));
        return true;
      }
      if (action === 'rollback' && sub) {
        output(rollbackCompanionSync(sub, { home }));
        return true;
      }
      throw new Error('Usage: harness-buddy companion status | doctor | budget [--budget <tokens>] | telemetry | onboard | replay | vectors | workspace | benchmark | ci-gate | digest | profile get|set ... | sync --scope global|project --dry-run|--apply --plan-id <id> | rollback <tx-id>');
    }
    case 'lsp': {
      const [action, first] = rest;
      if (action === 'detect') {
        output(detectProjectLsp(flagValue('--project', '') || process.cwd(), home));
        return true;
      }
      if (action === 'list') {
        output(listLspServers(home));
        return true;
      }
      if (action === 'register-preset' && first) {
        output(registerLspPreset(first, home));
        return true;
      }
      if (action === 'register' && first) {
        const cmd = flagValue('--command', '');
        const extRaw = flagValue('--extensions', '');
        if (!cmd || !extRaw) throw new Error('Usage: harness-buddy lsp register <name> --command <bin> --extensions .ts,.js [--args a,b]');
        const argsRaw = flagValue('--args', '');
        const serverArgs = argsRaw ? argsRaw.split(',').map(s => s.trim()).filter(Boolean) : [];
        const extensions = extRaw.split(',').map(s => s.trim()).filter(Boolean);
        output(registerLspServer({ name: first, command: cmd, args: serverArgs, extensions, home }));
        return true;
      }
      if (action === 'approve' && first) {
        const digest = flagValue('--digest', '');
        output(approveLspServer(first, digest || undefined, home));
        return true;
      }
      if (action === 'remove' && first) {
        output({ removed: removeLspServer(first, home) });
        return true;
      }
      if (action === 'query') {
        const op = flagValue('--op', 'symbols') as LspOperation;
        if (!lspOperations.includes(op)) {
          throw new Error(`LSP --op must be ${lspOperations.join(', ')}.`);
        }
        const fileArg = first && !first.startsWith('--') ? first : '';
        if (op !== 'workspace_symbols' && !fileArg) throw new Error('LSP query requires a target <file> unless --op workspace_symbols.');
        const serverName = flagValue('--server', '');
        const projectPath = flagValue('--project', '') || process.cwd();
        const queryStr = flagValue('--query', '');
        const lineRaw = flagValue('--line', '');
        const charRaw = flagValue('--char', '');
        output(await queryLspServer({
          projectPath,
          ...(fileArg ? { filePath: fileArg } : {}),
          ...(queryStr ? { query: queryStr } : {}),
          operation: op,
          ...(serverName ? { serverName } : {}),
          ...(lineRaw !== '' ? { line: Number(lineRaw) } : {}),
          ...(charRaw !== '' ? { character: Number(charRaw) } : {}),
          home
        }));
        return true;
      }
      throw new Error(`Usage: harness-buddy lsp detect | list | register-preset <preset> | register <name> --command <bin> --extensions <.ext> | approve <name> [--digest <sha>] | remove <name> | query [file] --op ${lspOperations.join('|')}`);
    }
    case 'proxy': {
      const [action, first, second] = rest;
      if (action === 'list') { output(listProxyServers(home)); return true; }
      if(action==='inventory'){output(listProxyServerMetadata(home));return true;}
      if (action === 'register' && first) {
        const cmd = flagValue('--command', '');
        const url = flagValue('--url', '');
        const argsRaw = flagValue('--args', '');
        const allowRaw = flagValue('--allow-tools', '');
        const description = flagValue('--description', '');
        const recipePath=flagValue('--recipe','');
        if(recipePath){
          const text=readFileSync(recipePath,'utf8');if(Buffer.byteLength(text)>65536)throw new Error('MCP recipe exceeds limit.');
          const spec=JSON.parse(text);if(!spec||typeof spec!=='object'||Array.isArray(spec)||Object.keys(spec).some(key=>!['command','args','url','env','headers','allowedTools','toolPolicies','description'].includes(key)))throw new Error('Unsupported MCP recipe field.');
          output(registerProxyServer({...spec,name:first,home}));return true;
        }
        const reads=flagValue('--read-only-tools','').split(',').map(x=>x.trim()).filter(Boolean);
        const mutations=flagValue('--mutating-tools','').split(',').map(x=>x.trim()).filter(Boolean);
        const toolPolicies=Object.fromEntries([...reads.map(t=>[t,{mode:'read-only' as const}]),...mutations.map(t=>[t,{mode:'mutating' as const}])]);
        if(reads.some(t=>mutations.includes(t)))throw new Error('MCP tool has conflicting modes.');
        output(registerProxyServer({
          name: first,
          ...(cmd ? { command: cmd, args: argsRaw ? argsRaw.split(',').map(s => s.trim()).filter(Boolean) : [] } : {}),
          ...(url ? { url } : {}),
          ...(allowRaw ? { allowedTools: allowRaw.split(',').map(s => s.trim()).filter(Boolean) } : reads.length||mutations.length?{allowedTools:[...reads,...mutations]}:{}),
          ...(reads.length||mutations.length?{toolPolicies}:{}),
          ...(description ? { description } : {}),
          home
        }));
        return true;
      }
      if (action === 'approve' && first) {
        output(approveProxyServer(first, flagValue('--digest', '') || undefined, home));
        return true;
      }
      if (action === 'remove' && first) {
        output({ removed: removeProxyServer(first, home) });
        return true;
      }
      if (action === 'discover') {
        const query = first && !first.startsWith('--') ? first : flagValue('--query', '');
        const serverName = flagValue('--server', '');
        output(await discoverProxyTools({
          ...(query ? { query } : {}),
          ...(serverName ? { serverName } : {}),
          ...(rest.includes('--refresh') ? { refresh: true } : {}),
          home
        }));
        return true;
      }
      if (action === 'call' && first && second) {
        const argsJson = flagValue('--args-json', '{}');
        const parsed = JSON.parse(argsJson) as Record<string, unknown>;
        output(await callProxyTool({ serverName: first, toolName: second, arguments: parsed, harness: 'cli', ...(flagValue('--confirm-mutation-digest','')?{mutationDigest:flagValue('--confirm-mutation-digest','')}:{}), home }));
        return true;
      }
      throw new Error('Usage: harness-buddy proxy list | inventory | register <name> (--recipe <json-file> | --command <bin> [--args a,b] | --url <https-or-loopback>) [--read-only-tools t1,t2] [--mutating-tools t3] | approve <name> --digest <sha> | remove <name> | discover [query] [--server <name>] | call <server> <tool> [--args-json <json>] [--confirm-mutation-digest <sha>]');
    }
    case 'tool': {
      const [action, first] = rest;
      if (action === 'list') { output(listTools(home)); return true; }
      if (action === 'register' && first) {
        const cmd = flagValue('--command', '');
        if (!cmd) throw new Error('Usage: harness-buddy tool register <name> --command <bin> [--base-args a,b] [--allow-arg <regex>] [--allow-files] [--max-args N] [--description <text>]');
        const baseRaw = flagValue('--base-args', '');
        const baseArgs = baseRaw ? baseRaw.split(',').map(s => s.trim()).filter(Boolean) : [];
        const allowedArgPatterns = flagValues('--allow-arg');
        const maxRaw = flagValue('--max-args', '');
        const description = flagValue('--description', '');
        output(registerTool({
          name: first,
          command: cmd,
          baseArgs,
          allowedArgPatterns,
          ...(maxRaw !== '' ? { maxExtraArgs: Number(maxRaw) } : {}),
          allowFileArgs: rest.includes('--allow-files'),
          ...(description ? { description } : {}),
          home
        }));
        return true;
      }
      if (action === 'approve' && first) {
        output(approveTool(first, flagValue('--digest', '') || undefined, home));
        return true;
      }
      if (action === 'remove' && first) {
        output({ removed: removeTool(first, home) });
        return true;
      }
      if (action === 'run' && first) {
        const sepIdx = rest.indexOf('--');
        const extraArgs = sepIdx >= 0 ? rest.slice(sepIdx + 1) : [];
        const projectPath = flagValue('--project', '') || process.cwd();
        const res = runApprovedTool({ name: first, args: extraArgs, projectPath, harness: 'cli', home });
        output(res);
        if (!res.ok) process.exitCode = 1;
        return true;
      }
      throw new Error('Usage: harness-buddy tool list | register <name> --command <bin> [--base-args a,b] [--allow-arg <regex>] [--allow-files] | approve <name> --digest <sha> | remove <name> | run <name> [--project <dir>] [-- extra args...]');
    }
    case 'goal': {
      const [action, first, second] = rest;
      const projectPath = flagValue('--project', '') || process.cwd();
      if (action === 'add' && first) {
        const description = flagValue('--description', '');
        const checksRaw = flagValue('--checks', '');
        const skillsRaw = flagValue('--skills', '');
        output(createGoal({
          projectPath,
          title: first,
          ...(description ? { description } : {}),
          ...(checksRaw ? { requiredChecks: checksRaw.split(',').map(s => s.trim()).filter(Boolean) } : {}),
          ...(skillsRaw ? { requiredSkills: skillsRaw.split(',').map(s => s.trim()).filter(Boolean) } : {}),
          enforceGate: !rest.includes('--no-gate'),
          home
        }));
        return true;
      }
      if (action === 'list') {
        const status = flagValue('--status', '') as GoalStatus | '';
        output(listGoals({ projectPath, ...(status ? { status } : {}), home }));
        return true;
      }
      if (action === 'update' && first) {
        const status = flagValue('--status', '') as GoalStatus | '';
        const title = flagValue('--title', '');
        output(updateGoal(first, {
          ...(status ? { status } : {}),
          ...(title ? { title } : {}),
          ...(rest.includes('--no-gate') ? { enforceGate: false } : rest.includes('--enforce-gate') ? { enforceGate: true } : {})
        }, home));
        return true;
      }
      if (action === 'milestone') {
        if (first === 'add' && second && rest[3]) {
          const criteria = flagValue('--criteria', '');
          output(addMilestone({
            goalId: second,
            title: rest[3],
            required: !rest.includes('--optional'),
            ...(criteria ? { acceptanceCriteria: criteria } : {}),
            home
          }));
          return true;
        }
        if (first === 'update' && second) {
          const status = flagValue('--status', '') as MilestoneStatus | '';
          const evidenceSha = flagValue('--sha', '');
          output(updateMilestone(second, { ...(status ? { status } : {}), ...(evidenceSha ? { evidenceSha } : {}) }, home));
          return true;
        }
        throw new Error('Usage: harness-buddy goal milestone add <goal-id> <title> [--optional] [--criteria <text>] | goal milestone update <ms-id> --status pending|in_progress|done|skipped [--sha <sha>]');
      }
      if (action === 'verify' && first) {
        const cmd = flagValue('--command', '');
        if (!cmd || (!rest.includes('--passed') && !rest.includes('--failed'))) {
          throw new Error('Usage: harness-buddy goal verify <check-name> --command <cmd> --passed|--failed [--summary <text>] [--project <dir>]');
        }
        const summary = flagValue('--summary', '');
        output(recordVerificationResult({
          projectPath,
          checkName: first,
          command: cmd,
          passed: rest.includes('--passed'),
          ...(summary ? { summary } : {}),
          home
        }));
        return true;
      }
      if (action === 'run' && first) {
        const sep = rest.indexOf('--');
        const argv = sep >= 0 ? rest.slice(sep + 1) : [];
        if (!argv.length) throw new Error('Usage: harness-buddy goal run <check-name> [--timeout <seconds>] -- <command> [args...]');
        const timeoutRaw = flagValue('--timeout', '');
        const result = runVerificationCheck({ projectPath, checkName: first, argv, ...(timeoutRaw ? { timeoutMs: Number(timeoutRaw) * 1000 } : {}), home });
        output(result);
        if (!result.passed) process.exitCode = 1;
        return true;
      }
      if (action === 'ui-check' && first) {
        const checkName = flagValue('--check', '');
        const maxDiffRaw = flagValue('--max-diff-pct', '');
        const report = await runUiQaCheck({
          url: first,
          projectPath,
          ...(checkName ? { checkName } : {}),
          requireBrowser: rest.includes('--require-browser'),
          requireVisual: rest.includes('--require-visual'),
          updateBaselines: rest.includes('--update-baselines'),
          ...(maxDiffRaw ? { maxDiffPct: Number(maxDiffRaw) } : {}),
          home
        });
        output(report);
        if (!report.passed) process.exitCode = 1;
        return true;
      }
      if (action === 'verifications') {
        output(listVerifications({ projectPath, home }));
        return true;
      }
      if (action === 'gate') {
        output(checkGoalAndVerificationGate(projectPath, home));
        return true;
      }
      throw new Error('Usage: harness-buddy goal add <title> [--checks a,b] | list | update <id> --status ... | milestone add|update ... | verify <name> --command <cmd> --passed|--failed | verifications | gate');
    }
    case 'cloud-handoff': {
      const [action] = rest;
      const base = { project: flagValue('--name', ''), projectPath: flagValue('--project', ''), home };
      const file = flagValue(action === 'export' ? '--out' : '--in', '');
      if (!file || !['export', 'restore'].includes(action ?? ''))
        throw new Error('Usage: harness-buddy cloud-handoff export --name <project> --project <path> --out <file> | restore --name <project> --project <path> --in <file> --sha256 <digest> [--apply]');
      output(action === 'export' ? exportCloudHandoff({ ...base, file })
        : restoreCloudHandoff({ ...base, file, digest: flagValue('--sha256', ''), apply: rest.includes('--apply') }));
      return true;
    }
    case 'checkpoint': {
      const [action, first] = rest;
      const projectPath = flagValue('--project', '') || process.cwd();
      if (action === 'save') {
        const summary = flagValue('--summary', '');
        const nextAction = flagValue('--next', '');
        if (!summary || !nextAction) throw new Error('Usage: harness-buddy checkpoint save --summary <text> --next <text> [--harness <name>] [--project <dir>]');
        const sourceHarness = flagValue('--harness', 'cli');
        output(saveCheckpoint({ projectPath, summary, nextAction, sourceHarness, home }));
        return true;
      }
      if (action === 'latest') {
        output({ checkpoint: getLatestCheckpoint(projectPath, home) });
        return true;
      }
      if (action === 'list') {
        const limit = Number(first && !first.startsWith('--') ? first : '10');
        output(listCheckpoints({ projectPath, limit: Number.isFinite(limit) ? limit : 10, home }));
        return true;
      }
      throw new Error('Usage: harness-buddy checkpoint save --summary <text> --next <text> [--harness <name>] | latest | list [limit]');
    }
    case 'telemetry': {
      output(buildTelemetrySummary({ projectPath: flagValue('--project', '') || process.cwd(), home }));
      return true;
    }
    case 'state': {
      const [action] = rest;
      const envName = flagValue('--passphrase-env', 'HARNESS_BUDDY_STATE_PASSPHRASE');
      const passphrase = process.env[envName] ?? '';
      if (!passphrase) throw new Error(`Set passphrase in environment variable ${envName} (avoid passing passphrases as CLI arguments).`);
      if (action === 'export') {
        const out = flagValue('--out', '');
        if (!out) throw new Error('Usage: harness-buddy state export --out <file> [--passphrase-env ENV_VAR]');
        output(exportEncryptedStateBundle({ passphrase, outputPath: out, projectPath: flagValue('--project', '') || process.cwd(), home }));
        return true;
      }
      if (action === 'inspect') {
        const input = flagValue('--in', '');
        if (!input) throw new Error('Usage: harness-buddy state inspect --in <file> [--passphrase-env ENV_VAR]');
        output(inspectEncryptedStateBundle({ passphrase, inputPath: input }));
        return true;
      }
      if (action === 'import') {
        const input = flagValue('--in', '');
        if (!input) throw new Error('Usage: harness-buddy state import --in <file> [--passphrase-env ENV_VAR] [--apply]');
        output(importEncryptedStateBundle({ passphrase, inputPath: input, apply: rest.includes('--apply'), home }));
        return true;
      }
      throw new Error('Usage: harness-buddy state export --out <file> | inspect --in <file> | import --in <file> [--apply]');
    }
    case 'ui': {
      const port = Number(flagValue('--port', '3850'));
      const host = flagValue('--host', '127.0.0.1');
      const projectPath = flagValue('--project', '') || process.cwd();
      const started = await startControlCenterServer({ host, port, projectPath, home });
      console.error(`Harness Buddy Companion Control Center: ${started.url}`);
      await new Promise<void>(resolveShutdown => {
        process.once('SIGINT', () => { void started.close().then(resolveShutdown); });
        process.once('SIGTERM', () => { void started.close().then(resolveShutdown); });
      });
      return true;
    }
    case 'tui': {
      const projectPath = flagValue('--project', '') || process.cwd();
      const tabNum = Number(flagValue('--tab', '1'));
      const tab: TuiTab = tabNum >= 1 && tabNum <= 4 ? (tabNum as TuiTab) : 1;
      await runInteractiveTui({ projectPath, snapshot: rest.includes('--snapshot'), tab, home });
      return true;
    }
    default:
      return false;
  }
}
