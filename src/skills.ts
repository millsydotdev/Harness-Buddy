import { createHash, randomUUID } from 'node:crypto';
import { type Stats, chmodSync, closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readdirSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import { parseDocument } from 'yaml';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync as removeTree } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname } from 'node:path';
import { unpackSkillArchive } from './archive.js';
import { fetchNpmArchiveWithIntegrity, fetchPublicHttps, type HttpsTransport } from './sources.js';
import { assertNoIncompleteRestore, dataHome, readRegistry, readRegistryReadOnly, indexedTrustedSkill, writeRegistry, rebuildIndex, readTrustPolicy, skillPermissions, isExecutableResource } from './store.js';
import { recordAuditEvent } from './security_guard.js';
import { syncSkillVectorIncremental } from './vector_search.js';
import { piAgentDirectory } from './host_config_paths.js';
import { runtimeEligibility } from './lifecycle-state.js';
import { RetrievalError } from './retrieval_errors.js';
import { hasReviewedRuleReferenceMarker } from './types.js';
import type { DiscoveredSkill, PackageProvenance, Registry, ScanResult, SkillFile, SkillRecord } from './types.js';
import { consolidateContentBoundPackageVersions, mergePackageVersion, packageVersionFor } from './packages.js';

const hash = (value: Buffer | string): string => createHash('sha256').update(value).digest('hex');
const packageHash = (files: SkillFile[], version: 1 | 2 = files.some(file => file.mode !== undefined) ? 2 : 1): string => hash(files.map(file => version === 2 ? `${file.path}\0${file.sha256}\0${file.size}\0${file.mode}\0${file.classification}` : `${file.path}\0${file.sha256}\0${file.size}`).join('\n'));
const omittedDirectory = new Set(['.git', 'node_modules', '.cache', '__pycache__']);
const sensitivePath = /(^|\/)(\.env(?:\..*)?|credentials?(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519)|[^/]*(?:private[-_]?key|token|secret)[^/]*)$/i;
const sensitiveContent = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16})\b/;
const executableFile = /\.(?:sh|bash|zsh|fish|py|pyw|js|mjs|cjs|ts|tsx|jsx|rb|pl|php|ps1|bat|cmd|exe|bin|jar)$/i;
const binaryFile = /\.(?:png|jpe?g|gif|webp|ico|pdf|zip|gz|tar|mp3|wav|ogg|mp4|mov|woff2?|ttf|otf)$/i;
export function classifySkillFile(path: string, mode: number): NonNullable<SkillFile['classification']> {
  return executableFile.test(path) || mode ? 'executable' : path === 'SKILL.md' ? 'instructions' : binaryFile.test(path) ? 'binary' : /\.(?:md|markdown|rst|adoc|html?)$/i.test(path) ? 'documentation' : /\.(?:j2|jinja2?|tmpl|template|mustache|hbs|handlebars)$/i.test(path) ? 'template' : /\.(?:txt|json|ya?ml|toml|csv|tsv|xml|ini|cfg|conf|properties|log)$/i.test(path) ? 'text-reference' : 'unknown';
}
export const PACKAGE_LIMITS = { manifestBytes: 512 * 1024, fileBytes: 2 * 1024 * 1024, totalBytes: 8 * 1024 * 1024, aggregateScanBytes: 256 * 1024 * 1024, files: 256, entries: 2048, depth: 24, pathLength: 1024, scanEntries: 50_000, scanMs: 60_000 } as const;

function readBounded(file: string, maximum: number, expected?: { dev: number; ino: number; size: number; mtimeMs: number }): Buffer {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > maximum) throw new Error(`File exceeds the ${maximum}-byte ingestion limit.`);
    if (expected && (before.dev !== expected.dev || before.ino !== expected.ino || before.size !== expected.size || before.mtimeMs !== expected.mtimeMs)) throw new Error('File changed while it was being read.');
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maximum + 1 - total));
      const count = readSync(fd, chunk, 0, chunk.length, null);
      if (!count) break;
      total += count;
      if (total > maximum) throw new Error(`File exceeds the ${maximum}-byte ingestion limit.`);
      chunks.push(chunk.subarray(0, count));
    }
    const after = fstatSync(fd);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || total !== before.size) throw new Error('File changed while it was being read.');
    return Buffer.concat(chunks, total);
  } finally { closeSync(fd); }
}

function rootsForScan(cwd = process.cwd()): { path: string; harness: string }[] {
  const home = process.env.HOME ?? '.';
  const candidates: [string, string][] = [
    [join(home, '.agents/skills'), 'Shared Agent Skills'],
    [join(home, '.codex/skills'), 'Codex'],
    [join(home, '.claude/skills'), 'Claude Code'],
    [join(home, '.gemini/skills'), 'Gemini CLI'],
    [join(home, '.gemini/config/plugins'), 'Gemini plugins'],
    [join(home, '.gemini/config/skills'), 'Antigravity'],
    [join(home, '.gemini/antigravity-cli/skills'), 'Antigravity CLI'],
    [join(home, '.gemini/antigravity/skills'), 'Antigravity'],
    [join(piAgentDirectory(home), 'skills'), 'Pi'],
    [join(home, '.cursor/skills'), 'Cursor'],
    [join(home, '.config/opencode/skills'), 'OpenCode'],
    [join(cwd, '.agents/skills'), 'Project Agent Skills'],
    [join(cwd, '.claude/skills'), 'Claude Code project skills'],
    [join(cwd, '.gemini/skills'), 'Gemini CLI project skills'],
    [join(cwd, '.pi/skills'), 'Pi project skills'],
    [join(cwd, '.cursor/skills'), 'Cursor project skills'],
    [join(cwd, '.opencode/skills'), 'OpenCode project skills'],
    [join(cwd, '.config/opencode/skills'), 'Legacy OpenCode project candidate (not active native route)'],
    [join(home, '.codex/plugins/cache'), 'Codex plugins'],
    [join(home, '.claude/plugins'), 'Claude plugins'],
    [join(home, '.gemini/extensions'), 'Gemini extensions']
  ] as const;
  for (const extra of (process.env.HARNESS_BUDDY_SKILL_ROOTS ?? '').split(delimiter).filter(Boolean)) candidates.push([resolve(extra), 'Configured skill root']);
  for (const skill of readRegistry().skills) for (const source of skill.sources) if (source.rootPath) candidates.push([source.rootPath, source.harness]);
  return [...new Map(candidates.map(([path, harness]) => [resolve(path), { path: resolve(path), harness }])).values()];
}

function walk(root: string, onFile: (file: string) => void, excludedPaths: string[] = [], budget = { started: Date.now(), entries: 0 }): { inaccessible: string[]; duplicateDirectories: number; circularLinks: number } {
  const inaccessible: string[] = [];
  let duplicateDirectories = 0;
  let circularLinks = 0;
  let realRoot: string;
  try { realRoot = realpathSync(root); } catch { return { inaccessible: [root], duplicateDirectories, circularLinks }; }
  const visited = new Set<string>();
  const visit = (dir: string, active: Set<string>): void => {
    if (Date.now() - budget.started > PACKAGE_LIMITS.scanMs || active.size > PACKAGE_LIMITS.depth) { inaccessible.push(`${root} (scan limit reached)`); return; }
    const lexical = resolve(dir);
    if (excludedPaths.some(path => lexical === path || lexical.startsWith(`${path}${sep}`))) return;
    let physical: string;
    try { physical = realpathSync(dir); } catch { return; }
    if (excludedPaths.some(path => physical === path || physical.startsWith(`${path}${sep}`))) return;
    const rel = relative(realRoot, physical);
    if (rel === '..' || rel.startsWith(`..${sep}`) || resolve(physical) !== realRoot && !resolve(physical).startsWith(`${realRoot}${sep}`)) return;
    if (active.has(physical)) { circularLinks++; return; }
    if (visited.has(physical)) { duplicateDirectories++; return; }
    visited.add(physical);
    const nextActive = new Set(active).add(physical);
    let directory;
    try { directory = opendirSync(dir); } catch { inaccessible.push(dir); return; }
    try {
      for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
        if (++budget.entries > PACKAGE_LIMITS.scanEntries) { inaccessible.push(`${root} (scan entry limit reached)`); return; }
        if (omittedDirectory.has(entry.name)) continue;
        const item = join(dir, entry.name);
        try {
          if (entry.isSymbolicLink()) {
            const target = realpathSync(item);
            const targetStat = statSync(target);
            if (targetStat.isDirectory()) visit(target, nextActive);
            else if (targetStat.isFile() && entry.name === 'SKILL.md') {
              const relTarget = relative(realRoot, target);
              if (relTarget !== '..' && !relTarget.startsWith(`..${sep}`)) onFile(item);
            }
          } else if (entry.isDirectory()) visit(item, nextActive);
          else if (entry.isFile() && entry.name === 'SKILL.md') onFile(item);
        } catch { /* inaccessible links are reported through the root/package scan */ }
      }
    } finally { directory.closeSync(); }
  };
  visit(realRoot, new Set());
  return { inaccessible, duplicateDirectories, circularLinks };
}

