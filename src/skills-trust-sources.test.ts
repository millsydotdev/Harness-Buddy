import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { applySourceUpdates, checkSourceUpdates, getSkill, importSkills, installSource, parseGitSource, previewSource, scanSkills, setSkillPermission, trustSkill, trustedSkill } from './skills.js';
import { readRegistry, searchIndex, searchTrustedSkills, rebuildIndex, skillPermissions, writeRegistry } from './store.js';
import { resolveSkills } from './resolver.js';
import { temp, createSkill, tarFile } from './skills.test-helper.js';

test('runtime trust is separate from sync approval and package integrity is checked on every load', () => {
  const root = temp();
  const source = createSkill(root, 'secure-workflow', 'secure-workflow', 'Security workflow instructions.');
  const home = join(temp(), 'data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  assert.equal(skill.runtimeTrust, 'untrusted');
  assert.throws(() => trustedSkill(skill.id, home), /not trusted/);
  trustSkill(skill.id, home);
  assert.equal(trustedSkill(skill.id, home).skill.id, skill.id);
  writeFileSync(join(home, 'library', skill.id, skill.name, 'SKILL.md'), 'tampered');
  assert.throws(() => getSkill(skill.id, home), /integrity check failed/);
  assert.ok(source.endsWith('secure-workflow'));
});

test('indexed skill search filters exact runtime trust and revocations', () => {
  const root = temp();
  createSkill(root, 'trusted-search-target', 'trusted-search-target', 'Searchable bounded trust metadata.');
  createSkill(root, 'revoked-search-target', 'revoked-search-target', 'Searchable bounded trust metadata.');
  const home = join(temp(), 'indexed-trust-search-data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'Codex' }]), home).skills;
  for (const skill of skills) trustSkill(skill.id, home);
  assert.equal(searchIndex('searchable bounded trust metadata', 10, home, true).length, 2);
  setSkillPermission(skills.find(skill => skill.name === 'revoked-search-target')!.id, 'instructionLoading', false, home);
  assert.deepEqual(searchIndex('searchable bounded trust metadata', 10, home, true).map(hit => hit.name), ['trusted-search-target']);
});

test('indexed resolver honors stale permission hashes and same-count registry replacements', () => {
  const root = temp();
  createSkill(root, 'kept-search-record', 'kept-search-record', 'Kept registry search phrase.');
  createSkill(root, 'removed-search-record', 'removed-search-record', 'Removed registry search phrase.');
  createSkill(root, 'replacement-search-record', 'replacement-search-record', 'Replacement registry search phrase.');
  const home = join(temp(), 'indexed-revocation-data');
  const skills = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills;
  for (const skill of skills) trustSkill(skill.id, home);

  const replacement = skills.find(skill => skill.name === 'replacement-search-record')!;
  const registry = readRegistry(home);
  registry.skills = registry.skills.filter(skill => skill.name !== 'removed-search-record');
  registry.packageVersions = registry.packageVersions.filter(item => registry.skills.some(skill => skill.id === item.contentId));
  const kept = registry.skills.find(skill => skill.name === 'kept-search-record')!;
  registry.trustPolicy!.skills[kept.id] = {
    sha256: 'f'.repeat(64),
    permissions: { instructionLoading: true, supportingResources: true, executableResources: true, privateGithubBackup: true }
  };

  const db = new DatabaseSync(join(home, 'index.sqlite'));
  try {
    db.prepare('DELETE FROM skill_search WHERE id = ?').run(replacement.id);
    db.prepare('DELETE FROM skills WHERE id = ?').run(replacement.id);
    db.prepare("UPDATE index_state SET value = '2' WHERE key = 'registry_count'").run();
  } finally { db.close(); }

  writeRegistry(registry, home);
  assert.deepEqual(searchTrustedSkills('replacement', 10, home).map(hit => hit.id), [replacement.id]);
  assert.deepEqual(searchTrustedSkills('removed-search-record', 10, home), []);
  assert.ok(!resolveSkills('Use kept-search-record for the kept registry search phrase.', { home }).skills.some(skill => skill.id === kept.id));
  rebuildIndex(home);
  assert.deepEqual(searchTrustedSkills('removed-search-record', 10, home), []);
});

test('trusted resolver search keeps partial matches when an all-term match exists', () => {
  const root = temp();
  createSkill(root, 'mcp-general', 'mcp-general', 'RAG system MCP tool AI select skills.');
  createSkill(root, 'rag-retrieval', 'rag-retrieval', 'RAG retrieval hybrid search and semantic chunks.');
  const home = join(temp(), 'partial-search-data');
  importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills.forEach(skill => trustSkill(skill.id, home));

  const results = searchTrustedSkills('RAG system MCP tool AI select skills', 10, home);
  assert.ok(results.some(hit => hit.name === 'mcp-general'));
  assert.ok(results.some(hit => hit.name === 'rag-retrieval'));
});

test('stale registry snapshots cannot overwrite a later instruction revocation', () => {
  const root = temp();
  createSkill(root, 'concurrent-revocation', 'concurrent-revocation', 'Preserve current trust decisions on concurrent updates.');
  const home = join(temp(), 'concurrent-revocation-data');
  const skill = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(skill.id, home);
  const stale = readRegistry(home);
  setSkillPermission(skill.id, 'instructionLoading', false, home);
  assert.throws(() => writeRegistry(stale, home), /Registry changed/);
  assert.equal(skillPermissions(readRegistry(home).skills[0]!, home).instructionLoading, false);
  assert.deepEqual(searchTrustedSkills('concurrent revocation', 10, home), []);
});

test('simultaneous registry writers serialize and reject one stale snapshot', async () => {
  const home = join(temp(), 'registry-concurrent'); mkdirSync(home);
  writeRegistry({ version: 4, skills: [], capabilities: [], packageVersions: [] }, home);
  const script = `import {existsSync,writeFileSync} from 'node:fs'; import {join} from 'node:path'; import {readRegistry,writeRegistry} from ${JSON.stringify(new URL('./store.js', import.meta.url).href)}; const home=process.env.REGISTRY_HOME; const id=process.argv[1]; const registry=readRegistry(home); registry.trustPolicy={version:1,skills:{},preferredSkills:[id]}; writeFileSync(join(home,id+'.ready'),''); const deadline=Date.now()+5000; while ((!existsSync(join(home,'first--1111111111111111.ready')) || !existsSync(join(home,'second--2222222222222222.ready'))) && Date.now()<deadline) await new Promise(r=>setTimeout(r,5)); if(Date.now()>=deadline) throw new Error('test barrier timed out'); writeRegistry(registry,home);`;
  const run = (id: string) => new Promise<{code:number|null;output:string}>(resolvePromise => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, id], { env: { ...process.env, REGISTRY_HOME: home }, stdio: ['ignore','pipe','pipe'] });
    let output = ''; child.stdout.on('data', chunk => output += chunk); child.stderr.on('data', chunk => output += chunk); child.on('close', code => resolvePromise({code,output}));
  });
  const results = await Promise.all([run('first--1111111111111111'), run('second--2222222222222222')]);
  assert.deepEqual(results.map(result => result.code).sort(), [0, 1]);
  assert.match(results.find(result => result.code !== 0)?.output ?? '', /Registry changed during this operation/);
  assert.equal(readRegistry(home).trustPolicy?.preferredSkills?.length, 1);
});

