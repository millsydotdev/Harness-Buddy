import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { findCursorAgentExecutable, findExecutable } from './harness.js';

test('portable executable lookup handles PATH entries and filenames containing spaces', () => {
  const root = mkdtempSync(join(tmpdir(), 'harness buddy path '));
  try {
    const bin = join(root, 'bin with spaces');
    mkdirSync(bin);
    const nativeWindows=process.platform==='win32';
    const command = join(bin, nativeWindows?'codex.cmd':'codex');
    writeFileSync(command, nativeWindows?'@echo off\r\nexit /b 0\r\n':'#!/bin/sh\nexit 0\n');
    if(!nativeWindows)chmodSync(command, 0o755);
    assert.equal(findExecutable('codex', { PATH: bin }, process.platform), command);
    assert.equal(findExecutable('missing-codex', { PATH: bin }, process.platform), undefined);
    const configured = join(root, 'configured codex');
    writeFileSync(configured, 'shim');
    assert.equal(findExecutable('codex', { PATH: '', CODEX_CLI_PATH: configured }, 'win32'), configured);
    const windowsShim = join(bin, 'codex.cmd');
    writeFileSync(windowsShim, '@echo off');
    assert.equal(findExecutable('codex', { PATH: bin, PATHEXT: '.CMD' }, 'win32'), windowsShim);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Cursor candidate lookup refuses unrelated generic agents and invalid explicit overrides', () => {
  const root = mkdtempSync(join(tmpdir(), 'harness buddy cursor '));
  try {
    const generic = join(root, 'agent');
    const authored = join(root, 'cursor-selected');
    writeFileSync(generic, 'unrelated candidate');
    writeFileSync(authored, 'operator-selected candidate');
    chmodSync(generic, 0o755);
    chmodSync(authored, 0o755);
    const env = { PATH: root };
    assert.equal(findCursorAgentExecutable(env, 'linux'), undefined);
    assert.equal(findCursorAgentExecutable({ ...env, HARNESS_BUDDY_CURSOR_AGENT_PATH: authored }, 'linux'), authored);
    assert.equal(findCursorAgentExecutable({ ...env, HARNESS_BUDDY_CURSOR_AGENT_PATH: 'relative-agent' }, 'linux'), undefined);
    const legacy = join(root, 'cursor-agent');
    writeFileSync(legacy, 'named candidate');
    chmodSync(legacy, 0o755);
    assert.equal(findCursorAgentExecutable(env, 'linux'), legacy);
    assert.equal(findCursorAgentExecutable({ ...env, HARNESS_BUDDY_CURSOR_AGENT_PATH: join(root, 'missing') }, 'linux'), undefined);
    if (process.platform !== 'win32') {
      const vendor = join(root, 'vendor');
      const pathBin = join(root, 'path');
      mkdirSync(vendor);
      mkdirSync(pathBin);
      const target = join(vendor, 'cursor-agent');
      writeFileSync(target, 'named symlink target');
      chmodSync(target, 0o755);
      const link = join(pathBin, 'agent');
      symlinkSync(target, link);
      assert.equal(findCursorAgentExecutable({ PATH: pathBin }, 'linux'), link);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