function isProjectSpecificSource(path: string): boolean {
  const home = resolve(process.env.HOME ?? '.');
  let current = resolve(path);
  const pluginRoots = [join(home, '.codex/plugins/cache'), join(home, '.claude/plugins'), join(home, '.gemini/config/plugins'), join(home, '.gemini/extensions')].map(path => resolve(path));
  if (pluginRoots.some(root => current.startsWith(`${root}${sep}`))) return false;
  while (current !== dirname(current)) {
    const marker = join(current, '.git');
    let observedMarker = false;
    try {
      const before = lstatSync(marker);
      observedMarker = true;
      // An ordinary, provably empty directory cannot be a Git repository.
      // Nonempty, linked, file-based (including worktree gitdir), malformed
      // or unreadable markers remain project-specific rather than guessing.
      if (!before.isDirectory() || before.isSymbolicLink()) return current !== home;
      const handle = opendirSync(marker);
      let empty: boolean;
      try { empty = handle.readSync() === null; } finally { handle.closeSync(); }
      const after = lstatSync(marker);
      if (!empty || !after.isDirectory() || after.isSymbolicLink() ||
          before.dev !== after.dev || before.ino !== after.ino ||
          before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) return current !== home;
    } catch (error) {
      // Absence is not evidence of a project. All other uncertainty is.
      if (observedMarker || (error as NodeJS.ErrnoException).code !== 'ENOENT') return current !== home;
    }
    current = dirname(current);
  }
  return false;
}

export function parseManifest(file: string, scanBudget?: { bytesRead: number }): { name: string; description: string } {
  const stat = lstatSync(file);
  if (scanBudget && scanBudget.bytesRead + stat.size > PACKAGE_LIMITS.aggregateScanBytes) throw new Error('Aggregate scan byte limit exceeded.');
  const bytes = readBounded(file, PACKAGE_LIMITS.manifestBytes, stat);
  if (scanBudget) scanBudget.bytesRead += bytes.byteLength;
  const text = bytes.toString('utf8');
  const match = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\s*\r?\n|$)/);
  if (!match) throw new Error('SKILL.md must start with YAML frontmatter.');
  const doc = parseDocument(match[1] ?? '', { uniqueKeys: true });
  if (doc.errors.length) throw new Error('SKILL.md frontmatter is invalid YAML.');
  const value = doc.toJS() as Record<string, unknown>;
  const name = value?.name;
  const description = value?.description;
  if (typeof name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64) throw new Error('Manifest name must use lowercase letters, digits, and single hyphens (max 64 characters).');
  if (name !== basename(dirname(file))) throw new Error('Manifest name must match the skill directory name.');
  if (typeof description !== 'string' || !description.trim() || description.length > 1024) throw new Error('Manifest description must contain 1–1024 characters.');
  return { name, description };
}

function packageFiles(skillDir: string, totalByteLimit = PACKAGE_LIMITS.totalBytes, scanBudget?: { bytesRead: number }): { files: SkillFile[]; secret: boolean } {
  const realRoot = realpathSync(skillDir);
  const found: SkillFile[] = [];
  let secret = false;
  let bytesRead = 0;
  let entries = 0;
  const visit = (dir: string, active: Set<string>): void => {
    if (active.size > PACKAGE_LIMITS.depth) throw new Error('Package directory depth limit exceeded.');
    const physical = realpathSync(dir);
    if (active.has(physical)) return;
    const relDir = relative(realRoot, physical);
    if (relDir === '..' || relDir.startsWith(`..${sep}`)) { secret = true; return; }
    const nextActive = new Set(active).add(physical);
    const directory = opendirSync(dir);
    try {
      for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
        if (++entries > PACKAGE_LIMITS.entries) throw new Error('Package entry count limit exceeded.');
        const item = join(dir, entry.name);
        const rel = relative(skillDir, item).split(sep).join('/');
        if(hasReviewedRuleReferenceMarker([{path:rel}]))throw new Error('Reserved standalone rule marker cannot be a skill.');
        if (entry.isDirectory() && omittedDirectory.has(entry.name)) continue;
        if (rel.length > PACKAGE_LIMITS.pathLength) throw new Error('Package path length limit exceeded.');
        if (sensitivePath.test(rel)) { secret = true; continue; }
        if (!entry.isDirectory() && !entry.isFile() && !entry.isSymbolicLink()) throw new Error(`Special file excluded from package: ${rel}`);
        try {
          if (entry.isSymbolicLink()) { secret = true; continue; }
          if (entry.isDirectory()) visit(item, nextActive);
          else if (entry.isFile()) {
            const physicalFile = realpathSync(item);
            const fileRel = relative(realRoot, physicalFile);
            if (fileRel === '..' || fileRel.startsWith(`..${sep}`)) { secret = true; continue; }
            const stat = lstatSync(item);
            if (scanBudget && scanBudget.bytesRead + stat.size > PACKAGE_LIMITS.aggregateScanBytes) throw new Error('Aggregate scan byte limit exceeded.');
            if (stat.size > PACKAGE_LIMITS.fileBytes || bytesRead + stat.size > totalByteLimit) throw new Error('Package file or total byte limit exceeded.');
            if (rel.length > PACKAGE_LIMITS.pathLength) throw new Error('Package path length limit exceeded.');
            if (found.length >= PACKAGE_LIMITS.files) throw new Error('Package file count limit exceeded.');
            const content = readBounded(item, PACKAGE_LIMITS.fileBytes, stat);
            bytesRead += content.byteLength;
            if (scanBudget) scanBudget.bytesRead += content.byteLength;
            const mode = stat.mode & 0o111 ? 1 : 0;
            const classification = classifySkillFile(rel, mode);
            if (classification !== 'binary') {
              if (content.includes(0)) throw new Error(`Binary file excluded from package: ${rel}`);
              let text: string;
              try { text = new TextDecoder('utf-8', { fatal: true }).decode(content); }
              catch { throw new Error(`Malformed UTF-8 excluded from package: ${rel}`); }
              if (sensitiveContent.test(text)) { secret = true; continue; }
            }
            found.push({ path: rel, sha256: hash(content), size: content.byteLength, mode, classification });
          }
        } catch (error) {
          if (error instanceof Error && /limit exceeded|ingestion limit|changed while it was being read|Malformed UTF-8|Special file excluded/.test(error.message)) throw error;
          secret = true;
        }
      }
    } finally { directory.closeSync(); }
  };
  visit(skillDir, new Set());
  found.sort((a, b) => a.path.localeCompare(b.path));
  if (!found.some(file => file.path === 'SKILL.md')) secret = true;
  return { files: found, secret };
}

export function parseGitSource(source: string): { repository: string; branch?: string; path?: string } | undefined {
  const github = source.match(/^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?(?:\/tree\/([^/]+)(?:\/(.*))?)?\/?$/i);
  const gitlab = source.match(/^https:\/\/gitlab\.com\/(.+?)(?:\.git)?(?:\/-\/tree\/([^/]+)(?:\/(.*))?)?\/?$/i);
  const provider = github ? { host: 'github.com', project: github[1], branch: github[2], path: github[3] } : gitlab ? { host: 'gitlab.com', project: gitlab[1], branch: gitlab[2], path: gitlab[3] } : undefined;
  if (provider) return { repository: `https://${provider.host}/${provider.project}.git`, ...(provider.branch ? { branch: provider.branch } : {}), ...(provider.path ? { path: provider.path } : {}) };
  return /^(?:https:\/\/|ssh:\/\/|git@)/i.test(source) && source.endsWith('.git') ? { repository: source } : undefined;
}

/** Bound the private clone including Git metadata; never traverse symlink entries.
 * Git atomically publishes metadata from regular lock files and packed-refs.new.
 * If one of those listed temporary files disappears during a periodic sample,
 * restart the entire sample to account for its renamed destination. Repeated
 * changes fail closed within three attempts. Other lookup errors, including
 * permissions or a vanished ordinary entry, remain fatal. Existing symlink
 * entries are not followed. The final post-process scan is strict.
 */
