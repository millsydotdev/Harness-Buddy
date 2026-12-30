import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { approveLspServer, closeLspPool, queryLspServer, registerLspServer } from './lsp.js';

function writeVersionedMock(dir:string):string{
  const script=join(dir,'versioned-lsp.mjs');
  writeFileSync(script,`
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
let buffer=Buffer.alloc(0), version=0;
const send=(message)=>{const body=Buffer.from(JSON.stringify(message));process.stdout.write(Buffer.concat([Buffer.from('Content-Length: '+body.length+'\\r\\n\\r\\n'),body]));};
const publish=(v)=>send({jsonrpc:'2.0',method:'textDocument/publishDiagnostics',params:{uri:globalThis.uri,version:v,diagnostics:[{range:{start:{line:0,character:0},end:{line:0,character:1}},severity:1,message:'buffer-v'+v}]}});
process.stdin.on('data',chunk=>{buffer=Buffer.concat([buffer,chunk]);while(buffer.length){const end=buffer.indexOf('\\r\\n\\r\\n');if(end<0)return;const match=/Content-Length:\\s*(\\d+)/i.exec(buffer.subarray(0,end).toString('ascii'));if(!match){buffer=buffer.subarray(end+4);continue;}const length=Number(match[1]);if(buffer.length<end+4+length)return;const msg=JSON.parse(buffer.subarray(end+4,end+4+length).toString('utf8'));buffer=buffer.subarray(end+4+length);
 if(msg.method==='initialize'){send({jsonrpc:'2.0',id:msg.id,result:{capabilities:{textDocumentSync:1}}});}
 else if(msg.method==='textDocument/didOpen'){globalThis.uri=msg.params.textDocument.uri;version=msg.params.textDocument.version;setTimeout(()=>publish(version),20);}
 else if(msg.method==='textDocument/didChange'){version=msg.params.textDocument.version;appendFileSync(join(process.cwd(),'changes.txt'),String(version)+'\\n');setTimeout(()=>publish(version-1),15);setTimeout(()=>publish(version),60);}
 else if(msg.method==='textDocument/diagnostic'){send({jsonrpc:'2.0',id:msg.id,error:{code:-32601,message:'pull diagnostics unsupported'}});}
 else if(msg.method==='shutdown'){send({jsonrpc:'2.0',id:msg.id,result:null});}
 else if(msg.method==='exit'){setTimeout(()=>process.exit(0),10);}
 }});
`);
  return script;
}

function writeVersionlessMock(dir:string,pullSupported=false):string{
  const script=join(dir,'versionless-lsp.mjs');
  writeFileSync(script,`
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
let buffer=Buffer.alloc(0),version=0,uri='';
const send=(message)=>{const body=Buffer.from(JSON.stringify(message));process.stdout.write(Buffer.concat([Buffer.from('Content-Length: '+body.length+'\\r\\n\\r\\n'),body]));};
const publish=(v)=>send({jsonrpc:'2.0',method:'textDocument/publishDiagnostics',params:{uri,diagnostics:[{range:{start:{line:0,character:0},end:{line:0,character:1}},severity:1,message:'push-v'+v}]} });
process.stdin.on('data',chunk=>{buffer=Buffer.concat([buffer,chunk]);while(buffer.length){const end=buffer.indexOf('\\r\\n\\r\\n');if(end<0)return;const match=/Content-Length:\\s*(\\d+)/i.exec(buffer.subarray(0,end).toString('ascii'));if(!match){buffer=buffer.subarray(end+4);continue;}const length=Number(match[1]);if(buffer.length<end+4+length)return;const msg=JSON.parse(buffer.subarray(end+4,end+4+length).toString('utf8'));buffer=buffer.subarray(end+4+length);
 if(msg.method==='initialize'){send({jsonrpc:'2.0',id:msg.id,result:{capabilities:${pullSupported ? '{diagnosticProvider:{}}' : '{}'}}});}
 else if(msg.method==='textDocument/didOpen'){uri=msg.params.textDocument.uri;version=msg.params.textDocument.version;${pullSupported ? '' : 'setTimeout(()=>publish(version),15);'}}
 else if(msg.method==='textDocument/didChange'){version=msg.params.textDocument.version;appendFileSync(join(process.cwd(),'changes.txt'),String(version)+'\\n');${pullSupported ? '' : 'setTimeout(()=>publish(version),15);'}}
 else if(msg.method==='textDocument/diagnostic'){send({jsonrpc:'2.0',id:msg.id,result:{kind:'full',items:[{range:{start:{line:0,character:0},end:{line:0,character:1}},severity:1,message:'pull-v'+version}]}});}
 else if(msg.method==='shutdown'){send({jsonrpc:'2.0',id:msg.id,result:null});}
 else if(msg.method==='exit'){setTimeout(()=>process.exit(0),10);}
 }});
`);
  return script;
}

