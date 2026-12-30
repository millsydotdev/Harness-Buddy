import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { approveLspServer, registerLspServer } from '../lsp.js';
import { diagnosticFreshnessLabel, filterAndSortProblems, projectProblemCounts, projectProblemItem, problemsMatchDocument, queryProjectProblems, type ProjectProblem } from './problems.js';

function fixture(run: (root: string, home: string) => Promise<void>): Promise<void> {
  const parent = mkdtempSync(join(tmpdir(), 'hb-tui-problems-'));
  const root = join(parent, 'project');
  const home = join(parent, 'home');
  mkdirSync(root); mkdirSync(home);
  return run(root, home);
}

function mockLsp(dir: string, marker?: string): string {
  const script = join(dir, 'mock-problems.mjs');
  writeFileSync(script, `
import { writeFileSync } from 'node:fs';
let buffer = Buffer.alloc(0);
const send = value => { const body = Buffer.from(JSON.stringify(value)); process.stdout.write(Buffer.concat([Buffer.from('Content-Length: '+body.length+'\\r\\n\\r\\n'),body])); };
process.stdin.on('data',chunk=>{ buffer=Buffer.concat([buffer,chunk]); while(true){ const split=buffer.indexOf('\\r\\n\\r\\n'); if(split<0)break; const match=/Content-Length:\\s*(\\d+)/i.exec(buffer.subarray(0,split).toString('ascii')); if(!match)break; const length=Number(match[1]); if(buffer.length<split+4+length)break; const msg=JSON.parse(buffer.subarray(split+4,split+4+length).toString('utf8')); buffer=buffer.subarray(split+4+length); ${marker ? `if(msg.method==='initialize')writeFileSync(${JSON.stringify(marker)},'started');` : ''} if(msg.method==='initialize')send({jsonrpc:'2.0',id:msg.id,result:{capabilities:{diagnosticProvider:{}}}}); else if(msg.method==='textDocument/diagnostic')send({jsonrpc:'2.0',id:msg.id,result:{kind:'full',items:[{severity:2,code:'W42',source:'fixture-lsp',range:{start:{line:2,character:4}},message:'fixture warning'},{severity:1,code:'E7',source:'fixture-lsp',range:{start:{line:0,character:1}},message:'fixture error'}]}}); else if(msg.method==='shutdown')send({jsonrpc:'2.0',id:msg.id,result:null}); else if(msg.method==='exit')process.exit(0); } });
`, { mode: 0o600 });
  return script;
}

function registerApproved(home: string, script: string, approve: boolean): void {
  const server = registerLspServer({ name: 'tui-problems-test', command: process.execPath, args: [script], extensions: ['.ts'], languageIds: { '.ts': 'typescript' }, home });
  if (approve) approveLspServer(server.name, server.sha256, home);
}

const sample: ProjectProblem[] = [
  { file: 'src/a.ts', line: 9, character: 2, severity: 2, code: 'W1', source: 'ts', message: 'warning' },
  { file: 'src/b.ts', line: 0, character: 0, severity: 1, code: 'E1', source: 'ts', message: 'error' },
  { file: 'src/a.ts', line: 2, character: 1, severity: 3, code: '', source: 'ts', message: 'info' }
];

test('Problems counts, severity filtering, sorting, labels, and safe file location items', () => {
  assert.deepEqual(projectProblemCounts(sample), { error: 1, warning: 1, information: 1, hint: 0, unspecified: 0 });
  assert.deepEqual(filterAndSortProblems(sample, 'all', 'severity').map(item => item.severity), [1, 2, 3]);
  assert.deepEqual(filterAndSortProblems(sample, 'all', 'file').map(item => item.line), [2, 9, 0]);
  assert.equal(filterAndSortProblems(sample, 'warning', 'severity').length, 1);
  assert.equal(diagnosticFreshnessLabel('pull-current'), 'Current · pull response');
  assert.match(diagnosticFreshnessLabel('unavailable'), /Unavailable/);
  const item = projectProblemItem(sample[0]!, 0);
  assert.equal(item.problemLocation?.file, 'src/a.ts');
  assert.match(item.title, /src\/a\.ts:10:3/);
});

test('Problems query uses the approved LSP diagnostics service scoped to the selected project file', async () => {
  await fixture(async (root, home) => {
    try {
      const script = mockLsp(root);
      const file = join(root, 'src.ts');
      writeFileSync(file, 'const answer = 1;\n');
      registerApproved(home, script, true);
      const result = await queryProjectProblems(root, 'src.ts', home);
      assert.equal(result.projectPath, root);
      assert.equal(result.filePath, 'src.ts');
      assert.equal(result.server, 'tui-problems-test');
      assert.equal(result.freshness, 'pull-current');
      assert.deepEqual(result.diagnostics.map(row => [row.severity, row.line, row.character]), [[2, 2, 4], [1, 0, 1]]);
      assert.equal(projectProblemCounts(result.diagnostics).error, 1);
    } finally { rmSync(join(root, '..'), { recursive: true, force: true }); }
  });
});

test('Problems query refuses an unapproved language server before launching it', async () => {
  await fixture(async (root, home) => {
    try {
      const marker = join(root, 'started.txt');
      const script = mockLsp(root, marker);
      writeFileSync(join(root, 'src.ts'), 'const answer = 1;\n');
      registerApproved(home, script, false);
      await assert.rejects(queryProjectProblems(root, 'src.ts', home), /No approved LSP server is registered/);
      assert.equal(existsSync(marker), false);
    } finally { rmSync(join(root, '..'), { recursive: true, force: true }); }
  });
});


test('Problems snapshot becomes stale when the same project file is reopened with changed text', () => {
  const snapshot = { projectPath: '/project', filePath: 'src/a.ts', server: 'fixture', freshness: 'pull-current' as const, diagnostics: sample, refreshedAt: 1 };
  const root = { dev: 1n, ino: 10n };
  assert.equal(problemsMatchDocument(snapshot, 'const value = 1;\n', '/project', 'src/a.ts', 'const value = 1;\n', root, root), true);
  assert.equal(problemsMatchDocument(snapshot, 'const value = 1;\n', '/project', 'src/a.ts', 'const value = 2;\n', root, root), false);
  assert.equal(problemsMatchDocument(snapshot, 'const value = 1;\n', '/other-project', 'src/a.ts', 'const value = 1;\n', root, root), false);
  assert.equal(problemsMatchDocument(snapshot, 'const value = 1;\n', '/project', 'src/b.ts', 'const value = 1;\n', root, root), false);
  assert.equal(problemsMatchDocument(snapshot, 'const value = 1;\n', '/project', 'src/a.ts', 'const value = 1;\n', root, { dev: 1n, ino: 11n }), false);
  assert.equal(problemsMatchDocument(snapshot, 'const value = 1;\n', '/project', 'src/a.ts', 'const value = 1;\n', root, null), false);
  assert.equal(problemsMatchDocument(snapshot, 'const value = 1;\n', '/project', 'src/a.ts', 'const value = 1;\n', root, root, true), false, 'disk diagnostics do not claim freshness for a dirty in-memory draft');
});
