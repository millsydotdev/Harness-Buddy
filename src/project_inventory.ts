import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

type InventoryKind = 'instructions' | 'rules' | 'prompts' | 'agents' | 'skills' | 'mcp' | 'hooks' | 'workflows' | 'models' | 'other';
type InventoryScope = 'project';
type InventoryHarness = 'shared' | 'codex' | 'claude' | 'gemini' | 'opencode' | 'cursor' | 'windsurf' | 'github-copilot' | 'cline' | 'continue' | 'goose' | 'pi' | 'antigravity' | 'vscode';

type Target = { path: string; harness: InventoryHarness; kind: InventoryKind; directory?: boolean; either?: boolean; metadataOnly?: boolean };

// Exact, project-local locations only. Inventory reads names and filesystem metadata, never file contents.
const targets: Target[] = [
  { path: 'AGENTS.md', harness: 'shared', kind: 'instructions' },
  { path: 'CLAUDE.md', harness: 'claude', kind: 'instructions' },
  { path: 'GEMINI.md', harness: 'gemini', kind: 'instructions' },
  { path: '.github/copilot-instructions.md', harness: 'github-copilot', kind: 'instructions' },
  { path: '.windsurfrules', harness: 'windsurf', kind: 'instructions' },
  { path: '.clinerules', harness: 'cline', kind: 'rules', directory: true, either: true },
  { path: '.github/instructions', harness: 'github-copilot', kind: 'rules', directory: true },
  { path: '.github/prompts', harness: 'github-copilot', kind: 'prompts', directory: true },
  { path: '.github/agents', harness: 'github-copilot', kind: 'agents', directory: true },
  { path: '.claude/rules', harness: 'claude', kind: 'rules', directory: true },
  { path: '.claude/commands', harness: 'claude', kind: 'prompts', directory: true },
  { path: '.claude/agents', harness: 'claude', kind: 'agents', directory: true },
  { path: '.agents/skills', harness: 'shared', kind: 'skills', directory: true },
  { path: '.codex/skills', harness: 'codex', kind: 'skills', directory: true },
  { path: '.codex/agents', harness: 'codex', kind: 'agents', directory: true },
  { path: '.codex/prompts', harness: 'codex', kind: 'prompts', directory: true },
  { path: '.cursor/rules', harness: 'cursor', kind: 'rules', directory: true },
  { path: '.cursor/agents', harness: 'cursor', kind: 'agents', directory: true },
  { path: '.cursor/commands', harness: 'cursor', kind: 'prompts', directory: true },
  { path: '.windsurf/rules', harness: 'windsurf', kind: 'rules', directory: true },
  { path: '.windsurf/workflows', harness: 'windsurf', kind: 'workflows', directory: true },
  { path: '.windsurf/hooks.json', harness: 'windsurf', kind: 'hooks', metadataOnly: true },
  { path: '.cline/rules', harness: 'cline', kind: 'rules', directory: true },
  { path: '.cline/agents', harness: 'cline', kind: 'agents', directory: true },
  { path: '.cline/skills', harness: 'cline', kind: 'skills', directory: true },
  { path: '.cline/workflows', harness: 'cline', kind: 'workflows', directory: true },
  { path: '.continue/rules', harness: 'continue', kind: 'rules', directory: true },
  { path: '.continue/prompts', harness: 'continue', kind: 'prompts', directory: true },
  { path: '.continue/models', harness: 'continue', kind: 'models', directory: true },
  { path: '.continue/mcpServers', harness: 'continue', kind: 'mcp', directory: true, metadataOnly: true },
  { path: '.mcp.json', harness: 'claude', kind: 'mcp', metadataOnly: true },
  { path: '.vscode/mcp.json', harness: 'vscode', kind: 'mcp', metadataOnly: true },
  { path: '.cursor/mcp.json', harness: 'cursor', kind: 'mcp', metadataOnly: true },
  { path: '.continue/config.yaml', harness: 'continue', kind: 'other', metadataOnly: true },
  { path: 'opencode.json', harness: 'opencode', kind: 'other', metadataOnly: true },
  { path: '.opencode/opencode.json', harness: 'opencode', kind: 'other', metadataOnly: true },
  { path: '.gemini/settings.json', harness: 'gemini', kind: 'other', metadataOnly: true },
  { path: '.pi/mcp.json', harness: 'pi', kind: 'mcp', metadataOnly: true },
  { path: '.goose/config.yaml', harness: 'goose', kind: 'other', metadataOnly: true },
  { path: '.agents/mcp.json', harness: 'shared', kind: 'mcp', metadataOnly: true },
  { path: '.agents/hooks.json', harness: 'shared', kind: 'hooks', metadataOnly: true }
];

export type ProjectInventoryEntry = {
  harness: InventoryHarness;
  kind: InventoryKind;
  scope: InventoryScope;
  path: string;
  state: 'file' | 'directory' | 'symlink' | 'other';
  metadataOnly: boolean;
  entries?: string[];
  entriesTruncated?: boolean;
};

export function inspectProjectConfiguration(projectPath = process.cwd(), options: { maxEntriesPerDirectory?: number; maxTargets?: number } = {}): {
  schemaVersion: 1;
  project: string;
  readOnly: true;
  contentRead: false;
  targetsInspected: number;
  targetsTruncated: boolean;
  entries: ProjectInventoryEntry[];
  errors: { path: string; reason: 'unreadable' | 'not-directory' }[];
} {
  const project = realpathSync(resolve(projectPath));
  const maxTargets = Math.max(1, Math.min(500, Math.floor(options.maxTargets ?? 250)));
  const maxEntries = Math.max(1, Math.min(500, Math.floor(options.maxEntriesPerDirectory ?? 100)));
  const selected = targets.slice(0, maxTargets);
  const entries: ProjectInventoryEntry[] = [];
  const errors: { path: string; reason: 'unreadable' | 'not-directory' }[] = [];
  const seen = new Set<string>();
  for (const target of selected) {
    const parts = target.path.split('/');
    let absolute = project;
    let stat;
    let foundPath = target.path;
    try {
      for (let index = 0; index < parts.length; index++) {
        absolute = join(absolute, parts[index]!);
        stat = lstatSync(absolute);
        if (stat.isSymbolicLink()) { foundPath = parts.slice(0, index + 1).join('/'); break; }
        if (index < parts.length - 1 && !stat.isDirectory()) { stat = undefined; break; }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') errors.push({ path: target.path, reason: 'unreadable' });
      continue;
    }
    if (!stat) continue;
    if (seen.has(foundPath)) continue;
    seen.add(foundPath);
    const state: ProjectInventoryEntry['state'] = stat.isSymbolicLink() ? 'symlink' : stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : 'other';
    const item: ProjectInventoryEntry = { harness: target.harness, kind: target.kind, scope: 'project', path: relative(project, join(project, foundPath)).split('\\').join('/'), state, metadataOnly: target.metadataOnly ?? false };
    if (foundPath === target.path && target.directory && state === 'directory') {
      try {
        const names = readdirSync(absolute, { withFileTypes: true });
        item.entries = names.slice(0, maxEntries).map(child => child.name).sort();
        item.entriesTruncated = names.length > maxEntries;
      } catch { errors.push({ path: target.path, reason: 'unreadable' }); }
    } else if (foundPath === target.path && target.directory && !target.either && state !== 'symlink' && state !== 'directory') errors.push({ path: target.path, reason: 'not-directory' });
    entries.push(item);
  }
  return { schemaVersion: 1, project, readOnly: true, contentRead: false, targetsInspected: selected.length, targetsTruncated: targets.length > selected.length, entries, errors };
}