test('warm LSP diagnostics ignore a stale versioned push arriving after didChange',async()=>{
  const root=mkdtempSync(join(tmpdir(),'hb-lsp-buffer-version-'));
  const home=join(root,'home'),project=join(root,'project');mkdirSync(home);mkdirSync(project);
  const file=join(project,'index.ts'),server=writeVersionedMock(root);
  try{
    writeFileSync(file,'export const value = 1;\n');
    const record=registerLspServer({name:'versioned-lsp',command:process.execPath,args:[server],extensions:['.ts'],home});
    approveLspServer('versioned-lsp',record.sha256,home);
    const first=await queryLspServer({serverName:'versioned-lsp',projectPath:project,filePath:'index.ts',operation:'diagnostics',persistent:true,timeoutMs:1500,home});
    assert.match(JSON.stringify(first.result),/buffer-v1/);
    assert.equal(first.diagnosticsFreshness,'versioned-push');
    writeFileSync(file,'export const value = 2;\n');
    const second=await queryLspServer({serverName:'versioned-lsp',projectPath:project,filePath:'index.ts',operation:'diagnostics',persistent:true,timeoutMs:1500,home});
    assert.match(JSON.stringify(second.result),/buffer-v2/);
    assert.doesNotMatch(JSON.stringify(second.result),/buffer-v1/);
    assert.equal(second.diagnosticsFreshness,'versioned-push');
    assert.equal(readFileSync(join(project,'changes.txt'),'utf8'),'2\n');
  }finally{
    await closeLspPool();
    rmSync(root,{recursive:true,force:true});
  }
});

test('warm LSP cache is preserved for identical buffer content without sending didChange',async()=>{
  const root=mkdtempSync(join(tmpdir(),'hb-lsp-buffer-unchanged-'));
  const home=join(root,'home'),project=join(root,'project');mkdirSync(home);mkdirSync(project);
  const file=join(project,'index.ts'),server=writeVersionedMock(root);
  try{
    writeFileSync(file,'export const value = 1;\n');
    const record=registerLspServer({name:'versioned-lsp',command:process.execPath,args:[server],extensions:['.ts'],home});
    approveLspServer('versioned-lsp',record.sha256,home);
    const first=await queryLspServer({serverName:'versioned-lsp',projectPath:project,filePath:'index.ts',operation:'diagnostics',persistent:true,timeoutMs:1500,home});
    const unchanged=await queryLspServer({serverName:'versioned-lsp',projectPath:project,filePath:'index.ts',operation:'diagnostics',persistent:true,timeoutMs:1500,home});
    assert.match(JSON.stringify(first.result),/buffer-v1/);
    assert.match(JSON.stringify(unchanged.result),/buffer-v1/);
    assert.equal(unchanged.diagnosticsFreshness,'versioned-push');
    assert.equal(existsSync(join(project,'changes.txt')),false,'identical content should not send didChange or invalidate cached diagnostics');
  }finally{
    await closeLspPool();
    rmSync(root,{recursive:true,force:true});
  }
});

test('versionless push diagnostics become explicitly unavailable after each real buffer change',async()=>{
  const root=mkdtempSync(join(tmpdir(),'hb-lsp-versionless-'));
  const home=join(root,'home'),project=join(root,'project');mkdirSync(home);mkdirSync(project);
  const file=join(project,'index.ts'),server=writeVersionlessMock(root);
  try{
    writeFileSync(file,'export const value = 1;\n');
    const record=registerLspServer({name:'versionless-lsp',command:process.execPath,args:[server],extensions:['.ts'],home});
    approveLspServer('versionless-lsp',record.sha256,home);
    const first=await queryLspServer({serverName:'versionless-lsp',projectPath:project,filePath:'index.ts',operation:'diagnostics',persistent:true,timeoutMs:1500,home});
    assert.match(JSON.stringify(first.result),/push-v1/);
    assert.equal(first.diagnosticsFreshness,'unversioned-push');
    writeFileSync(file,'export const value = 2;\n');
    const second=await queryLspServer({serverName:'versionless-lsp',projectPath:project,filePath:'index.ts',operation:'diagnostics',persistent:true,timeoutMs:1500,home});
    assert.deepEqual(second.result,[]);
    assert.equal(second.diagnosticsFreshness,'unavailable');
    writeFileSync(file,'export const value = 3;\n');
    const third=await queryLspServer({serverName:'versionless-lsp',projectPath:project,filePath:'index.ts',operation:'diagnostics',persistent:true,timeoutMs:1500,home});
    assert.deepEqual(third.result,[]);
    assert.equal(third.diagnosticsFreshness,'unavailable');
    assert.equal(readFileSync(join(project,'changes.txt'),'utf8'),'2\n3\n');
  }finally{
    await closeLspPool();
    rmSync(root,{recursive:true,force:true});
  }
});

test('advertised pull diagnostics are request-correlated to the current changed buffer',async()=>{
  const root=mkdtempSync(join(tmpdir(),'hb-lsp-pull-'));
  const home=join(root,'home'),project=join(root,'project');mkdirSync(home);mkdirSync(project);
  const file=join(project,'index.ts'),server=writeVersionlessMock(root,true);
  try{
    writeFileSync(file,'export const value = 1;\n');
    const record=registerLspServer({name:'pull-lsp',command:process.execPath,args:[server],extensions:['.ts'],home});
    approveLspServer('pull-lsp',record.sha256,home);
    const first=await queryLspServer({serverName:'pull-lsp',projectPath:project,filePath:'index.ts',operation:'diagnostics',persistent:true,timeoutMs:1500,home});
    assert.match(JSON.stringify(first.result),/pull-v1/);
    assert.equal(first.diagnosticsFreshness,'pull-current');
    writeFileSync(file,'export const value = 2;\n');
    const second=await queryLspServer({serverName:'pull-lsp',projectPath:project,filePath:'index.ts',operation:'diagnostics',persistent:true,timeoutMs:1500,home});
    assert.match(JSON.stringify(second.result),/pull-v2/);
    assert.equal(second.diagnosticsFreshness,'pull-current');
  }finally{
    await closeLspPool();
    rmSync(root,{recursive:true,force:true});
  }
});
