import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { partition, sourceInventory, executionWaves, WINDOWS_SHARD_COUNT } from './run-windows-ci-shard.mjs';

const labels=['24','26','24.15.0 minimum'];
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const requireThat=(condition,message)=>assert.ok(condition,message);
const shardIndices=Array.from({length:WINDOWS_SHARD_COUNT},(_,i)=>i+1);
const expectedNames=(attempt)=>labels.flatMap(label=>shardIndices.map(shard=>'hb-windows-shard-'+label+'-'+shard+'-'+attempt)).sort();

export function verifyWindowsReceipts(entries,rows,provenance){
  const {commit,runId,runAttempt}=provenance;
  requireThat(/^[a-f0-9]{40}$/.test(commit??'')&&/^\d+$/.test(runId??'')&&/^\d+$/.test(runAttempt??''),'Invalid current hosted provenance');
  const groups=partition(rows,WINDOWS_SHARD_COUNT),digest=createHash('sha256').update(JSON.stringify(groups)).digest('hex');
  requireThat(same(entries.map(entry=>entry.name).sort(),expectedNames(runAttempt)),'Missing, duplicate or unexpected Windows shard receipt');
  let fileResults=0;
  for(const label of labels){
    const observed=[];
    let versionSeen;
    for(const shard of shardIndices){
      const name='hb-windows-shard-'+label+'-'+shard+'-'+runAttempt;
      const records=entries.find(entry=>entry.name===name).records;
      const planned=groups[shard-1].files;
      requireThat(Array.isArray(records)&&records.length===planned.length+2,'Incorrect Windows shard record count');
      const [header,plan,...results]=records;
      const version=header?.nodeVersion;
      const versionOK=label==='24.15.0 minimum'?version==='v24.15.0':typeof version==='string'&&new RegExp('^v'+label+'\\.\\d+\\.\\d+$').test(version)&&(label!=='24'||Number(version.split('.')[1])>=15);
      requireThat(header?.kind==='windows-test-shard-provenance'&&header.commit===commit&&header.runId===runId&&header.runAttempt===runAttempt&&header.nodeLabel===label&&header.shard===shard&&versionOK,'Windows shard provenance or version mismatch');
      requireThat(versionSeen===undefined||versionSeen===version,'Windows shards did not use the same actual Node version');
      versionSeen=version;
      requireThat(plan?.kind==='windows-test-shard-plan'&&plan.digest===digest&&plan.totalFiles===rows.length&&plan.shard===shard&&same(plan.groups,groups)&&same(plan.selected,planned)&&(plan.concurrency===1||plan.concurrency===2),'Windows shard plan differs from independently recomputed source partition');
      const waves=executionWaves(planned,plan.concurrency);
      requireThat(same(plan.executionWaves,waves),'Windows shard execution waves differ from independently recomputed process isolation');
      let offset=0;
      for(const wave of waves){
        requireThat(same(results.slice(offset,offset+wave.length).map(row=>row?.file).sort(),[...wave].sort()),'Windows shard completed out of scheduled execution wave');
        offset+=wave.length;
      }
      requireThat(results.every(row=>row?.kind==='windows-test-file-result'&&typeof row.file==='string'&&row.passed===true&&row.exitCode===0&&row.signal===null),'Missing or failed Windows test file result');
      const actual=results.map(row=>row.file);
      requireThat(same([...actual].sort(),[...planned].sort()),'Observed Windows test file results differ from exact shard');
      observed.push(...actual);fileResults+=actual.length;
    }
    requireThat(same(observed.sort(),rows.map(row=>row.path).sort()),'Windows Node version lacks exact disjoint complete test file coverage');
  }
  return {status:'passed',digest,versions:labels.length,shards:entries.length,filesPerVersion:rows.length,fileResults};
}

function main(){
  const [directory,...extra]=process.argv.slice(2);
  requireThat(typeof directory==='string'&&extra.length===0,'Expected exact downloaded receipt directory');
  const provenance={commit:process.env.GITHUB_SHA,runId:process.env.GITHUB_RUN_ID,runAttempt:process.env.GITHUB_RUN_ATTEMPT};
  requireThat(execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()===provenance.commit,'Aggregate checkout differs from hosted commit');
  requireThat(lstatSync(directory).isDirectory(),'Invalid receipt directory');
  const names=readdirSync(directory).sort();
  requireThat(same(names,expectedNames(provenance.runAttempt)),'Missing or unexpected exact Windows receipt directories');
  const entries=names.map(name=>{
    const dir=join(directory,name);
    requireThat(lstatSync(dir).isDirectory()&&same(readdirSync(dir),['windows-test-shard-receipt.jsonl']),'Invalid receipt artifact shape');
    const file=join(dir,'windows-test-shard-receipt.jsonl'),stat=lstatSync(file);
    requireThat(stat.isFile()&&stat.nlink===1&&stat.size>0&&stat.size<=262144,'Invalid or oversized Windows shard receipt');
    let records;
    try{records=readFileSync(file,'utf8').trimEnd().split(/\r?\n/).map(line=>JSON.parse(line));}
    catch{throw new Error('Malformed Windows shard receipt');}
    return {name,records};
  });
  const result=verifyWindowsReceipts(entries,sourceInventory(process.cwd()),provenance);
  console.log(JSON.stringify(result));
}
if(import.meta.main)main();
