import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync, type BigIntStats } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseDocument } from 'yaml';
import { parseJsoncObject } from './native_config.js';

// Bounded ordinary filesystem inventory for the two explicitly supported
// inventory-only location profiles. This is not a native discovery adapter:
// no link following, host/process invocation, effective MCP settings,
// permissions, activation or workflow execution. Qwen Code's documented
// four candidate roots remain unchanged; Kiro CLI shared Agent Skills paths
// are version-conditional (3.7.1+), not a detected installed version.
const MAX_HEADER=16*1024,MAX_MANIFEST=512*1024,MAX_SETTINGS=1024*1024;
const MAX_ENTRIES=1024,MAX_HEADER_TOTAL=4*1024*1024;
export type OrdinaryInventoryLaunch={node:string;entryPoint:string;env:{HARNESS_BUDDY_HOME:string}};
type Identity={path:string;stat:BigIntStats};
type Chain=Identity[];
type CandidateRoot={path:string;owner:Chain};
type DirectoryWitness={path:string;parent:Chain;owner:Chain|undefined};
const absent=(error:unknown)=>(error as NodeJS.ErrnoException).code==='ENOENT';
const samePhysical=(a:BigIntStats,b:BigIntStats)=>a.ino!==0n&&a.dev===b.dev&&a.ino===b.ino&&a.birthtimeNs===b.birthtimeNs&&a.mode===b.mode;
const sameFile=(a:BigIntStats,b:BigIntStats)=>samePhysical(a,b)&&a.isFile()&&b.isFile()&&a.nlink===1n&&b.nlink===1n&&a.size===b.size&&a.ctimeNs===b.ctimeNs&&a.mtimeNs===b.mtimeNs;
function canonicalChain(path:string,admitted:Chain=[]):Chain|undefined{
  if(!isAbsolute(path)||resolve(path)!==path)throw new Error('Unqualified Ordinary inventory root.');
  const names:string[]=[];
  for(let dir=path;;dir=dirname(dir)){names.unshift(dir);if(dir===dirname(dir))break;}
  // The admitted root must be the actual prefix of the requested path.
  // Check each prior ancestor before ever looking at its descendant. A
  // possibly replaced parent cannot grant authority to a successor tree.
  if(admitted.length>names.length||admitted.some((row,i)=>row.path!==names[i]))throw new Error('Ordinary inventory scope changed.');
  const result:Chain=[];
  for(const [index,name] of names.entries()){
    let stat:BigIntStats;
    try{stat=lstatSync(name,{bigint:true});}catch(error){if(absent(error)&&index>=admitted.length)return undefined;throw error;}
    // Walk top-down before exploring a child. Junctions and symlinks are
    // refused, including any selected root ancestor.
    if(!stat.isDirectory()||stat.isSymbolicLink()||stat.ino===0n)throw new Error('Unqualified Ordinary inventory directory.');
    if(index<admitted.length&&!samePhysical(stat,admitted[index]!.stat))throw new Error('Ordinary inventory owner changed.');
    if(realpathSync(name)!==name)throw new Error('Unqualified Ordinary inventory directory.');
    const named=lstatSync(name,{bigint:true});
    if(!named.isDirectory()||named.isSymbolicLink()||!samePhysical(stat,named))throw new Error('Ordinary inventory owner changed.');
    result.push({path:name,stat:named});
  }
  return result;
}
function currentChain(chain:Chain):boolean{
  try{return Boolean(chain.length&&canonicalChain(chain.at(-1)!.path,chain));}catch{return false;}
}
function directoryCurrent(witness:DirectoryWitness):boolean{
  try{
    return witness.owner?currentChain(witness.owner):
      currentChain(witness.parent)&&canonicalChain(witness.path,witness.parent)===undefined&&currentChain(witness.parent);
  }catch{return false;}
}
// Path-based identity verification is best-effort, not openat/CAS against
// arbitrary noncooperating renames. Retain the exact admitted parent chain,
// check it before and after the bounded fd read, never recapture its owner.
function readOrdinary<T>(path:string,chain:Chain,maximum:number,consume:(fd:number,size:number)=>T):T|undefined{
  if(chain.at(-1)?.path!==dirname(path)||!currentChain(chain))throw new Error('Ordinary inventory owner changed.');
  let named:BigIntStats;
  try{named=lstatSync(path,{bigint:true});}catch(error){if(absent(error)&&currentChain(chain))return undefined;throw error;}
  if(!named.isFile()||named.isSymbolicLink()||named.nlink!==1n||named.ino===0n||named.size>BigInt(maximum)||realpathSync(path)!==path)throw new Error('Unqualified Ordinary inventory file.');
  if(!currentChain(chain))throw new Error('Ordinary inventory owner changed.');
  const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try{
    if(!currentChain(chain)||!sameFile(named,fstatSync(fd,{bigint:true})))throw new Error('Ordinary inventory owner changed.');
    const value=consume(fd,Number(named.size));
    if(!currentChain(chain)||!sameFile(named,fstatSync(fd,{bigint:true}))||!sameFile(named,lstatSync(path,{bigint:true}))||realpathSync(path)!==path)throw new Error('Ordinary inventory owner changed.');
    return value;
  }finally{closeSync(fd);}
}
function skillHeader(path:string,owner:Chain,budget:{bytes:number}):boolean{
  return readOrdinary(path,owner,MAX_MANIFEST,(fd,size)=>{
    const buffer=Buffer.alloc(Math.min(size,MAX_HEADER));let offset=0;
    while(offset<buffer.length){
      const n=readSync(fd,buffer,offset,Math.min(256,buffer.length-offset),offset);
      if(!n)break;
      offset+=n;budget.bytes+=n;if(budget.bytes>MAX_HEADER_TOTAL)throw new Error('Ordinary inventory header limit.');
      const prefix=buffer.subarray(0,offset).toString('latin1');
      const first=/^(?:\xef\xbb\xbf)?---[ \t]*\r?\n/.exec(prefix);
      if(prefix.includes('\n')&&!first)return false;
      if(!first)continue;
      const end=/\r?\n---[ \t]*(?:\r?\n|$)/.exec(prefix.slice(first[0].length));
      if(!end||!(end[0].endsWith('\n')||offset===size))continue;
      const raw=buffer.subarray(first[0].length,first[0].length+end.index);
      // Decode only the bounded frontmatter, never return its values or body.
      const text=new TextDecoder('utf-8',{fatal:true}).decode(raw);
      const doc=parseDocument(text,{strict:true,uniqueKeys:true});
      if(doc.errors.length||doc.warnings.length)return false;
      const data=doc.toJS({maxAliasCount:0}) as Record<string,unknown>|null;
      return Boolean(data&&typeof data.name==='string'&&/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(data.name)&&data.name.length<=64&&typeof data.description==='string'&&data.description.trim()&&data.description.length<=1024);
    }
    return false;
  })??false;
}
function skillCandidates(roots:CandidateRoot[]):boolean|null{
  const budget={bytes:0},observedOwners:Chain[]=[];let entries=0,found=false;
  try{
    for(const {path:root,owner:chain} of roots){
      if(!currentChain(chain))throw new Error('Ordinary skill candidate root changed.');
      const dir=opendirSync(root);
      try{
        if(!currentChain(chain))throw new Error('Ordinary skill candidate root changed.');
        // The conservative ordinary direct directory candidate is sufficient
        // for inventory; recursive or linked native discovery remains unknown.
        for(let row=dir.readSync();row;row=dir.readSync()){
          if(++entries>MAX_ENTRIES)throw new Error('Ordinary inventory entry limit.');
          if(row.isSymbolicLink())throw new Error('Linked Ordinary skill candidate.');
          if(!row.isDirectory())continue;
          const child=join(root,row.name);
          const childOwner=canonicalChain(child,chain);
          if(!childOwner||!currentChain(chain)||!currentChain(childOwner))throw new Error('Ordinary skill candidate changed.');
          if(skillHeader(join(child,'SKILL.md'),childOwner,budget)){
            found=true;observedOwners.push(childOwner);
          }
        }
        if(!currentChain(chain))throw new Error('Ordinary skill candidate root changed.');
      }finally{dir.closeSync();}
    }
    if(!observedOwners.every(currentChain)||!roots.every(root=>currentChain(root.owner)))throw new Error('Ordinary skill candidate owner retired.');
    return found;
  }catch{return null;}
}
function declaration(path:string,owner:Chain,launch:OrdinaryInventoryLaunch):boolean|undefined{
  return readOrdinary(path,owner,MAX_SETTINGS,(fd,size)=>{
    const bytes=Buffer.alloc(size);let offset=0;
    while(offset<size){const n=readSync(fd,bytes,offset,size-offset,offset);if(!n)throw new Error('Ordinary settings truncated.');offset+=n;}
    if(readSync(fd,Buffer.alloc(1),0,1,offset)!==0)throw new Error('Ordinary settings grew.');
    const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    JSON.parse(text); // Ordinary settings candidate must be unambiguous strict JSON.
    const data=parseJsoncObject(text,'Ordinary settings');
    if(!Object.hasOwn(data,'mcpServers'))return false;
    const servers=data.mcpServers;
    if(!servers||typeof servers!=='object'||Array.isArray(servers))throw new Error('Unqualified ordinary MCP mapping.');
    if(!Object.hasOwn(servers,'harness-buddy'))return false;
    const raw=(servers as Record<string,unknown>)['harness-buddy'];
    if(!raw||typeof raw!=='object'||Array.isArray(raw))return false;
    const own=raw as Record<string,unknown>;
    // A named declaration, not merged settings, arbitrary server identity,
    // live support or permission. Refuse nontrivial extra authority fields.
    const keys=Object.keys(own);
    if(keys.some(key=>!['command','args','env'].includes(key))||keys.length!==3)return false;
    const args=own.args,env=own.env;
    return own.command===launch.node&&Array.isArray(args)&&args.length===3&&args[0]===launch.entryPoint&&args[1]==='mcp'&&args[2]==='serve'&&
      Boolean(env&&typeof env==='object'&&!Array.isArray(env)&&Object.keys(env).length===1&&Object.hasOwn(env,'HARNESS_BUDDY_HOME')&&(env as Record<string,unknown>).HARNESS_BUDDY_HOME===launch.env.HARNESS_BUDDY_HOME);
  });
}
export function ordinaryHarnessInventory(host:'qwen'|'kiro',home:string,project:string|null,launch?:OrdinaryInventoryLaunch):{configurationRootPresent:boolean;skillCandidate:boolean|null;mcpDeclarationCandidate:boolean|null}{
  const bases=[...new Set(project===null?[home]:[home,project])];
  const refused={configurationRootPresent:false,skillCandidate:null,mcpDeclarationCandidate:null};
  if(host!=='qwen'&&host!=='kiro')return refused;
  let configurationRootPresent=false;
  const selected:Chain[]=[],directories:DirectoryWitness[]=[],skillRoots:CandidateRoot[]=[],settings:CandidateRoot[]=[];
  const admit=(path:string,parent:Chain):Chain|undefined=>{
    if(!currentChain(parent))throw new Error('Ordinary inventory scope changed.');
    const owner=canonicalChain(path,parent);
    if(!currentChain(parent)||owner&&!currentChain(owner))throw new Error('Ordinary inventory scope changed.');
    directories.push({path,parent,owner});
    return owner;
  };
  try{
    for(const base of bases){
      const baseOwner=canonicalChain(base);
      if(!baseOwner||!currentChain(baseOwner))throw new Error('Unqualified selected selected inventory scope.');
      selected.push(baseOwner);
      // Qualify each candidate under the same admitted physical base. Do not
      // recapture a replaced host root, settings root or selected project.
      const hostRoot=join(base,host==='qwen'?'.qwen':'.kiro'),hostOwner=admit(hostRoot,baseOwner);
      if(hostOwner){
        configurationRootPresent=true;
        const path=join(hostRoot,'skills'),owner=admit(path,hostOwner);
        if(owner)skillRoots.push({path,owner});
        if(host==='qwen')settings.push({path:join(hostRoot,'settings.json'),owner:hostOwner});
        else{
          const settingsRoot=join(hostRoot,'settings'),settingsOwner=admit(settingsRoot,hostOwner);
          if(settingsOwner)settings.push({path:join(settingsRoot,'mcp.json'),owner:settingsOwner});
        }
      }
      const path=join(base,'.agents','skills'),owner=admit(path,baseOwner);
      if(owner)skillRoots.push({path,owner});
    }
    if(!selected.every(currentChain)||!directories.every(directoryCurrent))return refused;
  }catch{return refused;}
  const skillCandidate=skillCandidates(skillRoots);
  let mcpDeclarationCandidate:boolean|null=null;
  if(launch){
    try{
      const values=settings.map(({path,owner})=>declaration(path,owner,launch));
      // Presence in the selected scope, not an effective merge/precedence.
      mcpDeclarationCandidate=values.some(value=>value===true);
    }catch{/* no raw setting/error or other server data returned */}
  }
  if(!selected.every(currentChain)||!directories.every(directoryCurrent))return refused;
  return {configurationRootPresent,skillCandidate,mcpDeclarationCandidate};
}
