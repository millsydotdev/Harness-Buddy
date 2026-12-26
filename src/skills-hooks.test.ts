import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { approveSkill, importSkills, quarantineSkill, scanSkills, setSkillPermission, trustSkill, trustedSkill } from './skills.js';
import { recordHookActivity, readRegistry, recentHookActivity, recentSkillToolTraces, lastHookActivityForSession, skillPermissions } from './store.js';
import { ensureWindowsPrivateFile } from './windows_acl.js';
import { applyRuntimeTrustPlan, restoreRuntimeTrustPlan } from './review.js';
import { HOOK_CONTEXT_BUDGET, isSubstantialPrompt, resolvePromptContext, runPromptHook } from './harness.js';
import { permittedResourcePaths } from './codex.js';
import { temp, createSkill, assertRuntimeMigrationFixture } from './skills.test-helper.js';

test('prompt hook skips short conversation and returns only trusted relevant instructions', () => {
  assert.equal(isSubstantialPrompt('What is the capital of Japan?'), false);
  assert.equal(isSubstantialPrompt('Tell me a brief family-friendly joke.'), false);
  assert.equal(isSubstantialPrompt('Fix that parser bug.'), true);
  assert.equal(isSubstantialPrompt('Review '.repeat(20_001)), false);
  assert.equal(isSubstantialPrompt('Draft a concise design checklist for an accessible settings panel.'), true);
  const root = temp();
  createSkill(root, 'accessible-settings', 'accessible-settings', 'Design and test accessible settings panels with keyboard navigation.', { 'references/guide.md': 'Use these accessible settings checks.' });
  const home = join(temp(), 'data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  const packagePath = join(home, 'library', skill.id, skill.name);
  const untrustedRoute = resolvePromptContext('Draft a checklist for accessible settings panels with keyboard navigation.', home);
  assert.match(untrustedRoute?.context ?? '', /skill_search/);
  assert.match(untrustedRoute?.context ?? '', /current worker completes its assigned scope/);
  assert.equal(untrustedRoute?.delivered.length, 0);
  trustSkill(skill.id, home);
  setSkillPermission(skill.id, 'supportingResources', true, home);
  const result = resolvePromptContext('Draft a checklist for accessible settings panels with keyboard navigation.', home);
  assert.deepEqual(result?.selected, [skill.id]);
  assert.match(result?.context ?? '', /applying the complete instructions from each selected skill/);
  assert.match(result?.context ?? '', /User-authorized or parent-authorized delegation/);
  assert.match(result?.context ?? '', /Harness Buddy does not dispatch agents or grant delegation/);
  assert.match(result?.context ?? '', /accessible settings/i);
  assert.match(result?.context ?? '', new RegExp(packagePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(result?.context ?? '', new RegExp(join(packagePath, 'references/guide.md').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(resolvePromptContext('What is the capital of Japan?', home), null);
});

test('prompt hook falls back to a discovery entry when one skill has excessive resource metadata', () => {
  const root = temp();
  const resources = Object.fromEntries(Array.from({ length: 55 }, (_, index) => [`references/${String(index).padStart(3, '0')}-${'a'.repeat(180)}.md`, 'reference']));
  createSkill(root, 'resource-heavy', 'resource-heavy', 'A workflow for resource metadata limits.', resources);
  const home = join(temp(), 'data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  setSkillPermission(skill.id, 'supportingResources', true, home);
  const result = resolvePromptContext('Use the resource-heavy workflow and inspect all of its supporting references before proceeding with the task.', home);
  assert.ok(result);
  assert.deepEqual(result.selected, [skill.id]);
  assert.deepEqual(result.delivered, [{ id: skill.id, mode: 'discovery' }]);
  assert.match(result.context, /full instructions available/);
  assert.ok(result.estimatedTokens <= HOOK_CONTEXT_BUDGET);
  assert.equal(HOOK_CONTEXT_BUDGET, 2000);
});

test('hook budget keeps dependency closure visible through bounded discovery entries', () => {
  const root = temp();
  const dependency = createSkill(root, 'huge-workflow', 'huge-workflow', 'A large dependency workflow.');
  writeFileSync(join(dependency, 'SKILL.md'), `---\nname: huge-workflow\ndescription: A large dependency workflow.\n---\n\n${'Detailed instruction. '.repeat(900)}`);
  const dependent = createSkill(root, 'compact-workflow', 'compact-workflow', 'A compact workflow with one required dependency.');
  writeFileSync(join(dependent, 'SKILL.md'), `---\nname: compact-workflow\ndescription: A compact workflow with one required dependency.\ndependencies: [huge-workflow]\n---\n\nUse the dependency first.`);
  const home = join(temp(), 'dependency-budget-data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  skills.forEach(skill => trustSkill(skill.id, home));
  const result = resolvePromptContext('Use the compact workflow for this dependency task with complete instructions and a careful review before implementation.', home);
  assert.deepEqual(result?.delivered.map(item => item.mode), ['discovery', 'discovery']);
  assert.deepEqual(result?.delivered.map(item => item.id).sort(), skills.map(skill => skill.id).sort());
  assert.match(result?.context ?? '', /Trusted candidates:/);
  assert.match(result?.context ?? '', /compact-workflow.*huge-workflow/s);
});

test('prompt hook allows a skill to be loaded again later in the same session', () => {
  const root = temp();
  createSkill(root, 'accessible-settings', 'accessible-settings', 'Design accessible settings panels with keyboard navigation.');
  const home = join(temp(), 'data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  const prompt = 'Draft a checklist for accessible settings panels with keyboard navigation.';
  assert.deepEqual(resolvePromptContext(prompt, home, 'session-a')?.selected, [skill.id]);
  assert.deepEqual(resolvePromptContext(prompt, home, 'session-a')?.selected, [skill.id]);
  assert.deepEqual(resolvePromptContext(prompt, home, 'session-b')?.selected, [skill.id]);
  assert.deepEqual(resolvePromptContext(prompt, home)?.selected, [skill.id]);
});

test('supporting-resource access omits executable files unless separately approved', () => {
  const root = temp();
  createSkill(root, 'script-backed-workflow', 'script-backed-workflow', 'Run parser workflow checks with supporting files.', { 'references/guide.md': 'Check the parser input.', 'references/archive.dat': 'Unknown-format bytes.', 'assets/photo.png': 'Binary placeholder.', 'scripts/check.py': 'print("do not execute")' });
  const home = join(temp(), 'script-policy-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  setSkillPermission(skill.id, 'supportingResources', true, home);
  const result = resolvePromptContext('Run the parser workflow checks and inspect its supporting files in detail.', home);
  assert.ok(result);
  const admittedDirectory=join(home,'library',skill.id,skill.name);
  assert.ok(result.context.includes(join(admittedDirectory,'references','guide.md')));
  for(const path of ['references/archive.dat','assets/photo.png','scripts/check.py']){
    assert.ok(!result.context.includes(join(admittedDirectory,path)),`withheld native resource leaked: ${path}`);
    assert.ok(!result.context.includes(path),`withheld portable resource leaked: ${path}`);
  }
  assert.doesNotMatch(result.context, /Verified package directory/);
  assert.deepEqual(permittedResourcePaths(trustedSkill(skill.id, home), home), [join(home, 'library', skill.id, skill.name, 'references/guide.md')]);
});

test('hook telemetry stores hashes and actual delivered IDs without retaining prompt text', () => {
  const root = temp();
  createSkill(root, 'accessible-settings', 'accessible-settings', 'Design accessible settings panels with keyboard navigation.');
  const home = join(temp(), 'telemetry-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  assert.equal(lastHookActivityForSession('a'.repeat(64), home), undefined);
  const legacySession = 'a'.repeat(64);
  const legacyDb = new DatabaseSync(join(home, 'index.sqlite'));
  legacyDb.exec('CREATE TABLE hook_activity (id INTEGER PRIMARY KEY, invoked_at TEXT NOT NULL, session_hash TEXT, selected TEXT NOT NULL, delivered TEXT NOT NULL, skipped TEXT NOT NULL, estimated_tokens INTEGER NOT NULL, latency_ms REAL NOT NULL, error TEXT, fallback TEXT)');
  legacyDb.prepare('INSERT INTO hook_activity VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(1, '2026-01-01T00:00:00.000Z', legacySession, JSON.stringify([{ id: skill.id, sha256: skill.sha256 }]), JSON.stringify([skill.id]), '[]', 10, 1, null, null);
  legacyDb.close();
  assert.deepEqual(lastHookActivityForSession(legacySession, home)?.delivered, [{ id: skill.id, mode: 'instructions' }]);
  const { result, activity } = runPromptHook('Draft a checklist for accessible settings panels with keyboard navigation.', 'secret-session-id', home, 'codex');
  assert.deepEqual(result?.delivered, [{ id: skill.id, mode: 'instructions' }]);
  assert.equal(activity.selected[0]?.sha256, skill.sha256);
  assert.equal(activity.sessionHash?.includes('secret-session-id'), false);
  const useTraces = recentSkillToolTraces(10, home);
  assert.deepEqual(useTraces.map(trace => trace.tool).sort(), ['skill_inject', 'skill_resolve']);
  assert.ok(useTraces.every(trace => trace.harness === 'codex' && trace.runId === useTraces[0]?.runId));
  assert.ok(useTraces.every(trace => !('prompt' in trace) && !('query' in trace)));
  assert.deepEqual(recentHookActivity(5, home), [activity, { invokedAt: '2026-01-01T00:00:00.000Z', sessionHash: legacySession, selected: [{ id: skill.id, sha256: skill.sha256 }], delivered: [{ id: skill.id, mode: 'instructions' }], skipped: [], estimatedTokens: 10, latencyMs: 1 }]);
  assert.equal(JSON.stringify(activity).includes('Draft a checklist'), false);
  const db = new DatabaseSync(join(home, 'hook-activity.sqlite'));
  db.prepare('UPDATE hook_activity SET delivered = ? WHERE id = (SELECT MAX(id) FROM hook_activity)').run(JSON.stringify([skill.id]));
  db.close();
  assert.deepEqual(recentHookActivity(5, home)[0]?.delivered, [{ id: skill.id, mode: 'instructions' }]);
});

test('dynamic Codex turns can skip duplicate prompt-hook injection', () => {
  const home = join(temp(), 'dynamic-hook-data');
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'hook', 'prompt', '--harness', 'codex'], {
    input: JSON.stringify({ prompt: 'Implement a secure account recovery feature with tests and review.' }),
    encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home, HARNESS_BUDDY_SKIP_PROMPT_HOOK: '1' }
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.deepEqual(recentHookActivity(5, home), []);
});

test('prompt hook emits the native event name for each configured harness and records its identity', () => {
  const home = join(temp(), 'hook-events');
  const root = temp();
  createSkill(root, 'project-plan', 'project-plan', 'Draft practical project plans with steps, risks, and review checklists.');
  const input = JSON.stringify({ prompt: 'Draft a practical project plan with clear steps, relevant risks, and a review checklist.' });
  for (const [harness, event] of [['codex', 'UserPromptSubmit'], ['claude', 'UserPromptSubmit'], ['gemini', 'BeforeAgent']] as const) {
    const harnessHome = join(home, harness);
    mkdirSync(harnessHome, { recursive: true });
    const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), harnessHome).skills[0]!;
    trustSkill(skill.id, harnessHome);
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'hook', 'prompt', '--harness', harness], {
      input, encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: harnessHome }
    });
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    assert.equal(payload.hookSpecificOutput.hookEventName, event);
    assert.match(payload.hookSpecificOutput.additionalContext, /project-plan/);
    const traces = recentSkillToolTraces(5, harnessHome);
    assert.ok(traces.every(trace => trace.harness === harness));
  }
});

test('concurrent prompt-hook processes all deliver and record telemetry safely', async () => {
  const root = temp();
  createSkill(root, 'api-design', 'api-design', 'Design API schemas, pagination, and versioning.');
  const home = join(temp(), 'parallel-hook-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  const prompt = JSON.stringify({ prompt: 'Design an API schema with pagination, response codes, and stable versioning.', session_id: 'parallel-session' });
  const outputs = await Promise.all(Array.from({ length: 4 }, () => new Promise<{stdout:string;diagnostics:string[]}>((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'hook', 'prompt', '--harness', 'codex'], { env: { ...process.env, HARNESS_BUDDY_HOME: home, HARNESS_BUDDY_TESTING:'1' } });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve({stdout,diagnostics:stderr.match(/HB_TEST_HOOK_TELEMETRY_REFUSED:[A-Z0-9_]+|HB_TEST_TELEMETRY_ADMISSION_STAGE:[a-z-]+|HB_TEST_TELEMETRY_ADMISSION_REASON:[A-Z0-9_]+/g)??[]}) : reject(new Error('Concurrent hook child failed.')));
    child.stdin.end(prompt);
  })));
  const activity = recentHookActivity(20, home);
  assert.equal(outputs.filter(value => value.stdout.includes('## api-design')).length, 4, JSON.stringify(outputs.map(x=>x.diagnostics)));
  assert.deepEqual(outputs.flatMap(x=>x.diagnostics),[],'No delivered hook may silently lose local telemetry');
  assert.equal(activity.length, 4, JSON.stringify(activity));
});

test('Windows telemetry reservation waits before mutable DB review and preserves exact event', {skip:process.platform!=='win32'}, async()=>{
  const home=join(temp(),'telemetry-reservation');
  const activity={invokedAt:new Date().toISOString(),selected:[],delivered:[],skipped:[],estimatedTokens:0,latencyMs:1};
  recordHookActivity(activity,home);
  const path=join(home,'hook-activity-lock.sqlite');
  const lock=new DatabaseSync(path);
  let released=false;
  lock.exec('BEGIN IMMEDIATE;');
  try{
    const source=`import {recordHookActivity} from ${JSON.stringify(new URL('./store.js',import.meta.url).href)};recordHookActivity(${JSON.stringify({...{invokedAt:new Date(0).toISOString(),selected:[],delivered:[],skipped:[],estimatedTokens:0,latencyMs:2}})},process.env.TELEMETRY_HOME);`;
    const result=await new Promise<{code:number|null;observed:boolean}>((resolve,reject)=>{
      const child=spawn(process.execPath,['--input-type=module','-e',source],{env:{...process.env,TELEMETRY_HOME:home,HARNESS_BUDDY_TESTING:'1',HARNESS_BUDDY_TEST_REGISTRY_LOCK_OBSERVE:'1'}});
      let stderr='',observed=false;
      const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('Owned telemetry fixture did not terminate'));},90_000);
      child.stdout.resume();
      child.stderr.on('data',chunk=>{
        stderr+=chunk.toString();
        if(!observed&&stderr.includes('HB_TEST_TELEMETRY_LOCK_BUSY')){
          observed=true;lock.exec('ROLLBACK;');released=true;
        }
      });
      child.once('error',error=>{clearTimeout(timer);reject(error);});
      child.once('close',code=>{clearTimeout(timer);resolve({code,observed});});
    });
    assert.deepEqual(result,{code:0,observed:true});
    assert.deepEqual(recentHookActivity(10,home).map(row=>row.latencyMs).sort(),[1,2]);
  }finally{if(!released)lock.exec('ROLLBACK;');lock.close();}
});

