import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyOpenCodePluginEvidence,
  resolveOpenCodePluginTarget,
  type OpenCodePluginAssociationEvidence,
} from './opencode-plugin-evidence.js';

const shaA = 'a'.repeat(64);
const shaB = 'b'.repeat(64);
const globalTarget = { scope: 'global' as const, path: '/user/custom-xdg/opencode/plugins/review-tools' };
const projectTarget = { scope: 'project' as const, path: '/work/project/.opencode/plugins/review-tools' };
const associationEvidence: OpenCodePluginAssociationEvidence = {
  packageName: 'review-tools', packageSha256: shaA, serverPluginId: 'review.tools', source: 'host-readback'
};

test('OpenCode plugin target uses the supplied XDG-aware path with an explicit global scope', () => {
  assert.deepEqual(resolveOpenCodePluginTarget([globalTarget], 'global'), { status: 'resolved', target: globalTarget });
  assert.deepEqual(resolveOpenCodePluginTarget([globalTarget]), { status: 'refused', reason: 'scope-required' });
});

test('OpenCode plugin target resolves an explicitly selected project scope', () => {
  assert.deepEqual(resolveOpenCodePluginTarget([globalTarget, projectTarget], 'project'), { status: 'resolved', target: projectTarget });
});

test('OpenCode plugin target refuses omitted scope when global and project both exist', () => {
  assert.deepEqual(resolveOpenCodePluginTarget([globalTarget, projectTarget]), { status: 'refused', reason: 'scope-required' });
  assert.deepEqual(resolveOpenCodePluginTarget([globalTarget], 'other' as never), { status: 'refused', reason: 'invalid-target' });
});

test('OpenCode plugin target refuses missing, duplicate, and non-absolute targets', () => {
  assert.deepEqual(resolveOpenCodePluginTarget([globalTarget], 'project'), { status: 'refused', reason: 'no-target' });
  assert.deepEqual(resolveOpenCodePluginTarget([globalTarget, globalTarget], 'global'), { status: 'refused', reason: 'ambiguous-target' });
  assert.deepEqual(resolveOpenCodePluginTarget([{ scope: 'global', path: 'relative/plugins' } as never], 'global'), { status: 'refused', reason: 'invalid-target' });
});

test('registration status distinguishes unobserved, absent, and same-name digest mismatch', () => {
  const base = { target: globalTarget, packageName: 'review-tools', packageSha256: shaA, associationEvidence };
  assert.equal(classifyOpenCodePluginEvidence(base).registered, 'unobserved');
  assert.equal(classifyOpenCodePluginEvidence({ ...base, registration: null }).registered, 'absent');
  const evidence = classifyOpenCodePluginEvidence({
    target: globalTarget, packageName: 'review-tools', packageSha256: shaA,
    registration: { packageName: 'review-tools', packageSha256: shaB },
    associationEvidence,
  });
  assert.equal(evidence.registered, 'mismatch');
});

test('same-name installed bytes with a different digest do not count as installed', () => {
  const evidence = classifyOpenCodePluginEvidence({
    target: projectTarget, packageName: 'review-tools', packageSha256: shaA, associationEvidence,
    installed: { targetPath: projectTarget.path, packageName: 'review-tools', packageSha256: shaB },
  });
  assert.equal(evidence.installed, 'mismatch');
  assert.equal(classifyOpenCodePluginEvidence({ target: projectTarget, packageName: 'review-tools', packageSha256: shaA }).installed, 'unobserved');
  assert.equal(classifyOpenCodePluginEvidence({ target: projectTarget, packageName: 'review-tools', packageSha256: shaA, installed: null }).installed, 'absent');
});

test('config state requires matching package, target, and separately supplied server plugin ID evidence', () => {
  const base = { target: globalTarget, packageName: 'review-tools', packageSha256: shaA, associationEvidence };
  assert.equal(classifyOpenCodePluginEvidence({ ...base, config: { targetPath: globalTarget.path, packageName: 'review-tools', serverPluginId: 'review.tools', enabled: true } }).configEnabled, 'enabled');
  assert.equal(classifyOpenCodePluginEvidence({ ...base, config: { targetPath: globalTarget.path, packageName: 'review-tools', serverPluginId: 'different.id', enabled: true } }).configEnabled, 'mismatch');
  assert.equal(classifyOpenCodePluginEvidence({ target: globalTarget, packageName: 'review-tools', packageSha256: shaA, config: { targetPath: globalTarget.path, packageName: 'review-tools', serverPluginId: 'review.tools', enabled: true } }).configEnabled, 'unverified');
  assert.equal(classifyOpenCodePluginEvidence({ ...base, associationEvidence: { ...associationEvidence, packageSha256: shaB }, config: { targetPath: globalTarget.path, packageName: 'review-tools', serverPluginId: 'review.tools', enabled: true } }).configEnabled, 'mismatch');
});

test('host loaded remains unobserved unless exact digest, scope target, and plugin ID evidence match', () => {
  const base = { target: globalTarget, packageName: 'review-tools', packageSha256: shaA, associationEvidence };
  assert.equal(classifyOpenCodePluginEvidence(base).hostLoaded, 'unobserved');
  assert.equal(classifyOpenCodePluginEvidence({ target: globalTarget, packageName: 'review-tools', packageSha256: shaA, host: { targetPath: globalTarget.path, packageName: 'review-tools', packageSha256: shaA, serverPluginId: 'review.tools', state: 'loaded' } }).hostLoaded, 'unverified');
  assert.equal(classifyOpenCodePluginEvidence({ ...base, host: { targetPath: globalTarget.path, packageName: 'review-tools', packageSha256: shaA, serverPluginId: 'review.tools', state: 'loaded' } }).hostLoaded, 'loaded');
  assert.equal(classifyOpenCodePluginEvidence({ ...base, host: { targetPath: globalTarget.path, packageName: 'review-tools', packageSha256: shaB, serverPluginId: 'review.tools', state: 'loaded' } }).hostLoaded, 'mismatch');
});

test('invalid package digest is rejected rather than treated as evidence', () => {
  assert.throws(() => classifyOpenCodePluginEvidence({ target: globalTarget, packageName: 'review-tools', packageSha256: 'not-a-digest' }), /Invalid OpenCode plugin evidence identity/);
});
