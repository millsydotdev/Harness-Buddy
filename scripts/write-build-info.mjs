import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

let revision;
try { revision = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
catch { revision = 'source-unidentified'; }
const artifactHash = createHash('sha256');
artifactHash.update('package.json\0').update(readFileSync('package.json'));
for (const file of readdirSync('dist').filter(name => name.endsWith('.js')).sort()) artifactHash.update(file).update('\0').update(readFileSync(join('dist', file)));
mkdirSync('dist', { recursive: true });
writeFileSync('dist/build-info.json', `${JSON.stringify({ buildId: `${revision || 'source-unidentified'}-${artifactHash.digest('hex').slice(0, 12)}` })}\n`);
