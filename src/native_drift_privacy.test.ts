import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { approveCapabilityActivation, assertNativeDriftRepair, importCapability, trustCapability, wireCapability } from './capabilities.js';
import { reconcileNativeDrift } from './companion.js';
import { checkNativeDrift } from './security_guard.js';
import { readRegistry, writeRegistry } from './store.js';

function setup(harness:'antigravity'|'codex'='antigravity') {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-doctor-privacy-')));
  const home=join(root,'registry'), base=join(root,'host'), source=join(root,'source');
  mkdirSync(base); mkdirSync(source);
  writeFileSync(join(source,'rule.md'),'Use the authored review rule.\n');
  const cap=importCapability('rule',source,{home,name:'privacy-rule',description:'Authored review.'});
  trustCapability(cap.id,home); approveCapabilityActivation(cap.id,home);
  const receipt=wireCapability(cap.id,harness,base,home);
  const target=harness==='antigravity'?join(base,'.gemini/config/rules/privacy-rule.md'):join(base,'.codex/AGENTS.md');
  const backup=join(home,'backups','capability-wire-'+receipt.transaction+'.json');
  return {root,home,base,cap,target,backup,receipt,authority:{globalHome:base,projectRoot:root}};
}

/** Observe actual fs open calls on only the authored guarded files. The
 * diagnostic must classify ownership before opening either destination. */
function withoutOpening(paths:string[],run:()=>void):void {
  const original=fs.openSync;
  const seen:string[]=[];
  fs.openSync=(path:fs.PathLike,flags:fs.OpenMode,mode?:fs.Mode|null)=>{
    if (typeof path==='string' && paths.includes(path)) { seen.push(path); throw new Error('Forbidden fixture file open'); }
    return original(path,flags,mode);
  };
  syncBuiltinESMExports();
  try { run(); }
  finally { fs.openSync=original; syncBuiltinESMExports(); }
  assert.deepEqual(seen,[],'Doctor must not open the conflicting target or foreign fixture.');
}

