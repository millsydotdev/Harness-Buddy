import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

type HostProcess={command:string;args:string[]};
class NativeHostRefusal extends Error {}
function envValue(env:NodeJS.ProcessEnv,key:string):string|undefined{
  const entries=Object.entries(env).filter(([name])=>name.toLowerCase()===key.toLowerCase() && env[name]!==undefined);
  if(entries.length>1&&entries.some(([,value])=>value!==entries[0]?.[1]))throw new NativeHostRefusal('Ambiguous native Windows environment variable.');
  return entries[0]?.[1];
}
function ordinaryFile(path:string):string{
  const absolute=resolve(path),row=lstatSync(absolute);
  if(!row.isFile()||row.isSymbolicLink()||row.nlink!==1||realpathSync(absolute)!==absolute)throw new NativeHostRefusal('Native Windows host entry is not an ordinary canonical single-link file.');
  return absolute;
}
function boundedFile(path:string,maximum:number,prefixOnly=false):Buffer{
  const absolute=ordinaryFile(path),initial=lstatSync(absolute);
  if(!initial.size||!prefixOnly&&initial.size>maximum)throw new NativeHostRefusal('Native Windows host entry size is unsupported.');
  const fd=openSync(absolute,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try{
    const before=fstatSync(fd);
    if(!before.isFile()||before.nlink!==1||before.dev!==initial.dev||before.ino!==initial.ino||before.size!==initial.size||before.mtimeMs!==initial.mtimeMs||before.ctimeMs!==initial.ctimeMs)throw new NativeHostRefusal('Native Windows host entry changed before read.');
    const bytes=Buffer.alloc(Math.min(maximum,before.size));let read=0;
    while(read<bytes.length){const count=readSync(fd,bytes,read,bytes.length-read,read);if(!count)break;read+=count;}
    const after=fstatSync(fd);
    if(read!==bytes.length||after.nlink!==1||after.dev!==before.dev||after.ino!==before.ino||after.size!==before.size||after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs||ordinaryFile(absolute)!==absolute)throw new NativeHostRefusal('Native Windows host entry changed during read.');
    const final=lstatSync(absolute);
    if(final.dev!==before.dev||final.ino!==before.ino||final.ctimeMs!==before.ctimeMs||final.mtimeMs!==before.mtimeMs||final.size!==before.size)throw new NativeHostRefusal('Native Windows host entry changed after read.');
    return bytes;
  }finally{closeSync(fd);}
}
function nativeWindowsPath(command:string, env:NodeJS.ProcessEnv, onlyExe=false):string{
  if(isAbsolute(command))return ordinaryFile(command);
  if(!/^[a-z0-9_.-]+$/i.test(command))throw new NativeHostRefusal('Native Windows host command must be an absolute path or a plain executable name.');
  const extensions=(envValue(env,'PATHEXT')??'.COM;.EXE;.BAT;.CMD').split(';').filter(ext=>onlyExe?/^\.EXE$/i.test(ext):/^\.(?:EXE|COM|CMD|BAT)$/i.test(ext));
  const names=extname(command)?[command]:extensions.map(extension=>command+extension.toLowerCase());
  for(const directory of (envValue(env,'PATH')??'').split(';')){
    if(!isAbsolute(directory))continue;
    for(const name of names){
      const path=join(directory,name);
      try{lstatSync(path)}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error;}
      return ordinaryFile(path);
    }
  }
  throw new NativeHostRefusal('Native Windows host executable was not found on the selected PATH.');
}

