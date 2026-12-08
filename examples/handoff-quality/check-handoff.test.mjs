import assert from 'node:assert/strict';
import test from 'node:test';
import { checkHandoff } from './check-handoff.mjs';

const base = 'a'.repeat(40), candidate = 'b'.repeat(40);
const req = { id: 'ui-onboarding', outcome: 'Welcome actions are reachable by remote', proof: ['local','native','remote'] };
const result = (kind, overrides = {}) => ({ id: req.id, kind, status: 'pass', tested: candidate,
  observed: 'Independent fixture reproduced the requested behavior.', reference: 'evidence/' + kind, ...overrides });
const contract = (evidence = []) => ({ version: 1, task: 'Welcome', owner: 'Visual', base, candidate,
  harness: 'Codex Desktop pinned fixture', requirements: [req], evidence });

test('does not confuse local proof with native or published proof', () => {
  const r = checkHandoff(contract([result('local')]));
  assert.equal(r.status, 'open');
  assert.deepEqual(r.requirements[0].proof.map(x => x.status), ['pass','missing','missing']);
});
test('blocks stale proofs after the tested candidate changes', () => {
  const r = checkHandoff(contract([result('local', { tested: base }), result('native'), result('remote')]));
  assert.equal(r.status, 'open');
  assert.equal(r.requirements[0].proof[0].status, 'stale');
});
test('distinguishes blocked and not-run from passed', () => {
  const r = checkHandoff(contract([result('local'), result('native', { status: 'blocked' }), result('remote', { status: 'not-run' })]));
  assert.equal(r.status, 'open');
  assert.deepEqual(r.requirements[0].proof.map(x => x.status), ['pass','blocked','not-run']);
});
test('requires exact source IDs and rejects duplicate evidence instead of taking the last result', () => {
  assert.equal(checkHandoff(contract([result('local'), result('local', {status:'fail'})])).status, 'invalid');
  assert.equal(checkHandoff(contract([result('native', {id:'different-feature'})])).status, 'invalid');
});
test('does not echo submitted observations, references, or any unexpected field', () => {
  const r = checkHandoff(contract([result('local', {observed:'PRIVATE_UTIL_FIXTURE', reference:'secret-path'})]));
  assert.doesNotMatch(JSON.stringify(r), /PRIVATE_UTIL_FIXTURE|secret-path/);
  assert.equal(checkHandoff({...contract(), cmd: 'example'}).status, 'invalid');
});
test('marks a candidate ready only after every required kind passes for its exact SHA', () => {
  assert.equal(checkHandoff(contract(req.proof.map(kind => result(kind)))).status, 'ready');
});

test('rejects non-string requirement IDs and SHA-like numbers', () => {
  assert.equal(checkHandoff({...contract(), requirements: [{...req, id: 12}]}).status, 'invalid');
  assert.equal(checkHandoff({...contract(), base: 12}).status, 'invalid');
});
