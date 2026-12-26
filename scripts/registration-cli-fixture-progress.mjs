import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';

const marker='HB_TEST_REGISTRATION_ACL_COMPLETED ';
const hardMaximumMs=150_000;
const maxReceipts=64;
const outputLimit=1024*1024;

// The fixture process owns these fixed deadlines. Only ordered completion
// receipts from the real, fully checked native ACL review advance a stage.
// Unknown stderr, duplicate/reordered/malformed receipts, process liveness
// and partial lines never extend an allowance.
export function createRegistrationProgress({stageMs,started,requireNative}){
  assert.ok(Number.isInteger(stageMs)&&stageMs>0&&stageMs<=30_000);
  assert.ok(Number.isFinite(started));
  const hardDeadline=started+hardMaximumMs;
  let deadline=started+stageMs, count=0;
  const check=now=>assert.ok(now<=deadline&&now<=hardDeadline,'Registration fixture exceeded its fixed stage or hard deadline');
  return {
    deadline:()=>deadline,
    accept(line,now){
      check(now);
      if(!line.startsWith(marker))return false;
      assert.ok(requireNative,'Unexpected native receipt from a non-Windows registration fixture');
      assert.equal(line,marker+(count+1),'Registration ACL completion receipt is malformed, duplicate or out of order');
      assert.ok(++count<=maxReceipts,'Registration fixture ACL receipt count exceeds bound');
      deadline=Math.min(hardDeadline,now+stageMs);
      return true;
    },
    finish(now){
      check(now);
      assert.ok(!requireNative||count>0,'Native registration fixture produced no checked ACL receipt');
      return count;
    },
  };
}

export class RegistrationFixtureRetirementError extends AggregateError{
  constructor(primary,retirement){
    super([primary,retirement],'Registration fixture child retirement unconfirmed; disposable fixture retained');
  }
}

// POSIX and case-insensitive Windows environments both exclude inherited
// fault injection, test observation and unrelated test switches.
export function stripHbFixtureControls(env){
  return Object.fromEntries(Object.entries(env).filter(([key])=>!/^HARNESS_BUDDY_TEST(?:ING$|_)/i.test(key)));
}

export function registrationFixtureEnv(env){
  return {...stripHbFixtureControls(env),HARNESS_BUDDY_TESTING:'1',HARNESS_BUDDY_TEST_REGISTRATION_PROGRESS:'1'};
}

// The actual child's close event is the only cleanup receipt. A kill return
// value proves neither exit nor closed stdio. Never hide unconfirmed close
// behind the primary operation failure.
export function requireRegistrationRetirement(close,terminate,primary,retireMs=5000){
  return new Promise((resolve,reject)=>{
    let terminationError;
    const deadline=performance.now()+retireMs;
    const retirement=setTimeout(()=>reject(new RegistrationFixtureRetirementError(primary,
      terminationError??new Error('No actual child close receipt before retirement deadline'))),retireMs);
    close.then(()=>{
      clearTimeout(retirement);
      if(performance.now()>deadline)reject(new RegistrationFixtureRetirementError(primary,
        terminationError??new Error('Actual child close arrived after retirement deadline')));
      else resolve();
    },error=>{clearTimeout(retirement);reject(new RegistrationFixtureRetirementError(primary,error));});
    try{terminate();}
    catch(error){terminationError=error;}
  });
}

export async function runRegistrationFixture(cli,args,{cwd,env,stageMs}){
  assert.ok(typeof cli==='string'&&Array.isArray(args)&&['register','remove','status','list'].includes(args[0])&&args.at(-1)==='--json');
  const requireNative=process.platform==='win32';
  const progress=createRegistrationProgress({stageMs,started:performance.now(),requireNative});
  const child=spawn(process.execPath,['--disable-warning=ExperimentalWarning',cli,'registrations',...args],{
    cwd,env:registrationFixtureEnv(env),
    stdio:['ignore','pipe','pipe'],windowsHide:true,shell:false});
  return await new Promise((resolve,reject)=>{
    let timer,failed,stdout=[],stdoutBytes=0,stderrLine='',stderrBytes=0;
    let acknowledgeClose;
    const actualClose=new Promise(resolveClose=>{acknowledgeClose=resolveClose;});
    const fail=error=>{
      if(failed)return;
      failed=error;clearTimeout(timer);
      // Never settle failure as safely retired until the direct child's close
      // receipt arrives. The outer owner keeps the disposable root if it does not.
      void requireRegistrationRetirement(actualClose,()=>{
        if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
      },failed).then(()=>reject(failed),error=>{
        child.stdout.destroy();child.stderr.destroy();child.unref();
        reject(error);
      });
    };
    const arm=()=>{
      clearTimeout(timer);
      timer=setTimeout(()=>fail(new Error('Registration fixture timed out awaiting genuine ACL completion or exit')),Math.max(0,Math.ceil(progress.deadline()-performance.now())));
    };
    arm();
    child.stdout.on('data',chunk=>{
      if(failed)return;
      stdoutBytes+=chunk.length;
      if(stdoutBytes>outputLimit)fail(new Error('Registration fixture stdout exceeds bound'));
      else stdout.push(chunk);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data',chunk=>{
      if(failed)return;
      stderrBytes+=Buffer.byteLength(chunk);
      if(stderrBytes>outputLimit){fail(new Error('Registration fixture stderr exceeds bound'));return;}
      stderrLine+=chunk;
      let end;
      while(!failed&&(end=stderrLine.indexOf('\n'))>=0){
        const line=stderrLine.slice(0,end).replace(/\r$/,'');stderrLine=stderrLine.slice(end+1);
        try{if(progress.accept(line,performance.now()))arm();}
        catch(error){fail(error);}
      }
    });
    child.once('error',()=>fail(new Error('Registration fixture process failed to start')));
    child.once('close',(code,signal)=>{
      clearTimeout(timer);acknowledgeClose();
      if(failed)return; // retirement promise alone settles the failed path
      try{
        assert.ok(!stderrLine.startsWith(marker),'Incomplete registration ACL receipt');
        assert.equal(signal,null,'Registration fixture process terminated');
        assert.equal(code,0,'Actual registration fixture failed: '+args[0]);
        progress.finish(performance.now());
        resolve(JSON.parse(Buffer.concat(stdout).toString('utf8')));
      }catch(error){reject(error);}
    });
  });
}
