import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
import { getSkill, importSkills, parseManifest, scanSkills } from './skills.js';
import { searchIndex } from './store.js';

const temporaryDirectories: string[] = [];
const temp = (): string => {
  const path = mkdtempSync(join(tmpdir(), 'skill-manager-test-'));
  temporaryDirectories.push(path);
  return path;
};
afterEach(() => { for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true }); });

function createSkill(root: string, directory: string, name: string, description: string, extra: Record<string, string> = {}): string {
  const target = join(root, directory);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${description}\n`);
  for (const [path, content] of Object.entries(extra)) {
    mkdirSync(dirname(join(target, path)), { recursive: true });
    writeFileSync(join(target, path), content);
  }
  return target;
}

test('parses Agent Skills metadata and rejects invalid folder names', () => {
  const root = temp();
  const skill = createSkill(root, 'pdf-analysis', 'pdf-analysis', 'Extract tables from PDF documents.');
  assert.deepEqual(parseManifest(join(skill, 'SKILL.md')), { name: 'pdf-analysis', description: 'Extract tables from PDF documents.' });
  const invalid = createSkill(root, 'Wrong_Name', 'Wrong_Name', 'Bad name');
  assert.throws(() => parseManifest(join(invalid, 'SKILL.md')));
});

test('imports complete packages, deduplicates identical content, rebuilds FTS, and stays idempotent', () => {
  const root = temp();
  const one = createSkill(root, 'skills/paper-summary', 'paper-summary', 'Summarize research papers.', { 'references/style.md': 'Keep citations attached to claims.\n', 'assets/template.md': 'Summary template\n' });
  const two = createSkill(root, 'duplicate/paper-summary', 'paper-summary', 'Summarize research papers.', { 'references/style.md': 'Keep citations attached to claims.\n', 'assets/template.md': 'Summary template\n' });
  const home = join(temp(), 'data');
  const scan = scanSkills(root, [{ path: root, harness: 'fixture' }]);
  assert.equal(scan.skills.length, 2);
  assert.equal(scan.duplicates, 1);
  const result = importSkills(scan, home);
  assert.equal(result.imported, 1);
  assert.equal(result.duplicated, 1);
  const skill = result.skills[0]!;
  assert.deepEqual(getSkill(skill.id, home).resources.sort(), ['assets/template.md', 'references/style.md']);
  assert.equal(readFileSync(join(home, 'library', skill.id, skill.name, 'references/style.md'), 'utf8'), 'Keep citations attached to claims.\n');
  assert.equal(searchIndex('citations claims', 5, home)[0]?.id, skill.id);
  const repeated = importSkills(scan, home);
  assert.equal(repeated.imported, 0);
  assert.equal(repeated.duplicated, 1);
  assert.equal(repeated.skills[0]?.sources.length, 2);
  assert.equal(one.split('/').at(-1), two.split('/').at(-1));
});

test('keeps distinct skills with a shared name and excludes invalid or secret-bearing packages', () => {
  const root = temp();
  createSkill(root, 'one/shared-name', 'shared-name', 'First description.');
  createSkill(root, 'two/shared-name', 'shared-name', 'Different instructions.');
  createSkill(root, 'bad-name', 'Bad_Name', 'Invalid Agent Skills name.');
  createSkill(root, 'secret-skill', 'secret-skill', 'Contains a credential file.', { 'references/.env': 'synthetic placeholder' });
  const home = join(temp(), 'data');
  const scan = scanSkills(root, [{ path: root, harness: 'fixture' }]);
  assert.equal(scan.skills.length, 4);
  assert.equal(scan.invalid, 2);
  const result = importSkills(scan, home);
  assert.equal(result.imported, 2);
  assert.equal(result.excluded, 2);
  assert.equal(new Set(result.skills.map(skill => skill.id)).size, 2);
});

test('bounds symlink traversal to the configured root and avoids cycles', () => {
  const root = temp();
  const outside = temp();
  createSkill(root, 'safe-skill', 'safe-skill', 'A safe skill.');
  createSkill(outside, 'outside-skill', 'outside-skill', 'Outside the root.');
  symlinkSync(join(root, 'safe-skill'), join(root, 'safe-skill', 'loop'), 'dir');
  symlinkSync(outside, join(root, 'outside'), 'dir');
  const scan = scanSkills(root, [{ path: root, harness: 'fixture' }]);
  assert.deepEqual(scan.skills.map(skill => skill.name), ['safe-skill']);
  assert.equal(scan.circularLinks, 1);
  const home = join(temp(), 'data');
  const result = importSkills(scan, home);
  assert.equal(result.imported, 1);
  assert.throws(() => getSkill('../../outside', home), /Invalid skill id/);
});

test('marks skills from project Git repositories for review before sync', () => {
  const project = temp();
  mkdirSync(join(project, '.git'));
  const root = join(project, '.agents', 'skills');
  createSkill(root, 'project-only', 'project-only', 'Instructions for this project.');
  const scan = scanSkills(project, [{ path: root, harness: 'project' }]);
  assert.ok(scan.skills[0]?.reviewReasons.includes('Project-specific source location.'));
});

test('CLI JSON output stays machine-readable', () => {
  const home = join(temp(), 'data');
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'init', '--json'], { encoding: 'utf8', env: { ...process.env, SKILL_MANAGER_HOME: home } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { initialized: true, dataHome: home });
  const error = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'unknown', '--json'], { encoding: 'utf8', env: { ...process.env, SKILL_MANAGER_HOME: home } });
  assert.equal(error.status, 1);
  assert.deepEqual(JSON.parse(error.stderr), { error: 'Unknown command: unknown' });
});
