import { createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(value).digest('hex');
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

// Invoke only in the trusted local orchestrator, using its own isolated profile
// observations and a fresh MCP client status result. Do not accept a submitted
// manifest, a provider/model assertion, or a persisted receipt row as proof.
export function checkBenchmarkPrelude({ expected, treatment, control }) {
  const reject = reason => ({ verified: false, reason, attribution: 'unverified' });
  if (!treatment || !control || !expected) return reject('missing-prelude');
  const {runId, caseId, contentId, logicalId, instructionSha256, packageSha256, registryRevision} = expected;
  if (!uuid.test(runId) || treatment.runId !== runId || control.runId !== runId ||
      !caseId || treatment.caseId !== caseId || control.caseId !== caseId ||
      treatment.arm !== 'treatment' || control.arm !== 'control') return reject('wrong-run-case-or-arm');
  if (!treatment.profileId || !control.profileId || treatment.profileId === control.profileId ||
      control.harnessBuddyConfigured !== false || control.preludeObserved !== false ||
      control.recordedReceiptCount !== 0 || control.inheritedConfig !== false) return reject('control-not-isolated');
  if (treatment.harnessBuddyConfigured !== true || treatment.inheritedConfig !== false) return reject('treatment-not-isolated');
  const {sessionId, status, packageText, deliveryOrdinal, workStartOrdinal} = treatment;
  if (!uuid.test(sessionId) || sessionId !== expected.sessionId ||
      !Number.isSafeInteger(deliveryOrdinal) || !Number.isSafeInteger(workStartOrdinal) ||
      deliveryOrdinal < 0 || deliveryOrdinal >= workStartOrdinal) return reject('late-or-wrong-session');
  if (!status || status.state !== 'complete-closure' || status.requirementsComplete !== true ||
      status.allReadsComplete !== true || status.complete !== true ||
      status.requirements?.registryRevision !== registryRevision ||
      !Array.isArray(status.requirements?.roots) ||
      !status.requirements.roots.some(root => root.logicalId === logicalId && root.contentId === contentId))
    return reject('delivery-incomplete-or-no-longer-authorized');
  if (typeof packageText !== 'string' || digest(packageText) !== packageSha256 ||
      !Array.isArray(status.reads) || !status.reads.some(read => read.kind === 'package' && read.skillId === contentId &&
        read.logicalId === logicalId && read.sha256 === packageSha256 && read.complete === true &&
        read.authorization === 'authorized' && read.totalCharacters === packageText.length &&
        read.receivedCharacters === packageText.length)) return reject('package-mismatch');
  let loaded;
  try { loaded = JSON.parse(packageText); } catch { return reject('package-mismatch'); }
  if (loaded.id !== contentId || loaded.logicalId !== logicalId ||
      typeof loaded.instructions !== 'string' || digest(loaded.instructions) !== instructionSha256)
    return reject('instruction-mismatch');
  return {verified:true, reason:null, attribution:'guidance-delivered-to-runner', modelApplied:false,
    runtimeComparisonEligible:false, instructionSha256, packageSha256};
}