test('real registry lock contention waits for release and keeps stale snapshots fenced', async () => {
  const home = join(temp(), 'registry-held'); mkdirSync(home);
  writeRegistry({version:4,skills:[],capabilities:[],packageVersions:[]},home);
  const stale=readRegistry(home);
  const lock=new DatabaseSync(join(home,'registry-lock.sqlite'));
  let held=false;
  const release=()=>{if(held){lock.exec('ROLLBACK;');held=false;}};
  const writer=(id:string,onBusy:()=>void)=>new Promise<{code:number|null;output:string;busy:boolean}>((resolvePromise,reject)=>{
    const script=`import {readRegistry,writeRegistry} from ${JSON.stringify(new URL('./store.js',import.meta.url).href)};const home=process.env.REGISTRY_HOME;const registry=readRegistry(home);registry.trustPolicy={version:1,skills:{},preferredSkills:[process.argv[1]]};writeRegistry(registry,home);`;
    const child=spawn(process.execPath,['--input-type=module','-e',script,id],{env:{...process.env,REGISTRY_HOME:home,HARNESS_BUDDY_TESTING:'1',HARNESS_BUDDY_TEST_REGISTRY_LOCK_OBSERVE:'1'},stdio:['ignore','pipe','pipe']});
    let output='',busy=false;
    const timeout=setTimeout(()=>{child.kill();reject(new Error('Registry contention fixture did not terminate.'));},90_000);
    const collect=(chunk:Buffer)=>{output+=chunk.toString();if(!busy&&output.includes('HB_TEST_REGISTRY_LOCK_BUSY')){busy=true;try{onBusy();}catch(error){child.kill();reject(error);}}};
    child.stdout.on('data',collect);child.stderr.on('data',collect);
    child.on('error',error=>{clearTimeout(timeout);reject(error);});
    child.on('close',code=>{clearTimeout(timeout);resolvePromise({code,output,busy});});
  });
  try {
    lock.exec('BEGIN IMMEDIATE;');held=true;
    // Release only after the child actually observed SQLite BUSY. No sleep or
    // simulated database error can make this a passing serialization test.
    const released=await writer('held--1111111111111111',release);
    assert.equal(released.busy,true,released.output);
    assert.equal(released.code,0,released.output);
    assert.equal(held,false);
    assert.deepEqual(readRegistry(home).trustPolicy?.preferredSkills,['held--1111111111111111']);
    assert.throws(()=>writeRegistry(stale,home),/Registry changed during this operation/);
    assert.equal(existsSync(join(home,'registry-transaction.json')),false);

    // Actual external lock never releases during the bounded acquisition.
    // Refusal must not publish a registry/journal or silently retry the body.
    const before=readFileSync(join(home,'registry.json'));
    lock.exec('BEGIN IMMEDIATE;');held=true;
    const busy=await writer('blocked--2222222222222222',()=>{});
    assert.equal(busy.busy,true,busy.output);
    assert.equal(busy.code,1,busy.output);
    assert.match(busy.output,/Registry is busy with another operation; retry after it completes/);
    assert.ok(!busy.output.includes('Registry changed during this operation'),busy.output);
    assert.deepEqual(readFileSync(join(home,'registry.json')),before);
    assert.equal(existsSync(join(home,'registry-transaction.json')),false);
    release();
    const next=readRegistry(home);
    next.trustPolicy={version:1,skills:{},preferredSkills:['fresh--3333333333333333']};
    writeRegistry(next,home);
    assert.deepEqual(readRegistry(home).trustPolicy?.preferredSkills,['fresh--3333333333333333']);
  } finally {release();lock.close();}
});