export function temporaryBytes(root: string, limit: number, duringGit = false, statEntry: (path: string) => Stats = lstatSync): number {
  const attempts = duringGit ? 3 : 1;
  let entries = 0;
  sample: for (let attempt = 0; attempt < attempts; attempt++) {
    const pending = [root];
    let bytes = 0;
    while (pending.length) {
      const directory = pending.pop()!;
      const directoryStat = statEntry(directory);
      if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new Error('Git temporary directory changed during storage accounting.');
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (++entries > PACKAGE_LIMITS.scanEntries) return limit + 1;
        const path = join(directory, entry.name);
        let stat: Stats;
        try { stat = statEntry(path); }
        catch (error) {
          const parts = relative(root, path).split(sep);
          const transientGitFile = parts.length > 1 && parts[0] === '.git' &&
            (entry.name.endsWith('.lock') || (parts.length === 2 && entry.name === 'packed-refs.new'));
          if (duringGit && attempt + 1 < attempts && (error as NodeJS.ErrnoException).code === 'ENOENT' && entry.isFile() && transientGitFile) continue sample;
          throw error;
        }
        if (stat.isDirectory()) pending.push(path);
        else if (stat.isFile()) { bytes += stat.size; if (bytes > limit) return bytes; }
      }
    }
    return bytes;
  }
  throw new Error('Git temporary storage accounting could not complete a bounded sample.');
}

function boundedGit(args: string[], temporaryRoot: string, timeoutMs: number): Promise<void> {
  const maxBytes = 25_000_000;
  return new Promise((resolvePromise, rejectPromise) => {
    const gitConfig = join(tmpdir(), `harness-buddy-git-${randomUUID()}.config`);
    writeFileSync(gitConfig, '', { mode: 0o600, flag: 'w' });
    // The temporary clone is discarded, so automatic housekeeping is unnecessary.
    // Git can detach auto-maintenance and mutate .git/objects after the parent
    // exits. Disable it for these invocations only, with non-detach fallbacks
    // for older Git GC, so the final strict storage scan remains authoritative.
    const child = spawn('git', [
      '-c', 'maintenance.auto=false', '-c', 'maintenance.autoDetach=false',
      '-c', 'gc.auto=0', '-c', 'gc.autoDetach=false', ...args
    ], { stdio: 'ignore', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: gitConfig } });
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearInterval(guard);
      clearTimeout(timeout);
      rmSync(gitConfig, { force: true });
      if (error) rejectPromise(error); else resolvePromise();
    };
    const guard = setInterval(() => {
      try { if (temporaryBytes(temporaryRoot, maxBytes, true) > maxBytes) { child.kill('SIGKILL'); finish(new Error('Git source exceeds the 25 MB temporary-storage limit.')); } }
      catch (error) { child.kill('SIGKILL'); finish(error instanceof Error ? error : new Error('Unable to enforce Git temporary-storage limit.')); }
    }, 100);
    const timeout = setTimeout(() => { child.kill('SIGKILL'); finish(new Error('Git source operation timed out.')); }, timeoutMs);
    child.on('error', error => finish(error));
    child.on('close', code => {
      if (settled) return;
      if (code !== 0) { finish(new Error(`Git source operation failed (exit ${code ?? 'unknown'}).`)); return; }
      try {
        // A fast process can finish between interval ticks. Check the same cap
        // on the completed clone before allowing any package ingestion.
        if (temporaryBytes(temporaryRoot, maxBytes) > maxBytes) finish(new Error('Git source exceeds the 25 MB temporary-storage limit.'));
        else finish();
      } catch (error) { finish(error instanceof Error ? error : new Error('Unable to enforce Git temporary-storage limit.')); }
    });
  });
}

export function packageMatches(path: string, expected: SkillFile[], sha256: string): boolean {
  try {
    const current = packageFiles(path);
    const version = expected.some(file => file.mode !== undefined) ? 2 : 1;
    const matches = version === 2 ? JSON.stringify(current.files) === JSON.stringify(expected) : current.files.length === expected.length && current.files.every((file, index) => file.path === expected[index]?.path && file.sha256 === expected[index]?.sha256 && file.size === expected[index]?.size);
    return !current.secret && matches && packageHash(current.files, version) === sha256;
  } catch { return false; }
}

export function scanSkills(cwd = process.cwd(), rootOverrides?: { path: string; harness: string; provenance?: PackageProvenance }[], excludedPaths: string[] = []): ScanResult {
  const roots: { path: string; harness: string; provenance?: PackageProvenance }[] = rootOverrides ?? rootsForScan(cwd);
  const exclusionFile = join(dataHome(), 'excluded-roots.txt');
  const savedExclusions = existsSync(exclusionFile) ? readFileSync(exclusionFile, 'utf8').split(/\r?\n/).map(path => path.trim()).filter(Boolean) : [];
  const exclusions = [...new Set([...excludedPaths, ...savedExclusions, ...(process.env.HARNESS_BUDDY_EXCLUDED_ROOTS ?? '').split(delimiter).filter(Boolean)].map(path => {
    const absolute = resolve(path);
    try { return realpathSync(absolute); } catch { return absolute; }
  }))];
  const skills: DiscoveredSkill[] = [];
  const inaccessible: string[] = [];
  const incompleteReasons: string[] = [];
  let duplicateDirectories = 0;
  let circularLinks = 0;
  const scanBudget = { started: Date.now(), entries: 0 };
  const scanReadBudget = { bytesRead: 0 };
  const physicalSkills = new Set<string>();
  for (const root of roots) {
    if (!exists(root.path)) continue;
    const traversal = walk(root.path, file => {
      let physical: string;
      try { physical = realpathSync(file); } catch { return; }
      if (physicalSkills.has(physical)) return;
      physicalSkills.add(physical);
      const skillDir = dirname(file);
      const errors: string[] = [];
      let details = { name: basename(skillDir), description: '' };
      try { details = parseManifest(file, scanReadBudget); } catch (error) {
        const message = error instanceof Error ? error.message : 'Invalid manifest.';
        errors.push(message);
        if (message.includes('Aggregate scan byte limit')) incompleteReasons.push(message);
      }
      if (details.name === 'harness-buddy') return;
      let packageInfo = { files: [] as SkillFile[], secret: false };
      try { packageInfo = packageFiles(skillDir, PACKAGE_LIMITS.totalBytes, scanReadBudget); }
      catch (error) {
        const message = error instanceof Error ? error.message : 'Package exceeds ingestion limits or contains unsupported files.';
        errors.push(message);
        if (message.includes('Aggregate scan byte limit')) incompleteReasons.push(message);
      }
      if (packageInfo.secret) errors.push('Package contains a credential-like file, link, or secret pattern; excluded from import.');
      const reviewReasons = ['Human review required before synchronising this imported package.'];
      if (isProjectSpecificSource(skillDir)) reviewReasons.push('Project-specific source location.');
      skills.push({
        path: skillDir,
        rootPath: root.path,
        harness: root.harness,
        ...details,
        sha256: packageHash(packageInfo.files, 2),
        files: packageInfo.files,
        valid: errors.length === 0,
        errors,
        reviewReasons,
        provenance: { ...(root.provenance ?? { sourceType: 'local' as const, canonicalSource: `local:${hash(resolve(root.path))}`, acquiredAt: new Date().toISOString(), verification: 'content-hash' as const }), contentHash: packageInfo.files.length ? packageHash(packageInfo.files, 2) : '' }
      });
    }, exclusions, scanBudget);
    inaccessible.push(...traversal.inaccessible);
    incompleteReasons.push(...traversal.inaccessible.filter(reason => /scan (?:limit|entry limit) reached/.test(reason)));
    duplicateDirectories += traversal.duplicateDirectories;
    circularLinks += traversal.circularLinks;
  }
  const seen = new Set<string>();
  let duplicates = 0;
  for (const skill of skills) { if (seen.has(skill.sha256)) duplicates++; else seen.add(skill.sha256); }
  const uniqueIncompleteReasons = [...new Set(incompleteReasons)];
  return { roots: roots.map(root => ({ ...root, exists: exists(root.path), accessible: exists(root.path) && !inaccessible.includes(root.path) })), skills, inaccessible, duplicates, duplicateDirectories, circularLinks, invalid: skills.filter(skill => !skill.valid && !skill.errors.some(error => error.includes('Aggregate scan byte limit'))).length, complete: uniqueIncompleteReasons.length === 0, incompleteReasons: uniqueIncompleteReasons };
}

