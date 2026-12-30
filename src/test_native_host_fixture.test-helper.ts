import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, delimiter, isAbsolute } from 'node:path';

export function authoredNativeHostFixture(root:string,name:string,body:string):string{
  assert.match(name,/^[a-z0-9-]+$/);
  mkdirSync(root,{recursive:true});
  if(process.platform!=='win32'){
    const entry=join(root,`${name}.cjs`);
    writeFileSync(entry,`#!${process.execPath}\n${body}\n`,{mode:0o755});
    return entry;
  }
  // Real npm-produced Win32 shims from an authored dependency-free package.
  // Local archive only. Never fetch, execute lifecycle scripts or use account config.
  const npm=process.env.npm_execpath;
  assert.ok(npm&&isAbsolute(npm),'Windows native fixture requires the actual npm test entry point');
  const scope=realpathSync(mkdtempSync(join(root,'native-host-')));
  const source=join(scope,'source'),prefix=join(scope,'prefix');
  mkdirSync(source);mkdirSync(prefix);
  writeFileSync(join(source,'package.json'),JSON.stringify({name:'hb-native-host-fixture',version:'1.0.0',bin:{[name]:'entry.cjs'}}));
  writeFileSync(join(source,'entry.cjs'),`#!/usr/bin/env node\n${body}\n`);
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!(/^npm_config_/i.test(key)||/^(?:NODE_OPTIONS|NODE_PATH)$/i.test(key)||/(?:API_KEY|TOKEN|SECRET|CREDENTIAL)/i.test(key))));
  const home=join(scope,'home'),cache=join(scope,'cache'),npmrc=join(scope,'npmrc'),global=join(scope,'global-npmrc');
  mkdirSync(home);mkdirSync(cache);writeFileSync(npmrc,'');writeFileSync(global,'');
  Object.assign(env,{HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,npm_config_cache:cache,npm_config_userconfig:npmrc,npm_config_globalconfig:global});
  const run=(args:string[],cwd:string):string=>{
    const child=spawnSync(process.execPath,[npm,...args],{env,cwd,encoding:'utf8',timeout:45_000,maxBuffer:512*1024,windowsHide:true,killSignal:'SIGKILL'});
    if(child.error)throw child.error;
    assert.equal(child.status,0,child.stderr);
    return child.stdout;
  };
  const pack=JSON.parse(run(['pack','--offline','--ignore-scripts','--json','--pack-destination',scope],source));
  const filename=pack[0]?.filename;
  assert.equal(filename,'hb-native-host-fixture-1.0.0.tgz');
  run(['install','--offline','--ignore-scripts','--no-audit','--no-fund','--prefix',prefix,join(scope,filename)],scope);
  const shim=join(prefix,'node_modules','.bin',name+'.cmd');
  assert.ok(existsSync(shim));
  return realpathSync(shim);
}
export function fixtureHostPath(command:string,existing=''):string{
  return [dirname(command),dirname(process.execPath),existing].filter(Boolean).join(delimiter);
}