test('Windows legacy telemetry reader refuses without reservation and waits for first writer authority', {skip:process.platform!=='win32'}, async()=>{
  const home=join(temp(),'legacy-telemetry-reservation');
  const dbPath=join(home,'hook-activity.sqlite'),lockPath=join(home,'hook-activity-lock.sqlite');
  ensureWindowsPrivateFile(dbPath);
  const initial=new DatabaseSync(dbPath);
  initial.exec('CREATE TABLE hook_activity (id INTEGER PRIMARY KEY, invoked_at TEXT NOT NULL, session_hash TEXT, selected TEXT NOT NULL, delivered TEXT NOT NULL, skipped TEXT NOT NULL, estimated_tokens INTEGER NOT NULL, latency_ms REAL NOT NULL, error TEXT, fallback TEXT)');
  initial.prepare('INSERT INTO hook_activity VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(1,new Date(0).toISOString(),null,'[]','[]','[]',0,1,null,null);
  initial.close();
  const before=readFileSync(dbPath);
  assert.equal(existsSync(lockPath),false);
  assert.throws(()=>recentHookActivity(10,home),/Local telemetry reservation is missing/);
  assert.equal(existsSync(lockPath),false);
  assert.deepEqual(readFileSync(dbPath),before);

  // The authorized legacy migration is a genuine current telemetry write.
  recordHookActivity({invokedAt:new Date().toISOString(),selected:[],delivered:[],skipped:[],estimatedTokens:0,latencyMs:2},home);
  assert.equal(existsSync(lockPath),true);
  assert.deepEqual(recentHookActivity(10,home).map(row=>row.latencyMs).sort(),[1,2]);

  // Hold the actual shared writer reservation while an independent reader starts.
  const lock=new DatabaseSync(lockPath);
  let released=false;
  lock.exec('BEGIN IMMEDIATE;');
  try{
    const source=`import {recentHookActivity} from ${JSON.stringify(new URL('./store.js',import.meta.url).href)};console.log(JSON.stringify(recentHookActivity(10,process.env.TELEMETRY_HOME).map(row=>row.latencyMs).sort()));`;
    const result=await new Promise<{code:number|null;observed:boolean;values:string}>((resolve,reject)=>{
      const child=spawn(process.execPath,['--input-type=module','-e',source],{env:{...process.env,TELEMETRY_HOME:home,HARNESS_BUDDY_TESTING:'1',HARNESS_BUDDY_TEST_REGISTRY_LOCK_OBSERVE:'1'}});
      let stderr='',stdout='',observed=false;
      const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('Owned telemetry reader did not terminate'));},90_000);
      child.stdout.on('data',chunk=>stdout+=chunk.toString());
      child.stderr.on('data',chunk=>{
        stderr+=chunk.toString();
        if(!observed&&stderr.includes('HB_TEST_TELEMETRY_LOCK_BUSY')){
          observed=true;
          // Represent a cooperating first/current writer while its reservation is held.
          const db=new DatabaseSync(dbPath);
          try{db.prepare('INSERT INTO hook_activity VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(3,new Date().toISOString(),null,'[]','[]','[]',0,3,null,null);}
          finally{db.close();}
          lock.exec('ROLLBACK;');released=true;
        }
      });
      child.once('error',error=>{clearTimeout(timer);reject(error);});
      child.once('close',code=>{clearTimeout(timer);resolve({code,observed,values:stdout.trim()});});
    });
    assert.deepEqual(result,{code:0,observed:true,values:'[1,2,3]'});
  }finally{if(!released)lock.exec('ROLLBACK;');lock.close();}
});