function exists(path: string): boolean { try { statSync(path); return true; } catch { return false; } }

type SkillImportProgress = (event: { phase: 'item' | 'registry-publish' | 'index-rebuild'; state: 'begin' | 'done'; index?: number; total?: number; fileCount?: number; packageBytes?: number; elapsedMs: number; imported?: number; duplicated?: number; excluded?: number; failed?: number }) => void;
export function importSkills(scan = scanSkills(), home = dataHome(), expectedRevision?: string | null, refuseRegistryRecovery = false, progress?: SkillImportProgress): { discovered: number; imported: number; duplicated: number; excluded: number; failed: number; complete: boolean; incompleteReasons: string[]; skills: SkillRecord[] } {
  const indexExisted = existsSync(join(home, 'index.sqlite'));
  const registry = readRegistry(home, refuseRegistryRecovery);
  const byHash = new Map(registry.skills.map(skill => [skill.sha256, skill]));
  const originalIds = new Set(registry.skills.map(skill => skill.id));
  let imported = 0;
  let duplicated = 0;
  let excluded = 0;
  let failed = 0;
  const transactionId = `transaction-${randomUUID()}`;
  const packageMoves: { staged: string; target: string }[] = [];
  const scannedHashes = new Set<string>();
  for (const [itemIndex, item] of scan.skills.entries()) {
    const itemStarted = performance.now();
    const reportItem = (state: 'begin' | 'done') => { if (itemIndex < 128) try { progress?.({ phase: 'item', state, index: itemIndex + 1, total: scan.skills.length, fileCount: item.files.length, packageBytes: item.files.reduce((total, file) => total + file.size, 0), elapsedMs: Math.round(performance.now() - itemStarted), imported, duplicated, excluded, failed }); } catch { /* Diagnostic observers must not affect import. */ } };
    reportItem('begin');
    try {
    if (!item.valid) { excluded++; continue; }
    const duplicateCopy = scannedHashes.has(item.sha256);
    scannedHashes.add(item.sha256);
    if (duplicateCopy) duplicated++;
    try {
      const existing = byHash.get(item.sha256);
      if (existing) {
        const versionRecord = packageVersionFor(existing, item.provenance ?? { sourceType: 'unknown', canonicalSource: `unknown:${existing.id}`, contentHash: existing.sha256, acquiredAt: new Date().toISOString(), verification: 'content-hash' });
        const contentBound = versionRecord.version === null && (versionRecord.namespace.startsWith('local:') || versionRecord.namespace.startsWith('unknown:'));
        const existingVersion = contentBound
          ? registry.packageVersions.find(version => version.contentId === existing.id && version.version === null && (version.namespace.startsWith('local:') || version.namespace.startsWith('unknown:')))
          : registry.packageVersions.find(version => version.logicalId === versionRecord.logicalId && version.version === versionRecord.version && version.contentId === versionRecord.contentId);
        if (existingVersion) {
          for (const source of versionRecord.provenance) if (!existingVersion.provenance.some(current => current.canonicalSource === source.canonicalSource && current.sourceRevision === source.sourceRevision && current.contentHash === source.contentHash && current.updatePlanId === source.updatePlanId)) existingVersion.provenance.push(source);
        } else {
          mergePackageVersion(registry.packageVersions, versionRecord);
        }
        if (!existing.sources.some(source => source.path === (item.registrationSource?.path ?? item.path))) existing.sources.push({ ...(item.registrationSource ?? { path: item.path, ...(item.harness === 'Git install' ? {} : { rootPath: item.rootPath }), harness: item.harness }), firstSeen: new Date().toISOString() });
        for (const reason of item.reviewReasons) if (!existing.reviewReasons.includes(reason)) existing.reviewReasons.push(reason);
        const projectSpecific = existing.sources.some(source => isProjectSpecificSource(source.path));
        existing.reviewReasons = projectSpecific ? [...new Set([...existing.reviewReasons, 'Project-specific source location.'])] : existing.reviewReasons.filter(reason => reason !== 'Project-specific source location.');
        continue;
      }
      const id = `${item.name}--${item.sha256.slice(0, 16)}`;
      const record: SkillRecord = {
        id, name: item.name, description: item.description, sha256: item.sha256, packageFormatVersion: 2, files: item.files,
        sources: [{ ...(item.registrationSource ?? { path: item.path, ...(item.harness === 'Git install' ? {} : { rootPath: item.rootPath }), harness: item.harness }), firstSeen: new Date().toISOString() }],
        reviewRequired: true, reviewReasons: item.reviewReasons, runtimeTrust: 'untrusted', importedAt: new Date().toISOString()
      };
      const versionRecord = packageVersionFor(record, item.provenance ?? { sourceType: 'unknown', canonicalSource: `unknown:${record.id}`, contentHash: record.sha256, acquiredAt: record.importedAt, verification: 'content-hash' });
      mergePackageVersion([...registry.packageVersions], versionRecord);
      const destination = join(home, 'transactions', transactionId, id, item.name);
      mkdirSync(destination, { recursive: true, mode: 0o700 });
      const sourceRoot = realpathSync(item.path);
      for (const file of item.files) {
        const sourceFile = realpathSync(join(item.path, file.path));
        const sourceRelative = relative(sourceRoot, sourceFile);
        if (sourceRelative === '..' || sourceRelative.startsWith(`..${sep}`)) throw new Error('Skill resource escaped its source package.');
        const target = join(destination, file.path);
        if (relative(destination, target).startsWith(`..${sep}`)) throw new Error('Path traversal in skill package.');
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        // Acquisition may be deliberately read-only. The managed private copy must
        // support the registry transaction's r+ durability sync. Preserve only the
        // already-captured semantic executable bit; never chmod the original source.
        copyFileSync(sourceFile, target, constants.COPYFILE_EXCL);
        chmodSync(target, file.mode === 1 ? 0o700 : 0o600);
      }
      if (packageHash(packageFiles(destination).files, 2) !== item.sha256) throw new Error('Copied skill package hash does not match source.');
      packageMoves.push({ staged: `transactions/${transactionId}/${id}/${item.name}`, target: `library/${id}/${item.name}` });
      registry.skills.push(record);
      mergePackageVersion(registry.packageVersions, versionRecord);
      byHash.set(item.sha256, record);
      imported++;
    } catch {
      failed++;
      rmSync(join(home, 'transactions', transactionId, `${item.name}--${item.sha256.slice(0, 16)}`), { recursive: true, force: true });
    }
    } finally { reportItem('done'); }
  }
  consolidateContentBoundPackageVersions(registry);
  registry.skills.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  let publishRegistry = registry;
  let publishMoves = packageMoves;
  const publishStarted = performance.now();
  try { progress?.({ phase: 'registry-publish', state: 'begin', elapsedMs: 0, imported, duplicated, excluded, failed }); } catch { /* Diagnostic observers must not affect import. */ }
  for (let attempt = 0; ; attempt++) {
    try {
      writeRegistry(publishRegistry, home, expectedRevision, publishMoves.length ? { id: transactionId, moves: publishMoves } : undefined);
      break;
    } catch (error) {
      if (expectedRevision !== undefined || attempt >= 2 || !(error instanceof Error) || !/Registry changed during this operation/.test(error.message)) throw error;
      const latest = readRegistry(home);
      const beforeMerge = new Set(latest.skills.map(skill => skill.id));
      for (const planned of registry.skills) {
        const existing = latest.skills.find(skill => skill.id === planned.id);
        if (existing) {
          if (existing.sha256 !== planned.sha256) throw new Error(`Conflicting package identity during concurrent import: ${planned.id}`);
          for (const source of planned.sources) if (!existing.sources.some(item => item.path === source.path)) existing.sources.push(source);
          existing.reviewReasons = [...new Set([...existing.reviewReasons, ...planned.reviewReasons])];
        } else if (!originalIds.has(planned.id)) latest.skills.push(planned);
        for (const version of publishRegistry.packageVersions) if (version.contentId === planned.id) mergePackageVersion(latest.packageVersions, version);
      }
      const keptMoves: typeof packageMoves = [];
      for (const move of packageMoves) {
        const id = move.target.split('/')[1]!;
        if (beforeMerge.has(id)) {
          rmSync(join(home, move.staged), { recursive: true, force: true });
          imported--; duplicated++;
        } else keptMoves.push(move);
      }
      latest.skills.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      publishRegistry = latest;
      publishMoves = keptMoves;
    }
  }
  try { progress?.({ phase: 'registry-publish', state: 'done', elapsedMs: Math.round(performance.now() - publishStarted), imported, duplicated, excluded, failed }); } catch { /* Diagnostic observers must not affect import. */ }
  if (!publishMoves.length) rmSync(join(home, 'transactions', transactionId), { recursive: true, force: true });
  if (!indexExisted && !refuseRegistryRecovery) {
    const indexStarted = performance.now();
    try { progress?.({ phase: 'index-rebuild', state: 'begin', elapsedMs: 0, imported, duplicated, excluded, failed }); } catch { /* Diagnostic observers must not affect import. */ }
    rebuildIndex(home);
    try { progress?.({ phase: 'index-rebuild', state: 'done', elapsedMs: Math.round(performance.now() - indexStarted), imported, duplicated, excluded, failed }); } catch { /* Diagnostic observers must not affect import. */ }
  }
  return { discovered: scan.skills.length, imported, duplicated, excluded, failed, complete: scan.complete, incompleteReasons: scan.incompleteReasons, skills: registry.skills };
}

