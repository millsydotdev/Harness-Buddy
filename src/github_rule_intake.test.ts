import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { approveCapabilityActivation, importCapability, inspectCapability, previewCapabilityWiring, restoreWiring, trustCapability, wireCapability } from './capabilities.js';
import { applyGithubRule, applyGithubRuleBatch, discoverGithubRules, previewGithubRule, previewGithubRuleBatch } from './github_rule_intake.js';
import type { HttpsTransport } from './sources.js';

test('pinned GitHub rule previews without writes and imports exact bytes and license as untrusted', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hb-github-rule-')));
  const original = process.env.HARNESS_BUDDY_TESTING;
  process.env.HARNESS_BUDDY_TESTING = '1';
  try {
    const repository = 'sample/fixture-rules', revision = 'a'.repeat(40), root = 'b'.repeat(40), folder = 'c'.repeat(40);
    const rule = Buffer.from('---\ndescription: A rule fixture\n---\n\nRun the approved tests.\nÉléments.\n');
    const license = Buffer.from('MIT License\n\nCopyright (c) Test Author\n\nPermission is hereby granted, free of charge. THE SOFTWARE IS PROVIDED "AS IS".\n');
    const item = (path: string, bytes: Buffer) => ({
      path, type: 'blob', mode: '100644', size: bytes.length,
      sha: createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'),
    });
    const entry = item('clean-code.instructions.md', rule), lic = item('LICENSE', license);
    const otherRule = Buffer.from('---\ndescription: Another rule fixture\n---\n\nUse the approved formatter.\n');
    const other = item('formatter.instructions.md', otherRule);
    const copy = {...entry,path:'copy.instructions.md'};
    const prefix = `/repos/${repository}`;
    const path = 'instructions/' + entry.path;
    const calls: string[] = [];
    let mode = 'normal';
    const transport = {
      lookup: async () => [{address: '1.1.1.1', family: 4}],
      request: async (url: URL) => {
        assert.equal(url.origin, 'https://api.github.com');
        calls.push(url.pathname);
        if (mode === 'redirect') return { status: 302, location: 'https://example.invalid/' };
        let data: unknown;
        if (url.pathname === prefix + '/git/commits/' + revision) data = {sha:revision,tree:{sha:root}};
        else if (url.pathname === prefix + '/git/trees/' + root)
          data = {sha:root,truncated:mode === 'truncated',tree:[lic,{ type:'tree',mode:'040000',path:'instructions',sha:folder }]};
        else if (url.pathname === prefix + '/git/trees/' + folder)
          data = {sha:folder,truncated:false,tree:[entry,other,copy,{...entry,path:'linked.instructions.md',mode:'120000'},
            ...(mode === 'override' ? [{...lic,path:'COPYING'}] : [])]};
        else if (url.pathname === prefix + '/license') {
          assert.equal(url.searchParams.get('ref'), revision);
          data = {...lic,license:{spdx_id:mode === 'not-mit' ? 'Apache-2.0' : 'MIT'}};
        } else if (url.pathname === prefix + '/git/blobs/' + lic.sha) data = {...lic,encoding:'base64',content:license.toString('base64')};
        else if (url.pathname === prefix + '/git/blobs/' + other.sha) {
          if(mode==='rate-limit')return {status:429};
          data={...other,encoding:'base64',content:otherRule.toString('base64')};
        }
        else if (url.pathname === prefix + '/git/blobs/' + entry.sha) data = {...entry,encoding:'base64',
          content:(mode === 'tampered' ? Buffer.alloc(rule.length, 65) : rule).toString('base64')};
        else throw new Error('Unexpected GitHub test request');
        return {status:200, bytes:Buffer.from(JSON.stringify(data))};
      },
    } as unknown as HttpsTransport;
    const scope = { repository, revision, transport };
    const selection = {...scope,path};
    assert.deepEqual((await discoverGithubRules(scope)).candidates.map(e => e.path),[path,'instructions/'+other.path,'instructions/'+copy.path]);
    assert.ok(!calls.some(p => p.includes('/git/blobs/')));
    assert.equal(existsSync(join(home,'registry.json')),false);
    const {plan, planId}=await previewGithubRule(selection);
    assert.equal(plan.path,path);
    assert.equal(plan.license.spdx,'MIT');
    assert.equal(existsSync(join(home,'registry.json')),false);
    await assert.rejects(applyGithubRule({...selection,planId:'f'.repeat(64),home}),/Plan differs/);
    for (const [failure,expected] of [['not-mit',/MIT root license/],['tampered',/integrity/],['truncated',/tree is incomplete/],
      ['override',/alternate license/],['redirect',/Redirects are not allowed/]] as const) {
      mode=failure;
      await assert.rejects(previewGithubRule(selection),expected);
    }
    mode='normal';
    const applied=await applyGithubRule({...selection,planId,home});
    assert.equal(applied.runtimeTrust,'untrusted');
    assert.equal(applied.wiredByImport,false);
    const verified=inspectCapability(applied.id,home);
    assert.equal(verified.capability.activationHash,undefined);
    assert.equal(verified.capability.trustHash,undefined);
    assert.deepEqual(verified.capability.sources.map(s=>s.path),[plan.sourceUrl]);
    assert.deepEqual(readFileSync(join(verified.path,entry.path)),rule);
    assert.deepEqual(readFileSync(join(verified.path,'LICENSE')),license);
    assert.equal((await applyGithubRule({...selection,planId,home})).id,applied.id);
    const host = join(home,'disposable-host');
    mkdirSync(host);
    assert.throws(() => wireCapability(applied.id,'cursor',host,home,'project'),/trust|approval/i);
    trustCapability(applied.id,home);
    approveCapabilityActivation(applied.id,home);
    // Reviewing the exact imported Copilot-style rule does not authorize
    // automatic translation of foreign source applicability into Cursor MDC.
    assert.throws(()=>previewCapabilityWiring(applied.id,'cursor',host,home,'global'),/preview-only/);
    assert.throws(()=>wireCapability(applied.id,'cursor',host,home,'global'),/preview-only/);
    assert.throws(()=>previewCapabilityWiring(applied.id,'cursor',host,home,'project'),/foreign source applicability/);
    assert.throws(()=>wireCapability(applied.id,'cursor',host,home,'project'),/foreign source applicability/);
    assert.equal(existsSync(join(host,'.cursor')),false);
    assert.deepEqual(readFileSync(join(verified.path,entry.path)),rule);
    assert.deepEqual(readFileSync(join(verified.path,'LICENSE')),license);

    // Independently authored native Cursor rule, with an explicit activation
    // mode and separate exact trust/approval, not a conversion by import.
    const nativeSource=join(home,'authored-native');
    mkdirSync(nativeSource);
    const native=Buffer.from('---\ndescription: Authored native fixture\nalwaysApply: false\n---\n\nReview this explicit local fixture.\n');
    writeFileSync(join(nativeSource,'clean-code.mdc'),native);
    const nativeRule=importCapability('rule',nativeSource,{name:'clean-code',home});
    assert.notEqual(nativeRule.id,applied.id);
    assert.throws(()=>wireCapability(nativeRule.id,'cursor',host,home,'project'),/trust|approval/i);
    trustCapability(nativeRule.id,home);
    approveCapabilityActivation(nativeRule.id,home,'cursor');
    const wiring=previewCapabilityWiring(nativeRule.id,'cursor',host,home,'project');
    assert.equal(wiring.destinations.length,1);
    assert.equal(wiring.destinations[0]!.path,'clean-code.mdc');
    const wired=wireCapability(nativeRule.id,'cursor',host,home,'project');
    assert.deepEqual(readFileSync(join(wired.target,'clean-code.mdc')),native);
    assert.equal(existsSync(join(wired.target,'LICENSE')),false);
    restoreWiring(wired.transaction,home,host);
    assert.equal(existsSync(join(wired.target,'clean-code.mdc')),false);

    const reviewedBatch=await previewGithubRuleBatch({...scope,paths:[path,'instructions/'+other.path,'instructions/'+copy.path]});
    await assert.rejects(applyGithubRuleBatch({manifest:reviewedBatch.manifest,batchId:'f'.repeat(64),home,transport}),/digest/);
    mode='rate-limit';
    const interrupted=await applyGithubRuleBatch({manifest:reviewedBatch.manifest,batchId:reviewedBatch.batchId,home,transport});
    assert.equal(interrupted.complete,false);
    assert.equal(interrupted.duplicates,1);
    assert.equal(interrupted.refused,1);
    assert.equal(interrupted.remaining,2);
    assert.equal(interrupted.stopped?.path,'instructions/'+other.path);
    mode='normal';
    const resumed=await applyGithubRuleBatch({manifest:reviewedBatch.manifest,batchId:reviewedBatch.batchId,home,transport});
    assert.equal(resumed.complete,true);
    assert.equal(resumed.added,1);
    assert.equal(resumed.duplicates,2);
    assert.equal(resumed.progress[2]?.id,applied.id);
    assert.equal(inspectCapability(resumed.progress[1]!.id,home).capability.runtimeTrust,'untrusted');
  } finally {
    if (original === undefined) delete process.env.HARNESS_BUDDY_TESTING; else process.env.HARNESS_BUDDY_TESTING=original;
    rmSync(home,{recursive:true,force:true});
  }
});