test('short follow-ups reload the most recently delivered trusted skill for that session', () => {
  const root = temp();
  createSkill(root, 'python-testing', 'python-testing', 'Use pytest fixtures and mocks to test Python code.');
  const home = join(temp(), 'followup-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  const first = runPromptHook('Add pytest coverage for parser edge cases using fixtures and parametrized tests.', 'followup-session', home, 'codex');
  assert.deepEqual(first.result?.delivered.map(item => item.id), [skill.id]);
  const followup = runPromptHook('Continue', 'followup-session', home, 'codex');
  assert.deepEqual(followup.result?.delivered.map(item => item.id), [skill.id]);
  assert.match(followup.result?.context ?? '', /python-testing/);
});

test('local permissions are independent, hash-bound, and revocable', () => {
  const root = temp();
  createSkill(root, 'permission-check', 'permission-check', 'Check package trust policy.', { 'references/check.md': 'Details.' });
  const home = join(temp(), 'permission-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  assert.equal(skillPermissions(readRegistry(home).skills[0]!, home).instructionLoading, true);
  assert.equal(skillPermissions(readRegistry(home).skills[0]!, home).privateGithubBackup, false);
  setSkillPermission(skill.id, 'supportingResources', false, home);
  assert.equal(skillPermissions(readRegistry(home).skills[0]!, home).supportingResources, false);
  setSkillPermission(skill.id, 'instructionLoading', false, home);
  assert.throws(() => trustedSkill(skill.id, home), /not trusted/);
  const changed = { ...readRegistry(home).skills[0]!, sha256: 'f'.repeat(64) };
  assert.equal(skillPermissions(changed, home).instructionLoading, false);
  assert.equal(skillPermissions(changed, home).executableResources, false);
});

test('corrupt local trust policy is rejected instead of broadening permissions', () => {
  const home = join(temp(), 'corrupt-policy');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'registry.json'), JSON.stringify({ version: 2, skills: [], trustPolicy: { version: 1, skills: { 'unsafe--0000000000000000': { sha256: '0'.repeat(64), permissions: { instructionLoading: true } } } } }));
  assert.throws(() => readRegistry(home), /trust policy/);
});

