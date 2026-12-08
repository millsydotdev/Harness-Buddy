import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approveSource, discoverRequiredSkill, installApprovedSkill } from './approved_sources.js';
import { applyPackageLifecycle, planPackageLifecycle } from './lifecycle.js';
import { resolveSkills } from './resolver.js';
import { SkillSessions } from './skill_sessions.js';
import { importSkills, installSource, previewSource, quarantineSkill, scanSkills, trustSkill, trustedSkill } from './skills.js';
import { readRegistry } from './store.js';

function temp(prefix = 'skill-manager-identity-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeSkill(root: string, folder: string, name: string, description: string, body: string, version?: string): string {
  const dir = join(root, folder);
  mkdirSync(dir, { recursive: true });
  const versionLine = version ? `version: ${version}\n` : '';
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n${versionLine}---\n\n# ${name}\n\n${body}\n`);
  return dir;
}

test('Rank 2: exact identity enforces shared-content disambiguation, SemVer range, quarantine, and tamper rejection', async () => {
  const base = temp();
  try {
    const home = join(base, 'home');
    const srcA = join(base, 'src-a');
    const srcB = join(base, 'src-b');
    makeSkill(srcA, 'shared-skill', 'shared-skill', 'Shared verification skill.', 'Same exact body for alias test.', '1.2.0');
    makeSkill(srcB, 'shared-skill', 'shared-skill', 'Shared verification skill.', 'Same exact body for alias test.', '1.2.0');
    const scanA = scanSkills(temp(), [{ path: srcA, harness: 'fixture-a' }]);
    const now = new Date().toISOString();
    scanA.skills[0]!.provenance = { sourceType: 'npm', canonicalSource: 'npm:@alpha/shared-skill', declaredVersion: '1.2.0', contentHash: scanA.skills[0]!.sha256, acquiredAt: now, verification: 'content-hash' };
    const scanB = scanSkills(temp(), [{ path: srcB, harness: 'fixture-b' }]);
    scanB.skills[0]!.provenance = { sourceType: 'npm', canonicalSource: 'npm:@beta/shared-skill', declaredVersion: '1.2.0', contentHash: scanB.skills[0]!.sha256, acquiredAt: now, verification: 'content-hash' };
    const v1 = importSkills(scanA, home).skills[0]!;
    importSkills(scanB, home);
    trustSkill(v1.id, home);

    const reg = readRegistry(home);
    const versions = reg.packageVersions.filter(item => item.contentId === v1.id);
    assert.equal(versions.length, 2);

    // Ambiguous display name across two namespaces fails honestly without silent substitution.
    const ambiguous = resolveSkills('run shared-skill checks', { home, requiredSkills: ['shared-skill'] });
    assert.equal(ambiguous.resolutionStatus, 'required-unavailable');
    assert.equal(ambiguous.requirements[0]?.reason, 'ambiguous-identity');

    // Selecting and pinning one logical identity disambiguates the alias cleanly.
    const chosenLogical = versions[0]!.logicalId;
    const selectPlan = planPackageLifecycle({ operation: 'select', logicalId: chosenLogical, contentId: v1.id }, home);
    applyPackageLifecycle({ operation: 'select', logicalId: chosenLogical, contentId: v1.id }, selectPlan.planId, home);
    const pinPlan = planPackageLifecycle({ operation: 'pin', logicalId: chosenLogical, contentId: v1.id }, home);
    applyPackageLifecycle({ operation: 'pin', logicalId: chosenLogical, contentId: v1.id }, pinPlan.planId, home);
    const resolvedByPin = resolveSkills('run shared-skill checks', { home, requiredSkills: ['shared-skill'] });
    assert.equal(resolvedByPin.resolutionStatus, 'exact-verified');
    assert.equal(resolvedByPin.requirements[0]?.logicalId, chosenLogical);

    // Incompatible SemVer range is rejected explicitly.
    const incompatible = resolveSkills('run shared-skill checks', { home, requiredSkills: [{ logicalId: chosenLogical, range: '>=2.0.0' }] });
    assert.equal(incompatible.resolutionStatus, 'required-unavailable');
    assert.ok(incompatible.requirements[0]?.reason);

    // Quarantined package cannot satisfy an exact requirement.
    quarantineSkill(v1.id, home);
    const quarantined = resolveSkills('run shared-skill checks', { home, requiredSkills: [{ logicalId: chosenLogical, contentId: v1.id }] });
    assert.equal(quarantined.resolutionStatus, 'required-unavailable');

    // Tampered file on disk fails integrity verification even after re-trusting a fresh skill.
    const srcTamper = join(base, 'src-tamper');
    makeSkill(srcTamper, 'tamper-skill', 'tamper-skill', 'Integrity check skill.', 'Original safe content.', '1.0.0');
    const tampered = importSkills(scanSkills(srcTamper, [{ path: srcTamper, harness: 'fixture' }]), home).skills.find(item => item.name === 'tamper-skill')!;
    trustSkill(tampered.id, home);
    writeFileSync(join(home, 'library', tampered.id, 'tamper-skill', 'SKILL.md'), '---\nname: tamper-skill\ndescription: Integrity check skill.\n---\n\nTampered!\n');
    const stale = resolveSkills('use tamper-skill', { home, requiredSkills: ['tamper-skill'] });
    assert.equal(stale.resolutionStatus, 'required-unavailable');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('Rank 2: session receipts reject missing, duplicate, out-of-order, and corrupt pages with honest incomplete state', () => {
  const sessions = new SkillSessions();
  const { sessionId } = sessions.start('proj-test');
  const fullPayload = JSON.stringify({ formatVersion: 1, id: 'demo--0123456789abcdef', name: 'demo', instructions: 'Step 1. Step 2. Step 3.' });
  const digest = createHash('sha256').update(fullPayload).digest('hex');
  const split = Math.floor(fullPayload.length / 2);
  const page1 = JSON.stringify({ formatVersion: 1, id: 'demo--0123456789abcdef', packageSha256: digest, offset: 0, totalCharacters: fullPayload.length, chunk: fullPayload.slice(0, split), complete: false, nextOffset: split });
  const page2 = JSON.stringify({ formatVersion: 1, id: 'demo--0123456789abcdef', packageSha256: digest, offset: split, totalCharacters: fullPayload.length, chunk: fullPayload.slice(split), complete: true, nextOffset: null });

  // Empty session reports no-reads and incomplete.
  assert.equal(sessions.status(sessionId).state, 'no-reads');
  assert.equal(sessions.status(sessionId).allReadsComplete, false);

  // Page 1 alone is partial, never complete.
  sessions.record(sessionId, 'skill_load_v1', { id: 'demo--0123456789abcdef', offset: 0 }, page1);
  assert.equal(sessions.status(sessionId).state, 'partial');
  assert.equal(sessions.status(sessionId).allReadsComplete, false);

  // Duplicate page 1 is rejected.
  assert.throws(() => sessions.record(sessionId, 'skill_load_v1', { id: 'demo--0123456789abcdef', offset: 0 }, page1), /offset order/);

  // Out-of-order/gap page is rejected.
  const gapPage = JSON.stringify({ formatVersion: 1, id: 'demo--0123456789abcdef', packageSha256: digest, offset: split + 2, totalCharacters: fullPayload.length, chunk: fullPayload.slice(split + 2), complete: true, nextOffset: null });
  assert.throws(() => sessions.record(sessionId, 'skill_load_v1', { id: 'demo--0123456789abcdef', offset: split + 2 }, gapPage), /offset order/);

  // Corrupt final chunk failing assembled checksum is rejected.
  const corruptChunk = `${fullPayload.slice(split, -1)}X`;
  const corruptPage2 = JSON.stringify({ formatVersion: 1, id: 'demo--0123456789abcdef', packageSha256: digest, offset: split, totalCharacters: fullPayload.length, chunk: corruptChunk, complete: true, nextOffset: null });
  assert.throws(() => sessions.record(sessionId, 'skill_load_v1', { id: 'demo--0123456789abcdef', offset: split }, corruptPage2), /checksum/);

  // Fresh session receiving page 1 then valid page 2 completes and verifies checksum.
  const { sessionId: cleanSession } = sessions.start('proj-test');
  sessions.record(cleanSession, 'skill_load_v1', { id: 'demo--0123456789abcdef', offset: 0 }, page1);
  sessions.record(cleanSession, 'skill_load_v1', { id: 'demo--0123456789abcdef', offset: split }, page2);
  const completed = sessions.status(cleanSession);
  assert.equal(completed.state, 'completed');
  assert.equal(completed.allReadsComplete, true);

  // Revocation and identity change override completed status.
  assert.equal(sessions.status(cleanSession, 0, 20, () => 'revoked').state, 'revoked');
  assert.equal(sessions.status(cleanSession, 0, 20, () => 'identity-changed').state, 'identity-changed');
});

test('Rank 3: missing-skill discovery separates discovery, preview, explicit install, stale rejection, and unavailable sources', async () => {
  const base = temp();
  try {
    const home = join(base, 'home');
    const catalog = join(base, 'approved-catalog');
    makeSkill(catalog, 'impeccable-ui', 'impeccable-ui', 'Precision UI craft review checklist.', 'Audit typography and spacing.', '1.4.0');
    makeSkill(catalog, 'antislop-style', 'antislop-style', 'Avoid generic UI slop patterns.', 'Keep layouts intentional.', '1.0.0');
    const source = approveSource(catalog, home);

    // 1. True missing skill -> exact candidate found with full review metadata, never auto-installed.
    const found = await discoverRequiredSkill('impeccable-ui', { home });
    assert.equal(found.status, 'exact-candidate-found');
    assert.equal(found.automaticInstall, false);
    assert.equal(readRegistry(home).skills.length, 0);
    const exactCandidate = found.candidates.find(item => item.name === 'impeccable-ui');
    assert.ok(exactCandidate);
    assert.equal(exactCandidate.requiredMatch, 'exact-name');
    assert.equal(exactCandidate.metadata.publisher, 'not-asserted');
    assert.equal(exactCandidate.metadata.license, 'not-declared');
    assert.equal(exactCandidate.metadata.destination, 'private-library-as-untrusted');
    assert.equal(exactCandidate.metadata.installation, 'separate-explicit-source-install');
    assert.match(exactCandidate.metadata.integrity.sha256, /^[a-f0-9]{64}$/);

    // 2. Near-miss query returns similar-candidates-only, never exact.
    const nearMiss = await discoverRequiredSkill('impeccable-design', { home, query: 'impeccable ui' });
    assert.equal(nearMiss.status, 'similar-candidates-only');
    assert.ok(nearMiss.candidates.every(item => item.requiredMatch === 'similar-only'));

    // 3. No catalog match returns no-candidate.
    const absent = await discoverRequiredSkill('quantum-compiler-xyz', { home });
    assert.equal(absent.status, 'no-candidate');
    assert.equal(absent.candidates.length, 0);

    // 4. Separate preview -> explicit install (remains untrusted) -> trust -> post-install verification.
    const preview = await previewSource(catalog);
    assert.ok(preview.valid.some(item => item.id === exactCandidate.id));
    const installed = await installApprovedSkill(source.id, exactCandidate.id, home);
    assert.equal(installed.runtimeTrust, 'untrusted');
    assert.throws(() => trustedSkill(installed.id, home));
    trustSkill(installed.id, home);
    assert.equal(trustedSkill(installed.id, home).skill.sha256, exactCandidate.sha256);

    // 5. Exact local trusted match short-circuits before approved sources.
    const localHit = await discoverRequiredSkill('impeccable-ui', { home });
    assert.equal(localHit.status, 'already-available');
    assert.equal(localHit.searchedSources, 0);

    // 6. Stale candidate change after discovery fails closed on installApprovedSkill.
    const staleDiscovery = await discoverRequiredSkill('antislop-style', { home });
    assert.equal(staleDiscovery.status, 'exact-candidate-found');
    const staleId = staleDiscovery.candidates.find(item => item.name === 'antislop-style')!.id;
    writeFileSync(join(catalog, 'antislop-style', 'SKILL.md'), '---\nname: antislop-style\ndescription: Modified after discovery.\n---\n\nChanged content!\n');
    await assert.rejects(() => installApprovedSkill(source.id, staleId, home));

    // 7. Unavailable / offline source reports source-unavailable without fabricating candidates.
    rmSync(catalog, { recursive: true, force: true });
    const offline = await discoverRequiredSkill('nonexistent-offline-skill', { home });
    assert.equal(offline.status, 'source-unavailable');
    assert.equal(offline.failedSources.length, 1);
    assert.equal(offline.candidates.length, 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
