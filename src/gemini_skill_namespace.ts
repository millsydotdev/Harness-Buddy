import { closeSync,constants,fstatSync,lstatSync,openSync,opendirSync,readSync,realpathSync,type Stats } from 'node:fs';
import { dirname,join,resolve } from 'node:path';
import { isAlias,isMap,isScalar,isSeq,parseDocument } from 'yaml';

// Gemini CLI v0.74.1, b562fd5bb55fe49ecd85f68a8d96c9e14d81f2a0:
// skillLoader.ts discovers SKILL.md and */SKILL.md, using declared metadata
// names (sanitized), and skillManager.ts loads .gemini/skills then
// .agents/skills. Later definitions override same names. Only inspect the
// selected scope's two on-disk directories; no extension/builtin, account,
// workspace trust, or effective cross-scope runtime discovery is asserted.
const MAX_HEADER=16*1024,MAX_ENTRIES=1024,MAX_TOTAL=4*1024*1024;
const absent=(error:unknown)=>(error as NodeJS.ErrnoException).code==='ENOENT';

function canonicalDirectory(path:string):boolean{
  try {
    const row=lstatSync(path);
    if(!row.isDirectory()||row.isSymbolicLink()||realpathSync(path)!==path)throw new Error('Gemini skill namespace requires an ordinary canonical directory.');
    return true;
  }catch(error){if(absent(error))return false;throw error;}
}
function canonicalAncestors(path:string):void{
  for(let dir=resolve(path);;dir=dirname(dir)){
    canonicalDirectory(dir);
    if(dir===dirname(dir))break;
  }
}
function metadataName(header:Buffer):string{
  // The pinned host first uses js-yaml DEFAULT_SCHEMA and otherwise a
  // case-insensitive, indentation-tolerant line fallback. Verify conservative
  // agreement instead of treating a YAML-core-only parse as native truth.
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(header);
  if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\uFEFF]/u.test(text))throw new Error('Gemini skill namespace metadata contains invalid text.');
  const rawNames=text.split(/\r?\n/).filter(line=>/^[ \t]*name[ \t]*:/i.test(line));
  const rawDescriptions=text.split(/\r?\n/).filter(line=>/^[ \t]*description[ \t]*:/i.test(line));
  if(rawNames.length!==1||rawDescriptions.length!==1||!/^name[ \t]*:/.test(rawNames[0]!)||!/^description[ \t]*:/.test(rawDescriptions[0]!))throw new Error('Gemini skill namespace has ambiguous nested or case-variant metadata.');
  let fallbackName=rawNames[0]!.replace(/^name[ \t]*:/,'').trim();
  if((fallbackName.startsWith('"')&&fallbackName.endsWith('"'))||(fallbackName.startsWith("'")&&fallbackName.endsWith("'")))fallbackName=fallbackName.slice(1,-1);
  const normalize=(name:string)=>name.replace(/[:\\/<>*?"|]/g,'-').toLowerCase();
  const parse=(schema:'core'|'yaml-1.1')=>{
    const doc=parseDocument(text,{strict:true,uniqueKeys:true,schema});
    if(doc.errors.length||doc.warnings.length||!isMap(doc.contents))throw new Error('Gemini skill namespace metadata is ambiguous.');
    const found:{name?:string;description?:string}={};let nodes=0;
    const visit=(node:unknown,depth:number,root:boolean):void=>{
      if(depth>16||++nodes>1024||isAlias(node))throw new Error('Gemini skill namespace contains ambiguous YAML nodes.');
      if(isMap(node)){
        if(node.anchor||node.tag)throw new Error('Gemini skill namespace metadata contains explicit YAML authority.');
        for(const pair of node.items){
          if(!isScalar(pair.key)||pair.key.anchor||pair.key.tag||typeof pair.key.value!=='string'||pair.key.value==='<<')throw new Error('Gemini skill namespace metadata key is ambiguous.');
          const key=pair.key.value;
          if(/^(?:name|description)$/i.test(key)){
            if(!root||(key!=='name'&&key!=='description')||!isScalar(pair.value)||pair.value.anchor||pair.value.tag||typeof pair.value.value!=='string')throw new Error('Gemini skill namespace metadata name or description is ambiguous.');
            if(key==='name')found.name=pair.value.value;else found.description=pair.value.value;
          }
          visit(pair.value,depth+1,false);
        }
      }else if(isSeq(node)){
        if(node.anchor||node.tag)throw new Error('Gemini skill namespace metadata contains explicit YAML authority.');
        for(const child of node.items)visit(child,depth+1,false);
      }else if(isScalar(node)){
        if(node.anchor||node.tag)throw new Error('Gemini skill namespace metadata contains explicit YAML authority.');
      }else throw new Error('Gemini skill namespace contains unsupported YAML nodes.');
    };
    visit(doc.contents,0,true);
    const {name,description}=found;
    if(name===undefined||description===undefined||!name.trim()||/[\u0000-\u001f\u007f-\u009f]/.test(name))throw new Error('Gemini skill namespace metadata requires a literal name and description.');
    return {name,description};
  };
  const core=parse('core'),legacy=parse('yaml-1.1');
  // YAML 1.1 is intentionally more conservative than js-yaml's default
  // for some unquoted scalars (dates, legacy booleans). Refuse disagreement.
  if(core.name!==legacy.name||core.description!==legacy.description||normalize(core.name)!==normalize(fallbackName))throw new Error('Gemini native metadata interpretation is not unambiguous.');
  return normalize(core.name);
}
function frontmatterHeader(prefix:Buffer,complete:boolean):Buffer|undefined{
  const ascii=prefix.toString('latin1');
  const first=/^(?:\xef\xbb\xbf)?---[ \t]*\r?\n/.exec(ascii);
  if(!first)return undefined;
  const end=/\r?\n---[ \t]*(?:\r?\n|$)/.exec(ascii.slice(first[0].length));
  if(!end||!(end[0].endsWith('\n')||complete))return undefined;
  return prefix.subarray(first[0].length,first[0].length+end.index);
}
/** Validate the exact captured incoming SKILL.md under the same conservative
 * native interpretation as the existing foreign namespace inventory. */
export function assertGeminiSkillManifestName(bytes:Buffer,expected:string):void{
  const header=frontmatterHeader(bytes.subarray(0,MAX_HEADER),bytes.length<=MAX_HEADER);
  if(!header||metadataName(header)!==expected)throw new Error('Gemini incoming skill metadata does not establish its exact native name.');
}

/** Read no more than the bounded prefix needed for literal frontmatter.
 * Body bytes in the last fixed chunk are discarded, never returned/logged. */
function readName(path:string,budget:{bytes:number}):string|undefined{
  canonicalAncestors(dirname(path));
  let row:Stats;
  try{row=lstatSync(path);}catch(error){if(absent(error))return undefined;throw error;}
  if(!row.isFile()||row.isSymbolicLink()||row.nlink!==1||realpathSync(path)!==path)throw new Error('Gemini skill namespace metadata is not an ordinary uniquely linked file.');
  const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try{
    const before=fstatSync(fd);
    if(!before.isFile()||before.nlink!==1||before.ino!==row.ino||before.dev!==row.dev||realpathSync(path)!==path)throw new Error('Gemini skill namespace metadata identity changed.');
    const buffer=Buffer.alloc(Math.min(MAX_HEADER,before.size));
    let offset=0,header:Buffer|undefined;
    while(offset<buffer.length){
      const size=readSync(fd,buffer,offset,Math.min(256,buffer.length-offset),offset);
      if(!size)break;
      offset+=size;budget.bytes+=size;
      if(budget.bytes>MAX_TOTAL)throw new Error('Gemini skill namespace metadata exceeds inspection budget.');
      const prefix=buffer.subarray(0,offset);
      header=frontmatterHeader(prefix,offset===before.size);
      if(header)break;
      if(prefix.includes(10)&&!/^(?:\xef\xbb\xbf)?---[ \t]*\r?\n/.test(prefix.toString('latin1')))break;
    }
    const after=fstatSync(fd),current=lstatSync(path);
    if(!header||after.size!==before.size||after.ctimeMs!==before.ctimeMs||after.mtimeMs!==before.mtimeMs||after.nlink!==1||
      current.ino!==before.ino||current.dev!==before.dev||current.ctimeMs!==before.ctimeMs||current.mtimeMs!==before.mtimeMs||current.nlink!==1||current.isSymbolicLink()||realpathSync(path)!==path)throw new Error('Gemini skill namespace metadata is malformed, over limit or changed.');
    return metadataName(header);
  }finally{closeSync(fd);}
}

/** The one exact canonical manager destination is checked by the existing
 * publication inventory/receipt. Every other discovered slot is foreign. */
export function assertGeminiSkillNamespace(baseDir:string,desiredName:string):void{
  const base=resolve(baseDir),target=join(base,'.agents','skills');
  if(!canonicalDirectory(base))throw new Error('Gemini skill namespace requires an existing selected root.');
  canonicalAncestors(base);
  if(!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(desiredName))throw new Error('Invalid Gemini skill namespace name.');
  const own=join(target,desiredName,'SKILL.md'),budget={bytes:0};
  let entries=0;
  const inspect=(path:string)=>{
    if(path===own)return; // Existing native skill receipt verifies this exact owner, separately.
    const found=readName(path,budget);
    if(found===desiredName.toLowerCase())throw new Error('Gemini skill namespace conflict: another local definition declares this name.');
  };
  for(const root of [join(base,'.gemini','skills'),target]){
    canonicalAncestors(root);
    if(!canonicalDirectory(root))continue;
    inspect(join(root,'SKILL.md'));
    const dir=opendirSync(root);
    try{
      if(!canonicalDirectory(root))throw new Error('Gemini skill namespace directory changed.');
      for(let entry=dir.readSync();entry;entry=dir.readSync()){
        if(++entries>MAX_ENTRIES)throw new Error('Gemini skill namespace exceeds inspection entry limit.');
        if(entry.name==='node_modules'||entry.name==='.git'||entry.name==='SKILL.md')continue;
        if(entry.isSymbolicLink())throw new Error('Gemini skill namespace contains a linked discovery slot.');
        if(!entry.isDirectory())continue;
        const child=join(root,entry.name);
        if(!canonicalDirectory(child))throw new Error('Gemini skill namespace discovery directory changed.');
        inspect(join(child,'SKILL.md'));
      }
    }finally{dir.closeSync();}
  }
}
