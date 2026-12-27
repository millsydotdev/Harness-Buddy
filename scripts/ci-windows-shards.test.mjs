import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { inventory, partition, patterns, selected, runPartition, executionWaves, sourceInventory, WINDOWS_SHARD_COUNT } from './run-windows-ci-shard.mjs';
import { verifyWindowsReceipts } from './verify-windows-ci-shard-receipts.mjs';

test('Hosted runtime matrix caps simultaneous jobs without dropping any required runtime or Windows shard',()=>{
  const workflow=parse(readFileSync('.github/workflows/ci.yml','utf8'));
  const strategy=workflow.jobs['supported-runtime'].strategy;
  assert.equal(strategy['max-parallel'],10);
  assert.equal(strategy['fail-fast'],false);
  const rows=strategy.matrix.include;
  assert.equal(rows.length,43);
  const keys=rows.map(row=>[row.platform.id,row.node.id,row.shard,row.shards].join('|'));
  const posix=[
    ['linux-x64','24'],['linux-x64','26'],['linux-x64','24.15.0 minimum'],
    ['macos-arm64','24'],['macos-arm64','26'],['macos-x64','24'],['macos-x64','26'],
  ].map(([platform,node])=>[platform,node,1,1].join('|'));
  const windows=['24','26','24.15.0 minimum'].flatMap(node=>Array.from({length:WINDOWS_SHARD_COUNT},(_,index)=>['windows-x64',node,index+1,WINDOWS_SHARD_COUNT].join('|')));
  assert.equal(new Set(keys).size,43);
  assert.deepEqual([...keys].sort(),[...posix,...windows].sort());
  const aggregate=workflow.jobs['test-linux'];
  assert.equal(aggregate.needs,'supported-runtime');
  assert.equal(aggregate.if,'${{ always() }}');
  assert.ok(aggregate.steps.some(step=>step.run==='test "$MATRIX_RESULT" = success'));
  assert.ok(aggregate.steps.some(step=>typeof step.run==='string'&&step.run.includes('verify-windows-ci-shard-receipts.mjs')));
});