function verifySkillPackage(skill: SkillRecord, home: string): { skill: SkillRecord; path: string; content: string; resources: string[] } {
  assertNoIncompleteRestore(home);
  const id = skill.id;
  const path = join(home, 'library', skill.id, skill.name);
  const current = packageFiles(path);
  const version = skill.packageFormatVersion === 2 ? 2 : 1;
  const filesMatch = version === 2 ? JSON.stringify(current.files) === JSON.stringify(skill.files) : current.files.length === skill.files.length && current.files.every((file, index) => file.path === skill.files[index]?.path && file.sha256 === skill.files[index]?.sha256 && file.size === skill.files[index]?.size);
  if (current.secret || !filesMatch || packageHash(current.files, version) !== skill.sha256) throw new RetrievalError('INTEGRITY_FAILURE', `Skill package integrity check failed: ${id}`);
  const manifest = skill.files.find(file => file.path === 'SKILL.md')!;
  const bytes = readBounded(join(path, manifest.path), PACKAGE_LIMITS.manifestBytes);
  if (bytes.byteLength !== manifest.size || hash(bytes) !== manifest.sha256) throw new RetrievalError('INTEGRITY_FAILURE', `Skill package integrity check failed: ${id}`);
  return { skill, path, content: bytes.toString('utf8'), resources: skill.files.filter(file => file.path !== 'SKILL.md').map(file => file.path) };
}

export function getSkill(id: string, home = dataHome(), registry = readRegistryReadOnly(home)): { skill: SkillRecord; path: string; content: string; resources: string[] } {
  assertNoIncompleteRestore(home);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id)) throw new RetrievalError('INVALID_ARGUMENTS', 'Skill content ID is invalid.');
  const skill = registry.skills.find(record => record.id === id);
  if (!skill) throw new RetrievalError('UNKNOWN_PACKAGE', `Unknown skill content ID: ${id}`);
  return verifySkillPackage(skill, home);
}

export function trustedIndexedSkill(id: string, home = dataHome(), logicalId?: string): ReturnType<typeof getSkill> {
  const record = indexedTrustedSkill(id, home);
  if (!record) throw new Error(`Skill is not trusted for runtime use: ${id}`);
  const result = verifySkillPackage(record, home);
  const eligibility = runtimeEligibility(readRegistryReadOnly(home), result.skill, { ...(logicalId ? { logicalId } : {}), integrityVerified: true });
  if (!eligibility.eligible) {
    const code = eligibility.reason === 'untrusted-or-revoked' || eligibility.reason === 'quarantined' ? 'RUNTIME_TRUST_REQUIRED' : eligibility.reason === 'integrity-unverified' ? 'INTEGRITY_FAILURE' : 'PERMISSION_DENIED';
    throw new RetrievalError(code, eligibility.reason === 'untrusted-or-revoked' || eligibility.reason === 'quarantined' ? `Skill is not trusted for runtime use (${eligibility.reason}): ${id}` : `Skill is not available for runtime use (${eligibility.reason}): ${id}`);
  }
  return result;
}

export function trustSkill(id: string, home = dataHome()): SkillRecord {
  const { skill } = getSkill(id, home);
  const registry = readRegistry(home);
  const record = registry.skills.find(item => item.id === id)!;
  record.runtimeTrust = 'trusted';
  record.trustHash = skill.sha256;
  registry.trustPolicy ??= { version: 1, skills: {} };
  registry.trustPolicy.skills[id] = { sha256: skill.sha256, permissions: { instructionLoading: true, supportingResources: false, executableResources: false, privateGithubBackup: false } };
  writeRegistry(registry, home);
  try { recordAuditEvent({ harness: 'admin', category: 'policy', action: 'skill-trust', decision: 'allow', reason: `Trusted skill ${record.id} (${record.sha256.slice(0, 12)}).`, home }); } catch { /* non-blocking */ }
  try { syncSkillVectorIncremental({ id: record.id, name: record.name, description: record.description, sha256: record.sha256, eligible: true }, home); } catch { /* non-blocking */ }
  return record;
}

export function quarantineSkill(id: string, home = dataHome()): SkillRecord {
  const registry = readRegistry(home);
  const skill = registry.skills.find(item => item.id === id);
  if (!skill) throw new Error(`Unknown skill id: ${id}`);
  skill.runtimeTrust = 'quarantined';
  delete skill.trustHash;
  delete skill.syncApprovalHash;
  skill.reviewRequired = true;
  registry.trustPolicy ??= { version: 1, skills: {} };
  registry.trustPolicy.skills[id] = { sha256: skill.sha256, permissions: { instructionLoading: false, supportingResources: false, executableResources: false, privateGithubBackup: false } };
  writeRegistry(registry, home);
  try { recordAuditEvent({ harness: 'admin', category: 'policy', action: 'skill-quarantine', decision: 'deny', reason: `Quarantined skill ${skill.id} (${skill.sha256.slice(0, 12)}).`, home }); } catch { /* non-blocking */ }
  try { syncSkillVectorIncremental({ id: skill.id, name: skill.name, description: skill.description, sha256: skill.sha256, eligible: false }, home); } catch { /* non-blocking */ }
  return skill;
}

export function setSkillPermission(id: string, permission: keyof import('./types.js').SkillPermissions, allowed: boolean, home = dataHome()): SkillRecord {
  const current = getSkill(id, home).skill;
  const registry = readRegistry(home);
  const skill = registry.skills.find(item => item.id === id)!;
  registry.trustPolicy ??= { version: 1, skills: {} };
  registry.trustPolicy.skills[id] = { sha256: current.sha256, permissions: { ...skillPermissions(skill, home, registry.trustPolicy), [permission]: allowed } };
  if (permission === 'instructionLoading') {
    skill.runtimeTrust = allowed ? 'trusted' : 'untrusted';
    if (allowed) skill.trustHash = skill.sha256;
    else delete skill.trustHash;
  }
  if (permission === 'privateGithubBackup' && !allowed) delete skill.syncApprovalHash;
  writeRegistry(registry, home);
  return skill;
}

export function setPreferredSkill(id: string, preferred: boolean, home = dataHome()): void {
  const { skill } = getSkill(id, home);
  if (preferred && !skillPermissions(skill, home).instructionLoading) throw new Error('Only a hash-trusted skill can be preferred.');
  const registry = readRegistry(home);
  registry.trustPolicy ??= { version: 1, skills: {} };
  const next = new Set(registry.trustPolicy.preferredSkills ?? []);
  if (preferred) next.add(id); else next.delete(id);
  registry.trustPolicy.preferredSkills = [...next].sort();
  writeRegistry(registry, home);
}

export function setPreferredPack(name: string, ids: string[], home = dataHome()): void {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || !ids.length) throw new Error('Pack names must be lowercase identifiers and packs must contain at least one skill.');
  const registry = readRegistry(home);
  const unique = [...new Set(ids)];
  for (const id of unique) {
    const { skill } = getSkill(id, home);
    if (!skillPermissions(skill, home).instructionLoading) throw new Error(`Pack member is not hash-trusted: ${id}`);
  }
  registry.trustPolicy ??= { version: 1, skills: {} };
  registry.trustPolicy.preferredPacks ??= {};
  registry.trustPolicy.preferredPacks[name] = unique;
  writeRegistry(registry, home);
}

