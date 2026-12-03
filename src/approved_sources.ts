import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { dataHome } from './store.js';
import { installSourceSkill, parseGitSource, previewSource } from './skills.js';
import type { SkillRecord } from './types.js';

type ApprovedSource = { id: string; source: string; approvedAt: string };
type SourceFile = { version: 1; sources: ApprovedSource[] };
type Candidate = { id: string; name: string; description: string; sha256: string };
type SourceIndex = { version: 1; entries: { sourceId: string; indexedAt: number; candidates: Candidate[] }[] };
const maxSources = 20;
const maxIndexedCandidatesPerSource = 1_000;
const indexTtlMs = 15 * 60 * 1000;
const filePath = (home: string): string => join(home, 'approved-sources.json');
const indexPath = (home: string): string => join(home, 'approved-source-index.json');
const sourceId = (source: string): string => `source--${createHash('sha256').update(source).digest('hex').slice(0, 16)}`;

function normalizeSource(value: string): string {
  if (value.startsWith('npm:')) {
    if (!/^npm:(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*@(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/i.test(value)) throw new Error('Approved npm sources require an exact package version.');
    return value;
  }
  if (/^https:\/\//i.test(value)) {
    let url: URL;
    try { url = new URL(value); } catch { throw new Error('Invalid HTTPS source.'); }
    if (url.username || url.password || url.search || url.hash) throw new Error('Approved source URLs cannot contain credentials, queries, or fragments.');
    if (/\.(?:zip|tgz|tar|tar\.gz)$/i.test(url.pathname)) return url.toString();
    const git = parseGitSource(value);
    if (git && ['github.com', 'gitlab.com'].includes(url.hostname.toLowerCase())) return value.replace(/\/$/, '');
    throw new Error('Approved Git sources must be public GitHub or GitLab URLs; archives must use HTTPS.');
  }
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(value)) throw new Error('Approved remote sources must use HTTPS.');
  if (/^(?:git@|ssh:|git:|file:)/i.test(value)) throw new Error('Approved remote sources must use public HTTPS.');
  const path = resolve(value);
  if (!existsSync(path) || lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory()) throw new Error('Local approved sources must be existing, non-symlink directories.');
  return realpathSync(path);
}

export function approvedSources(home = dataHome()): ApprovedSource[] {
  try {
    const parsed = JSON.parse(readFileSync(filePath(home), 'utf8')) as SourceFile;
    if (parsed.version !== 1 || !Array.isArray(parsed.sources) || parsed.sources.length > maxSources || parsed.sources.some(source => !source || typeof source.id !== 'string' || typeof source.source !== 'string' || source.id !== sourceId(source.source) || typeof source.approvedAt !== 'string')) throw new Error('Invalid approved source registry.');
    return parsed.sources;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function writeSources(sources: ApprovedSource[], home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const target = filePath(home);
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try { writeFileSync(temporary, `${JSON.stringify({ version: 1, sources }, null, 2)}\n`, { mode: 0o600, flag: 'wx' }); renameSync(temporary, target); }
  finally { rmSync(temporary, { force: true }); }
}

function readSourceIndex(home: string): SourceIndex {
  try {
    const parsed = JSON.parse(readFileSync(indexPath(home), 'utf8')) as SourceIndex;
    if (parsed.version !== 1 || !Array.isArray(parsed.entries) || parsed.entries.some(entry => !entry || typeof entry.sourceId !== 'string' || !/^source--[a-f0-9]{16}$/.test(entry.sourceId) || !Number.isSafeInteger(entry.indexedAt) || !Array.isArray(entry.candidates) || entry.candidates.length > maxIndexedCandidatesPerSource || entry.candidates.some(candidate => !candidate || typeof candidate.id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(candidate.id) || typeof candidate.name !== 'string' || typeof candidate.description !== 'string' || !/^[a-f0-9]{64}$/.test(candidate.sha256)))) throw new Error('Invalid approved source metadata index.');
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, entries: [] };
    throw error;
  }
}

function writeSourceIndex(index: SourceIndex, home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const target = indexPath(home);
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try { writeFileSync(temporary, `${JSON.stringify(index)}\n`, { mode: 0o600, flag: 'wx' }); renameSync(temporary, target); }
  finally { rmSync(temporary, { force: true }); }
}

export function approveSource(value: string, home = dataHome()): ApprovedSource {
  const source = normalizeSource(value);
  const sources = approvedSources(home);
  const id = sourceId(source);
  const existing = sources.find(item => item.id === id);
  if (existing) return existing;
  if (sources.length >= maxSources) throw new Error(`At most ${maxSources} sources can be approved.`);
  const approved = { id, source, approvedAt: new Date().toISOString() };
  writeSources([...sources, approved], home);
  return approved;
}

export function revokeSource(id: string, home = dataHome()): boolean {
  if (!/^source--[a-f0-9]{16}$/.test(id)) throw new Error('Invalid approved source ID.');
  const sources = approvedSources(home);
  const remaining = sources.filter(source => source.id !== id);
  if (remaining.length === sources.length) return false;
  writeSources(remaining, home);
  writeSourceIndex({ version: 1, entries: readSourceIndex(home).entries.filter(entry => entry.sourceId !== id) }, home);
  return true;
}

export async function searchApprovedSources(query: string, options: { home?: string; limit?: number } = {}): Promise<{ query: string; searchedSources: number; candidates: { sourceId: string; id: string; name: string; description: string; sha256: string; score: number }[]; failedSources: { sourceId: string; reason: string }[] }> {
  const text = query.trim();
  if (!text || text.length > 500) throw new Error('Source search query must contain 1–500 characters.');
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 20)) throw new Error('Source search result limit must be an integer from 1 to 20.');
  const limit = options.limit ?? 10;
  const terms = [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])];
  const home = options.home ?? dataHome();
  const sources = approvedSources(home).slice(0, maxSources);
  const current = readSourceIndex(home);
  const entries = new Map(current.entries.filter(entry => sources.some(source => source.id === entry.sourceId)).map(entry => [entry.sourceId, entry]));
  const candidates: { sourceId: string; id: string; name: string; description: string; sha256: string; score: number }[] = [];
  const failedSources: { sourceId: string; reason: string }[] = [];
  for (const source of sources) {
    try {
      let entry = entries.get(source.id);
      if (!entry || Date.now() - entry.indexedAt > indexTtlMs) {
        const preview = await previewSource(source.source);
        // shortcut: index the first 1,000 valid records per source; add pagination if sources routinely exceed this limit.
        entry = { sourceId: source.id, indexedAt: Date.now(), candidates: preview.valid.slice(0, maxIndexedCandidatesPerSource).map(({ id, name, description, sha256 }) => ({ id, name, description, sha256 })) };
        entries.set(source.id, entry);
      }
      for (const skill of entry.candidates) {
        const words = new Set(`${skill.name.replaceAll('-', ' ')} ${skill.description}`.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []);
        const score = terms.filter(term => [...words].some(word => word === term || word.length >= 4 && term.length >= 4 && (word.startsWith(term) || term.startsWith(word)))).length;
        if (score) candidates.push({ sourceId: source.id, id: skill.id, name: skill.name, description: skill.description, sha256: skill.sha256, score });
      }
    } catch { failedSources.push({ sourceId: source.id, reason: 'Could not scan this approved source; check connectivity and source contents.' }); }
  }
  writeSourceIndex({ version: 1, entries: [...entries.values()] }, home);
  candidates.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { query: text, searchedSources: sources.length, candidates: candidates.slice(0, limit), failedSources };
}

export async function installApprovedSkill(sourceIdValue: string, candidateId: string, home = dataHome()): Promise<Pick<SkillRecord, 'id' | 'name' | 'description' | 'sha256' | 'runtimeTrust'>> {
  const source = approvedSources(home).find(item => item.id === sourceIdValue);
  if (!source) throw new Error(`Approved source not found: ${sourceIdValue}`);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(candidateId)) throw new Error('Invalid skill candidate ID.');
  const installed = await installSourceSkill(source.source, candidateId, home);
  return { id: installed.id, name: installed.name, description: installed.description, sha256: installed.sha256, runtimeTrust: installed.runtimeTrust };
}
