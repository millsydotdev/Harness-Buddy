import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync, writeSync, type BigIntStats, type Stats } from 'node:fs';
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
  $null=AssertPrivateDescriptor $sddl $children
  return $sddl
}
function AssertPrivateDescriptor([string]$sddl,[bool]$children){
  $script:failureReason='ACL_DESCRIPTOR_READ'
  $raw=[System.Security.AccessControl.RawSecurityDescriptor]::new($sddl)
  if($null -eq $raw.Owner -or $null -eq $raw.Group -or $allowed -notcontains $raw.Owner.Value -or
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
  return $raw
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
# Replacement uses a same-parent move, not ReplaceFile's ACL/stream merge.
# Admit only ordinary NTFS files containing exactly the unnamed data stream.
# Do not read named stream contents or put their names/attributes in diagnostics.
function PlainReplacementFile([string]$path){
  $script:failureReason='ACL_REPLACE_ATTRIBUTES'
  $attributes=[int]([System.IO.File]::GetAttributes($path))
  if($attributes -ne 32 -and $attributes -ne 128){RefuseAcl 'ACL_REPLACE_UNSUPPORTED_ATTRIBUTES'}
  $script:failureReason='ACL_REPLACE_STREAM_QUERY'
  $streams=@(Microsoft.PowerShell.Management\Get-Item -LiteralPath $path -Stream '*' -Force -ErrorAction Stop | Microsoft.PowerShell.Utility\Select-Object -First 2)
  if($streams.Count -ne 1 -or [string]($streams[0].Stream) -cne ':$DATA'){RefuseAcl 'ACL_REPLACE_UNSUPPORTED_STREAMS'}
  $script:failureReason='ACL_REPLACE_METADATA'
  return [pscustomobject]@{creation=[string](([System.IO.File]::GetCreationTimeUtc($path)).Ticks);write=[string](([System.IO.File]::GetLastWriteTimeUtc($path)).Ticks);attributes=$attributes}
}
function AssertEmptyReplacementStage([string]$path){
  # The JS caller retains its exclusively created writable stage/backup fd.
  # A FileShare.Read OpenRead would deny the already admitted writer. This
  # read-only native handle is compatible with that existing fd; it neither
  # grants new access nor changes the caller's physical identity fences.
  $null=PlainReplacementFile $path
  $script:failureReason='ACL_STAGE_EMPTY_READ'
  $sharing=[System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete
  $stream=[System.IO.FileStream]::new($path,[System.IO.FileMode]::Open,[System.IO.FileAccess]::Read,$sharing)
  try{
    if($stream.Length -ne 0 -or $stream.ReadByte() -ne -1){RefuseAcl 'ACL_STAGE_NOT_EMPTY'}
  }finally{$stream.Dispose()}
  $null=PlainReplacementFile $path
}
function SameReplacementMetadata($a,$b){
  return $a.creation -ceq $b.creation -and $a.write -ceq $b.write -and [int]($a.attributes) -eq [int]($b.attributes)
}
function QualifiedReplacementFile([string]$path,[string]$expected,[string]$digest,[string]$aclFailure='ACL_REPLACE_STAGE_CHANGED',[string]$byteFailure='ACL_REPLACE_STAGE_CHANGED'){
  if((PrivateAcl $path 'file' $false) -cne $expected){RefuseAcl $aclFailure}
  $meta=PlainReplacementFile $path
  if((FileDigest $path) -cne $digest){RefuseAcl $byteFailure}
  if((PrivateAcl $path 'file' $false) -cne $expected){RefuseAcl $aclFailure}
  if(-not (SameReplacementMetadata $meta (PlainReplacementFile $path))){RefuseAcl 'ACL_REPLACE_METADATA_CHANGED'}
  return $meta
}
function AssertReplacementParent($req){
  if((PrivateAcl $req.parent 'directory' $true) -cne $req.parentAcl){RefuseAcl 'ACL_REPLACE_PARENT_DESCRIPTOR_CHANGED'}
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
    # Validate the entire expected descriptor BEFORE any native ACL change.
    # Never persist a null/broad ACL, unapproved owner, or stage containing
    # any owner bytes. The path is the caller's exclusive empty stage.
    $expectedRaw=AssertPrivateDescriptor $req.expected $false
    AssertEmptyReplacementStage $req.path
    if($before -cne $req.expected){
      $script:failureReason='ACL_STAGE_DESCRIPTOR_PARSE'
      $beforeRaw=[System.Security.AccessControl.RawSecurityDescriptor]::new($before)
      $access=[System.Security.AccessControl.AccessControlSections]::Access
      $writeSections=[System.Security.AccessControl.AccessControlSections]::None
      if($expectedRaw.GetSddlForm($access) -cne $beforeRaw.GetSddlForm($access)){$writeSections=$writeSections -bor $access}
      # The token default owner may be Administrators while a reviewed
      # target is explicitly owned by the current user. Request only the
      # differing owner/group sections and let Windows authorize WRITE_OWNER
      # under the existing token. Never enable privileges or take ownership.
      $ownerChanged=$expectedRaw.Owner.Value -cne $beforeRaw.Owner.Value
      $groupChanged=$expectedRaw.Group.Value -cne $beforeRaw.Group.Value
      if($ownerChanged){$writeSections=$writeSections -bor [System.Security.AccessControl.AccessControlSections]::Owner}
      if($groupChanged){$writeSections=$writeSections -bor [System.Security.AccessControl.AccessControlSections]::Group}
      if($writeSections -eq [System.Security.AccessControl.AccessControlSections]::None){RefuseAcl 'ACL_STAGE_PREPARE_DESCRIPTOR'}
      $script:failureReason='ACL_STAGE_PREPARE'
      $targetSecurity=[System.IO.File]::GetAccessControl($req.path,$sections)
      $targetSecurity.SetSecurityDescriptorSddlForm($req.expected,$writeSections)
      if(-not $targetSecurity.AreAccessRulesCanonical){RefuseAcl 'ACL_NONCANONICAL'}
      $prospective=$targetSecurity.GetSecurityDescriptorSddlForm($sections)
      $null=AssertPrivateDescriptor $prospective $false
      if($prospective -cne $req.expected){RefuseAcl 'ACL_STAGE_PREPARE_DESCRIPTOR'}
      # Distinguish native refusal to set owner/group without exposing the SID.
      if($ownerChanged -and $groupChanged){$script:failureReason='ACL_STAGE_OWNER_GROUP_PREPARE'}
      elseif($ownerChanged){$script:failureReason='ACL_STAGE_OWNER_PREPARE'}
      elseif($groupChanged){$script:failureReason='ACL_STAGE_GROUP_PREPARE'}
      else{$script:failureReason='ACL_STAGE_PREPARE'}
      [System.IO.File]::SetAccessControl($req.path,$targetSecurity)
    }
    $after=PrivateAcl $req.path 'file' $false
    if($after -cne $req.expected){
      # No descriptor or SID leaves the operator; exact equality is still
      # mandatory. Classify the real native postcondition before refusal.
      $script:failureReason='ACL_STAGE_DESCRIPTOR_PARSE'
      $expectedRaw=[System.Security.AccessControl.RawSecurityDescriptor]::new($req.expected)
      $afterRaw=[System.Security.AccessControl.RawSecurityDescriptor]::new($after)
      if($expectedRaw.Owner.Value -cne $afterRaw.Owner.Value){RefuseAcl 'ACL_STAGE_OWNER_AFTER'}
      if($expectedRaw.Group.Value -cne $afterRaw.Group.Value){RefuseAcl 'ACL_STAGE_GROUP_AFTER'}
      if($null -eq $expectedRaw.DiscretionaryAcl -or $null -eq $afterRaw.DiscretionaryAcl){RefuseAcl 'ACL_STAGE_DACL_AFTER'}
      if($expectedRaw.DiscretionaryAcl.Count -ne $afterRaw.DiscretionaryAcl.Count){RefuseAcl 'ACL_STAGE_DACL_COUNT_AFTER'}
      $expectedBytes=[byte[]]::new([int]($expectedRaw.DiscretionaryAcl.BinaryLength))
      $afterBytes=[byte[]]::new([int]($afterRaw.DiscretionaryAcl.BinaryLength))
      $expectedRaw.DiscretionaryAcl.GetBinaryForm($expectedBytes,0)
      $afterRaw.DiscretionaryAcl.GetBinaryForm($afterBytes,0)
      if([Convert]::ToBase64String($expectedBytes) -cne [Convert]::ToBase64String($afterBytes)){RefuseAcl 'ACL_STAGE_DACL_AFTER'}
      if([int]($expectedRaw.ControlFlags) -ne [int]($afterRaw.ControlFlags)){RefuseAcl 'ACL_STAGE_CONTROL_AFTER'}
      RefuseAcl 'ACL_STAGE_READBACK'
    }
    AssertEmptyReplacementStage $req.path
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
  'replace-qualify'{
    AssertReplacementParent $req
    $null=QualifiedReplacementFile $req.source $req.expected $req.nextSha
    $meta=QualifiedReplacementFile $req.target $req.expected $req.priorSha
    $script:failureReason='PS_RESPONSE_JSON'
    AssertReplacementParent $req
    $script:failureReason='PS_RESPONSE_JSON'
    WriteAclJson (Microsoft.PowerShell.Utility\ConvertTo-Json -InputObject @($meta) -Compress)
  }
  'replace-prepare'{
    AssertReplacementParent $req
    $null=QualifiedReplacementFile $req.source $req.expected $req.nextSha
    $targetMeta=QualifiedReplacementFile $req.target $req.expected $req.priorSha
    $null=QualifiedReplacementFile $req.backup $req.expected $req.priorSha
    if(-not (SameReplacementMetadata $targetMeta $req.metadata)){RefuseAcl 'ACL_REPLACE_METADATA_CHANGED'}
    # Preserve the admitted target's creation time and ordinary attributes on
    # the owned stage. The new data has its own write time. The private prior
    # copy also retains the original write time. No target metadata is edited.
    $script:failureReason='ACL_REPLACE_METADATA_PREPARE'
    $created=[DateTime]::new([long]($req.metadata.creation),[DateTimeKind]::Utc)
    $written=[DateTime]::new([long]($req.metadata.write),[DateTimeKind]::Utc)
    [System.IO.File]::SetCreationTimeUtc($req.source,$created)
    [System.IO.File]::SetCreationTimeUtc($req.backup,$created)
    [System.IO.File]::SetLastWriteTimeUtc($req.backup,$written)
    [System.IO.File]::SetAttributes($req.source,[System.IO.FileAttributes]([int]($req.metadata.attributes)))
    [System.IO.File]::SetAttributes($req.backup,[System.IO.FileAttributes]([int]($req.metadata.attributes)))
    $stageMeta=QualifiedReplacementFile $req.source $req.expected $req.nextSha
    $backupMeta=QualifiedReplacementFile $req.backup $req.expected $req.priorSha
    $targetMeta=QualifiedReplacementFile $req.target $req.expected $req.priorSha
    if($stageMeta.creation -cne $req.metadata.creation -or $stageMeta.attributes -ne $req.metadata.attributes -or -not (SameReplacementMetadata $backupMeta $req.metadata) -or -not (SameReplacementMetadata $targetMeta $req.metadata)){RefuseAcl 'ACL_REPLACE_METADATA_CHANGED'}
    $script:failureReason='PS_RESPONSE_JSON'
    AssertReplacementParent $req
    $script:failureReason='PS_RESPONSE_JSON'
    WriteAclJson (Microsoft.PowerShell.Utility\ConvertTo-Json -InputObject @($stageMeta) -Compress)
  }
  'replace-readback'{
    AssertReplacementParent $req
    $targetMeta=QualifiedReplacementFile $req.target $req.expected $req.nextSha 'ACL_REPLACE_TARGET_DESCRIPTOR' 'ACL_REPLACE_TARGET_BYTES'
    $backupMeta=QualifiedReplacementFile $req.backup $req.expected $req.priorSha 'ACL_REPLACE_BACKUP_DESCRIPTOR' 'ACL_REPLACE_BACKUP_BYTES'
    if(-not (SameReplacementMetadata $targetMeta $req.stageMetadata) -or -not (SameReplacementMetadata $backupMeta $req.metadata)){RefuseAcl 'ACL_REPLACE_METADATA_CHANGED'}
    $script:failureReason='PS_RESPONSE_JSON'
    AssertReplacementParent $req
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
// Keep only a small fixed bootstrap on the Windows command line.
// The complete authored operator is supplied on a private binary stdin
// pipe, never interpolated from the request or environment. CreateProcessW
// limits the entire command line to 32,767 UTF-16 code units.
const operatorSource=Buffer.from(script,'utf8');
const operatorSourceMaximum=64*1024;
const operatorSourceDigest=createHash('sha256').update(operatorSource).digest('hex');
const operatorBootstrap=String.raw`
$ErrorActionPreference='Stop'
$reason='PS_BOOTSTRAP_INPUT'
try{
  $inputStream=[Console]::OpenStandardInput()
  $memory=[System.IO.MemoryStream]::new()
  try{
    $chunk=[byte[]]::new(4096)
    while(($count=$inputStream.Read($chunk,0,$chunk.Length)) -gt 0){
      if($memory.Length+$count -gt 65536){throw 'bounded fixed operator refused'}
      $memory.Write($chunk,0,$count)
    }
    $fixedSource=$memory.ToArray()
  }finally{$memory.Dispose();$inputStream.Dispose()}
  $reason='PS_BOOTSTRAP_DIGEST'
  $sha=[System.Security.Cryptography.SHA256]::Create()
  try{$digest=([BitConverter]::ToString($sha.ComputeHash($fixedSource))).Replace('-','').ToLowerInvariant()}
  finally{$sha.Dispose()}
  if($digest -cne '${operatorSourceDigest}') {throw 'fixed operator digest refused'}
  $reason='PS_BOOTSTRAP_EXECUTION'
  $source=[System.Text.UTF8Encoding]::new($false,$true).GetString($fixedSource)
  & ([ScriptBlock]::Create($source))
}catch{
  # Fixed finite stage only, no native error, script, request, or path.
  $bytes=[System.Text.UTF8Encoding]::new($false).GetBytes(('{"ok":false,"reason":"'+$reason+'"}'))
  $outputStream=[Console]::OpenStandardOutput()
  $outputStream.Write($bytes,0,$bytes.Length)
  $outputStream.Flush()
  exit 0
}
`;
const encodedOperatorBootstrap=Buffer.from(operatorBootstrap,'utf16le').toString('base64');

// Public diagnostics are a fixed vocabulary, not subprocess details.
const operatorReasons=new Set([
  'PS_BOOT','PS_BOOTSTRAP_INPUT','PS_BOOTSTRAP_DIGEST','PS_BOOTSTRAP_EXECUTION','PS_REQUEST_JSON','PS_CURRENT_IDENTITY','PS_OPERATION','PS_UNKNOWN_OPERATION','PS_RESPONSE_JSON',
  'ACL_VOLUME_QUERY','ACL_VOLUME_UNQUALIFIED','ACL_ATTRIBUTES_READ','ACL_TARGET_REPARSE','ACL_TARGET_KIND',
  'ACL_SECURITY_READ','ACL_NONCANONICAL','ACL_DESCRIPTOR_READ','ACL_OWNER_OR_DACL','ACL_RULE_COUNT','ACL_RULE_ITEM','ACL_RULE_TYPE','ACL_RULE_UNSUPPORTED',
  'ACL_RULE_QUALIFIER','ACL_RULE_SID','ACL_RULE_MASK','ACL_RULE_FLAGS','ACL_RULE_INHERITANCE',
  'ACL_BROAD_ALLOW','ACL_QUALIFIER_UNSUPPORTED','ACL_INHERIT_RIGHTS','ACL_FILE_DIGEST','ACL_FILE_SIZE',
  'ACL_STAGE_PREPARE','ACL_STAGE_PREPARE_DESCRIPTOR','ACL_STAGE_EMPTY_READ','ACL_STAGE_NOT_EMPTY','ACL_STAGE_OWNER_PREPARE','ACL_STAGE_GROUP_PREPARE','ACL_STAGE_OWNER_GROUP_PREPARE','ACL_STAGE_READBACK','ACL_STAGE_DESCRIPTOR_PARSE','ACL_STAGE_OWNER_BEFORE','ACL_STAGE_GROUP_BEFORE','ACL_STAGE_OWNER_AFTER','ACL_STAGE_GROUP_AFTER','ACL_STAGE_DACL_COUNT_AFTER','ACL_STAGE_DACL_AFTER','ACL_STAGE_CONTROL_AFTER','ACL_MOVE_STAGE_CHANGED','ACL_MOVE_OCCUPIED','ACL_MOVE_CALL','ACL_MOVE_READBACK',
  'ACL_REPLACE_STAGE_CHANGED','ACL_REPLACE_OCCUPIED','ACL_REPLACE_CALL',
  'ACL_REPLACE_PARENT_DESCRIPTOR_CHANGED','ACL_REPLACE_ATTRIBUTES','ACL_REPLACE_UNSUPPORTED_ATTRIBUTES','ACL_REPLACE_STREAM_QUERY','ACL_REPLACE_UNSUPPORTED_STREAMS','ACL_REPLACE_METADATA','ACL_REPLACE_METADATA_CHANGED','ACL_REPLACE_METADATA_PREPARE',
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
  if(operatorSource.length>operatorSourceMaximum||encodedOperatorBootstrap.length>4096)aclRefusal('PS_BOOTSTRAP_INPUT');
  let result:ReturnType<typeof spawnSync>;
  try{result=spawnSync(shell,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',encodedOperatorBootstrap],{env,input:operatorSource,encoding:'utf8',timeout:15_000,killSignal:'SIGKILL',maxBuffer:128*1024,windowsHide:true,shell:false});}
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
function sameEmptyReservation(a:BigIntStats,b:BigIntStats):boolean{
  return a.size===0n&&b.size===0n&&samePhysicalFile(a,b)&&a.birthtimeNs===b.birthtimeNs;
}
function assertEmptyReservation(path:string,expected:BigIntStats):void{
  const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try{
    const opened=fstatSync(fd,{bigint:true});
    if(!sameEmptyReservation(expected,opened)||!sameObject(expected,opened)||readSync(fd,Buffer.alloc(1),0,1,0)!==0)
      aclRefusal('ACL_TARGET_FILE_CHANGED');
    const readback=fstatSync(fd,{bigint:true}),named=identity(path,'file');
    if(!sameEmptyReservation(expected,readback)||!sameObject(expected,readback)||
      !sameEmptyReservation(expected,named)||!sameObject(expected,named))
      aclRefusal('ACL_TARGET_FILE_CHANGED');
  }finally{closeSync(fd);}
}
export function windowsPrivateAcls(requests:AclRequest[]):(string|undefined)[]{
  return reviewWindowsPrivateAcls(requests);
}
// Isolated actual registration fixture progress only. Each receipt follows
// complete owner/descriptor/identity validation below, not process activity.
// No pathname, input, account, descriptor or other user data is emitted.
let completedRegistrationAclReviews=0;
function observeCompletedRegistrationAclReview():void{
  if(process.argv[2]!=='registrations'||process.env.HARNESS_BUDDY_TESTING!=='1'||
     process.env.HARNESS_BUDDY_TEST_REGISTRATION_PROGRESS!=='1')return;
  writeSync(2,'HB_TEST_REGISTRATION_ACL_COMPLETED '+(++completedRegistrationAclReviews)+'\n');
}
function reviewWindowsPrivateAcls(requests:AclRequest[],emptyReservation?:string):(string|undefined)[]{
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
    let recheck=row.kind==='directory'?directoryReview(row.before,after):false;
    if(row.kind==='file'&&!sameObject(row.before,after)){
      // A cooperating SQLite reservation may touch timestamps as concurrent
      // handles acquire/release an otherwise empty lock database. Never
      // accept changed content, links, identity or mode, and never relax
      // ordinary database, sidecar, registry or native wiring admission.
      if(row.path!==emptyReservation||!sameEmptyReservation(row.before,after))aclRefusal('ACL_TARGET_FILE_CHANGED');
      assertEmptyReservation(row.path,after);
      recheck=true;
    }
    return {row,after,receipt:receipts[i]!,recheck};
  });
  const drift=reviewed.filter(row=>row.recheck);
  if(drift.length){
    // One bounded, fresh native ACL query for precisely the directories
    // whose child namespace changed. Both exact descriptors must agree;
    // a real owner/DACL change or replacement is never adopted.
    const rechecked=inspect(drift.map(({row})=>row));
    for(const [i,row] of drift.entries())if(rechecked[i]!==row.receipt)
      aclRefusal(row.row.kind==='directory'?'ACL_TARGET_DIRECTORY_DESCRIPTOR_CHANGED':'ACL_TARGET_FILE_CHANGED');
    // Do not let the additional native query weaken the original file
    // fences, nor adopt new drift on a previously stable directory.
    for(const checked of reviewed){
      const after=identity(checked.row.path,checked.row.kind);
      if(checked.row.kind==='file'){
        if(checked.row.path===emptyReservation&&checked.recheck){
          // Only the original admitted metadata drift is eligible. The
          // second native receipt and final named/opened EOF read must retain
          // its exact metadata, including ctime/mtime. A new ACL/identity or
          // timestamp change after that receipt is never accepted or retried.
          if(!sameEmptyReservation(checked.after,after)||!sameObject(checked.after,after))aclRefusal('ACL_TARGET_FILE_CHANGED');
          assertEmptyReservation(checked.row.path,checked.after);
        }else if(!sameObject(checked.after,after))aclRefusal('ACL_TARGET_FILE_CHANGED');
      }else if(directoryReview(checked.after,after)&&!checked.recheck)aclRefusal('ACL_TARGET_DIRECTORY_NEW_DRIFT');
    }
  }
  for(const checked of reviewed)result[checked.row.index]=checked.receipt;
  observeCompletedRegistrationAclReview();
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
export function ensureWindowsPrivateFile(path:string,reviewWith:AclRequest[]=[]):void{
  if(!WINDOWS)return;
  if(reviewWith.length>=32)throw new Error('Windows ACL path review limit exceeded.');
  ensureWindowsPrivateDirectory(dirname(path));
  let fd:number|undefined;
  try{fd=openSync(path,'wx',0o600);}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
  if(fd!==undefined)closeSync(fd);
  // Review these same-boundary companion paths with the just-created file
  // in a single native invocation. No ACL verdict is reused across writes.
  windowsPrivateAcls([{path,kind:'file'},...reviewWith]);
}
/** Narrow admission for the existing never-written telemetry SQLite reservation
 * only. The mutable DB and every sidecar continue to require ordinary strict
 * authority. Readers never create the lock. A timestamp-only change to the
 * exact empty file requires two freshly equal native descriptors and exact
 * named/opened zero-byte proof; no transaction body is retried. */
export function windowsTelemetryReservation(home:string,readOnly:boolean):void{
  if(!WINDOWS)return;
  const directory=resolve(home),path=join(directory,'hook-activity-lock.sqlite');
  const sidecars=['-wal','-shm','-journal'].map(suffix=>({path:path+suffix,kind:'file' as const,optional:true}));
  // Existing reservations need one fresh combined parent/file/sidecar
  // review, not an immediately preceding duplicate parent-only review. The
  // absence case is different: qualify the parent before *any* exclusive
  // creation. A contender cannot adopt an unchecked file or create on read.
  let exists=true;
  try{lstatSync(path);}catch(error){if(!absent(error))throw error;exists=false;}
  if(!exists&&!readOnly){
    windowsPrivateAcls([{path:directory,kind:'directory',children:true},...sidecars]);
    let fd:number|undefined;
    try{fd=openSync(path,'wx',0o600);}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
    if(fd!==undefined)closeSync(fd);
  }
  reviewWindowsPrivateAcls([{path:directory,kind:'directory',children:true},{path,kind:'file'},...sidecars],path);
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
type ReplacementMetadata={creation:string;write:string;attributes:32|128};
function replacementMetadata(answer:unknown):ReplacementMetadata{
  const row=Array.isArray(answer)&&answer.length===1?answer[0] as Partial<ReplacementMetadata>|undefined:undefined;
  if(!row||Object.keys(row).length!==3||typeof row.creation!=='string'||typeof row.write!=='string'||!/^\d{1,19}$/.test(row.creation)||!/^\d{1,19}$/.test(row.write)||(row.attributes!==32&&row.attributes!==128))aclRefusal('ACL_REPLACE_METADATA');
  return {creation:row.creation,write:row.write,attributes:row.attributes};
}
function samePhysicalFile(a:BigIntStats,b:BigIntStats):boolean{
  return a.ino!==0n&&a.dev===b.dev&&a.ino===b.ino&&a.nlink===1n&&b.nlink===1n&&a.size===b.size&&a.mode===b.mode;
}
function sameFileReceipt(a:BigIntStats,b:BigIntStats):boolean{
  return samePhysicalFile(a,b)&&sameObject(a,b)&&a.birthtimeNs===b.birthtimeNs;
}
function assertAbsentReplacement(path:string):void{
  try{lstatSync(path);}catch(error){if(absent(error))return;aclRefusal('ACL_REPLACE_OCCUPIED');}
  aclRefusal('ACL_REPLACE_OCCUPIED');
}
function flushReplacementFile(path:string,receipt:BigIntStats):void{
  let fd:number|undefined;
  try{
    fd=openSync(path,constants.O_RDWR|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
    if(!sameFileReceipt(receipt,fstatSync(fd,{bigint:true})))aclRefusal('ACL_REPLACE_STAGE_CHANGED');
    fsyncSync(fd);
    if(!sameFileReceipt(receipt,fstatSync(fd,{bigint:true}))||!sameFileReceipt(receipt,identity(path,'file')))aclRefusal('ACL_REPLACE_STAGE_CHANGED');
  }catch{aclRefusal('ACL_REPLACE_FLUSH');}
  finally{if(fd!==undefined)closeSync(fd);}
}
export function replaceWindowsAclFile(source:string,target:string,expected:string|undefined,prior:Buffer,next:Buffer,expectedPhysical?:{dev:string;ino:string;birthtimeNs:string;mode:string}):void{
  if(!WINDOWS)throw new Error('Windows ACL replacement is not available on this platform.');
  source=resolve(source);target=resolve(target);
  if(!expected||prior.length>maxConfigBytes||next.length>maxConfigBytes||dirname(source)!==dirname(target)||source===target)throw new Error('Unqualified Windows native replacement.');
  const dir=dirname(target);
  const parent=identity(dir,'directory'),admittedSource=identity(source,'file'),admittedTarget=identity(target,'file');
  if(admittedSource.dev!==parent.dev||admittedTarget.dev!==parent.dev||admittedSource.ino===0n||admittedTarget.ino===0n||admittedSource.ino===admittedTarget.ino||admittedSource.size!==BigInt(next.length)||admittedTarget.size!==BigInt(prior.length))aclRefusal('ACL_REPLACE_STAGE_CHANGED');
  if(expectedPhysical&&(String(admittedTarget.dev)!==expectedPhysical.dev||String(admittedTarget.ino)!==expectedPhysical.ino||String(admittedTarget.birthtimeNs)!==expectedPhysical.birthtimeNs||String(admittedTarget.mode)!==expectedPhysical.mode))aclRefusal('ACL_REPLACE_PRIOR_PHYSICAL_OWNER_CHANGED');
  const [parentAcl,sourceAcl,targetAcl]=windowsPrivateAcls([{path:dir,kind:'directory',children:true},{path:source,kind:'file'},{path:target,kind:'file'}]);
  if(sourceAcl!==expected||targetAcl!==expected)throw new Error('Windows native owner/DACL changed before replacement.');
  if(!parentAcl)aclRefusal('ACL_REPLACE_PARENT_DESCRIPTOR_CHANGED');
  // Physical directory identity alone is insufficient: an in-place DACL
  // edit can grant a third party deletion or creation of child paths.
  const checkParent=()=>{
    if(!sameDirectoryIdentity(parent,identity(dir,'directory'))||windowsPrivateAcl(dir,'directory',true)!==parentAcl||!sameDirectoryIdentity(parent,identity(dir,'directory')))aclRefusal('ACL_REPLACE_PARENT_DESCRIPTOR_CHANGED');
  };
  const request={source,target,parent:dir,parentAcl,expected,priorSha:sha(prior),nextSha:sha(next)};
  // Refuse alternate data streams and unsupported attributes before even
  // creating a private rollback file. No owner state is changed by this gate.
  const metadata=replacementMetadata(invoke({op:'replace-qualify',...request}));
  if(!sameFileReceipt(admittedSource,identity(source,'file'))||!sameFileReceipt(admittedTarget,identity(target,'file'))||!sameDirectoryIdentity(parent,identity(dir,'directory')))aclRefusal('ACL_REPLACE_STAGE_CHANGED');
  const backup=join(dir,'.hb-acl-backup-'+randomUUID()+'.bak');
  assertAbsentReplacement(backup);
  // Create an independent exclusive, exact private prior-byte backup before
  // the old target name is replaced. Never remove this copy on uncertainty.
  let fd:number;
  try{fd=openSync(backup,'wx',0o600);}catch{aclRefusal('ACL_REPLACE_BACKUP_IO');}
  let backedUp:BigIntStats;
  try{
    const empty=fstatSync(fd,{bigint:true});
    // Native prepare checks the exclusive empty file's private DACL before
    // and after applying the exact expected owner/group/Access descriptor. No owner bytes
    // are written until it returns an exact successful receipt.
    const preparedAcl=invoke({op:'prepare',path:backup,expected});
    if(!Array.isArray(preparedAcl)||preparedAcl.length!==1||preparedAcl[0]!==true)aclRefusal('ACL_STAGE_READBACK');
    const prepared=identity(backup,'file'),opened=fstatSync(fd,{bigint:true});
    if(!samePhysicalFile(empty,prepared)||!samePhysicalFile(opened,prepared)||prepared.size!==0n)aclRefusal('ACL_REPLACE_STAGE_CHANGED');
    checkParent();
    // Check the exclusive fd again after the independent directory review.
    if(!sameFileReceipt(prepared,identity(backup,'file'))||!sameFileReceipt(prepared,fstatSync(fd,{bigint:true})))aclRefusal('ACL_REPLACE_STAGE_CHANGED');
    try{writeFileSync(fd,prior);fsyncSync(fd);}catch{aclRefusal('ACL_REPLACE_BACKUP_IO');}
    backedUp=fstatSync(fd,{bigint:true});
  }finally{closeSync(fd);}
  if(!sameFileReceipt(backedUp,identity(backup,'file'))||backedUp.size!==BigInt(prior.length))aclRefusal('ACL_REPLACE_BACKUP_BYTES');
  // The actual native phase independently checks the private backup DACL,
  // exact prior-byte digest and stream inventory before allowing publication.
  const stageMetadata=replacementMetadata(invoke({op:'replace-prepare',...request,backup,metadata}));
  const stage=identity(source,'file'),priorCopy=identity(backup,'file');
  if(!samePhysicalFile(admittedSource,stage)||!samePhysicalFile(backedUp,priorCopy)||!sameFileReceipt(admittedTarget,identity(target,'file'))||!sameDirectoryIdentity(parent,identity(dir,'directory')))aclRefusal('ACL_REPLACE_STAGE_CHANGED');
  flushReplacementFile(source,stage);flushReplacementFile(backup,priorCopy);
  checkParent();
  if(!sameFileReceipt(stage,identity(source,'file'))||!sameFileReceipt(priorCopy,identity(backup,'file'))||!sameFileReceipt(admittedTarget,identity(target,'file'))||!sameDirectoryIdentity(parent,identity(dir,'directory')))aclRefusal('ACL_REPLACE_STAGE_CHANGED');
  // Node's qualified Windows libuv rename is MoveFileExW with
  // MOVEFILE_REPLACE_EXISTING only (no cross-volume copy). The source already
  // has the exact target owner/group/DACL. Unlike ReplaceFileW it does not
  // merge DACLs. This is path-based checked publication, not a CAS against
  // noncooperating editors or a crash-durability guarantee.
  try{renameSync(source,target);}catch{aclRefusal('ACL_REPLACE_CALL');}
  assertAbsentReplacement(source);
  const published=identity(target,'file');
  if(!samePhysicalFile(stage,published)||published.birthtimeNs!==stage.birthtimeNs||!sameFileReceipt(priorCopy,identity(backup,'file')))aclRefusal('ACL_REPLACE_STAGE_CHANGED');
  const answer=invoke({op:'replace-readback',...request,backup,metadata,stageMetadata});
  if(!Array.isArray(answer)||answer.length!==1||answer[0]!==true)throw new Error('Windows native replacement owner/DACL readback failed; retain backup for review.');
  const [publishedParentAcl,publishedAcl,backupAcl]=windowsPrivateAcls([{path:dir,kind:'directory',children:true},{path:target,kind:'file'},{path:backup,kind:'file'}]);
  if(publishedParentAcl!==parentAcl)aclRefusal('ACL_REPLACE_PARENT_DESCRIPTOR_CHANGED');
  if(publishedAcl!==expected||backupAcl!==expected)throw new Error('Windows native replacement owner/DACL readback failed; retain backup for review.');
  if(!readWindowsPrivateBytes(backup,maxConfigBytes,expected).equals(prior)||!readWindowsPrivateBytes(target,maxConfigBytes,expected).equals(next)||!sameFileReceipt(priorCopy,identity(backup,'file'))||!sameFileReceipt(published,identity(target,'file'))||!sameDirectoryIdentity(parent,identity(dir,'directory')))throw new Error('Windows native replacement exact byte readback failed; retain backup for review.');
  checkParent();
  if(!sameFileReceipt(priorCopy,identity(backup,'file'))||!sameFileReceipt(published,identity(target,'file')))aclRefusal('ACL_REPLACE_STAGE_CHANGED');
  assertAbsentReplacement(source);
  unlinkSync(backup);
}
