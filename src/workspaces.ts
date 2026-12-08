import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { listContext } from './context.js';
import { checkGoalAndVerificationGate, getLatestCheckpoint, goalProjectKey, listGoals, listVerifications } from './goals.js';
import { dataHome } from './store.js';
import { listTasks } from './tasks.js';

export type WorkspaceMemberRepo = {
  label: string;
  path: string;
  projectKey: string;
  addedAt: string;
};

export type WorkspaceGroup = {
  name: string;
  description: string;
  repos: WorkspaceMemberRepo[];
  createdAt: string;
  updatedAt: string;
};

type WorkspacesFile = { version: 1; groups: WorkspaceGroup[] };

const validName = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const workspacesPath = (home: string): string => join(home, 'workspaces.json');

function readWorkspaces(home: string): WorkspacesFile {
  const path = workspacesPath(home);
  if (!existsSync(path)) return { version: 1, groups: [] };
  if (lstatSync(path).isSymbolicLink()) throw new Error('Refusing symlinked workspaces.json.');
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as WorkspacesFile;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.groups)) throw new Error('Invalid workspaces.json.');
  return parsed;
}

function writeWorkspaces(data: WorkspacesFile, home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(workspacesPath(home), `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

function normalizeRepoPath(repoPath: string): string {
  const abs = resolve(repoPath);
  return existsSync(abs) ? realpathSync(abs) : abs;
}

export function createWorkspaceGroup(options: {
  name: string;
  description?: string;
  repos?: { path: string; label?: string }[];
  home?: string;
}): WorkspaceGroup {
  const home = options.home ?? dataHome();
  const name = options.name.trim().toLowerCase();
  if (!validName.test(name)) throw new Error(`Invalid workspace group name: ${options.name}`);
  const store = readWorkspaces(home);
  const existing = store.groups.find(g => g.name === name);
  const now = new Date().toISOString();
  const repos: WorkspaceMemberRepo[] = existing ? [...existing.repos] : [];
  for (const r of options.repos ?? []) {
    const abs = normalizeRepoPath(r.path);
    const label = (r.label?.trim() || basename(abs)).slice(0, 64);
    if (!repos.some(item => item.path === abs)) {
      repos.push({ label, path: abs, projectKey: goalProjectKey(abs), addedAt: now });
    }
  }
  const group: WorkspaceGroup = {
    name,
    description: (options.description ?? existing?.description ?? '').trim().slice(0, 300),
    repos,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now
  };
  const next = store.groups.filter(g => g.name !== name);
  next.push(group);
  next.sort((a, b) => a.name.localeCompare(b.name));
  writeWorkspaces({ version: 1, groups: next }, home);
  return group;
}

export function addRepoToWorkspace(name: string, repoPath: string, label?: string, home = dataHome()): WorkspaceGroup {
  return createWorkspaceGroup({ name, repos: [{ path: repoPath, ...(label ? { label } : {}) }], home });
}

export function removeRepoFromWorkspace(name: string, repoPathOrLabel: string, home = dataHome()): WorkspaceGroup {
  const store = readWorkspaces(home);
  const group = store.groups.find(g => g.name === name.trim().toLowerCase());
  if (!group) throw new Error(`Unknown workspace group: ${name}`);
  const norm = existsSync(resolve(repoPathOrLabel)) ? normalizeRepoPath(repoPathOrLabel) : repoPathOrLabel.trim();
  group.repos = group.repos.filter(r => r.path !== norm && r.label !== repoPathOrLabel.trim());
  group.updatedAt = new Date().toISOString();
  writeWorkspaces(store, home);
  return group;
}

export function listWorkspaceGroups(home = dataHome()): { name: string; description: string; repos: { label: string; projectKey: string }[]; updatedAt: string }[] {
  return readWorkspaces(home).groups.map(g => ({
    name: g.name,
    description: g.description,
    repos: g.repos.map(r => ({ label: r.label, projectKey: r.projectKey })),
    updatedAt: g.updatedAt
  }));
}

export function deleteWorkspaceGroup(name: string, home = dataHome()): boolean {
  const store = readWorkspaces(home);
  const next = store.groups.filter(g => g.name !== name.trim().toLowerCase());
  if (next.length === store.groups.length) return false;
  writeWorkspaces({ version: 1, groups: next }, home);
  return true;
}

/**
 * Builds a bounded, path-private multi-repo handoff bundle aggregating active goals, open tasks,
 * verification status, checkpoints, and pinned architecture/convention context across sibling repos.
 */
export function buildWorkspaceHandoff(nameOrRepoPath: string, home = dataHome()): {
  schemaVersion: 1;
  workspace: string;
  description: string;
  repoCount: number;
  allGatesAllowed: boolean;
  repos: {
    label: string;
    projectKey: string;
    gateAllowed: boolean;
    activeGoals: { id: string; title: string; openMilestones: number }[];
    openTasks: { id: string; title: string; status: string }[];
    latestVerifications: { checkName: string; passed: boolean; gitSha: string | null }[];
    latestCheckpoint: { summary: string; nextAction: string; createdAt: string } | null;
    pinnedContext: { kind: string; title: string; body: string }[];
  }[];
} {
  const store = readWorkspaces(home);
  const key = nameOrRepoPath.trim().toLowerCase();
  let group = store.groups.find(g => g.name === key);
  if (!group) {
    const norm = normalizeRepoPath(nameOrRepoPath);
    group = store.groups.find(g => g.repos.some(r => r.path === norm));
  }
  if (!group) throw new Error(`No workspace group found matching "${nameOrRepoPath}".`);

  const repos = group.repos.map(r => {
    const gate = checkGoalAndVerificationGate(r.path, home);
    const activeGoals = listGoals({ projectPath: r.path, status: 'active', home }).map(g => ({
      id: g.id,
      title: g.title,
      openMilestones: g.milestones.filter(m => m.status === 'pending' || m.status === 'in_progress').length
    }));
    const openTasks = listTasks({ projectPath: r.path, limit: 20, home })
      .filter(t => t.status === 'pending' || t.status === 'in_progress' || t.status === 'blocked')
      .map(t => ({ id: t.id, title: t.title, status: t.status }));
    const latestVerifications = listVerifications({ projectPath: r.path, limit: 5, home }).map(v => ({
      checkName: v.checkName,
      passed: v.passed,
      gitSha: v.gitSha
    }));
    const cp = getLatestCheckpoint(r.path, home);
    const pinnedContext = listContext({ scope: 'project', projectPath: r.path, home })
      .filter(c => c.pinned)
      .slice(0, 8)
      .map(c => ({ kind: c.kind, title: c.title, body: c.body.slice(0, 400) }));

    return {
      label: r.label,
      projectKey: r.projectKey,
      gateAllowed: gate.allowed,
      activeGoals,
      openTasks,
      latestVerifications,
      latestCheckpoint: cp ? { summary: cp.summary, nextAction: cp.nextAction, createdAt: cp.createdAt } : null,
      pinnedContext
    };
  });

  return {
    schemaVersion: 1,
    workspace: group.name,
    description: group.description,
    repoCount: repos.length,
    allGatesAllowed: repos.every(r => r.gateAllowed),
    repos
  };
}