test('runtime approval plan applies as one hash-bound registry transaction and restores from backup', () => {
  const root = temp();
  createSkill(root, 'migration-candidate', 'migration-candidate', 'A low-risk documentation workflow.');
  const home = join(temp(), 'plan-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'Claude Code' }]), home).skills[0]!;
  assertRuntimeMigrationFixture(skill.id, home);
  const digest = createHash('sha256').update(`${skill.id}:${skill.sha256}`).digest('hex');
  const planPath = join(temp(), 'exact-plan.json');
  writeFileSync(planPath, JSON.stringify({ batches: { docs: { packages: [{ id: skill.id, sha256: skill.sha256 }] } }, approval: { decisionDigest: digest } }));
  const applied = applyRuntimeTrustPlan(planPath, digest, home);
  assert.equal(applied.approved, 1);
  assert.equal(trustedSkill(skill.id, home).skill.trustHash, skill.sha256);
  assert.equal(skillPermissions(readRegistry(home).skills[0]!, home).privateGithubBackup, false);
  assert.throws(() => applyRuntimeTrustPlan(planPath, '0'.repeat(64), home), /digest/);
  restoreRuntimeTrustPlan(applied.transaction, home);
  assert.equal(readRegistry(home).skills[0]!.runtimeTrust, 'untrusted');
});

test('runtime plan revalidates only selected packages before applying', () => {
  const root = temp();
  createSkill(root, 'selected', 'selected', 'A low-risk documentation workflow.');
  createSkill(root, 'unrelated', 'unrelated', 'An unrelated documentation workflow.');
  const home = join(temp(), 'targeted-plan-data');
  const [selected, unrelated] = importSkills(scanSkills(root, [{ path: root, harness: 'Claude Code' }]), home).skills;
  rmSync(join(home, 'library', unrelated!.id), { recursive: true, force: true });
  assertRuntimeMigrationFixture(selected!.id, home);
  const digest = createHash('sha256').update(`${selected!.id}:${selected!.sha256}`).digest('hex');
  const planPath = join(temp(), 'targeted-plan.json');
  writeFileSync(planPath, JSON.stringify({ batches: { docs: { packages: [{ id: selected!.id, sha256: selected!.sha256 }] } }, approval: { decisionDigest: digest } }));
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'policy', 'apply-plan', planPath, '--digest', digest, '--apply'], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home } });
  assert.equal(result.status, 0, result.stderr);
  const applied = JSON.parse(result.stdout) as { approved: number };
  assert.equal(applied.approved, 1);
  assert.equal(skillPermissions(readRegistry(home).skills.find(skill => skill.id === selected!.id)!, home).executableResources, false);
  assert.equal(skillPermissions(readRegistry(home).skills.find(skill => skill.id === selected!.id)!, home).privateGithubBackup, false);
});

