import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { runtimeEligibility } from './lifecycle-state.js';
import { assertNoRawSecrets } from './native_config.js';
import { parseManifest } from './skills.js';
import { dataHome, estimateTokens, readRegistry } from './store.js';

export type SkillCollection = {
  name: string;
  description: string;
  tags: string[];
  aliases: string[];
  itemIds: string[];
  updatedAt: string;
};

export type ProjectPreferenceRecord = {
  projectKey: string;
  preferredSkills: string[];
  preferredCollections: string[];
  preferredTags: string[];
  updatedAt: string;
};

type CollectionsFile = {
  version: 1;
  collections: SkillCollection[];
  projectPreferences: Record<string, ProjectPreferenceRecord>;
};

const collectionsPath = (home: string): string => join(home, 'collections.json');
const validCollectionName = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function projectKey(projectPath = process.cwd()): string {
  const normalized = resolve(projectPath);
  const physical = existsSync(normalized) ? realpathSync(normalized) : normalized;
  return `proj--${createHash('sha256').update(physical).digest('hex').slice(0, 16)}`;
}

function readCollections(home: string): CollectionsFile {
  const path = collectionsPath(home);
  if (!existsSync(path)) return { version: 1, collections: [], projectPreferences: {} };
  if (lstatSync(path).isSymbolicLink()) throw new Error('Refusing symlinked collections.json.');
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as CollectionsFile;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.collections)) throw new Error('Invalid collections.json.');
  return { version: 1, collections: parsed.collections, projectPreferences: parsed.projectPreferences ?? {} };
}

