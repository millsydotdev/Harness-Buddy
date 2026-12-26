import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawn} from 'node:child_process';
import {createRegistrationProgress, requireRegistrationRetirement, RegistrationFixtureRetirementError, stripHbFixtureControls, registrationFixtureEnv} from './registration-cli-fixture-progress.mjs';

const mark=count=>'HB_TEST_REGISTRATION_ACL_COMPLETED '+count;
test('only sequential actual ACL completion receipts renew the original bounded allowance',()=>{
  const progress=createRegistrationProgress({stageMs:10_000,started:0,requireNative:true});
  assert.equal(progress.deadline(),10000);
  assert.equal(progress.accept('arbitrary child progress or stderr',9000),false);
  assert.equal(progress.deadline(),10000);
  assert.equal(progress.accept(mark(1),9999),true);
  assert.equal(progress.deadline(),19999);
  assert.throws(()=>progress.accept(mark(1),10001),/duplicate/);
  assert.throws(()=>progress.accept(mark(3),10001),/out of order/);
  assert.equal(progress.accept(mark(2),18000),true);
  assert.equal(progress.finish(27999),2);
  assert.throws(()=>progress.finish(28001),/deadline/);
  const absent=createRegistrationProgress({stageMs:10000,started:0,requireNative:true});
  assert.throws(()=>absent.finish(5000),/no checked ACL receipt/);
  assert.throws(()=>absent.accept(mark(1),10001),/deadline/);
});
test('registration receipt count and hard total are finite, POSIX never gains extra time',()=>{
  const fast=createRegistrationProgress({stageMs:30_000,started:10,requireNative:true});
  for(let i=1;i<=64;i++)fast.accept(mark(i),10+i);
  assert.throws(()=>fast.accept(mark(65),80),/count exceeds bound/);
  const total=createRegistrationProgress({stageMs:30_000,started:0,requireNative:true});
  for(let i=1;i<=5;i++)total.accept(mark(i),i*29_000);
  assert.equal(total.deadline(),150_000);
  assert.throws(()=>total.finish(150001),/deadline/);
  const posix=createRegistrationProgress({stageMs:10000,started:0,requireNative:false});
  assert.throws(()=>posix.accept(mark(1),100),/non-Windows/);
  assert.equal(posix.finish(9999),0);
  assert.throws(()=>posix.finish(10001),/deadline/);
});

test('failed registration retirement waits on genuine child close, otherwise marks root unsafe to remove',async()=>{
  const primary=new Error('authored failure');
  const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',shell:false});
  let closed=false;
  const receipt=new Promise(resolve=>child.once('close',()=>{closed=true;resolve();}));
  await requireRegistrationRetirement(receipt,()=>child.kill('SIGKILL'),primary);
  assert.equal(closed,true);
  await assert.rejects(requireRegistrationRetirement(new Promise(()=>{}),()=>false,primary,10),error=>{
    assert.ok(error instanceof RegistrationFixtureRetirementError);assert.equal(error.errors[0],primary);
    assert.match(String(error.errors[1]),/No actual child close receipt/);return true;
  });
  const terminationFailure=new Error('authored termination refusal');
  await assert.rejects(requireRegistrationRetirement(new Promise(()=>{}),()=>{throw terminationFailure;},primary,10),error=>{
    assert.ok(error instanceof RegistrationFixtureRetirementError);assert.deepEqual(error.errors,[primary,terminationFailure]);return true;
  });
});
test('packed and registration environments reject inherited fault and observation switches, including case aliases',()=>{
  const input={HARNESS_BUDDY_TEST_FAULT:'x',HARNESS_BUDDY_TEST_SETUP_PROGRESS:'x',harness_buddy_testing:'1',
    HARNESS_BUDDY_TEST_REGISTRATION_PROGRESS:'stale',HOME:'/fixture',HARNESS_BUDDY_HOME:'/library'};
  assert.deepEqual(stripHbFixtureControls(input),{HOME:'/fixture',HARNESS_BUDDY_HOME:'/library'});
  assert.deepEqual(registrationFixtureEnv(input),{HOME:'/fixture',HARNESS_BUDDY_HOME:'/library',
    HARNESS_BUDDY_TESTING:'1',HARNESS_BUDDY_TEST_REGISTRATION_PROGRESS:'1'});
  assert.equal(input.HARNESS_BUDDY_TEST_FAULT,'x');
});
