import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { scanSkills } from '../dist/skills.js';

const sizes = [100, 1_000, 2_000, 5_000];
const root = mkdtempSync(join(tmpdir(), 'skill-manager-discovery-bench-'));
process.env.SKILL_MANAGER_HOME = join(root, 'private-home');
const results = [];
try {
  for (const count of sizes) {
    const catalogue = join(root, `catalogue-${count}`);
    mkdirSync(catalogue);
    for (let index = 0; index < count; index++) {
      const name = `bench-${String(index).padStart(5, '0')}`;
      const dir = join(catalogue, name);
      mkdirSync(join(dir, 'references'), { recursive: true });
      mkdirSync(join(dir, 'assets'));
      const manifest = `---\nname: ${name}\ndescription: Deterministic benchmark package ${index} with varied metadata.\n---\n\n# ${name}\n\n${'Representative instruction text. '.repeat(1 + index % 32)}\n`;
      writeFileSync(join(dir, 'SKILL.md'), manifest);
      writeFileSync(join(dir, 'references', 'guide.md'), `Reference ${index}\n${'Reference material. '.repeat(12)}\n`);
      writeFileSync(join(dir, 'assets', 'sample.png'), Buffer.alloc(1024 + index % 4096, index % 256));
      const executable = join(dir, 'references', 'example.sh');
      writeFileSync(executable, '#!/bin/sh\nprintf "fixture only\\n"\n');
      chmodSync(executable, 0o700);
    }
    const started = performance.now();
    const scan = scanSkills(catalogue, [{ path: catalogue, harness: 'benchmark-fixture' }]);
    const elapsedMs = Math.round(performance.now() - started);
    results.push({ packages: count, elapsedMs, discovered: scan.skills.length, invalid: scan.invalid, invalidSample: scan.skills.find(skill => !skill.valid)?.errors ?? [], complete: scan.complete, inaccessible: scan.inaccessible.length });
  }
  process.stdout.write(`${JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, results }, null, 2)}\n`);
} finally { rmSync(root, { recursive: true, force: true }); }
