import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readConsumerLock, requiredProductionGraph } from './consumer-lock.mjs';

let revision;
try { revision = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
catch { revision = 'source-unidentified'; }
const artifactHash = createHash('sha256');
const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
const runtimeManifest = Object.fromEntries(['name', 'version', 'type', 'exports', 'bin', 'engines', 'dependencies', 'optionalDependencies', 'bundleDependencies'].filter(key => manifest[key] !== undefined).map(key => [key, manifest[key]]));
artifactHash.update(JSON.stringify(runtimeManifest));
const shipped = new Set((manifest.files ?? []).map(file => file.replace(/^dist\//, '')).filter(file => file.endsWith('.js') && !file.endsWith('.test.js')));
for (const file of [...shipped].sort()) artifactHash.update(file).update('\0').update(readFileSync(join('dist', file)));
const { lock } = readConsumerLock();
const productionDependencies = requiredProductionGraph(lock);
artifactHash.update(JSON.stringify(productionDependencies));
if (manifest.bundleDependencies) artifactHash.update(readFileSync('licenses/third-party/production-bundle.json'));
mkdirSync('dist', { recursive: true });
writeFileSync('dist/build-info.json', `${JSON.stringify({ buildId: `${revision || 'source-unidentified'}-${artifactHash.digest('hex').slice(0, 12)}` })}\n`);
