import { createHash } from 'node:crypto';
import { parseDocument } from 'yaml';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, opendirSync, readSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { importCapability, inspectCapability, parseNativeEntrypoints } from './capabilities.js';
import { classifySkillFile, getSkill, importSkills, scanSkills } from './skills.js';
import { dataHome, readRegistry, registryRevision } from './store.js';
import { REVIEWED_RULE_REFERENCE_MARKER,hasReviewedRuleReferenceMarker } from './types.js';
import type { CapabilityKind, CapabilityNativeEntrypoints, SkillFile } from './types.js';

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
type RuleApplicability = {format:'copilot-instructions';applyTo:string;excludeAgent?:string|string[];interpretation:'source-declared-only'};
type ReviewedManifest = {
  schemaVersion: 1|2; sourceScope?:'standalone-rule-reference'; parentTree?:string; applicability?:RuleApplicability; repository: string; repositoryId: number; revision: string; rootTree: string;
  packagePath: string; entryPath: string; kind: CapabilityKind; name: string; snapshotFileMode:'0400'|'0444';
  nativeEntrypoints?: CapabilityNativeEntrypoints;
  files: SourceFile[]; license: { path: string; spdx: 'MIT' | 'Apache-2.0' };
  review: { verdict: 'PASS'|'PASS-UNTRUSTED-RULE-REFERENCE'; receiptSha256: string; acquisitionSha256: string };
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
const referenceMarker=REVIEWED_RULE_REFERENCE_MARKER;
type RuleAdmissionFacts={kind:string;name:string;home:string;revision:string|null;sourceUrl:string;manifestSha256:string;packageSha256:string;markerSha256:string};
type RuleAdmission=RuleAdmissionFacts&{stage:string};
const ruleAdmissions=new WeakMap<object,RuleAdmission>();
// Callers can verify an opaque, one-call token but cannot mint one outside
// this module's exact independent receipt verification and private staging.
export function assertReviewedStandaloneRuleAdmission(token:object|undefined,facts:RuleAdmissionFacts,stage?:string):void {
  const grant=token&&ruleAdmissions.get(token);
  if(!grant||facts.kind!=='rule'||Object.entries(facts).some(([key,value])=>grant[key as keyof RuleAdmission]!==value)||stage!==undefined&&grant.stage!==stage)
    throw new Error('Reserved standalone rule marker requires exact reviewed intake admission.');
}

const standalone=(m:ReviewedManifest)=>m.schemaVersion===2;
function normalizeApplicability(value:unknown):RuleApplicability {
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Standalone rule applicability is missing.');
  const row=value as Record<string,unknown>;
  if(Object.keys(row).some(k=>!['format','applyTo','excludeAgent','interpretation'].includes(k))||row.format!=='copilot-instructions'||row.interpretation!=='source-declared-only'||
     typeof row.applyTo!=='string'||row.applyTo.length<1||row.applyTo.length>1024||row.applyTo.split(',').length>24||
     row.applyTo.split(',').some(glob=>!glob.trim()||!/^[-A-Za-z0-9._/*?]+$/.test(glob.trim())||glob.trim().startsWith('/')||glob.trim().split('/').some(part=>part==='..')))throw new Error('Standalone rule has unsupported declared applicability.');
  const exclusion=row.excludeAgent;
  const valid=(item:unknown):item is string=>typeof item==='string'&&/^[a-z][a-z0-9-]{0,63}$/.test(item);
  if(exclusion!==undefined&&!(valid(exclusion)||(Array.isArray(exclusion)&&exclusion.length>0&&exclusion.length<=8&&exclusion.every(valid)&&new Set(exclusion).size===exclusion.length)))throw new Error('Standalone rule exclusion metadata is malformed.');
  return {format:'copilot-instructions',applyTo:row.applyTo,...(exclusion===undefined?{}:{excludeAgent:exclusion as string|string[]}),interpretation:'source-declared-only'};
}
function readDeclaredRuleApplicability(bytes:Buffer):RuleApplicability {
  if(bytes.length>65_536)throw new Error('Standalone rule exceeds reviewed text limit.');
  const body=text(bytes);
  const match=/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n/.exec(body);
  if(!match||!match[1]||Buffer.byteLength(match[1])>4096)throw new Error('Standalone Copilot rule requires bounded frontmatter.');
  const doc=parseDocument(match[1],{uniqueKeys:true,strict:true,schema:'core'});
  if(doc.errors.length||doc.warnings.length)throw new Error('Standalone rule frontmatter is malformed.');
  let value:unknown;
  try { value=doc.toJS({maxAliasCount:0}); } catch { throw new Error('Standalone rule frontmatter aliases are unsupported.'); }
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Standalone rule frontmatter must be a mapping.');
  const row=value as Record<string,unknown>;
  if(Object.keys(row).some(k=>!['description','applyTo','excludeAgent'].includes(k))||row.description!==undefined&&(typeof row.description!=='string'||row.description.length>2048))throw new Error('Standalone rule contains unsupported frontmatter.');
  return normalizeApplicability({format:'copilot-instructions',applyTo:row.applyTo,...(Object.hasOwn(row,'excludeAgent')?{excludeAgent:row.excludeAgent}:{}),interpretation:'source-declared-only'});
}
function manifest(input: Input): ReviewedManifest {
  if (!hex64.test(input.manifestSha256)) throw new Error('Exact out-of-band reviewed manifest SHA256 is required.');
  const bytes = readFixed(resolve(input.manifest), limit.manifest);
  if (hash(bytes) !== input.manifestSha256) throw new Error('Reviewed intake manifest digest mismatch.');
  const m = JSON.parse(text(bytes)) as ReviewedManifest;
  if (!m || ![1,2].includes(m.schemaVersion) || typeof m.repository !== 'string' ||
      !/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9_.-]{0,99}$/i.test(m.repository) ||
      !Number.isSafeInteger(m.repositoryId) || m.repositoryId < 1 || !hex40.test(m.revision) || !hex40.test(m.rootTree) ||
      !validPath(m.packagePath) || !validPath(m.entryPath) || !m.entryPath.startsWith(m.packagePath+'/') ||
      !['0400','0444'].includes(m.snapshotFileMode) || !kinds.includes(m.kind) || typeof m.name !== 'string' || !namePattern.test(m.name) || m.name.length > 64 ||
      !Array.isArray(m.files) || !m.files.length || m.files.length > limit.files ||
      !m.license || !validPath(m.license.path) || !licenseName.test(basename(m.license.path)) ||
      !['MIT','Apache-2.0'].includes(m.license.spdx) || m.review?.verdict !== (standalone(m)?'PASS-UNTRUSTED-RULE-REFERENCE':'PASS') ||
      !hex64.test(m.review.receiptSha256) || !hex64.test(m.review.acquisitionSha256))
    throw new Error('Invalid or non-PASS reviewed candidate manifest.');
  if(m.nativeEntrypoints!==undefined)m.nativeEntrypoints=parseNativeEntrypoints(m.nativeEntrypoints,m.kind);
  if(standalone(m)){
    if(m.nativeEntrypoints!==undefined)throw new Error('Standalone rule references cannot declare native entrypoint metadata.');
    if(m.sourceScope!=='standalone-rule-reference'||m.kind!=='rule'||!m.parentTree||!hex40.test(m.parentTree)||
       m.packagePath!==m.entryPath.slice(0,m.entryPath.lastIndexOf('/'))||
       !/^(?:instructions|\.github\/instructions)(?:\/[A-Za-z0-9._-]+)*\/[a-z0-9]+(?:-[a-z0-9]+)*\.instructions\.md$/.test(m.entryPath))throw new Error('Unsupported standalone rule source scope.');
    m.applicability=normalizeApplicability(m.applicability);
  }else if(m.sourceScope!==undefined||m.parentTree!==undefined||m.applicability!==undefined)throw new Error('Standalone source fields require schema version 2.');
  const seen = new Set<string>();
  for (const f of m.files) {
    if (!f || !validPath(f.path) || credentialPath.test(f.path) || seen.has(f.path.toLowerCase()) || !hex40.test(f.gitBlob) ||
        !hex64.test(f.sha256) || !Number.isSafeInteger(f.bytes) || f.bytes < 1 || f.bytes > limit.file ||
        !['100644','100755'].includes(f.mode)) throw new Error('Invalid or duplicate reviewed source file.');
    seen.add(f.path.toLowerCase());
  }
  if (!m.files.some(f=>f.path===m.entryPath) || !m.files.some(f=>f.path===m.license.path))
    throw new Error('Reviewed entry or applicable license missing from exact manifest.');
  for(const path of Object.values(m.nativeEntrypoints?.byHarness??{})){
    const entry=m.files.find(file=>file.path===m.packagePath+'/'+path);
    if(!entry||entry.mode!=='100644')throw new Error('Reviewed native entrypoint must be an exact non-executable file in the reviewed package.');
  }
  return m;
}
function bindIndependentReceipts(m:ReviewedManifest,input:Input){
  const reviewBytes=readFixed(resolve(input.reviewReceipt),limit.manifest);
  const acquisitionBytes=readFixed(resolve(input.acquisitionReceipt),limit.manifest);
  if(hash(reviewBytes)!==m.review.receiptSha256||hash(acquisitionBytes)!==m.review.acquisitionSha256)
    throw new Error('Independent review or acquisition receipt digest mismatch.');
  type ReviewFile={path:string;gitBlob:string;mode:string;size:number};
  type ReviewRow={repo:string;commit:string;rootTree:string;parentTree?:string;sourceScope?:string;applicability?:RuleApplicability;nativeEntrypoints?:CapabilityNativeEntrypoints;registrationEligible?:boolean;runtimeEligible?:boolean;kind?:CapabilityKind;skillPath?:string;entryPath?:string;sha256:string;verdict:string;eligible:boolean;license:string|{spdx:string};reviewedManifestFiles:ReviewFile[]};
  type AcquisitionRow={repo:string;commit:string;rootTree?:string;parentTree?:string;path:string;bytes:number;mode:string;gitBlob:string;sha256:string};
  const review=JSON.parse(text(reviewBytes)) as {items:ReviewRow[]};
  const acquired=JSON.parse(text(acquisitionBytes)) as AcquisitionRow[];
  if(!Array.isArray(review.items)||review.items.length>limit.entries||!Array.isArray(acquired)||acquired.length>limit.entries)
    throw new Error('Unsupported independent receipt shape.');
  const rows=review.items.filter(r=>r?.repo===m.repository&&r.commit===m.revision&&r.rootTree===m.rootTree&&
    (r.entryPath??r.skillPath)===m.entryPath&&(r.kind??(r.skillPath?'skill':undefined))===m.kind);
  const row=rows[0], entry=m.files.find(f=>f.path===m.entryPath)!;
  if(rows.length!==1||!row||row.verdict!==(standalone(m)?'PASS-UNTRUSTED-RULE-REFERENCE':'PASS')||row.eligible!==true||row.sha256!==entry.sha256||
      (typeof row.license==='string'? !row.license.startsWith(m.license.spdx+' ') : row.license?.spdx!==m.license.spdx)||
      !Array.isArray(row.reviewedManifestFiles)||row.reviewedManifestFiles.length>limit.entries)
    throw new Error('Independent reviewer did not approve this exact candidate for untrusted registration.');
  if(standalone(m)&&(row.sourceScope!==m.sourceScope||row.parentTree!==m.parentTree||row.registrationEligible!==true||row.runtimeEligible!==false||
      JSON.stringify(normalizeApplicability(row.applicability))!==JSON.stringify(m.applicability)))throw new Error('Independent standalone rule reference approval or applicability differs.');
  const reviewedEntrypoints=row.nativeEntrypoints===undefined?undefined:parseNativeEntrypoints(row.nativeEntrypoints,m.kind);
  if(JSON.stringify(reviewedEntrypoints??null)!==JSON.stringify(m.nativeEntrypoints??null))throw new Error('Independent review does not bind the exact native entrypoint metadata.');
  // Forward subset checks alone allow a reviewed support file to vanish from
  // the supplied acquisition, manifest and staged package together. Reverse-bind
  // the exact independently reviewed acquisition scope, including ancestor notices.
  const relevant=(path:unknown):path is string=>typeof path==='string' &&
    ((standalone(m)?path===m.entryPath:path.startsWith(m.packagePath+'/'))||applicableAncestor(m.packagePath,path));
  const manifestPaths=m.files.map(f=>f.path).sort();
  const reviewPaths=(standalone(m)?row.reviewedManifestFiles:row.reviewedManifestFiles.filter(f=>relevant(f?.path))).map(f=>f.path).sort();
  const acquiredPaths=acquired.filter(f=>f?.repo===m.repository&&f.commit===m.revision&&relevant(f.path)).map(f=>f.path).sort();
  if(JSON.stringify(reviewPaths)!==JSON.stringify(manifestPaths)||JSON.stringify(acquiredPaths)!==JSON.stringify(manifestPaths))
    throw new Error('Independent reviewed/acquired complete file set differs from candidate manifest.');
  for(const f of m.files){
    const reviewed=row.reviewedManifestFiles.filter(x=>x?.path===f.path);
    const matched=acquired.filter(x=>x?.repo===m.repository&&x.commit===m.revision&&x.path===f.path);
    if(reviewed.length!==1||reviewed[0]!.gitBlob!==f.gitBlob||reviewed[0]!.mode!==f.mode||reviewed[0]!.size!==f.bytes||
        matched.length!==1||matched[0]!.gitBlob!==f.gitBlob||matched[0]!.mode!==f.mode||matched[0]!.bytes!==f.bytes||matched[0]!.sha256!==f.sha256||standalone(m)&&(matched[0]!.rootTree!==m.rootTree||f.path===m.entryPath&&matched[0]!.parentTree!==m.parentTree))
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
  let ancestorEntries=0;
  for(let parent=standalone(m)?packageRoot:dirname(packageRoot);;parent=dirname(parent)){
    const directory=opendirSync(parent);
    try {
      for(let entry=directory.readSync();entry;entry=directory.readSync()){
        if(++ancestorEntries>limit.entries)throw new Error('Reviewed ancestor inventory exceeds bounds.');
        if(!licenseName.test(entry.name)&&!noticeName.test(entry.name))continue;
        const p=relative(root,join(parent,entry.name)).split(sep).join('/');
        if(!entry.isFile()||!m.files.some(f=>f.path===p))throw new Error('Unreviewed applicable ancestor license or notice.');
      }
    }finally{directory.closeSync();}
    if(parent===root)break;
  }
  const expected=m.files.filter(f=>f.path.startsWith(m.packagePath+'/')).map(f=>f.path).sort();
  if(!standalone(m)&&JSON.stringify(packageFilePaths(root,packageRoot))!==JSON.stringify(expected))
    throw new Error('Reviewed package is incomplete or has unreviewed additional files.');
  const contents=new Map<string,Buffer>(), files:SkillFile[]=[];
  let total=0;
  for(const f of m.files){
    const inside=standalone(m)?f.path===m.entryPath:f.path.startsWith(m.packagePath+'/');
    if(!inside&&!applicableAncestor(m.packagePath,f.path)) throw new Error('Reviewed manifest references an unrelated file.');
    const bytes=readFixed(join(root,f.path),limit.file,parseInt(m.snapshotFileMode,8),standalone(m));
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
  if(standalone(m)){
    if(files.some(f=>f.path===referenceMarker)||files.length>=limit.files)throw new Error('Standalone rule reference marker collides or exceeds bounds.');
    const actual=readDeclaredRuleApplicability(contents.get(basename(m.entryPath))!);
    if(JSON.stringify(actual)!==JSON.stringify(m.applicability))throw new Error('Standalone rule declared applicability differs from approved metadata.');
    const marker=Buffer.from(JSON.stringify({version:1,sourceScope:m.sourceScope,repository:m.repository,repositoryId:m.repositoryId,revision:m.revision,rootTree:m.rootTree,parentTree:m.parentTree,entryPath:m.entryPath,license:m.license,manifestSha256:input.manifestSha256,reviewReceiptSha256:m.review.receiptSha256,acquisitionSha256:m.review.acquisitionSha256,applicability:actual,runtimeEligible:false,nativeWiringEligible:false},null,2)+'\n');
    if(total+marker.length>limit.total)throw new Error('Standalone reference exceeds aggregate size limit.');
    contents.set(referenceMarker,marker);
    files.push({path:referenceMarker,sha256:hash(marker),size:marker.length,mode:0,classification:classifySkillFile(referenceMarker,0)});
  }
  files.sort((a,b)=>a.path.localeCompare(b.path));
  const packageSha256=hash(files.map(f=>f.path+'\0'+f.sha256+'\0'+f.size+'\0'+f.mode+'\0'+f.classification).join('\n'));
  const sourceUrl='https://github.com/'+m.repository.toLowerCase()+'/blob/'+m.revision+'/'+m.entryPath;
  const metadataOnly=!passive.has(m.kind)||((m.kind==='agent'||m.kind==='subagent')&&!input.allowDeclarativeAgents);
  const target=targetSnapshot(input.home??dataHome());
  const plan={version:1,target,repository:m.repository,repositoryId:m.repositoryId,revision:m.revision,rootTree:m.rootTree,
    sourceUrl,kind:m.kind,name:m.name,manifestSha256:input.manifestSha256,packageSha256,
    reviewReceiptSha256:m.review.receiptSha256,acquisitionSha256:m.review.acquisitionSha256,license:m.license,
    ...(m.nativeEntrypoints?{nativeEntrypoints:m.nativeEntrypoints}:{}),
    files:files.length,metadataOnly,registrationEligible:!metadataOnly,...(standalone(m)?{referenceOnly:true,runtimeEligible:false,nativeWiringEligible:false,applicability:m.applicability,parentTree:m.parentTree}: {})};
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
  if(standalone(m)){
    // A changed review receipt is not a second resource: the immutable
    // repository revision/path/entry and applicable source bytes are the
    // identity. Never overwrite or merge an existing runtime rule.
    const entry=m.files.find(file=>file.path===m.entryPath)!;
    if(registry.capabilities.some(row=>row.kind==='rule'&&!hasReviewedRuleReferenceMarker(row.files)&&row.files.some(file=>basename(file.path)===basename(m.entryPath)&&file.sha256===entry.sha256)))throw new Error('Standalone rule source content already exists as a generic rule; explicit reconciliation required.');
    const matches=registry.capabilities.filter(row=>row.kind==='rule'&&row.sources.some(source=>source.path===plan.sourceUrl));
    if(matches.length>1)throw new Error('Standalone rule immutable source has ambiguous existing registrations.');
    const existing=matches[0];
    if(existing){
      const verified=inspectCapability(existing.id,home,true);
      if(!verified.capability.files.some(file=>file.path===referenceMarker))throw new Error('Standalone rule source already has a different registration kind; explicit reconciliation required.');
      const marker=JSON.parse(text(readFixed(join(verified.path,referenceMarker),limit.file,undefined,true))) as Record<string,unknown>;
      const desired=JSON.parse(text(contents.get(referenceMarker)!)) as Record<string,unknown>;
      const identity=['version','sourceScope','repository','repositoryId','revision','rootTree','parentTree','entryPath','license','applicability','runtimeEligible','nativeWiringEligible'];
      if(identity.some(key=>JSON.stringify(marker[key])!==JSON.stringify(desired[key]))||
         JSON.stringify(verified.capability.files.filter(file=>file.path!==referenceMarker))!==JSON.stringify(files.filter(file=>file.path!==referenceMarker)))throw new Error('Standalone rule immutable source differs from existing reviewed reference; no duplicate or replacement allowed.');
      assertTarget();
      return {...flags,applied:false,registered:false,duplicate:true,id:existing.id,runtimeTrust:existing.runtimeTrust,referenceOnly:true,runtimeEligible:false,nativeWiringEligible:false};
    }
  }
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
    const admission=standalone(m)?Object.freeze({}):undefined;
    if(admission)ruleAdmissions.set(admission,{kind:m.kind,name:m.name,home,revision,sourceUrl:plan.sourceUrl,manifestSha256:input.manifestSha256,packageSha256:plan.packageSha256,markerSha256:hash(contents.get(referenceMarker)!),stage});
    let saved:ReturnType<typeof importCapability>;
    try { saved=importCapability(m.kind,stage,{home,name:m.name,description:standalone(m)?'Reviewed standalone rule reference; not eligible for runtime or native use.':'Reviewed local GitHub candidate; runtime approval still required.',
      ...(m.nativeEntrypoints?{nativeEntrypoints:m.nativeEntrypoints}:{}),
      allowDeclarativeAgents:input.allowDeclarativeAgents===true,expectedPackageSha256:plan.packageSha256,
      expectedRevision:revision,refuseRegistryRecovery:true,reviewedSource:{url:plan.sourceUrl,manifestSha256:input.manifestSha256},...(admission?{reviewedRuleAdmission:admission}:{})}); }
    finally{if(admission)ruleAdmissions.delete(admission);}
    const actual=inspectCapability(saved.id,home,true).capability;
    if(actual.runtimeTrust!=='untrusted'||actual.trustHash||actual.activationHash||actual.syncApprovalHash)
      throw new Error('Reviewed capability was not registered with untrusted authority.');
    return {...flags,applied:true,registered:true,id:actual.id,runtimeTrust:actual.runtimeTrust,sha256:actual.sha256,...(standalone(m)?{referenceOnly:true,runtimeEligible:false,nativeWiringEligible:false}: {})};
  }finally{rmSync(scratch,{recursive:true,force:true});}
}
