import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { importCapability, inspectCapability } from './capabilities.js';
import { classifySkillFile, getSkill, importSkills, scanSkills } from './skills.js';
import { dataHome, readRegistry, registryRevision } from './store.js';
import type { CapabilityKind, SkillFile } from './types.js';

// This is a local administrator's reviewed-bundle intake, NOT discovery, a signature
// verifier, runtime approval, an installer, or a network client. The manifest SHA is
// an out-of-band approval pin. Repository/commit/tree identities are those certified
// by the independent acquisition receipt; this module rechecks the actual local bytes.
const kinds: readonly CapabilityKind[] = ['skill','rule','workflow','tool','mcp','lsp','prompt-command','shell-command','agent','subagent','plugin','hook'];
const passive = new Set<CapabilityKind>(['skill','rule','workflow','prompt-command','agent','subagent']);
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const hex40 = /^[a-f0-9]{40}$/;
const hex64 = /^[a-f0-9]{64}$/;
const namePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const licenseName = /^(?:licen[cs]e|copying)(?:\.txt|\.md)?$/i;
const credentialPath=/(^|\/)(\.env(?:\..*)?|credentials?(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519)|[^/]*(?:private[-_]?key|token|secret)[^/]*)$/i;
const noticeName = /^(?:notice|copyright)(?:\.txt|\.md)?$/i;
const blockedName = /^(?:\.git|node_modules|\.cache|__pycache__)$/i;
const limit = { manifest: 512 * 1024, file: 2 * 1024 * 1024, total: 8 * 1024 * 1024, files: 256, entries: 2048 } as const;
type SourceFile = { path: string; gitBlob: string; sha256: string; bytes: number; mode: '100644' | '100755' };
type ReviewedManifest = {
  schemaVersion: 1; repository: string; repositoryId: number; revision: string; rootTree: string;
  packagePath: string; entryPath: string; kind: CapabilityKind; name: string; snapshotFileMode:'0400'|'0444';
  files: SourceFile[]; license: { path: string; spdx: 'MIT' | 'Apache-2.0' };
  review: { verdict: 'PASS'; receiptSha256: string; acquisitionSha256: string };
};
type Input = { snapshot: string; manifest: string; manifestSha256: string; reviewReceipt: string; acquisitionReceipt: string; home?: string; allowDeclarativeAgents?: boolean };

function validPath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 &&
    /^[A-Za-z0-9._/-]+$/.test(value) && value.split('/').every(part => part.length > 0 &&
      part.length <= 255 && part !== '.' && part !== '..' && !blockedName.test(part) && !/[. ]$/.test(part));
}

/** Open only fixed-size regular files whose complete, physical path remains inside the
 * caller-supplied inert snapshot. Reject symlinks along every path, changing bytes and
 * special files. The subsequent importer only receives our verified private copies. */