test('runtime plan rollback refuses to overwrite a later quarantine or backup revocation', () => {
  const root = temp();
  createSkill(root, 'existing-synced', 'existing-synced', 'An existing approved documentation workflow.');
  createSkill(root, 'migration-candidate', 'migration-candidate', 'A low-risk documentation workflow.');
  const home = join(temp(), 'rollback-conflict-data');
  const [existing, candidate] = importSkills(scanSkills(root, [{ path: root, harness: 'Claude Code' }]), home).skills;
  trustSkill(existing!.id, home);
  approveSkill(existing!.id, home);
  assertRuntimeMigrationFixture(candidate!.id, home);
  const digest = createHash('sha256').update(`${candidate!.id}:${candidate!.sha256}`).digest('hex');
  const planPath = join(temp(), 'rollback-plan.json');
  writeFileSync(planPath, JSON.stringify({ batches: { docs: { packages: [{ id: candidate!.id, sha256: candidate!.sha256 }] } }, approval: { decisionDigest: digest } }));
  const applied = applyRuntimeTrustPlan(planPath, digest, home);
  quarantineSkill(existing!.id, home);
  assert.throws(() => restoreRuntimeTrustPlan(applied.transaction, home), /registry changed.*preserve later decisions/i);
  const after = readRegistry(home).skills.find(skill => skill.id === existing!.id)!;
  assert.equal(after.runtimeTrust, 'quarantined');
  assert.equal(after.syncApprovalHash, undefined);
  assert.equal(trustedSkill(candidate!.id, home).skill.trustHash, candidate!.sha256);
});

