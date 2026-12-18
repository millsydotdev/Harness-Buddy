import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {importCapability, inspectCapability} from './capabilities.js';
import { readRegistryReadOnly } from './store.js';
import {fetchPublicHttps, type HttpsTransport} from './sources.js';

const origin = 'https://api.github.com';
const sha = /^[a-f0-9]{40}$/;
const rule = /^[a-z0-9]+(?:-[a-z0-9]+)*\.instructions\.md$/;
const licensePath = /^licen[cs]e(?:\.txt|\.md)?$/i;
const overridePath = /licen[cs]|copying|notice|copyright|third.party|reuse/i;
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
type GitTreeItem = { path: string; mode: string; type: string; sha: string; size?: number };
type Scope = { repository: string; revision: string; transport?: HttpsTransport };
type Selection = Scope & { path: string };
type Plan = { version: 1; repository: string; revision: string; kind: 'rule'; path: string; blob: string;
  sha256: string; bytes: number; sourceUrl: string; license: { spdx: 'MIT'; path: string; blob: string; sha256: string } };

function scope(input: Scope) {
  const repository = input.repository.toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9_.-]{0,99}$/.test(repository) || !sha.test(input.revision))
    throw new Error('Use an explicit OWNER/REPO and a full GitHub commit SHA.');
  return { repository, revision: input.revision };
}

async function getJson(path: string, maxBytes: number, transport?: HttpsTransport) {
  const data = await fetchPublicHttps(origin + path, maxBytes, transport, { fixedOrigin: origin });
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
}

function regular(item: GitTreeItem, limit: number): boolean {
  return item.type === 'blob' && item.mode === '100644' && Number.isSafeInteger(item.size) && item.size! > 0 && item.size! <= limit;
}

async function tree(repo: string, identity: string, transport?: HttpsTransport): Promise<GitTreeItem[]> {
  const data = await getJson(`/repos/${repo}/git/trees/${identity}`, 1_000_000, transport);
  if (data.sha !== identity || data.truncated !== false || !Array.isArray(data.tree) || data.tree.length > 1500)
    throw new Error('GitHub tree is incomplete, oversized, or not the pinned tree.');
  const seen = new Set<string>();
  for (const e of data.tree) {
    if (!e || typeof e.path !== 'string' || e.path.length > 255 || /[\/\\\u0000-\u001f]/.test(e.path) || e.path === '.' || e.path === '..' ||
        typeof e.sha !== 'string' || !sha.test(e.sha) || seen.has(e.path.toLowerCase()))
      throw new Error('Invalid or duplicate GitHub tree entry.');
    seen.add(e.path.toLowerCase());
  }
  return data.tree;
}

async function discovery(input: Scope) {
  const {repository, revision} = scope(input);
  const commit = await getJson(`/repos/${repository}/git/commits/${revision}`, 65_536, input.transport);
  if (commit.sha !== revision || !sha.test(commit.tree?.sha ?? '')) throw new Error('GitHub did not return the pinned commit.');
  const root = await tree(repository, commit.tree.sha, input.transport);
  const licenses = root.filter(e => licensePath.test(e.path));
  if (licenses.length !== 1 || !regular(licenses[0]!, 24_576) ||
      root.some(e => overridePath.test(e.path) && e.path !== licenses[0]!.path))
    throw new Error('Intake requires one regular root license and no ambiguous notices.');
  const folder = root.find(e => e.path === 'instructions' && e.type === 'tree' && e.mode === '040000');
  if (!folder) throw new Error('Only direct instructions/*.instructions.md rules are supported.');
  const entries = await tree(repository, folder.sha, input.transport);
  if (entries.some(e => overridePath.test(e.path) && !rule.test(e.path)))
    throw new Error('Instructions directory contains alternate license or attribution metadata.');
  const candidates = entries.filter(e => rule.test(e.path) && e.path.length - '.instructions.md'.length <= 64 && regular(e, 65_536));
  return { repository, revision, license: licenses[0]!, candidates };
}

export async function discoverGithubRules(input: Scope) {
  const result = await discovery(input);
  return { repository: result.repository, revision: result.revision, license: 'requires verified MIT preview',
    candidates: result.candidates.slice(0, 100).map(e => ({ path: 'instructions/' + e.path, blob: e.sha, bytes: e.size })),
    totalCandidates: result.candidates.length, limit: 100, previewOnly: true };
}