// Recognize only the standard npm cmd-shim node launcher, with no npm
// shebang arguments, variable assignments or custom executable statements.
// Do not execute or interpolate its contents through cmd.exe. Bind the
// exact package manifest bin declaration, then use an ordinary Node
// executable with an argument vector.
function npmNodeEntry(shim:string, env:NodeJS.ProcessEnv):HostProcess{
  const raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(boundedFile(shim,32*1024));
  const text=raw.replace(/\r\n/g,'\n');
  const match=/^endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & (?:set PATHEXT=%PATHEXT:;\.JS;=;% & )?"%_prog%"  "%dp0%\\([^"\r\n]+)" %\*$/m.exec(text);
  if(!match?.[1])throw new NativeHostRefusal('Unsupported Windows command shim; select a native executable or standard npm Node launcher.');
  const spec=match[1];
  // Exact published npm/cmd-shim v7, v8.0.0, v9.0.0/9.0.1 and
  // v9.0.2 grammar only. The latter moved PATHEXT to the final command.
  const head=[
    '@ECHO off','GOTO start',':find_dp0','SET dp0=%~dp0','EXIT /b',':start','SETLOCAL','CALL :find_dp0','',
    'IF EXIST "%dp0%\\node.exe" (','  SET "_prog=%dp0%\\node.exe"',') ELSE (','  SET "_prog=node"'
  ];
  const tail='endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & ';
  const call='"%_prog%"  "%dp0%\\'+spec+'" %*';
  const legacy=[...head,'  SET PATHEXT=%PATHEXT:;.JS;=;%',')','',tail+call,''];
  const current=[...head,')','',tail+'set PATHEXT=%PATHEXT:;.JS;=;% & '+call,''];
  if(text!==legacy.join('\n')&&text!==current.join('\n'))throw new NativeHostRefusal('Unsupported Windows command shim; arbitrary batch commands are not executed.');
  const shimDir=dirname(shim),parts=spec.split('\\');
  let modules:string;
  if(basename(shimDir).toLowerCase()==='.bin'&&parts.shift()==='..'&&basename(dirname(shimDir)).toLowerCase()==='node_modules')modules=dirname(shimDir);
  else if(basename(shimDir).toLowerCase()!=='.bin'&&parts.shift()==='node_modules')modules=join(shimDir,'node_modules');
  else throw new NativeHostRefusal('Windows npm command shim does not identify a local or global package bin root.');
  const packageParts=parts[0]?.startsWith('@')?parts.splice(0,2):parts.splice(0,1);
  const pkg=packageParts.join('/');
  if(!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(pkg)||packageParts.some(part=>part==='.'||part==='..')||!parts.length||parts.some(part=>!part||part==='.'||part==='..'||/[^a-z0-9_.@ -]/i.test(part)||/[. ]$/.test(part)))throw new NativeHostRefusal('Unsafe Windows npm shim target path.');
  const packageRoot=join(modules,...packageParts),entry=ordinaryFile(join(packageRoot,...parts));
  if(!/\.(?:js|cjs|mjs)$/i.test(entry))throw new NativeHostRefusal('Windows npm shim does not select a supported Node entrypoint.');
  const manifest=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(boundedFile(join(packageRoot,'package.json'),256*1024))) as {name?:unknown;bin?:unknown};
  if(manifest.name!==pkg)throw new NativeHostRefusal('Windows npm shim package identity differs.');
  const name=basename(shim,extname(shim));
  let binEntry:unknown;
  if(typeof manifest.bin==='string'&&pkg.split('/').at(-1)===name)binEntry=manifest.bin;
  else if(manifest.bin&&typeof manifest.bin==='object'&&!Array.isArray(manifest.bin)&&Object.hasOwn(manifest.bin,name))binEntry=(manifest.bin as Record<string,unknown>)[name];
  if(typeof binEntry!=='string'||isAbsolute(binEntry))throw new NativeHostRefusal('Windows npm shim lacks the corresponding package bin declaration.');
  const declared=resolve(packageRoot,binEntry);
  const rel=relative(packageRoot,declared);
  if(rel==='..'||rel.startsWith('..'+sep)||declared!==entry)throw new NativeHostRefusal('Windows npm shim differs from the declared package bin entrypoint.');
  const prefix=boundedFile(entry,256,true).toString('utf8');
  if(!/^#!\/usr\/bin\/env node(?:\r?\n|$)/.test(prefix))throw new NativeHostRefusal('Windows npm shim does not select a plain Node shebang entrypoint.');
  let nodePath:string;const sibling=join(shimDir,'node.exe');
  try{lstatSync(sibling);nodePath=ordinaryFile(sibling);}
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;nodePath=nativeWindowsPath('node.exe',env,true);}
  if(nodePath!==realpathSync(process.execPath))throw new NativeHostRefusal('Windows npm shim selects a different Node runtime; select the matching runtime or native executable.');
  return {command:nodePath,args:[entry]};
}

export function nativeHostProcess(command:string,args:string[],env:NodeJS.ProcessEnv=process.env):HostProcess{
  try{
    if(process.platform!=='win32')return {command,args};
    const path=nativeWindowsPath(command,env);
    const ext=extname(path).toLowerCase();
    if(ext==='.exe'||ext==='.com')return {command:path,args};
    if(ext==='.cmd'){
      const selected=npmNodeEntry(path,env);
      return {command:selected.command,args:[...selected.args,...args]};
    }
    throw new NativeHostRefusal('Unsupported Windows native host command; select a native executable or exact npm Node launcher.');
  }catch(error){
    if(error instanceof NativeHostRefusal)throw error;
    throw new NativeHostRefusal('Native host path or command authority could not be verified.');
  }
}
function hostFailure(error:unknown):Error{
  if(error instanceof NativeHostRefusal)return error;
  const detail=error as {status?:unknown;code?:unknown;signal?:unknown};
  if(typeof detail?.status==='number'&&Number.isSafeInteger(detail.status)&&detail.status>=0&&detail.status<=0xffffffff)return new Error('Native host command failed (exit '+detail.status+').');
  const code=typeof detail?.code==='string'&&['ENOENT','EACCES','EINVAL','ETIMEDOUT','ENOBUFS','EPERM'].includes(detail.code)?detail.code:undefined;
  const signal=typeof detail?.signal==='string'&&['SIGKILL','SIGTERM','SIGINT'].includes(detail.signal)?detail.signal:undefined;
  return new Error('Native host command failed'+(code||signal?' ('+(code??signal)+')':'')+'.');
}
export function runNativeHostText(command:string,args:string[],env:NodeJS.ProcessEnv=process.env):string{
  try{
    const launch=nativeHostProcess(command,args,env);
    return execFileSync(launch.command,launch.args,{env,encoding:'utf8',timeout:10_000,maxBuffer:256*1024,killSignal:'SIGKILL',stdio:['ignore','pipe','pipe'],windowsHide:true});
  }catch(error){throw hostFailure(error);}
}
export function runNativeHostMutation(command:string,args:string[],env:NodeJS.ProcessEnv=process.env):void{
  // Host mutation output is not an authoritative readback and may contain
  // account URLs, credentials or private native command arguments.
  try{
    const launch=nativeHostProcess(command,args,env);
    execFileSync(launch.command,launch.args,{env,timeout:10_000,killSignal:'SIGKILL',stdio:'ignore',windowsHide:true});
  }catch(error){throw hostFailure(error);}
}
