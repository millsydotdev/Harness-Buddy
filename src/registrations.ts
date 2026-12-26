import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, realpathSync, unlinkSync, writeSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { assertNativeWriter, markNativeWriterMutation, withNativeWriter } from './native_writer.js';
import { assertNoIncompleteRestore, dataHome } from './store.js';
import { verifyWindowsPrivateFile, windowsPrivateAcl, windowsPrivateAcls } from './windows_acl.js';

// Registration is inventory, not trust or a filesystem sandbox. A launcher
// still controls the library, selected project and runtime/admin transport.
type Identity = { dev: string; ino: string; birthtimeNs: string };
type Base = { version: 1; id: string; library: Identity };
export type GlobalRegistration = Base & { scope: 'global' };
export type ProjectRegistration = Base & { scope: 'project'; root: string; project: Identity };
export type Registration = GlobalRegistration | ProjectRegistration;
const maxRecords = 1024;
const maxBytes = 8192;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const idFor = (root: string) => createHash('sha256').update(root).digest('hex').slice(0, 24);
const directory = (home: string) => join(home, 'registrations');
const identity = (row: import('node:fs').BigIntStats): Identity => ({ dev: String(row.dev), ino: String(row.ino), birthtimeNs: String(row.birthtimeNs) });
const same = (a: Identity, b: Identity) => a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
function ordinaryDirectory(path: string, privateDirectory = false): Identity {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path || stat.ino === 0n) throw new Error('Registration requires an existing canonical ordinary directory.');
  if (privateDirectory) {
    if (process.platform !== 'win32' && (stat.uid !== BigInt(process.getuid!()) || (stat.mode & 0o077n) !== 0n)) throw new Error('Registration storage must be owner-private.');
    windowsPrivateAcl(path, 'directory', true);
  }
  return identity(stat);
}
function libraryIdentity(home: string): Identity {
  const unavailable = () => new Error('Initialize this private Harness Buddy library first, or review its unavailable or invalid registry storage.');
  if (process.platform === 'win32') {
    // Registration reads no registry contents. The parent and established
    // ordinary registry slot are adjacent authority checks, so admit them
    // together under one fresh native ACL invocation. Neither verdict is
    // cached across an inventory scan, writer fence or publication.
    const path=join(home,'registry.json');
    const slot=()=>{
      const row=lstatSync(path,{bigint:true});
      if(!row.isFile()||row.isSymbolicLink()||row.nlink!==1n||row.size<2n||row.size>16n*1024n*1024n||realpathSync(path)!==path)throw unavailable();
      return row;
    };
    let id:Identity;
    try {
      id=ordinaryDirectory(home);
      const initial=slot();
      windowsPrivateAcls([{path:home,kind:'directory',children:true},{path,kind:'file'}]);
      const after=slot();
      if(!same(id,ordinaryDirectory(home))||!same(identity(initial),identity(after))||initial.size!==after.size||
        initial.mode!==after.mode||initial.mtimeNs!==after.mtimeNs||initial.ctimeNs!==after.ctimeNs)throw unavailable();
    } catch { throw unavailable(); }
    // Marker checks remain after actual private parent admission, never
    // interpreted as permission to use an unqualified registry.
    assertNoIncompleteRestore(home);
    return id;
  }
  let id: Identity;
  try { id = ordinaryDirectory(home, true); } catch { throw unavailable(); }
  assertNoIncompleteRestore(home);
  // Registration is independent metadata; do not open, recover, scan or
  // initialize the resource registry. Require its established private ordinary slot.
  try {
    const path = join(home, 'registry.json'), stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size < 2 || stat.size > 16 * 1024 * 1024 ||
        realpathSync(path) !== path || stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0) throw unavailable();
    verifyWindowsPrivateFile(path);
  } catch { throw unavailable(); }
  return id;
}
function canonicalProject(projectPath: string, home: string): { root: string; project: Identity } {
  const root = resolve(projectPath);
  if (!isAbsolute(projectPath) || root !== projectPath || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(root) || Buffer.byteLength(root) > 4096) throw new Error('Project registration requires an exact absolute canonical path.');
  const relation = relative(root, home), reverse = relative(home, root);
  const inside = (value: string) => value === '' || !isAbsolute(value) && value !== '..' && !value.startsWith('..' + sep);
  if (inside(relation) || inside(reverse)) throw new Error('Project root and private library must not contain one another.');
  return { root, project: ordinaryDirectory(root) };
}
function bytesFor(row: Registration): Buffer { return Buffer.from(JSON.stringify(row) + '\n'); }
function validIdentity(value: unknown): value is Identity {
  if (!value || typeof value !== 'object') return false;
  const row = value as Identity;
  return Object.keys(row).join(',') === 'dev,ino,birthtimeNs' && [row.dev, row.ino, row.birthtimeNs].every(field => typeof field === 'string' && /^-?\d{1,32}$/.test(field)) && row.ino !== '0';
}
function parseRecord(bytes: Buffer, name: string, library: Identity): Registration {
  let value: Registration;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as Registration; }
  catch { throw new Error('Invalid registration record encoding.'); }
  if (!value || value.version !== 1 || !validIdentity(value.library) || !same(value.library, library)) throw new Error('Registration library identity is invalid or stale.');
  let row: Registration;
  if (value.scope === 'global' && value.id === 'global') row = { version: 1, id: 'global', library: value.library, scope: 'global' };
  else if (value.scope === 'project' && typeof value.root === 'string' && isAbsolute(value.root) && resolve(value.root) === value.root &&
      Buffer.byteLength(value.root) <= 4096 && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value.root) && value.id === idFor(value.root) && validIdentity(value.project))
    row = { version: 1, id: value.id, library: value.library, scope: 'project', root: value.root, project: value.project };
  else throw new Error('Invalid registration record.');
  // Reject duplicates, extra authority fields, malformed order and alternate
  // encodings. Only this writer's exact canonical record format is accepted.
  if (name !== row.id + '.json' || !bytes.equals(bytesFor(row))) throw new Error('Invalid registration record identity or encoding.');
  return row;
}
function readRecord(path: string, name: string, library: Identity): { row: Registration; identity: Identity; bytes: Buffer } {
  const initial = lstatSync(path, { bigint: true });
  if (!initial.isFile() || initial.nlink !== 1n || initial.isSymbolicLink() || initial.size > BigInt(maxBytes) || realpathSync(path) !== path ||
      process.platform !== 'win32' && (initial.uid !== BigInt(process.getuid!()) || (initial.mode & 0o077n) !== 0n)) throw new Error('Registration record is not a bounded private ordinary file.');
  verifyWindowsPrivateFile(path);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd,{ bigint: true });
    const exact = (v: typeof initial) => v.isFile() && v.nlink === 1n && same(identity(v), identity(initial)) && v.size === initial.size &&
      v.mode === initial.mode && v.uid === initial.uid && v.mtimeNs === initial.mtimeNs && v.ctimeNs === initial.ctimeNs;
    if (!exact(opened)) throw new Error('Registration record changed before reading.');
    const bytes = Buffer.alloc(Number(opened.size));
    for (let offset=0; offset<bytes.length;) { const count=readSync(fd,bytes,offset,bytes.length-offset,offset); if (!count) throw new Error('Registration record changed during reading.'); offset+=count; }
    if (readSync(fd,Buffer.alloc(1),0,1,bytes.length) || !exact(fstatSync(fd,{bigint:true})) || !exact(lstatSync(path,{bigint:true}))) throw new Error('Registration record changed during reading.');
    verifyWindowsPrivateFile(path);
    return { row: parseRecord(bytes,name,library), identity: identity(initial), bytes };
  } finally { closeSync(fd); }
}
function records(home: string, library: Identity): Registration[] {
  const root=directory(home);
  let before: Identity;
  try { before=ordinaryDirectory(root,true); } catch(error) { if (missing(error)) return []; throw error; }
  const handle=opendirSync(root), rows: Registration[]=[];
  try {
    for(let entry=handle.readSync(); entry; entry=handle.readSync()) {
      if(rows.length>=maxRecords || !/^(?:global|[a-f0-9]{24})\.json$/.test(entry.name) || !entry.isFile() || entry.isSymbolicLink()) throw new Error('Registration inventory contains unexpected entries or exceeds its bound.');
      rows.push(readRecord(join(root,entry.name),entry.name,library).row);
    }
  } finally { handle.closeSync(); }
  if (!same(before,ordinaryDirectory(root,true)) || !same(library,libraryIdentity(home))) throw new Error('Registration inventory authority changed.');
  return rows.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
}
function normalizedHome(home: string): string { return resolve(home); }
// A failed post-mutation operation intentionally leaves the common writer
// fence. Never treat a visible file as committed registration while fenced.
function assertReadableRegistration(home:string):void{
  try{lstatSync(join(home,'.native-package-writer.lock'));}
  catch(error){if(missing(error))return;throw new Error('Registration writer state unavailable; retry after explicit review.');}
  throw new Error('Registration writer is busy or requires explicit interrupted-operation recovery.');
}
function exactRecord(home:string,id:string):Registration|undefined{
  const library=libraryIdentity(home),root=directory(home);
  assertReadableRegistration(home);
  let rootId:Identity;
  try{rootId=ordinaryDirectory(root,true);}catch(error){if(missing(error))return undefined;throw error;}
  const name=id+'.json';let result:Registration;
  try{result=readRecord(join(root,name),name,library).row;}catch(error){if(missing(error))return undefined;throw error;}
  if(!same(rootId,ordinaryDirectory(root,true))||!same(library,libraryIdentity(home)))throw new Error('Registration lookup authority changed.');
  assertReadableRegistration(home);
  return result;
}
export function requireRegisteredProject(projectPath: string, home = dataHome()): ProjectRegistration {
  home=normalizedHome(home);
  const selected=canonicalProject(projectPath,home);
  const row=exactRecord(home,idFor(selected.root));
  if(!row || row.scope!=='project' || row.root!==selected.root || !same(row.project,selected.project) || !same(row.project,ordinaryDirectory(selected.root))) throw new Error('Explicit project registration is missing or stale; register the exact current root.');
  return row;
}
export function requireGlobalRegistration(home = dataHome()): GlobalRegistration {
  home=normalizedHome(home);
  const row=exactRecord(home,'global');
  if(!row||row.scope!=='global') throw new Error('Explicit global registration is missing for the selected private library.');
  return row;
}
export function registrationStatus(projectPath?: string, home = dataHome()) {
  home=normalizedHome(home);
  const library=libraryIdentity(home);
  assertReadableRegistration(home);
  const rows=records(home,library);
  assertReadableRegistration(home);
  const global=rows.some(row=>row.scope==='global');
  const projects=rows.filter((row):row is ProjectRegistration=>row.scope==='project').map(row=>{
    let current=false;
    try{current=same(row.project,canonicalProject(row.root,home).project);}catch{/* missing or unqualified root remains visible, never rebound */}
    return { id:row.id,root:row.root,status:current?'registered' as const:'stale' as const };
  });
  const selected=projectPath===undefined?undefined:canonicalProject(projectPath,home);
  const effectiveProject=selected===undefined?null:projects.find(row=>row.root===selected.root&&row.status==='registered')?.id??null;
  return { version:1,globalRegistered:global,projects,selectedProject:effectiveProject,
    effective:{catalogue:'selected-shared-library',projectContext:effectiveProject,globalRegistrationInherited:global&&effectiveProject!==null},
    grantsTrust:false,grantsPermissions:false,hostConnection:'not-verified' };
}
function syncDirectory(path: string):void{if(process.platform!=='win32'){const fd=openSync(path,'r');try{fsyncSync(fd);}finally{closeSync(fd);}}}
export function registerScope(scope:'global'|'project', projectPath: string | undefined, apply: boolean, home = dataHome()) {
  home=normalizedHome(home);
  const library=libraryIdentity(home), selected=scope==='project'&&projectPath!==undefined?canonicalProject(projectPath,home):undefined;
  if(scope==='project'&&!selected || scope==='global'&&projectPath!==undefined) throw new Error('Registration scope/path mismatch.');
  const row:Registration=selected?{version:1,id:idFor(selected.root),library,scope:'project',...selected}:{version:1,id:'global',library,scope:'global'};
  const inspect=()=>{
    if(!same(library,libraryIdentity(home)) || selected&&!same(selected.project,ordinaryDirectory(selected.root))) throw new Error('Registration authority changed.');
    const current=records(home,library), prior=current.find(entry=>entry.id===row.id);
    if(prior&&!bytesFor(prior).equals(bytesFor(row))) throw new Error('Stale or conflicting registration; explicitly remove the old exact ID before registering again.');
    if(!prior&&current.length>=maxRecords) throw new Error('Registration inventory is full.');
    return prior;
  };
  assertReadableRegistration(home);
  const initial=inspect();
  assertReadableRegistration(home);
  if(initial || !apply) return { action:initial?'unchanged':'would-register',id:row.id,scope:row.scope,trustChanges:0 };
  return withNativeWriter(home,undefined,'register-scope',token=>{
    if(inspect())return {action:'unchanged',id:row.id,scope:row.scope,trustChanges:0};
    const root=directory(home);
    try{ordinaryDirectory(root,true);}catch(error){
      if(!missing(error))throw error;
      markNativeWriterMutation(token);mkdirSync(root,{mode:0o700});ordinaryDirectory(root,true);syncDirectory(home);
    }
    const rootId=ordinaryDirectory(root,true),path=join(root,row.id+'.json');
    if(inspect() || !same(rootId,ordinaryDirectory(root,true))) throw new Error('Registration destination changed.');
    assertNativeWriter(token,home);markNativeWriterMutation(token);
    const fd=openSync(path,'wx',0o600);
    try{verifyWindowsPrivateFile(path);const bytes=bytesFor(row);for(let offset=0;offset<bytes.length;){const count=writeSync(fd,bytes,offset,bytes.length-offset);if(!count)throw new Error('Registration write failed.');offset+=count;}fsyncSync(fd);}finally{closeSync(fd);}
    if(!same(rootId,ordinaryDirectory(root,true)) || !inspect()) throw new Error('Registration readback failed.');
    syncDirectory(root);
    return {action:'registered',id:row.id,scope:row.scope,trustChanges:0};
  });
}
export function removeRegistration(id:string, apply:boolean, home=dataHome()) {
  if(!/^(?:global|[a-f0-9]{24})$/.test(id))throw new Error('Removal requires an exact registration ID.');
  home=normalizedHome(home);
  const library=libraryIdentity(home);
  assertReadableRegistration(home);
  const prior=records(home,library).find(row=>row.id===id);
  assertReadableRegistration(home);
  if(!prior)return {action:'absent',id,trustChanges:0};
  if(!apply)return {action:'would-remove',id,trustChanges:0};
  return withNativeWriter(home,undefined,'remove-registration',token=>{
    if(!same(library,libraryIdentity(home)))throw new Error('Registration library authority changed.');
    const root=directory(home), rootId=ordinaryDirectory(root,true), name=id+'.json', path=join(root,name);
    const before=readRecord(path,name,library);
    if(!before.bytes.equals(bytesFor(prior)))throw new Error('Registration changed after preview.');
    assertNativeWriter(token,home);
    const current=readRecord(path,name,library);
    if(!same(rootId,ordinaryDirectory(root,true))||!same(before.identity,current.identity)||!before.bytes.equals(current.bytes))throw new Error('Registration changed before removal.');
    markNativeWriterMutation(token);unlinkSync(path);
    if(records(home,library).some(row=>row.id===id))throw new Error('Registration removal readback failed.');
    syncDirectory(root);
    return {action:'removed',id,trustChanges:0};
  });
}
