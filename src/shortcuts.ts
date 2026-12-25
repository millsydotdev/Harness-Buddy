import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { nativeHostProcess } from './native_host_process.js';

const ownedMarker = 'harness-buddy-owned-shortcut-v1';
type Platform = 'win32' | 'darwin' | 'linux';

export interface ShortcutEnvironment {
  platform?: Platform;
  path?: string;
  home?: string;
  profileFiles?: string[];
  canonicalPath?: string;
  /** Explicit internal authored fixture only; CLI never accepts this override. */
  windowsFixtureEntryForTest?: string;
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

type ShortcutReceipt={file:string;state:BigIntStats;bytes:Buffer};
function sameFile(a:BigIntStats,b:BigIntStats):boolean{
  return a.isFile()&&b.isFile()&&a.nlink===1n&&b.nlink===1n&&a.ino!==0n&&a.dev===b.dev&&a.ino===b.ino&&a.birthtimeNs===b.birthtimeNs&&a.mode===b.mode&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;
}
function windowsShortcutReceipt(file:string):ShortcutReceipt{
  const path=resolve(file),initial=lstatSync(path,{bigint:true});
  if(!initial.isFile()||initial.isSymbolicLink()||initial.nlink!==1n||initial.size<1n||initial.size>16384n||realpathSync(path)!==path)throw new Error('Windows hb shortcut is not a bounded ordinary canonical file.');
  const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try{
    const before=fstatSync(fd,{bigint:true});
    if(!sameFile(initial,before))throw new Error('Windows hb shortcut changed before read.');
    const bytes=Buffer.alloc(Number(before.size));let read=0;
    while(read<bytes.length){const count=readSync(fd,bytes,read,bytes.length-read,read);if(!count)break;read+=count;}
    const after=fstatSync(fd,{bigint:true}),named=lstatSync(path,{bigint:true});
    if(read!==bytes.length||!sameFile(before,after)||!sameFile(before,named)||realpathSync(path)!==path)throw new Error('Windows hb shortcut changed during read.');
    return {file:path,state:named,bytes};
  }finally{closeSync(fd);}
}
function sameReceipt(a:ShortcutReceipt,b:ShortcutReceipt):boolean{
  return a.file===b.file&&sameFile(a.state,b.state)&&a.bytes.equals(b.bytes);
}
function windowsPathPresent(file:string):boolean{
  try{lstatSync(file);return true;}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error;}
}
function selectedWindowsSlot(canonicalPath:string):string{
  return join(dirname(resolve(canonicalPath)),'hb.ps1');
}
function windowsShortcutParent(slot:string):BigIntStats{
  const path=dirname(slot),row=lstatSync(path,{bigint:true});
  if(!row.isDirectory()||row.isSymbolicLink()||row.ino===0n||realpathSync(path)!==path)throw new Error('Windows hb shortcut parent is not an ordinary canonical directory.');
  return row;
}
function sameParent(a:BigIntStats,b:BigIntStats):boolean{
  return a.isDirectory()&&b.isDirectory()&&a.ino!==0n&&a.dev===b.dev&&a.ino===b.ino&&a.birthtimeNs===b.birthtimeNs&&a.mode===b.mode;
}
function requireWindowsBinding(canonical:string,environment:ShortcutEnvironment,slot:string,parent:BigIntStats,expected:Buffer):void{
  if(!sameParent(parent,windowsShortcutParent(slot))||!Buffer.from(windowsLauncher(canonical,environment)).equals(expected)||!sameParent(parent,windowsShortcutParent(slot)))throw new Error('Windows hb shortcut parent or CLI identity changed.');
}

