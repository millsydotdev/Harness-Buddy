import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, linkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { importCapability, trustCapability, approveCapabilityActivation, inspectCapability } from './capabilities.js';
import { planAiderRuleLaunch, verifyAiderRuleLaunchPlan } from './aider_rule.js';
import { readRegistry, writeRegistry } from './store.js';

test('Aider manual native launch plan uses exact approved rule, no configuration or raw text output', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-aider-rule-')));
  try {
    const source=join(root,'source'), project=join(root,'project'), home=join(root,'registry');
    mkdirSync(source);mkdirSync(project);
    const text='Check authored fixture only.\n';
    writeFileSync(join(source,'CONVENTIONS.md'),text);
    writeFileSync(join(source,'LICENSE'),'Authored local fixture license.\n');
    writeFileSync(join(project,'.aider.conf.yml'),'read: existing.md\n');
    const entry=importCapability('rule',source,{home,name:'audited-conventions'});
    assert.throws(()=>planAiderRuleLaunch(entry.id,project,home),/exact trusted rule/);
    trustCapability(entry.id,home);
    assert.throws(()=>planAiderRuleLaunch(entry.id,project,home),/activation approval/);
    approveCapabilityActivation(entry.id,home);
    const oldRegistry=readFileSync(join(home,'registry.json'));
    const plan=planAiderRuleLaunch(entry.id,project,home);
    assert.equal(plan.argv[0],'--read');
    assert.equal(plan.argv[1],join(inspectCapability(entry.id,home).path,'CONVENTIONS.md'));
    assert.equal(readFileSync(plan.argv[1],'utf8'),text);
    assert.equal(plan.ruleBytes,Buffer.byteLength(text));
    assert.equal(plan.packageSha256,entry.sha256);
    assert.equal(plan.hostVerification,'unobserved');
    assert.equal(plan.processStarted,false);
    assert.equal(plan.configurationChanged,false);
    assert.ok(!JSON.stringify(plan).includes(text.trim()));
    assert.deepEqual(verifyAiderRuleLaunchPlan(entry.id,project,plan.planId,home),plan);
    assert.equal(readFileSync(join(project,'.aider.conf.yml'),'utf8'),'read: existing.md\n');
    assert.deepEqual(readFileSync(join(home,'registry.json')),oldRegistry);
    assert.equal(existsSync(join(project,'CONVENTIONS.md')),false);
    const other=join(root,'other');mkdirSync(other);
    assert.throws(()=>verifyAiderRuleLaunchPlan(entry.id,other,plan.planId,home),/changed/);
    const registry=readRegistry(home);
    delete registry.capabilities.find(item=>item.id===entry.id)!.activationHash;
    writeRegistry(registry,home);
    assert.throws(()=>verifyAiderRuleLaunchPlan(entry.id,project,plan.planId,home),/activation approval/);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('Aider rejects replaced or aliased exact rule bytes and unsupported package kinds',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-aider-negative-')));
  try {
    const source=join(root,'source'),project=join(root,'project'),home=join(root,'registry');
    mkdirSync(source);mkdirSync(project);writeFileSync(join(source,'rule.md'),'Authored rule.');
    const rule=importCapability('rule',source,{home,name:'rule'});
    trustCapability(rule.id,home);approveCapabilityActivation(rule.id,home);
    const plan=planAiderRuleLaunch(rule.id,project,home);
    const alias=join(root,'alias');linkSync(plan.argv[1],alias);
    assert.throws(()=>planAiderRuleLaunch(rule.id,project,home),/linked/);
    rmSync(alias);
    writeFileSync(plan.argv[1],'Tampered rule.');
    assert.throws(()=>verifyAiderRuleLaunchPlan(rule.id,project,plan.planId,home),/integrity|changed/i);
    const other=importCapability('workflow',source,{home,name:'other'});
    trustCapability(other.id,home);approveCapabilityActivation(other.id,home);
    assert.throws(()=>planAiderRuleLaunch(other.id,project,home),/exact trusted rule/);
  } finally { rmSync(root,{recursive:true,force:true}); }
});
