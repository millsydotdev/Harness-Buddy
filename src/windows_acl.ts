import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, unlinkSync, writeFileSync, type BigIntStats, type Stats } from 'node:fs';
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
$script:failureReason='PS_BOOT'
try {
function WriteAclJson([string]$json) {
  # The redirected process pipe must not depend on Windows PowerShell's
  # default console code page or on an attached console handle.
  $bytes=[System.Text.UTF8Encoding]::new($false).GetBytes($json)
  $stream=[Console]::OpenStandardOutput()
  $stream.Write($bytes,0,$bytes.Length)
  $stream.Flush()
}
$script:failureReason='PS_REQUEST_JSON'
$req=Microsoft.PowerShell.Utility\ConvertFrom-Json -InputObject $env:HB_WINDOWS_ACL_REQUEST
$script:failureReason='PS_CURRENT_IDENTITY'
$current=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$allowed=@($current,'S-1-5-18','S-1-5-32-544')
$sections=[System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Group -bor [System.Security.AccessControl.AccessControlSections]::Access
function RefuseAcl([string]$code) {
  $script:failureReason=$code
  throw 'Windows ACL authority refused'
}
function PrivateAcl([string]$path,[string]$kind,[bool]$children) {
  $script:failureReason='ACL_VOLUME_QUERY'
  $root=[System.IO.Path]::GetPathRoot($path)
  $drive=[System.IO.DriveInfo]::new($root)
  if($drive.DriveType -ne [System.IO.DriveType]::Fixed -or $drive.DriveFormat -ne 'NTFS'){RefuseAcl 'ACL_VOLUME_UNQUALIFIED'}
  $script:failureReason='ACL_ATTRIBUTES_READ'
  $attributes=[System.IO.File]::GetAttributes($path)
  if(($attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0){RefuseAcl 'ACL_TARGET_REPARSE'}
  $directory=($attributes -band [System.IO.FileAttributes]::Directory) -ne 0
  if(($kind -eq 'directory') -ne $directory){RefuseAcl 'ACL_TARGET_KIND'}
  $script:failureReason='ACL_SECURITY_READ'
  if($directory){$security=[System.IO.Directory]::GetAccessControl($path,$sections)}
  else{$security=[System.IO.File]::GetAccessControl($path,$sections)}
  if(-not $security.AreAccessRulesCanonical){RefuseAcl 'ACL_NONCANONICAL'}
  $script:failureReason='ACL_DESCRIPTOR_READ'
  $sddl=$security.GetSecurityDescriptorSddlForm($sections)
  $raw=[System.Security.AccessControl.RawSecurityDescriptor]::new($sddl)
  if($null -eq $raw.Owner -or $allowed -notcontains $raw.Owner.Value -or
     ($raw.ControlFlags -band [System.Security.AccessControl.ControlFlags]::DiscretionaryAclPresent) -eq 0 -or
     $null -eq $raw.DiscretionaryAcl){RefuseAcl 'ACL_OWNER_OR_DACL'}
  $script:failureReason='ACL_RULE_COUNT'
  # RawAcl.Item(Int32) is the native indexed collection. Avoid PowerShell
  # enumeration/adaptation and mixed byte-enum bitwise comparisons.
  $dacl=$raw.DiscretionaryAcl
  $count=[int]($dacl.Count)
  $inheritedCurrentFull=$false
  # FileSystemRights.FullControl = 2032127 (0x1f01ff).
  # AceFlags: ObjectInherit 1, ContainerInherit 2,
  # NoPropagateInherit 4, InheritOnly 8. Use explicit integer operands.
  $fullMask=2032127
  for($i=0;$i -lt $count;$i++){
    $script:failureReason='ACL_RULE_ITEM'
    $ace=$dacl.get_Item($i)
    $script:failureReason='ACL_RULE_TYPE'
    if($ace -isnot [System.Security.AccessControl.CommonAce] -or $ace.IsCallback){RefuseAcl 'ACL_RULE_UNSUPPORTED'}
    $script:failureReason='ACL_RULE_QUALIFIER'
    $qualifier=[int]($ace.AceQualifier)
    # AceQualifier.AccessAllowed = 0, AccessDenied = 1.
    if($qualifier -eq 0){
      $script:failureReason='ACL_RULE_SID'
      $sid=[string]($ace.SecurityIdentifier.Value)
      if($allowed -notcontains $sid){RefuseAcl 'ACL_BROAD_ALLOW'}
      if($sid -eq $current){
        $script:failureReason='ACL_RULE_MASK'
        $mask=[int]($ace.AccessMask)
        $script:failureReason='ACL_RULE_FLAGS'
        $flags=[int]($ace.AceFlags)
        $script:failureReason='ACL_RULE_INHERITANCE'
        if(($mask -band $fullMask) -eq $fullMask -and
           ($flags -band 3) -eq 3 -and ($flags -band 12) -eq 0){$inheritedCurrentFull=$true}
      }
    }elseif($qualifier -ne 1){RefuseAcl 'ACL_QUALIFIER_UNSUPPORTED'}
  }
  if($children -and -not $inheritedCurrentFull){RefuseAcl 'ACL_INHERIT_RIGHTS'}
  return $sddl
}
function FileDigest([string]$path){
  $script:failureReason='ACL_FILE_DIGEST'
  $stream=[System.IO.File]::OpenRead($path)
  try {
    if($stream.Length -gt 2097152){RefuseAcl 'ACL_FILE_SIZE'}
    $sha=[System.Security.Cryptography.SHA256]::Create()
    try{return ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-','').ToLowerInvariant()}
    finally{$sha.Dispose()}
  }finally{$stream.Dispose()}
}
$script:failureReason='PS_OPERATION'
switch($req.op){
  'inspect'{
    $items=@()
    foreach($row in $req.rows){$items+=,(PrivateAcl $row.path $row.kind ([bool]$row.children))}
    $script:failureReason='PS_RESPONSE_JSON'
    WriteAclJson (Microsoft.PowerShell.Utility\ConvertTo-Json -InputObject @($items) -Compress)
  }
  'prepare'{
    $before=PrivateAcl $req.path 'file' $false
    if($before -cne $req.expected){
      $script:failureReason='ACL_STAGE_PREPARE'
      $targetSecurity=[System.IO.File]::GetAccessControl($req.path,$sections)
      $targetSecurity.SetSecurityDescriptorSddlForm($req.expected,[System.Security.AccessControl.AccessControlSections]::Access)
      [System.IO.File]::SetAccessControl($req.path,$targetSecurity)
    }
    if((PrivateAcl $req.path 'file' $false) -cne $req.expected){RefuseAcl 'ACL_STAGE_READBACK'}
    $script:failureReason='PS_RESPONSE_JSON'
    WriteAclJson '[true]'
  }
  'move-new'{
    if((PrivateAcl $req.source 'file' $false) -cne $req.expected -or (FileDigest $req.source) -cne $req.nextSha){RefuseAcl 'ACL_MOVE_STAGE_CHANGED'}
    if([System.IO.File]::Exists($req.target) -or [System.IO.Directory]::Exists($req.target)){RefuseAcl 'ACL_MOVE_OCCUPIED'}
    $script:failureReason='ACL_MOVE_CALL'
    [System.IO.File]::Move($req.source,$req.target)
    if((PrivateAcl $req.target 'file' $false) -cne $req.expected -or (FileDigest $req.target) -cne $req.nextSha){RefuseAcl 'ACL_MOVE_READBACK'}
    $script:failureReason='PS_RESPONSE_JSON'
    WriteAclJson '[true]'
  }
  'replace'{
    if((PrivateAcl $req.source 'file' $false) -cne $req.expected -or
       (PrivateAcl $req.target 'file' $false) -cne $req.expected -or
       (FileDigest $req.source) -cne $req.nextSha -or (FileDigest $req.target) -cne $req.priorSha){RefuseAcl 'ACL_REPLACE_STAGE_CHANGED'}
    if([System.IO.File]::Exists($req.backup) -or [System.IO.Directory]::Exists($req.backup)){RefuseAcl 'ACL_REPLACE_OCCUPIED'}
    $script:failureReason='ACL_REPLACE_CALL'
    [System.IO.File]::Replace($req.source,$req.target,$req.backup,$false)
    # Distinguish exact failing postconditions; never emit descriptors or bytes.
    foreach($side in @('TARGET','BACKUP')){
      $path=if($side -eq 'TARGET'){$req.target}else{$req.backup}
      $actual=PrivateAcl $path 'file' $false
      if($actual -cne $req.expected){
        $script:failureReason='ACL_REPLACE_'+$side+'_DESCRIPTOR'
        $expectedRaw=[System.Security.AccessControl.RawSecurityDescriptor]::new($req.expected)
        $actualRaw=[System.Security.AccessControl.RawSecurityDescriptor]::new($actual)
        if($actualRaw.Owner.Value -cne $expectedRaw.Owner.Value){RefuseAcl ('ACL_REPLACE_'+$side+'_OWNER')}
        if($actualRaw.Group.Value -cne $expectedRaw.Group.Value){RefuseAcl ('ACL_REPLACE_'+$side+'_GROUP')}
        $expectedDacl=[byte[]]::new([int]($expectedRaw.DiscretionaryAcl.BinaryLength))
        $actualDacl=[byte[]]::new([int]($actualRaw.DiscretionaryAcl.BinaryLength))
        $expectedRaw.DiscretionaryAcl.GetBinaryForm($expectedDacl,0)
        $actualRaw.DiscretionaryAcl.GetBinaryForm($actualDacl,0)
        if([Convert]::ToBase64String($actualDacl) -cne [Convert]::ToBase64String($expectedDacl)){RefuseAcl ('ACL_REPLACE_'+$side+'_DACL')}
        if([int]($actualRaw.ControlFlags) -ne [int]($expectedRaw.ControlFlags)){RefuseAcl ('ACL_REPLACE_'+$side+'_CONTROL')}
        RefuseAcl ('ACL_REPLACE_'+$side+'_DESCRIPTOR')
      }
    }
    if((FileDigest $req.target) -cne $req.nextSha){RefuseAcl 'ACL_REPLACE_TARGET_BYTES'}
    if((FileDigest $req.backup) -cne $req.priorSha){RefuseAcl 'ACL_REPLACE_BACKUP_BYTES'}
    $script:failureReason='PS_RESPONSE_JSON'
    WriteAclJson '[true]'
  }
  default{RefuseAcl 'PS_UNKNOWN_OPERATION'}
}
} catch {
  # Only an internal finite stage token crosses the process boundary.
  # Never emit the native exception, path, SID, SDDL or stderr.
  WriteAclJson ('{"ok":false,"reason":"'+$script:failureReason+'"}')
  exit 0
}
`;
// Public diagnostics are a fixed vocabulary, not subprocess details.
const operatorReasons=new Set([
  'PS_BOOT','PS_REQUEST_JSON','PS_CURRENT_IDENTITY','PS_OPERATION','PS_UNKNOWN_OPERATION','PS_RESPONSE_JSON',
  'ACL_VOLUME_QUERY','ACL_VOLUME_UNQUALIFIED','ACL_ATTRIBUTES_READ','ACL_TARGET_REPARSE','ACL_TARGET_KIND',
  'ACL_SECURITY_READ','ACL_NONCANONICAL','ACL_DESCRIPTOR_READ','ACL_OWNER_OR_DACL','ACL_RULE_COUNT','ACL_RULE_ITEM','ACL_RULE_TYPE','ACL_RULE_UNSUPPORTED',
  'ACL_RULE_QUALIFIER','ACL_RULE_SID','ACL_RULE_MASK','ACL_RULE_FLAGS','ACL_RULE_INHERITANCE',
  'ACL_BROAD_ALLOW','ACL_QUALIFIER_UNSUPPORTED','ACL_INHERIT_RIGHTS','ACL_FILE_DIGEST','ACL_FILE_SIZE',
  'ACL_STAGE_PREPARE','ACL_STAGE_READBACK','ACL_MOVE_STAGE_CHANGED','ACL_MOVE_OCCUPIED','ACL_MOVE_CALL','ACL_MOVE_READBACK',
  'ACL_REPLACE_STAGE_CHANGED','ACL_REPLACE_OCCUPIED','ACL_REPLACE_CALL',
  'ACL_REPLACE_TARGET_DESCRIPTOR','ACL_REPLACE_TARGET_OWNER','ACL_REPLACE_TARGET_GROUP','ACL_REPLACE_TARGET_DACL','ACL_REPLACE_TARGET_CONTROL',
  'ACL_REPLACE_BACKUP_DESCRIPTOR','ACL_REPLACE_BACKUP_OWNER','ACL_REPLACE_BACKUP_GROUP','ACL_REPLACE_BACKUP_DACL','ACL_REPLACE_BACKUP_CONTROL',
  'ACL_REPLACE_TARGET_BYTES','ACL_REPLACE_BACKUP_BYTES'
]);
function aclRefusal(reason:string):never{
  throw new Error('Windows private owner/DACL authority could not be verified; no unqualified access is allowed ('+reason+').');
}
function machineCanonical(path:string,kind:'file'|'directory'):string{
  let actual:string,row:Stats;
  try{actual=realpathSync(path);row=lstatSync(path);}
  catch{aclRefusal('MACHINE_PATH_READ');}
  // Windows fixed machine paths may preserve a different letter case in the
  // filesystem. Only case may differ, never a link or alternative root.
  if(actual.toLowerCase()!==resolve(path).toLowerCase()||row.isSymbolicLink()||(kind==='directory'?!row.isDirectory():!row.isFile()))aclRefusal('MACHINE_PATH_IDENTITY');
  return actual;
}
function invoke(request:object):unknown {
  if(!WINDOWS)throw new Error('Windows ACL authority is not available on this platform.');
  // The actual qualified Windows Server image uses the standard machine
  // system location. An environment override cannot choose an executable.
  // Nonstandard system-drive Windows is explicitly unqualified.
  const fixedRoot='C:\\Windows';
  const reported=process.env.SystemRoot;
  if(!reported||!isAbsolute(reported)||resolve(reported).toLowerCase()!==fixedRoot.toLowerCase())throw new Error('Windows ACL machine system location is not qualified (MACHINE_SYSTEM_ROOT).');
  const bytes=JSON.stringify(request);
  if(Buffer.byteLength(bytes)>48*1024)throw new Error('Windows ACL authority request exceeds its bound.');
  const root=machineCanonical(fixedRoot,'directory');
  const system=machineCanonical(join(root,'System32'),'directory');
  const windowsPowerShell=machineCanonical(join(system,'WindowsPowerShell'),'directory');
  const version=machineCanonical(join(windowsPowerShell,'v1.0'),'directory');
  const shell=machineCanonical(join(version,'powershell.exe'),'file');
  const modules=machineCanonical(join(version,'Modules'),'directory');
  const env={SystemRoot:root,WINDIR:root,PATH:system,PSModulePath:modules,HB_WINDOWS_ACL_REQUEST:bytes};
  let result:ReturnType<typeof spawnSync>;
  try{result=spawnSync(shell,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{env,encoding:'utf8',timeout:15_000,killSignal:'SIGKILL',maxBuffer:128*1024,windowsHide:true,shell:false});}
  catch{aclRefusal('PS_LAUNCH_THROW');}
  if(result.error){
    const code=(result.error as NodeJS.ErrnoException).code;
    if(code==='ETIMEDOUT')aclRefusal('PS_LAUNCH_TIMEOUT');
    if(code==='ENOBUFS')aclRefusal('PS_LAUNCH_OUTPUT_BOUND');
    if(code==='ENOENT')aclRefusal('PS_LAUNCH_NOT_FOUND');
    if(code==='EACCES'||code==='EPERM')aclRefusal('PS_LAUNCH_ACCESS');
    aclRefusal('PS_LAUNCH_ERROR');
  }
  if(result.status!==0)aclRefusal('PS_EXIT_NONZERO');
  let value:unknown;
  if(typeof result.stdout!=='string')aclRefusal('PS_RESULT_TYPE');
  try{value=JSON.parse(result.stdout);}
  catch{aclRefusal('PS_RESULT_JSON');}
  if(Array.isArray(value))return value;
  if(value&&typeof value==='object'){
    const row=value as {ok?:unknown;reason?:unknown};
    if(Object.keys(row).length===2&&row.ok===false&&typeof row.reason==='string'&&operatorReasons.has(row.reason))aclRefusal(row.reason);
  }
  aclRefusal('PS_RESULT_PROTOCOL');
}
function identity(path:string,kind:'file'|'directory'):BigIntStats {
  if(!isAbsolute(path)||!/^([a-z]:[\\/])/i.test(path))throw new Error('Windows private storage requires a local canonical drive path.');
  const row=lstatSync(path,{bigint:true});
  if(row.isSymbolicLink()||realpathSync(path)!==path||(kind==='file'?(!row.isFile()||row.nlink!==1n):!row.isDirectory()))throw new Error('Windows private storage authority is linked or noncanonical.');
  return row;
}
function sameObject(a:BigIntStats,b:BigIntStats):boolean{return a.dev===b.dev&&a.ino===b.ino&&a.ctimeNs===b.ctimeNs&&a.mtimeNs===b.mtimeNs&&a.size===b.size&&a.nlink===b.nlink;}
function sameDirectoryIdentity(a:BigIntStats,b:BigIntStats):boolean{
  return a.dev===b.dev&&a.ino===b.ino&&a.birthtimeNs===b.birthtimeNs&&a.mode===b.mode&&a.nlink===b.nlink;
}
function reviewedDescriptor(value:unknown):string{
  if(typeof value!=='string'||!value.startsWith('O:')||value.length>16*1024)aclRefusal('ACL_TARGET_DESCRIPTOR_FORMAT');
  return value;
}
function directoryReview(a:BigIntStats,b:BigIntStats):boolean{
  if(!sameDirectoryIdentity(a,b))aclRefusal('ACL_TARGET_DIRECTORY_IDENTITY_CHANGED');
  if(sameObject(a,b))return false;
  // A directory's write time represents mutable child namespace activity,
  // not its physical identity. Windows does not update last-write time
  // merely for an ACL/attribute change. A ctime-only (or size-only)
  // change is not evidence of child activity and remains a refusal.
  if(a.mtimeNs===b.mtimeNs)aclRefusal('ACL_TARGET_DIRECTORY_METADATA_CHANGED');
  return true;
}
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
  const inspect=(rows:typeof existing)=>{
    const receipts=invoke({op:'inspect',rows:rows.map(({path,kind,children})=>({path,kind,children}))});
    if(!Array.isArray(receipts)||receipts.length!==rows.length)aclRefusal('ACL_TARGET_DESCRIPTOR_INCOMPLETE');
    return receipts.map(reviewedDescriptor);
  };
  const receipts=inspect(existing);
  const reviewed=existing.map((row,i)=>{
    const after=identity(row.path,row.kind);
    const recheck=row.kind==='directory'?directoryReview(row.before,after):false;
    if(row.kind==='file'&&!sameObject(row.before,after))aclRefusal('ACL_TARGET_FILE_CHANGED');
    return {row,after,receipt:receipts[i]!,recheck};
  });
  const drift=reviewed.filter(row=>row.recheck);
  if(drift.length){
    // One bounded, fresh native ACL query for precisely the directories
    // whose child namespace changed. Both exact descriptors must agree;
    // a real owner/DACL change or replacement is never adopted.
    const rechecked=inspect(drift.map(({row})=>row));
    for(const [i,row] of drift.entries())if(rechecked[i]!==row.receipt)aclRefusal('ACL_TARGET_DIRECTORY_DESCRIPTOR_CHANGED');
    // Do not let the additional native query weaken the original file
    // fences, nor adopt new drift on a previously stable directory.
    for(const checked of reviewed){
      const after=identity(checked.row.path,checked.row.kind);
      if(checked.row.kind==='file'){
        if(!sameObject(checked.after,after))aclRefusal('ACL_TARGET_FILE_CHANGED');
      }else if(directoryReview(checked.after,after)&&!checked.recheck)aclRefusal('ACL_TARGET_DIRECTORY_NEW_DRIFT');
    }
  }
  for(const checked of reviewed)result[checked.row.index]=checked.receipt;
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
  const dir=dirname(resolve(target));
  // One fresh operator for all checks in this pre-publication phase.
  // The byte read and native mutation each retain their own fresh fences.
  const [,expected]=windowsPrivateAcls([{path:dir,kind:'directory',children:true},{path:source,kind:'file'}]);
  if(!expected||!readWindowsPrivateBytes(source,maxConfigBytes,expected).equals(next))throw new Error('Windows native stage changed before publication.');
  try{lstatSync(target);throw new Error('Windows native new target already exists.');}catch(error){if(!absent(error))throw error;}
  const answer=invoke({op:'move-new',source:resolve(source),target:resolve(target),expected,nextSha:sha(next)});
  if(!Array.isArray(answer)||answer[0]!==true||!readWindowsPrivateBytes(target,maxConfigBytes,expected).equals(next))throw new Error('Windows native new atomic publication readback failed.');
}
export function replaceWindowsAclFile(source:string,target:string,expected:string|undefined,prior:Buffer,next:Buffer):void{
  if(!WINDOWS)throw new Error('Windows ACL replacement is not available on this platform.');
  if(!expected||prior.length>maxConfigBytes||next.length>maxConfigBytes||dirname(resolve(source))!==dirname(resolve(target)))throw new Error('Unqualified Windows native replacement.');
  const dir=dirname(resolve(target));
  const [,sourceAcl,targetAcl]=windowsPrivateAcls([{path:dir,kind:'directory',children:true},{path:source,kind:'file'},{path:target,kind:'file'}]);
  if(sourceAcl!==expected||targetAcl!==expected)throw new Error('Windows native owner/DACL changed before replacement.');
  const backup=join(dir,'.hb-acl-backup-'+randomUUID()+'.bak');
  try{lstatSync(backup);throw new Error('Windows native backup name already exists.');}catch(error){if(!absent(error))throw error;}
  // ReplaceFileW via .NET, with merge errors NOT ignored. The backup is
  // intentionally retained on uncertainty; never advertise successful
  // replacement, overwrite unrelated state or silently discard owner bytes.
  const answer=invoke({op:'replace',source:resolve(source),target:resolve(target),backup,expected,priorSha:sha(prior),nextSha:sha(next)});
  if(!Array.isArray(answer)||answer[0]!==true)throw new Error('Windows native replacement owner/DACL readback failed; retain backup for review.');
  // A new operator after the physical replacement, never a pre-mutation receipt.
  const [publishedAcl,backupAcl]=windowsPrivateAcls([{path:target,kind:'file'},{path:backup,kind:'file'}]);
  if(publishedAcl!==expected||backupAcl!==expected)throw new Error('Windows native replacement owner/DACL readback failed; retain backup for review.');
  const backupIdentity=identity(backup,'file'),targetIdentity=identity(resolve(target),'file');
  if(backupIdentity.size!==BigInt(prior.length)||targetIdentity.size!==BigInt(next.length)||!readWindowsPrivateBytes(backup,maxConfigBytes,expected).equals(prior)||!readWindowsPrivateBytes(target,maxConfigBytes,expected).equals(next)||!sameObject(backupIdentity,identity(backup,'file'))||!sameObject(targetIdentity,identity(resolve(target),'file')))throw new Error('Windows native replacement exact byte readback failed; retain backup for review.');
  unlinkSync(backup);
}
