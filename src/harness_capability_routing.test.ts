import { activeGooseConfigDirectory } from './host_config_paths.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { importCapability, loadTrustedCapability, trustCapability } from './capabilities.js';
import { resolvePromptCapabilities } from './capability_routing.js';
import { codexGatewayConnected, connectCodex, connectUserGateways, HOOK_CONTEXT_BUDGET, resolvePromptContext } from './harness.js';
import { retrievalWorkflow } from './guidance.js';
import { dynamicToolNames, runtimeToolNames } from './tool_catalog.js';

test('prompt hooks deliver relevant trusted rules and workflows without loading unrelated or untrusted packages', () => {
  const root = mkdtempSync(join(tmpdir(), 'hb-capability-hook-'));
  try {
    const home = join(root, 'home');
    const add = (kind: 'rule' | 'workflow', name: string, description: string, body: string, trusted = true): string => {
      const source = join(root, name);
      mkdirSync(source);
      writeFileSync(join(source, `${name}.md`), body);
      const capability = importCapability(kind, source, { home, description });
      if (trusted) trustCapability(capability.id, home);
      return capability.id;
    };
    add('rule', 'migration-safety', 'Database migration rollback safety.', 'Check rollback before applying migrations.');
    add('workflow', 'migration-release', 'Database migration release and rollback procedure.', 'Verify the database migration rollback plan.');
    add('rule', 'shader-lighting', 'Blender shader lighting materials.', 'Unrelated lighting guidance.');
    add('rule', 'migration-untrusted', 'Database migration rollback safety.', 'Untrusted guidance must stay hidden.', false);

    for (const harness of ['codex', 'claude', 'gemini', 'antigravity']) {
      const result = resolvePromptContext('Implement database migrations with rollback safety and verify the migration release procedure.', home, undefined, harness);
      assert.ok(result, `${harness} must receive context`);
      assert.ok(result.context.includes('Check rollback before applying migrations.'), `${harness} must receive the rule`);
      assert.ok(result.context.includes('Verify the database migration rollback plan.'), `${harness} must receive the workflow`);
      assert.doesNotMatch(result.context, /Unrelated lighting guidance|Untrusted guidance/);
      assert.ok(result.estimatedTokens <= HOOK_CONTEXT_BUDGET);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('large guidance is offered by ID and changed packages are withheld', () => {
  const root = mkdtempSync(join(tmpdir(), 'hb-capability-integrity-'));
  try {
    const home = join(root, 'home');
    const source = join(root, 'database-migration');
    mkdirSync(source);
    writeFileSync(join(source, 'rule.md'), 'Migration rollback safety. '.repeat(500));
    const cap = importCapability('rule', source, { home, description: 'Database migration rollback safety.' });
    trustCapability(cap.id, home);
    const prompt = 'Implement database migration rollback safety and verify the release.';
    const result = resolvePromptContext(prompt, home, undefined, 'antigravity');
    assert.ok(result);
    assert.ok(result.context.includes('capability_load') && result.context.includes(cap.id));
    assert.ok(result.estimatedTokens <= HOOK_CONTEXT_BUDGET);
    writeFileSync(join(home, 'library/capabilities', cap.id, cap.name, 'rule.md'), 'Changed after trust.');
    assert.ok(!resolvePromptContext(prompt, home, undefined, 'antigravity')?.context.includes(cap.id));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('prompt routing rejects unrelated specialized rules that share generic terms', () => {
  const root = mkdtempSync(join(tmpdir(), 'hb-capability-relevance-'));
  try {
    const home = join(root, 'home');
    const add = (kind: 'rule' | 'workflow', name: string, description: string): string => {
      const source = join(root, name);
      mkdirSync(source);
      writeFileSync(join(source, 'guidance.md'), `Guidance for ${name}.`);
      const cap = importCapability(kind, source, { home, description });
      trustCapability(cap.id, home);
      return cap.id;
    };
    add('rule', 'copilot-dataverse-python-error-handling', 'Python Dataverse error handling.');
    add('rule', 'copilot-power-platform-mcp-development', 'Power Platform MCP integration development.');
    const review = add('workflow', 'ag-testing-code-review', 'Review code for quality and security.');
    const results = resolvePromptCapabilities('Review MCP integration security and testing. Verify error handling.', home);
    assert.deepEqual(results.map(item => item.id), [review]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('capability loading returns only the bytes verified against the trusted hash', () => {
  const root = mkdtempSync(join(tmpdir(), 'hb-capability-read-'));
  const originalRead = fs.readSync;
  try {
    const home = join(root, 'home');
    const source = join(root, 'trusted-rule');
    mkdirSync(source);
    writeFileSync(join(source, 'rule.md'), 'Trusted guidance.');
    const cap = importCapability('rule', source, { home });
    trustCapability(cap.id, home);
    const target = join(home, 'library/capabilities', cap.id, cap.name, 'rule.md');
    assert.equal(loadTrustedCapability(cap.id, home).files[0]?.content, 'Trusted guidance.');
    const identity = fs.statSync(target);
    let mutations = 0;
    fs.readSync = ((...args: Parameters<typeof fs.readSync>) => {
      const count = Reflect.apply(originalRead, fs, args) as number;
      const stat = fs.fstatSync(args[0]);
      if (count > 0 && stat.dev === identity.dev && stat.ino === identity.ino && mutations === 0) {
        mutations++;
        writeFileSync(target, 'Changed guidance.');
      }
      return count;
    }) as typeof fs.readSync;
    syncBuiltinESMExports();
    assert.throws(() => loadTrustedCapability(cap.id, home), /file changed during import/);
    assert.equal(mutations, 1);
    assert.throws(() => loadTrustedCapability(cap.id, home), /integrity check failed/);
  } finally {
    fs.readSync = originalRead;
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  }
});

test('native gateways preserve existing instructions and avoid overwriting unrelated skills', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-gateways-')));
  const previous = process.env.CODEX_HOME;
  try {
    const codex = join(root, '.codex');
    mkdirSync(codex);
    writeFileSync(join(codex, 'AGENTS.override.md'), 'Personal override\n');
    process.env.CODEX_HOME = codex;
    const connected = connectCodex();
    assert.equal(connected.path, join(codex, 'AGENTS.override.md'));
    assert.match(readFileSync(connected.path, 'utf8'), /^Personal override\n/);
    assert.match(readFileSync(connected.path, 'utf8'), /capability_resolve/);
    for (const dir of ['.config/opencode', '.pi/agent', '.cursor/skills/harness-buddy']) mkdirSync(join(root, dir), { recursive: true });
    mkdirSync(activeGooseConfigDirectory(root), { recursive: true });
    const cursorSkill = join(root, '.cursor/skills/harness-buddy/SKILL.md');
    writeFileSync(cursorSkill, 'Unrelated user skill');
    writeFileSync(join(root, '.pi/agent/CLAUDE.md'), 'Existing Pi fallback\n');
    const gateways = connectUserGateways(root, false, ['opencode', 'pi', 'goose', 'cursor']);
    assert.equal(gateways.find(item => item.harness === 'cursor')?.action, 'skipped');
    assert.equal(readFileSync(cursorSkill, 'utf8'), 'Unrelated user skill');
    assert.match(readFileSync(join(root, '.pi/agent/CLAUDE.md'), 'utf8'), /^Existing Pi fallback\n/);
    assert.ok(connectUserGateways(root, false, ['opencode', 'pi', 'goose']).every(item => item.action === 'unchanged'));
    const linked = join(root, '.freebuff');
    mkdirSync(linked);
    symlinkSync(join(root, 'missing'), join(root, '.agents'));
    assert.equal(connectUserGateways(root, false, ['freebuff'])[0]?.action, 'skipped');
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test('runtime and Codex dynamic guidance expose capability lookup only when supported', () => {
  for (const tools of [runtimeToolNames, dynamicToolNames]) {
    assert.match(retrievalWorkflow(tools), /capability_resolve.*capability_load/);
  }
  assert.doesNotMatch(retrievalWorkflow(['skill_resolve']), /capability_resolve|capability_load/);
});

test('Codex read-only gateway status refuses linked or unavailable authority without opening owner bytes, selected write still refuses',()=>{
  if(process.platform==='win32')return;
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-gateway-status-')));
  const previous=process.env.CODEX_HOME;
  const owner=join(root,'actual'),alias=join(root,'alias');mkdirSync(owner);symlinkSync(owner,alias);
  const bytes='Owner guidance.\n\n<!-- harness-buddy:begin -->\nExisting gateway.\n<!-- harness-buddy:end -->\n';
  const file=join(owner,'AGENTS.md'),override=join(owner,'AGENTS.override.md');
  writeFileSync(file,bytes);writeFileSync(override,bytes);
  const original=fs.openSync;const forbidden=new Set([file,override,join(alias,'AGENTS.md'),join(alias,'AGENTS.override.md')]);
  const opened:string[]=[];
  try{
   try{
    process.env.CODEX_HOME=alias;
    fs.openSync=(path:fs.PathLike,flags:fs.OpenMode,mode?:fs.Mode|null)=>{
      if(typeof path==='string'&&forbidden.has(path)){opened.push(path);throw new Error('Forbidden authored owner read')}
      return original(path,flags,mode);
    };
    syncBuiltinESMExports();
    assert.equal(codexGatewayConnected(),false);
    assert.equal(codexGatewayConnected(join(alias,'AGENTS.md')),false);
    assert.throws(()=>connectCodex(undefined,false),/canonical directory/);
    assert.throws(()=>connectCodex(join(alias,'AGENTS.md'),false),/canonical directory/);
   }finally{
    fs.openSync=original;syncBuiltinESMExports();
   }
    assert.deepEqual(opened,[]);
    assert.equal(readFileSync(file,'utf8'),bytes);assert.equal(readFileSync(override,'utf8'),bytes);
    const chosen=join(root,'chosen');mkdirSync(chosen);
    const linked=join(chosen,'AGENTS.override.md');symlinkSync(override,linked);
    writeFileSync(join(chosen,'AGENTS.md'),'Unrelated fallback remains.\n');
    process.env.CODEX_HOME=chosen;
    assert.equal(codexGatewayConnected(),false);
    assert.throws(()=>connectCodex(undefined,false),/regular file|single-link/);
    assert.equal(readFileSync(join(chosen,'AGENTS.md'),'utf8'),'Unrelated fallback remains.\n');
    assert.equal(readFileSync(override,'utf8'),bytes);
    process.env.CODEX_HOME=owner;
    assert.equal(codexGatewayConnected(),true);
    writeFileSync(override,'<!-- harness-buddy:begin -->\nUnterminated.');
    assert.equal(codexGatewayConnected(),false);
    assert.throws(()=>connectCodex(undefined,false),/boundaries conflict/);
    assert.equal(readFileSync(override,'utf8'),'<!-- harness-buddy:begin -->\nUnterminated.');
  }finally{
    if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;
    rmSync(root,{recursive:true,force:true});
  }
});
