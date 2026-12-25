import { createHash } from 'node:crypto';
import { fetchPublicHttps, type HttpsTransport } from './sources.js';
import type { CapabilityKind } from './types.js';

const origin = 'https://api.github.com';
const objectId = /^[a-f0-9]{40}$/;
const repositoryPattern = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9_.-]{0,99}$/;
const topics: Record<CapabilityKind, string> = {
  skill:'agent-skills', rule:'github-copilot', workflow:'ai-workflow', tool:'ai-tools', mcp:'mcp-server',
  lsp:'language-server', 'prompt-command':'claude-code', 'shell-command':'shell-scripting',
  agent:'ai-agents', subagent:'claude-code', plugin:'ai-plugin', hook:'claude-code'
};
const maxTreeEntries = 10_000;
const maxTreeBytes = 2_000_000;
const maxDepth = 12;
const maxPage = 100;
const repositoryPageSize = 50;
const blockedNames = /^(?:\.git|node_modules|\.cache|__pycache__|\.env(?:\..*)?|id_(?:rsa|ed25519)|credentials?(?:\..*)?|secrets?(?:\..*)?|[^/]*(?:private[-_]?key|token|secret)[^/]*)$/i;
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function canonicalRepository(value: string): string {
  const repository = value.toLowerCase();
  if (!repositoryPattern.test(repository)) throw new Error('Use an explicit public GitHub OWNER/REPO.');
  return repository;
}
function validSegment(value: string): boolean {
  return value.length > 0 && value.length <= 255 && value !== '.' && value !== '..' &&
    !/[\/\\\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(value);
}
function bounded(value: number, minimum: number, maximum: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`Invalid ${label}.`);
  return value;
}
function pathParts(value: string): string[] {
  if (value === '') return [];
  const parts = value.split('/');
  if (value.length > 512 || parts.length > maxDepth || parts.some(p => !validSegment(p) || blockedNames.test(p)))
    throw new Error('Use a bounded relative GitHub subtree path.');
  return parts;
}
async function json(path: string, maxBytes: number, transport?: HttpsTransport): Promise<unknown> {
  const bytes = await fetchPublicHttps(origin + path, maxBytes, transport, { fixedOrigin: origin });
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}
function rateOrAccessPause(error: unknown): boolean {
  // Public transport preserves HTTP status in this exact error; 403 may also
  // mean access denied. Do not retry or pretend a reset time is available.
  return error instanceof Error && /^Remote source returned HTTP (403|429)\.$/.test(error.message);
}

type RepoSearch = { kind: CapabilityKind; page: number; transport?: HttpsTransport };
export async function discoverGithubRepositories(input: RepoSearch) {
  if (!Object.hasOwn(topics, input.kind)) throw new Error('Select one supported capability kind.');
  const page = bounded(input.page, 1, Math.ceil(1000 / repositoryPageSize), 'repository page');
  const scope = { kind: input.kind, page, pageSize: repositoryPageSize, mutableSearch: true, candidateOnly: true, trustGranted: false };
  try {
    const query = encodeURIComponent(`topic:${topics[input.kind]} is:public archived:false`);
    const data = await json(`/search/repositories?q=${query}&sort=stars&order=desc&per_page=${repositoryPageSize}&page=${page}`, maxTreeBytes, input.transport);
    if (!record(data) || !Number.isSafeInteger(data.total_count) || Number(data.total_count) < 0 || typeof data.incomplete_results !== 'boolean' || !Array.isArray(data.items) || data.items.length > repositoryPageSize)
      throw new Error('Invalid GitHub repository search metadata.');
    const seen = new Set<string>();
    const candidates = data.items.map(item => {
      if (!record(item) || typeof item.full_name !== 'string' || item.private !== false || !Number.isSafeInteger(item.id) || Number(item.id) <= 0 || typeof item.archived !== 'boolean' || typeof item.fork !== 'boolean')
        throw new Error('Invalid public GitHub repository identity.');
      const repository = canonicalRepository(item.full_name);
      if (seen.has(repository)) throw new Error('Duplicate GitHub repository in search page.');
      seen.add(repository);
      return { repository, repositoryId: item.id as number, archived: item.archived, fork: item.fork, revisionRequired: true, compatibility: 'not-verified' as const };
    });
    const total = data.total_count as number;
    // Search is mutable and GitHub caps results at 1000. Never claim an
    // exhaustive or pinned source catalogue, even when the last page returns.
    return { ...scope, status:'observed-page' as const, candidates, reportedTotal:total, incompleteResults:data.incomplete_results,
      searchResultCap:1000, nextPage:page * repositoryPageSize < Math.min(total, 1000) && candidates.length > 0 ? page + 1 : null,
      complete:false as const };
  } catch (error) {
    if (!rateOrAccessPause(error)) throw error;
    return { ...scope, status:'paused-rate-or-access-limit' as const, candidates:[], nextPage:page, complete:false as const };
  }
}

