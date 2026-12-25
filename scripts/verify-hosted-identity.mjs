import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

assert.match(process.env.GITHUB_SHA ?? '', /^[a-f0-9]{40}$/);
assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 10_000, windowsHide: true }).trim(), process.env.GITHUB_SHA);
assert.equal(process.platform, process.env.EXPECTED_PLATFORM);
assert.equal(process.arch, process.env.EXPECTED_ARCH);
assert.equal(process.versions.node.split('.')[0], process.env.EXPECTED_NODE_MAJOR);
if (process.env.EXPECTED_NODE_EXACT) assert.equal(process.versions.node, process.env.EXPECTED_NODE_EXACT);
