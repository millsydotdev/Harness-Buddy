import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'skill-manager-cli-ux-'));
  const cli = join(process.cwd(), 'dist/cli.js');
  const runWithEnv = (extra: NodeJS.ProcessEnv, ...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { encoding: 'utf8', env: { ...process.env, SKILL_MANAGER_HOME: home, ...extra } });
  return { home, run: (...args: string[]) => runWithEnv({}, ...args), runWithEnv };
}

test('grouped help and version work with an unsupported registry', () => {
  const { home, run } = fixture();
  try {
    writeFileSync(join(home, 'registry.json'), '{"version":999,"skills":[]}');
    const help = run('--help');
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Getting started/);
    const contextual = run('packages', '--help');
    assert.equal(contextual.status, 0);
    assert.match(contextual.stdout, /immutable package versions/);
    const jsonHelp = run('packages', '--help', '--json');
    assert.equal(jsonHelp.status, 0);
    assert.match(JSON.parse(jsonHelp.stdout), /immutable package versions/);
    const doctor = run('doctor', '--json');
    assert.equal(doctor.status, 1);
    const diagnosed = JSON.parse(doctor.stdout);
    assert.equal(diagnosed.findings.find((item: { problem: string }) => item.problem.includes('Registry schema'))?.modifiesState, false);
    const preview = JSON.parse(run('setup', '--guided', '--core-only').stdout);
    const apply = run('setup', '--guided', '--core-only', '--apply', '--plan-id', preview.planId);
    assert.notEqual(apply.status, 0);
    assert.equal(readFileSync(join(home, 'registry.json'), 'utf8'), '{"version":999,"skills":[]}');
    const version = run('--version', '--json');
    assert.equal(version.status, 0);
    assert.match(JSON.parse(version.stdout).buildId, /^(?:[a-f0-9]{12}|source-unidentified)-[a-f0-9]{12}$/);
    assert.equal(run('--version').stdout.trim(), JSON.parse(version.stdout).version);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('opt-in installation diagnostics report duplicate PATH entries without running them', () => {
  const { home, runWithEnv } = fixture();
  try {
    const first = join(home, 'bin-a');
    const second = join(home, 'bin-b');
    mkdirSync(first);
    mkdirSync(second);
    for (const directory of [first, second]) {
      const candidate = join(directory, 'skill-manager');
      writeFileSync(candidate, '#!/bin/sh\nexit 99\n');
      chmodSync(candidate, 0o755);
    }
    const result = runWithEnv({ PATH: `${first}${delimiter}${second}` }, 'doctor', '--installations', '--json');
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout).installations;
    assert.equal(report.pathCandidates.length, 2);
    assert.equal(report.duplicateCount, 1);
    assert.match(report.runningCli, /dist[\\/]cli\.js$/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('interactive summaries respect a narrow terminal and NO_COLOR', t => {
  if (process.platform === 'win32') return t.skip('Windows is outside the supported platform matrix.');
  const { home } = fixture();
  try {
    const library = join(home, 'table-library');
    mkdirSync(join(library, 'portable-table'), { recursive: true });
    writeFileSync(join(library, 'portable-table', 'SKILL.md'), '---\nname: portable-table\ndescription: A table formatting fixture.\n---\n\nSynthetic content.\n');
    const cli = join(process.cwd(), 'dist/cli.js');
    const env = { ...process.env, SKILL_MANAGER_HOME: home };
    const preview = spawnSync(process.execPath, [cli, 'setup', '--guided', '--library', library], { encoding: 'utf8', env });
    const plan = JSON.parse(preview.stdout);
    const apply = spawnSync(process.execPath, [cli, 'setup', '--guided', '--library', library, '--apply', '--plan-id', plan.planId], { encoding: 'utf8', env });
    assert.equal(apply.status, 0, apply.stderr);
    const script = [
      'import errno, fcntl, os, pty, struct, sys, termios',
      'pid, master = pty.fork()',
      'if pid == 0:',
      '    env = os.environ.copy()',
      '    env["SKILL_MANAGER_HOME"] = sys.argv[3]',
      '    env["NO_COLOR"] = "1"',
      '    os.execve(sys.argv[1], [sys.argv[1], sys.argv[2], "packages", "list"], env)',
      'fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 42, 0, 0))',
      'output = bytearray()',
      'while True:',
      '    try: chunk = os.read(master, 4096)',
      '    except OSError as error:',
      '        if error.errno == errno.EIO: break',
      '        raise',
      '    if not chunk: break',
      '    output.extend(chunk)',
      '_, status = os.waitpid(pid, 0)',
      'sys.stdout.buffer.write(output)',
      'sys.exit(os.waitstatus_to_exitcode(status))'
    ].join('\n');
    const result = spawnSync('python3', ['-c', script, process.execPath, cli, home], { encoding: 'utf8', env });
    if ((result.error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return t.skip('Python PTY helper is unavailable.');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /packages: 1/);
    assert.match(result.stdout, /portable-table/);
    assert.doesNotMatch(result.stdout, /\u001b\[/);
    assert.ok(result.stdout.split(/\r?\n/).every(line => line.length <= 42), 'output exceeded the configured terminal width');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('redirected status and guided setup preview are machine-readable and read-only', () => {
  const { home, run } = fixture();
  try {
    const statusHome = join(home, 'status-data');
    const status = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(process.cwd(), 'dist/cli.js'), 'status'], { encoding: 'utf8', env: { ...process.env, SKILL_MANAGER_HOME: statusHome } });
    assert.equal(status.status, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).contentCount, 0);
    assert.equal(existsSync(statusHome), false, 'status created the data home');
    const plan = run('setup', '--guided', '--core-only');
    assert.equal(plan.status, 0, plan.stderr);
    const parsed = JSON.parse(plan.stdout);
    assert.equal(parsed.action, 'preview');
    assert.equal(parsed.trustChanges, 0);
    assert.equal(parsed.core.initialize, true);
    assert.equal(existsSync(join(home, 'registry.json')), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('guided setup apply rejects a stale preview', () => {
  const { home, run } = fixture();
  try {
    const preview = JSON.parse(run('setup', '--guided', '--core-only').stdout);
    writeFileSync(join(home, 'registry.json'), '{"version":4,"skills":[],"capabilities":[],"packageVersions":[]}');
    const apply = run('setup', '--guided', '--core-only', '--apply', '--plan-id', preview.planId);
    assert.notEqual(apply.status, 0);
    assert.match(apply.stderr, /stale|does not match/i);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('guided setup configures only an explicitly selected harness in isolated state', () => {
  const { home, runWithEnv } = fixture();
  try {
    const bin = join(home, 'fake-bin');
    const codexHome = join(home, 'synthetic-codex');
    mkdirSync(bin);
    mkdirSync(codexHome);
    writeFileSync(join(codexHome, 'config.toml'), 'theme = "dark"\n');
    const fakeCodex = join(bin, 'codex');
    writeFileSync(fakeCodex, '#!/bin/sh\nif [ "$1 $2" = "mcp list" ]; then printf "[]"; fi\n');
    chmodSync(fakeCodex, 0o755);
    const environment = { HOME: home, CODEX_HOME: codexHome, PATH: bin };
    const preview = runWithEnv(environment, 'setup', '--guided', '--harness', 'codex');
    assert.equal(preview.status, 0, preview.stderr);
    const plan = JSON.parse(preview.stdout);
    assert.deepEqual(plan.harnesses, ['codex']);
    assert.equal(existsSync(join(codexHome, 'AGENTS.md')), false);
    const apply = runWithEnv(environment, 'setup', '--guided', '--harness', 'codex', '--apply', '--plan-id', plan.planId);
    assert.equal(apply.status, 0, apply.stderr);
    assert.equal(JSON.parse(apply.stdout).applied, true);
    assert.equal(existsSync(join(codexHome, 'AGENTS.md')), true);
    assert.equal(existsSync(join(codexHome, 'hooks.json')), true);
    assert.equal(readFileSync(join(codexHome, 'config.toml'), 'utf8'), 'theme = "dark"\n');
  } finally { rmSync(home, { recursive: true, force: true }); }
});
