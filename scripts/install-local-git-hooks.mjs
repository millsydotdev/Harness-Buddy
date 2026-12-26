import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';

function git(root,args,allowMissing=false){
  const result=spawnSync('git',args,{cwd:root,encoding:'utf8',timeout:10_000,killSignal:'SIGKILL',windowsHide:true,shell:false});
  assert.ok(!result.error&&!result.signal&&(result.status===0||allowMissing&&result.status===1),'Git local hook authority unavailable');
  return result.stdout.trim();
}
export function installLocalHooks(root,apply){
  // Resolve both sides through the native Windows long-path canonicalizer.
  root=realpathSync.native(root);
  assert.equal(realpathSync.native(git(root,['rev-parse','--show-toplevel'])),root,'Run from exact repository root');
  const current=git(root,['config','--get-all','core.hooksPath'],true);
  if(current){
    assert.equal(current,'.githooks','Existing custom hook path retained; merge these checks manually');
    return {status:'already-configured'};
  }
  const old=resolve(root,git(root,['rev-parse','--git-path','hooks']));
  if(existsSync(old)){
    assert.ok(lstatSync(old).isDirectory()&&!lstatSync(old).isSymbolicLink(),'Existing hook directory is not ordinary; retained');
    assert.ok(readdirSync(old).every(name=>name.endsWith('.sample')),'Existing owner hooks retained; merge these checks manually');
  }
  assert.ok(lstatSync(join(root,'.githooks')).isDirectory()&&!lstatSync(join(root,'.githooks')).isSymbolicLink(),'Tracked hook directory must be ordinary');
  for(const name of ['pre-commit','pre-push']){
    const file=join(root,'.githooks',name),row=git(root,['ls-files','--stage','--','.githooks/'+name]);
    assert.ok(lstatSync(file).isFile()&&/^100755 [a-f0-9]{40} 0\t/.test(row),'Tracked executable hook absent');
    assert.equal(git(root,['hash-object','--path=.githooks/'+name,'--','.githooks/'+name]),row.split(' ')[1],'Hook differs from reviewed staged bytes');
  }
  if(!apply)return {status:'preview',hooksPath:'.githooks'};
  assert.equal(git(root,['config','--get-all','core.hooksPath'],true),'','Existing hook configuration changed');
  git(root,['config','--local','--add','core.hooksPath','.githooks']);
  assert.equal(git(root,['config','--get-all','core.hooksPath']),'.githooks','Hook installation is not unambiguous');
  return {status:'configured-local-only',hooksPath:'.githooks'};
}
if(import.meta.main){
  const [flag,...extra]=process.argv.slice(2);
  assert.ok((flag==='--preview'||flag==='--apply')&&extra.length===0,'Choose --preview or --apply');
  console.log(JSON.stringify(installLocalHooks(process.cwd(),flag==='--apply')));
}
