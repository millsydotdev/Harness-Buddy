import { readFileSync } from 'node:fs';
import { readConsumerLock, verifyBundleReceipt, assertBundleManifest } from './consumer-lock.mjs';
const { lock, raw } = readConsumerLock();
const manifest=JSON.parse(readFileSync('package.json','utf8'));
assertBundleManifest(manifest,lock);
const verified=verifyBundleReceipt(lock,raw,process.cwd());
console.log(JSON.stringify({bundleSourceVerified:true,packageCount:verified.packageCount,totalFiles:verified.totalFiles,canonicalLockSha256:verified.canonicalLockSha256}));
