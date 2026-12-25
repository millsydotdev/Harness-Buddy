import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { inspectCapability } from './capabilities.js';
import { harnessAdapterEnabled } from './harness_adapters.js';
import { dataHome } from './store.js';

const MAX_RULE_BYTES = 2 * 1024 * 1024;
const digest = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

export type AiderRuleLaunchPlan = {
  schemaVersion: 1;
  harness: 'aider';
  route: 'native-read-only-conventions';
  capabilityId: string;
  packageSha256: string;
  ruleSha256: string;
  ruleBytes: number;
  project: string;
  argv: readonly ['--read', string];
  planId: string;
  configurationChanged: false;
  processStarted: false;
  hostVerification: 'unobserved';
};

/** Build an explicit native Aider --read argument list from an existing exact
 * trusted rule, not an automatic host integration. Use the verified library
 * file directly rather than leaving a second stale copy in a project. No host
 * config, registry, project, subprocess, model, or network is modified.
 */
export function planAiderRuleLaunch(id: string, projectDir = process.cwd(), home = dataHome()): AiderRuleLaunchPlan {
  if (!harnessAdapterEnabled('aider')) throw new Error('The Aider adapter is disabled.');
  const project = resolve(projectDir);
  if (realpathSync(project) !== project || !lstatSync(project).isDirectory()) throw new Error('The selected Aider project must be an exact real directory.');
  const { capability, path } = inspectCapability(id, resolve(home), true);
  if (capability.kind !== 'rule' || capability.reviewRequired || capability.runtimeTrust !== 'trusted' ||
      capability.trustHash !== capability.sha256 || capability.activationHash !== capability.sha256) throw new Error('Aider conventions require an exact trusted rule and native activation approval.');
  // Pinned standalone upstream instruction units remain catalogue-only.
  if (capability.sources.some(source => source.harness === 'pinned GitHub rule' || source.harness.toLowerCase().includes('standalone rule'))) throw new Error('Catalogue-only rules cannot be activated as Aider conventions.');
  const rules = capability.files.filter(file => !/^(?:LICENSE|NOTICE)(?:\.[A-Za-z0-9]+)?$/i.test(file.path));
  const row = rules[0];
  if (rules.length !== 1 || !row || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/i.test(row.path) ||
      row.mode !== 0 || row.size < 1 || row.size > MAX_RULE_BYTES) throw new Error('Aider conventions require one non-executable Markdown rule; only root LICENSE/NOTICE may accompany it.');
  const file = resolve(path, row.path);
  if (!file.startsWith(path + sep) || realpathSync(file) !== file) throw new Error('Aider rule escaped its exact package path.');
  const initial = lstatSync(file);
  if (!initial.isFile() || initial.isSymbolicLink() || initial.nlink !== 1 || initial.size !== row.size || (initial.mode & 0o111)) throw new Error('Aider rule is linked, changed or executable.');
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || before.ino !== initial.ino || before.dev !== initial.dev || before.size !== row.size || (before.mode & 0o111)) throw new Error('Aider rule changed during admission.');
    const bytes = Buffer.alloc(row.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw new Error('Aider rule changed during admission.');
      offset += count;
    }
    const extra = Buffer.alloc(1);
    const after = fstatSync(fd), current = lstatSync(file);
    if (readSync(fd, extra, 0, 1, offset) || after.size !== before.size || after.mtimeMs !== before.mtimeMs ||
        after.ctimeMs !== before.ctimeMs || current.isSymbolicLink() || current.nlink !== 1 ||
        current.ino !== before.ino || current.dev !== before.dev || current.mtimeMs !== before.mtimeMs ||
        current.ctimeMs !== before.ctimeMs || digest(bytes) !== row.sha256) throw new Error('Aider rule changed or failed exact digest verification.');
    const ruleText = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!ruleText.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(ruleText)) throw new Error('Aider conventions contain invalid or empty text.');
    // Check the exact registry authorization again after reading the bytes.
    const currentCapability = inspectCapability(id, resolve(home), true).capability;
    if (currentCapability.sha256 !== capability.sha256 || currentCapability.runtimeTrust !== 'trusted' ||
        currentCapability.reviewRequired || currentCapability.trustHash !== capability.sha256 ||
        currentCapability.activationHash !== capability.sha256) throw new Error('Aider rule approval changed during admission.');
    const plan = { schemaVersion: 1 as const, harness: 'aider' as const, route: 'native-read-only-conventions' as const,
      capabilityId: id, packageSha256: capability.sha256, ruleSha256: row.sha256, ruleBytes: row.size,
      project, argv: ['--read', file] as const, configurationChanged: false as const,
      processStarted: false as const, hostVerification: 'unobserved' as const };
    return { ...plan, planId: digest(JSON.stringify(plan)) };
  } finally { closeSync(fd); }
}

/** Revalidate immediately before a user/operator uses a previously shown plan.
 * This checks current authorization and bytes, not future OS access or host loading.
 */
export function verifyAiderRuleLaunchPlan(id: string, projectDir: string, expectedPlanId: string, home = dataHome()): AiderRuleLaunchPlan {
  if (!/^[a-f0-9]{64}$/.test(expectedPlanId)) throw new Error('An exact Aider plan ID is required.');
  const plan = planAiderRuleLaunch(id, projectDir, home);
  if (plan.planId !== expectedPlanId) throw new Error('Aider rule launch plan changed; preview again.');
  return plan;
}
