import assert from 'node:assert/strict';
import type { SpawnSyncReturns } from 'node:child_process';

// Node's pinned Windows libuv backend calls TerminateProcess(handle, 1)
// for SIGKILL. A child which kills itself is observed by its parent as
// status 1 without a POSIX signal. The synchronous exact fault-point
// marker is mandatory as well as each surrounding recovery assertion.
export function assertHardTermination(child: SpawnSyncReturns<string>, point: string): void {
  assert.equal(child.error, undefined, `child process failed to launch at ${point}`);
  const evidence=child.stderr.split(/\r?\n/).filter(line=>line.startsWith('HB_TEST_HARD_TERMINATION:'));
  assert.deepEqual(evidence,[`HB_TEST_HARD_TERMINATION:${point}`],child.stderr);
  if(process.platform==='win32'){
    assert.equal(child.signal,null,child.stderr);
    assert.equal(child.status,1,child.stderr);
  }else{
    assert.equal(child.signal,'SIGKILL',child.stderr);
    assert.equal(child.status,null,child.stderr);
  }
}
