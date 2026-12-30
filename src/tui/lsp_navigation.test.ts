import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { approveLspServer, registerLspServer } from '../lsp.js';
import { captureProjectRootIdentity } from './files.js';
import { queryProjectLspNavigation, readCurrentLspNavigationTarget } from './lsp_navigation.js';

function fixture(run: (root: string, home: string) => Promise<void>): Promise<void> {
  const parent=mkdtempSync(join(tmpdir(),'hb-tui-lsp-navigation-'));const root=join(parent,'project');const home=join(parent,'home');
  mkdirSync(root);mkdirSync(home);return run(root,home);
}
function serverScript(root: string, options: { outside?: string; mutateSource?: boolean; marker?: string } = {}): string {
  const path=join(root,'mock-navigation.mjs');
  writeFileSync(path,`
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
let buffer=Buffer.alloc(0);
const send=value=>{const body=Buffer.from(JSON.stringify(value));process.stdout.write(Buffer.concat([Buffer.from('Content-Length: '+body.length+'\\r\\n\\r\\n'),body]));};
process.stdin.on('data',chunk=>{buffer=Buffer.concat([buffer,chunk]);while(true){const split=buffer.indexOf('\\r\\n\\r\\n');if(split<0)break;const match=/Content-Length:\\s*(\\d+)/i.exec(buffer.subarray(0,split).toString('ascii'));if(!match)break;const length=Number(match[1]);if(buffer.length<split+4+length)break;const msg=JSON.parse(buffer.subarray(split+4,split+4+length).toString('utf8'));buffer=buffer.subarray(split+4+length);if(msg.method==='initialize'){${options.marker?`writeFileSync(${JSON.stringify(options.marker)},'started');`:''}send({jsonrpc:'2.0',id:msg.id,result:{capabilities:{hoverProvider:true,definitionProvider:true,referencesProvider:true,documentSymbolProvider:true,codeActionProvider:true,renameProvider:{prepareProvider:true}}}});}else if(msg.method==='textDocument/hover'){${options.mutateSource?"writeFileSync(join(process.cwd(),'src.ts'),'const changed = true;\\n');":''}send({jsonrpc:'2.0',id:msg.id,result:{contents:{kind:'markdown',value:'fixture hover details'}}});}else if(msg.method==='textDocument/definition'){send({jsonrpc:'2.0',id:msg.id,result:{uri:${JSON.stringify(options.outside?new URL(`file://${options.outside}`).href:'') }||pathToFileURL(join(process.cwd(),'target.ts')).href,range:{start:{line:0,character:6}}}});}else if(msg.method==='textDocument/references'){send({jsonrpc:'2.0',id:msg.id,result:[{uri:pathToFileURL(join(process.cwd(),'src.ts')).href,range:{start:{line:1,character:2}}}]});}else if(msg.method==='textDocument/documentSymbol'){send({jsonrpc:'2.0',id:msg.id,result:[{name:'answer',kind:12,range:{start:{line:0,character:6}}}]});}else if(msg.method==='textDocument/codeAction'){send({jsonrpc:'2.0',id:msg.id,result:[{title:'Extract constant',kind:'refactor.extract',edit:{changes:{}},command:{command:'fixture.only'}}]});}else if(msg.method==='textDocument/prepareRename'){send({jsonrpc:'2.0',id:msg.id,result:{range:{start:{line:0,character:6},end:{line:0,character:12}},placeholder:'answer'}});}else if(msg.method==='shutdown')send({jsonrpc:'2.0',id:msg.id,result:null});else if(msg.method==='exit')process.exit(0);}});
`,{mode:0o600});
  return path;
}
function approved(home:string,script:string,yes=true):void{const row=registerLspServer({name:'tui-nav-fixture',command:process.execPath,args:[script],extensions:['.ts'],languageIds:{'.ts':'typescript'},home});if(yes)approveLspServer(row.name,row.sha256,home);}

async function setup(root:string,home:string,options:Parameters<typeof serverScript>[1]={}){
  writeFileSync(join(root,'src.ts'),'const answer = 1;\nuse(answer);\n');
  writeFileSync(join(root,'target.ts'),'export const target = 1;\n');
  const script=serverScript(root,options);approved(home,script,true);return script;
}

test('explicit hover, definition, references, and symbols use the approved service and exact saved snapshots',async()=>fixture(async(root,home)=>{try{
  await setup(root,home);const identity=captureProjectRootIdentity(root);
  const hover=await queryProjectLspNavigation({projectPath:root,expectedRoot:identity,filePath:'src.ts',operation:'hover',line:0,character:7,home});
  assert.match(hover.text,/fixture hover details/);assert.equal(hover.sourceFile,'src.ts');assert.match(hover.sourceVersion,/^\d+:\d+:\d+:/);
  const definition=await queryProjectLspNavigation({projectPath:root,expectedRoot:identity,filePath:'src.ts',operation:'definition',line:0,character:7,home});
  assert.deepEqual(definition.locations.map(x=>[x.file,x.line,x.character]),[['target.ts',0,6]]);
  const references=await queryProjectLspNavigation({projectPath:root,expectedRoot:identity,filePath:'src.ts',operation:'references',line:0,character:7,home});
  assert.deepEqual(references.locations.map(x=>[x.file,x.line,x.character]),[['src.ts',1,2]]);
  const symbols=await queryProjectLspNavigation({projectPath:root,expectedRoot:identity,filePath:'src.ts',operation:'symbols',home});
  assert.equal(symbols.locations[0]?.name,'answer');assert.equal(symbols.locations[0]?.file,'src.ts');
}finally{rmSync(join(root,'..'),{recursive:true,force:true});}}));

test('code-action and rename responses are read-only previews and do not mutate the saved file',async()=>fixture(async(root,home)=>{try{
  await setup(root,home);const identity=captureProjectRootIdentity(root);const before=(await import('node:fs')).readFileSync(join(root,'src.ts'),'utf8');
  const actions=await queryProjectLspNavigation({projectPath:root,expectedRoot:identity,filePath:'src.ts',operation:'code_actions',line:0,character:7,home});
  assert.match(actions.text,/Extract constant/);assert.match(actions.text,/preview only/);
  const rename=await queryProjectLspNavigation({projectPath:root,expectedRoot:identity,filePath:'src.ts',operation:'prepare_rename',line:0,character:7,home});
  assert.match(rename.text,/answer/);assert.match(rename.text,/no rename was applied/);
  assert.equal((await import('node:fs')).readFileSync(join(root,'src.ts'),'utf8'),before);
}finally{rmSync(join(root,'..'),{recursive:true,force:true});}}));

test('unapproved server never starts and out-of-root navigation results are refused',async()=>fixture(async(root,home)=>{try{
  const marker=join(root,'started');const script=serverScript(root,{marker});writeFileSync(join(root,'src.ts'),'const answer = 1;\n');
  const record=registerLspServer({name:'tui-nav-fixture',command:process.execPath,args:[script],extensions:['.ts'],home});
  await assert.rejects(queryProjectLspNavigation({projectPath:root,expectedRoot:captureProjectRootIdentity(root),filePath:'src.ts',operation:'hover',home}),/No approved LSP server/);assert.equal(existsSync(marker),false);
  const outside=join(root,'..','outside.ts');writeFileSync(outside,'const external = 1;\n');const outsideScript=serverScript(root,{outside});approved(home,outsideScript,true);
  await assert.rejects(queryProjectLspNavigation({projectPath:root,expectedRoot:captureProjectRootIdentity(root),filePath:'src.ts',operation:'definition',home}),/unsafe file location/);
  assert.equal(record.approved,false);
}finally{rmSync(join(root,'..'),{recursive:true,force:true});}}));

test('source edits during a request and target edits before open make results stale',async()=>fixture(async(root,home)=>{try{
  const script=serverScript(root,{mutateSource:true});writeFileSync(join(root,'src.ts'),'const answer = 1;\n');writeFileSync(join(root,'target.ts'),'export const target = 1;\n');approved(home,script,true);
  await assert.rejects(queryProjectLspNavigation({projectPath:root,expectedRoot:captureProjectRootIdentity(root),filePath:'src.ts',operation:'hover',home}),/changed during the language-server request/);
  const normal=serverScript(root);writeFileSync(join(root,'src.ts'),'const answer = 1;\n');approved(home,normal,true);
  const snapshot=await queryProjectLspNavigation({projectPath:root,expectedRoot:captureProjectRootIdentity(root),filePath:'src.ts',operation:'definition',home});const target=snapshot.locations[0]!;
  writeFileSync(join(root,'target.ts'),'export const changed = true;\n');assert.throws(()=>readCurrentLspNavigationTarget(root,captureProjectRootIdentity(root),target),/changed after the language-server response/);
}finally{rmSync(join(root,'..'),{recursive:true,force:true});}}));