test('Doctor reports same-byte named replacement and linked target as identity conflicts before opening them',()=>{
  const {root,home,target,authority}=setup();
  try {
    assert.equal(checkNativeDrift(home,authority).ok,true);
    const original=readFileSync(target);
    const replacement=join(dirname(target),'replacement.md');
    writeFileSync(replacement,original);
    renameSync(replacement,target);
    withoutOpening([target],()=>{
      const report=checkNativeDrift(home,authority);
      assert.equal(report.ok,false);
      assert.equal(report.items[0]?.status,'conflict');
      assert.equal(report.items[0]?.actualSha256,null);
      assert.match(report.items[0]?.detail??'',/identity changed/);
      assert.equal(reconcileNativeDrift({home,authority,apply:false}).reconciled[0]?.action,'skipped');
      assert.equal(reconcileNativeDrift({home,authority,apply:true}).reconciled[0]?.action,'skipped');
    });
    assert.deepEqual(readFileSync(target),original);
    const sentinel=join(root,'owner-private-fixture.md');writeFileSync(sentinel,original);
    rmSync(target);linkSync(sentinel,target);
    withoutOpening([target,sentinel],()=>{
      const report=checkNativeDrift(home,authority);
      assert.equal(report.items[0]?.status,'conflict');assert.equal(report.items[0]?.actualSha256,null);
      assert.equal(reconcileNativeDrift({home,authority,apply:true}).reconciled[0]?.action,'skipped');
    });
    assert.deepEqual(readFileSync(sentinel),original);
    rmSync(target);
    if(process.platform!=='win32'){
      symlinkSync(sentinel,target);
      withoutOpening([target,sentinel],()=>{
        const report=checkNativeDrift(home,authority);
        assert.equal(report.items[0]?.status,'conflict');assert.equal(report.items[0]?.actualSha256,null);
      });
      rmSync(target);
    }
    writeFileSync(target,Buffer.alloc(1));truncateSync(target,2*1024*1024+1);
    withoutOpening([target],()=>assert.equal(checkNativeDrift(home,authority).items[0]?.status,'conflict'));
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('Doctor refuses forged owner path, traversal, malformed and oversized backup without foreign reads or hashes',()=>{
  const {root,home,target,backup,authority}=setup();
  try{
    const original=readFileSync(backup,'utf8');
    const originalConfirmation=JSON.parse(readFileSync(backup+'.confirmed','utf8'));
    const foreign=join(root,'foreign-fixture.md');writeFileSync(foreign,'Unrelated authored private fixture.');
    const forged=(change:(row:any)=>void)=>{
      const tx=randomUUID(), path=join(dirname(backup),'capability-wire-'+tx+'.json');
      const row=JSON.parse(original);change(row);
      const bytes=JSON.stringify(row);
      writeFileSync(path,bytes);
      writeFileSync(path+'.confirmed',JSON.stringify({...originalConfirmation,snapshotSha256:createHash('sha256').update(bytes).digest('hex')}));
      return tx;
    };
    const wrongTarget=forged(row=>{row.target=root;row.files[0].path='foreign-fixture.md';});
    const escaped=forged(row=>{row.files[0].path='../../../foreign-fixture.md';});
    const malformed=randomUUID();writeFileSync(join(dirname(backup),'capability-wire-'+malformed+'.json'),'{');
    const huge=randomUUID(),hugePath=join(dirname(backup),'capability-wire-'+huge+'.json');writeFileSync(hugePath,'');truncateSync(hugePath,16*1024*1024+1);
    const invalidName=join(dirname(backup),'capability-wire-invalid.json');writeFileSync(invalidName,'{}');
    withoutOpening([foreign,hugePath,target],()=>{
      const report=checkNativeDrift(home,authority);
      assert.equal(report.ok,false);
      for(const tx of [wrongTarget,escaped,malformed,huge]){
        const item=report.items.find(row=>row.transaction===tx);
        assert.equal(item?.status,'conflict');assert.equal(item?.actualSha256,null);
        assert.equal(item?.relativePath,'Unverified native publication');
      }
      assert.equal(report.items.some(row=>row.transaction==='unverified'&&row.status==='conflict'),true);
      assert.equal(report.items.some(row=>row.status==='conflict'&&row.relativePath.endsWith('privacy-rule.md')&&row.actualSha256===null),true);
      const fixed=reconcileNativeDrift({home,authority,apply:true});
      assert.ok(fixed.reconciled.length>=5);assert.ok(fixed.reconciled.every(row=>row.action==='skipped'));
    });
    assert.equal(readFileSync(foreign,'utf8'),'Unrelated authored private fixture.');
    assert.ok(existsSync(target));
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('Doctor does not offer a repair when adapter is disabled or registered package is missing',()=>{
  const {root,home,target,cap,authority}=setup();
  const previous=process.env.HARNESS_BUDDY_DISABLED_ADAPTERS;
  try {
    process.env.HARNESS_BUDDY_DISABLED_ADAPTERS=[previous,'antigravity'].filter(Boolean).join(',');
    withoutOpening([target],()=>{
      const report=checkNativeDrift(home,authority);
      assert.equal(report.items[0]?.status,'conflict');assert.equal(report.items[0]?.actualSha256,null);
      assert.equal(reconcileNativeDrift({home,authority}).reconciled[0]?.action,'skipped');
      assert.equal(reconcileNativeDrift({home,authority,apply:true}).reconciled[0]?.action,'skipped');
    });
    if(previous===undefined)delete process.env.HARNESS_BUDDY_DISABLED_ADAPTERS;else process.env.HARNESS_BUDDY_DISABLED_ADAPTERS=previous;
    const registry=readRegistry(home);
    registry.capabilities=registry.capabilities.filter(row=>row.id!==cap.id);
    writeRegistry(registry,home);
    withoutOpening([target],()=>{
      const report=checkNativeDrift(home,authority);
      assert.equal(report.items[0]?.status,'conflict');assert.equal(report.items[0]?.actualSha256,null);
      assert.equal(reconcileNativeDrift({home,authority}).reconciled[0]?.action,'skipped');
      assert.equal(reconcileNativeDrift({home,authority,apply:true}).reconciled[0]?.action,'skipped');
    });
    assert.ok(existsSync(target));
  }finally{
    if(previous===undefined)delete process.env.HARNESS_BUDDY_DISABLED_ADAPTERS;else process.env.HARNESS_BUDDY_DISABLED_ADAPTERS=previous;
    rmSync(root,{recursive:true,force:true});
  }
});

test('Doctor checks confirmed legacy-shaped regular wiring but refuses unconfirmed receipts and generic automatic replacement',()=>{
  const {root,home,target,backup,authority}=setup('codex');
  try {
    assert.equal(checkNativeDrift(home,authority).ok,true);
    const marker=readFileSync(backup+'.confirmed');
    rmSync(backup+'.confirmed');
    withoutOpening([target],()=>{
      const report=checkNativeDrift(home,authority);
      assert.equal(report.items[0]?.status,'conflict');assert.equal(report.items[0]?.actualSha256,null);
      assert.equal(reconcileNativeDrift({home,authority,apply:true}).reconciled[0]?.action,'skipped');
    });
    writeFileSync(backup+'.confirmed',marker,{mode:0o600,flag:'wx'});
    rmSync(target);
    assert.equal(checkNativeDrift(home,authority).items[0]?.status,'missing');
    assert.equal(reconcileNativeDrift({home,authority}).reconciled[0]?.action,'skipped');
    assert.equal(reconcileNativeDrift({home,authority,apply:true}).reconciled[0]?.action,'skipped');
    assert.equal(existsSync(target),false);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('Doctor never promotes a snapshot-supplied alternate root to authority even with a recomputed generic marker',()=>{
  const {root,home,target,backup,authority}=setup('codex');
  try {
    const alternate=join(root,'unselected-host');const foreign=join(alternate,'.codex/AGENTS.md');
    mkdirSync(dirname(foreign),{recursive:true});writeFileSync(foreign,'Unrelated authored owner text.');
    const forged=JSON.parse(readFileSync(backup,'utf8'));
    forged.homeDir=alternate;forged.target=alternate;
    forged.files[0].afterSha256=createHash('sha256').update(readFileSync(foreign)).digest('hex');
    const tx=randomUUID(),path=join(dirname(backup),'capability-wire-'+tx+'.json');
    const bytes=JSON.stringify(forged);writeFileSync(path,bytes);
    writeFileSync(path+'.confirmed',createHash('sha256').update(bytes).digest('hex'));
    withoutOpening([foreign,target],()=>{
      const report=checkNativeDrift(home,authority);
      const refused=report.items.find(row=>row.transaction===tx);
      assert.equal(refused?.status,'conflict');assert.equal(refused?.actualSha256,null);
      assert.equal(refused?.relativePath,'Unverified native publication');
      assert.ok(report.items.some(row=>row.status==='conflict'&&row.relativePath.endsWith('AGENTS.md')&&row.actualSha256===null));
      assert.ok(reconcileNativeDrift({home,authority,apply:true}).reconciled.every(row=>row.action==='skipped'));
    });
    assert.equal(readFileSync(foreign,'utf8'),'Unrelated authored owner text.');
    assert.ok(existsSync(target));
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('Doctor revalidates the exact receipt and refuses an owner appearing after missing inspection without opening it',()=>{
  const {root,home,target,backup,authority,cap}=setup();
  try{
    rmSync(target);
    const missing=checkNativeDrift(home,authority).items[0]!;
    assert.equal(missing.status,'missing');assert.ok(missing.receiptSha256);
    const oldSnapshot=readFileSync(backup),oldMarker=readFileSync(backup+'.confirmed');
    const changed=JSON.parse(oldSnapshot.toString('utf8'));
    changed.createdAt='2026-12-25'; // Date.parse-valid, not exact ISO receipt time.
    const changedBytes=JSON.stringify(changed);
    writeFileSync(backup,changedBytes);
    writeFileSync(backup+'.confirmed',JSON.stringify({...JSON.parse(oldMarker.toString('utf8')),snapshotSha256:createHash('sha256').update(changedBytes).digest('hex')}));
    assert.equal(checkNativeDrift(home,authority).items[0]?.status,'conflict');
    assert.throws(()=>assertNativeDriftRepair(missing,authority,home),/inventory is unresolved/);
    changed.createdAt='2026-12-25T00:00:00.001Z';
    const newBytes=JSON.stringify(changed);writeFileSync(backup,newBytes);
    writeFileSync(backup+'.confirmed',JSON.stringify({...JSON.parse(oldMarker.toString('utf8')),snapshotSha256:createHash('sha256').update(newBytes).digest('hex')}));
    assert.throws(()=>assertNativeDriftRepair(missing,authority,home),/receipt changed/);
    writeFileSync(backup,oldSnapshot);writeFileSync(backup+'.confirmed',oldMarker);
    const ready=assertNativeDriftRepair(missing,authority,home);
    writeFileSync(target,'Owner arrived after missing inspection.');
    withoutOpening([target],()=>{
      assert.throws(()=>assertNativeDriftRepair(missing,authority,home),/already exists/);
      assert.throws(()=>wireCapability(cap.id,'antigravity',ready.baseDir,home,ready.scope,false,undefined,ready.missing),/already exists/);
    });
    assert.equal(readFileSync(target,'utf8'),'Owner arrived after missing inspection.');
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('Doctor refuses old missing repair when a newer receipt is unconfirmed, malformed, or establishes a different latest owner',()=>{
  const {root,home,target,backup,authority,cap}=setup();
  try{
    const originalBytes=readFileSync(target);
    const original=JSON.parse(readFileSync(backup,'utf8'));
    const originalMarker=JSON.parse(readFileSync(backup+'.confirmed','utf8'));
    // Fixed authored history makes ordering deterministic without sleeping.
    original.createdAt='2000-01-01T00:00:00.000Z';
    const oldBytes=JSON.stringify(original);writeFileSync(backup,oldBytes);
    writeFileSync(backup+'.confirmed',JSON.stringify({...originalMarker,snapshotSha256:createHash('sha256').update(oldBytes).digest('hex')}));
    rmSync(target);
    const missing=checkNativeDrift(home,authority).items[0]!;
    assert.equal(missing.status,'missing');
    const ready=assertNativeDriftRepair(missing,authority,home);
    const makeReceipt=(timestamp:string,confirmed:boolean,created:boolean,extra=false)=>{
      const tx=randomUUID(),path=join(dirname(backup),'capability-wire-'+tx+'.json');
      const row=JSON.parse(oldBytes);row.createdAt=timestamp;row.files[0].existed=!created;
      if(extra)row.files[0].mode=384;
      const bytes=JSON.stringify(row);writeFileSync(path,bytes);
      if(confirmed)writeFileSync(path+'.confirmed',JSON.stringify({...originalMarker,snapshotSha256:createHash('sha256').update(bytes).digest('hex')}));
      return {tx,path};
    };
    const assertBlocked=(tx:string)=>{
      withoutOpening([target],()=>{
        const report=checkNativeDrift(home,authority);
        assert.equal(report.ok,false);
        assert.ok(report.items.some(row=>row.transaction===tx&&row.status==='conflict'&&row.actualSha256===null));
        assert.ok(report.items.every(row=>row.status==='conflict'&&row.actualSha256===null));
        assert.ok(reconcileNativeDrift({home,authority}).reconciled.every(row=>row.action==='skipped'));
        assert.ok(reconcileNativeDrift({home,authority,apply:true}).reconciled.every(row=>row.action==='skipped'));
        assert.throws(()=>assertNativeDriftRepair(missing,authority,home),/inventory is unresolved/);
        assert.throws(()=>wireCapability(cap.id,'antigravity',ready.baseDir,home,ready.scope,false,undefined,ready.missing),/inventory changed or ownership is unresolved/);
      });
      assert.equal(existsSync(target),false);
    };
    const incomplete=makeReceipt('2000-01-02T00:00:00.000Z',false,true);
    assertBlocked(incomplete.tx);
    writeFileSync(incomplete.path,'{'); // newer damaged receipt remains unresolved
    assertBlocked(incomplete.tx);
    rmSync(incomplete.path); // explicit authored fixture recovery
    const ambiguous=makeReceipt(original.createdAt,true,false);
    // Either equal-time receipt can be lexically encountered first; the
    // selected one must never become repair authority.
    withoutOpening([target],()=>{
      const report=checkNativeDrift(home,authority);
      assert.equal(report.ok,false);
      assert.ok(report.items.every(row=>row.status==='conflict'&&row.actualSha256===null));
      assert.match(report.items[0]?.detail??'',/ordering is ambiguous/);
      assert.throws(()=>assertNativeDriftRepair(missing,authority,home),/inventory is unresolved/);
      assert.throws(()=>wireCapability(cap.id,'antigravity',ready.baseDir,home,ready.scope,false,undefined,ready.missing),/inventory changed or ownership is unresolved/);
    });
    rmSync(ambiguous.path);rmSync(ambiguous.path+'.confirmed');
    const differentReceipt=makeReceipt(original.createdAt,true,true,true);
    withoutOpening([target],()=>{
      assert.match(checkNativeDrift(home,authority).items[0]?.detail??'',/ordering is ambiguous/);
      assert.throws(()=>assertNativeDriftRepair(missing,authority,home),/inventory is unresolved/);
    });
    rmSync(differentReceipt.path);rmSync(differentReceipt.path+'.confirmed');
    const expanded=makeReceipt('+010000-01-01T00:00:00.000Z',true,false);
    withoutOpening([target],()=>{
      const report=checkNativeDrift(home,authority);
      assert.equal(report.items[0]?.transaction,expanded.tx); // chronology, not lexical '+'
      assert.equal(report.items[0]?.status,'missing');
      assert.equal(reconcileNativeDrift({home,authority,apply:true}).reconciled[0]?.action,'skipped');
      assert.throws(()=>assertNativeDriftRepair(missing,authority,home),/latest receipt changed/);
    });
    rmSync(expanded.path);rmSync(expanded.path+'.confirmed');

    // Actual new idempotent wire observes a separately owner-created file;
    // its receipt does not prove that Harness Buddy owns creation.
    writeFileSync(target,originalBytes);
    const newer=wireCapability(cap.id,'antigravity',ready.baseDir,home,ready.scope);
    const newerPath=join(dirname(backup),'capability-wire-'+newer.transaction+'.json');
    assert.equal(JSON.parse(readFileSync(newerPath,'utf8')).files[0].existed,true);
    rmSync(target);
    withoutOpening([target],()=>{
      const report=checkNativeDrift(home,authority);
      assert.equal(report.items[0]?.transaction,newer.transaction);
      assert.equal(report.items[0]?.status,'missing');
      assert.equal(reconcileNativeDrift({home,authority,apply:true}).reconciled[0]?.action,'skipped');
      assert.throws(()=>assertNativeDriftRepair(missing,authority,home),/latest receipt changed/);
      assert.throws(()=>wireCapability(cap.id,'antigravity',ready.baseDir,home,ready.scope,false,undefined,ready.missing),/inventory changed or ownership is unresolved/);
    });
    assert.equal(existsSync(target),false);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('Checked generic shared instruction writes do not authorize automatic doctor recreation in any supported scope',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-doctor-generic-shared-')));
  try{
    const source=join(root,'source');mkdirSync(source);
    writeFileSync(join(source,'rule.md'),'Use authored fixture context only.\n');
    for(const [harness,scope,relative] of [
      ['codex','global','.codex/AGENTS.md'],['codex','project','AGENTS.md'],
      ['gemini','global','.gemini/GEMINI.md'],['gemini','project','GEMINI.md'],
      ['freebuff','project','AGENTS.md']
    ] as const){
      const base=join(root,harness+'-'+scope),other=join(root,'other-'+harness+'-'+scope);mkdirSync(base);mkdirSync(other);
      const authority=scope==='global'?{globalHome:base,projectRoot:other}:{globalHome:other,projectRoot:base};
      // Separate registry per scope so unrelated root receipts are not
      // mistaken for a competing unknown latest owner of this destination.
      const library=join(root,'registry-'+harness+'-'+scope);
      const item=importCapability('rule',source,{home:library,name:'checked-generic-rule'});
      trustCapability(item.id,library);approveCapabilityActivation(item.id,library);
      const receipt=wireCapability(item.id,harness,base,library,scope);
      const path=join(base,relative);
      assert.equal(checkNativeDrift(library,authority).ok,true);
      assert.equal(existsSync(path),true);rmSync(path);
      const missing=checkNativeDrift(library,authority).items[0]!;
      assert.equal(missing.transaction,receipt.transaction);assert.equal(missing.status,'missing');
      assert.throws(()=>assertNativeDriftRepair(missing,authority,library),/explicit reviewed re-wiring/);
      assert.equal(reconcileNativeDrift({home:library,authority}).reconciled[0]?.action,'skipped');
      assert.equal(reconcileNativeDrift({home:library,authority,apply:true}).reconciled[0]?.action,'skipped');
      assert.equal(existsSync(path),false);
    }
  }finally{rmSync(root,{recursive:true,force:true})}
});