type GitTreeEntry = { path: string; mode: '040000'|'100644'|'100755'|'120000'|'160000'; type: 'tree'|'blob'|'commit'; sha: string; size?: number };
async function tree(repository: string, identity: string, transport?: HttpsTransport): Promise<GitTreeEntry[]> {
  const data = await json(`/repos/${repository}/git/trees/${identity}`, maxTreeBytes, transport);
  if (!record(data) || data.sha !== identity || data.truncated !== false || !Array.isArray(data.tree) || data.tree.length > maxTreeEntries)
    throw new Error('GitHub tree incomplete, oversized, or not pinned. Select a smaller reviewed repository.');
  const seen = new Set<string>();
  const entries = data.tree.map(item => {
    if (!record(item) || typeof item.path !== 'string' || !validSegment(item.path) || typeof item.sha !== 'string' || !objectId.test(item.sha) || seen.has(item.path.toLowerCase()) ||
      !((item.type === 'tree' && item.mode === '040000') || (item.type === 'blob' && ['100644','100755','120000'].includes(String(item.mode))) || (item.type === 'commit' && item.mode === '160000')) ||
      (item.type === 'blob' && (!Number.isSafeInteger(item.size) || Number(item.size) < 0))) throw new Error('Invalid or ambiguous GitHub tree entry.');
    seen.add(item.path.toLowerCase());
    return {path:item.path,sha:item.sha,type:item.type,mode:item.mode,...(item.type==='blob'?{size:Number(item.size)}:{})} as GitTreeEntry;
  });
  return entries.sort((a,b) => compare(a.path,b.path));
}

// Metadata heuristics only. A matching filename does not prove a valid
// resource, a permissible licence, native support, or permission to execute.
export function classifyGithubCandidate(path: string): CapabilityKind | null {
  const parts = path.toLowerCase().split('/');
  const name = parts.at(-1) ?? '';
  const folders = parts.slice(0,-1);
  const inFolder = (value: string) => folders.includes(value);
  const pluginManifestFolders = ['.claude-plugin','.cursor-plugin','.codex-plugin'];
  if (name === 'skill.md') return 'skill';
  if (name === 'gemini-extension.json' || (name === 'plugin.json' && (pluginManifestFolders.some(inFolder) || inFolder('plugins'))) || (folders.at(-1)==='plugins' && /\.(?:js|mjs|cjs|ts)$/.test(name))) return 'plugin';
  if (['mcp.json','.mcp.json','mcp_config.json','mcp.yaml','mcp.yml','mcp.toml'].includes(name) || (name === 'server.json' && (inFolder('mcp') || inFolder('servers')))) return 'mcp';
  if (['lsp.json','lsp_config.json','lsp.yaml','lsp.yml','lsp.toml'].includes(name)) return 'lsp';
  if (['hooks.json','hook.json'].includes(name)) return 'hook';
  if (inFolder('subagents') && /\.md$/.test(name)) return 'subagent';
  if (/\.agent\.md$/.test(name) || (inFolder('agents') && /\.md$/.test(name))) return 'agent';
  if (/\.instructions\.md$/.test(name) || (inFolder('rules') && /\.(?:md|mdc)$/.test(name))) return 'rule';
  const openCodeLegacyCommand=folders.at(-2)==='.opencode'&&folders.at(-1)==='command';
  const openCodeLegacyTool=folders.at(-2)==='.opencode'&&folders.at(-1)==='tool';
  if ((inFolder('commands')||openCodeLegacyCommand) && /\.(?:sh|bash|zsh|fish|ps1|cmd|bat)$/.test(name)) return 'shell-command';
  if (/\.prompt\.md$/.test(name) || ((inFolder('commands')||openCodeLegacyCommand) && /\.(?:md|toml)$/.test(name))) return 'prompt-command';
  if (inFolder('workflows') && !inFolder('.github') && /\.(?:md|json|yaml|yml|toml)$/.test(name)) return 'workflow';
  if (name === 'tool.json' || (inFolder('tools') && /\.(?:json|yaml|yml)$/.test(name)) || ((folders.at(-1)==='tools'||openCodeLegacyTool) && /\.(?:js|mjs|cjs|ts)$/.test(name))) return 'tool';
  return null;
}