async function blob(repo: string, entry: GitTreeItem, transport?: HttpsTransport) {
  const data = await getJson(`/repos/${repo}/git/blobs/${entry.sha}`, 125_000, transport);
  if (data.sha !== entry.sha || data.size !== entry.size || data.encoding !== 'base64' || typeof data.content !== 'string')
    throw new Error('GitHub blob identity or encoding does not match the tree.');
  const encoded = data.content.replace(/[\r\n]/g, '');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded || bytes.length !== entry.size ||
      createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') !== entry.sha)
    throw new Error('GitHub blob bytes failed integrity verification.');
  return bytes;
}

async function planGithubRule(input: Selection): Promise<{plan: Plan; planId: string; bytes: Buffer; licenseBytes: Buffer}> {
  if (!input.path.startsWith('instructions/') || !rule.test(input.path.slice('instructions/'.length)))
    throw new Error('Only direct instructions/*.instructions.md rules are supported.');
  const d = await discovery(input);
  const entry = d.candidates.find(e => 'instructions/' + e.path === input.path);
  if (!entry) throw new Error('The selected rule is not a regular, bounded file at the pinned commit.');
  const licenseInfo = await getJson(`/repos/${d.repository}/license?ref=${d.revision}`, 65_536, input.transport);
  if (licenseInfo.sha !== d.license.sha || licenseInfo.path !== d.license.path || licenseInfo.license?.spdx_id !== 'MIT')
    throw new Error('Only a matching GitHub-identified MIT root license is supported.');
  const licenseBytes = await blob(d.repository, d.license, input.transport);
  const licenseText = new TextDecoder('utf-8', { fatal: true }).decode(licenseBytes);
  if (!/permission is hereby granted, free of charge/i.test(licenseText) || !/the software is provided ["“]as is/i.test(licenseText))
    throw new Error('Root license does not contain the expected MIT text.');
  const bytes = await blob(d.repository, entry, input.transport);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text) ||
      /SPDX-License-Identifier\s*:\s*(?!MIT\b)/i.test(text) || /SPDX-License-Identifier\s*:\s*MIT\s+(?:OR|AND|WITH)\b/i.test(text))
    throw new Error('Rule contains non-text data or a different license declaration.');
  const plan: Plan = { version: 1, repository: d.repository, revision: d.revision, kind: 'rule', path: input.path,
    blob: entry.sha, sha256: hash(bytes), bytes: bytes.length,
    sourceUrl: `https://github.com/${d.repository}/blob/${d.revision}/${input.path}`,
    license: { spdx: 'MIT', path: d.license.path, blob: d.license.sha, sha256: hash(licenseBytes) } };
  return { plan, planId: hash(JSON.stringify(plan)), bytes, licenseBytes };
}

export async function previewGithubRule(input: Selection) {
  const {plan, planId} = await planGithubRule(input);
  return { plan, planId, applied: false, reviewRequired: true };
}

