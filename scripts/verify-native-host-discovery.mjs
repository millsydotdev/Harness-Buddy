/**
 * Explicit opt-in Linux native host discovery operator. Never downloads hosts,
 * runs models, uses account credentials, or records a live skill delivery.
 * Fixtures are authored here and published through the actual HB adapter.
 */
import { createHash, randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, readdirSync, rmSync, closeSync, writeFileSync, readlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath,pathToFileURL } from 'node:url';
import { scanSkills, importSkills, trustSkill } from '../dist/skills.js';
import { importCapability, trustCapability, approveCapabilityActivation, nativeCapabilityTarget, previewCapabilityWiring, wireCapability, restoreWiring } from '../dist/capabilities.js';
import { BUILD_ID } from '../dist/product.js';
import { planAiderRuleLaunch,verifyAiderRuleLaunchPlan } from '../dist/aider_rule.js';

const versions = Object.freeze({codex:'0.158.0',claude:'2.1.358',gemini:'0.62.0',opencode:'1.18.35',pi:'1.0.1',goose:'1.64.0',aider:'0.86.2'});
const digest = value=>createHash('sha256').update(value).digest('hex');
const hashPattern=/^[a-f0-9]{64}$/;
const pathPart=/^[A-Za-z0-9_.@+-]+$/;
const maxOutput=2*1024*1024, deadline=25_000;
const own=(o,k)=>Object.hasOwn(o,k);
function insist(condition,code){if(!condition)throw new Error(code);}
function exactKeys(o,expected){return o && typeof o==='object' && !Array.isArray(o) && JSON.stringify(Object.keys(o).sort())===JSON.stringify([...expected].sort());}
function relSafe(path){return typeof path==='string' && path.split('/').every(p=>pathPart.test(p)&&p!=='.'&&p!=='..');}
function overlaps(a,b){const inside=(parent,child)=>{const rel=relative(parent,child);return rel===''||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep));};return inside(a,b)||inside(b,a);}
function safeDedicatedRoot(root){
  if(typeof root!=='string'||!isAbsolute(root)||resolve(root)!==root||root==='/'||root==='/tmp'||root==='/opt'||root==='/srv'||!/^[A-Za-z0-9_./-]+$/.test(root))return false;
  const system=['/home','/root','/usr','/bin','/lib','/lib64','/etc','/var','/run','/proc','/sys','/dev'];
  const selected=['HOME','USERPROFILE','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_DATA_HOME','XDG_STATE_HOME','CLAUDE_CONFIG_DIR','CODEX_HOME','PI_CODING_AGENT_DIR','GOOSE_PATH_ROOT','HARNESS_BUDDY_HOME','SSH_AUTH_SOCK'].map(k=>process.env[k]).filter(p=>typeof p==='string'&&isAbsolute(p)).map(p=>resolve(p));
  const forbidden=[...system,...selected,process.cwd(),dirname(dirname(fileURLToPath(import.meta.url)))];
  return !forbidden.some(path=>overlaps(root,path));
}
export function parseHostManifest(value){
  insist(exactKeys(value,['schemaVersion','hostRoot','hosts'])&&value.schemaVersion===1&&safeDedicatedRoot(value.hostRoot)&&Array.isArray(value.hosts)&&value.hosts.length>0&&value.hosts.length<=7,'invalid-host-manifest');
  const seen=new Set();
  for(const row of value.hosts){
    insist(exactKeys(row,['harness','version','root','entry','treeSha256','entrySha256'])&&typeof row.harness==='string'&&own(versions,row.harness)&&!seen.has(row.harness)&&row.version===versions[row.harness]&&row.root===join(value.hostRoot,row.harness+'-'+row.version)&&relSafe(row.entry)&&typeof row.treeSha256==='string'&&typeof row.entrySha256==='string'&&hashPattern.test(row.treeSha256)&&hashPattern.test(row.entrySha256),'invalid-or-unreviewed-host-pin');
    seen.add(row.harness);
  }
  return value;
}
function readHostManifest(path){
  insist(realpathSync(path)===path,'noncanonical-manifest-file');
  const initial=lstatSync(path);insist(initial.isFile()&&!initial.isSymbolicLink()&&initial.nlink===1&&initial.size>0&&initial.size<=32*1024&&(initial.mode&0o022)===0,'invalid-manifest-file');
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const before=fstatSync(fd);
    insist(before.isFile()&&before.nlink===1&&before.dev===initial.dev&&before.ino===initial.ino&&before.size===initial.size&&before.mode===initial.mode,'manifest-file-changed');
    const data=Buffer.alloc(before.size);let used=0;
    while(used<data.length){const count=readSync(fd,data,used,data.length-used,used);insist(count>0,'manifest-file-changed');used+=count;}
    const second=fstatSync(fd),current=lstatSync(path);
    insist(readSync(fd,Buffer.alloc(1),0,1,used)===0&&second.size===before.size&&second.mtimeMs===before.mtimeMs&&second.ctimeMs===before.ctimeMs&&current.dev===before.dev&&current.ino===before.ino&&current.nlink===1&&current.size===before.size&&current.mode===before.mode&&current.mtimeMs===before.mtimeMs&&current.ctimeMs===before.ctimeMs&&!current.isSymbolicLink(),'manifest-file-changed');
    return parseHostManifest(json(new TextDecoder('utf-8',{fatal:true}).decode(data)));
  }finally{closeSync(fd);}
}
function checkedFileHash(file,budget){
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const before=fstatSync(fd);
    insist(before.isFile()&&before.nlink===1&&before.size<=512*1024*1024,'unsafe-host-file');
    budget.bytes+=before.size;insist(budget.bytes<=2*1024*1024*1024,'host-tree-too-large');
    const hash=createHash('sha256'),buf=Buffer.alloc(64*1024);let count=0;
    for(;;){const n=readSync(fd,buf,0,buf.length,null);if(!n)break;count+=n;insist(count<=before.size,'host-file-changed');hash.update(buf.subarray(0,n));}
    const after=fstatSync(fd);insist(count===before.size&&before.dev===after.dev&&before.ino===after.ino&&before.size===after.size&&before.mode===after.mode&&before.mtimeMs===after.mtimeMs&&before.ctimeMs===after.ctimeMs,'host-file-changed');
    return {sha256:hash.digest('hex'),size:count,mode:before.mode&0o777};
  }finally{closeSync(fd);}
}
/** Deterministic complete package inventory; no symlinks/hardlinks, special files
 * or ambient PATH resolution. Operator supplies independently verified pins. */
