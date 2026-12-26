import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { inventory, partition, patterns, selected, runPartition, sourceInventory } from './run-windows-ci-shard.mjs';
import { verifyWindowsReceipts } from './verify-windows-ci-shard-receipts.mjs';

test('Windows CI partitions the actual compiled and script test globs exactly, independently of discovery order',()=>{
  const packageJson=JSON.parse(readFileSync('package.json','utf8'));
  assert.equal(packageJson.scripts.test,'npm run build && node --test '+patterns.join(' '));
  const rows=inventory(process.cwd());
  assert.deepEqual(rows,sourceInventory(process.cwd()));
  const groups=partition(rows,4);
  assert.deepEqual(groups,partition([...rows].reverse(),4));
  const files=groups.flatMap(group=>selected(groups,group.index,4));
  assert.equal(files.length,rows.length);
  assert.equal(new Set(files).size,rows.length);
  assert.deepEqual([...files].sort(),rows.map(row=>row.path).sort());
  assert.ok(files.includes('dist/windows_acl.test.js'));
  assert.ok(files.includes('scripts/ci-windows-shards.test.mjs'));
  assert.ok(partition(Array.from({length:4},(_,i)=>({path:'test-'+i,weight:1})),4).every(group=>group.files.length===1));
  assert.throws(()=>partition(rows,3),/exactly four/);
  assert.throws(()=>selected(groups,0,4),/Invalid Windows shard/);
  assert.throws(()=>selected(groups,5,4),/Invalid Windows shard/);
  assert.throws(()=>partition([...rows,rows[0]],4),/Duplicate input/);
});

test('Windows CI shard scheduling attempts each file exactly once, stays bounded and propagates all failures',async()=>{
  for(const concurrency of [1,2]){
    const files=['one','two','three','four','five'];
    const attempted=[];
    let active=0,peak=0;
    const passed=await runPartition(files,async file=>{
      attempted.push(file);
      active++;peak=Math.max(peak,active);
      try{
        await new Promise(resolve=>setImmediate(resolve));
        if(file==='three')throw new Error('Authored process failure');
        return file!=='two';
      }finally{active--;}
    },concurrency);
    assert.equal(passed,false);
    assert.equal(peak,concurrency);
    assert.equal(active,0);
    assert.deepEqual([...attempted].sort(),[...files].sort());
    assert.equal(await runPartition(files,async()=>true,concurrency),true);
  }
  await assert.rejects(runPartition(['same','same'],async()=>true,2),/Duplicate selected/);
  await assert.rejects(runPartition(['one'],async()=>true,3),/Invalid test worker bound/);
});

test('Windows aggregate checks all twelve exact same-version source partitions and every actual-shaped passing receipt',()=>{
  const rows=Array.from({length:11},(_,id)=>({path:'dist/authored'+id+'.test.js',weight:id+1}));
  const groups=partition(rows,4),digest=createHash('sha256').update(JSON.stringify(groups)).digest('hex');
  const provenance={commit:'a'.repeat(40),runId:'12',runAttempt:'2'};
  const entries=['24','26','24.15.0 minimum'].flatMap(label=>groups.map(group=>{
    const shard=group.index, nodeVersion=label==='24.15.0 minimum'?'v24.15.0':label==='24'?'v24.24.0':'v26.15.1';
    return {name:'hb-windows-shard-'+label+'-'+shard+'-'+provenance.runAttempt,records:[
      {kind:'windows-test-shard-provenance',...provenance,nodeLabel:label,shard,nodeVersion},
      {kind:'windows-test-shard-plan',digest,totalFiles:rows.length,groups,shard,selected:group.files,concurrency:2},
      ...group.files.map(file=>({kind:'windows-test-file-result',file,passed:true,exitCode:0,signal:null})),
    ]};
  }));
  assert.deepEqual(verifyWindowsReceipts(entries,rows,provenance),{status:'passed',digest,versions:3,shards:12,filesPerVersion:11,fileResults:33});
  for(const [mutate,reason] of [
    [copy=>copy.pop(),/Missing, duplicate or unexpected/],
    [copy=>copy.push(copy[0]),/Missing, duplicate or unexpected/],
    [copy=>{copy[0].records[0].runAttempt='1';},/provenance/],
    [copy=>{copy[0].records[0].nodeVersion='v24.14.0';},/version mismatch/],
    [copy=>{copy[1].records[0].nodeVersion='v24.25.0';},/same actual Node version/],
    [copy=>{copy[0].records[1].digest='b'.repeat(64);},/independently recomputed/],
    [copy=>{copy[0].records[1].selected=['foreign.test.js'];},/independently recomputed/],
    [copy=>copy[0].records.pop(),/record count/],
    [copy=>{copy[0].records[2].passed=false;},/failed Windows test file/],
    [copy=>{copy[0].records[2].file='foreign.test.js';},/differ from exact shard/],
  ]){
    const copy=structuredClone(entries);mutate(copy);
    assert.throws(()=>verifyWindowsReceipts(copy,rows,provenance),reason);
  }
  assert.throws(()=>verifyWindowsReceipts(entries,[...rows,{path:'dist/new.test.js',weight:1}],provenance),/record count|independently recomputed/);
});
