import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import type { DiscoveredSkill, Registry, ScanResult, SkillRecord } from './types.js';
import { readRegistry, rebuildIndex, writeRegistry } from './store.js';
import { skillGapReport, skillImportPlan, skillInventoryReport, watchSkillInventory } from './skill_inventory.js';

const homes: string[] = [];
const temp = () => { const path = realpathSync(mkdtempSync(join(tmpdir(), 'skill-inventory-'))); homes.push(path); return path; };
afterEach(() => { for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true }); });

function discovered(name: string, sha256: string, valid = true): DiscoveredSkill {
  return { path: `/external/${name}`, rootPath: '/external', harness: 'Codex', name, description: `${name} skill`, sha256, files: [], valid, errors: valid ? [] : ['Invalid manifest.'], reviewReasons: [] };
}
function scan(skills: DiscoveredSkill[]): ScanResult {
  return { roots: [{ path: '/external', harness: 'Codex', exists: true, accessible: true }], skills, inaccessible: [], duplicates: 0, duplicateDirectories: 0, circularLinks: 0, invalid: skills.filter(skill => !skill.valid).length, complete: true, incompleteReasons: [] };
}
function record(name: string, sha256: string, path = `/external/${name}`): SkillRecord {
  return { id: `${name}--${sha256.slice(0, 16)}`, name, description: `${name} skill`, sha256, files: [], sources: [{ path, harness: 'Codex', firstSeen: new Date(0).toISOString() }], reviewRequired: true, reviewReasons: [], runtimeTrust: 'untrusted', importedAt: new Date(0).toISOString() };
}
const emptyRegistry = (): Registry => ({ version: 4, skills: [], capabilities: [], packageVersions: [] });

test('inventory compares hashes and reports invalid, changed, duplicate, and compatibility state', () => {
  const existing = record('changed', 'a'.repeat(64));
  const managed = record('managed', 'b'.repeat(64));
  const report = skillInventoryReport(scan([
    discovered('new-skill', 'c'.repeat(64)),
    discovered('changed', 'd'.repeat(64)),
    discovered('managed', 'b'.repeat(64)),
    discovered('bad-skill', 'e'.repeat(64), false),
    discovered('duplicate', 'f'.repeat(64)),
    discovered('duplicate', 'f'.repeat(64))
  ]), { ...emptyRegistry(), skills: [existing, managed] });
  assert.deepEqual(report.packages.map(item => item.state), ['new', 'changed', 'managed', 'invalid', 'new', 'duplicate']);
  assert.equal(report.counts.changed, 1);
  assert.equal(report.counts.duplicates, 1);
  const codex = report.harnesses.find(row => row.id === 'codex')!;
  assert.equal(codex.skillSupport, 'native');
  assert.equal(typeof codex.detected, 'boolean');
  assert.equal(typeof codex.connected, 'boolean');
  assert.equal(typeof codex.liveVerified, 'boolean');
  const overlap = discovered('overlap-skill', 'f'.repeat(64));
  const nestedOverlap = { ...overlap, path: '/external/nested/overlap-skill', rootPath: '/external/nested' };
  const overlapping = skillInventoryReport({
    ...scan([overlap, nestedOverlap]),
    roots: [
      { path: '/external', harness: 'Codex', exists: true, accessible: true },
      { path: '/external/nested', harness: 'Codex', exists: true, accessible: true }
    ]
  }, emptyRegistry());
  assert.deepEqual(overlapping.packages.map(item => item.state), ['new', 'duplicate']);
  const inaccessible = { ...scan([]), roots: [{ path: '/external/blocked', harness: 'Codex', exists: true, accessible: false }], inaccessible: ['/external/blocked'] };
  const blocked = skillInventoryReport(inaccessible, emptyRegistry());
  assert.equal(blocked.counts.inaccessibleRoots, 1);
  assert.equal(blocked.alerts[0]?.kind, 'inaccessible');
});

test('candidate import plan binds package hash, source path, and registry revision', () => {
  const candidate = discovered('new-skill', 'c'.repeat(64));
  const first = skillImportPlan(scan([candidate]), 'new-skill--cccccccccccccccc', emptyRegistry(), 'revision-a');
  const second = skillImportPlan(scan([candidate]), 'new-skill--cccccccccccccccc', emptyRegistry(), 'revision-b');
  assert.notEqual(first.planId, second.planId);
  assert.equal(first.permissionsGranted, false);
  assert.throws(() => skillImportPlan(scan([candidate]), 'new-skill--cccccccccccccccc', { ...emptyRegistry(), skills: [record('new-skill', candidate.sha256)] }, 'revision-a'), /already managed/);
  assert.throws(() => skillImportPlan(scan([discovered('new-skill', 'd'.repeat(64))]), 'new-skill--cccccccccccccccc', emptyRegistry(), 'revision-a'), /unavailable or invalid/);
});

test('gap report lists development areas and existing library candidates without acquiring them', () => {
  const home = temp();
  writeRegistry(emptyRegistry(), home);
  rebuildIndex(home);
  const report = skillGapReport(scan([discovered('accessibility-testing-expert', 'a'.repeat(64)), discovered('review-agent', 'b'.repeat(64)), discovered('debugging-guide', 'c'.repeat(64))]), home);
  assert.deepEqual(report.areas.map(area => area.id), ['testing', 'code-review', 'debugging', 'typescript-node', 'mcp-api', 'data-integrity', 'architecture', 'security', 'frontend', 'release']);
  assert.equal(report.areas[0]!.detected, false);
  assert.equal(report.areas[1]!.detected, true);
  assert.equal(report.areas[2]!.detected, true);
  assert.match(report.basis, /do not acquire or trust/);
});