test('Windows CI partitions the actual compiled and script test globs exactly, independently of discovery order',()=>{
  const packageJson=JSON.parse(readFileSync('package.json','utf8'));
  assert.equal(packageJson.scripts.test,'npm run build && node --test '+patterns.join(' '));
  assert.equal(packageJson.scripts['test:windows-shard'],'node scripts/run-windows-ci-shard.mjs');
  assert.equal(WINDOWS_SHARD_COUNT,12);
  const rows=inventory(process.cwd());
  assert.deepEqual(rows,sourceInventory(process.cwd()));
  const groups=partition(rows,WINDOWS_SHARD_COUNT);
  assert.deepEqual(groups,partition([...rows].reverse(),WINDOWS_SHARD_COUNT));
  const files=groups.flatMap(group=>selected(groups,group.index,WINDOWS_SHARD_COUNT));
  assert.equal(files.length,rows.length);
  assert.equal(new Set(files).size,rows.length);
  assert.deepEqual([...files].sort(),rows.map(row=>row.path).sort());
  assert.ok(files.includes('dist/windows_acl.test.js'));
  assert.ok(files.includes('scripts/ci-windows-shards.test.mjs'));
  const nativeWorkflow=rows.find(row=>row.path==='dist/native_workflow.test.js');
  assert.equal(nativeWorkflow?.weight,2100,'Windows native workflow timing must use its measured runtime, not source size');
  const nativeWorkflowShard=groups.find(group=>group.files.includes('dist/native_workflow.test.js'));
  assert.equal(nativeWorkflowShard?.files[0],'dist/native_workflow.test.js','Long exclusive Windows native workflow suite must run at the start of its shard');
  for(const family of ['skills','skills-receipts','skills-journal','skills-mcp-retrieval','skills-trust-sources','skills-evaluation','skills-package-identity','skills-native-catalogue','skills-native-wiring','skills-gateways','skills-hooks','skills-portable']) assert.ok(files.includes('dist/'+family+'.test.js'), 'Missing maintained skill test family');
  assert.ok(!files.includes('dist/skills.test-helper.js'));
  assert.ok(partition(Array.from({length:WINDOWS_SHARD_COUNT},(_,i)=>({path:'test-'+i,weight:1})),WINDOWS_SHARD_COUNT).every(group=>group.files.length===1));
  assert.throws(()=>partition(rows,8),/exactly twelve/);
  assert.throws(()=>selected(groups,0,WINDOWS_SHARD_COUNT),/Invalid Windows shard/);
  assert.throws(()=>selected(groups,WINDOWS_SHARD_COUNT+1,WINDOWS_SHARD_COUNT),/Invalid Windows shard/);
  assert.throws(()=>partition([...rows,rows[0]],WINDOWS_SHARD_COUNT),/Duplicate input/);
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

test('Windows heavy process fixtures run alone, retaining exact ordered coverage and ordinary two-way concurrency',async()=>{
  const fixtures=['dist/native_workflow.test.js','dist/skills-hooks.test.js',
    'dist/mcp_harness_attribution.test.js','scripts/mcp-tool-matrix.test.mjs',
    'dist/registrations.test.js','dist/windows_acl.test.js'];
  const files=['ordinary1','ordinary2',...fixtures,'ordinary3','ordinary4'];
  const expected=[['ordinary1','ordinary2'],...fixtures.map(file=>[file]),['ordinary3','ordinary4']];
  assert.deepEqual(executionWaves(files,2),expected);
  assert.deepEqual(executionWaves(files,1),files.map(file=>[file]));
  const inventoryFiles=sourceInventory(process.cwd()).map(row=>row.path);
  assert.ok(fixtures.every(file=>inventoryFiles.includes(file)),'Exclusive fixture is not in the actual test source inventory');
  const active=new Set(),completed=[];
  assert.equal(await runPartition(files,async file=>{
    assert.ok(!active.size||!fixtures.includes(file));
    assert.ok(![...active].some(other=>fixtures.includes(other)));
    active.add(file);
    await new Promise(resolve=>setImmediate(resolve));
    active.delete(file);completed.push(file);
    return file!==fixtures[1];
  },2),false);
  assert.equal(active.size,0);assert.deepEqual(completed,files);
});

test('Windows aggregate checks all thirty-six exact same-version source partitions and every actual-shaped passing receipt',()=>{
  const rows=Array.from({length:17},(_,id)=>({path:'dist/authored'+id+'.test.js',weight:id+1}));
  const groups=partition(rows,WINDOWS_SHARD_COUNT),digest=createHash('sha256').update(JSON.stringify(groups)).digest('hex');
  const provenance={commit:'a'.repeat(40),runId:'12',runAttempt:'2'};
  const entries=['24','26','24.15.0 minimum'].flatMap(label=>groups.map(group=>{
    const shard=group.index, nodeVersion=label==='24.15.0 minimum'?'v24.15.0':label==='24'?'v24.24.0':'v26.15.1';
    return {name:'hb-windows-shard-'+label+'-'+shard+'-'+provenance.runAttempt,records:[
      {kind:'windows-test-shard-provenance',...provenance,nodeLabel:label,shard,nodeVersion},
      {kind:'windows-test-shard-plan',digest,totalFiles:rows.length,groups,shard,selected:group.files,concurrency:2,executionWaves:executionWaves(group.files,2)},
      ...group.files.map(file=>({kind:'windows-test-file-result',file,passed:true,exitCode:0,signal:null})),
    ]};
  }));
  assert.deepEqual(verifyWindowsReceipts(entries,rows,provenance),{status:'passed',digest,versions:3,shards:36,filesPerVersion:17,fileResults:51});
  for(const [mutate,reason] of [
    [copy=>copy.pop(),/Missing, duplicate or unexpected/],
    [copy=>copy.push(copy[0]),/Missing, duplicate or unexpected/],
    [copy=>{copy[0].records[0].runAttempt='1';},/provenance/],
    [copy=>{copy[0].records[0].nodeVersion='v24.14.0';},/version mismatch/],
    [copy=>{copy[1].records[0].nodeVersion='v24.25.0';},/same actual Node version/],
    [copy=>{copy[0].records[1].digest='b'.repeat(64);},/independently recomputed/],
    [copy=>{copy[0].records[1].selected=['foreign.test.js'];},/independently recomputed/],
    [copy=>{copy[0].records[1].executionWaves=[];},/independently recomputed process isolation/],
    [copy=>copy[0].records.pop(),/record count/],
    [copy=>{copy[0].records[2].passed=false;},/failed Windows test file/],
    [copy=>{copy[0].records[2].file='foreign.test.js';},/differ from exact shard|out of scheduled execution wave/],
  ]){
    const copy=structuredClone(entries);mutate(copy);
    assert.throws(()=>verifyWindowsReceipts(copy,rows,provenance),reason);
  }
  assert.throws(()=>verifyWindowsReceipts(entries,[...rows,{path:'dist/new.test.js',weight:1}],provenance),/record count|independently recomputed/);
  const oldFour=entries.filter(entry=>entry.records[0].shard<=4);
  assert.throws(()=>verifyWindowsReceipts(oldFour,rows,provenance),/Missing, duplicate or unexpected/);
});