type TreeScan = { repository: string; revision: string; subtree: string; offset: number; limit: number; transport?: HttpsTransport };
export async function discoverGithubTree(input: TreeScan) {
  const repository = canonicalRepository(input.repository);
  if (!objectId.test(input.revision)) throw new Error('Use a full pinned GitHub commit SHA.');
  const parts = pathParts(input.subtree);
  const offset = bounded(input.offset, 0, maxTreeEntries, 'tree offset');
  const limit = bounded(input.limit, 1, maxPage, 'tree page limit');
  const scope = { repository, revision: input.revision, subtree: input.subtree, offset, limit, candidateOnly:true, trustGranted:false, compatibility:'not-verified' as const };
  try {
    const commit = await json(`/repos/${repository}/git/commits/${input.revision}`, 65_536, input.transport);
    if (!record(commit) || commit.sha !== input.revision || !record(commit.tree) || typeof commit.tree.sha !== 'string' || !objectId.test(commit.tree.sha)) throw new Error('GitHub did not return the pinned commit.');
    let identity = commit.tree.sha;
    let parentIdentity = identity;
    // Re-walk the exact ancestor path on every resume. Never accept a caller's
    // supplied tree SHA that could point outside the pinned revision.
    for (const part of parts) {
      const child = (await tree(repository,identity,input.transport)).find(e => e.path === part && e.type === 'tree' && e.mode === '040000');
      if (!child) throw new Error('Subtree is not a regular directory of the pinned commit.');
      parentIdentity = identity;
      identity = child.sha;
    }
    const rows = await tree(repository,identity,input.transport);
    const prefix = input.subtree ? input.subtree + '/' : '';
    const entries = [];
    let excluded = 0;
    for (const row of rows) {
      const path = prefix + row.path;
      if (blockedNames.test(row.path) || path.length > 512) { excluded++; continue; }
      if (row.type === 'tree' && parts.length < maxDepth) { entries.push({ type:'subtree' as const, path, tree:row.sha }); continue; }
      if (row.type !== 'blob' || !['100644','100755'].includes(row.mode) || !row.size || row.size > 2 * 1024 * 1024) { excluded++; continue; }
      const kind = classifyGithubCandidate(path);
      if (!kind) continue;
      const packageTree = kind === 'skill' ? identity : kind === 'plugin' ? (['.claude-plugin','.cursor-plugin','.codex-plugin'].includes(parts.at(-1)??'') ? parentIdentity : identity) : undefined;
      // Source occurrence identity binds ALL exact immutable discovery evidence.
      // Grouping is provisional only; reviewed complete package SHA-256 is
      // required to establish true content equivalence or intake eligibility.
      const sourceKey = hash(`${repository}\0${input.revision}\0${path}\0${kind}\0${row.sha}\0${row.mode}\0${identity}\0${packageTree ?? ''}`);
      const provisionalContentGroup = hash(`${kind}\0${row.sha}\0${row.mode}\0${packageTree ?? ''}`);
      entries.push({ type:'candidate' as const, path, kind, blob:row.sha, bytes:row.size, mode:row.mode, containingTree:identity,
        ...(packageTree ? {packageTree} : {}), sourceKey, provisionalContentGroup, contentHashVerified:false, licenceVerified:false, registrationEligible:false, runtimeTrust:'not-registered' as const });
    }
    const items = entries.slice(offset,offset+limit);
    return { ...scope, status:'observed-tree-page' as const, tree:identity, items, totalEntries:entries.length, excluded,
      nextOffset:offset+items.length < entries.length ? offset+items.length : null, completeTreePage:true as const, wholeRepositoryComplete:false as const };
  } catch (error) {
    if (!rateOrAccessPause(error)) throw error;
    return { ...scope, status:'paused-rate-or-access-limit' as const, items:[], nextOffset:offset, completeTreePage:false as const, wholeRepositoryComplete:false as const };
  }
}

function flags(args: string[], allowed: string[]): Record<string,string> {
  const out: Record<string,string> = {};
  for (let i=0;i<args.length;i+=2) {
    const key=args[i], value=args[i+1];
    if (!key || !allowed.includes(key) || Object.hasOwn(out,key) || value === undefined || value.startsWith('--')) throw new Error('Invalid or duplicate GitHub catalogue option.');
    out[key]=value;
  }
  return out;
}
function integer(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^(?:0|[1-9]\d*)$/.test(value)) throw new Error('Expected an unsigned decimal page value.');
  return Number(value);
}
export async function githubCatalogueCommand(args: string[]) {
  const [action,first,second,...rest] = args;
  if (action === 'repos' && first) {
    const options=flags(second === undefined ? [] : [second,...rest],['--page']);
    return discoverGithubRepositories({kind:first as CapabilityKind,page:integer(options['--page'],1)});
  }
  if (action === 'tree' && first && second) {
    const options=flags(rest,['--subtree','--offset','--limit']);
    return discoverGithubTree({repository:first,revision:second,subtree:options['--subtree']??'',offset:integer(options['--offset'],0),limit:integer(options['--limit'],100)});
  }
  throw new Error('Usage: sources github-catalogue repos KIND [--page N] | tree OWNER/REPO COMMIT [--subtree PATH --offset N --limit N]. Discovery only.');
}
