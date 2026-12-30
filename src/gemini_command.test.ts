import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, symlinkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseGeminiCommand, renderGeminiCommand } from './gemini_command.js';
import { importCapability, trustCapability, approveCapabilityActivation, previewCapabilityWiring, wireCapability, restoreWiring } from './capabilities.js';
import { verifyNativeConfigHealth } from './native_config.js';
import { windowsPrivateAcl } from './windows_acl.js';

test('Gemini declarative TOML supports literal and multiline strings, quotes, comments and args without executing tools', () => {
  const prompt = 'Summarize "quoted" notes.\nLiteral C:\\path. {{args}} 😀';
  const encoded = renderGeminiCommand(prompt, '.md', 'Summarize notes');
  assert.deepEqual(parseGeminiCommand(encoded), { prompt, description: 'Summarize notes' });
  assert.deepEqual(parseGeminiCommand('description = \'A literal description\' # comment\nprompt = """\nRead the notes.\n{{args}}"""\n'), { prompt: 'Read the notes.\n{{args}}', description: 'A literal description' });
  assert.deepEqual(parseGeminiCommand("prompt = '''\nA literal \\ path\n'''\n"), { prompt: 'A literal \\ path\n' });
  for (const malformed of ['prompt = 1', 'prompt = "x"\nprompt = "y"', 'prompt = "x"\nunknown = "x"', '[prompt]\nbody = "x"', 'prompt = "unterminated', 'prompt = "x" trailing', 'prompt = ""']) {
    assert.throws(() => parseGeminiCommand(malformed), /Gemini command/);
  }
  for (const unsafe of ['prompt = "!{echo nope}"', 'prompt = "@{private.txt}"', 'prompt = "\\u0021\\u007becho nope}"']) {
    assert.throws(() => parseGeminiCommand(unsafe), /interpolation/);
  }
  assert.throws(() => renderGeminiCommand('!{echo nope}', '.md', ''), /interpolation/);
  assert.equal(verifyNativeConfigHealth('gemini', 'workflow', [{ path: 'wrong.md', content: Buffer.from('Hello') }]).ok, false);
});

