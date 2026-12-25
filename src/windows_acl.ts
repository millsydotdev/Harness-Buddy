import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

type AclRequest={path:string;kind:'file'|'directory';children?:boolean;optional?:boolean};
const absent=(error:unknown)=>(error as NodeJS.ErrnoException).code==='ENOENT';
const WINDOWS=process.platform==='win32';
const maxConfigBytes=2*1024*1024;

// Literal machine PowerShell/.NET operator only. Paths and security descriptors
// are data in a bounded JSON environment value; no caller input becomes code.
// No account data, profiles, third-party modules or diagnostic ACL output.
const script=String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$req=Microsoft.PowerShell.Utility\ConvertFrom-Json -InputObject $env:HB_WINDOWS_ACL_REQUEST
$current=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$allowed=@($current,'S-1-5-18','S-1-5-32-544')
$sections=[System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Group -bor [System.Security.AccessControl.AccessControlSections]::Access
function PrivateAcl([string]$path,[string]$kind,[bool]$children) {
  $root=[System.IO.Path]::GetPathRoot($path)
  $drive=[System.IO.DriveInfo]::new($root)
  if($drive.DriveType -ne [System.IO.DriveType]::Fixed -or $drive.DriveFormat -ne 'NTFS'){throw 'Unqualified volume'}
  $attributes=[System.IO.File]::GetAttributes($path)
  if(($attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0){throw 'Linked target'}
  $directory=($attributes -band [System.IO.FileAttributes]::Directory) -ne 0
  if(($kind -eq 'directory') -ne $directory){throw 'Changed target kind'}
  if($directory){$security=[System.IO.Directory]::GetAccessControl($path,$sections)}
  else{$security=[System.IO.File]::GetAccessControl($path,$sections)}
  if(-not $security.AreAccessRulesCanonical){throw 'Noncanonical access rules'}
  $sddl=$security.GetSecurityDescriptorSddlForm($sections)
  $raw=[System.Security.AccessControl.RawSecurityDescriptor]::new($sddl)
  if($null -eq $raw.Owner -or $allowed -notcontains $raw.Owner.Value -or
     ($raw.ControlFlags -band [System.Security.AccessControl.ControlFlags]::DiscretionaryAclPresent) -eq 0 -or
     $null -eq $raw.DiscretionaryAcl){throw 'Unqualified owner or missing DACL'}
  $inheritedCurrentFull=$false
  foreach($ace in $raw.DiscretionaryAcl){
    if($ace -isnot [System.Security.AccessControl.CommonAce] -or $ace.IsCallback){throw 'Unsupported access rule'}
    if($ace.AceQualifier -eq [System.Security.AccessControl.AceQualifier]::AccessAllowed){
      if($allowed -notcontains $ace.SecurityIdentifier.Value){throw 'Unknown or broad allow grant'}
      if($ace.SecurityIdentifier.Value -eq $current -and
         ($ace.AccessMask -band [int][System.Security.AccessControl.FileSystemRights]::FullControl) -eq [int][System.Security.AccessControl.FileSystemRights]::FullControl -and
         ($ace.AceFlags -band [System.Security.AccessControl.AceFlags]::ObjectInherit) -ne 0 -and
         ($ace.AceFlags -band [System.Security.AccessControl.AceFlags]::ContainerInherit) -ne 0 -and
         ($ace.AceFlags -band [System.Security.AccessControl.AceFlags]::NoPropagateInherit) -eq 0 -and
         ($ace.AceFlags -band [System.Security.AccessControl.AceFlags]::InheritOnly) -eq 0){$inheritedCurrentFull=$true}
    }elseif($ace.AceQualifier -ne [System.Security.AccessControl.AceQualifier]::AccessDenied){throw 'Unsupported access qualifier'}
  }
  if($children -and -not $inheritedCurrentFull){throw 'Private inheritable owner rights not established'}
  return $sddl
}
function FileDigest([string]$path){
  $stream=[System.IO.File]::OpenRead($path)
  try {
    if($stream.Length -gt 2097152){throw 'Native configuration too large'}
    $sha=[System.Security.Cryptography.SHA256]::Create()
    try{return ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-','').ToLowerInvariant()}
    finally{$sha.Dispose()}
  }finally{$stream.Dispose()}
}
switch($req.op){
  'inspect'{
    $items=@()
    foreach($row in $req.rows){$items+=,(PrivateAcl $row.path $row.kind ([bool]$row.children))}
    Microsoft.PowerShell.Utility\ConvertTo-Json -InputObject @($items) -Compress
  }
  'prepare'{
    $before=PrivateAcl $req.path 'file' $false
    if($before -cne $req.expected){
      $targetSecurity=[System.IO.File]::GetAccessControl($req.path,$sections)
      $targetSecurity.SetSecurityDescriptorSddlForm($req.expected,[System.Security.AccessControl.AccessControlSections]::Access)
      [System.IO.File]::SetAccessControl($req.path,$targetSecurity)
    }
    if((PrivateAcl $req.path 'file' $false) -cne $req.expected){throw 'Exact owner/group/DACL did not survive staging'}
    '[true]'
  }
  'move-new'{
    if((PrivateAcl $req.source 'file' $false) -cne $req.expected -or (FileDigest $req.source) -cne $req.nextSha){throw 'New native stage changed'}
    if([System.IO.File]::Exists($req.target) -or [System.IO.Directory]::Exists($req.target)){throw 'New native target occupied'}
    [System.IO.File]::Move($req.source,$req.target)
    if((PrivateAcl $req.target 'file' $false) -cne $req.expected -or (FileDigest $req.target) -cne $req.nextSha){throw 'New atomic publication readback failed'}
    '[true]'
  }
  'replace'{
    if((PrivateAcl $req.source 'file' $false) -cne $req.expected -or
       (PrivateAcl $req.target 'file' $false) -cne $req.expected -or
       (FileDigest $req.source) -cne $req.nextSha -or (FileDigest $req.target) -cne $req.priorSha){throw 'Native ACL or bytes changed'}
    if([System.IO.File]::Exists($req.backup) -or [System.IO.Directory]::Exists($req.backup)){throw 'Backup destination occupied'}
    [System.IO.File]::Replace($req.source,$req.target,$req.backup,$false)
    if((PrivateAcl $req.target 'file' $false) -cne $req.expected -or
       (PrivateAcl $req.backup 'file' $false) -cne $req.expected -or
       (FileDigest $req.target) -cne $req.nextSha -or (FileDigest $req.backup) -cne $req.priorSha){throw 'Native replacement exact readback failed'}
    '[true]'
  }
  default{throw 'Unknown ACL operation'}
}
`;
function invoke(request:object):unknown {
  if(!WINDOWS)throw new Error('Windows ACL authority is not available on this platform.');
  // The actual qualified Windows Server image uses the standard machine
  // system location. An environment override cannot choose an executable.
  // Nonstandard system-drive Windows is explicitly unqualified.
  const root='C:\\Windows';
  const reported=process.env.SystemRoot;
  if(!reported||!isAbsolute(reported)||resolve(reported).toLowerCase()!==root.toLowerCase())throw new Error('Windows ACL machine system location is not qualified.');
  const system=join(root,'System32'),shell=join(system,'WindowsPowerShell','v1.0','powershell.exe');
  const bytes=JSON.stringify(request);
  if(Buffer.byteLength(bytes)>48*1024)throw new Error('Windows ACL authority request exceeds its bound.');
  try{
    if(realpathSync(root)!==root||!lstatSync(root).isDirectory()||lstatSync(root).isSymbolicLink()||realpathSync(shell)!==resolve(shell)||!lstatSync(shell).isFile()||lstatSync(shell).isSymbolicLink())throw new Error();
    const env={SystemRoot:root,WINDIR:root,PATH:system,PSModulePath:join(system,'WindowsPowerShell','v1.0','Modules'),HB_WINDOWS_ACL_REQUEST:bytes};
    const result=spawnSync(shell,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{env,encoding:'utf8',timeout:15_000,killSignal:'SIGKILL',maxBuffer:128*1024,windowsHide:true,shell:false});
    if(result.error||result.status!==0)throw new Error();
    return JSON.parse(result.stdout);
  }catch{throw new Error('Windows private owner/DACL authority could not be verified; no unqualified access is allowed.');}
}
function identity(path:string,kind:'file'|'directory'):BigIntStats {
  if(!isAbsolute(path)||!/^([a-z]:[\\/])/i.test(path))throw new Error('Windows private storage requires a local canonical drive path.');
  const row=lstatSync(path,{bigint:true});
  if(row.isSymbolicLink()||realpathSync(path)!==path||(kind==='file'?(!row.isFile()||row.nlink!==1n):!row.isDirectory()))throw new Error('Windows private storage authority is linked or noncanonical.');
  return row;
}
function sameObject(a:BigIntStats,b:BigIntStats):boolean{return a.dev===b.dev&&a.ino===b.ino&&a.ctimeNs===b.ctimeNs&&a.mtimeNs===b.mtimeNs&&a.size===b.size&&a.nlink===b.nlink;}
export function windowsPrivateAcls(requests:AclRequest[]):(string|undefined)[]{
  if(!WINDOWS)return requests.map(()=>undefined);
  if(requests.length>32)throw new Error('Windows ACL path review limit exceeded.');
  const existing:{index:number;path:string;kind:'file'|'directory';children:boolean;before:BigIntStats}[]=[];
  const result:(string|undefined)[]=requests.map(()=>undefined);
  for(const [index,row] of requests.entries()){
    const path=resolve(row.path);
    try{existing.push({index,path,kind:row.kind,children:row.children===true,before:identity(path,row.kind)});}
    catch(error){if(!row.optional||!absent(error))throw error;}
  }
  if(!existing.length)return result;
  const receipts=invoke({op:'inspect',rows:existing.map(({path,kind,children})=>({path,kind,children}))});
  if(!Array.isArray(receipts)||receipts.length!==existing.length)throw new Error('Windows private owner/DACL receipt is incomplete.');
  for(const [i,row] of existing.entries()){
    const receipt=receipts[i];
    if(typeof receipt!=='string'||!receipt.startsWith('O:')||receipt.length>16*1024||!sameObject(row.before,identity(row.path,row.kind)))throw new Error('Windows private owner/DACL target changed during review.');
    result[row.index]=receipt;
  }
  return result;
}
export function windowsPrivateAcl(path:string,kind:'file'|'directory'='file',children=false,optional=false):string|undefined{
  return windowsPrivateAcls([{path,kind,children,optional}])[0];
}
export function ensureWindowsPrivateDirectory(path:string):void{
  if(!WINDOWS)return;
  const full=resolve(path),pending:string[]=[];
  let cursor=full;
  for(;;){
    try{windowsPrivateAcl(cursor,'directory',true);break;}
    catch(error){if(!absent(error)||cursor===dirname(cursor))throw error;pending.push(cursor);cursor=dirname(cursor);}
  }
  for(const directory of pending.reverse()){
    try{mkdirSync(directory,{mode:0o700});}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
    windowsPrivateAcl(directory,'directory',true);
  }
}
export function verifyWindowsPrivateFile(path:string):void{windowsPrivateAcl(path,'file');}
export function ensureWindowsPrivateFile(path:string):void{
  if(!WINDOWS)return;
  ensureWindowsPrivateDirectory(dirname(path));
  let fd:number|undefined;
  try{fd=openSync(path,'wx',0o600);}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
  if(fd!==undefined)closeSync(fd);
  verifyWindowsPrivateFile(path);
}
export function writePrivateNewFile(path:string,content:Buffer|string,mode=0o600):void{
  if(!WINDOWS){writeFileSync(path,content,{mode,flag:'wx'});return;}
  ensureWindowsPrivateDirectory(dirname(path));
  const fd=openSync(path,'wx',mode);
  try{
    verifyWindowsPrivateFile(path);
    const opened=fstatSync(fd,{bigint:true}),named=identity(resolve(path),'file');
    if(opened.dev!==named.dev||opened.ino!==named.ino)throw new Error('Windows private new file authority changed.');
    writeFileSync(fd,content);
  }finally{closeSync(fd);}
  verifyWindowsPrivateFile(path);
}
export function prepareWindowsAclReplacement(path:string,expected:string|undefined):void{
  if(!WINDOWS)return;
  if(!expected)throw new Error('Windows ACL replacement requires exact prior owner/DACL.');
  verifyWindowsPrivateFile(path);
  const initial=identity(resolve(path),'file');
  if(initial.size!==0n)throw new Error('Windows ACL staging file must be empty before owner/DACL application.');
  const answer=invoke({op:'prepare',path:resolve(path),expected});
  const after=identity(resolve(path),'file');
  if(!Array.isArray(answer)||answer[0]!==true||initial.dev!==after.dev||initial.ino!==after.ino||after.size!==0n||windowsPrivateAcl(path)!==expected)throw new Error('Windows ACL staging authority changed.');
}
export function readWindowsPrivateBytes(path:string,maximum=maxConfigBytes,expected?:string):Buffer{
  if(!WINDOWS)throw new Error('Windows private read requires native Windows.');
  const absolute=resolve(path),acl=windowsPrivateAcl(absolute),initial=identity(absolute,'file');
  if(!acl||expected!==undefined&&acl!==expected||initial.size>BigInt(maximum))throw new Error('Windows private read exceeds owner/DACL or size authority.');
  const fd=openSync(absolute,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try{
    const before=fstatSync(fd,{bigint:true});
    if(!before.isFile()||!sameObject(initial,before))throw new Error('Windows private file changed before bounded read.');
    const bytes=Buffer.alloc(Number(before.size));let offset=0;
    while(offset<bytes.length){const count=readSync(fd,bytes,offset,bytes.length-offset,offset);if(!count)throw new Error('Windows private file changed during bounded read.');offset+=count;}
    if(readSync(fd,Buffer.alloc(1),0,1,offset)!==0||!sameObject(before,fstatSync(fd,{bigint:true}))||!sameObject(before,identity(absolute,'file'))||windowsPrivateAcl(absolute)!==acl)throw new Error('Windows private file changed during checked readback.');
    return bytes;
  }finally{closeSync(fd);}
}
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
export function moveWindowsAclNewFile(source:string,target:string,next:Buffer):void{
  if(!WINDOWS||next.length>maxConfigBytes||dirname(resolve(source))!==dirname(resolve(target)))throw new Error('Unqualified Windows native new publication.');
  const dir=dirname(resolve(target));windowsPrivateAcl(dir,'directory',true);
  const expected=windowsPrivateAcl(source);
  if(!expected||!readWindowsPrivateBytes(source,maxConfigBytes,expected).equals(next))throw new Error('Windows native stage changed before publication.');
  try{lstatSync(target);throw new Error('Windows native new target already exists.');}catch(error){if(!absent(error))throw error;}
  const answer=invoke({op:'move-new',source:resolve(source),target:resolve(target),expected,nextSha:sha(next)});
  if(!Array.isArray(answer)||answer[0]!==true||!readWindowsPrivateBytes(target,maxConfigBytes,expected).equals(next))throw new Error('Windows native new atomic publication readback failed.');
}
export function replaceWindowsAclFile(source:string,target:string,expected:string|undefined,prior:Buffer,next:Buffer):void{
  if(!WINDOWS)throw new Error('Windows ACL replacement is not available on this platform.');
  if(!expected||prior.length>maxConfigBytes||next.length>maxConfigBytes||dirname(resolve(source))!==dirname(resolve(target)))throw new Error('Unqualified Windows native replacement.');
  const dir=dirname(resolve(target));
  windowsPrivateAcl(dir,'directory',true);
  if(windowsPrivateAcl(source)!==expected||windowsPrivateAcl(target)!==expected)throw new Error('Windows native owner/DACL changed before replacement.');
  const backup=join(dir,'.hb-acl-backup-'+randomUUID()+'.bak');
  try{lstatSync(backup);throw new Error('Windows native backup name already exists.');}catch(error){if(!absent(error))throw error;}
  // ReplaceFileW via .NET, with merge errors NOT ignored. The backup is
  // intentionally retained on uncertainty; never advertise successful
  // replacement, overwrite unrelated state or silently discard owner bytes.
  const answer=invoke({op:'replace',source:resolve(source),target:resolve(target),backup,expected,priorSha:sha(prior),nextSha:sha(next)});
  if(!Array.isArray(answer)||answer[0]!==true||windowsPrivateAcl(target)!==expected||windowsPrivateAcl(backup)!==expected)throw new Error('Windows native replacement owner/DACL readback failed; retain backup for review.');
  const backupIdentity=identity(backup,'file'),targetIdentity=identity(resolve(target),'file');
  if(backupIdentity.size!==BigInt(prior.length)||targetIdentity.size!==BigInt(next.length)||!readWindowsPrivateBytes(backup,maxConfigBytes,expected).equals(prior)||!readWindowsPrivateBytes(target,maxConfigBytes,expected).equals(next)||!sameObject(backupIdentity,identity(backup,'file'))||!sameObject(targetIdentity,identity(resolve(target),'file')))throw new Error('Windows native replacement exact byte readback failed; retain backup for review.');
  unlinkSync(backup);
}