test('watch reports a new finding once and exits cleanly when aborted', async () => {
  const oldHome = process.env.HARNESS_BUDDY_HOME;
  const home = temp();
  process.env.HARNESS_BUDDY_HOME = home;
  writeRegistry(emptyRegistry(), home);
  rebuildIndex(home);
  const controller = new AbortController();
  let calls = 0, scans = 0;
  const finding = discovered('new-skill', 'c'.repeat(64));
  try {
    await watchSkillInventory({ intervalMs: 10, signal: controller.signal, scan: () => {
      scans++;
      if (scans === 4) controller.abort();
      return scan(scans === 1 ? [] : [finding]);
    }, onChange: (report, initial) => {
      calls++;
      assert.equal(initial, false);
      assert.equal(report.alerts.length, 1);
      assert.equal(report.alerts[0]?.kind, 'new');
    } });
  } finally {
    if (oldHome === undefined) delete process.env.HARNESS_BUDDY_HOME;
    else process.env.HARNESS_BUDDY_HOME = oldHome;
  }
  assert.equal(scans, 4);
  assert.equal(calls, 1);
});

test('watch abort during observed report does not install a late interval wait', async () => {
  const oldHome = process.env.HARNESS_BUDDY_HOME;
  const home = temp();
  process.env.HARNESS_BUDDY_HOME = home;
  writeRegistry(emptyRegistry(), home);
  rebuildIndex(home);
  const controller = new AbortController();
  const add = EventTarget.prototype.addEventListener.bind(controller.signal);
  let lateListeners = 0, calls = 0;
  Object.defineProperty(controller.signal, 'addEventListener', { value: (...args: Parameters<EventTarget['addEventListener']>) => {
    if (controller.signal.aborted && args[0] === 'abort') lateListeners++;
    return add(...args);
  } });
  try {
    await watchSkillInventory({ intervalMs: 10, signal: controller.signal,
      scan: () => scan([discovered('new-skill', 'c'.repeat(64))]), onChange: async (_report, initial) => {
        assert.equal(initial, true);
        calls++;
        controller.abort();
      } });
  } finally {
    if (oldHome === undefined) delete process.env.HARNESS_BUDDY_HOME;
    else process.env.HARNESS_BUDDY_HOME = oldHome;
  }
  assert.equal(calls, 1);
  assert.equal(lateListeners, 0);
});

test('CLI candidate import rejects stale content and imports exact content without granting trust', () => {
  const root = temp();
  const home = join(root, 'home');
  const data = join(root, 'data');
  const cwd = join(root, 'project');
  const skillDir = join(root, 'skills', 'new-skill');
  mkdirSync(home); mkdirSync(cwd); mkdirSync(skillDir, { recursive: true });
  writeRegistry(emptyRegistry(), data);
  rebuildIndex(data);
  const manifest = '---\nname: new-skill\ndescription: A test package.\n---\n\nInstructions.\n';
  const manifestPath = join(skillDir, 'SKILL.md');
  writeFileSync(manifestPath, manifest);
  const codexActual=join(root,'codex-actual'),codexAlias=join(root,'codex-alias');
  mkdirSync(codexActual);writeFileSync(join(codexActual,'AGENTS.override.md'),'Unselected authored owner.\n');
  if(process.platform!=='win32')symlinkSync(codexActual,codexAlias);
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME:process.platform==='win32'?codexActual:codexAlias, HARNESS_BUDDY_HOME: data, HARNESS_BUDDY_SKILL_ROOTS: join(root, 'skills') };
  const cli = join(process.cwd(), 'dist/cli.js');
  const run = (args: string[]) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`${result.stderr}\n${result.stdout}`);
    return result.stdout;
  };
  const scanned = JSON.parse(run(['scan', '--json'])) as { skills: { name: string; sha256: string }[] };
  const found = scanned.skills.find(skill => skill.name === 'new-skill');
  assert.ok(found, JSON.stringify(scanned));
  const candidateId = `${found.name}--${found.sha256.slice(0, 16)}`;
  const plan = JSON.parse(run(['import', '--candidate', candidateId, '--dry-run', '--json']));
  assert.equal(plan.name, 'new-skill');
  writeFileSync(manifestPath, `${manifest}\nChanged.\n`);
  const stale = spawnSync(process.execPath, [cli, 'import', '--candidate', plan.candidateId, '--apply', '--plan-id', plan.planId, '--json'], { cwd, env, encoding: 'utf8' });
  assert.notEqual(stale.status, 0);
  writeFileSync(manifestPath, manifest);
  const fresh = JSON.parse(run(['import', '--candidate', plan.candidateId, '--dry-run', '--json']));
  const imported = JSON.parse(run(['import', '--candidate', fresh.candidateId, '--apply', '--plan-id', fresh.planId, '--json']));
  assert.equal(imported.imported, 1);
  const record = readRegistry(data).skills[0]!;
  assert.equal(record.runtimeTrust, 'untrusted');
  assert.equal(record.trustHash, undefined);
  assert.equal(readRegistry(data).trustPolicy?.skills[record.id], undefined);
  const afterScan = JSON.parse(run(['scan', '--json'])) as { inventory: { counts: { new: number }; alerts: unknown[] } };
  assert.equal(afterScan.inventory.counts.new, 0);
  assert.equal(afterScan.inventory.alerts.length, 0);
  const status = JSON.parse(run(['status', '--skills', '--json'])) as { skillInventory: { schemaVersion: number }; skillGaps: { areas: unknown[] } };
  assert.equal(status.skillInventory.schemaVersion, 1);
  assert.equal(status.skillGaps.areas.length, 10);
  assert.equal(readFileSync(join(codexActual,'AGENTS.override.md'),'utf8'),'Unselected authored owner.\n');
});
