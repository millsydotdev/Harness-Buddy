import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { homedir } from 'node:os';

const ownedMarker = 'harness-buddy-owned-shortcut-v1';
type Platform = 'win32' | 'darwin' | 'linux';

export interface ShortcutEnvironment {
  platform?: Platform;
  path?: string;
  home?: string;
  profileFiles?: string[];
  canonicalPath?: string;
}

function platformOf(value?: string): Platform {
  if (value === 'win32' || value === 'darwin' || value === 'linux') return value;
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';
}

function candidates(directory: string, name: string, platform: Platform): string[] {
  return platform === 'win32'
    ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`, `${name}.com`, `${name}.ps1`].map(file => join(directory, file))
    : [join(directory, name)];
}

function findCommands(name: string, pathValue: string, platform: Platform): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const directory of pathValue.split(platform === 'win32' ? ';' : delimiter)) {
    if (!directory) continue;
    for (const file of candidates(directory, name, platform)) {
      const key = platform === 'win32' ? file.toLowerCase() : file;
      if (seen.has(key) || !existsSync(file)) continue;
      try {
        if (!statSync(file).isFile()) continue;
        if (platform !== 'win32' && (statSync(file).mode & 0o111) === 0) continue;
        seen.add(key);
        found.push(resolve(file));
      } catch { /* An unreadable PATH entry is not an executable candidate. */ }
    }
  }
  return found;
}

function shellProfiles(home: string, platform: Platform): string[] {
  if (platform === 'win32') return [
    join(home, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'),
    join(home, 'Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1'),
    join(home, '.config', 'powershell', 'profile.ps1')
  ];
  return [
    join(home, '.bashrc'), join(home, '.bash_profile'), join(home, '.profile'),
    join(home, '.zshrc'), join(home, '.zprofile'), join(home, '.config', 'fish', 'config.fish'),
    join(home, '.config', 'fish', 'functions', 'hb.fish')
  ];
}

function profileConflict(files: string[], platform: Platform): string | undefined {
  const pattern = platform === 'win32'
    ? /^\s*(?:function\s+global:|function\s+script:|function\s+)?hb\b|^\s*(?:set-alias|new-alias)\s+hb\b|\$function:hb\b/i
    : /^\s*(?:alias\s+hb\s*=|function\s+hb\b|hb\s*\(\s*\)|abbr\s+(?:-[^\n]*\s)?hb\b)/;
  for (const file of files) {
    try {
      const lines = readFileSync(file, 'utf8').split(/\r?\n/);
      if (lines.some(line => !line.trimStart().startsWith('#') && pattern.test(line))) return file;
    } catch { /* Missing or unreadable profiles do not contain a discoverable declaration. */ }
  }
  return undefined;
}

function ownedShortcut(file: string, canonicalPath: string, platform: Platform): boolean {
  try {
    const contents = readFileSync(file, 'utf8');
    return contents.includes(ownedMarker) && (platform === 'win32' || contents.includes(`exec ${shellQuote(realpathSync(canonicalPath))} "$@"`));
  } catch { return false; }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function installedFiles(directory: string, platform: Platform): string[] {
  return platform === 'win32' ? [join(directory, 'hb.cmd'), join(directory, 'hb.ps1')] : [join(directory, 'hb')];
}

function launcherContents(canonical: string, platform: Platform): string[] {
  if (platform !== 'win32') return [`#!/bin/sh\n# ${ownedMarker}\nif [ "$#" -eq 0 ]; then set -- tui; fi\nexec ${shellQuote(realpathSync(canonical))} "$@"\n`];
  const newline = String.fromCharCode(13, 10);
  return [
    [`@rem ${ownedMarker}`, '@if "%~1"=="" goto tui', '@call "%~dp0harness-buddy.cmd" %*', '@exit /b %errorlevel%', ':tui', '@call "%~dp0harness-buddy.cmd" tui', '@exit /b %errorlevel%', ''].join(newline),
    [`# ${ownedMarker}`, String.raw`if ($args.Count -eq 0) { & "$PSScriptRoot\harness-buddy.cmd" tui } else { & "$PSScriptRoot\harness-buddy.cmd" @args }`, 'exit $LASTEXITCODE', ''].join(newline)
  ];
}