test('hook CLI surfaces an actionable warning when registry data is incompatible or corrupt', () => {
  const home = join(temp(), 'broken-home');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'registry.json'), '{not-json');
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'hook', 'prompt', '--harness', 'codex'], {
    encoding: 'utf8', input: JSON.stringify({ prompt: 'Implement a secure password reset workflow.' }),
    env: { ...process.env, HARNESS_BUDDY_HOME: home }
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(JSON.parse(result.stdout).systemMessage, /local discovery failed.*native skills remain available/i);
});

test('hook CLI surfaces missing or corrupt search index failures', () => {
  for (const state of ['missing', 'corrupt']) {
    const home = join(temp(), state);
    mkdirSync(home, { recursive: true });
    if (state === 'corrupt') writeFileSync(join(home, 'index.sqlite'), 'not a sqlite database');
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'hook', 'prompt', '--harness', 'codex'], {
      encoding: 'utf8', input: JSON.stringify({ prompt: 'Implement a secure password reset workflow.' }),
      env: { ...process.env, HARNESS_BUDDY_HOME: home }
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(JSON.parse(result.stdout).systemMessage, /local discovery failed.*native skills remain available/i);
  }
});

test('hook CLI fails open when a trusted package changed after approval', () => {
  const root = temp();
  const source = createSkill(root, 'parser-workflow', 'parser-workflow', 'Fix parser bugs and review parsing edge cases.');
  const home = join(temp(), 'modified-home');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  writeFileSync(join(home, 'library', skill.id, skill.name, 'SKILL.md'), 'tampered instructions');
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'hook', 'prompt', '--harness', 'codex'], {
    encoding: 'utf8', input: JSON.stringify({ prompt: 'Fix parser bugs in this workflow.' }),
    env: { ...process.env, HARNESS_BUDDY_HOME: home }
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /skill_search/);
  assert.doesNotMatch(result.stdout, /tampered instructions|parser-workflow/);
});