function readFixed(path: string, maximum: number, expectedMode?:number, uniqueLink=false): Buffer {
  if (realpathSync(path) !== path || !lstatSync(path).isFile()) throw new Error('Reviewed intake requires physical regular files.');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size < 1 || before.size > maximum || (before.mode&0o111)!==0 || (uniqueLink&&before.nlink!==1) || (expectedMode!==undefined&&(before.mode&0o777)!==expectedMode)) throw new Error('Reviewed intake file exceeds bounds, is not regular, or physical inert mode differs.');
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length-offset, offset);
      if (!n) throw new Error('Reviewed intake file changed during read.');
      offset += n;
    }
    const extra = Buffer.alloc(1);
    const after = fstatSync(fd), current = lstatSync(path);
    if (readSync(fd, extra, 0, 1, offset) || before.dev !== after.dev || before.ino !== after.ino ||
        before.mode!==after.mode||before.mode!==current.mode||(uniqueLink&&(after.nlink!==1||current.nlink!==1))||before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
        current.dev !== before.dev || current.ino !== before.ino || current.ctimeMs !== before.ctimeMs ||
        current.isSymbolicLink() || realpathSync(path) !== path) throw new Error('Reviewed intake file changed during read.');
    return bytes;
  } finally { closeSync(fd); }
}
function text(bytes: Buffer): string {
  const value = new TextDecoder('utf-8', {fatal:true}).decode(bytes);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) throw new Error('Reviewed declarative content must be plain UTF-8 text.');
  return value;
}
function manifest(input: Input): ReviewedManifest {
  if (!hex64.test(input.manifestSha256)) throw new Error('Exact out-of-band reviewed manifest SHA256 is required.');
  const bytes = readFixed(resolve(input.manifest), limit.manifest);
  if (hash(bytes) !== input.manifestSha256) throw new Error('Reviewed intake manifest digest mismatch.');
  const m = JSON.parse(text(bytes)) as ReviewedManifest;
  if (!m || m.schemaVersion !== 1 || typeof m.repository !== 'string' ||
      !/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9_.-]{0,99}$/i.test(m.repository) ||
      !Number.isSafeInteger(m.repositoryId) || m.repositoryId < 1 || !hex40.test(m.revision) || !hex40.test(m.rootTree) ||
      !validPath(m.packagePath) || !validPath(m.entryPath) || !m.entryPath.startsWith(m.packagePath+'/') ||
      !['0400','0444'].includes(m.snapshotFileMode) || !kinds.includes(m.kind) || typeof m.name !== 'string' || !namePattern.test(m.name) || m.name.length > 64 ||
      !Array.isArray(m.files) || !m.files.length || m.files.length > limit.files ||
      !m.license || !validPath(m.license.path) || !licenseName.test(basename(m.license.path)) ||
      !['MIT','Apache-2.0'].includes(m.license.spdx) || m.review?.verdict !== 'PASS' ||
      !hex64.test(m.review.receiptSha256) || !hex64.test(m.review.acquisitionSha256))
    throw new Error('Invalid or non-PASS reviewed candidate manifest.');
  const seen = new Set<string>();
  for (const f of m.files) {
    if (!f || !validPath(f.path) || credentialPath.test(f.path) || seen.has(f.path.toLowerCase()) || !hex40.test(f.gitBlob) ||
        !hex64.test(f.sha256) || !Number.isSafeInteger(f.bytes) || f.bytes < 1 || f.bytes > limit.file ||
        !['100644','100755'].includes(f.mode)) throw new Error('Invalid or duplicate reviewed source file.');
    seen.add(f.path.toLowerCase());
  }
  if (!m.files.some(f=>f.path===m.entryPath) || !m.files.some(f=>f.path===m.license.path))
    throw new Error('Reviewed entry or applicable license missing from exact manifest.');
  return m;
}
function bindIndependentReceipts(m:ReviewedManifest,input:Input){
  const reviewBytes=readFixed(resolve(input.reviewReceipt),limit.manifest);
  const acquisitionBytes=readFixed(resolve(input.acquisitionReceipt),limit.manifest);
  if(hash(reviewBytes)!==m.review.receiptSha256||hash(acquisitionBytes)!==m.review.acquisitionSha256)
    throw new Error('Independent review or acquisition receipt digest mismatch.');
  type ReviewFile={path:string;gitBlob:string;mode:string;size:number};
  type ReviewRow={repo:string;commit:string;rootTree:string;kind?:CapabilityKind;skillPath?:string;entryPath?:string;sha256:string;verdict:string;eligible:boolean;license:string|{spdx:string};reviewedManifestFiles:ReviewFile[]};
  type AcquisitionRow={repo:string;commit:string;path:string;bytes:number;mode:string;gitBlob:string;sha256:string};
  const review=JSON.parse(text(reviewBytes)) as {items:ReviewRow[]};
  const acquired=JSON.parse(text(acquisitionBytes)) as AcquisitionRow[];
  if(!Array.isArray(review.items)||review.items.length>limit.entries||!Array.isArray(acquired)||acquired.length>limit.entries)
    throw new Error('Unsupported independent receipt shape.');
  const rows=review.items.filter(r=>r?.repo===m.repository&&r.commit===m.revision&&r.rootTree===m.rootTree&&
    (r.entryPath??r.skillPath)===m.entryPath&&(r.kind??(r.skillPath?'skill':undefined))===m.kind);
  const row=rows[0], entry=m.files.find(f=>f.path===m.entryPath)!;
  if(rows.length!==1||!row||row.verdict!=='PASS'||row.eligible!==true||row.sha256!==entry.sha256||
      (typeof row.license==='string'? !row.license.startsWith(m.license.spdx+' ') : row.license?.spdx!==m.license.spdx)||
      !Array.isArray(row.reviewedManifestFiles)||row.reviewedManifestFiles.length>limit.entries)
    throw new Error('Independent reviewer did not approve this exact candidate for untrusted registration.');
  // Forward subset checks alone allow a reviewed support file to vanish from
  // the supplied acquisition, manifest and staged package together. Reverse-bind
  // the exact independently reviewed acquisition scope, including ancestor notices.
  const relevant=(path:unknown):path is string=>typeof path==='string' &&
    (path.startsWith(m.packagePath+'/')||applicableAncestor(m.packagePath,path));
  const manifestPaths=m.files.map(f=>f.path).sort();
  const reviewPaths=row.reviewedManifestFiles.filter(f=>relevant(f?.path)).map(f=>f.path).sort();
  const acquiredPaths=acquired.filter(f=>f?.repo===m.repository&&f.commit===m.revision&&relevant(f.path)).map(f=>f.path).sort();
  if(JSON.stringify(reviewPaths)!==JSON.stringify(manifestPaths)||JSON.stringify(acquiredPaths)!==JSON.stringify(manifestPaths))
    throw new Error('Independent reviewed/acquired complete file set differs from candidate manifest.');
  for(const f of m.files){
    const reviewed=row.reviewedManifestFiles.filter(x=>x?.path===f.path);
    const matched=acquired.filter(x=>x?.repo===m.repository&&x.commit===m.revision&&x.path===f.path);
    if(reviewed.length!==1||reviewed[0]!.gitBlob!==f.gitBlob||reviewed[0]!.mode!==f.mode||reviewed[0]!.size!==f.bytes||
        matched.length!==1||matched[0]!.gitBlob!==f.gitBlob||matched[0]!.mode!==f.mode||matched[0]!.bytes!==f.bytes||matched[0]!.sha256!==f.sha256)
      throw new Error('Independent review/acquisition files do not bind this complete candidate.');
  }
}
function packageFilePaths(root: string, packageRoot: string): string[] {
  const result:string[] = [];
  let entries=0;
  const walk=(dir:string,depth:number)=>{
    if(depth>16 || realpathSync(dir)!==dir) throw new Error('Reviewed package contains unsafe directory.');
    for(const entry of readdirSync(dir,{withFileTypes:true})){
      if(++entries>limit.entries || !validPath(entry.name)) throw new Error('Reviewed package exceeds bounds or contains unsafe path.');
      const p=join(dir,entry.name);
      if(entry.isDirectory()) walk(p,depth+1);
      else if(entry.isFile()) result.push(relative(root,p).split(sep).join('/'));
      else throw new Error('Reviewed package contains symlink or special file.');
      if(result.length>limit.files) throw new Error('Reviewed package file-count bound exceeded.');
    }
  };
  walk(packageRoot,0);
  return result.sort();
}
function applicableAncestor(packagePath:string, file:string):boolean {
  const parent=file.includes('/')?file.slice(0,file.lastIndexOf('/')):'';
  return (!parent || packagePath===parent || packagePath.startsWith(parent+'/')) && (licenseName.test(basename(file)) || noticeName.test(basename(file)));
}
function localStat(p:string){
  try{return lstatSync(p,{bigint:true})}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}
}
function targetSnapshot(requested:string){
  const home=resolve(requested), st=localStat(home);
  if(!st?.isDirectory()||realpathSync(home)!==home) throw new Error('Prepare the exact physical target registry directory explicitly before intake.');
  const inspectKnown=(name:string,dir:boolean)=>{
    const p=join(home,name),s=localStat(p);
    if(s&&(s.isSymbolicLink()||!(dir?s.isDirectory():s.isFile()&&s.nlink===1n)||realpathSync(p)!==p))throw new Error('Unsafe target registry path or mutable hardlink alias.');
    return s;
  };
  const journal=()=>{if(localStat(join(home,'registry-transaction.json')))throw new Error('Target registry has pending recovery; intake will not recover or mutate it.');};
  const refuseSidecars=()=>{
    for(const entry of readdirSync(home,{withFileTypes:true}))
      if(/^(?:registry-lock|index)\.sqlite-/i.test(entry.name))throw new Error('Target registry has an unexpected SQLite sidecar; stop and inspect independently.');
  };
  const databaseState=()=>['registry-lock.sqlite','index.sqlite'].map(name=>{
    const file=inspectKnown(name,false);
    return {name,identity:file?{device:file.dev.toString(),inode:file.ino.toString(),size:file.size.toString(),mtime:file.mtimeNs.toString(),ctime:file.ctimeNs.toString()}:null};
  });
  journal();refuseSidecars();inspectKnown('library',true);inspectKnown('transactions',true);inspectKnown('library/capabilities',true);
  const registry=inspectKnown('registry.json',false), databases=databaseState();
  const revision=registry?registryRevision(home):null;
  const bytes=registry?readFixed(join(home,'registry.json'),16*1024*1024,undefined,true):null;
  if(bytes&&(JSON.parse(text(bytes)) as {version?:number}).version!==4)throw new Error('Target registry requires explicit schema migration before reviewed intake.');
  const after=localStat(home);
  if(!after||after.dev!==st.dev||after.ino!==st.ino||(localStat(join(home,'registry.json'))?registryRevision(home):null)!==revision)
    throw new Error('Target registry changed while previewing reviewed intake.');
  journal();refuseSidecars();inspectKnown('registry.json',false);
  if(JSON.stringify(databaseState())!==JSON.stringify(databases))throw new Error('Target SQLite identity changed while previewing reviewed intake.');
  return {home,device:st.dev.toString(),inode:st.ino.toString(),registryRevision:revision,registrySha256:bytes?hash(bytes):null,databases};
}
function verify(input:Input){
  const m=manifest(input), root=resolve(input.snapshot), packageRoot=join(root,m.packagePath);
  bindIndependentReceipts(m,input);
  if(realpathSync(root)!==root || !lstatSync(root).isDirectory() || realpathSync(packageRoot)!==packageRoot)
    throw new Error('Reviewed snapshot must be a physical local directory.');
  // A separately supplied snapshot must also retain applicable ancestor notices.
  // The independently acquired complete repository path inventory is the provenance
  // boundary; this catches any additional applicable local notices not in the plan.
  for(let parent=dirname(packageRoot);;parent=dirname(parent)){
    for(const entry of readdirSync(parent,{withFileTypes:true})){
      if(!licenseName.test(entry.name)&&!noticeName.test(entry.name))continue;
      const p=relative(root,join(parent,entry.name)).split(sep).join('/');
      if(!entry.isFile()||!m.files.some(f=>f.path===p))throw new Error('Unreviewed applicable ancestor license or notice.');
    }
    if(parent===root)break;
  }
  const expected=m.files.filter(f=>f.path.startsWith(m.packagePath+'/')).map(f=>f.path).sort();
  if(JSON.stringify(packageFilePaths(root,packageRoot))!==JSON.stringify(expected))
    throw new Error('Reviewed package is incomplete or has unreviewed additional files.');
  const contents=new Map<string,Buffer>(), files:SkillFile[]=[];
  let total=0;
  for(const f of m.files){
    const inside=f.path.startsWith(m.packagePath+'/');
    if(!inside&&!applicableAncestor(m.packagePath,f.path)) throw new Error('Reviewed manifest references an unrelated file.');
    const bytes=readFixed(join(root,f.path),limit.file,parseInt(m.snapshotFileMode,8));
    if(bytes.length!==f.bytes || hash(bytes)!==f.sha256 ||
       createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex')!==f.gitBlob)
      throw new Error('Reviewed source bytes do not match exact acquisition receipt.');
    total+=bytes.length;
    if(total>limit.total) throw new Error('Reviewed bundle aggregate size limit exceeded.');
    const target=inside?f.path.slice(m.packagePath.length+1):basename(f.path);
    if([...contents.keys()].some(p=>p.toLowerCase()===target.toLowerCase())) throw new Error('Reviewed package destination collision.');
    const mode=f.mode==='100755'?1:0, classification=classifySkillFile(target,mode);
    if(passive.has(m.kind)){
      if(mode || ['executable','binary'].includes(classification) || (classification==='unknown'&&!licenseName.test(basename(target))&&!noticeName.test(basename(target))&&!target.endsWith('.mdc'))) throw new Error('Declarative intake refuses executable, binary or unknown resources.');
      const body=text(bytes);
      if(/SPDX-License-Identifier\s*:/i.test(body) && [...body.matchAll(/SPDX-License-Identifier\s*:\s*([^\r\n]+)/gi)].some(match=>match[1]?.trim()!==m.license.spdx))
        throw new Error('Source declares a different or ambiguous SPDX license.');
    }
    contents.set(target,bytes);files.push({path:target,sha256:f.sha256,size:f.bytes,mode,classification});
  }
  const license=contents.get(m.license.path.startsWith(m.packagePath+'/')?m.license.path.slice(m.packagePath.length+1):basename(m.license.path))!;
  const licenseText=text(license);
  if(m.license.spdx==='MIT'?!/Permission is hereby granted, free of charge/i.test(licenseText)||!/THE SOFTWARE IS PROVIDED ["“]AS IS/i.test(licenseText):
      !/Apache License\s+Version 2\.0/i.test(licenseText)||!/Grant of Copyright License/i.test(licenseText))
    throw new Error('Applicable license bytes disagree with reviewed SPDX identity.');
  if(m.files.filter(f=>licenseName.test(basename(f.path))).length!==1)throw new Error('Ambiguous package license files require separate review.');
  if(passive.has(m.kind)){
    const entry=m.entryPath.slice(m.packagePath.length+1);
    if(m.kind==='skill'?entry!=='SKILL.md':
      !/^[^/]+\.(?:md|mdc|toml|ya?ml)$/i.test(entry))throw new Error('Unsupported declarative entry schema.');
    // Other declarative kinds have no generic multi-file native schema. Retain exactly
    // one entry plus applicable license/notice. Do not smuggle dependencies into it.
    if(m.kind!=='skill' && files.some(f=>f.path!==entry&&!licenseName.test(basename(f.path))&&!noticeName.test(basename(f.path))))
      throw new Error('Multi-file declarative capability requires a separate native schema review.');
  }
  files.sort((a,b)=>a.path.localeCompare(b.path));
  const packageSha256=hash(files.map(f=>f.path+'\0'+f.sha256+'\0'+f.size+'\0'+f.mode+'\0'+f.classification).join('\n'));
  const sourceUrl='https://github.com/'+m.repository.toLowerCase()+'/blob/'+m.revision+'/'+m.entryPath;
  const metadataOnly=!passive.has(m.kind)||((m.kind==='agent'||m.kind==='subagent')&&!input.allowDeclarativeAgents);
  const target=targetSnapshot(input.home??dataHome());
  const plan={version:1,target,repository:m.repository,repositoryId:m.repositoryId,revision:m.revision,rootTree:m.rootTree,
    sourceUrl,kind:m.kind,name:m.name,manifestSha256:input.manifestSha256,packageSha256,
    reviewReceiptSha256:m.review.receiptSha256,acquisitionSha256:m.review.acquisitionSha256,license:m.license,
    files:files.length,metadataOnly,registrationEligible:!metadataOnly};
  return {m,plan,contents,files,planId:hash(JSON.stringify(plan))};
}
export function previewReviewedCandidate(input:Input){
  const {plan,planId}=verify(input);
  return {plan,planId,applied:false,trustGranted:false,activationGranted:false};
}
export function applyReviewedCandidate(input:Input&{planId:string}){
  const verified=verify(input),{m,plan,planId,contents,files}=verified;
  if(!hex64.test(input.planId)||input.planId!==planId)throw new Error('Reviewed candidate plan differs; explicit exact preview approval required.');
  const flags={planId,trustGranted:false,activationGranted:false,wired:false};
  if(plan.metadataOnly)return {...flags,applied:false,registered:false,reason:'Runtime-bearing or disabled declarative kind remains metadata-only.'};
  const home=plan.target.home,revision=plan.target.registryRevision;
  const assertTarget=()=>{if(JSON.stringify(targetSnapshot(home))!==JSON.stringify(plan.target))throw new Error('Target registry changed after reviewed preview; preview again.');};
  assertTarget();const registry=readRegistry(home,true);assertTarget();
  if(m.kind==='skill'){
    const existing=registry.skills.find(s=>s.sha256===plan.packageSha256);
    if(existing){getSkill(existing.id,home,registry);return {...flags,applied:false,registered:false,duplicate:true,id:existing.id,runtimeTrust:existing.runtimeTrust};}
  }else{
    const existing=registry.capabilities.find(s=>s.kind===m.kind&&s.sha256===plan.packageSha256);
    if(existing){inspectCapability(existing.id,home,true);return {...flags,applied:false,registered:false,duplicate:true,id:existing.id,runtimeTrust:existing.runtimeTrust};}
  }
  const scratch=realpathSync(mkdtempSync(join(tmpdir(),'hb-reviewed-intake-'))),stage=join(scratch,m.name);
  try{
    mkdirSync(stage,{mode:0o700});
    for(const [path,bytes] of contents){
      const target=join(stage,path);mkdirSync(dirname(target),{recursive:true,mode:0o700});
      writeFileSync(target,bytes,{flag:'wx',mode:0o600});
    }
    if(m.kind==='skill'){
      const scan=scanSkills(scratch,[{path:stage,harness:'Git install',provenance:{
        sourceType:'git',canonicalSource:'https://github.com/'+m.repository.toLowerCase(),repository:'https://github.com/'+m.repository.toLowerCase(),
        subdirectory:m.packagePath,sourceRevision:m.revision,contentHash:plan.packageSha256,
        acquiredAt:new Date().toISOString(),verification:'content-hash'}}]);
      const item=scan.skills[0];
      if(!scan.complete||scan.inaccessible.length||scan.skills.length!==1||!item?.valid||item.name!==m.name||
          item.sha256!==plan.packageSha256||JSON.stringify(item.files)!==JSON.stringify(files))throw new Error('Existing skill importer did not admit exact reviewed package.');
      item.reviewReasons.push('Reviewed local intake manifest: '+input.manifestSha256+'; no runtime permission granted.');
      item.registrationSource={path:plan.sourceUrl,harness:'reviewed GitHub candidate'};
      // Preserve actual immutable source in package provenance. The staged path is only used for copying; no transient root is advertised.
      assertTarget();
      const result=importSkills({...scan,skills:[item]},home,revision,true);
      if(result.imported!==1||result.failed||result.excluded||!result.complete)throw new Error('Reviewed skill did not receive exact new registration.');
      const id=m.name+'--'+plan.packageSha256.slice(0,16),saved=getSkill(id,home,readRegistry(home,true)).skill;
      if(saved.runtimeTrust!=='untrusted'||saved.trustHash||saved.syncApprovalHash)throw new Error('Reviewed skill was not registered with untrusted authority.');
      return {...flags,applied:true,registered:true,id,runtimeTrust:saved.runtimeTrust,sha256:saved.sha256};
    }
    assertTarget();
    const saved=importCapability(m.kind,stage,{home,name:m.name,description:'Reviewed local GitHub candidate; runtime approval still required.',
      allowDeclarativeAgents:input.allowDeclarativeAgents===true,expectedPackageSha256:plan.packageSha256,
      expectedRevision:revision,refuseRegistryRecovery:true,reviewedSource:{url:plan.sourceUrl,manifestSha256:input.manifestSha256}});
    const actual=inspectCapability(saved.id,home,true).capability;
    if(actual.runtimeTrust!=='untrusted'||actual.trustHash||actual.activationHash||actual.syncApprovalHash)
      throw new Error('Reviewed capability was not registered with untrusted authority.');
    return {...flags,applied:true,registered:true,id:actual.id,runtimeTrust:actual.runtimeTrust,sha256:actual.sha256};
  }finally{rmSync(scratch,{recursive:true,force:true});}
}