export function inspectHbShortcut(environment: ShortcutEnvironment = {}): { installed: boolean; command?: string; conflicts: string[] } {
  const platform = platformOf(environment.platform);
  const pathValue = environment.path ?? process.env.PATH ?? '';
  const home = environment.home ?? homedir();
  const canonical = environment.canonicalPath ?? findCommands('harness-buddy', pathValue, platform)[0];
  const conflicts: string[] = [];
  if (!canonical) conflicts.push('Could not find harness-buddy on PATH.');
  const commands = findCommands('hb', pathValue, platform);
  const owned = canonical ? commands.filter(file => ownedShortcut(file, canonical, platform)) : [];
  const unowned = commands.filter(file => !owned.includes(file));
  for (const file of unowned) conflicts.push(`An existing hb command is on PATH: ${file}`);
  const profile = profileConflict(environment.profileFiles ?? shellProfiles(home, platform), platform);
  if (profile) conflicts.push(`A shell alias or function named hb is declared in ${profile}`);
  return { installed: Boolean(canonical && owned.length && !unowned.length), ...(owned[0] ? { command: owned[0] } : {}), conflicts };
}

export function installHbShortcut(environment: ShortcutEnvironment = {}): { status: 'installed' | 'updated' | 'already-installed'; path: string } {
  const platform = platformOf(environment.platform);
  const pathValue = environment.path ?? process.env.PATH ?? '';
  const canonical = environment.canonicalPath ?? findCommands('harness-buddy', pathValue, platform)[0];
  if (!canonical) throw new Error('Cannot install hb: harness-buddy must be available on PATH.');
  const directory = resolve(canonical, '..');
  const targetFiles = installedFiles(directory, platform);
  const contents = launcherContents(canonical, platform);
  const inspection = inspectHbShortcut({ ...environment, platform, path: pathValue, canonicalPath: canonical });
  const preexisting = targetFiles.filter(file => existsSync(file));
  if (inspection.conflicts.length) throw new Error(`Cannot install hb safely:\n${inspection.conflicts.map(conflict => `- ${conflict}`).join('\n')}`);
  if (preexisting.some(file => !lstatSync(file).isFile() || !ownedShortcut(file, canonical, platform))) {
    throw new Error(`Cannot install hb: refusing to overwrite ${preexisting.join(', ')}.`);
  }
  if (preexisting.length) {
    const unchanged = targetFiles.every((file, index) => existsSync(file) && readFileSync(file, 'utf8') === contents[index]);
    if (unchanged) return { status: 'already-installed', path: targetFiles[0]! };
    for (const [index, file] of targetFiles.entries()) {
      writeFileSync(file, contents[index]!, { flag: preexisting.includes(file) ? 'w' : 'wx', mode: 0o755 });
    }
    return { status: 'updated', path: targetFiles[0]! };
  }
  if (platform !== 'win32' && existsSync(join(directory, 'hb'))) throw new Error(`Cannot install hb: refusing to overwrite ${join(directory, 'hb')}.`);
  mkdirSync(directory, { recursive: true });
  if (platform !== 'win32') {
    const shortcut = join(directory, 'hb');
    writeFileSync(shortcut, contents[0]!, { flag: 'wx', mode: 0o755 });
    chmodSync(shortcut, 0o755);
    return { status: 'installed', path: shortcut };
  }
  const cmd = join(directory, 'hb.cmd');
  const ps1 = join(directory, 'hb.ps1');
  try {
    writeFileSync(cmd, contents[0]!, { flag: 'wx' });
    writeFileSync(ps1, contents[1]!, { flag: 'wx' });
  } catch (error) {
    for (const file of [cmd, ps1]) if (existsSync(file) && ownedShortcut(file, canonical, platform)) unlinkSync(file);
    throw error;
  }
  return { status: 'installed', path: cmd };
}

export function removeHbShortcut(environment: ShortcutEnvironment = {}): { status: 'removed' | 'not-installed'; removed: string[] } {
  const platform = platformOf(environment.platform);
  const pathValue = environment.path ?? process.env.PATH ?? '';
  const canonical = environment.canonicalPath ?? findCommands('harness-buddy', pathValue, platform)[0];
  if (!canonical) throw new Error('Cannot verify hb ownership: harness-buddy must be available on PATH.');
  const directory = resolve(canonical, '..');
  const files = installedFiles(directory, platform);
  const existing = files.filter(existsSync);
  const unowned = existing.filter(file => !ownedShortcut(file, canonical, platform));
  if (unowned.length) throw new Error(`Cannot remove hb safely: refusing to remove unowned file(s): ${unowned.join(', ')}`);
  for (const file of existing) unlinkSync(file);
  return { status: existing.length ? 'removed' : 'not-installed', removed: existing };
}

export function handleShortcutCommand(action: string | undefined, environment: ShortcutEnvironment = {}): unknown {
  if (action === 'install') return installHbShortcut(environment);
  if (action === 'remove' || action === 'uninstall') return removeHbShortcut(environment);
  if (action === 'status') return inspectHbShortcut(environment);
  throw new Error('Usage: harness-buddy shortcut install|remove|status');
}
