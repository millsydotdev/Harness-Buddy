import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ensureWindowsPrivateDirectory,moveWindowsAclNewFile,prepareWindowsAclReplacement,replaceWindowsAclFile,windowsPrivateAcl,windowsTelemetryReservation,writePrivateNewFile } from './windows_acl.js';
import { readRegistry,writeRegistry,rebuildIndex,searchIndex } from './store.js';
import { editNativeInstruction } from './native_writer.js';
import { registerScope } from './registrations.js';
import { approveCapabilityActivation,importCapability,nativeSkillLinked,restoreWiring,trustCapability,unpublishNativeSkill,wireCapability } from './capabilities.js';
import { importSkills,scanSkills,setSkillPermission,trustSkill } from './skills.js';
import fs from 'node:fs';

// Explicit authored ACL fixture, never operates on a real profile or harness.
// Actual Windows PowerShell / .NET applies synthetic local owner grants.
// Unknown SID is intentionally fictional and never resolved to an account.
function setFixtureAcl(path:string,kind:'file'|'directory',mode:'private'|'different-private'|'broad'|'unknown'|'no-inherit'|'no-propagate'):void{
  const script=String.raw`
$ErrorActionPreference='Stop'
$req=Microsoft.PowerShell.Utility\ConvertFrom-Json -InputObject $env:HB_TEST_ACL
$user=[System.Security.Principal.WindowsIdentity]::GetCurrent().User
$system=[System.Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$admin=[System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
$sections=[System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Group -bor [System.Security.AccessControl.AccessControlSections]::Access
if($req.kind -eq 'directory'){$acl=[System.IO.Directory]::GetAccessControl($req.path,$sections);$flags=[System.Security.AccessControl.InheritanceFlags]::ObjectInherit -bor [System.Security.AccessControl.InheritanceFlags]::ContainerInherit}
else{$acl=[System.IO.File]::GetAccessControl($req.path,$sections);$flags=[System.Security.AccessControl.InheritanceFlags]::None}
$acl.SetAccessRuleProtection($true,$false)
foreach($rule in @($acl.GetAccessRules($true,$false,[System.Security.Principal.SecurityIdentifier]))){$acl.RemoveAccessRuleSpecific($rule)}
$acl.SetOwner($user)
$ids=@($user,$system)
if($req.mode -ne 'different-private'){$ids+=,$admin}
foreach($id in $ids){
  $ownFlags=$flags
  $propagation=[System.Security.AccessControl.PropagationFlags]::None
  if($id.Value -eq $user.Value -and $req.kind -eq 'directory'){
    if($req.mode -eq 'no-inherit'){$ownFlags=[System.Security.AccessControl.InheritanceFlags]::None}
    if($req.mode -eq 'no-propagate'){$propagation=[System.Security.AccessControl.PropagationFlags]::NoPropagateInherit}
  }
  $rule=[System.Security.AccessControl.FileSystemAccessRule]::new($id,[System.Security.AccessControl.FileSystemRights]::FullControl,$ownFlags,$propagation,[System.Security.AccessControl.AccessControlType]::Allow)
  $acl.AddAccessRule($rule)
}
if($req.mode -eq 'broad' -or $req.mode -eq 'unknown'){
  if($req.mode -eq 'broad'){$sid='S-1-1-0'}else{$sid='S-1-5-21-111111111-222222222-333333333-4444'}
  $foreign=[System.Security.Principal.SecurityIdentifier]::new($sid)
  $rule=[System.Security.AccessControl.FileSystemAccessRule]::new($foreign,[System.Security.AccessControl.FileSystemRights]::ReadAndExecute,$flags,[System.Security.AccessControl.PropagationFlags]::None,[System.Security.AccessControl.AccessControlType]::Allow)
  $acl.AddAccessRule($rule)
}
if($req.kind -eq 'directory'){[System.IO.Directory]::SetAccessControl($req.path,$acl)}else{[System.IO.File]::SetAccessControl($req.path,$acl)}
`;
  const root=process.env.SystemRoot;
  assert.ok(root);
  const system=join(root,'System32');
  const shell=join(system,'WindowsPowerShell','v1.0','powershell.exe');
  const result=spawnSync(shell,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{env:{SystemRoot:root,WINDIR:root,PATH:system,PSModulePath:join(system,'WindowsPowerShell','v1.0','Modules'),HB_TEST_ACL:JSON.stringify({path,kind,mode})},encoding:'utf8',timeout:15_000,killSignal:'SIGKILL',windowsHide:true});
  assert.equal(result.status,0,result.stderr);
}
const winOnly={skip:process.platform!=='win32'?'Requires actual Windows NTFS owner/DACL and same-volume replacement behavior':false} as const;
test('Windows ACL operator actual private fixture and fixed nonsecret reason codes',winOnly,()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-win-acl-reason-')));
  const previous=process.env.SystemRoot;
  const originalSpawn=childProcess.spawnSync;
  const sentinel='private-diagnostic-must-never-appear';
  const refused=(reason:string)=>(error:unknown)=>error instanceof Error
    && error.message==='Windows private owner/DACL authority could not be verified; no unqualified access is allowed ('+reason+').'
    && !Object.hasOwn(error,'cause') && !String(error.stack).includes(sentinel);
  try{
    setFixtureAcl(root,'directory','private');
    const exact=windowsPrivateAcl(root,'directory',true);assert.ok(exact);
    // Real machine PowerShell now receives the long fixed authored source
    // through stdin rather than exceeding the Win32 command-line ceiling.
    let launched=false;
    try{
      childProcess.spawnSync=((...args:unknown[])=>{
        const options=args[2] as {env?:{HB_WINDOWS_ACL_REQUEST?:string};input?:Buffer;shell?:boolean};
        if(options.env?.HB_WINDOWS_ACL_REQUEST){
          const argv=args[1] as string[],encoded=argv[argv.indexOf('-EncodedCommand')+1]!;
          assert.equal(options.shell,false);assert.ok(encoded.length<4096);
          assert.ok(Buffer.isBuffer(options.input));
          assert.ok(Buffer.from(options.input.toString('utf8'),'utf16le').toString('base64').length>32767);
          assert.match(Buffer.from(encoded,'base64').toString('utf16le'),/OpenStandardInput/);
          launched=true;
        }
        return Reflect.apply(originalSpawn,childProcess,args);
      }) as typeof childProcess.spawnSync;
      syncBuiltinESMExports();
      assert.equal(windowsPrivateAcl(root,'directory',true),exact);
      assert.ok(launched);
      // Corrupt only the fixed private stdin transport of a real native
      // invocation. No request is executed with mismatched script bytes.
      for(const corrupt of ['digest','bound'] as const){
        childProcess.spawnSync=((...args:unknown[])=>{
          const options=args[2] as {env?:{HB_WINDOWS_ACL_REQUEST?:string};input?:Buffer};
          if(options.env?.HB_WINDOWS_ACL_REQUEST){
            assert.ok(Buffer.isBuffer(options.input));
            const input=corrupt==='digest'?Buffer.concat([options.input,Buffer.from(sentinel)]):Buffer.alloc(65537,0x20);
            return Reflect.apply(originalSpawn,childProcess,[args[0],args[1],{...options,input}]);
          }
          return Reflect.apply(originalSpawn,childProcess,args);
        }) as typeof childProcess.spawnSync;
        syncBuiltinESMExports();
        assert.throws(()=>windowsPrivateAcl(root,'directory',true),refused(corrupt==='digest'?'PS_BOOTSTRAP_DIGEST':'PS_BOOTSTRAP_INPUT'));
      }
    }finally{childProcess.spawnSync=originalSpawn;syncBuiltinESMExports();}
    assert.equal(windowsPrivateAcl(root,'directory',true),exact);
    assert.ok(previous);
    process.env.SystemRoot=previous.toUpperCase();
    assert.equal(windowsPrivateAcl(root,'directory',true),exact);
    process.env.SystemRoot=previous;
    for(const mode of ['no-inherit','no-propagate'] as const){
      setFixtureAcl(root,'directory',mode);
      // The exact directory is still private, but does not confer the
      // required inheritable current-owner rights to all descendants.
      assert.ok(windowsPrivateAcl(root,'directory',false));
      assert.throws(()=>windowsPrivateAcl(root,'directory',true),refused('ACL_INHERIT_RIGHTS'));
    }
    setFixtureAcl(root,'directory','private');
    assert.equal(windowsPrivateAcl(root,'directory',true),exact);
    setFixtureAcl(root,'directory','broad');
    assert.throws(()=>windowsPrivateAcl(root,'directory',true),refused('ACL_BROAD_ALLOW'));
    setFixtureAcl(root,'directory','unknown');
    assert.throws(()=>windowsPrivateAcl(root,'directory',true),refused('ACL_BROAD_ALLOW'));
    setFixtureAcl(root,'directory','private');
    assert.ok(windowsPrivateAcl(root,'directory',true));

    // The operator's stdout/stderr are never included in thrown diagnostics.
    // Inject only at this exact local transport boundary after real ACL proof.
    const response=(stdout:string,status=0)=>{
      childProcess.spawnSync=((..._args:unknown[])=>({status,stdout,stderr:sentinel,signal:null,pid:1,output:[null,stdout,sentinel]})) as unknown as typeof childProcess.spawnSync;
      syncBuiltinESMExports();
    };
    response(JSON.stringify({ok:false,reason:sentinel}));
    assert.throws(()=>windowsPrivateAcl(root,'directory',true),refused('PS_RESULT_PROTOCOL'));
    response(sentinel);
    assert.throws(()=>windowsPrivateAcl(root,'directory',true),refused('PS_RESULT_JSON'));
    response(JSON.stringify(['invalid-descriptor']));
    assert.throws(()=>windowsPrivateAcl(root,'directory',true),refused('ACL_TARGET_DESCRIPTOR_FORMAT'));
    response(sentinel,1);
    assert.throws(()=>windowsPrivateAcl(root,'directory',true),refused('PS_EXIT_NONZERO'));
    response(JSON.stringify({ok:false,reason:'ACL_SECURITY_READ'}));
    assert.throws(()=>windowsPrivateAcl(root,'directory',true),refused('ACL_SECURITY_READ'));
    for(const reason of ['ACL_STAGE_DESCRIPTOR_PARSE','ACL_STAGE_OWNER_BEFORE','ACL_STAGE_GROUP_BEFORE','ACL_STAGE_OWNER_AFTER','ACL_STAGE_GROUP_AFTER','ACL_STAGE_DACL_COUNT_AFTER','ACL_STAGE_DACL_AFTER','ACL_STAGE_CONTROL_AFTER']){
      response(JSON.stringify({ok:false,reason}));
      assert.throws(()=>windowsPrivateAcl(root,'directory',true),refused(reason));
    }
  }finally{
    childProcess.spawnSync=originalSpawn;syncBuiltinESMExports();
    if(previous===undefined)delete process.env.SystemRoot;else process.env.SystemRoot=previous;
    rmSync(root,{recursive:true,force:true});
  }
});