export function hostTreeIdentity(root,entry){
  insist(realpathSync(root)===root&&lstatSync(root).isDirectory()&&relSafe(entry),'noncanonical-host-root');
  const rows=[],budget={bytes:0},entries=new Map();
  function walk(dir){
    for(const name of readdirSync(dir).sort()){
      const file=join(dir,name),rel=relative(root,file).split(sep).join('/');
      insist(relSafe(rel)&&rows.length<50_000,'unsafe-or-oversized-host-tree');
      const stat=lstatSync(file);
      insist(!stat.isSymbolicLink()&&(stat.mode&0o022)===0,'unsafe-host-tree-entry');
      if(stat.isDirectory()){rows.push(['d',rel,stat.mode&0o777]);walk(file);}
      else{const facts=checkedFileHash(file,budget);rows.push(['f',rel,facts.mode,facts.size,facts.sha256]);entries.set(rel,facts);}
    }
  }
  insist((lstatSync(root).mode&0o022)===0,'unsafe-host-tree-root');
  walk(root);const file=entries.get(entry);
  insist(file&&(file.mode&0o111)!==0,'host-entry-not-executable');
  const canonical=rows.sort((a,b)=>a[1]<b[1]?-1:a[1]>b[1]?1:0);
  return{treeSha256:digest(JSON.stringify(canonical)),entrySha256:file.sha256,files:entries.size};
}
function verifyHost(row){const actual=hostTreeIdentity(row.root,row.entry);insist(actual.treeSha256===row.treeSha256&&actual.entrySha256===row.entrySha256,'host-pin-mismatch');return actual;}
function fixtureEnvironment(scratch){
  const home=join(scratch,'home');
  return {HOME:home,USER:'hb-fixture',LOGNAME:'hb-fixture',PATH:'/usr/bin:/bin',XDG_CONFIG_HOME:join(home,'.config'),XDG_CACHE_HOME:join(home,'.cache'),XDG_DATA_HOME:join(home,'.local/share'),XDG_STATE_HOME:join(home,'.local/state'),CODEX_HOME:join(home,'.codex'),PI_CODING_AGENT_DIR:join(home,'.pi/agent'),GOOSE_PATH_ROOT:join(home,'.goose-probe'),GEMINI_CLI_HOME:home,NO_COLOR:'1',TERM:'dumb',CI:'1',DISABLE_TELEMETRY:'1',DISABLE_AUTOUPDATER:'1',OPENCODE_DISABLE_AUTOUPDATE:'true',OPENCODE_DISABLE_LSP_DOWNLOAD:'true',OPENCODE_DISABLE_MODELS_FETCH:'true',OPENCODE_DISABLE_DEFAULT_PLUGINS:'true',HARNESS_BUDDY_HOME:join(scratch,'registry'),HARNESS_BUDDY_EXCLUDED_ROOTS:'',LANG:'C',LC_ALL:'C'};
}
function sandboxArgs(row,scratch,project,args,entry=join(row.root,row.entry)){
  const environment=fixtureEnvironment(scratch);
  const command=['--unshare-all','--die-with-parent','--new-session','--clearenv','--ro-bind','/usr','/usr','--proc','/proc','--dev','/dev','--tmpfs','/tmp','--dir','/etc'];
  for(const dir of ['/bin','/lib','/lib64'])if(existsSync(dir))command.push('--ro-bind',dir,dir);
  if(existsSync('/etc/ld.so.cache'))command.push('--ro-bind','/etc/ld.so.cache','/etc/ld.so.cache');
  // Only the explicit pinned package and disposable scratch are visible.
  // Never bind the operator's home, user configs, repository, or network.
  command.push('--ro-bind',row.root,row.root,'--bind',scratch,scratch,'--ro-bind',join(scratch,'passwd'),'/etc/passwd','--ro-bind',join(scratch,'group'),'/etc/group','--chdir',project);
  for(const [key,value] of Object.entries(environment))command.push('--setenv',key,value);
  return [...command,'--',entry,...args];
}
const childEnv={PATH:'/usr/bin:/bin',LANG:'C',LC_ALL:'C'};
function invoke(row,scratch,project,args,entry){
  const result=spawnSync('/usr/bin/bwrap',sandboxArgs(row,scratch,project,args,entry),{env:childEnv,encoding:'utf8',timeout:deadline,killSignal:'SIGKILL',maxBuffer:maxOutput,stdio:['ignore','pipe','pipe'],shell:false});
  insist(!result.error&&result.signal===null&&typeof result.status==='number','host-command-failed-or-timed-out');
  return {status:result.status,stdout:result.stdout,stderr:result.stderr,stdoutSha256:digest(result.stdout)};
}
function success(row,scratch,project,args,entry){const r=invoke(row,scratch,project,args,entry);insist(r.status===0,'native-command-nonzero');return r;}
function verifySandbox(row,scratch,project){
  insist(process.platform==='linux'&&existsSync('/usr/bin/bwrap'),'qualified-linux-bwrap-unavailable');
  const outer=readlinkSync('/proc/self/ns/net');
  const result=success(row,scratch,project,['/proc/self/ns/net'],'/usr/bin/readlink');
  insist(/^net:\[\d+\]$/.test(result.stdout.trim())&&result.stdout.trim()!==outer,'network-namespace-not-isolated');
  const routes=success(row,scratch,project,['/proc/net/route'],'/usr/bin/cat');
  insist(routes.stdout.trim().split('\n').length===1,'unexpected-ipv4-network-route');
  const devices=success(row,scratch,project,['/proc/net/dev'],'/usr/bin/cat');
  const interfaces=devices.stdout.split('\n').filter(line=>line.includes(':')).map(line=>line.split(':')[0].trim());
  insist(interfaces.length===1&&interfaces[0]==='lo','unexpected-native-network-interface');
}
function versionMatches(output,expected){
  return output.trim().split('\n').length===1&&output.trim().match(/(?:^|\s)v?(\d+\.\d+\.\d+)(?=\s|$)/)?.[1]===expected;
}
function createFixtureRoot(){
  const root=realpathSync(mkdtempSync('/tmp/hb-native-host-'));
  // bwrap destinations assume a direct private /tmp child, not an ambient
  // alternate mount, profile or local project.
  insist(dirname(root)==='/tmp','unsupported-private-work-root');
  for(const dir of ['home','project','registry','source'])mkdirSync(join(root,dir),{mode:0o700});
  writeFileSync(join(root,'passwd'),'hb-fixture:x:'+process.getuid()+':'+process.getgid()+':Fixture:'+join(root,'home')+':/bin/false\n',{mode:0o600});
  writeFileSync(join(root,'group'),'hb-fixture:x:'+process.getgid()+':\n',{mode:0o600});
  return root;
}
function json(text){try{return JSON.parse(text);}catch{throw new Error('native-output-not-expected-json');}}
function exactNamed(rows,name,path,kind){
  insist(Array.isArray(rows),'native-discovery-unexpected-list');
  const candidates=rows.filter(r=>r&&r.name===name);
  if(!candidates.length)return false;
  insist(candidates.length===1&&candidates[0].path===path&&(!kind||candidates[0].kind===kind),'wrong-or-ambiguous-native-owner');
  return true;
}
function parseNativeDiscoveryRows(harness,output,name,path,resource='skill'){
  if(harness==='gemini'){
    const rows=[...output.matchAll(/^([^\n]+) \[(Enabled|Disabled)\](?: \[Built-in\])?\r?\n  Description: [^\n]*\r?\n  Location:    ([^\r\n]+)$/gm)].map(m=>({name:m[1],path:m[3],kind:m[2]}));
    insist(rows.length>0||/No skills discovered\./.test(output),'native-discovery-unexpected-format');
    return exactNamed(rows,name,path,'Enabled');
  }
  if(harness==='opencode'){
    const data=json(output);insist(Array.isArray(data),'native-discovery-unexpected-list');
    return exactNamed(data.map(r=>({name:r.name,path:r.location})),name,path);
  }
  if(harness==='goose'&&resource==='recipe'){
    const data=json(output);insist(Array.isArray(data),'native-discovery-unexpected-list');
    const matches=data.filter(r=>r?.name===name);
    if(matches.length)insist(matches.every(r=>r.title===name&&r.description==='Authored inert marker'),'native-recipe-metadata-mismatch');
    return exactNamed(data.map(r=>({name:r.name,path:r.path,kind:String(r.source).toLowerCase()})),name,path,'local');
  }
  if(harness==='goose'){
    const rows=output.split('\n').filter(l=>l.includes(' | ')).map(l=>l.split(' | ').map(x=>x.trim()));
    insist(rows.some(r=>r[0]==='Name'&&r[4]==='Location'),'native-discovery-unexpected-format');
    return exactNamed(rows.slice(1).map(r=>({name:r[0],path:r[4]})),name,path);
  }
  const data=json(output);
  if(harness==='pi'){
    insist(data.type==='response'&&data.command==='get_commands'&&data.success===true&&Array.isArray(data.data?.commands),'native-rpc-unexpected-response');
    return exactNamed(data.data.commands.map(r=>({name:r.name,path:r.sourceInfo?.path,kind:r.source})),resource==='prompt'?name:'skill:'+name,path,resource==='prompt'?'prompt':'skill');
  }
  if(harness==='codex'){
    insist(Array.isArray(data.data)&&data.data.length===1&&Array.isArray(data.data[0].skills),'native-rpc-unexpected-response');
    return exactNamed(data.data[0].skills.map(r=>({name:r.name,path:r.path,kind:r.enabled===true?'enabled':'disabled'})),name,path,'enabled');
  }
  throw new Error('unsupported-native-discovery-route');
}
export function parseNativeDiscovery(harness,output,name,path,resource='skill'){
  const observed=parseNativeDiscoveryRows(harness,output,name,path,resource);
  // A malformed/changed line containing the unique marker is not evidence
  // of absence. Never sign off a rollback through an unrecognized row.
  insist(observed||!output.includes(name),'unparsed-native-fixture-marker');
  return observed;
}
function rpcDiscovery(row,scratch,project){
  return new Promise((resolvePromise,reject)=>{
    const codex=row.harness==='codex';
    const args=codex?['app-server','--stdio']:['--mode','rpc','--no-session','--no-extensions'];
    const child=spawn('/usr/bin/bwrap',sandboxArgs(row,scratch,project,args),{env:childEnv,stdio:['pipe','pipe','pipe'],shell:false});
    let output='',stderrBytes=0,bytes=0,result=null,done=false,state=codex?'initialize':'response';
    const finish=(error)=>{if(done)return;done=true;clearTimeout(timer);child.kill('SIGKILL');error?reject(error):resolvePromise(result);};
    const timer=setTimeout(()=>finish(new Error('native-rpc-timeout')),deadline);
    const send=(v)=>child.stdin.write(JSON.stringify(v)+'\n');
    child.once('error',()=>finish(new Error('native-rpc-start-failed')));
    child.stdin.on('error',()=>finish(new Error('native-rpc-stdin-failed')));
    child.stderr.on('data',chunk=>{stderrBytes+=chunk.length;if(stderrBytes>maxOutput)finish(new Error('native-rpc-output-limit'));});
    child.stdout.setEncoding('utf8').on('data',chunk=>{
      bytes+=Buffer.byteLength(chunk);if(bytes>maxOutput)return finish(new Error('native-rpc-output-limit'));output+=chunk;
      for(let pos;(pos=output.indexOf('\n'))!==-1;){
        const line=output.slice(0,pos);output=output.slice(pos+1);if(!line.trim())continue;
        let msg;try{msg=json(line);}catch(e){return finish(e);}
        if(msg.method&&msg.id!==undefined)return finish(new Error('unexpected-native-rpc-server-request'));
        if(codex&&state==='initialize'&&msg.id===1){
          if(!msg.result||msg.error)return finish(new Error('native-rpc-initialize-failed'));
          state='response';send({method:'initialized'});send({id:2,method:'skills/list',params:{cwds:[project],forceReload:true}});
        }else if(codex&&state==='response'&&msg.id===2){
          if(!msg.result||msg.error)return finish(new Error('native-rpc-discovery-failed'));
          result=JSON.stringify(msg.result);state='complete';child.stdin.end();
        }else if(!codex&&msg.type==='response'&&msg.command==='get_commands'){
          if(msg.success!==true)return finish(new Error('native-rpc-discovery-failed'));
          result=JSON.stringify(msg);state='complete';child.stdin.end();
        }
      }
    });
    child.once('close',(code,signal)=>{if(code===0&&!signal&&state==='complete'&&result!==null)finish();else finish(new Error('native-rpc-not-cleanly-closed'));});
    if(codex)send({id:1,method:'initialize',params:{clientInfo:{name:'hb-native-discovery',title:'HB native discovery',version:'1.0.0'},capabilities:{experimentalApi:true}}});
    else send({type:'get_commands'});
  });
}
async function discover(row,scratch,project,resource){
  if(row.harness==='codex'||row.harness==='pi')return rpcDiscovery(row,scratch,project);
  if(row.harness==='gemini')return success(row,scratch,project,['skills','list']).stdout;
  if(row.harness==='opencode')return success(row,scratch,project,['debug','skill']).stdout;
  if(row.harness==='goose')return success(row,scratch,project,resource==='recipe'?['recipe','list','--format','json']:['skills','list']).stdout;
  throw new Error('unsupported-native-discovery-route');
}
async function publicationProbe(row,scratch,kind,name,raw,extension,resource,scope='project',expected=raw){
  const project=join(scratch,'project'),home=join(scratch,'home'),library=join(scratch,'registry');
  const base=scope==='project'?project:home;
  const source=join(scratch,'source',name);mkdirSync(source);
  const template=join(source,kind==='skill'?'SKILL.md':'definition'+extension);writeFileSync(template,raw,{mode:0o600});
  const imported=kind==='skill'?importSkills(scanSkills(dirname(source),[{path:source,harness:'authored-native-probe'}]),library).skills.find(item=>item.name===name):importCapability(kind,source,{home:library,name});
  insist(imported&&imported.name===name,'authored-fixture-import-failed');
  const target=nativeCapabilityTarget(kind,row.harness,base,scope);
  insist(target&&target.startsWith(scratch+sep),'fixture-target-escaped');
  const plan=previewCapabilityWiring(imported.id,row.harness,base,library,scope);
  insist(plan.health.ok&&plan.destinations.length===1,'fixture-preview-failed');
  const path=join(target,plan.destinations[0].path);
  insist(path.startsWith(scratch+sep)&&!existsSync(path),'fixture-destination-not-clean');
  const before=await discover(row,scratch,project,resource);
  insist(!parseNativeDiscovery(row.harness,before,name,path,resource),'unexpected-native-fixture-before-write');
  if(kind==='skill')trustSkill(imported.id,library);
  else {trustCapability(imported.id,library);approveCapabilityActivation(imported.id,library,row.harness);}
  const receipt=wireCapability(imported.id,row.harness,base,library,scope);
  try{
    insist(receipt.health.ok&&readFileSync(path,'utf8')===expected,'fixture-native-publication-mismatch');
    const present=await discover(row,scratch,project,resource);
    insist(parseNativeDiscovery(row.harness,present,name,path,resource),'fixture-not-native-discovered');
    let validation='not-observed';
    if(resource==='recipe'){
      const valid=success(row,scratch,project,['recipe','validate',path]);
      insist(valid.stdout.includes('recipe file is valid'),'unexpected-native-recipe-validation');
      const negative=join(scratch,'invalid-recipe.yaml');
      writeFileSync(negative,'title: invalid\ndescription: invalid\nprompt: "{{undeclared}}"\n',{mode:0o600});
      const invalid=invoke(row,scratch,project,['recipe','validate',negative]);
      insist(invalid.status!==0,'native-validator-admitted-invalid-recipe');
      validation='native-valid-and-invalid-observed';
    }
    restoreWiring(receipt.transaction,library,base);
    insist(!existsSync(path),'fixture-rollback-left-owned-file');
    const after=await discover(row,scratch,project,resource);
    insist(!parseNativeDiscovery(row.harness,after,name,path,resource),'fixture-still-native-discovered-after-rollback');
    return {resource,scope,discovery:'native-exact-owner-observed',validation,rollback:'native-absence-observed',packageSha256:imported.sha256,fixtureSha256:digest(raw),renderedFixtureSha256:digest(expected),outputSha256:[digest(before),digest(present),digest(after)],execution:'not-observed'};
  }catch(error){if(existsSync(path))restoreWiring(receipt.transaction,library,base);throw error;}
}

