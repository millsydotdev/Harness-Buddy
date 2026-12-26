import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, unlinkSync } from 'node:fs';
import { writePrivateNewFile } from './windows_acl.js';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAuthoredSkill, trustSkill, setSkillPermission } from './skills.js';
import { searchIndex, searchTrustedSkills } from './store.js';
import { temp } from './skills.test-helper.js';

test('trusted text and metadata retrieval share one real qualified SQLite read transaction', t => {
  const home = join(temp(),'search-one-snapshot');
  const exact = createAuthoredSkill('snapshot-target','Snapshot routing','Exact authored snapshot marker.',home);
  const partial = createAuthoredSkill('partial-routing','Partial routing','Partial marker, source guidance.',home);
  const denied = createAuthoredSkill('snapshot-denied','Snapshot routing','Exact authored snapshot marker.',home);
  for (const row of [exact,partial]) trustSkill(row.id,home);
  const query='snapshot routing marker';
  const warm=searchTrustedSkills(query,10,home);
  assert.ok(warm.some(row=>row.id===exact.id));
  assert.ok(warm.some(row=>row.id===partial.id));
  assert.ok(!warm.some(row=>row.id===denied.id));
  const originalExec=DatabaseSync.prototype.exec;
  const originalPrepare=DatabaseSync.prototype.prepare;
  const starts: DatabaseSync[]=[];
  const queries: {owner:DatabaseSync;kind:string}[]=[];
  const exec=t.mock.method(DatabaseSync.prototype,'exec',function(this:DatabaseSync,sql:string){
    if(sql==='BEGIN;')starts.push(this);
    return originalExec.call(this,sql);
  });
  let blockFinalAuthority=false;
  const marker=join(home,'restore-incomplete.json');
  const prepare=t.mock.method(DatabaseSync.prototype,'prepare',function(this:DatabaseSync,sql:string){
    if(sql.includes('skill_search MATCH ?'))queries.push({owner:this,kind:'fts'});
    if(sql.includes('lower(s.name) LIKE ?')){
      queries.push({owner:this,kind:'metadata'});
      // Real authored private marker at the exact boundary between FTS and
      // metadata. Perform the actual SQLite query, then its normal revision
      // fence must refuse the entire response. No fake SQL/ACL result.
      if(blockFinalAuthority&&!existsSync(marker))writePrivateNewFile(marker,'{}');
    }
    return originalPrepare.call(this,sql);
  });
  try{
    assert.deepEqual(searchTrustedSkills(query,10,home),warm);
    assert.equal(starts.length,1,'one actual read transaction across both searches');
    assert.ok(queries.some(row=>row.kind==='fts'));
    assert.ok(queries.some(row=>row.kind==='metadata'));
    assert.ok(queries.every(row=>row.owner===starts[0]),'all actual queries used the same admitted SQLite handle');
    starts.length=0;queries.length=0;blockFinalAuthority=true;
    assert.throws(()=>searchTrustedSkills(query,10,home),/Incomplete isolated restore/);
    assert.ok(existsSync(marker));
    assert.equal(starts.length,1);
    assert.ok(queries.some(row=>row.kind==='fts')&&queries.some(row=>row.kind==='metadata'));
    assert.ok(queries.every(row=>row.owner===starts[0]));
  }finally{
    exec.mock.restore();prepare.mock.restore();
    if(existsSync(marker))unlinkSync(marker);
  }
  // Actual authority recovery and existing permission denial remain intact.
  assert.deepEqual(searchTrustedSkills(query,10,home),warm);
  setSkillPermission(exact.id,'instructionLoading',false,home);
  assert.ok(!searchTrustedSkills(query,10,home).some(row=>row.id===exact.id));
  assert.ok(!searchIndex(query,10,home,true).some(row=>row.id===exact.id));
  assert.equal(searchTrustedSkills(query,1,home).length,1);
});
