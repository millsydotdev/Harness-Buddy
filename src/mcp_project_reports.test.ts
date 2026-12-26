import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { SkillSessions, listCompletedSkillReceipts } from './skill_sessions.js';
import { buildSessionReplay } from './flight_recorder.js';
import { buildProjectTelemetrySummary } from './telemetry.js';
import { projectStatus } from './project.js';
import { recordAuditEvent } from './security_guard.js';
import { writeRegistry } from './store.js';

test('project-only MCP reports cannot disclose receipts or audits of sibling or unscoped sessions', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-project-reports-')));
  try {
    const a = join(root, 'a'), b = join(root, 'b'), home = join(root, 'library');
    mkdirSync(a); mkdirSync(b);
    writeRegistry({ version: 4, skills: [], capabilities: [], packageVersions: [] }, home);
    const aId = projectStatus(a).projectId, bId = projectStatus(b).projectId;
    let now = Date.now();
    const sessions = new SkillSessions(() => now++, home);
    const record = (projectId: string | undefined, name: string) => {
      const session = sessions.start(projectId);
      const instructions = `Fixture for ${name}`;
      const id = `${name}--0123456789abcdef`;
      sessions.recordDelivery(session.sessionId, { id }, { kind: 'instructions', skillId: id, sha256: createHash('sha256').update(instructions).digest('hex'), totalCharacters: instructions.length, offset: 0, deliveredCharacters: instructions.length });
      return session.sessionId;
    };
    const aSession = record(aId, 'alpha-fixture');
    const bSession = record(bId, 'beta-fixture');
    record(undefined, 'unscoped-fixture');
    // SQL project filtering happens before the limit, even though A is oldest.
    assert.deepEqual(listCompletedSkillReceipts({ home, projectId: aId, limit: 1 }).map(row => row.sessionId), [aSession]);
    for (const [path, reason] of [[a, 'Alpha audit'], [b, 'Beta audit']] as const) recordAuditEvent({ projectPath: path, harness: 'fixture', category: 'pre-tool', action: 'fixture', decision: 'deny', reason, home });
    const replay = buildSessionReplay({ projectPath: a, projectOnly: true, home });
    const rendered = JSON.stringify(replay);
    assert.ok(rendered.includes('alpha-fixture')); assert.ok(rendered.includes('Alpha audit'));
    assert.doesNotMatch(rendered, /beta-fixture|unscoped-fixture|Beta audit/);
    assert.equal(replay.coverage?.scope, 'project');
    assert.equal(buildSessionReplay({ projectPath: a, projectOnly: true, sessionId: bSession, home }).events.length, 0);
    const telemetry = buildProjectTelemetrySummary({ projectPath: a, home });
    assert.equal(telemetry.scope, 'project');
    assert.deepEqual(telemetry.completedReceipts, { observed: 1, limitReached: false });
    assert.equal((telemetry.guardrails as { totalAuditEvents: number }).totalAuditEvents, 1);
    assert.equal(telemetry.harnessUsage, null); assert.equal(telemetry.hookDeliveries, null); assert.equal(telemetry.toolCalls, null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