test('Gemini prompt and workflow commands wire TOML on correct global/project paths, reconcile checked rollback, and refuse injection', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-gemini-command-')));
  try {
    const library = join(root, 'registry');
    const home = join(root, 'home');
    const project = join(root, 'project');
    for (const dir of [home, project]) mkdirSync(dir);
    for (const [kind, suffix, raw, targetRoot, scope] of [
      ['prompt-command', 'md', 'Summarize notes.\n{{args}}', home, 'global'],
      ['workflow', 'toml', 'description = "Review changes"\nprompt = "Check changes. {{args}}"\n', project, 'project']
    ] as const) {
      const name = kind === 'workflow' ? 'review-notes' : 'summarize-notes';
      const source = join(root, name);
      mkdirSync(source);
      writeFileSync(join(source, 'definition.' + suffix), raw);
      const entry = importCapability(kind, source, { home: library, name, description: 'Authored declarative command fixture.' });
      const target = join(targetRoot, '.gemini/commands', name + '.toml');
      const old = 'prompt = "Existing user command"\n';
      mkdirSync(join(targetRoot, '.gemini/commands'), { recursive: true });
      writeFileSync(target, old);
      assert.throws(() => wireCapability(entry.id, 'gemini', targetRoot, library, scope), /trust|approval/i);
      trustCapability(entry.id, library);
      approveCapabilityActivation(entry.id, library);
      assert.throws(() => previewCapabilityWiring(entry.id, 'gemini', targetRoot, library, scope), /refusing to overwrite/);
      assert.throws(() => wireCapability(entry.id, 'gemini', targetRoot, library, scope), /refusing to overwrite/);
      assert.equal(readFileSync(target, 'utf8'), old);
      rmSync(target);
      if (process.platform !== 'win32') {
        const owner = join(targetRoot, 'owner-' + name + '.toml');
        writeFileSync(owner, old);
        for (const create of [linkSync, symlinkSync]) {
          create(owner, target);
          assert.throws(() => previewCapabilityWiring(entry.id, 'gemini', targetRoot, library, scope), /refusing to overwrite|symlink/);
          assert.throws(() => wireCapability(entry.id, 'gemini', targetRoot, library, scope), /refusing to overwrite|symlink/);
          assert.equal(readFileSync(owner, 'utf8'), old);
          assert.equal(readFileSync(target, 'utf8'), old);
          rmSync(target);
        }
      }
      const plan = previewCapabilityWiring(entry.id, 'gemini', targetRoot, library, scope);
      assert.equal(plan.health.ok, true);
      assert.equal(plan.destinations.some(dest => dest.path === name + '.toml'), true);
      assert.equal(existsSync(target), false);
      const receipt = wireCapability(entry.id, 'gemini', targetRoot, library, scope);
      assert.equal(receipt.health.ok, true);
      assert.equal(parseGeminiCommand(readFileSync(target, 'utf8')).prompt, suffix === 'md' ? raw : 'Check changes. {{args}}');
      assert.equal(existsSync(join(targetRoot, '.gemini/commands', name + '.md')), false);
      const installed = readFileSync(target);
      const installedWindowsOwner = process.platform === 'win32' ? lstatSync(target, { bigint: true }) : undefined;
      const installedWindowsAcl = process.platform === 'win32' ? windowsPrivateAcl(target) : undefined;
      if (installedWindowsOwner) assert.ok(installedWindowsAcl);
      const backup = join(library, 'backups', 'capability-wire-' + receipt.transaction + '.json');
      const confirmation = join(library, 'backups', 'capability-wire-' + receipt.transaction + '.json.confirmed');
      const backupBytes = readFileSync(backup), marker = readFileSync(confirmation);
      rmSync(confirmation);
      assert.throws(() => restoreWiring(receipt.transaction, library, targetRoot), /not confirmed/);
      assert.deepEqual(readFileSync(target), installed);
      writeFileSync(confirmation, marker, { mode: 0o600, flag: 'wx' });
      const legacyHash = JSON.parse(marker.toString('utf8')).snapshotSha256;
      writeFileSync(confirmation, legacyHash);
      // Windows v3 requires a JSON owner/DACL receipt; a raw legacy hash
      // fails at JSON parsing before the POSIX physical-identity check.
      assert.throws(() => restoreWiring(receipt.transaction, library, targetRoot), process.platform === 'win32'
        ? { message: 'Windows native publication confirmation is malformed; explicit review required.' }
        : /not confirmed with physical identity/);
      assert.deepEqual(readFileSync(target), installed);
      writeFileSync(confirmation, marker);
      const repeated = wireCapability(entry.id, 'gemini', targetRoot, library, scope);
      restoreWiring(repeated.transaction, library, targetRoot);
      assert.deepEqual(readFileSync(target), installed);
      writeFileSync(target, old);
      assert.throws(() => restoreWiring(receipt.transaction, library, targetRoot), process.platform === 'win32'
        ? /Windows native file physical owner\/DACL or bytes changed after publication; explicit review required\./
        : /changed after activation/);
      assert.equal(readFileSync(target, 'utf8'), old);
      assert.deepEqual(readFileSync(backup), backupBytes);
      assert.deepEqual(readFileSync(confirmation), marker);
      writeFileSync(target, installed);
      if (installedWindowsOwner) {
        // Windows publication authority uses stable physical identity, DACL,
        // mode, size and exact bytes. A same-file edit whose exact admitted
        // state is restored is eligible for normal rollback; timestamps are
        // intentionally not historical identity.
        const restored = lstatSync(target, { bigint: true });
        assert.equal(restored.dev, installedWindowsOwner.dev);
        assert.equal(restored.ino, installedWindowsOwner.ino);
        assert.equal(restored.birthtimeNs, installedWindowsOwner.birthtimeNs);
        assert.equal(restored.mode, installedWindowsOwner.mode);
        assert.equal(restored.size, installedWindowsOwner.size);
        assert.equal(windowsPrivateAcl(target), installedWindowsAcl);
        restoreWiring(receipt.transaction, library, targetRoot);
        assert.equal(readFileSync(target, 'utf8'), old);
        assert.equal(existsSync(confirmation), false);
        assert.equal(existsSync(backup), false);
      } else {
        // POSIX physical-identity receipts retain the detected edit history.
        assert.throws(() => restoreWiring(receipt.transaction, library, targetRoot), /physical identity changed/);
        assert.deepEqual(readFileSync(target), installed);
        assert.equal(existsSync(confirmation), true);
      }
      rmSync(target); // Explicit fixture-owner cleanup, not automatic rollback.
      const fresh = wireCapability(entry.id, 'gemini', targetRoot, library, scope);
      restoreWiring(fresh.transaction, library, targetRoot);
      assert.equal(existsSync(target), false);
    }
    const source = join(root, 'unsafe-command');
    mkdirSync(source);
    writeFileSync(join(source, 'unsafe.toml'), 'prompt = "!{echo no}"\n');
    const entry = importCapability('prompt-command', source, { home: library, name: 'unsafe-command' });
    trustCapability(entry.id, library);
    approveCapabilityActivation(entry.id, library);
    assert.throws(() => previewCapabilityWiring(entry.id, 'gemini', home, library), /interpolation/);
    assert.throws(() => wireCapability(entry.id, 'gemini', home, library), /interpolation/);
    assert.equal(existsSync(join(home,'.gemini/commands/unsafe-command.toml')), false);
  } finally { rmSync(root, { force: true, recursive: true }); }
});