export function removePreferredPack(name: string, home = dataHome()): void {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new Error('Pack names must be lowercase identifiers.');
  const registry = readRegistry(home);
  if (registry.trustPolicy?.preferredPacks) delete registry.trustPolicy.preferredPacks[name];
  writeRegistry(registry, home);
}

export function approveSkill(id: string, home = dataHome()): SkillRecord {
  const registry: Registry = readRegistry(home);
  const skill = registry.skills.find(record => record.id === id);
  if (!skill) throw new Error(`Unknown skill id: ${id}`);
  getSkill(id, home);
  skill.reviewRequired = false;
  skill.syncApprovalHash = skill.sha256;
  skill.reviewReasons = [];
  registry.trustPolicy ??= { version: 1, skills: {} };
  registry.trustPolicy.skills[id] = { sha256: skill.sha256, permissions: { ...skillPermissions(skill, home, readTrustPolicy(home)), privateGithubBackup: true } };
  writeRegistry(registry, home);
  try { recordAuditEvent({ harness: 'admin', category: 'policy', action: 'skill-sync-approve', decision: 'allow', reason: `Approved skill ${skill.id} for private sync (${skill.sha256.slice(0, 12)}).`, home }); } catch { /* non-blocking */ }
  return skill;
}

export function skillDependencies(id: string, home = dataHome()): string[] {
  const { content } = getSkill(id, home);
  return skillDependenciesFromContent(content);
}

export function skillDependenciesFromContent(content: string): string[] {
  const match = content.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\s*\r?\n|$)/);
  if (!match) return [];
  const value = parseDocument(match[1] ?? '', { uniqueKeys: true }).toJS() as Record<string, unknown>;
  const raw = value.dependencies ?? (typeof value.metadata === 'object' && value.metadata ? (value.metadata as Record<string, unknown>).dependencies : undefined);
  if (typeof raw === 'string') return [raw];
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
}

export type SkillRoutingMetadata = { tags: string[]; stage?: 'plan' | 'investigate' | 'implement' | 'verify'; conflicts: string[] };

export function skillRoutingMetadataFromContent(content: string): SkillRoutingMetadata {
  const match = content.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\s*\r?\n|$)/);
  if (!match) return { tags: [], conflicts: [] };
  const value = parseDocument(match[1] ?? '', { uniqueKeys: true }).toJS() as Record<string, unknown>;
  const metadata = typeof value.metadata === 'object' && value.metadata && !Array.isArray(value.metadata) ? value.metadata as Record<string, unknown> : {};
  const list = (item: unknown): string[] => (Array.isArray(item) ? item : typeof item === 'string' ? [item] : [])
    .filter((entry): entry is string => typeof entry === 'string')
    .map(entry => entry.trim().toLowerCase())
    .filter(entry => /^[a-z0-9]+(?:[ -][a-z0-9]+)*$/.test(entry));
  const stage = metadata.stage;
  return {
    tags: [...new Set(list(metadata.tags ?? metadata.keywords))].slice(0, 32),
    ...(stage === 'plan' || stage === 'investigate' || stage === 'implement' || stage === 'verify' ? { stage } : {}),
    conflicts: [...new Set(list(metadata.conflicts))].slice(0, 32)
  };
}

export function trustedSkill(id: string, home = dataHome(), logicalId?: string): ReturnType<typeof getSkill> {
  const result = getSkill(id, home);
  const eligibility = runtimeEligibility(readRegistryReadOnly(home), result.skill, { ...(logicalId ? { logicalId } : {}), integrityVerified: true });
  if (!eligibility.eligible) {
    const code = eligibility.reason === 'untrusted-or-revoked' || eligibility.reason === 'quarantined' ? 'RUNTIME_TRUST_REQUIRED' : eligibility.reason === 'integrity-unverified' ? 'INTEGRITY_FAILURE' : 'PERMISSION_DENIED';
    throw new RetrievalError(code, eligibility.reason === 'untrusted-or-revoked' || eligibility.reason === 'quarantined' ? `Skill is not trusted for runtime use (${eligibility.reason}): ${id}` : `Skill is not available for runtime use (${eligibility.reason}): ${id}`);
  }
  return result;
}

export function trustedSkillResourcePaths(skill: ReturnType<typeof trustedSkill>, home = dataHome()): string[] {
  return skillResourcePathsForPermissions(skill, skillPermissions(skill.skill, home));
}
// Verify historical publication permissions without granting current trust.
export function skillResourcePathsForPermissions(skill: ReturnType<typeof getSkill>, permissions: { supportingResources: boolean; executableResources: boolean }): string[] {
  return skill.resources.filter(path => resourceAuthorized(skill, path, permissions.supportingResources, permissions.executableResources));
}

function resourceAuthorized(skill: ReturnType<typeof trustedSkill>, path: string, supporting: boolean, executable: boolean): boolean {
  if (!supporting || !skill.resources.includes(path)) return false;
  const metadata = skill.skill.files.find(file => file.path === path);
  const classification = metadata?.classification ?? classifySkillFile(path, 0);
  if (classification === 'binary' || classification === 'unknown') return false;
  const isExecutable = classification === 'executable' || isExecutableResource(path, skill.path);
  return !isExecutable || skill.skill.packageFormatVersion === 2 && executable;
}

export function trustedSkillDirectoryExposure(skill: ReturnType<typeof trustedSkill>, home = dataHome()): boolean {
  const allowed = new Set(trustedSkillResourcePaths(skill, home));
  return skill.resources.every(path => allowed.has(path));
}

export function loadTrustedSkill(id: string, home = dataHome(), logicalId?: string): { formatVersion: 1; id: string; name: string; instructions: string; resourcePaths: string[]; logicalId?: string } {
  const skill = trustedSkill(id, home, logicalId);
  return { formatVersion: 1, id: skill.skill.id, name: skill.skill.name, instructions: skill.content, resourcePaths: trustedSkillResourcePaths(skill, home), ...(logicalId ? { logicalId } : {}) };
}

export function readTrustedSkillResource(id: string, path: string, home = dataHome(), logicalId?: string): string {
  const skill = trustedSkill(id, home, logicalId);
  if (!path || path.includes('\\') || path.split('/').some(part => part === '.' || part === '..') || !skill.resources.includes(path)) throw new RetrievalError('PERMISSION_DENIED', 'Resource path is not declared by the skill package.');
  const target = resolve(skill.path, path);
  if (!target.startsWith(`${resolve(skill.path)}${sep}`)) throw new RetrievalError('PERMISSION_DENIED', 'Resource path is outside the package.');
  const permissions = skillPermissions(skill.skill, home);
  const metadata = skill.skill.files.find(file => file.path === path);
  if (!resourceAuthorized(skill, path, permissions.supportingResources, permissions.executableResources)) throw new RetrievalError('PERMISSION_DENIED', 'Resource access is not approved for this package.');
  if (lstatSync(target).isSymbolicLink() || !realpathSync(target).startsWith(`${realpathSync(skill.path)}${sep}`)) throw new RetrievalError('PERMISSION_DENIED', 'Resource path changed or escaped the package.');
  const resourceStat = lstatSync(target);
  const bytes = readBounded(target, PACKAGE_LIMITS.fileBytes, resourceStat);
  if (!metadata || bytes.byteLength !== metadata.size || hash(bytes) !== metadata.sha256) throw new RetrievalError('INTEGRITY_FAILURE', 'Resource integrity check failed.');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new RetrievalError('UNSUPPORTED_SCHEMA', 'Resource is not valid UTF-8 text.'); }
}

export function registryCounts(registry = readRegistry(), home = dataHome()): Record<string, number> {
  assertNoIncompleteRestore(home);
  const policy = registry.trustPolicy ?? { version: 1 as const, skills: {} };
  return { total: registry.skills.length, pendingReview: registry.skills.filter(skill => skill.reviewRequired || skill.syncApprovalHash !== skill.sha256).length, approvedForSync: registry.skills.filter(skill => skill.syncApprovalHash === skill.sha256 && skillPermissions(skill, home, policy).privateGithubBackup).length, runtimeTrusted: registry.skills.filter(skill => runtimeEligibility(registry, skill).eligible && skillPermissions(skill, home, policy).instructionLoading).length, quarantined: registry.skills.filter(skill => skill.runtimeTrust === 'quarantined').length };
}