export async function applyGithubRule(input: Selection & {planId: string; home: string}) {
  if (!/^[a-f0-9]{64}$/.test(input.planId)) throw new Error('Apply requires the exact preview --plan-id.');
  const pinned = scope(input);
  const sourceUrl = `https://github.com/${pinned.repository}/blob/${pinned.revision}/${input.path}`;
  const registry = readRegistryReadOnly(input.home);
  const duplicate = registry.capabilities.find(record => record.kind === 'rule' &&
    record.sources.some(source => source.harness === 'pinned GitHub rule' && source.path === sourceUrl));
  if (duplicate) {
    const verified = inspectCapability(duplicate.id, input.home);
    const stored = JSON.parse(readFileSync(join(verified.path, 'GITHUB-PROVENANCE.json'), 'utf8'));
    if (hash(JSON.stringify(stored)) !== input.planId) throw new Error('Existing pinned provenance does not match the reviewed plan.');
    return { applied: false, duplicate: true, planId: input.planId, id: duplicate.id, runtimeTrust: duplicate.runtimeTrust,
      reviewRequired: duplicate.reviewRequired, wiredByImport: false, trustGrantedByImport: false };
  }
  const {plan, planId, bytes, licenseBytes} = await planGithubRule(input);
  if (planId !== input.planId) throw new Error('Plan differs from the reviewed rule; preview again.');
  // A fork or copy with identical instruction bytes is not another resource.
  const sameContent = registry.capabilities.find(record => record.kind === 'rule' &&
    record.files.some(file => /\.(?:md|mdc)$/i.test(file.path) && file.sha256 === plan.sha256));
  if (sameContent) {
    const verified = inspectCapability(sameContent.id, input.home).capability;
    return { applied:false, duplicate:true, planId, id:verified.id, runtimeTrust:verified.runtimeTrust,
      reviewRequired:verified.reviewRequired, wiredByImport:false, trustGrantedByImport:false };
  }
  const temp = mkdtempSync(join(tmpdir(), 'harness-buddy-github-rule-'));
  try {
    const name = plan.path.slice('instructions/'.length, -'.instructions.md'.length);
    writeFileSync(join(temp, name + '.instructions.md'), bytes, {flag: 'wx', mode: 0o600});
    writeFileSync(join(temp, 'LICENSE'), licenseBytes, {flag: 'wx', mode: 0o600});
    writeFileSync(join(temp, 'GITHUB-PROVENANCE.json'), JSON.stringify(plan, null, 2) + '\n', {flag: 'wx', mode: 0o600});
    const record = importCapability('rule', temp, {name, home: input.home, pinnedSourceUrl: plan.sourceUrl,
      description: 'Pinned GitHub rule; review before use.'});
    return { applied: true, duplicate: false, planId, id: record.id, runtimeTrust: record.runtimeTrust, reviewRequired: record.reviewRequired,
      wiredByImport: false, trustGrantedByImport: false };
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

type Batch = { schemaVersion: 1; repository: string; revision: string; kind: 'rule'; entries: { path: string; planId: string }[] };
const batchMaximum = 3;

function normalizeBatch(value: unknown): Batch {
  const input = value as Partial<Batch> | null;
  if (!input || input.schemaVersion !== 1 || input.kind !== 'rule' || typeof input.repository !== 'string' ||
      typeof input.revision !== 'string' || !Array.isArray(input.entries) || !input.entries.length || input.entries.length > batchMaximum)
    throw new Error('Expected a reviewed GitHub rule batch manifest with 1–3 entries.');
  const fixed = scope({repository:input.repository,revision:input.revision});
  const paths = new Set<string>();
  const entries = input.entries.map(e => {
    if (!e || typeof e.path !== 'string' || !e.path.startsWith('instructions/') ||
        !rule.test(e.path.slice('instructions/'.length)) || typeof e.planId !== 'string' ||
        !/^[a-f0-9]{64}$/.test(e.planId) || paths.has(e.path))
      throw new Error('Each manifest entry must be a distinct path and exact reviewed plan digest.');
    paths.add(e.path);
    return {path:e.path,planId:e.planId};
  });
  return {schemaVersion:1,...fixed,kind:'rule',entries};
}

export async function previewGithubRuleBatch(input: Scope & {paths: string[]}) {
  if (!input.paths.length || input.paths.length > batchMaximum || new Set(input.paths).size !== input.paths.length)
    throw new Error('Select 1–3 distinct GitHub rule paths for review.');
  const previews = [];
  for (const path of input.paths) previews.push(await previewGithubRule({...input,path}));
  const manifest = normalizeBatch({schemaVersion:1,...scope(input),kind:'rule',entries:previews.map(p=>({path:p.plan.path,planId:p.planId}))});
  return {manifest,batchId:hash(JSON.stringify(manifest)),previews,maximumPerRun:batchMaximum,applied:false};
}

export async function applyGithubRuleBatch(input: {manifest: unknown; batchId: string; home: string; transport?: HttpsTransport}) {
  const manifest = normalizeBatch(input.manifest);
  if (hash(JSON.stringify(manifest)) !== input.batchId) throw new Error('Batch does not match the reviewed digest.');
  const progress: {path:string; id:string; outcome:'added'|'already-registered'}[] = [];
  let stopped: {path:string; reason:string} | null = null;
  for (const entry of manifest.entries) {
    try {
      const result = await applyGithubRule({repository:manifest.repository,revision:manifest.revision,...entry,home:input.home,
        ...(input.transport ? {transport:input.transport} : {})});
      progress.push({path:entry.path,id:result.id,outcome:result.duplicate?'already-registered':'added'});
    } catch (error) {
      // Stop on the first refusal, including network or rate-limit failure. No
      // automatic retries. Successfully committed entries survive a later run.
      stopped={path:entry.path,reason:error instanceof Error ? error.message.split('\n')[0]!.slice(0,240) : 'Import failed.'};
      break;
    }
  }
  const added=progress.filter(p=>p.outcome==='added').length;
  return {batchId:input.batchId,kind:'rule',requested:manifest.entries.length,added,duplicates:progress.length-added,
    refused:stopped ? 1 : 0,remaining:manifest.entries.length-progress.length,progress,stopped,complete:stopped===null};
}
