import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { createInterface } from 'node:readline';
import { globSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// The ordinary npm test command builds and runs these exact two globs.
// Source-size weights are only scheduling hints; no test is filtered out.
// Large observed Windows files use conservative measured lower bounds.
export const patterns = Object.freeze(['dist/*.test.js', 'scripts/*.test.mjs']);
// Scheduling units approximate seconds; this is not an execution timeout or
// a test assertion. Completed c5a3080 Windows run 51894594183 timings use
// 25% headroom, censored lower bounds 50%, rounded up to a minute. The
// split skills families remain estimates until whole native runs complete.
// All actual test files remain mandatory, whatever their estimated weight.
export const WINDOWS_SHARD_COUNT = 12;
const PACKAGE_GATE_RESERVE = 1200;
const heavy = {
  'dist/antigravity_gemini_integration.test.js': 1260,
  'dist/antigravity_rule.test.js': 600,
  'dist/approved_sources.test.js': 960,
  'dist/bundles_memory_companion.test.js': 2760,
  'dist/cli-ux.test.js': 180,
  'dist/companion_packs.test.js': 2760,
  'dist/cursor_project_rule.test.js': 960,
  'dist/dependencies.test.js': 1,
  'dist/gemini_skill_namespace.test.js': 1200,
  'dist/github_catalogue.test.js': 1,
  'dist/harness_independence.test.js': 180,
  'dist/lifecycle.test.js': 360,
  'dist/lsp_guard_goals.test.js': 720,
  'dist/maintenance_isolated_recovery.test.js': 1020,
  'dist/native_drift_privacy.test.js': 180,
  // Windows Node 24/26 runs 51966468426 completed this exclusive file in
  // 27.5/28.3 minutes. Use a 35-minute scheduling estimate so it starts near
  // the beginning of its shard instead of being stranded behind other long
  // suites; this changes placement only, never coverage or execution limits.
  'dist/native_workflow.test.js': 2100,
  'dist/opencode_native_definition.test.js': 1380,
  'dist/phase1_proxy_pool.test.js': 420,
  'dist/phase3_blueprints_lint_http.test.js': 120,
  'dist/phase4_ui_telemetry_sync.test.js': 120,
  'dist/phase5_guardrails_pool.test.js': 60,
  'dist/phase6_native_secrets_sigs.test.js': 1080,
  'dist/phase7_ui_sync_http.test.js': 120,
  'dist/pi_prompt.test.js': 120,
  'dist/pi_rule.test.js': 1260,
  'dist/project.test.js': 720,
  'dist/registrations.test.js': 240,
  'dist/reviewed_candidate_intake.test.js': 240,
  'dist/skill_inventory.test.js': 240,
  'dist/skills-evaluation.test.js': 1200,
  'dist/skills-gateways.test.js': 1500,
  'dist/skills-hooks.test.js': 1000,
  'dist/skills-journal.test.js': 1800,
  'dist/skills-mcp-retrieval.test.js': 1800,
  'dist/skills-native-catalogue.test.js': 1800,
  'dist/skills-native-wiring.test.js': 1800,
  'dist/skills-package-identity.test.js': 900,
  'dist/skills-portable.test.js': 1800,
  'dist/skills-receipts.test.js': 600,
  'dist/skills-trust-sources.test.js': 900,
  'dist/skills.test.js': 1000,
  'dist/tasks_context_native.test.js': 540,
  'dist/tui.test.js': 60,
  'dist/windows_acl.test.js': 1500,
};
const compare = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const normalized = path => path.replaceAll('\\', '/');
function exactFiles(root, globs) {
  const files = globSync(globs, { cwd: root }).map(normalized).sort(compare);
  assert.equal(new Set(files.map(path => path.toLowerCase())).size, files.length, 'Ambiguous test inventory');
  for (const path of files) assert.ok(lstatSync(join(root,path)).isFile(), 'Nonregular test inventory entry');
  return files;
}

export function sourceInventory(root) {
  const sources=exactFiles(root, ['src/*.test.ts', patterns[1]]);
  assert.ok(sources.some(path=>path.startsWith('src/')) && sources.some(path=>path.startsWith('scripts/')), 'Empty compiled or script test source inventory');
  return sources.map(source => {
    const path = source.startsWith('src/') ? source.replace(/^src\//,'dist/').replace(/\.ts$/,'.js') : source;
    // Checkout CRLF conversion must not influence the partition.
    const normalizedBytes = Buffer.byteLength(readFileSync(join(root,source),'utf8').replaceAll('\r\n','\n'));
    return {path, weight: Math.max(1, Math.ceil(normalizedBytes/50), heavy[path] ?? 0)};
  }).sort((a,b)=>compare(a.path,b.path));
}

export function inventory(root) {
  const files = exactFiles(root, patterns);
  const rows=sourceInventory(root);
  assert.deepEqual(files,rows.map(row=>row.path),'Build did not produce the exact test source inventory');
  return rows;
}

export function partition(rows, total) {
  assert.equal(total,WINDOWS_SHARD_COUNT,'Windows CI requires exactly twelve test shards');
  assert.ok(rows.length >= total, 'Insufficient test inventory');
  assert.equal(new Set(rows.map(row=>row.path)).size,rows.length,'Duplicate input inventory');
  for(const row of rows) assert.ok(typeof row.path==='string' && Number.isSafeInteger(row.weight) && row.weight>0,'Invalid test weight');
  const groups = Array.from({length:total},(_,index)=>({index:index+1,weight:index===total-1?PACKAGE_GATE_RESERVE:0,files:[]}));
  // Reserve some weight for the unchanged package/audit/governance gates on
  // the final shard. Longest estimated jobs first, deterministic tie-breaking.
  for(const row of [...rows].sort((a,b)=>b.weight-a.weight||compare(a.path,b.path))){
    const group=groups.find(candidate=>candidate.files.length===0)??[...groups].sort((a,b)=>a.weight-b.weight||a.index-b.index)[0];
    group.files.push(row.path);
    group.weight+=row.weight;
  }
  for(const group of groups) assert.ok(group.files.length,'Empty test shard');
  const all=groups.flatMap(group=>group.files).sort(compare);
  assert.deepEqual(all,rows.map(row=>row.path).sort(compare),'Shard union differs from exact full test inventory');
  assert.equal(new Set(all).size,all.length,'Overlapping test shards');
  return groups;
}

export function selected(groups,index,total) {
  assert.equal(total,WINDOWS_SHARD_COUNT,'Windows CI requires exactly twelve test shards');
  assert.ok(Number.isSafeInteger(index)&&index>=1&&index<=total,'Invalid Windows shard index');
  assert.equal(groups.length,total,'Invalid Windows shard count');
  return groups[index-1].files;
}

// Actual Node24 hosted run 51966468426 shard 4 contained a 27-minute
// native-workflow test alongside hook/registration/MCP process failures.
// Reserve one physical runner slot for these process/ACL-heavy fixtures;
// intentional child concurrency inside a test file is unchanged.
const exclusiveProcessFiles = new Set([
  'dist/native_workflow.test.js',
  'dist/skills-hooks.test.js',
  'dist/mcp_harness_attribution.test.js',
  'scripts/mcp-tool-matrix.test.mjs',
  'dist/registrations.test.js',
  'dist/windows_acl.test.js',
]);
export function executionWaves(files, concurrency) {
  assert.ok(Number.isSafeInteger(concurrency)&&concurrency>=1&&concurrency<=2,'Invalid test worker bound');
  assert.equal(new Set(files).size,files.length,'Duplicate selected file');
  const waves=[];
  for(const file of files){
    if(exclusiveProcessFiles.has(file)){
      waves.push([file]);
      continue;
    }
    const previous=waves.at(-1);
    if(previous&&previous.length<concurrency&&!exclusiveProcessFiles.has(previous[0]))previous.push(file);
    else waves.push([file]);
  }
  assert.deepEqual(waves.flat(),files,'Execution waves differ from exact selected files');
  return waves;
}

export async function runPartition(files, runFile, concurrency) {
  const waves=executionWaves(files,concurrency);
  const results=[];
  for(const wave of waves){
    const completed=await Promise.all(wave.map(async file=>{
      try{return await runFile(file)===true;}
      catch{return false;}
    }));
    results.push(...completed);
  }
  assert.equal(results.filter(result=>typeof result==='boolean').length,files.length,'Missing test file result');
  return results.every(Boolean);
}

function runNativeFile(file,root) {
  return new Promise(resolveResult=>{
    console.log('Windows test file: '+file);
    const child=spawn(process.execPath,['--test','--test-reporter=tap',file],{cwd:root,stdio:['ignore','pipe','pipe'],shell:false});
    // Per-file TAP, streamed as the child emits it. Prefix identifies each
    // file if independent children run concurrently; no buffered reporter
    // at the overall shard can withhold an already completed failure.
    for(const stream of [child.stdout,child.stderr]){
      const lines=createInterface({input:stream,crlfDelay:Infinity});
      lines.on('line',line=>console.log('['+file+'] '+line));
    }
    let spawnFailed=false;
    child.on('error',()=>{spawnFailed=true;console.error('Windows test process failed to start: '+file);});
    child.on('close',(code,signal)=>{
      const passed=!spawnFailed&&signal===null&&code===0;
      console.log(JSON.stringify({kind:'windows-test-file-result',file,passed,exitCode:code,signal}));
      resolveResult(passed);
    });
  });
}

async function main() {
  const [shard, count, ...extra] = process.argv.slice(2);
  assert.equal(extra.length,0,'Unexpected shard arguments');
  assert.ok(/^(?:[1-9]|1[0-2])$/.test(shard??'') && count===String(WINDOWS_SHARD_COUNT),'Invalid Windows shard invocation');
  // Never claim a Windows qualification through a POSIX host or fake env.
  assert.equal(process.platform,'win32','Windows CI shard requires native Windows');
  const root=process.cwd();
  const rows=inventory(root), groups=partition(rows,Number(count));
  const files=selected(groups,Number(shard),Number(count));
  const plan=JSON.stringify(groups);
  const digest=createHash('sha256').update(plan).digest('hex');
  // Paths are repository-relative test filenames only. A matching digest
  // across all twelve jobs gives an independently auditable partition receipt.
  const concurrency=Math.min(2,Math.max(1,availableParallelism()-1));
  console.log(JSON.stringify({kind:'windows-test-shard-plan',digest,totalFiles:rows.length,groups,shard:Number(shard),selected:files,concurrency,executionWaves:executionWaves(files,concurrency)}));
  // Each test file keeps Node's normal isolated child process. Continue
  // independent files after a failure, but never promote a red shard.
  if(!await runPartition(files,file=>runNativeFile(file,root),concurrency))process.exitCode=1;
}

if(import.meta.main) await main();