async function withScannedSource<T>(source: string, consume: (scan: ScanResult) => T, authored = false, exactGitRevision?: string, transport?: HttpsTransport): Promise<T> {
  let root = resolve(source);
  try { if (statSync(root).isFile() && basename(root) === 'SKILL.md') root = dirname(root); } catch { /* Git URLs are resolved below. */ }
  let temporary: string | undefined;
  let harness = 'Local install';
  let provenance: PackageProvenance | undefined;
  try {
    if (source.startsWith('npm:')) {
      temporary = mkdtempSync(join(tmpdir(), 'harness-buddy-'));
      const { archive, integrity } = await fetchNpmArchiveWithIntegrity(source, transport);
      root = join(temporary, 'package');
      unpackSkillArchive(archive, root);
      harness = 'Npm registry';
      const spec = source.slice(4); const separator = spec.lastIndexOf('@');
      provenance = { sourceType: 'npm', canonicalSource: `npm:${spec.slice(0, separator).toLowerCase()}`, declaredVersion: spec.slice(separator + 1), npmIntegrity: integrity, contentHash: '', acquiredAt: new Date().toISOString(), verification: 'npm-integrity' };
    } else if (/^https:\/\//i.test(source) && /\.(?:tgz|tar|tar\.gz|zip)(?:[?#].*)?$/i.test(source)) {
      temporary = mkdtempSync(join(tmpdir(), 'harness-buddy-'));
      const archive = await fetchPublicHttps(source, undefined, transport);
      root = join(temporary, 'archive');
      unpackSkillArchive(archive, root);
      harness = 'HTTPS archive';
      const archiveUrl = new URL(source); archiveUrl.search = ''; archiveUrl.hash = '';
      provenance = { sourceType: 'archive', canonicalSource: archiveUrl.toString(), contentHash: '', acquiredAt: new Date().toISOString(), verification: 'content-hash' };
    } else if (/^(https:\/\/|ssh:\/\/|git@)/i.test(source)) {
      if (/^(https:\/\/|ssh:\/\/)/i.test(source)) {
        const url = new URL(source);
        if (url.username || url.password || url.search || url.hash) throw new Error('Remote install URLs cannot include embedded credentials, query strings, or fragments.');
      }
      const parsed = parseGitSource(source);
      if (!parsed) throw new Error('Remote install accepts Git URLs or GitHub/GitLab repository and tree URLs.');
      temporary = mkdtempSync(join(tmpdir(), 'harness-buddy-'));
      const branch = parsed.branch;
      const packagePath = parsed.path;
      if (packagePath?.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Remote skill subdirectory is not a safe relative path.');
      const sparse = Boolean(packagePath);
      const repositorySource = process.env.HARNESS_BUDDY_TESTING === '1' && process.env.HARNESS_BUDDY_TEST_GIT_REMOTE ? process.env.HARNESS_BUDDY_TEST_GIT_REMOTE : parsed.repository;
      if (exactGitRevision) {
        if (!/^[a-f0-9]{40,64}$/i.test(exactGitRevision)) throw new Error('Planned Git revision is invalid.');
        await boundedGit(['init', temporary], temporary, 30_000);
        await boundedGit(['-C', temporary, 'remote', 'add', 'origin', repositorySource], temporary, 30_000);
        await boundedGit(['-C', temporary, 'fetch', '--depth', '1', 'origin', exactGitRevision], temporary, 120_000);
        await boundedGit(['-C', temporary, 'checkout', '--detach', 'FETCH_HEAD'], temporary, 30_000);
      } else await boundedGit(['clone', '--depth', '1', ...(sparse ? ['--filter=blob:none', '--sparse'] : []), ...(branch ? ['--branch', branch] : []), repositorySource, temporary], temporary, 120_000);
      if (packagePath) {
        await boundedGit(['-C', temporary, 'sparse-checkout', 'set', packagePath], temporary, 30_000);
        root = join(temporary, packagePath);
        const relativeRoot = relative(temporary, root);
        if (relativeRoot === '..' || relativeRoot.startsWith(`..${sep}`)) throw new Error('GitHub skill subdirectory escapes the temporary clone.');
      } else root = temporary;
      harness = 'Git install';
      const revision = execFileSync('git', ['-C', temporary, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      const repository = parsed.repository.replace(/\.git$/i, '');
      const repoUrl = repository.startsWith('git@github.com:') ? `https://github.com/${repository.slice('git@github.com:'.length)}` : repository.startsWith('git@') ? `https://${repository.split('@').at(-1)!.replace(':', '/')}` : repository.replace(/^ssh:\/\//i, 'https://');
      provenance = { sourceType: 'git', canonicalSource: `${repoUrl}${packagePath ? `/${packagePath}` : ''}`, repository: repoUrl, ...(packagePath ? { subdirectory: packagePath } : {}), ...(branch ? { branchOrTag: branch } : {}), sourceRevision: revision, contentHash: '', acquiredAt: new Date().toISOString(), verification: 'git-revision' };
    }
    const extension = extname(source.replace(/[?#].*$/, '')).toLowerCase();
    if (!temporary && ['.tgz', '.gz', '.tar', '.zip'].includes(extension)) {
      const archiveStat = statSync(root);
      if (!archiveStat.isFile() || archiveStat.size > 25_000_000) throw new Error('Archive source must be a regular file no larger than 25 MB.');
      const bytes = readFileSync(root);
      temporary = mkdtempSync(join(tmpdir(), 'harness-buddy-'));
      root = join(temporary, 'archive');
      unpackSkillArchive(bytes, root);
      harness = 'Local archive';
      provenance = { sourceType: 'archive', canonicalSource: `local:${hash(bytes)}`, contentHash: '', acquiredAt: new Date().toISOString(), verification: 'content-hash' };
    }
    if (!provenance) provenance = { sourceType: authored ? 'authored' : 'local', canonicalSource: `${authored ? 'authored' : 'local'}:${hash(resolve(root))}`, contentHash: '', acquiredAt: new Date().toISOString(), verification: 'content-hash' };
    const scan = scanSkills(process.cwd(), [{ path: root, harness, provenance }]);
    const unavailableRoots = scan.roots.filter(item => !item.exists || !item.accessible).map(item => `Source root is unavailable: ${item.path}`);
    if (unavailableRoots.length) { scan.complete = false; scan.incompleteReasons = [...new Set([...scan.incompleteReasons, ...unavailableRoots])]; }
    for (const skill of scan.skills) if (skill.provenance) skill.provenance = { ...skill.provenance, contentHash: skill.sha256 };
    return consume(scan);
  } finally { if (temporary) removeTree(temporary, { recursive: true, force: true }); }
}

type SourceUpdateReport = { source: string; new: { name: string; id: string; sha256: string }[]; updates: { name: string; currentId: string; candidateId: string; currentSha256: string; candidateSha256: string; trustChanges: false }[]; unchanged: number; excluded: number; complete: boolean; incompleteReasons: string[] };

function sourceUpdateReport(source: string, scan: ScanResult, home: string): SourceUpdateReport {
  const versionsByName = new Map<string, SkillRecord[]>();
  for (const skill of readRegistry(home).skills) versionsByName.set(skill.name, [...(versionsByName.get(skill.name) ?? []), skill]);
  const newPackages: SourceUpdateReport['new'] = [];
  const updates: SourceUpdateReport['updates'] = [];
  let unchanged = 0;
  for (const candidate of scan.skills.filter(skill => skill.valid)) {
    const versions = versionsByName.get(candidate.name) ?? [];
    const id = `${candidate.name}--${candidate.sha256.slice(0, 16)}`;
    if (!versions.length) newPackages.push({ name: candidate.name, id, sha256: candidate.sha256 });
    else if (versions.some(version => version.sha256 === candidate.sha256)) unchanged++;
    else {
      const current = versions.reduce((latest, version) => version.importedAt > latest.importedAt ? version : latest);
      updates.push({ name: candidate.name, currentId: current.id, candidateId: id, currentSha256: current.sha256, candidateSha256: candidate.sha256, trustChanges: false });
    }
  }
  return { source, new: newPackages, updates, unchanged, excluded: scan.invalid, complete: scan.complete, incompleteReasons: scan.incompleteReasons };
}

export async function checkSourceUpdates(source: string, home = dataHome()): Promise<SourceUpdateReport> {
  return withScannedSource(source, scan => sourceUpdateReport(source, scan, home));
}

export async function applySourceUpdates(source: string, home = dataHome()): Promise<SourceUpdateReport & { imported: number; failed: number; runtimeTrust: 'untrusted' }> {
  void source; void home;
  throw new Error('Bulk source update application is disabled. Use an exact-candidate update plan and explicit apply.');
}

export async function installSource(source: string, home = dataHome(), authored = false, canonicalNamespace?: string): Promise<ReturnType<typeof importSkills>> {
  return withScannedSource(source, scan => {
    if (!scan.complete) throw new Error(`Source scan is incomplete: ${scan.incompleteReasons.join('; ')}`);
    if (!scan.skills.length) throw new Error('Source contains no Agent Skills package with a SKILL.md.');
    if (canonicalNamespace) for (const skill of scan.skills) if (skill.provenance) skill.provenance = { ...skill.provenance, canonicalSource: canonicalNamespace };
    return importSkills(scan, home);
  }, authored);
}

export async function installSourceSkill(source: string, candidateId: string, home = dataHome(), canonicalNamespace?: string, publication?: { sha256?: string; expectedRevision?: string | null; sourceRevision?: string; npmIntegrity?: string; declaredVersion?: string; updatePlanId?: string; publish?: (scan: ScanResult) => SkillRecord }, transport?: HttpsTransport): Promise<SkillRecord> {
  return withScannedSource(source, scan => {
    const candidate = scan.skills.find(skill => skill.valid && `${skill.name}--${skill.sha256.slice(0, 16)}` === candidateId);
    if (!candidate) throw new Error(`Skill candidate changed or no longer available: ${candidateId}`);
    if (publication?.sha256 && candidate.sha256 !== publication.sha256) throw new Error('Exact planned candidate bytes are no longer available.');
    if (publication?.sourceRevision && candidate.provenance?.sourceRevision !== publication.sourceRevision) throw new Error('Exact planned Git revision is no longer available.');
    if (publication?.npmIntegrity && candidate.provenance?.npmIntegrity !== publication.npmIntegrity) throw new Error('Exact planned npm archive integrity metadata changed.');
    if (publication?.declaredVersion && candidate.provenance?.declaredVersion !== publication.declaredVersion) throw new Error('Exact planned package version is no longer available.');
    if (publication?.updatePlanId && candidate.provenance) candidate.provenance = { ...candidate.provenance, updatePlanId: publication.updatePlanId };
    if (canonicalNamespace && candidate.provenance) candidate.provenance = { ...candidate.provenance, canonicalSource: canonicalNamespace };
    const selected = { ...scan, skills: [candidate], invalid: 0, duplicates: 0 };
    if (publication?.publish) return publication.publish(selected);
    const result = importSkills(selected, home);
    const installed = result.skills.find(skill => skill.id === candidateId);
    if (!installed) throw new Error(`Skill candidate could not be registered: ${candidateId}`);
    return installed;
  }, false, publication?.sourceRevision, transport);
}

export async function inspectSourceCandidate<T>(source: string, candidateId: string, consume: (candidate: DiscoveredSkill) => T, transport?: HttpsTransport, exactGitRevision?: string): Promise<T> {
  return withScannedSource(source, scan => {
    const candidate = scan.skills.find(skill => skill.valid && `${skill.name}--${skill.sha256.slice(0, 16)}` === candidateId);
    if (!candidate) throw new Error('Exact source candidate is no longer available.');
    return consume(candidate);
  }, false, exactGitRevision, transport);
}

export async function previewSource(source: string, transport?: HttpsTransport): Promise<{ discovered: number; valid: { id: string; name: string; description: string; sha256: string; files: number; reviewReasons: string[]; declaredVersion?: string; sourceRevision?: string; npmIntegrity?: string; verification?: PackageProvenance['verification'] }[]; excluded: { name: string; reasons: string[] }[]; complete: boolean; incompleteReasons: string[] }> {
  // This is a read-only projection, not the scanner or import order. Filesystem
  // traversal order differs across filesystems and can change the bounded CLI
  // preview. Use locale-independent name/identity ordering for all rows.
  const compareText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
  return withScannedSource(source, scan => ({
    discovered: scan.skills.length,
    valid: scan.skills.filter(skill => skill.valid).map(skill => ({ id: `${skill.name}--${skill.sha256.slice(0, 16)}`, name: skill.name, description: skill.description, sha256: skill.sha256, files: skill.files.length, reviewReasons: skill.reviewReasons, ...(skill.provenance?.declaredVersion ? { declaredVersion: skill.provenance.declaredVersion } : {}), ...(skill.provenance?.sourceRevision ? { sourceRevision: skill.provenance.sourceRevision } : {}), ...(skill.provenance?.npmIntegrity ? { npmIntegrity: skill.provenance.npmIntegrity } : {}), ...(skill.provenance?.verification ? { verification: skill.provenance.verification } : {}) })).sort((a, b) => compareText(a.name, b.name) || compareText(a.sha256, b.sha256) || compareText(JSON.stringify(a), JSON.stringify(b))),
    excluded: scan.skills.filter(skill => !skill.valid).map(skill => ({ name: skill.name, reasons: skill.errors })).sort((a, b) => compareText(a.name, b.name) || compareText(JSON.stringify(a.reasons), JSON.stringify(b.reasons))), complete: scan.complete, incompleteReasons: scan.incompleteReasons
  }), false, undefined, transport);
}

function authoredResourceEntries(value: unknown): [string, string][] {
  if (value === undefined) return [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Skill resources must be an object of relative paths to text.');
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 32) throw new Error('A skill may include at most 32 supporting resources.');
  let totalBytes = 0;
  return entries.map(([path, content]) => {
    const parts = path.split('/');
    if (typeof content !== 'string' || path.length > 240 || path.includes('\\') || path.startsWith('/') || /^[A-Za-z]:/.test(path) || /[\u0000-\u001f\u007f]/.test(path) || parts.length > 8 || parts.some(part => !part || part === '.' || part === '..' || ['.git', 'node_modules'].includes(part.toLowerCase())) || path.toLowerCase() === 'skill.md') throw new Error(`Invalid supporting resource path or content: ${path.slice(0, 80)}`);
    const bytes = Buffer.byteLength(content, 'utf8');
    totalBytes += bytes;
    if (bytes > 50_000 || totalBytes > 100_000) throw new Error('Supporting resources are limited to 50 KB each and 100 KB total.');
    return [path, content];
  });
}

export function createSkillSource(name: string, description: string, instructions: string, outputPath: string, resources?: unknown): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64 || !description.trim() || description.length > 1024 || !instructions.trim() || Buffer.byteLength(instructions, 'utf8') > 100_000) throw new Error('Skill name, description, or instructions are invalid. Names use lowercase letters, digits, and hyphens (max 64 characters); description is 1–1024 characters; instructions are 1–100 KB.');
  const resourceFiles = authoredResourceEntries(resources);
  const root = resolve(outputPath);
  if (existsSync(root)) throw new Error(`Skill output already exists: ${root}`);
  mkdirSync(root, { recursive: false, mode: 0o700 });
  try {
    const manifest = `---\nname: ${name}\ndescription: ${JSON.stringify(description.trim())}\n---\n\n`;
    writeFileSync(join(root, 'SKILL.md'), `${manifest}${instructions.trim()}\n`, { flag: 'wx', mode: 0o600 });
    for (const [path, content] of resourceFiles) {
      const destination = resolve(root, path);
      const withinPackage = relative(root, destination);
      if (withinPackage === '..' || withinPackage.startsWith(`..${sep}`)) throw new Error(`Supporting resource escapes the package: ${path}`);
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      writeFileSync(destination, content, { flag: 'wx', mode: 0o600 });
    }
    return root;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

export function createAuthoredSkill(name: string, description: string, instructions: string, home = dataHome(), resources?: unknown): { id: string; name: string; sha256: string; runtimeTrust: SkillRecord['runtimeTrust'] } {
  const parent = join(home, 'authored', randomUUID());
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  try {
    const source = createSkillSource(name, description, instructions, join(parent, name), resources);
    const scan = scanSkills(parent, [{ path: parent, harness: 'Harness-authored', provenance: { sourceType: 'authored', canonicalSource: `authored:${hash(parent)}`, contentHash: '', acquiredAt: new Date().toISOString(), verification: 'content-hash' } }]);
    const candidate = scan.skills.find(skill => skill.path === source);
    if (!candidate?.valid) throw new Error(candidate?.errors.join(' ') || 'Created skill package failed validation.');
    const result = importSkills(scan, home);
    const skill = result.skills.find(item => item.sha256 === candidate.sha256);
    if (!skill) throw new Error('Created skill package could not be registered.');
    return { id: skill.id, name: skill.name, sha256: skill.sha256, runtimeTrust: skill.runtimeTrust };
  } catch (error) {
    rmSync(parent, { recursive: true, force: true });
    throw error;
  }
}
