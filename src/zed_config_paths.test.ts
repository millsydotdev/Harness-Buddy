import assert from 'node:assert/strict';
import test from 'node:test';
import { zedConfigLocation } from './host_config_paths.js';

test('Zed config roots are platform-specific and explicit invalid roots never fall back',()=>{
  for(const platform of ['linux','darwin'] as const){
    assert.deepEqual(zedConfigLocation('/fictional/home',undefined,platform),{root:'/fictional/home/.config',file:'zed/settings.json',source:'XDG_CONFIG_HOME/zed/settings.json'});
    assert.equal(zedConfigLocation('/fictional/home','/fictional/xdg',platform)?.root,'/fictional/xdg');
    for(const invalid of ['', ' ', 'relative/config','/config\0suffix'])assert.equal(zedConfigLocation('/fictional/home',invalid,platform),null);
  }
  assert.deepEqual(zedConfigLocation('C:\\fictional\\user',undefined,'win32'),{root:'C:\\fictional\\user\\AppData\\Roaming',file:'Zed/settings.json',source:'APPDATA/Zed/settings.json'});
  assert.equal(zedConfigLocation('C:\\fictional\\user','D:\\fictional\\roaming','win32')?.root,'D:\\fictional\\roaming');
  for(const invalid of ['', ' ', 'relative\\config','D:relative','\\root-relative','/root-relative','\\\\network\\share','D:\\config\0suffix'])
    assert.equal(zedConfigLocation('C:\\fictional\\user',invalid,'win32'),null);
});