function ownedShortcut(file: string, canonicalPath: string, platform: Platform, environment:ShortcutEnvironment): boolean {
  try {
    if(platform==='win32')return resolve(file)===selectedWindowsSlot(canonicalPath)&&windowsShortcutReceipt(file).bytes.equals(Buffer.from(windowsLauncher(canonicalPath,environment)));
    const contents = readFileSync(file, 'utf8');
    return contents.includes(ownedMarker) && contents.includes(`exec ${shellQuote(realpathSync(canonicalPath))} "$@"`);
  } catch { return false; }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function installedFiles(directory: string, platform: Platform): string[] {
  return platform === 'win32' ? [join(directory, 'hb.ps1')] : [join(directory, 'hb')];
}

// Exact historical files are removable independently, but not accepted as a current launcher:
// CALL and PowerShell->batch forwarding can reinterpret arbitrary arguments.
function legacyWindowsLaunchers(): string[] {
  const newline = String.fromCharCode(13, 10);
  return [
    [`@rem ${ownedMarker}`, '@if "%~1"=="" goto tui', '@call "%~dp0harness-buddy.cmd" %*', '@exit /b %errorlevel%', ':tui', '@call "%~dp0harness-buddy.cmd" tui', '@exit /b %errorlevel%', ''].join(newline),
    [`# ${ownedMarker}`, String.raw`if ($args.Count -eq 0) { & "$PSScriptRoot\harness-buddy.cmd" tui } else { & "$PSScriptRoot\harness-buddy.cmd" @args }`, 'exit $LASTEXITCODE', ''].join(newline)
  ];
}

function windowsLauncher(canonical: string, environment:ShortcutEnvironment): string {
  if(process.platform!=='win32')throw new Error('Windows hb shortcut qualification requires actual Windows.');
  if(basename(canonical).toLowerCase()!=='harness-buddy.cmd')throw new Error('Windows hb requires the exact installed npm harness-buddy.cmd launcher.');
  // Resolve only the standard, checked npm Node shim; do not execute the
  // batch file at all. The launcher binds this specific Node/CLI identity.
  const launch=nativeHostProcess(resolve(canonical),[]);
  if(launch.args.length!==1)throw new Error('Windows hb could not verify the installed Node CLI entrypoint.');
  // Bind to the CLI entry shipped alongside this running module, not merely
  // any npm package declaring a command with the same name.
  const expected=environment.windowsFixtureEntryForTest??fileURLToPath(new URL('./cli.js',import.meta.url));
  if(realpathSync(expected)!==resolve(expected)||launch.args[0]!==resolve(expected))throw new Error('Windows hb npm launcher does not belong to this exact Harness Buddy CLI entrypoint.');
  const encoded=Buffer.from(JSON.stringify({node:launch.command,entry:launch.args[0]}),'utf8').toString('base64');
  return ([`# ${ownedMarker}-windows-powershell-v2`,`$binding = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')))`,String.raw`
$ErrorActionPreference = 'Stop'
# PowerShell 5.1 does not have ProcessStartInfo.ArgumentList. Quote each
# argument for Windows native argv parsing, not for CMD or PowerShell code.
function ConvertTo-NativeArgument([string]$value) {
  $builder = [Text.StringBuilder]::new()
  [void]$builder.Append('"')
  $slashes = 0
  foreach ($ch in $value.ToCharArray()) {
    if ($ch -eq '\') { $slashes++; continue }
    if ($ch -eq '"') {
      [void]$builder.Append('\' * (2 * $slashes + 1))
      [void]$builder.Append('"')
    } else {
      [void]$builder.Append('\' * $slashes)
      [void]$builder.Append($ch)
    }
    $slashes = 0
  }
  [void]$builder.Append('\' * (2 * $slashes))
  [void]$builder.Append('"')
  return $builder.ToString()
}
if ((Get-Location).Provider.Name -ne 'FileSystem') { throw 'hb requires a filesystem working directory.' }
$nativeArgs = @($binding.entry)
if ($args.Count -eq 0) { $nativeArgs += 'tui' } else { $nativeArgs += @($args) }
$start = [Diagnostics.ProcessStartInfo]::new()
$start.FileName = $binding.node
$start.Arguments = ($nativeArgs | ForEach-Object { ConvertTo-NativeArgument ([string]$_) }) -join ' '
$start.UseShellExecute = $false
$start.WorkingDirectory = (Get-Location).ProviderPath
$child = [Diagnostics.Process]::Start($start)
try { $child.WaitForExit(); exit $child.ExitCode } finally { $child.Dispose() }
`.trim()].join('\r\n')+'\r\n').replace(/(?<!\r)\n/g,'\r\n');
}

function launcherContents(canonical: string, platform: Platform, environment:ShortcutEnvironment): string[] {
  if (platform !== 'win32') return [`#!/bin/sh\n# ${ownedMarker}\nif [ "$#" -eq 0 ]; then set -- tui; fi\nexec ${shellQuote(realpathSync(canonical))} "$@"\n`];
  return [windowsLauncher(canonical,environment)];
}

export function inspectHbShortcut(environment: ShortcutEnvironment = {}): { installed: boolean; command?: string; conflicts: string[] } {
  const platform = platformOf(environment.platform);
  const pathValue = environment.path ?? process.env.PATH ?? '';
  const home = environment.home ?? homedir();
  const canonical = environment.canonicalPath ?? findCommands('harness-buddy', pathValue, platform)[0];
  const conflicts: string[] = [];
  if (!canonical) conflicts.push('Could not find harness-buddy on PATH.');
  const commands = findCommands('hb', pathValue, platform);
  const owned = canonical ? commands.filter(file => ownedShortcut(file, canonical, platform,environment)) : [];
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
  const contents = launcherContents(canonical, platform,environment);
  const originalParent=platform==='win32'?windowsShortcutParent(selectedWindowsSlot(canonical)):undefined;
  const inspection = inspectHbShortcut({ ...environment, platform, path: pathValue, canonicalPath: canonical });
  if (inspection.conflicts.length) throw new Error(`Cannot install hb safely:\n${inspection.conflicts.map(conflict => `- ${conflict}`).join('\n')}`);
  if(platform==='win32'){
    const ps1=selectedWindowsSlot(canonical);
    const expected=Buffer.from(contents[0]!);
    const parent=originalParent!;
    requireWindowsBinding(canonical,environment,ps1,parent,expected);
    if(windowsPathPresent(ps1)){
      const receipt=windowsShortcutReceipt(ps1);
      requireWindowsBinding(canonical,environment,ps1,parent,expected);
      if(!receipt.bytes.equals(expected)||!sameReceipt(receipt,windowsShortcutReceipt(ps1)))throw new Error('Cannot install hb: refusing to overwrite the selected Windows shortcut.');
      return {status:'already-installed',path:ps1};
    }
    // Never open an occupied Windows slot for writing; even an exact older
    // launcher must be explicitly removed. Exclusive create arbitrates an
    // appearance between the absence check and publication.
    requireWindowsBinding(canonical,environment,ps1,parent,expected);
    const fd=openSync(ps1,'wx');
    try{
      writeFileSync(fd,expected);
      const written=fstatSync(fd,{bigint:true});
      requireWindowsBinding(canonical,environment,ps1,parent,expected);
      const receipt=windowsShortcutReceipt(ps1);
      if(!sameFile(written,receipt.state)||!receipt.bytes.equals(expected))throw new Error('Windows hb shortcut identity or bytes differ after exclusive creation.');
    }finally{closeSync(fd);}
    return {status:'installed',path:ps1};
  }
  const preexisting = targetFiles.filter(file => existsSync(file));
  if (preexisting.some(file => !lstatSync(file).isFile() || !ownedShortcut(file, canonical, platform,environment))) {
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
  if (existsSync(join(directory, 'hb'))) throw new Error(`Cannot install hb: refusing to overwrite ${join(directory, 'hb')}.`);
  mkdirSync(directory, { recursive: true });
  const shortcut = join(directory, 'hb');
  writeFileSync(shortcut, contents[0]!, { flag: 'wx', mode: 0o755 });
  chmodSync(shortcut, 0o755);
  return { status: 'installed', path: shortcut };
}

export function removeHbShortcut(environment: ShortcutEnvironment = {}): { status: 'removed' | 'not-installed'; removed: string[] } {
  const platform = platformOf(environment.platform);
  const pathValue = environment.path ?? process.env.PATH ?? '';
  const canonical = environment.canonicalPath ?? findCommands('harness-buddy', pathValue, platform)[0];
  if (!canonical) throw new Error('Cannot verify hb ownership: harness-buddy must be available on PATH.');
  const directory = resolve(canonical, '..');
  if(platform==='win32'){
    const slot=selectedWindowsSlot(canonical),files=[join(dirname(slot),'hb.cmd'),slot];
    // Require selected CLI authority even when removing an exact legacy file.
    const parent=windowsShortcutParent(slot);
    const expected=Buffer.from(windowsLauncher(canonical,environment));
    requireWindowsBinding(canonical,environment,slot,parent,expected);
    const legacy=legacyWindowsLaunchers().map(value=>Buffer.from(value));
    const receipts=files.flatMap((file,index)=>{
      if(!windowsPathPresent(file))return [];
      const receipt=windowsShortcutReceipt(file);
      if(!(receipt.bytes.equals(legacy[index]!)||(index===1&&receipt.bytes.equals(expected))))throw new Error('Cannot remove hb safely: refusing to remove unowned file(s): '+file);
      return [receipt];
    });
    for(const receipt of receipts){
      requireWindowsBinding(canonical,environment,slot,parent,expected);
      if(!sameReceipt(receipt,windowsShortcutReceipt(receipt.file)))throw new Error('Cannot remove hb: shortcut ownership changed.');
      // Named identity is checked immediately before unlink; this is not a
      // cross-process compare-and-delete primitive.
      unlinkSync(receipt.file);
    }
    return {status:receipts.length?'removed':'not-installed',removed:receipts.map(receipt=>receipt.file)};
  }
  const files=installedFiles(directory,platform);
  const existing=files.filter(existsSync);
  const unowned=existing.filter(file=>!ownedShortcut(file,canonical,platform,environment));
  if(unowned.length)throw new Error(`Cannot remove hb safely: refusing to remove unowned file(s): ${unowned.join(', ')}`);
  for(const file of existing){if(!ownedShortcut(file,canonical,platform,environment))throw new Error('Cannot remove hb: shortcut ownership changed.');unlinkSync(file);}
  return { status: existing.length ? 'removed' : 'not-installed', removed: existing };
}

export function handleShortcutCommand(action: string | undefined, environment: ShortcutEnvironment = {}): unknown {
  if (action === 'install') return installHbShortcut(environment);
  if (action === 'remove' || action === 'uninstall') return removeHbShortcut(environment);
  if (action === 'status') return inspectHbShortcut(environment);
  throw new Error('Usage: harness-buddy shortcut install|remove|status');
}
