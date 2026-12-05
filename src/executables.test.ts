import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { findExecutable } from './harness.js';

test('portable executable lookup handles PATH entries and filenames containing spaces', () => {
  const root = mkdtempSync(join(tmpdir(), 'skill manager path '));
  try {
    const bin = join(root, 'bin with spaces');
    mkdirSync(bin);
    const command = join(bin, 'codex');
    writeFileSync(command, '#!/bin/sh\nexit 0\n');
    chmodSync(command, 0o755);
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