function aiderRuleQualification(row,scratch,project,name){
  const library=join(scratch,'registry'),source=join(scratch,'source',name),marker='HB_AUTHORED_CONVENTIONS_'+name;
  mkdirSync(source);const raw='# Authored conventions\n\n'+marker+'\n';
  writeFileSync(join(source,'CONVENTIONS.md'),raw,{mode:0o600});
  const imported=importCapability('rule',source,{home:library,name});
  trustCapability(imported.id,library);approveCapabilityActivation(imported.id,library,'aider');
  const plan=planAiderRuleLaunch(imported.id,project,library);
  const verified=verifyAiderRuleLaunchPlan(imported.id,project,plan.planId,library);
  insist(verified.argv.length===2&&verified.argv[0]==='--read'&&verified.argv[1].startsWith(library+sep)&&readFileSync(verified.argv[1],'utf8')===raw,'aider-rule-plan-owner-mismatch');
  // Aider 0.86.2 builds and prints its messages under --show-prompts,
  // then exits before the model run. The isolated fixture has no credentials.
  const args=['--no-git','--no-check-update','--no-analytics','--model','gpt-4o','--show-prompts'];
  const before=success(row,scratch,project,args);insist(!before.stdout.includes(marker),'unexpected-aider-rule-before-read');
  const present=success(row,scratch,project,[...args,...verified.argv]);
  insist(present.stdout.split(/\r?\n/).filter(line=>line==='USER '+marker).length===1,'aider-read-only-context-marker-not-observed');
  const after=success(row,scratch,project,args);insist(!after.stdout.includes(marker),'aider-rule-persists-without-read');
  return{resource:'rule',validation:'native-read-only-context-assembly-observed',packageSha256:imported.sha256,fixtureSha256:digest(raw),outputSha256:[before.stdoutSha256,present.stdoutSha256,after.stdoutSha256],modelDelivery:'not-observed',execution:'not-observed'};
}
function claudePluginValidation(row,scratch,project,name){
  const plugin=join(scratch,'plugin');mkdirSync(join(plugin,'.claude-plugin'),{recursive:true});mkdirSync(join(plugin,'workflows'));
  const manifest=join(plugin,'.claude-plugin/plugin.json');
  const script="export const meta = {name: 'authored-marker', description: 'Authored inert workflow'};\nreturn 'HB_AUTHORED_MARKER';\n";
  const valid=JSON.stringify({name,version:'1.0.0',description:'Authored inert plugin',workflows:['./workflows/']});
  writeFileSync(manifest,valid,{mode:0o600});writeFileSync(join(plugin,'workflows/authored-marker.js'),script,{mode:0o600});
  const good=success(row,scratch,project,['plugin','validate',plugin,'--strict']);
  writeFileSync(manifest,'{"name":',{mode:0o600});
  const bad=invoke(row,scratch,project,['plugin','validate',plugin,'--strict']);
  insist(bad.status!==0,'native-plugin-validator-admitted-malformed-json');
  rmSync(plugin,{recursive:true});
  return {resource:'plugin-workflow-manifest',validation:'native-valid-and-invalid-observed',fixtureSha256:digest(valid+'\0'+script),outputSha256:[good.stdoutSha256,bad.stdoutSha256],discovery:'not-observed',execution:'not-observed'};
}
function claudeMcpQualification(row,scratch,project,name){
  const home=join(scratch,'home'),library=join(scratch,'registry'),server=join(scratch,'authored-mcp.mjs'),trace=join(scratch,'mcp-methods'),source=join(scratch,'source',name);
  // An authored local fixture, not a third-party MCP server. Only records
  // allowlisted method names, no prompt content or request arguments.
  const body=[
    "import { createInterface } from 'node:readline';",
    "import { appendFileSync } from 'node:fs';",
    "const trace="+JSON.stringify(trace)+";",
    "let count=0;for await (const line of createInterface({input:process.stdin,crlfDelay:Infinity})) {if(++count>64||line.length>32768)process.exit(4);",
    "let q;try{q=JSON.parse(line)}catch{process.exit(2)};",
    "if(!['initialize','notifications/initialized','ping','tools/list','resources/list','prompts/list'].includes(q.method)){appendFileSync(trace,'unexpected\\n');process.exit(3)};",
    "appendFileSync(trace,q.method+'\\n');if(q.id===undefined)continue;",
    "let result={};if(q.method==='initialize')result={protocolVersion:['2024-11-05','2025-03-26','2025-06-18'].includes(q.params?.protocolVersion)?q.params.protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'hb-authored-native-mcp',version:'1.0.0'}};",
    "if(q.method==='tools/list')result={tools:[{name:'hb_authored_fixture',description:'Inert discovery marker, not to be called',inputSchema:{type:'object',properties:{}}}]};",
    "if(q.method==='resources/list')result={resources:[]};if(q.method==='prompts/list')result={prompts:[]};",
    "console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result}));",
    "}"
  ].join('\n');
  insist(existsSync('/usr/bin/node'),'qualified-system-node-unavailable');
  writeFileSync(server,body,{mode:0o600});mkdirSync(source);
  const marker=JSON.stringify({mcpServers:{[name]:{command:'/usr/bin/node',args:[server]}}});
  writeFileSync(join(source,'mcp.json'),marker,{mode:0o600});
  const imported=importCapability('mcp',source,{home:library,name});
  const before=success(row,scratch,project,['mcp','list']);
  insist(!before.stdout.includes(name)&&!existsSync(trace),'unexpected-mcp-fixture-before-write');
  const plan=previewCapabilityWiring(imported.id,'claude',home,library);
  insist(plan.health.ok&&plan.destinations.length===1,'mcp-fixture-preview-failed');
  trustCapability(imported.id,library);approveCapabilityActivation(imported.id,library,'claude');
  const receipt=wireCapability(imported.id,'claude',home,library);
  try{
    const live=success(row,scratch,project,['mcp','list']);
    const methods=existsSync(trace)?readFileSync(trace,'utf8').trim().split('\n'):[];
    insist(methods.includes('initialize')&&!methods.includes('unexpected'),'native-client-handshake-not-observed');
    insist(live.stdout.split('\n').some(line=>line.startsWith(name+':')&&/✓ Connected\s*$/.test(line)),'native-client-connected-status-not-observed');
    restoreWiring(receipt.transaction,library,home);
    const after=success(row,scratch,project,['mcp','list']);
    insist(!after.stdout.includes(name)&&readFileSync(trace,'utf8').trim().split('\n').join(',')===methods.join(','),'native-client-rollback-not-observed');
    return{resource:'authored-local-stdio-mcp',nativeHandshake:'initialize-observed',nativeToolDiscovery:methods.includes('tools/list')?'observed':'not-observed',nativeClientStatus:'connected-observed',rollback:'native-absence-observed',packageSha256:imported.sha256,fixtureSha256:digest(body),outputSha256:[before.stdoutSha256,live.stdoutSha256,after.stdoutSha256],execution:'not-observed',harnessBuddyRuntimeDelivery:'not-observed'};
  }catch(error){try{restoreWiring(receipt.transaction,library,home);}catch{}throw error;}
}