test('native Windows private store refuses broad and unknown DACL grants before registry read or mutation',winOnly,()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-win-private-store-')));
  try{
    setFixtureAcl(root,'directory','private');
    assert.ok(windowsPrivateAcl(root,'directory',true));
    const home=join(root,'store');ensureWindowsPrivateDirectory(home);
    const empty={version:4 as const,skills:[],capabilities:[],packageVersions:[]};
    writeRegistry(empty,home);
    const registry=join(home,'registry.json'),original=readFileSync(registry),initial=windowsPrivateAcl(registry);
    assert.ok(initial);assert.deepEqual(readRegistry(home,true).skills,[]);
    const originalNames=readdirSync(home).sort();
    const index=join(home,'index.sqlite'),indexBytes=readFileSync(index);
    setFixtureAcl(registry,'file','broad');
    assert.throws(()=>readRegistry(home,true),/owner\/DACL authority/);
    assert.throws(()=>writeRegistry(empty,home),/owner\/DACL authority/);
    assert.throws(()=>searchIndex('fixture',5,home),/owner\/DACL authority/);
    assert.deepEqual(readFileSync(index),indexBytes);
    assert.deepEqual(readFileSync(registry),original);
    assert.deepEqual(readdirSync(home).sort(),originalNames);
    setFixtureAcl(registry,'file','private');
    setFixtureAcl(home,'directory','unknown');
    assert.throws(()=>readRegistry(home,true),/owner\/DACL authority/);
    const unsafeChild=join(home,'unqualified-child');
    assert.throws(()=>ensureWindowsPrivateDirectory(unsafeChild),/owner\/DACL authority/);
    assert.equal(existsSync(unsafeChild),false);
    assert.deepEqual(readFileSync(registry),original);
    setFixtureAcl(home,'directory','private');
    assert.deepEqual(readRegistry(home,true).skills,[]);
    // A broad existing SQLite sidecar must refuse BEFORE new database creation.
    rmSync(index);
    const sidecar=index+'-wal';
    writePrivateNewFile(sidecar,'authored non-database sentinel');
    setFixtureAcl(sidecar,'file','broad');
    assert.throws(()=>rebuildIndex(home),/owner\/DACL authority/);
    assert.equal(existsSync(index),false);
    assert.equal(readFileSync(sidecar,'utf8'),'authored non-database sentinel');
    // A sidecar admitted in the pre-create snapshot must still be reviewed
    // alongside the new database before SQLite opens it. Change the real
    // authored sidecar just as the final native ACL request is invoked.
    setFixtureAcl(sidecar,'file','private');
    const originalSpawn=childProcess.spawnSync;
    let finalBatches=0;
    childProcess.spawnSync=((...args:unknown[])=>{
      const options=args[2] as {env?:NodeJS.ProcessEnv}|undefined;
      const raw=options?.env?.HB_WINDOWS_ACL_REQUEST;
      if(raw){
        const request=JSON.parse(raw) as {op?:string;rows?:{path:string}[]};
        if(request.op==='inspect'&&request.rows?.some(row=>row.path===index)&&request.rows.some(row=>row.path===sidecar)){
          finalBatches++;
          setFixtureAcl(sidecar,'file','broad');
        }
      }
      return Reflect.apply(originalSpawn,childProcess,args);
    }) as typeof childProcess.spawnSync;
    syncBuiltinESMExports();
    try{
      assert.throws(()=>rebuildIndex(home),/owner\/DACL authority/);
      assert.equal(finalBatches,1);
      assert.equal(statSync(index).size,0,'SQLite must not open the rejected empty file');
      assert.equal(readFileSync(sidecar,'utf8'),'authored non-database sentinel');
    }finally{childProcess.spawnSync=originalSpawn;syncBuiltinESMExports();}

  }finally{rmSync(root,{recursive:true,force:true});}
});

