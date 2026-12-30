import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { approveLspServer, closeLspPool, queryLspServer, registerLspServer } from './lsp.js';

function writeDelayedPullMock(dir:string):string{
  const script=join(dir,'delayed-pull-lsp.mjs');
  writeFileSync(script,`
import { existsSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
let buffer=Buffer.alloc(0),version=0,uri='',v1Request;
const send=message=>{const body=Buffer.from(JSON.stringify(message));process.stdout.write(Buffer.concat([Buffer.from('Content-Length: '+body.length+'\\r\\n\\r\\n'),body]));};
const diagnostic=v=>({kind:'full',items:[{range:{start:{line:0,character:0},end:{line:0,character:1}},severity:1,message:'pull-v'+v}]});
setInterval(()=>{if(v1Request&&existsSync(join(process.cwd(),'release-v1'))){send({jsonrpc:'2.0',id:v1Request,result:diagnostic(1)});v1Request=undefined;}},5).unref();
process.stdin.on('data',chunk=>{buffer=Buffer.concat([buffer,chunk]);while(buffer.length){const end=buffer.indexOf('\\r\\n\\r\\n');if(end<0)return;const match=/Content-Length:\\s*(\\d+)/i.exec(buffer.subarray(0,end).toString('ascii'));if(!match){buffer=buffer.subarray(end+4);continue;}const length=Number(match[1]);if(buffer.length<end+4+length)return;const msg=JSON.parse(buffer.subarray(end+4,end+4+length).toString('utf8'));buffer=buffer.subarray(end+4+length);
 if(msg.method==='initialize'){send({jsonrpc:'2.0',id:msg.id,result:{capabilities:{diagnosticProvider:{}}}});}
 else if(msg.method==='textDocument/didOpen'){uri=msg.params.textDocument.uri;version=msg.params.textDocument.version;}
 else if(msg.method==='textDocument/didChange'){version=msg.params.textDocument.version;}
 else if(msg.method==='textDocument/diagnostic'){if(version===1){v1Request=msg.id;writeFileSync(join(process.cwd(),'v1-requested'),'1');}else{writeFileSync(join(process.cwd(),'v2-requested'),'2');send({jsonrpc:'2.0',id:msg.id,result:diagnostic(version)});}}
 else if(msg.method==='shutdown'){send({jsonrpc:'2.0',id:msg.id,result:null});}
 else if(msg.method==='exit'){setTimeout(()=>process.exit(0),10);}
 }});
`);
  return script;
}

async function waitFor(path:string):Promise<void>{
  const deadline=Date.now()+3000;
  while(!existsSync(path)){if(Date.now()>deadline)throw new Error('LSP test child did not reach its explicit synchronization point.');await new Promise(resolve=>setTimeout(resolve,5));}
}

test('late pull diagnostics for an old buffer cannot replace the current buffer result',async()=>{
  const root=mkdtempSync(join(tmpdir(),'hb-lsp-pull-race-'));
  const home=join(root,'home'),project=join(root,'project');mkdirSync(home);mkdirSync(project);
  const file=join(project,'index.ts'),server=writeDelayedPullMock(root);
  try{
    writeFileSync(file,'export const value = 1;\n');
    const record=registerLspServer({name:'delayed-pull-lsp',command:process.execPath,args:[server],extensions:['.ts'],home});
    approveLspServer('delayed-pull-lsp',record.sha256,home);
    const firstPromise=queryLspServer({serverName:'delayed-pull-lsp',projectPath:project,filePath:'index.ts',operation:'diagnostics',persistent:true,timeoutMs:2500,home});
    await waitFor(join(project,'v1-requested'));
    writeFileSync(file,'export const value = 2;\n');
    const secondPromise=queryLspServer({serverName:'delayed-pull-lsp',projectPath:project,filePath:'index.ts',operation:'diagnostics',persistent:true,timeoutMs:2500,home});
    await waitFor(join(project,'v2-requested'));
    const second=await secondPromise;
    assert.match(JSON.stringify(second.result),/pull-v2/);
    assert.equal(second.diagnosticsFreshness,'pull-current');
    writeFileSync(join(project,'release-v1'),'release');
    const first=await firstPromise;
    assert.deepEqual(first.result,[]);
    assert.equal(first.diagnosticsFreshness,'unavailable');
    const latest=await queryLspServer({serverName:'delayed-pull-lsp',projectPath:project,filePath:'index.ts',operation:'diagnostics',persistent:true,timeoutMs:2500,home});
    assert.match(JSON.stringify(latest.result),/pull-v2/);
    assert.doesNotMatch(JSON.stringify(latest.result),/pull-v1/);
    assert.equal(latest.diagnosticsFreshness,'pull-current');
  }finally{
    await closeLspPool();
    rmSync(root,{recursive:true,force:true});
  }
});
