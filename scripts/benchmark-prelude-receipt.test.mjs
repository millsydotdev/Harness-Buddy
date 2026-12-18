import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { checkBenchmarkPrelude } from './benchmark-prelude-receipt.mjs';
const digest = text => createHash('sha256').update(text).digest('hex');

function offlineFixture() {
  const runId=randomUUID(), sessionId=randomUUID(), caseId='trial-01', logicalId='pkg--'+'c'.repeat(32);
  const contentId='fixture--'+'d'.repeat(16);
  const instructions='Follow the fixture verification.\nUnicode: café 📎.\n';
  const packageText=JSON.stringify({id:contentId, logicalId, instructions});
  const packageSha256=digest(packageText), instructionSha256=digest(instructions);
  const registryRevision='fixture-revision';
  return {
    expected:{runId,sessionId,caseId,logicalId,contentId,packageSha256,instructionSha256,registryRevision},
    treatment:{
      runId,sessionId,caseId, arm:'treatment', profileId:randomUUID(), inheritedConfig:false,
      harnessBuddyConfigured:true, packageText, deliveryOrdinal:3, workStartOrdinal:4,
      status:{ state:'complete-closure',requirementsComplete:true,allReadsComplete:true,complete:true,
        requirements:{registryRevision,roots:[{logicalId,contentId}]}, reads:[{
          kind:'package',skillId:contentId,logicalId,sha256:packageSha256,authorization:'authorized',
          complete:true,totalCharacters:packageText.length,receivedCharacters:packageText.length,
        }] },
    },
    control:{runId,caseId,arm:'control',profileId:randomUUID(),inheritedConfig:false,
      harnessBuddyConfigured:false,preludeObserved:false,recordedReceiptCount:0},
  };
}

test('offline positive receipt shape classifies pre-work delivery, not model use or an impact result', () => {
  const example=offlineFixture();
  const result=checkBenchmarkPrelude(example);
  assert.equal(result.verified,true);
  assert.equal(result.attribution,'guidance-delivered-to-runner');
  assert.equal(result.modelApplied,false);
  assert.equal(result.runtimeComparisonEligible,false);
});

test('fails closed for missing, late, wrong case/arm, revoked, incomplete, tampered or control leakage', () => {
  for (const [edit, reason] of [
    [f=>delete f.treatment, 'missing-prelude'],
    [f=>f.treatment.deliveryOrdinal=f.treatment.workStartOrdinal, 'late-or-wrong-session'],
    [f=>f.treatment.sessionId=randomUUID(), 'late-or-wrong-session'],
    [f=>f.treatment.arm='control', 'wrong-run-case-or-arm'],
    [f=>f.treatment.caseId='other', 'wrong-run-case-or-arm'],
    [f=>f.treatment.status.state='revoked', 'delivery-incomplete-or-no-longer-authorized'],
    [f=>f.treatment.status.requirements.registryRevision='different', 'delivery-incomplete-or-no-longer-authorized'],
    [f=>f.treatment.status.reads[0].receivedCharacters--, 'package-mismatch'],
    [f=>f.treatment.packageText=f.treatment.packageText.replace('café','cafe'), 'package-mismatch'],
    [f=>f.expected.instructionSha256='a'.repeat(64), 'instruction-mismatch'],
    [f=>f.control.recordedReceiptCount=1, 'control-not-isolated'],
    [f=>f.control.profileId=f.treatment.profileId, 'control-not-isolated'],
  ]) {
    const f=offlineFixture();
    edit(f);
    assert.deepEqual(checkBenchmarkPrelude(f),{verified:false,reason,attribution:'unverified'});
  }
});
