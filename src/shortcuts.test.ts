import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, test } from 'node:test';
import { inspectHbShortcut, installHbShortcut, removeHbShortcut, type ShortcutEnvironment } from './shortcuts.js';

const temporary: string[] = [];
function fixture(platform: 'linux' | 'darwin' | 'win32' = 'linux'): { environment: ShortcutEnvironment; bin: string; canonical: string } {
  const root = mkdtempSync(join(tmpdir(), 'hb-shortcut-'));
  temporary.push(root);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const canonical = join(bin, platform === 'win32' ? 'harness-buddy.cmd' : 'harness-buddy');
  writeFileSync(canonical, platform === 'win32' ? '@echo off\r\n' : '#!/usr/bin/env node\nconsole.log(JSON.stringify({args:process.argv.slice(2),cwd:process.cwd()}));\n');
  if (platform !== 'win32') chmodSync(canonical, 0o755);
  return { environment: { platform, path: `${bin}${platform === 'win32' ? ';' : delimiter}${join(root, 'other')}`, home: root, profileFiles: [], canonicalPath: canonical }, bin, canonical };
}

afterEach(() => {
  for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true });
});

test('installs an optional POSIX hb launcher that forwards arguments and preserves project cwd', () => {
  const { environment, bin } = fixture();
  const project = join(temporary.at(-1)!, 'project');
  mkdirSync(project);
  const result = installHbShortcut(environment);
  assert.equal(result.status, 'installed');
  assert.equal(inspectHbShortcut(environment).installed, true);
  const defaultInvocation = spawnSync(join(bin, 'hb'), [], { cwd: project, encoding: 'utf8' });
  assert.equal(defaultInvocation.status, 0, defaultInvocation.stderr);
  assert.deepEqual(JSON.parse(defaultInvocation.stdout), { args: ['tui'], cwd: realpathSync(project) });
  const invoked = spawnSync(join(bin, 'hb'), ['tui', '--snapshot', 'two words'], { cwd: project, encoding: 'utf8' });
  assert.equal(invoked.status, 0, invoked.stderr);
  assert.deepEqual(JSON.parse(invoked.stdout), { args: ['tui', '--snapshot', 'two words'], cwd: realpathSync(project) });
  const alias = join(temporary.at(-1)!, 'project-alias');
  symlinkSync(project, alias, 'dir');
  const aliased = spawnSync(join(bin, 'hb'), ['tui', '--snapshot', 'two words'], { cwd: alias, encoding: 'utf8' });
  assert.equal(aliased.status, 0, aliased.stderr);
  assert.deepEqual(JSON.parse(aliased.stdout), { args: ['tui', '--snapshot', 'two words'], cwd: realpathSync(project) });
  assert.equal(installHbShortcut(environment).status, 'already-installed');
  assert.equal(removeHbShortcut(environment).status, 'removed');
  assert.equal(existsSync(join(bin, 'hb')), false);
});

test('updates an owned legacy launcher to open the TUI by default', () => {
  const { environment, bin } = fixture();
  installHbShortcut(environment);
  const shortcut = join(bin, 'hb');
  const current = readFileSync(shortcut, 'utf8');
  writeFileSync(shortcut, current.replace('if [ "$#" -eq 0 ]; then set -- tui; fi\n', ''));
  assert.equal(installHbShortcut(environment).status, 'updated');
  assert.equal(installHbShortcut(environment).status, 'already-installed');
  const invoked = spawnSync(shortcut, [], { encoding: 'utf8' });
  assert.equal(invoked.status, 0, invoked.stderr);
  assert.deepEqual(JSON.parse(invoked.stdout).args, ['tui']);
});

test('macOS uses the same removable POSIX launcher', () => {
  const { environment, bin } = fixture('darwin');
  assert.equal(installHbShortcut(environment).status, 'installed');
  assert.match(readFileSync(join(bin, 'hb'), 'utf8'), /^#!\/bin\/sh/);
  assert.equal(removeHbShortcut(environment).status, 'removed');
});

test('refuses PATH command conflicts without replacing the existing executable', () => {
  const { environment, bin } = fixture();
  const conflict = join(bin, 'hb');
  writeFileSync(conflict, '#!/bin/sh\nexit 0\n');
  chmodSync(conflict, 0o755);
  assert.throws(() => installHbShortcut(environment), /existing hb command is on PATH/);
  assert.match(readFileSync(conflict, 'utf8'), /exit 0/);
});

test('refuses aliases and functions declared in recognized shell profiles', () => {
  const { environment } = fixture();
  const profile = join(environment.home!, '.zshrc');
  writeFileSync(profile, 'hb() { echo another-tool; }\n');
  environment.profileFiles = [profile];
  assert.throws(() => installHbShortcut(environment), /shell alias or function named hb/);
  assert.equal(existsSync(join(environment.home!, 'bin', 'hb')), false);
});

test('creates Windows command and PowerShell forwarders without changing the shell profile', () => {
  const { environment, bin } = fixture('win32');
  const result = installHbShortcut(environment);
  assert.equal(result.status, 'installed');
  const cmd = readFileSync(join(bin, 'hb.cmd'), 'utf8');
  const ps1 = readFileSync(join(bin, 'hb.ps1'), 'utf8');
  assert.match(cmd, /harness-buddy-owned-shortcut-v1/);
  assert.match(cmd, /if "%~1"=="" goto tui/);
  assert.match(cmd, /harness-buddy\.cmd" tui/);
  assert.match(cmd, /harness-buddy\.cmd.*%\*/);
  assert.match(ps1, /\$args\.Count -eq 0.*harness-buddy\.cmd" tui/);
  assert.match(ps1, /harness-buddy\.cmd.*@args/);
  assert.match(ps1, /\r\n/);
  assert.equal(inspectHbShortcut(environment).installed, true);
  assert.deepEqual(removeHbShortcut(environment).removed.sort(), [join(bin, 'hb.cmd'), join(bin, 'hb.ps1')].sort());
  assert.equal(existsSync(join(bin, 'hb.cmd')), false);
});

test('does not remove a shortcut-looking file it cannot prove it owns', () => {
  const { environment, bin } = fixture('win32');
  const foreign = join(bin, 'hb.cmd');
  writeFileSync(foreign, '@echo another application\r\n');
  assert.throws(() => removeHbShortcut(environment), /refusing to remove unowned/);
  assert.match(readFileSync(foreign, 'utf8'), /another application/);
});