test('trusted search stays bounded against a 10,000-entry indexed catalogue', () => {
  const root = temp();
  createSkill(root, 'catalogue-seed', 'catalogue-seed', 'Searchable capability for a synthetic catalogue scale check.');
  const home = join(temp(), 'large-catalogue-data');
  const seed = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(seed.id, home);
  const db = new DatabaseSync(join(home, 'index.sqlite'));
  try {
    db.exec('BEGIN IMMEDIATE');
    const skillRow = db.prepare('INSERT INTO skills (id, name, description, body, sha256, record_json, runtime_trusted, instruction_loading, preferred) VALUES (?, ?, ?, ?, ?, ?, 1, 1, 0)');
    const searchRow = db.prepare('INSERT INTO skill_search (id, name, description, body) VALUES (?, ?, ?, ?)');
    for (let index = 0; index < 10_000; index++) {
      const id = `synthetic-${index.toString().padStart(5, '0')}--${index.toString(16).padStart(16, '0')}`;
      const skill = { ...seed, id, name: `synthetic-${index}`, description: 'Bounded catalogue search regression fixture.' };
      skillRow.run(id, skill.name, skill.description, 'Bounded catalogue search regression fixture.', seed.sha256, JSON.stringify(skill));
      searchRow.run(id, skill.name, skill.description, 'Bounded catalogue search regression fixture.');
    }
    db.prepare("UPDATE index_state SET value = '10001' WHERE key = 'registry_count'").run();
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  } finally { db.close(); }
  assert.ok(searchTrustedSkills('bounded catalogue search regression', 25, home).length <= 25);
});