function writeCollections(data: CollectionsFile, home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(collectionsPath(home), `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

export function upsertCollection(options: {
  name: string;
  description?: string;
  tags?: string[];
  aliases?: string[];
  itemIds?: string[];
  home?: string;
}): SkillCollection {
  const home = options.home ?? dataHome();
  const name = options.name.trim().toLowerCase();
  if (!validCollectionName.test(name)) throw new Error(`Invalid collection name: ${options.name}`);
  const file = readCollections(home);
  const existing = file.collections.find(c => c.name === name);
  const record: SkillCollection = {
    name,
    description: (options.description ?? existing?.description ?? `Collection ${name}`).trim().slice(0, 300),
    tags: [...new Set([...(existing?.tags ?? []), ...(options.tags ?? []).map(t => t.trim().toLowerCase()).filter(Boolean)])].sort(),
    aliases: [...new Set([...(existing?.aliases ?? []), ...(options.aliases ?? []).map(a => a.trim().toLowerCase()).filter(Boolean)])].sort(),
    itemIds: [...new Set([...(existing?.itemIds ?? []), ...(options.itemIds ?? []).map(i => i.trim()).filter(Boolean)])].sort(),
    updatedAt: new Date().toISOString()
  };
  file.collections = [...file.collections.filter(c => c.name !== name), record].sort((a, b) => a.name.localeCompare(b.name));
  writeCollections(file, home);
  return record;
}

export function removeFromCollection(name: string, itemIds: string[], home = dataHome()): SkillCollection {
  const key = name.trim().toLowerCase();
  const file = readCollections(home);
  const existing = file.collections.find(c => c.name === key);
  if (!existing) throw new Error(`Unknown collection: ${name}`);
  const drop = new Set(itemIds);
  existing.itemIds = existing.itemIds.filter(id => !drop.has(id));
  existing.updatedAt = new Date().toISOString();
  writeCollections(file, home);
  return existing;
}

export function listCollections(home = dataHome()): SkillCollection[] {
  return readCollections(home).collections;
}

export function setProjectPreferences(options: {
  projectPath?: string;
  preferredSkills?: string[];
  preferredCollections?: string[];
  preferredTags?: string[];
  home?: string;
}): ProjectPreferenceRecord {
  const home = options.home ?? dataHome();
  const key = projectKey(options.projectPath);
  const file = readCollections(home);
  const prev = file.projectPreferences[key];
  const next: ProjectPreferenceRecord = {
    projectKey: key,
    preferredSkills: options.preferredSkills ? [...new Set(options.preferredSkills.map(s => s.trim()).filter(Boolean))].sort() : (prev?.preferredSkills ?? []),
    preferredCollections: options.preferredCollections ? [...new Set(options.preferredCollections.map(c => c.trim().toLowerCase()).filter(Boolean))].sort() : (prev?.preferredCollections ?? []),
    preferredTags: options.preferredTags ? [...new Set(options.preferredTags.map(t => t.trim().toLowerCase()).filter(Boolean))].sort() : (prev?.preferredTags ?? []),
    updatedAt: new Date().toISOString()
  };
  file.projectPreferences[key] = next;
  writeCollections(file, home);
  return next;
}

export function getProjectPreferences(projectPath = process.cwd(), home = dataHome()): ProjectPreferenceRecord {
  const key = projectKey(projectPath);
  return readCollections(home).projectPreferences[key] ?? {
    projectKey: key, preferredSkills: [], preferredCollections: [], preferredTags: [], updatedAt: new Date(0).toISOString()
  };
}

/**
 * Hybrid deterministic search combining trusted skills with collection/tag/alias and project-preference boosts.
 */
export function searchSkillsWithCollections(
  query: string,
  options: { projectPath?: string; collection?: string; tag?: string; limit?: number; home?: string } = {}
): { id: string; name: string; description: string; score: number; matchedTags: string[]; matchedCollections: string[]; projectBoosted: boolean }[] {
  const home = options.home ?? dataHome();
  const registry = readRegistry(home);
  const file = readCollections(home);
  const prefs = options.projectPath ? getProjectPreferences(options.projectPath, home) : null;
  const terms = [...new Set((query.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? []).filter(w => w.length > 1))];

  const itemCols = new Map<string, SkillCollection[]>();
  for (const col of file.collections) {
    for (const id of col.itemIds) {
      const list = itemCols.get(id) ?? [];
      list.push(col);
      itemCols.set(id, list);
    }
  }

  const eligibleSkills = registry.skills.filter(s => runtimeEligibility(registry, s).eligible);
  const results = eligibleSkills.map(skill => {
    const cols = itemCols.get(skill.id) ?? [];
    const tags = [...new Set(cols.flatMap(c => c.tags))];
    const aliases = [...new Set(cols.flatMap(c => c.aliases))];
    if (options.collection && !cols.some(c => c.name === options.collection!.toLowerCase())) return null;
    if (options.tag && !tags.includes(options.tag.toLowerCase())) return null;

    let score = 0;
    const hayName = skill.name.toLowerCase();
    const hayDesc = skill.description.toLowerCase();
    for (const t of terms) {
      if (hayName === t) score += 25;
      else if (hayName.includes(t)) score += 12;
      if (hayDesc.includes(t)) score += 6;
      if (tags.includes(t)) score += 10;
      if (aliases.includes(t)) score += 14;
      if (cols.some(c => c.name.includes(t))) score += 8;
    }

    let projectBoosted = false;
    if (prefs) {
      if (prefs.preferredSkills.includes(skill.id) || prefs.preferredSkills.includes(skill.name)) { score += 15; projectBoosted = true; }
      if (cols.some(c => prefs.preferredCollections.includes(c.name))) { score += 10; projectBoosted = true; }
      if (tags.some(t => prefs.preferredTags.includes(t))) { score += 8; projectBoosted = true; }
    }

    if (terms.length > 0 && score === 0) return null;
    return {
      id: skill.id,
      name: skill.name,
      description: skill.description,
      score,
      matchedTags: tags,
      matchedCollections: cols.map(c => c.name),
      projectBoosted
    };
  }).filter((r): r is NonNullable<typeof r> => r !== null);

  return results
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, Math.max(1, Math.min(20, options.limit ?? 10)));
}

const spdxPattern = /^[A-Za-z0-9.-]+(?:\s+(?:OR|AND|WITH)\s+[A-Za-z0-9.-]+)*$/;
const rawSecretLint = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16})\b/;

/**
 * Standalone static linter for Agent Skill packages (`harness-buddy lint <dir>`).
 * Validates manifest frontmatter, SPDX license metadata, broken relative Markdown links,
 * raw secret leaks, executable files, and estimated instruction token budget.
 */
export function lintSkillDirectory(dirPath: string): {
  schemaVersion: 1;
  ok: boolean;
  name: string | null;
  license: string | null;
  estimatedTokens: number;
  fileCount: number;
  brokenLinks: string[];
  executableFiles: string[];
  errors: string[];
  warnings: string[];
} {
  const root = resolve(dirPath);
  const errors: string[] = [];
  const warnings: string[] = [];
  const brokenLinks: string[] = [];
  const executableFiles: string[] = [];

  if (!existsSync(root) || lstatSync(root).isSymbolicLink() || !lstatSync(root).isDirectory()) {
    return { schemaVersion: 1, ok: false, name: null, license: null, estimatedTokens: 0, fileCount: 0, brokenLinks, executableFiles, errors: ['Skill path must be an existing real directory.'], warnings };
  }
  const physicalRoot = realpathSync(root);
  const skillMdPath = join(physicalRoot, 'SKILL.md');
  if (!existsSync(skillMdPath)) {
    return { schemaVersion: 1, ok: false, name: null, license: null, estimatedTokens: 0, fileCount: 0, brokenLinks, executableFiles, errors: ['Missing required SKILL.md manifest.'], warnings };
  }

  let name: string | null = null;
  const rawMd = readFileSync(skillMdPath, 'utf8');
  const estimatedTokens = estimateTokens(rawMd);
  try {
    const meta = parseManifest(skillMdPath);
    name = meta.name;
    if (meta.description.length < 12) warnings.push('Skill description is very short (<12 chars); routing quality may suffer.');
  } catch (err) {
    errors.push(err instanceof Error ? err.message : 'Invalid SKILL.md frontmatter.');
  }

  const frontmatterMatch = /^---\s*\n([\s\S]*?)\n---/.exec(rawMd);
  const licenseMatch = /^license:\s*["']?([^"'\n#]+?)["']?\s*$/m.exec(frontmatterMatch?.[1] ?? '');
  const license = licenseMatch?.[1]?.trim() ?? null;
  if (!license) {
    warnings.push('No `license:` field declared in SKILL.md frontmatter (SPDX identifier recommended).');
  } else if (!spdxPattern.test(license)) {
    warnings.push(`Declared license "${license}" does not match standard SPDX identifier syntax.`);
  }

  if (estimatedTokens > 4000) {
    warnings.push(`SKILL.md is large (~${estimatedTokens} tokens); move reference material into supporting files for progressive disclosure.`);
  }

  // Check relative Markdown links in SKILL.md
  for (const match of rawMd.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)) {
    const target = match[1]!;
    if (/^(?:https?:|mailto:|#|file:)/i.test(target)) continue;
    const clean = target.split('#')[0]!.split('?')[0]!;
    if (!clean) continue;
    const resolvedLink = resolve(physicalRoot, clean);
    if (!resolvedLink.startsWith(`${physicalRoot}${sep}`) && resolvedLink !== physicalRoot) {
      errors.push(`Relative link escapes skill root: ${target}`);
      brokenLinks.push(target);
      continue;
    }
    if (!existsSync(resolvedLink)) {
      errors.push(`Broken relative link in SKILL.md: ${target}`);
      brokenLinks.push(target);
    }
  }

  // Walk package files for symlinks, raw secrets, and executable bits
  let fileCount = 0;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const full = join(dir, entry.name);
      const rel = relative(physicalRoot, full).split(sep).join('/');
      if (entry.isSymbolicLink()) { errors.push(`Symbolic link not allowed in skill package: ${rel}`); continue; }
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.isFile()) continue;
      fileCount++;
      const st = lstatSync(full);
      if (st.mode & 0o111 || /\.(?:sh|bash|zsh|py|rb|pl|ps1|bat|cmd)$/i.test(entry.name)) {
        executableFiles.push(rel);
      }
      if (st.size <= 512 * 1024) {
        const text = readFileSync(full, 'utf8');
        if (rawSecretLint.test(text)) errors.push(`Raw secret literal detected in ${rel}.`);
        if (entry.name.endsWith('.json')) {
          try { assertNoRawSecrets(JSON.parse(text), rel); }
          catch (e) { errors.push(e instanceof Error ? e.message : `Invalid JSON or secret in ${rel}`); }
        }
      }
    }
  };
  walk(physicalRoot);
  if (executableFiles.length) {
    warnings.push(`Package includes ${executableFiles.length} script/executable resource(s); remember Harness Buddy never executes imported scripts.`);
  }

  return {
    schemaVersion: 1,
    ok: errors.length === 0,
    name,
    license,
    estimatedTokens,
    fileCount,
    brokenLinks,
    executableFiles,
    errors,
    warnings
  };
}
