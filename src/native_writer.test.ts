import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { assertNativeWriter, markNativeWriterMutation, withNativeWriter } from './native_writer.js';

function setup() {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-native-writer-restore-')));
  const home=join(root,'registry'),host=join(root,'host');mkdirSync(home);mkdirSync(host);
  const target=join(host,'.agents','skills');
  const marker=join(home,'restore-incomplete.json'),registryLock=join(home,'.native-package-writer.lock');
  const targetLock=join(dirname(target),'.hb-native-target-'+createHash('sha256').update(target).digest('hex')+'.lock');
  return {root,home,target,marker,registryLock,targetLock};
}

function withoutTargetProbe(paths:string[],run:()=>void):void {
  const prior=fs.lstatSync;
  const seen:string[]=[];
  fs.lstatSync=((path:fs.PathLike,options?:unknown)=>{
    if (typeof path==='string' && paths.includes(path)) { seen.push(path); throw new Error('Forbidden fixture path probe'); }
    return Reflect.apply(prior,fs,[path,options]);
  }) as typeof fs.lstatSync;
  syncBuiltinESMExports();
  try{run();}
  finally{fs.lstatSync=prior;syncBuiltinESMExports();}
  assert.deepEqual(seen,[],'An incomplete restore must refuse before probing native targets or recovery inventory.');
}

test('Native writer refuses every existing incomplete restore marker before lease or target preparation',()=>{
  const {root,home,target,marker,registryLock}=setup();
  try {
    const recovery=join(home,'native-catalogue-plans');
    const deny=()=>withoutTargetProbe([dirname(target),target,recovery],()=>{
      let ran=false;
      assert.throws(()=>withNativeWriter(home,target,'fixture-denied',()=>{ran=true;}),/Incomplete restore marker exists/);
      assert.throws(()=>withNativeWriter(home,undefined,'backup-snapshot',()=>{ran=true;}),/Incomplete restore marker exists/);
      assert.equal(ran,false);
    });
    writeFileSync(marker,'Authored incomplete restore receipt.');
    deny();
    assert.equal(readFileSync(marker,'utf8'),'Authored incomplete restore receipt.');
    assert.equal(existsSync(registryLock),false);
    assert.equal(existsSync(dirname(target)),false);
    rmSync(marker);mkdirSync(marker);deny();rmSync(marker,{recursive:true});
    if(process.platform!=='win32'){
      const missing=join(root,'nonexistent-marker-target');symlinkSync(missing,marker);
      deny();assert.equal(fs.lstatSync(marker).isSymbolicLink(),true);rmSync(marker);
      assert.equal(existsSync(missing),false);
    }
    assert.equal(existsSync(registryLock),false);
    assert.equal(existsSync(dirname(target)),false);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('Native writer does not treat an unreadable incomplete marker as ENOENT',()=>{
  const {root,home,target,marker,registryLock}=setup();
  const original=fs.lstatSync;
  try {
    try {
    fs.lstatSync=((path:fs.PathLike,options?:unknown)=>{
      if(path===marker)throw Object.assign(new Error('Authored permission failure'),{code:'EACCES'});
      if(path===dirname(target)||path===target)throw new Error('Unexpected native target probe');
      return Reflect.apply(original,fs,[path,options]);
    }) as typeof fs.lstatSync;
    syncBuiltinESMExports();
    assert.throws(()=>withNativeWriter(home,target,'fixture-unreadable',()=>assert.fail('Callback must not run')),/marker could not be checked/);
    }finally{fs.lstatSync=original;syncBuiltinESMExports();}
    assert.equal(existsSync(registryLock),false);assert.equal(existsSync(dirname(target)),false);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('Native writer rechecks incomplete restore after acquiring registry lease, before target preparation',()=>{
  const {root,home,target,marker,registryLock}=setup();
  const originalOpen=fs.openSync;
  let injected=false;
  try {
    try {
    fs.openSync=(path:fs.PathLike,flags:fs.OpenMode,mode?:fs.Mode|null)=>{
      const fd=originalOpen(path,flags,mode);
      if(path===registryLock&&flags==='wx'&&!injected){
        injected=true;
        const markerFd=originalOpen(marker,'wx',0o600);
        try{fs.writeFileSync(markerFd,'Restore marker arrived after acquisition.');fs.fsyncSync(markerFd);}finally{fs.closeSync(markerFd);}
      }
      return fd;
    };
    syncBuiltinESMExports();
    withoutTargetProbe([dirname(target),target,join(home,'native-catalogue-plans')],()=>{
      assert.throws(()=>withNativeWriter(home,target,'fixture-race',()=>assert.fail('Callback must not run')),/Incomplete restore marker exists/);
    });
    }finally{fs.openSync=originalOpen;syncBuiltinESMExports();}
    assert.equal(injected,true);
    assert.equal(readFileSync(marker,'utf8'),'Restore marker arrived after acquisition.');
    assert.equal(existsSync(registryLock),false);
    assert.equal(existsSync(dirname(target)),false);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('Native writer revalidation rejects the marker before target lock probe and preserves interrupted mutation leases',()=>{
  const {root,home,target,marker,registryLock,targetLock}=setup();
  try {
    assert.throws(()=>withNativeWriter(home,target,'fixture-read-only',token=>{
      writeFileSync(marker,'Restore marker arrived during read lease.');
      withoutTargetProbe([target,targetLock],()=>{
        assert.throws(()=>assertNativeWriter(token,home,target),/Incomplete restore marker exists/);
        assert.throws(()=>markNativeWriterMutation(token),/Incomplete restore marker exists/);
        assert.throws(()=>withNativeWriter(home,target,'nested',()=>assert.fail('Reentrant callback must not run'),token),/Incomplete restore marker exists/);
      });
    }),/Incomplete restore marker exists/);
    assert.equal(readFileSync(marker,'utf8'),'Restore marker arrived during read lease.');
    assert.equal(existsSync(registryLock),false);assert.equal(existsSync(targetLock),false);
    rmSync(marker); // explicit authored fixture owner resolves this marker
    assert.throws(()=>withNativeWriter(home,target,'fixture-interrupted',token=>{
      markNativeWriterMutation(token);
      writeFileSync(marker,'Restore marker arrived after mutation boundary.');
      withoutTargetProbe([target,targetLock],()=>{
        assert.throws(()=>assertNativeWriter(token,home,target),/Incomplete restore marker exists/);
      });
    }),/Incomplete restore marker exists/);
    assert.equal(readFileSync(marker,'utf8'),'Restore marker arrived after mutation boundary.');
    assert.equal(existsSync(registryLock),true);
    assert.equal(existsSync(targetLock),true);
    assert.throws(()=>withNativeWriter(home,target,'fixture-retry',()=>assert.fail('No automatic recovery')),/Incomplete restore marker exists/);
    assert.equal(existsSync(registryLock),true);assert.equal(existsSync(targetLock),true);
  }finally{rmSync(root,{recursive:true,force:true});}
});