// Trigger real fixture changes immediately after the native ACL operator
// has returned its first actual descriptor, before Node's identity readback.
function exerciseDirectoryReviewChurn(root:string):void{
  const originalSpawn=childProcess.spawnSync;
  const dir=join(root,'review-churn');mkdirSync(dir);setFixtureAcl(dir,'directory','private');
  const expected=windowsPrivateAcl(dir,'directory',true);assert.ok(expected);
  let hits=0,serial=0;
  const hook=(target:string,mutate:()=>void)=>{
    hits=0;
    childProcess.spawnSync=((...args:unknown[])=>{
      const result=Reflect.apply(originalSpawn,childProcess,args) as ReturnType<typeof spawnSync>;
      const options=args[2] as {env?:NodeJS.ProcessEnv}|undefined;
      const raw=options?.env?.HB_WINDOWS_ACL_REQUEST;
      if(raw){
        const request=JSON.parse(raw) as {op:string;rows?:{path:string}[]};
        if(request.op==='inspect'&&request.rows?.some(row=>row.path===target)){
          hits++;
          if(hits===1){assert.equal(result.status,0);mutate();}
        }
      }
      return result;
    }) as unknown as typeof childProcess.spawnSync;
    syncBuiltinESMExports();
  };
  const churn=()=>{
    const before=statSync(dir,{bigint:true});
    writeFileSync(join(dir,'authored-sibling-'+(++serial)),'Fixture child.');
    // Force a distinct observed native write time even on NTFS timestamp
    // coalescing; this is actual fixture metadata, not a mocked stat.
    fs.utimesSync(dir,new Date(Number(before.atimeMs)),new Date(Number(before.mtimeMs)+2000));
    assert.notEqual(statSync(dir,{bigint:true}).mtimeNs,before.mtimeNs);
  };
  const reset=()=>{childProcess.spawnSync=originalSpawn;syncBuiltinESMExports();};
  try{
    hook(dir,churn);
    assert.equal(windowsPrivateAcl(dir,'directory',true),expected);
    assert.equal(hits,2);
    reset();

    hook(dir,()=>{churn();setFixtureAcl(dir,'directory','different-private');});
    assert.throws(()=>windowsPrivateAcl(dir,'directory',true),/ACL_TARGET_DIRECTORY_DESCRIPTOR_CHANGED/);
    assert.equal(hits,2);
    reset();setFixtureAcl(dir,'directory','private');assert.equal(windowsPrivateAcl(dir,'directory',true),expected);

    hook(dir,()=>{churn();setFixtureAcl(dir,'directory','broad');});
    assert.throws(()=>windowsPrivateAcl(dir,'directory',true),/ACL_BROAD_ALLOW/);
    assert.equal(hits,2);
    reset();setFixtureAcl(dir,'directory','private');

    const file=join(dir,'owner.txt');writePrivateNewFile(file,'Original fixture.');
    hook(file,()=>writeFileSync(file,'Different and longer fixture bytes.'));
    assert.throws(()=>windowsPrivateAcl(file,'file'),/ACL_TARGET_FILE_CHANGED/);
    assert.equal(hits,1);
    reset();assert.equal(readFileSync(file,'utf8'),'Different and longer fixture bytes.');

    const target=join(root,'identity-target'),saved=join(root,'identity-original');
    mkdirSync(target);setFixtureAcl(target,'directory','private');
    const original=statSync(target,{bigint:true});
    hook(target,()=>{fs.renameSync(target,saved);mkdirSync(target);setFixtureAcl(target,'directory','private');assert.notEqual(statSync(target,{bigint:true}).ino,original.ino);});
    assert.throws(()=>windowsPrivateAcl(target,'directory',true),/ACL_TARGET_DIRECTORY_IDENTITY_CHANGED/);
    assert.equal(hits,1);
    reset();assert.equal(statSync(saved,{bigint:true}).ino,original.ino);
  }finally{reset();}
}
test('Windows ACL inherited native replacement exact bytes and descriptor preflight',winOnly,(t)=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-win-acl-replace-preflight-')));
  try{
    // Real inherited ACL on the ordinary runner fixture, plus a controlled
    // private inheritable parent. Never alter either existing target ACL.
    const explicit=join(root,'explicit');mkdirSync(explicit);setFixtureAcl(explicit,'directory','private');
    exerciseDirectoryReviewChurn(explicit);
    // Real protected current-user ownership against the runner's token
    // default stage ownership. No new owner bytes are written until native
    // exact owner/group/DACL preparation succeeds.
    const protectedTarget=join(explicit,'protected-stage-target'),stage=join(explicit,'protected-empty-stage');
    writePrivateNewFile(protectedTarget,'Authored prior owner.');setFixtureAcl(protectedTarget,'file','different-private');
    writePrivateNewFile(stage,Buffer.alloc(0));
    const expected=windowsPrivateAcl(protectedTarget),stageBefore=windowsPrivateAcl(stage);
    assert.ok(expected&&stageBefore);
    const protectedStageIdentity=lstatSync(stage,{bigint:true}).ino;
    t.diagnostic(/^O:.*?(?=G:)/.exec(stageBefore)?.[0]!==/^O:.*?(?=G:)/.exec(expected)?.[0]?'native stage default owner differs from protected target':'native stage and target default owner agree');
    assert.throws(()=>prepareWindowsAclReplacement(protectedTarget,expected),/staging file must be empty/);
    // Authored synthetic foreign owner and broad DACL: refuse BEFORE
    // mutating even an empty stage, with exact original private authority.
    const foreign=expected.replace(/^O:.*?(?=G:)/,'O:S-1-5-21-111111111-222222222-333333333-4444');
    assert.ok(foreign!==expected);
    assert.throws(()=>prepareWindowsAclReplacement(stage,foreign),/ACL_OWNER_OR_DACL/);
    const broad=expected+'(A;;FA;;;WD)';
    assert.throws(()=>prepareWindowsAclReplacement(stage,broad),/ACL_BROAD_ALLOW/);
    assert.ok(windowsPrivateAcl(stage)===stageBefore,'Rejected descriptor must not change stage authority.');
    assert.equal(lstatSync(stage,{bigint:true}).ino,protectedStageIdentity);assert.equal(readFileSync(stage).length,0);
    prepareWindowsAclReplacement(stage,expected);
    assert.ok(windowsPrivateAcl(stage)===expected,'Native prepared stage must match the exact reviewed descriptor.');
    assert.equal(lstatSync(stage,{bigint:true}).ino,protectedStageIdentity);assert.equal(readFileSync(stage).length,0);
    assert.equal(readFileSync(protectedTarget,'utf8'),'Authored prior owner.');
    assert.ok(windowsPrivateAcl(protectedTarget)===expected,'Original target authority must remain untouched.');
    // Real retained writable fd, matching the independent empty backup
    // creation route. Native empty check must coexist with this open handle.
    const openStage=join(explicit,'protected-open-backup-stage');
    const openFd=openSync(openStage,'wx',0o600);
    try{
      const openBefore=fstatSync(openFd,{bigint:true});
      assert.equal(openBefore.size,0n);
      prepareWindowsAclReplacement(openStage,expected);
      const openAfter=fstatSync(openFd,{bigint:true});
      assert.equal(openAfter.dev,openBefore.dev);assert.equal(openAfter.ino,openBefore.ino);
      assert.equal(openAfter.size,0n);assert.equal(lstatSync(openStage,{bigint:true}).ino,openBefore.ino);
      assert.ok(windowsPrivateAcl(openStage)===expected,'Open backup stage must retain exact reviewed owner/group/DACL.');
    }finally{closeSync(openFd);}
    assert.equal(readFileSync(openStage).length,0);
    assert.ok(windowsPrivateAcl(openStage)===expected,'Closed backup stage must retain the same exact descriptor.');
    for(const [dir,protectedFile] of [[root,false],[explicit,false],[explicit,true]] as const){
      // Fixed fixture categories only, never paths or security descriptors.
      t.diagnostic(protectedFile?'native replacement fixture: protected explicit private file':dir===root?'native replacement fixture: runner inherited parent':'native replacement fixture: explicit private inheritable parent');
      const file=join(dir,protectedFile?'protected-owner.md':'owner.md'),before=Buffer.from('Original owner bytes.\r\n'),after=Buffer.from('Original owner bytes.\r\nAuthored edit.\r\n');
      writePrivateNewFile(file,before);if(protectedFile)setFixtureAcl(file,'file','different-private');
      const acl=windowsPrivateAcl(file);assert.ok(acl);
      const original=lstatSync(file,{bigint:true});
      assert.equal(editNativeInstruction(file,false,'fixture-inherited-replace',()=>after.toString('utf8')),'update');
      const published=lstatSync(file,{bigint:true});
      assert.notEqual(published.ino,original.ino);
      assert.equal(published.birthtimeNs,original.birthtimeNs);
      assert.deepEqual(readFileSync(file),after);assert.equal(windowsPrivateAcl(file),acl);
      assert.equal(editNativeInstruction(file,false,'fixture-inherited-restore',()=>before.toString('utf8')),'update');
      assert.equal(lstatSync(file,{bigint:true}).birthtimeNs,original.birthtimeNs);
      assert.deepEqual(readFileSync(file),before);assert.equal(windowsPrivateAcl(file),acl);
      assert.equal(readdirSync(dir).some(name=>name.startsWith('.hb-acl-backup-')),false);
    }
    // Real alternate NTFS streams and read-only attributes are not silently
    // dropped to make replacement pass. Use direct primitive so an enclosing
    // writer's conservative uncertainty fence cannot obscure this negative.
    for(const kind of ['target-stream','source-stream','target-readonly','source-readonly'] as const){
      const source=join(root,kind+'-stage'),target=join(root,kind+'-owner');
      const prior=Buffer.from('Original checked owner.'),next=Buffer.from('Prepared checked stage.');
      writePrivateNewFile(target,prior);writePrivateNewFile(source,next);
      const acl=windowsPrivateAcl(target);assert.ok(acl);assert.equal(windowsPrivateAcl(source),acl);
      const affected=kind.startsWith('target')?target:source;
      const stream=affected+':hb-authored-fixture';
      if(kind.endsWith('stream'))writeFileSync(stream,'Authored alternate stream.');
      else chmodSync(affected,0o444);
      try{
        const sourceId=lstatSync(source,{bigint:true}).ino,targetId=lstatSync(target,{bigint:true}).ino;
        assert.throws(()=>replaceWindowsAclFile(source,target,acl,prior,next),kind.endsWith('stream')?/ACL_REPLACE_UNSUPPORTED_STREAMS/:/ACL_REPLACE_UNSUPPORTED_ATTRIBUTES/);
        assert.equal(lstatSync(source,{bigint:true}).ino,sourceId);assert.equal(lstatSync(target,{bigint:true}).ino,targetId);
        assert.deepEqual(readFileSync(target),prior);assert.deepEqual(readFileSync(source),next);
        assert.equal(windowsPrivateAcl(target),acl);assert.equal(windowsPrivateAcl(source),acl);
        if(kind.endsWith('stream'))assert.equal(readFileSync(stream,'utf8'),'Authored alternate stream.');
        assert.equal(readdirSync(root).some(name=>name.startsWith('.hb-acl-backup-')),false);
      }finally{if(kind.endsWith('readonly'))chmodSync(affected,0o600);}
    }
    // A competing edit to the independent private copy before admission
    // must not replace the target or retire the now-unqualified copy.
    const tamperSource=join(root,'tamper-stage'),tamperTarget=join(root,'tamper-owner');
    const tamperPrior=Buffer.from('Original exact prior.'),tamperNext=Buffer.from('Prepared next owner.');
    writePrivateNewFile(tamperTarget,tamperPrior);writePrivateNewFile(tamperSource,tamperNext);
    const tamperAcl=windowsPrivateAcl(tamperTarget);assert.ok(tamperAcl);
    const tamperSpawn=childProcess.spawnSync;let tamperedBackup='';
    try{
      childProcess.spawnSync=((...args:unknown[])=>{
        const payload=(args[2] as {env?:{HB_WINDOWS_ACL_REQUEST?:string}})?.env?.HB_WINDOWS_ACL_REQUEST;
        if(payload){const request=JSON.parse(payload) as {op:string;backup?:string};if(request.op==='replace-prepare'){
          assert.ok(request.backup?.startsWith(join(root,'.hb-acl-backup-')));
          tamperedBackup=request.backup!;
          writeFileSync(tamperedBackup,'Authored competing backup edit.');
        }}
        return Reflect.apply(tamperSpawn,childProcess,args);
      }) as typeof childProcess.spawnSync;
      syncBuiltinESMExports();
      assert.throws(()=>replaceWindowsAclFile(tamperSource,tamperTarget,tamperAcl,tamperPrior,tamperNext),/ACL_REPLACE_STAGE_CHANGED/);
    }finally{childProcess.spawnSync=tamperSpawn;syncBuiltinESMExports();}
    assert.ok(tamperedBackup);assert.deepEqual(readFileSync(tamperTarget),tamperPrior);assert.deepEqual(readFileSync(tamperSource),tamperNext);
    assert.equal(windowsPrivateAcl(tamperTarget),tamperAcl);assert.equal(readFileSync(tamperedBackup,'utf8'),'Authored competing backup edit.');
    // Retire only the deliberately altered authored fixture now observed by
    // the test itself; the product must have retained it on refusal.
    rmSync(tamperedBackup);
    // Real in-place changes to a protected native directory must neither
    // authorize publishing bytes nor allow a prior copy to be discarded.
    for(const phase of ['prepare','replace-prepare','replace-readback'] as const){
      const dir=join(root,'parent-drift-'+phase);mkdirSync(dir);setFixtureAcl(dir,'directory','private');
      const source=join(dir,'stage'),target=join(dir,'owner');
      const prior=Buffer.from('Original protected owner.'),next=Buffer.from('Prepared protected owner.');
      writePrivateNewFile(target,prior);writePrivateNewFile(source,next);
      setFixtureAcl(target,'file','different-private');setFixtureAcl(source,'file','different-private');
      const expected=windowsPrivateAcl(target);assert.ok(expected);assert.equal(windowsPrivateAcl(source),expected);
      const parentAcl=windowsPrivateAcl(dir,'directory',true),parentId=lstatSync(dir,{bigint:true}).ino;
      const sourceId=lstatSync(source,{bigint:true}).ino,targetId=lstatSync(target,{bigint:true}).ino;
      const original=childProcess.spawnSync;let changed=false;
      try{
        childProcess.spawnSync=((...args:unknown[])=>{
          const result=Reflect.apply(original,childProcess,args) as ReturnType<typeof spawnSync>;
          const payload=(args[2] as {env?:{HB_WINDOWS_ACL_REQUEST?:string}})?.env?.HB_WINDOWS_ACL_REQUEST;
          if(payload&&!changed&&JSON.parse(payload).op===phase){
            assert.equal(result.status,0);assert.ok(Array.isArray(JSON.parse(String(result.stdout))));
            changed=true;setFixtureAcl(dir,'directory',phase==='replace-prepare'?'broad':'different-private');
            assert.equal(lstatSync(dir,{bigint:true}).ino,parentId);
          }
          return result;
        }) as typeof childProcess.spawnSync;
        syncBuiltinESMExports();
        assert.throws(()=>replaceWindowsAclFile(source,target,expected,prior,next),/ACL_REPLACE_PARENT_DESCRIPTOR_CHANGED|ACL_BROAD_ALLOW/);
      }finally{childProcess.spawnSync=original;syncBuiltinESMExports();}
      assert.equal(changed,true);
      if(phase==='replace-prepare')assert.throws(()=>windowsPrivateAcl(dir,'directory',true),/ACL_BROAD_ALLOW/);
      else assert.notEqual(windowsPrivateAcl(dir,'directory',true),parentAcl);
      const copies=readdirSync(dir).filter(name=>name.startsWith('.hb-acl-backup-'));
      assert.equal(copies.length,1);const copy=join(dir,copies[0]!);
      // The copy's protected file ACL and actual original or zero-byte
      // pre-admission contents remain intact, notwithstanding parent drift.
      assert.equal(windowsPrivateAcl(copy),expected);
      assert.deepEqual(readFileSync(copy),phase==='prepare'?Buffer.alloc(0):prior);
      if(phase==='replace-readback'){
        assert.equal(existsSync(source),false);assert.equal(lstatSync(target,{bigint:true}).ino,sourceId);
        assert.deepEqual(readFileSync(target),next);
      }else{
        assert.equal(lstatSync(source,{bigint:true}).ino,sourceId);assert.equal(lstatSync(target,{bigint:true}).ino,targetId);
        assert.deepEqual(readFileSync(source),next);assert.deepEqual(readFileSync(target),prior);
        assert.equal(windowsPrivateAcl(source),expected);
      }
      assert.equal(windowsPrivateAcl(target),expected);
      setFixtureAcl(dir,'directory','private');
      assert.equal(windowsPrivateAcl(dir,'directory',true),parentAcl);
    }
    // Withhold only the final receipt after a real native move and actual
    // operator readback; retain the independently verified private prior copy.
    const faultSource=join(root,'fault-stage'),faultTarget=join(root,'fault-owner');
    const faultPrior=Buffer.from('Original exact prior.'),faultNext=Buffer.from('Actual next owner.');
    writePrivateNewFile(faultTarget,faultPrior);writePrivateNewFile(faultSource,faultNext);
    const faultAcl=windowsPrivateAcl(faultTarget);assert.ok(faultAcl);
    const stageIdentity=lstatSync(faultSource,{bigint:true});
    const spawn=childProcess.spawnSync;let actualReadback=false;
    try{
      childProcess.spawnSync=((...args:unknown[])=>{
        const payload=(args[2] as {env?:{HB_WINDOWS_ACL_REQUEST?:string}})?.env?.HB_WINDOWS_ACL_REQUEST;
        const result=Reflect.apply(spawn,childProcess,args);
        if(payload&&JSON.parse(payload).op==='replace-readback'){
          assert.equal(result.status,0);assert.deepEqual(JSON.parse(String(result.stdout)),[true]);actualReadback=true;
          return {...result,stdout:'{"ok":false,"reason":"ACL_REPLACE_METADATA_CHANGED"}'};
        }
        return result;
      }) as typeof childProcess.spawnSync;
      syncBuiltinESMExports();
      assert.throws(()=>replaceWindowsAclFile(faultSource,faultTarget,faultAcl,faultPrior,faultNext),/ACL_REPLACE_METADATA_CHANGED/);
    }finally{childProcess.spawnSync=spawn;syncBuiltinESMExports();}
    assert.equal(actualReadback,true);assert.equal(existsSync(faultSource),false);
    assert.deepEqual(readFileSync(faultTarget),faultNext);assert.equal(windowsPrivateAcl(faultTarget),faultAcl);
    assert.equal(lstatSync(faultTarget,{bigint:true}).ino,stageIdentity.ino);
    const backups=readdirSync(root).filter(name=>name.startsWith('.hb-acl-backup-'));
    assert.equal(backups.length,1);const retained=join(root,backups[0]!);
    assert.deepEqual(readFileSync(retained),faultPrior);assert.equal(windowsPrivateAcl(retained),faultAcl);
    assert.notEqual(lstatSync(retained,{bigint:true}).ino,lstatSync(faultTarget,{bigint:true}).ino);
  }finally{rmSync(root,{recursive:true,force:true});}
});
test('native Windows checked text replacement and real Pi rollback preserve exact prior owner bytes and DACL',winOnly,()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-win-acl-native-')));
  try{
    setFixtureAcl(root,'directory','private');
    const project=join(root,'project'),data=join(root,'library'),source=join(root,'source');
    for(const dir of [project,data,source])ensureWindowsPrivateDirectory(dir);
    const stage=join(project,'stage'),occupied=join(project,'occupied'),newTarget=join(project,'new-native');
    const stagedBytes=Buffer.from('Authored new native configuration.');
    writePrivateNewFile(stage,stagedBytes);const stageAcl=windowsPrivateAcl(stage);assert.ok(stageAcl);
    writePrivateNewFile(occupied,'Existing owner bytes');
    assert.throws(()=>moveWindowsAclNewFile(stage,occupied,stagedBytes),/already exists/);
    assert.deepEqual(readFileSync(stage),stagedBytes);assert.equal(readFileSync(occupied,'utf8'),'Existing owner bytes');
    // Count real subprocess launches, forwarding every call to the original
    // operator. No fabricated ACL receipt and no timing-sensitive stopwatch.
    const realAclPhases=(action:()=>void):string[]=>{
      const phases:string[]=[];
      const original=childProcess.spawnSync;
      childProcess.spawnSync=((...args:unknown[])=>{
        const payload=(args[2] as {env?:{HB_WINDOWS_ACL_REQUEST?:string}})?.env?.HB_WINDOWS_ACL_REQUEST;
        if(payload){
          const request=JSON.parse(payload) as {op:string;rows?:unknown[]};
          phases.push(request.op==='inspect'?'inspect:'+request.rows?.length:request.op);
        }
        return Reflect.apply(original,childProcess,args);
      }) as typeof childProcess.spawnSync;
      syncBuiltinESMExports();
      try{action();}finally{childProcess.spawnSync=original;syncBuiltinESMExports();}
      return phases;
    };
    assert.deepEqual(realAclPhases(()=>moveWindowsAclNewFile(stage,newTarget,stagedBytes)),
      ['inspect:2','inspect:1','inspect:1','move-new','inspect:1','inspect:1']);
    assert.equal(existsSync(stage),false);assert.deepEqual(readFileSync(newTarget),stagedBytes);assert.equal(windowsPrivateAcl(newTarget),stageAcl);
    const replacement=join(project,'replacement-stage'),replacementBytes=Buffer.from('Authored replacement configuration.');
    writePrivateNewFile(replacement,replacementBytes);
    assert.equal(windowsPrivateAcl(replacement),stageAcl);
    const replacementIdentity=lstatSync(replacement,{bigint:true}),oldTargetIdentity=lstatSync(newTarget,{bigint:true});
    // A same-byte, same-DACL replacement is still a different owner. A
    // caller that captured the old physical owner must refuse to adopt it.
    const sameBytesStage=join(project,'same-bytes-stage');
    writePrivateNewFile(sameBytesStage,stagedBytes);
    assert.equal(windowsPrivateAcl(sameBytesStage),stageAcl);
    replaceWindowsAclFile(sameBytesStage,newTarget,stageAcl,stagedBytes,stagedBytes);
    const substitutedIdentity=lstatSync(newTarget,{bigint:true});
    assert.notEqual(substitutedIdentity.ino,oldTargetIdentity.ino);
    assert.equal(windowsPrivateAcl(newTarget),stageAcl);
    assert.deepEqual(readFileSync(newTarget),stagedBytes);
    assert.throws(()=>replaceWindowsAclFile(replacement,newTarget,stageAcl,stagedBytes,replacementBytes,{
      dev:String(oldTargetIdentity.dev),ino:String(oldTargetIdentity.ino),birthtimeNs:String(oldTargetIdentity.birthtimeNs),mode:String(oldTargetIdentity.mode),
    }),/ACL_REPLACE_PRIOR_PHYSICAL_OWNER_CHANGED/);
    assert.deepEqual(readFileSync(newTarget),stagedBytes);
    assert.deepEqual(readFileSync(replacement),replacementBytes);
    assert.deepEqual(realAclPhases(()=>replaceWindowsAclFile(replacement,newTarget,stageAcl,stagedBytes,replacementBytes)),
      ['inspect:3','replace-qualify','prepare','inspect:1','replace-prepare','inspect:1','replace-readback','inspect:3','inspect:1','inspect:1','inspect:1','inspect:1','inspect:1']);
    assert.equal(existsSync(replacement),false);
    assert.equal(lstatSync(newTarget,{bigint:true}).ino,replacementIdentity.ino);
    assert.equal(lstatSync(newTarget,{bigint:true}).birthtimeNs,oldTargetIdentity.birthtimeNs);
    assert.deepEqual(readFileSync(newTarget),replacementBytes);
    assert.equal(windowsPrivateAcl(newTarget),stageAcl);
    assert.equal(readdirSync(project).some(name=>name.startsWith('.hb-acl-backup-')),false);
    const file=join(project,'AGENTS.md'),owner=Buffer.from('# Existing context\r\nOwner retained.\r\n');
    writePrivateNewFile(file,owner);
    setFixtureAcl(file,'file','different-private');
    const acl=windowsPrivateAcl(file);assert.ok(acl);
    assert.equal(editNativeInstruction(file,false,'fixture-acl-edit',text=>text+'New gateway text.\r\n'),'update');
    assert.equal(windowsPrivateAcl(file),acl);
    assert.equal(readFileSync(file,'utf8'),owner.toString('utf8')+'New gateway text.\r\n');
    assert.equal(editNativeInstruction(file,false,'fixture-acl-restore',()=>owner.toString('utf8')),'update');
    assert.deepEqual(readFileSync(file),owner);assert.equal(windowsPrivateAcl(file),acl);
    assert.equal(readdirSync(project).some(name=>name.startsWith('.hb-acl-backup-')),false);
    setFixtureAcl(file,'file','broad');
    assert.throws(()=>editNativeInstruction(file,false,'fixture-unsafe-edit',text=>text+'wrong'),/owner\/DACL authority/);
    assert.deepEqual(readFileSync(file),owner);
    setFixtureAcl(file,'file','different-private');assert.equal(windowsPrivateAcl(file),acl);
    writePrivateNewFile(join(source,'context.md'),'# Authored private context\n\nExact fixture rule.\n');
    const rule=importCapability('rule',source,{home:data,name:'acl-fixture'});
    trustCapability(rule.id,data);approveCapabilityActivation(rule.id,data,'pi');
    const wired=wireCapability(rule.id,'pi',project,data,'project');
    const published=readFileSync(file);
    assert.ok(published.toString('utf8').includes('Exact fixture rule.'));
    assert.equal(windowsPrivateAcl(file),acl);
    setFixtureAcl(file,'file','private');
    const changedAcl=windowsPrivateAcl(file);assert.notEqual(changedAcl,acl);
    assert.throws(()=>restoreWiring(wired.transaction,data,project),/physical owner\/DACL or bytes changed/);
    assert.deepEqual(readFileSync(file),published);
    assert.equal(windowsPrivateAcl(file),changedAcl);
    setFixtureAcl(file,'file','different-private');
    assert.equal(windowsPrivateAcl(file),acl);
    const restoredOwner=lstatSync(file,{bigint:true});
    const backup=join(data,'backups','capability-wire-'+wired.transaction+'.json'),confirmation=backup+'.confirmed';
    const backupBytes=readFileSync(backup),confirmationBytes=readFileSync(confirmation);
    // A same-owner native mode change cannot consume the rollback receipt.
    // Windows chmod toggles the actual read-only attribute/mode rather than
    // pretending POSIX group bits represent the DACL.
    try{
      chmodSync(file,0o400);
      const changedMode=lstatSync(file,{bigint:true});
      assert.equal(changedMode.dev,restoredOwner.dev);assert.equal(changedMode.ino,restoredOwner.ino);
      assert.equal(changedMode.birthtimeNs,restoredOwner.birthtimeNs);assert.notEqual(changedMode.mode,restoredOwner.mode);
      assert.equal(windowsPrivateAcl(file),acl);assert.deepEqual(readFileSync(file),published);
      assert.throws(()=>restoreWiring(wired.transaction,data,project),/physical owner\/DACL or bytes changed/);
      assert.deepEqual(readFileSync(backup),backupBytes);assert.deepEqual(readFileSync(confirmation),confirmationBytes);
    }finally{chmodSync(file,Number(restoredOwner.mode&0o777n));}
    assert.equal(lstatSync(file,{bigint:true}).mode,restoredOwner.mode);
    // Swap only the exact native owner after rollback admission and before
    // staging. Real native reads, ACL application and replacement are used;
    // the interceptor merely schedules the competing same-byte file rename.
    const retired=file+'.retired-fixture',originalOpen=fs.openSync;
    let intercepted=false;
    try{
      Object.assign(fs,{openSync:(...args:Parameters<typeof fs.openSync>)=>{
        if(!intercepted&&typeof args[0]==='string'&&args[0].startsWith(project)&&args[0].includes('.hb-goose-hints-')&&args[1]==='wx'){
          intercepted=true;
          fs.renameSync(file,retired);writePrivateNewFile(file,published);
          setFixtureAcl(file,'file','different-private');
          assert.equal(windowsPrivateAcl(file),acl);
          assert.notEqual(lstatSync(file,{bigint:true}).ino,restoredOwner.ino);
        }
        return Reflect.apply(originalOpen,fs,args);
      }});syncBuiltinESMExports();
      assert.throws(()=>restoreWiring(wired.transaction,data,project),/ACL_REPLACE_PRIOR_PHYSICAL_OWNER_CHANGED/);
    }finally{Object.assign(fs,{openSync:originalOpen});syncBuiltinESMExports();}
    assert.equal(intercepted,true);
    assert.deepEqual(readFileSync(file),published);assert.deepEqual(readFileSync(retired),published);
    assert.equal(windowsPrivateAcl(file),acl);assert.equal(windowsPrivateAcl(retired),acl);
    assert.deepEqual(readFileSync(backup),backupBytes);assert.deepEqual(readFileSync(confirmation),confirmationBytes);
    assert.equal(readdirSync(project).some(name=>name.startsWith('.hb-goose-hints-')||name.startsWith('.hb-acl-backup-')),false);
    // Restoring the prior file bytes does not clear the mutation fence. The
    // first restore crossed its mutation boundary before the competing owner
    // change was detected, so explicit recovery is still required.
    fs.unlinkSync(file);fs.renameSync(retired,file);
    const admittedAgain=lstatSync(file,{bigint:true});
    assert.equal(admittedAgain.ino,restoredOwner.ino);assert.equal(admittedAgain.birthtimeNs,restoredOwner.birthtimeNs);
    assert.equal(admittedAgain.mode,restoredOwner.mode);
    assert.throws(()=>restoreWiring(wired.transaction,data,project),/Native writer is busy or requires explicit interrupted-operation recovery/);
    assert.deepEqual(readFileSync(file),published);
    assert.equal(windowsPrivateAcl(file),acl);
    assert.equal(existsSync(join(data,'.native-package-writer.lock')),true,'uncertain rollback must retain its writer fence');
    assert.deepEqual(readFileSync(backup),backupBytes);assert.deepEqual(readFileSync(confirmation),confirmationBytes);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('POSIX private-file mode assertion remains unchanged; Windows ACL claims are not inferred', {skip:process.platform==='win32'?'POSIX permission bits are not NTFS DACLs':false},()=>{
  const root=mkdtempSync(join(tmpdir(),'hb-posix-private-file-'));
  try{
    const file=join(root,'private');
    writePrivateNewFile(file,'authored inert');
    assert.equal(statSync(file).mode&0o777,0o600);
    assert.equal(windowsPrivateAcl(file),undefined);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('Windows ACL operator refuses forged SystemRoot before attempting any executable',winOnly,()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-win-acl-fake-root-')));
  const previous=process.env.SystemRoot;
  const originalSpawn=childProcess.spawnSync;
  let launches=0;
  try{
    setFixtureAcl(root,'directory','private');
    const fake=join(root,'System32','WindowsPowerShell','v1.0');
    mkdirSync(fake,{recursive:true});
    writeFileSync(join(fake,'powershell.exe'),'Inert fake; must never launch.');
    process.env.SystemRoot=root;
    childProcess.spawnSync=((..._args:unknown[])=>{launches++;throw new Error('Unexpected fake root execution');}) as typeof childProcess.spawnSync;
    syncBuiltinESMExports();
    assert.throws(()=>windowsPrivateAcl(root,'directory',true),/machine system location is not qualified/);
    assert.equal(launches,0);
  }finally{
    childProcess.spawnSync=originalSpawn;syncBuiltinESMExports();
    if(previous===undefined)delete process.env.SystemRoot;else process.env.SystemRoot=previous;
    rmSync(root,{recursive:true,force:true});
  }
});

test('native Windows skill and newly created rule rollback require exact private post-publication owner receipts',winOnly,()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-win-publication-owner-')));
  try{
    setFixtureAcl(root,'directory','private');
    const project=join(root,'project'),data=join(root,'data'),source=join(root,'source','marker'),ruleSource=join(root,'rule');
    for(const dir of [project,data,source,ruleSource])ensureWindowsPrivateDirectory(dir);
    writePrivateNewFile(join(source,'SKILL.md'),'---\\nname: marker\\ndescription: Authored fixture only\\n---\\nReview local fixture.\\n'.replaceAll('\\n','\n'));
    const skill=importSkills(scanSkills(source,[{path:source,harness:'fixture'}]),data).skills[0]!;
    trustSkill(skill.id,data);
    const tx=wireCapability(skill.id,'gemini',project,data,'project');
    const native=join(project,'.agents','skills','marker','SKILL.md'),backupDir=join(data,'backups');
    const manifestName=readdirSync(backupDir).find(name=>/^native-skill-[a-f0-9]{64}\.json$/.test(name))!;
    const publication=join(backupDir,manifestName),backup=join(backupDir,'capability-wire-'+tx.transaction+'.json'),confirmation=backup+'.confirmed';
    const nativeBytes=readFileSync(native),manifestBytes=readFileSync(publication),receiptBytes=readFileSync(confirmation);
    assert.equal(JSON.parse(receiptBytes.toString('utf8')).version,3);
    assert.equal(nativeSkillLinked(skill.id,'gemini',project,data,'project'),true);
    setFixtureAcl(publication,'file','broad');
    assert.equal(nativeSkillLinked(skill.id,'gemini',project,data,'project'),false);
    assert.throws(()=>unpublishNativeSkill(skill.id,'gemini',project,data,'project',true),/owner\/DACL authority/);
    assert.throws(()=>restoreWiring(tx.transaction,data,project),/owner\/DACL authority/);
    assert.deepEqual(readFileSync(native),nativeBytes);assert.deepEqual(readFileSync(publication),manifestBytes);assert.deepEqual(readFileSync(confirmation),receiptBytes);
    // Use a separate exact manifest to isolate the changed native-file owner.
    const skillOther=join(root,'second-skill-project');ensureWindowsPrivateDirectory(skillOther);
    const skillTx=wireCapability(skill.id,'gemini',skillOther,data,'project');
    const skillFile=join(skillOther,'.agents','skills','marker','SKILL.md');
    const skillBytes=readFileSync(skillFile),skillAcl=windowsPrivateAcl(skillFile);assert.ok(skillAcl);
    setFixtureAcl(skillFile,'file','different-private');assert.notEqual(windowsPrivateAcl(skillFile),skillAcl);
    assert.equal(nativeSkillLinked(skill.id,'gemini',skillOther,data,'project'),false);
    assert.throws(()=>unpublishNativeSkill(skill.id,'gemini',skillOther,data,'project',true),/physical owner\/DACL or bytes changed/);
    assert.throws(()=>restoreWiring(skillTx.transaction,data,skillOther),/physical owner\/DACL or bytes changed/);
    assert.deepEqual(readFileSync(skillFile),skillBytes);
    const cleanSkill=join(root,'clean-skill-project');ensureWindowsPrivateDirectory(cleanSkill);
    wireCapability(skill.id,'gemini',cleanSkill,data,'project');assert.equal(unpublishNativeSkill(skill.id,'gemini',cleanSkill,data,'project'),1);
    assert.equal(existsSync(join(cleanSkill,'.agents','skills','marker','SKILL.md')),false);
    writePrivateNewFile(join(ruleSource,'rule.md'),'# Authored private context\n\nExact fixture rule.\n');
    const rule=importCapability('rule',ruleSource,{home:data,name:'acl-new-owner'});
    trustCapability(rule.id,data);approveCapabilityActivation(rule.id,data,'pi');
    const created=wireCapability(rule.id,'pi',project,data,'project'),ruleFile=join(project,'AGENTS.md'),ruleBytes=readFileSync(ruleFile);
    const ruleBackup=join(backupDir,'capability-wire-'+created.transaction+'.json');
    assert.equal(JSON.parse(readFileSync(ruleBackup+'.confirmed','utf8')).version,3);
    const initial=windowsPrivateAcl(ruleFile);assert.ok(initial);
    setFixtureAcl(ruleFile,'file','different-private');assert.notEqual(windowsPrivateAcl(ruleFile),initial);
    assert.throws(()=>restoreWiring(created.transaction,data,project),/physical owner\/DACL or bytes changed/);
    assert.deepEqual(readFileSync(ruleFile),ruleBytes);assert.equal(existsSync(ruleBackup),true);
    // A separate fresh owner/transaction demonstrates actual successful created-file rollback.
    const other=join(root,'second-project');ensureWindowsPrivateDirectory(other);
    const second=wireCapability(rule.id,'pi',other,data,'project'),secondFile=join(other,'AGENTS.md'),secondBackup=join(backupDir,'capability-wire-'+second.transaction+'.json');
    assert.equal(existsSync(secondFile),true);restoreWiring(second.transaction,data,other);
    assert.equal(existsSync(secondFile),false);assert.equal(existsSync(secondBackup),false);assert.equal(existsSync(secondBackup+'.confirmed'),false);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('native Windows generic Codex hook publication preserves identical owner and prior rollback receipt',winOnly,()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-win-generic-idempotent-')));
  try{
    setFixtureAcl(root,'directory','private');
    const project=join(root,'project'),data=join(root,'data'),source=join(root,'source'),targetRoot=join(project,'.codex');
    for(const path of [project,data,source,targetRoot])ensureWindowsPrivateDirectory(path);
    const target=join(targetRoot,'hooks.json');
    const owner=Buffer.from('{"description":"Owner","hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"hb-inert-owner"}]}]}}\r\n');
    writePrivateNewFile(target,owner);
    writePrivateNewFile(join(source,'hooks.json'),JSON.stringify({hooks:{PreToolUse:[{matcher:'Bash',hooks:[{type:'command',command:'hb-inert-fixture'}]}]}}));
    const entry=importCapability('hook',source,{home:data,name:'generic-hook-fixture'});
    trustCapability(entry.id,data);approveCapabilityActivation(entry.id,data,'codex');

    // Hook config is a generic native JSON merge, not a named/managed-rule
    // writer. Reapplying exact merged bytes must preserve the first receipt.
    const first=wireCapability(entry.id,'codex',project,data,'project');
    const installed=readFileSync(target),acl=windowsPrivateAcl(target);
    assert.ok(acl);
    const identity=()=>{const row=lstatSync(target,{bigint:true});return [row.dev,row.ino,row.birthtimeNs,row.size,row.mode] as const;};
    const publishedIdentity=identity();
    const second=wireCapability(entry.id,'codex',project,data,'project');
    assert.deepEqual(readFileSync(target),installed);
    assert.deepEqual(identity(),publishedIdentity);
    assert.equal(windowsPrivateAcl(target),acl);
    restoreWiring(second.transaction,data,project);
    assert.deepEqual(readFileSync(target),installed);
    assert.deepEqual(identity(),publishedIdentity);
    assert.equal(windowsPrivateAcl(target),acl);
    restoreWiring(first.transaction,data,project);
    assert.deepEqual(readFileSync(target),owner);

    // A later changed content/DACL remains a hard refusal; it cannot be
    // adopted as the owner of a previously published transaction.
    const changed=wireCapability(entry.id,'codex',project,data,'project');
    const backup=join(data,'backups','capability-wire-'+changed.transaction+'.json');
    const confirmation=backup+'.confirmed';
    const backupBytes=readFileSync(backup),confirmationBytes=readFileSync(confirmation);
    const foreign=Buffer.from('changed owner bytes must remain untouched');
    writeFileSync(target,foreign);
    setFixtureAcl(target,'file','different-private');
    const changedAcl=windowsPrivateAcl(target);
    assert.ok(changedAcl);assert.notEqual(changedAcl,acl);
    assert.throws(()=>restoreWiring(changed.transaction,data,project),/physical owner\/DACL or bytes changed after publication/);
    assert.deepEqual(readFileSync(target),foreign);
    assert.equal(windowsPrivateAcl(target),changedAcl);
    assert.deepEqual(readFileSync(backup),backupBytes);
    assert.deepEqual(readFileSync(confirmation),confirmationBytes);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('native Windows republish restores exact prior skill bytes, DACL and refreshed physical receipt before retirement',winOnly,()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-win-publication-refresh-')));
  try{
    setFixtureAcl(root,'directory','private');
    const data=join(root,'data'),project=join(root,'project'),source=join(root,'source','refresh');
    for(const dir of [data,project,source])ensureWindowsPrivateDirectory(dir);
    writePrivateNewFile(join(source,'SKILL.md'),'---\nname: refresh\ndescription: Authored fixture only\n---\nReview local fixture.\n');
    writePrivateNewFile(join(source,'notes.txt'),'Authored supporting bytes.');
    const skill=importSkills(scanSkills(source,[{path:source,harness:'fixture'}]),data).skills[0]!;
    trustSkill(skill.id,data);setSkillPermission(skill.id,'supportingResources',true,data);
    const first=wireCapability(skill.id,'gemini',project,data,'project');
    const installed=join(project,'.agents','skills','refresh'),native=join(installed,'SKILL.md'),notes=join(installed,'notes.txt');
    const oldNative=readFileSync(native),oldNotes=readFileSync(notes),oldAcl=windowsPrivateAcl(native),oldNotesAcl=windowsPrivateAcl(notes);
    const backupDir=join(data,'backups'),manifest=join(backupDir,readdirSync(backupDir).find(name=>/^native-skill-[a-f0-9]{64}\.json$/.test(name))!);
    const oldManifest=readFileSync(manifest),oldManifestAcl=windowsPrivateAcl(manifest),firstBackup=join(backupDir,'capability-wire-'+first.transaction+'.json'),oldReceipt=readFileSync(firstBackup+'.confirmed');
    setSkillPermission(skill.id,'supportingResources',false,data);
    const second=wireCapability(skill.id,'gemini',project,data,'project');
    const secondBackup=join(backupDir,'capability-wire-'+second.transaction+'.json');
    assert.equal(existsSync(notes),false);assert.equal(nativeSkillLinked(skill.id,'gemini',project,data,'project'),true);
    restoreWiring(second.transaction,data,project);
    assert.deepEqual(readFileSync(native),oldNative);assert.deepEqual(readFileSync(notes),oldNotes);
    assert.equal(windowsPrivateAcl(native),oldAcl);assert.equal(windowsPrivateAcl(notes),oldNotesAcl);
    assert.deepEqual(readFileSync(manifest),oldManifest);assert.equal(windowsPrivateAcl(manifest),oldManifestAcl);
    assert.notDeepEqual(readFileSync(firstBackup+'.confirmed'),oldReceipt);
    assert.equal(existsSync(secondBackup),false);assert.equal(existsSync(secondBackup+'.confirmed'),false);
    setSkillPermission(skill.id,'supportingResources',true,data);
    assert.equal(nativeSkillLinked(skill.id,'gemini',project,data,'project'),true);
    restoreWiring(first.transaction,data,project);
    assert.equal(existsSync(native),false);assert.equal(existsSync(notes),false);assert.equal(existsSync(manifest),false);
    assert.equal(existsSync(firstBackup),false);assert.equal(existsSync(firstBackup+'.confirmed'),false);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('native Windows same-byte competing named owner during confirmation is never adopted or rolled back',winOnly,()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-win-confirm-race-'))),originalOpen=fs.openSync;
  let intercepted=false;
  try{
    setFixtureAcl(root,'directory','private');
    const data=join(root,'data'),project=join(root,'project'),source=join(root,'source');
    for(const dir of [data,project,source])ensureWindowsPrivateDirectory(dir);
    writePrivateNewFile(join(source,'template.md'),'Review authored local fixture.');
    const prompt=importCapability('prompt-command',source,{home:data,name:'review-notes',description:'Authored fixture.'});
    trustCapability(prompt.id,data);approveCapabilityActivation(prompt.id,data,'pi');
    const native=join(project,'.pi','prompts','review-notes.md'),retired=native+'.retired-fixture',backupDir=join(data,'backups');
    let expected:Buffer|undefined;
    Object.assign(fs,{openSync:(...args:Parameters<typeof fs.openSync>)=>{
      if(!intercepted&&typeof args[0]==='string'&&args[0].startsWith(backupDir)&&args[0].endsWith('.confirmed')&&args[1]==='wx'){
        intercepted=true;expected=readFileSync(native);
        fs.renameSync(native,retired);writePrivateNewFile(native,expected);
      }
      return Reflect.apply(originalOpen,fs,args);
    }});syncBuiltinESMExports();
    assert.throws(()=>wireCapability(prompt.id,'pi',project,data,'project'),/Native checked publication did not complete/);
    Object.assign(fs,{openSync:originalOpen});syncBuiltinESMExports();
    assert.equal(intercepted,true);assert.ok(expected);
    assert.deepEqual(readFileSync(native),expected);assert.deepEqual(readFileSync(retired),expected);
    assert.notEqual(fs.statSync(native,{bigint:true}).ino,fs.statSync(retired,{bigint:true}).ino);
    const backup=readdirSync(backupDir).find(name=>/^capability-wire-[0-9a-f-]{36}\.json$/.test(name))!;
    assert.ok(backup);assert.equal(existsSync(join(backupDir,backup+'.confirmed')),false);
    const transaction=backup.slice('capability-wire-'.length,-'.json'.length);
    assert.throws(()=>restoreWiring(transaction,data,project));
    assert.deepEqual(readFileSync(native),expected);assert.deepEqual(readFileSync(retired),expected);
    assert.equal(existsSync(join(backupDir,backup)),true);
  }finally{Object.assign(fs,{openSync:originalOpen});syncBuiltinESMExports();rmSync(root,{recursive:true,force:true});}
});

test('telemetry reservation admits only empty same-object timestamp drift with repeated exact native authority',winOnly,()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-win-telemetry-reservation-identity-')));
  const path=join(root,'hook-activity-lock.sqlite');
  const refused=(reason:string)=>(error:unknown)=>error instanceof Error
    && error.message==='Windows private owner/DACL authority could not be verified; no unqualified access is allowed ('+reason+').'
    && !Object.hasOwn(error,'cause') && !String(error.stack).includes(root);
  const originalSpawn=childProcess.spawnSync;
  let inspections=0;
  const observe=(mutate:()=>void,afterSecond?:()=>void)=>{
    inspections=0;
    childProcess.spawnSync=((...args:unknown[])=>{
      const options=args[2] as {env?:NodeJS.ProcessEnv}|undefined;
      const raw=options?.env?.HB_WINDOWS_ACL_REQUEST;
      const result=Reflect.apply(originalSpawn,childProcess,args);
      if(raw){
        const request=JSON.parse(raw) as {op?:string;rows?:{path:string}[]};
        if(request.op==='inspect'&&request.rows?.some(row=>row.path===path)){
          ++inspections;
          if(inspections===1)mutate();
          else if(inspections===2)afterSecond?.();
        }
      }
      return result;
    }) as typeof childProcess.spawnSync;
    syncBuiltinESMExports();
  };
  const touch=()=>fs.utimesSync(path,new Date('2020-01-01T00:00:00Z'),new Date('2020-01-02T00:00:00Z'));
  const restore=()=>{childProcess.spawnSync=originalSpawn;syncBuiltinESMExports();};
  try{
    setFixtureAcl(root,'directory','private');
    windowsTelemetryReservation(root,false);
    const before=statSync(path,{bigint:true}),acl=windowsPrivateAcl(path);
    assert.equal(before.size,0n);assert.ok(acl);
    observe(touch);
    windowsTelemetryReservation(root,true);
    assert.equal(inspections,2,'first real descriptor plus exactly one fresh reservation recheck');
    restore();
    const after=statSync(path,{bigint:true});
    assert.deepEqual([after.dev,after.ino,after.birthtimeNs,after.size],[before.dev,before.ino,before.birthtimeNs,0n]);
    assert.equal(windowsPrivateAcl(path),acl);

    // The same exact change remains a refusal for ordinary file admission.
    observe(()=>fs.utimesSync(path,new Date('2020-01-03T00:00:00Z'),new Date('2020-01-04T00:00:00Z')));
    assert.throws(()=>windowsPrivateAcl(path),refused('ACL_TARGET_FILE_CHANGED'));
    restore();

    // A non-empty reservation must retain the original strict file rule.
    fs.writeFileSync(path,'authored nonempty reservation sentinel');
    observe(touch);
    assert.throws(()=>windowsTelemetryReservation(root,true),refused('ACL_TARGET_FILE_CHANGED'));
    restore();
    assert.equal(readFileSync(path,'utf8'),'authored nonempty reservation sentinel');
    fs.writeFileSync(path,'');

    // A changed DACL must fail its new independent actual native review.
    observe(()=>{setFixtureAcl(path,'file','broad');touch();});
    assert.throws(()=>windowsTelemetryReservation(root,true),/owner\/DACL authority/);
    assert.equal(inspections,2);restore();
    setFixtureAcl(path,'file','private');

    // A broad ACL introduced AFTER the second actual native descriptor
    // cannot be hidden behind still-empty bytes and the same physical inode.
    observe(()=>fs.utimesSync(path,new Date('2020-01-05T00:00:00Z'),new Date('2020-01-06T00:00:00Z')),
      ()=>{
        const prior=statSync(path,{bigint:true});setFixtureAcl(path,'file','broad');
        const changed=statSync(path,{bigint:true});
        assert.deepEqual([changed.dev,changed.ino,changed.birthtimeNs,changed.size],[prior.dev,prior.ino,prior.birthtimeNs,0n]);
        assert.notEqual(changed.ctimeNs,prior.ctimeNs,'actual DACL mutation must change the admitted metadata receipt');
      });
    assert.throws(()=>windowsTelemetryReservation(root,true),refused('ACL_TARGET_FILE_CHANGED'));
    assert.equal(inspections,2);restore();
    assert.throws(()=>windowsPrivateAcl(path),/owner\/DACL authority/);
    setFixtureAcl(path,'file','private');

    // Replacement, even with the same empty contents and current-owner ACL,
    // is a different physical reservation and must never be adopted.
    observe(()=>{fs.renameSync(path,path+'.old');fs.writeFileSync(path,'',{flag:'wx'});});
    assert.throws(()=>windowsTelemetryReservation(root,true),refused('ACL_TARGET_FILE_CHANGED'));
    restore();
    assert.equal(readFileSync(path).length,0);
    assert.equal(readFileSync(path+'.old').length,0);
  }finally{restore();rmSync(root,{recursive:true,force:true});}
});

test('native Windows existing telemetry reservation coalesces adjacent admission without losing first-create or read-only guards',winOnly,()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-win-telemetry-adjacent-')));
  const path=join(root,'hook-activity-lock.sqlite');
  const original=childProcess.spawnSync;
  const inspections:{path:string;kind:string;children?:boolean}[][]=[];
  try{
    setFixtureAcl(root,'directory','private');
    childProcess.spawnSync=((...args:unknown[])=>{
      const raw=(args[2] as {env?:NodeJS.ProcessEnv}|undefined)?.env?.HB_WINDOWS_ACL_REQUEST;
      if(raw){const request=JSON.parse(raw);if(request.op==='inspect')inspections.push(request.rows);}
      return Reflect.apply(original,childProcess,args);
    }) as typeof childProcess.spawnSync;
    syncBuiltinESMExports();
    assert.throws(()=>windowsTelemetryReservation(root,true));
    assert.equal(existsSync(path),false);
    inspections.length=0;
    windowsTelemetryReservation(root,false);
    assert.equal(inspections.length,2,'native parent admission before exclusive create, then combined review');
    assert.deepEqual(inspections[0], [{path:root,kind:'directory',children:true}]);
    assert.ok(inspections[1]?.some(row=>row.path===root&&row.children===true));
    assert.ok(inspections[1]?.some(row=>row.path===path&&row.kind==='file'));
    const admitted=statSync(path,{bigint:true});
    for(const readOnly of [true,false]){
      inspections.length=0;
      windowsTelemetryReservation(root,readOnly);
      assert.equal(inspections.length,1,'existing exact reservation gets one fresh combined native review');
      assert.deepEqual(inspections[0], [{path:root,kind:'directory',children:true},{path,kind:'file',children:false}]);
      const current=statSync(path,{bigint:true});
      assert.deepEqual([current.dev,current.ino,current.birthtimeNs,current.size],[admitted.dev,admitted.ino,admitted.birthtimeNs,0n]);
    }
  }finally{childProcess.spawnSync=original;syncBuiltinESMExports();rmSync(root,{recursive:true,force:true});}
});

test('native Windows registration dry-run batches each fresh library/registry authority and still refuses changed ACL',winOnly,()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-win-registration-adjacent-')));
  const registry=join(root,'registry.json'),original=childProcess.spawnSync;
  const inspections:{path:string;kind:string;children?:boolean}[][]=[];
  let mutate=false;
  try{
    setFixtureAcl(root,'directory','private');
    writeRegistry({version:4,skills:[],capabilities:[],packageVersions:[]},root);
    const bytes=readFileSync(registry);
    childProcess.spawnSync=((...args:unknown[])=>{
      const raw=(args[2] as {env?:NodeJS.ProcessEnv}|undefined)?.env?.HB_WINDOWS_ACL_REQUEST;
      const request=raw?JSON.parse(raw):null;
      if(request?.op==='inspect')inspections.push(request.rows);
      const result=Reflect.apply(original,childProcess,args);
      if(mutate&&request?.op==='inspect'&&request.rows.some((row:{path:string})=>row.path===registry)){
        mutate=false;setFixtureAcl(registry,'file','broad');
      }
      return result;
    }) as typeof childProcess.spawnSync;
    syncBuiltinESMExports();
    assert.equal(registerScope('global',undefined,false,root).action,'would-register');
    const libraryInspections=inspections.filter(rows=>rows.some(row=>row.path===root||row.path===registry));
    assert.equal(libraryInspections.length,2,'initial and preflight review are separate fresh boundaries');
    for(const rows of libraryInspections)assert.deepEqual(rows,[{path:root,kind:'directory',children:true},{path:registry,kind:'file',children:false}]);
    assert.equal(existsSync(join(root,'registrations')),false);
    assert.deepEqual(readFileSync(registry),bytes);
    mutate=true;
    assert.throws(()=>registerScope('global',undefined,false,root),/Initialize this private Harness Buddy library first/);
    assert.equal(existsSync(join(root,'registrations')),false);
    setFixtureAcl(registry,'file','private');
    assert.deepEqual(readFileSync(registry),bytes);
  }finally{childProcess.spawnSync=original;syncBuiltinESMExports();rmSync(root,{recursive:true,force:true});}
});