test('source update checks report new hashes without changing package trust or registry state', async () => {
  const root = temp();
  const skillDir = createSkill(root, 'update-candidate', 'update-candidate', 'Existing source package for update comparison.');
  const home = join(temp(), 'updates-data');
  const initial = await checkSourceUpdates(root, home);
  assert.equal(initial.new.length, 1);
  assert.equal(initial.updates.length, 0);
  const imported = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills[0]!;
  trustSkill(imported.id, home);
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: update-candidate\ndescription: Revised source package with better instructions.\n---\n\nUse the revised workflow.\n');
  const proposal = await checkSourceUpdates(root, home);
  assert.equal(proposal.updates.length, 1);
  assert.equal(proposal.updates[0]?.currentId, imported.id);
  assert.equal(proposal.updates[0]?.candidateId, `update-candidate--${proposal.updates[0]?.candidateSha256.slice(0, 16)}`);
  assert.equal(proposal.updates[0]?.trustChanges, false);
  assert.equal(readRegistry(home).skills[0]?.id, imported.id);
  assert.equal(readRegistry(home).skills[0]?.runtimeTrust, 'trusted');
});

test('explicit authored identity keeps deliberate revisions together and separates unrelated packages', async () => {
  const firstRoot = temp();
  const firstDir = createSkill(firstRoot, 'authored-notes', 'authored-notes', 'Revision one.');
  const home = join(temp(), 'authored-identity-home');
  const stableIdentity = `authored:${'a'.repeat(64)}`;
  await installSource(firstRoot, home, true, stableIdentity);
  writeFileSync(join(firstDir, 'SKILL.md'), '---\nname: authored-notes\ndescription: authored-notes\n---\n\nRevision two.\n');
  await installSource(firstRoot, home, true, stableIdentity);
  const same = readRegistry(home).packageVersions.filter(record => record.namespace === stableIdentity);
  assert.equal(same.length, 2);
  const otherRoot = temp();
  createSkill(otherRoot, 'authored-notes', 'authored-notes', 'Unrelated authored package.');
  await installSource(otherRoot, home, true, `authored:${'b'.repeat(64)}`);
  const identities = new Set(readRegistry(home).packageVersions.filter(record => record.name === 'authored-notes').map(record => record.logicalId));
  assert.equal(identities.size, 2);
});

test('GitHub and nested GitLab tree URLs resolve to repository subpaths', () => {
  assert.deepEqual(parseGitSource('https://github.com/owner/repo/tree/main/skills/review'), { repository: 'https://github.com/owner/repo.git', branch: 'main', path: 'skills/review' });
  assert.deepEqual(parseGitSource('https://gitlab.com/group/nested/repo/-/tree/v1/skills/review'), { repository: 'https://gitlab.com/group/nested/repo.git', branch: 'v1', path: 'skills/review' });
  assert.deepEqual(parseGitSource('https://gitlab.com/group/repo.git'), { repository: 'https://gitlab.com/group/repo.git' });
  assert.equal(parseGitSource('https://example.com/repo'), undefined);
});