async function runHost(row){
  insist(process.platform==='linux','qualified-linux-bwrap-unavailable');
  const qualified=verifyHost(row),scratch=createFixtureRoot(),project=join(scratch,'project');
  const prefix='hb-native-'+randomBytes(6).toString('hex');
  const originalEnvironment={...process.env},originalCwd=process.cwd();
  try{
    insist(!overlaps(row.root,scratch),'host-package-overlaps-fixture');
    // HB's own scanSkills reads local dataHome exclusions even when given
    // exact source overrides. Never let the qualification touch the live
    // library, user policy/exclusions or current project through defaults.
    for(const key of Object.keys(process.env))delete process.env[key];
    Object.assign(process.env,fixtureEnvironment(scratch));
    process.chdir(project);
    verifySandbox(row,scratch,project);
    const actual=success(row,scratch,project,['--version']);
    insist(versionMatches(actual.stdout,row.version),'native-version-mismatch');
    const receipts=[];
    async function probe(label,work){try{receipts.push({...await work(),status:'passed-scoped-probe'});}catch(error){receipts.push({resource:label,status:'held',detail:publicError(error),execution:'not-observed'});}}
    if(row.harness!=='claude'&&row.harness!=='aider'){
      await probe('skill',()=>publicationProbe(row,scratch,'skill',prefix+'-skill','---\nname: '+prefix+'-skill\ndescription: Authored native discovery marker.\n---\nReturn an inert marker only.\n','.md','skill'));
    }
    if(row.harness==='aider')await probe('rule',()=>aiderRuleQualification(row,scratch,project,prefix+'-rule'));
    if(row.harness==='pi')await probe('prompt',()=>publicationProbe(row,scratch,'prompt-command',prefix+'-prompt','---\ndescription: Authored inert prompt.\n---\nReturn an inert marker only.\n','.md','prompt','project','---\n{"description":"Authored inert prompt."}\n---\nReturn an inert marker only.\n'));
    if(row.harness==='goose')await probe('recipe',()=>publicationProbe(row,scratch,'workflow',prefix+'-recipe','version: 1.0.0\ntitle: '+prefix+'-recipe\ndescription: Authored inert marker\nprompt: Return the authored marker.\n','.yaml','recipe','project'));
    // Claude workflow selection, plugin execution, rule consumption, HB
    // runtime delivery through a client, and model-driven execution remain unobserved.
    if(row.harness==='claude'){
      await probe('plugin-workflow-manifest',()=>claudePluginValidation(row,scratch,project,prefix+'-plugin'));
      await probe('authored-local-stdio-mcp',()=>claudeMcpQualification(row,scratch,project,prefix+'-mcp'));
      receipts.push({resource:'workflow',status:'not-qualified',detail:'native-no-model-workflow-discovery-not-qualified',execution:'not-observed'});
    }
    verifyHost(row);
    return {harness:row.harness,version:row.version,entrySha256:qualified.entrySha256,treeSha256:qualified.treeSha256,networkNamespace:'isolated-observed',receipts,liveSkillDelivery:false,modelExecution:'not-requested-or-observed'};
  }finally{
    process.chdir(originalCwd);
    for(const key of Object.keys(process.env))delete process.env[key];
    Object.assign(process.env,originalEnvironment);
    rmSync(scratch,{recursive:true,force:true});
  }
}
function publicError(error){const message=error instanceof Error?error.message:'';return /^[a-z][a-z0-9-]{2,100}$/.test(message)?message:'native-probe-failed-with-redacted-detail';}
export function summarizeNativeHostResults(results){
  const counts={hosts:results.length,hostsHeld:0,scopedProbePasses:0,attemptedProbeHolds:0,routesNotQualified:0};
  for(const host of results){
    if(host.status==='held'||!Array.isArray(host.receipts)||!host.receipts.length){counts.hostsHeld++;continue;}
    for(const receipt of host.receipts){
      if(receipt.status==='passed-scoped-probe')counts.scopedProbePasses++;
      else if(receipt.status==='not-qualified')counts.routesNotQualified++;
      else counts.attemptedProbeHolds++;
    }
  }
  const outcome=counts.hostsHeld||counts.attemptedProbeHolds||!counts.scopedProbePasses?'held':counts.routesNotQualified?'partial-known-unqualified':'scoped-probes-passed';
  return {...counts,outcome,productionReadinessNotAssessed:true};
}
let qualificationActive=false;
export async function runNativeHostDiscovery(rows){
  insist(!qualificationActive,'native-qualification-already-active');
  const manifest=parseHostManifest(rows);
  insist(process.platform==='linux','qualified-linux-bwrap-unavailable');
  insist(realpathSync(manifest.hostRoot)===manifest.hostRoot&&lstatSync(manifest.hostRoot).isDirectory()&&(lstatSync(manifest.hostRoot).mode&0o022)===0,'noncanonical-dedicated-host-root');
  rows=manifest.hosts;
  qualificationActive=true;
  try{
    const results=[];
    for(const row of rows){try{results.push(await runHost(row));}catch(error){results.push({harness:row.harness,version:row.version,status:'held',detail:publicError(error),liveSkillDelivery:false,modelExecution:'not-requested-or-observed'});}}
    return{schemaVersion:1,buildId:BUILD_ID,hostResults:results,qualificationSummary:summarizeNativeHostResults(results),noModelRequested:true,userHomeAndCredentialEnvNotMounted:true,liveVerificationRecordsWritten:false,otherNativeRoutes:'unobserved'};
  }finally{qualificationActive=false;}
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  try{
    insist(process.argv.length===4&&process.argv[2]==='--manifest','usage-native-host-verification-manifest-required');
    const file=resolve(process.argv[3]);
    const report=await runNativeHostDiscovery(readHostManifest(file));console.log(JSON.stringify(report,null,2));
    if(report.qualificationSummary.outcome!=='scoped-probes-passed')process.exitCode=1;
  }catch(error){console.error(publicError(error));process.exitCode=1;}
}
