import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyProjectBlueprint, generateBlueprintLock, initProjectBlueprint, previewProjectBlueprint } from './blueprints.js';
import { getProjectPreferences, lintSkillDirectory, listCollections, removeFromCollection, searchSkillsWithCollections, setProjectPreferences, upsertCollection } from './collections_lint.js';
import { generateShellCompletion } from './completions.js';
import { listGoals } from './goals.js';
import { startMcpHttpServer } from './mcp_http.js';
import { mergeManagedRuleBlock, renderCursorMdcRule, renderGooseYamlRecipe } from './native_config.js';
import { getProjectSecurityPolicy } from './security_guard.js';
import { importSkills, scanSkills, trustSkill } from './skills.js';

test('Phase 3: Portable companion.json blueprint & companion.lock.json preview, lock verification, and apply without auto-trust', () => {
  const root = mkdtempSync(join(tmpdir(), 'sm-bp-'));
  const home = join(root, 'sm-home');
  const project = join(root, 'repo');
  const srcRoot = join(root, 'skills');
  mkdirSync(project, { recursive: true });
  mkdirSync(join(srcRoot, 'api-design'), { recursive: true });
  writeFileSync(join(srcRoot, 'api-design', 'SKILL.md'), '---\nname: api-design\ndescription: REST API design rules.\nlicense: MIT\n---\n\nDesign clean endpoints.\n');

  try {
    const imported = importSkills(scanSkills(srcRoot, [{ path: srcRoot, harness: 'fixture' }]), home);
    const skill = imported.skills[0]!;
    trustSkill(skill.id, home);

    const init = initProjectBlueprint(project, {
      name: 'demo-service',
      securityProfile: 'strict',
      requiredChecks: ['npm-test'],
      requiredSkills: ['api-design'],
      lspPresets: ['typescript'],
      skills: ['api-design'],
      home
    });
    assert.equal(existsSync(init.path), true);

    const locked = generateBlueprintLock(project, home);
    assert.equal(locked.lockfile.skills[0]?.sha256, skill.sha256);

    const preview = previewProjectBlueprint(project, home);
    assert.equal(preview.present, true);
    assert.equal(preview.lockfileInSync, true);
    assert.equal(preview.automaticTrust, false);
    assert.equal(preview.matched.length, 1);

    const applied = applyProjectBlueprint(project, home);
    assert.equal(applied.applied, true);
    assert.equal(getProjectSecurityPolicy(project, home).profile, 'strict');
    assert.deepEqual(applied.projectedIds, [skill.id]);
    assert.ok(listGoals({ projectPath: project, status: 'active', home }).length >= 1);

    // Tampered lockfile hash must fail closed on apply
    const lockPath = join(project, 'companion.lock.json');
    const lockObj = JSON.parse(readFileSync(lockPath, 'utf8')) as { skills: { sha256: string }[] };
    lockObj.skills[0]!.sha256 = '0'.repeat(64);
    writeFileSync(lockPath, JSON.stringify(lockObj, null, 2));
    assert.throws(() => applyProjectBlueprint(project, home), /SHA-256 mismatch/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 3: Collections, tags, aliases, project-scoped preferences, and package linter work cleanly', () => {
  const root = mkdtempSync(join(tmpdir(), 'sm-col-'));
  const home = join(root, 'sm-home');
  const project = join(root, 'proj');
  const skillDir = join(root, 'skills', 'clean-skill');
  mkdirSync(project, { recursive: true });
  mkdirSync(join(skillDir, 'docs'), { recursive: true });
  writeFileSync(join(skillDir, 'docs', 'guide.md'), '# Guide\n');
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: clean-skill\ndescription: Clean database migrations guide.\nlicense: Apache-2.0\n---\n\nSee [guide](docs/guide.md).\n');

  try {
    // 1. Linter passes clean skill & catches broken links / secrets
    const okLint = lintSkillDirectory(skillDir);
    assert.equal(okLint.ok, true);
    assert.equal(okLint.license, 'Apache-2.0');
    assert.equal(okLint.brokenLinks.length, 0);

    const brokenDir = join(root, 'broken-skill');
    mkdirSync(brokenDir, { recursive: true });
    writeFileSync(join(brokenDir, 'SKILL.md'), '---\nname: broken-skill\ndescription: Broken link skill.\n---\n\nSee [missing](docs/nope.md) and ghp_123456789012345678901234567890\n');
    const badLint = lintSkillDirectory(brokenDir);
    assert.equal(badLint.ok, false);
    assert.deepEqual(badLint.brokenLinks, ['docs/nope.md']);
    assert.ok(badLint.errors.some(e => /secret/i.test(e)));

    // 2. Collections + project-scoped preference boost
    const imp = importSkills(scanSkills(join(root, 'skills'), [{ path: join(root, 'skills'), harness: 'fixture' }]), home);
    const skillId = imp.skills[0]!.id;
    trustSkill(skillId, home);

    upsertCollection({ name: 'backend', tags: ['sql', 'postgres'], aliases: ['ddl'], itemIds: [skillId], home });
    assert.equal(listCollections(home).length, 1);

    setProjectPreferences({ projectPath: project, preferredCollections: ['backend'], preferredTags: ['postgres'], home });
    assert.deepEqual(getProjectPreferences(project, home).preferredCollections, ['backend']);

    const hits = searchSkillsWithCollections('ddl', { projectPath: project, home });
    assert.equal(hits[0]?.id, skillId);
    assert.equal(hits[0]?.projectBoosted, true);

    removeFromCollection('backend', [skillId], home);
    assert.equal(listCollections(home)[0]?.itemIds.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 3: Managed rule blocks, Cursor .mdc, Goose YAML recipes, shell completions, and loopback-only HTTP MCP server', async () => {
  // 1. Native format renderers
  const merged1 = mergeManagedRuleBlock('# Existing AGENTS\nKeep this.', 'code-style', 'Always write tests.');
  assert.match(merged1, /Keep this\./);
  assert.match(merged1, /<!-- harness-buddy-rule:code-style:begin -->/);
  const merged2 = mergeManagedRuleBlock(merged1, 'code-style', 'Updated rule text.');
  assert.match(merged2, /Updated rule text\./);
  assert.doesNotMatch(merged2, /Always write tests\./);

  const cursorMdc = renderCursorMdcRule('# Style\nUse strict TS.', 'style', ['src/**/*.ts']);
  assert.match(cursorMdc, /^---\n/);
  assert.match(cursorMdc, /globs:/);

  const gooseYaml = renderGooseYamlRecipe('---\ndescription: Release check\n---\nRun tests.', 'release-check');
  assert.match(gooseYaml, /version: 1\.0\.0/);
  assert.match(gooseYaml, /title: release-check/);

  // 2. Shell completions
  assert.match(generateShellCompletion('bash'), /complete -F _harness_buddy_completions harness-buddy/);
  assert.match(generateShellCompletion('zsh'), /#compdef harness-buddy\n/);
  assert.match(generateShellCompletion('fish'), /complete -c harness-buddy/);

  // 3. Loopback-only HTTP MCP server refuses non-loopback, enforces Bearer auth, serves tools/list & tools/call
  const root = mkdtempSync(join(tmpdir(), 'sm-http-'));
  const home = join(root, 'sm-home');
  await assert.rejects(startMcpHttpServer({ host: '0.0.0.0', home }), /only binds to loopback/i);

  const started = await startMcpHttpServer({ host: '127.0.0.1', port: 0, home, mode: 'runtime' });
  try {
    const health = await fetch(`http://127.0.0.1:${started.port}/health`);
    assert.equal(health.status, 200);

    const unauth = await fetch(started.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(unauth.status, 401);

    const auth={ 'content-type':'application/json',authorization:`Bearer ${started.token}` };
    const init=await fetch(started.url,{method:'POST',headers:auth,body:JSON.stringify({jsonrpc:'2.0',id:0,method:'initialize',params:{protocolVersion:'2025-06-18'}})});
    assert.equal(init.status,200);const sid=init.headers.get('mcp-session-id');assert.ok(sid);
    const sessionHeaders={...auth,'mcp-session-id':sid,'mcp-protocol-version':'2025-06-18'};
    const ready=await fetch(started.url,{method:'POST',headers:sessionHeaders,body:JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})});assert.equal(ready.status,202);
    const toolsRes = await fetch(started.url, {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    });
    assert.equal(toolsRes.status, 200);
    const toolsJson = await toolsRes.json() as { result: { tools: { name: string }[] } };
    assert.ok(toolsJson.result.tools.some(t => t.name === 'blueprint_status'));
    assert.ok(toolsJson.result.tools.every(t => t.name !== 'source_install'));

    const callRes = await fetch(started.url, {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'product_status', arguments: {} } })
    });
    assert.equal(callRes.status, 200);
    const callJson = await callRes.json() as { result: { content: { text: string }[] } };
    assert.equal((JSON.parse(callJson.result.content[0]!.text) as { mode: string }).mode, 'runtime');
  } finally {
    await started.close();
    rmSync(root, { recursive: true, force: true });
  }
});
