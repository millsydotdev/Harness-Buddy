import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { evaluateAnswerChecks } from './evaluation.js';
import { deleteSkillFeedback, recentSkillFeedback, recordSkillFeedback } from './feedback.js';
import { recentSkillToolTraces } from './store.js';

test('answer feedback checks required and forbidden phrases without returning the answer', () => {
  assert.deepEqual(evaluateAnswerChecks('The patch was verified.', { mustContain: ['verified'], mustNotContain: ['guaranteed'] }), {
    status: 'pass', failedMustContain: [], matchedMustNotContain: []
  });
  assert.deepEqual(evaluateAnswerChecks('The patch is guaranteed.', { mustContain: ['verified'], mustNotContain: ['guaranteed'] }), {
    status: 'fail', failedMustContain: ['verified'], matchedMustNotContain: ['guaranteed']
  });
  assert.deepEqual(evaluateAnswerChecks(undefined, { mustContain: ['verified'] }), {
    status: 'not-evaluated', failedMustContain: [], matchedMustNotContain: []
  });
});

test('owner feedback persists only case, outcome, and answer-check results', () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-manager-feedback-'));
  try {
    const saved = recordSkillFeedback({
      caseId: 'review-01', runId: '123e4567-e89b-12d3-a456-426614174000', harness: 'claude',
      outcome: 'fail', answerCheckStatus: 'fail', failedMustContainCount: 1, matchedMustNotContainCount: 0
    }, home);
    assert.equal(saved.outcome, 'fail');
    assert.deepEqual(recentSkillFeedback(10, home), [saved]);
    assert.deepEqual(Object.keys(saved).sort(), ['answerCheckStatus', 'caseId', 'createdAt', 'failedMustContainCount', 'harness', 'id', 'matchedMustNotContainCount', 'outcome', 'runId'].sort());
    assert.equal(deleteSkillFeedback(saved.id, home), true);
    assert.deepEqual(recentSkillFeedback(10, home), []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('owner feedback rejects malformed case IDs and criterion counts', () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-manager-feedback-'));
  try {
    assert.throws(() => recordSkillFeedback({ caseId: '../private', harness: 'codex', outcome: 'pass', answerCheckStatus: 'not-evaluated', failedMustContainCount: 0, matchedMustNotContainCount: 0 }, home), /Invalid skill feedback/);
    assert.throws(() => recordSkillFeedback({ caseId: 'valid-01', harness: 'codex', outcome: 'pass', answerCheckStatus: 'fail', failedMustContainCount: 11, matchedMustNotContainCount: 0 }, home), /Invalid skill feedback/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('MCP records explicit owner feedback without retaining answer text or criteria', () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-manager-feedback-mcp-'));
  try {
    const messages = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'skill_feedback', arguments: { caseId: 'review-case-01', outcome: 'fail', answer: 'Sensitive answer that must not persist.', answerChecks: { mustContain: ['absent'], mustNotContain: ['Sensitive'] } } } }
    ];
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'mcp', 'serve', '--admin'], { encoding: 'utf8', input: `${messages.map(message => JSON.stringify(message)).join('\n')}\n`, env: { ...process.env, SKILL_MANAGER_HOME: home } });
    assert.equal(result.status, 0, result.stderr);
    const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line) as { id?: number; result?: { tools?: { name: string }[]; content?: { text: string }[] } });
    assert.ok(replies.find(reply => reply.id === 2)?.result?.tools?.some(tool => tool.name === 'skill_feedback'));
    const response = JSON.parse(replies.find(reply => reply.id === 3)?.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>;
    assert.deepEqual(response, { caseId: 'review-case-01', outcome: 'fail', answerCheckStatus: 'fail', failedMustContainCount: 1, matchedMustNotContainCount: 1, answerStored: false, criteriaStored: false });
    const [feedback] = recentSkillFeedback(10, home);
    assert.equal(feedback?.harness, 'claude');
    assert.ok(!JSON.stringify(feedback).includes('Sensitive'));
    const traces = recentSkillToolTraces(10, home);
    assert.ok(!JSON.stringify(traces).includes('Sensitive answer'));
    const listed = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'feedback', 'list', '--json'], { encoding: 'utf8', env: { ...process.env, SKILL_MANAGER_HOME: home } });
    assert.equal(listed.status, 0, listed.stderr);
    assert.equal(JSON.parse(listed.stdout)[0].caseId, 'review-case-01');
    const deleted = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'feedback', 'delete', feedback!.id, '--json'], { encoding: 'utf8', env: { ...process.env, SKILL_MANAGER_HOME: home } });
    assert.equal(deleted.status, 0, deleted.stderr);
    assert.deepEqual(JSON.parse(deleted.stdout), { deleted: true });
  } finally { rmSync(home, { recursive: true, force: true }); }
});
