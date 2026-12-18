import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('cloud checkpoint travels to a different checkout and home without importing configuration', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-cloud-handoff-'));
  try {
    const a = join(dir, 'checkout-a'), b = join(dir, 'checkout-b');
    const source = join(dir, 'state-a'), destination = join(dir, 'state-b');
    const file = join(dir, 'checkpoint.json');
    const git = (...args: string[]) => execFileSync('git', args, { stdio: 'pipe' });
    git('init', a);
    git('-C', a, '-c', 'user.name=Test User', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'Baseline');
    git('clone', '--no-hardlinks', a, b);
    const run = (home: string, ...args: string[]) => spawnSync(process.execPath, ['dist/cli.js', ...args, '--json'], {
      encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home },
    });
    const ok = (r: ReturnType<typeof run>) => { assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
    ok(run(source, 'checkpoint', 'save', '--project', a, '--summary', 'Keyboard verification completed.', '--next', 'Run the touch check.'));
    const exported = ok(run(source, 'cloud-handoff', 'export', '--project', a, '--name', 'example', '--out', file));
    const portable = readFileSync(file, 'utf8');
    assert.ok(!portable.includes(a));
    assert.deepEqual(Object.keys(JSON.parse(portable)).sort(), ['gitSha', 'nextAction', 'project', 'summary', 'version']);
    const restore = (digest: string, ...extra: string[]) =>
      run(destination, 'cloud-handoff', 'restore', '--project', b, '--name', 'example', '--in', file, '--sha256', digest, ...extra);
    assert.notEqual(restore('0'.repeat(64), '--apply').status, 0);
    assert.equal(ok(restore(exported.sha256)).applied, false);
    assert.equal(ok(restore(exported.sha256, '--apply')).applied, true);
    const latest = ok(run(destination, 'checkpoint', 'latest', '--project', b)).checkpoint;
    assert.equal(latest.nextAction, 'Run the touch check.');
    assert.equal(latest.gitSha, exported.gitSha.slice(0, 12));
    assert.equal(ok(restore(exported.sha256, '--apply')).alreadyPresent, true);
    writeFileSync(file, portable.replace('touch', 'remote'));
    assert.notEqual(restore(exported.sha256, '--apply').status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('isolated cloud CLI imports a disposable skill and reads the entire trusted exact-ID body', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-cloud-resource-'));
  try {
    const skill = join(dir, 'skills', 'cloud-checklist');
    mkdirSync(skill, { recursive: true });
    const body = '---\nname: cloud-checklist\ndescription: A disposable cloud checklist.\n---\n\n# Checklist\n\n' +
      'Read and complete the checklist.\n'.repeat(300) + '\nFinal checkpoint marker.\n';
    writeFileSync(join(skill, 'SKILL.md'), body);
    const run = (...args: string[]) => spawnSync(process.execPath, ['dist/cli.js', ...args, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: join(dir, 'empty-user'), CODEX_HOME: join(dir, 'empty-codex'),
        HARNESS_BUDDY_HOME: join(dir, 'cloud-state'), HARNESS_BUDDY_SKILL_ROOTS: join(dir, 'skills') },
    });
    const ok = (r: ReturnType<typeof run>) => { assert.equal(r.status, 0, r.stderr || r.stdout); return JSON.parse(r.stdout); };
    const imported = ok(run('import', '--all'));
    const id = imported.skills.find((item: { name: string }) => item.name === 'cloud-checklist').id;
    assert.notEqual(run('get', id).status, 0);
    ok(run('review', id, '--trust'));
    assert.equal(ok(run('get', id)).content, body);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