test('legacy bulk update application is disabled in favor of exact-candidate plans', async () => {
  const root = temp();
  const skillDir = createSkill(root, 'update-candidate', 'update-candidate', 'Existing source package for update comparison.');
  const home = join(temp(), 'updates-data');
  const imported = importSkills(scanSkills(root, [{ path: root, harness: 'fixture' }]), home).skills.find(skill => skill.name === 'update-candidate')!;
  trustSkill(imported.id, home);
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: update-candidate\ndescription: Revised source package with better instructions.\n---\n\nUse the revised workflow.\n');
  createSkill(root, 'new-skill', 'new-skill', 'New packages are not included in an update apply.');

  await assert.rejects(applySourceUpdates(root, home), /Bulk source update application is disabled/);
  const registry = readRegistry(home);
  assert.equal(registry.skills.find(skill => skill.id === imported.id)?.runtimeTrust, 'trusted');
  assert.equal(registry.skills.length, 1);
  assert.equal(registry.skills.some(skill => skill.name === 'new-skill'), false);
});

test('install imports a local archive before temporary extraction is cleaned up', async () => {
  const root = temp();
  const archivePath = join(root, 'skill.tgz');
  writeFileSync(archivePath, tarFile('package/archive-skill/SKILL.md', '---\nname: archive-skill\ndescription: Imported from a checked archive.\n---\n\nArchive content.\n'));
  const home = join(temp(), 'archive-install-data');
  const result = await installSource(archivePath, home);
  assert.equal(result.imported, 1);
  assert.match(getSkill(result.skills[0]!.id, home).content, /Archive content/);
});

test('source preview returns hashes without importing or changing trust', async () => {
  const root = temp();
  createSkill(root, 'preview-only', 'preview-only', 'A candidate shown before import.');
  const preview = await previewSource(root);
  assert.equal(preview.discovered, 1);
  assert.equal(preview.valid[0]?.id, `preview-only--${preview.valid[0]?.sha256.slice(0, 16)}`);
  assert.deepEqual(readdirSync(root), ['preview-only']);
});

test('source preview orders names and distinct same-name content hashes independently of filesystem discovery order', async () => {
  const first = temp(), second = temp();
  const samples = [
    ['z-skill', 'z-skill', 'Last display name.'],
    ['z-family/same-name', 'same-name', 'Distinct content one.'],
    ['a-family/same-name', 'same-name', 'Distinct content two.'],
    ['a-skill', 'a-skill', 'First display name.'],
    ['invalid-z', 'wrong-folder-name', 'Excluded Z.'],
    ['invalid-a', 'wrong-folder-name', 'Excluded A.']
  ] as const;
  for (const [directory, name, description] of samples) createSkill(first, directory, name, description);
  for (const [directory, name, description] of [...samples].reverse()) createSkill(second, directory, name, description);
  const a = await previewSource(first), b = await previewSource(second);
  assert.equal(a.discovered, 6);
  assert.deepEqual(a.valid.map(row => row.name), ['a-skill', 'same-name', 'same-name', 'z-skill']);
  const same = a.valid.filter(row => row.name === 'same-name');
  assert.notEqual(same[0]?.sha256, same[1]?.sha256);
  assert.ok(same[0]!.sha256 < same[1]!.sha256);
  assert.deepEqual(a.excluded.map(row => row.name), ['invalid-a', 'invalid-z']);
  assert.deepEqual(a.valid, b.valid);
  assert.deepEqual(a.excluded, b.excluded);
  assert.equal(a.complete, true); assert.equal(b.complete, true);
});

test('create CLI imports authored instructions as runtime-untrusted and refuses overwrite', () => {
  const root = temp();
  const instructions = join(root, 'instructions.md');
  const output = join(root, 'my-notes');
  const home = join(root, 'library');
  writeFileSync(instructions, '# Instructions\n\nWrite concise notes.');
  const run = () => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/cli.js', 'create', 'my-notes', '--description', 'Capture useful notes.', '--instructions', instructions, '--output', output, '--json'], { encoding: 'utf8', env: { ...process.env, HARNESS_BUDDY_HOME: home } });
  const created = run();
  assert.equal(created.status, 0, created.stderr);
  assert.equal(JSON.parse(created.stdout).skill.runtimeTrust, 'untrusted');
  assert.match(readFileSync(join(output, 'SKILL.md'), 'utf8'), /Write concise notes\./);
  assert.notEqual(run().status, 0);
  assert.match(readFileSync(join(output, 'SKILL.md'), 'utf8'), /Write concise notes\./);
});
