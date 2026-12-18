import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { getLatestCheckpoint, saveCheckpoint } from './goals.js';

const limit = 24_576;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const shaPattern = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
type Handoff = { version: 1; project: string; gitSha: string; summary: string; nextAction: string };

function canonical(path: string): string {
  try { return realpathSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw error;
    return join(canonical(dirname(path)), basename(path));
  }
}

function boundary(project: string, projectPath: string, home: string): string {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(project)) throw new Error('Provide a stable project name with --name.');
  if (!process.env.HARNESS_BUDDY_HOME || !isAbsolute(home) || !isAbsolute(projectPath))
    throw new Error('Provide a dedicated absolute HARNESS_BUDDY_HOME and --project path.');
  const inside = relative(realpathSync(projectPath), canonical(resolve(home)));
  if (!inside || (!isAbsolute(inside) && inside !== '..' && !inside.startsWith('../') && !inside.startsWith('..\\')))
    throw new Error('Use a Harness Buddy data directory outside the project.');
  const sha = execFileSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: projectPath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).trim();
  if (!sha || !shaPattern.test(sha)) throw new Error('Handoff requires a Git checkout with a readable HEAD.');
  return sha;
}

export function exportCloudHandoff(options: { project: string; projectPath: string; home: string; file: string }) {
  const gitSha = boundary(options.project, options.projectPath, options.home);
  const checkpoint = getLatestCheckpoint(options.projectPath, options.home);
  if (!checkpoint || !checkpoint.gitSha || !gitSha.startsWith(checkpoint.gitSha)) throw new Error('Save a checkpoint at the current Git revision before exporting.');
  const handoff: Handoff = { version: 1, project: options.project, gitSha, summary: checkpoint.summary, nextAction: checkpoint.nextAction };
  const bytes = Buffer.from(JSON.stringify(handoff) + '\n');
  if (bytes.length > limit) throw new Error('Checkpoint exceeds the handoff size limit.');
  writeFileSync(options.file, bytes, { flag: 'wx', mode: 0o600 });
  return { sha256: hash(bytes), gitSha, project: options.project, dataOnly: true };
}

export function restoreCloudHandoff(options: { project: string; projectPath: string; home: string; file: string; digest: string; apply: boolean }) {
  const gitSha = boundary(options.project, options.projectPath, options.home);
  if (!/^[0-9a-f]{64}$/.test(options.digest)) throw new Error('Provide the pinned artifact digest with --sha256.');
  const fd = openSync(options.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw new Error('Expected a bounded regular handoff file.');
    const buffer = Buffer.alloc(limit + 1);
    let used = 0;
    while (used < buffer.length) {
      const count = readSync(fd, buffer, used, buffer.length - used, null);
      if (!count) break;
      used += count;
    }
    bytes = buffer.subarray(0, used);
  } finally { closeSync(fd); }
  if (bytes.length > limit || hash(bytes) !== options.digest) throw new Error('Cloud handoff digest mismatch.');
  const data = JSON.parse(bytes.toString('utf8')) as Partial<Handoff> | null;
  if (!data || Object.keys(data).sort().join(',') !== 'gitSha,nextAction,project,summary,version' ||
      data.version !== 1 || data.project !== options.project || data.gitSha !== gitSha ||
      typeof data.summary !== 'string' || !data.summary.trim() || data.summary.length > 1000 ||
      typeof data.nextAction !== 'string' || !data.nextAction.trim() || data.nextAction.length > 500)
    throw new Error('Cloud handoff schema, project, or Git revision does not match.');
  if (!options.apply) return { applied: false, project: data.project, gitSha, dataOnly: true };
  const previous = getLatestCheckpoint(options.projectPath, options.home);
  if (previous) {
    if (previous.gitSha && gitSha.startsWith(previous.gitSha) && previous.summary === data.summary && previous.nextAction === data.nextAction)
      return { applied: false, alreadyPresent: true, project: data.project, gitSha, dataOnly: true };
    throw new Error('The destination already has a different checkpoint; refusing to replace it.');
  }
  const saved = saveCheckpoint({ ...options, summary: data.summary, nextAction: data.nextAction, sourceHarness: 'cloud-handoff' });
  return { applied: true, checkpointId: saved.id, project: data.project, gitSha, dataOnly: true };
}
