import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readConsumerLock, requiredProductionGraph, assertInstalledProductionGraph, bundleReceipt, verifyBundleReceipt, assertBundleManifest } from './consumer-lock.mjs';
const row=(version='6.2.0') => ({version,resolved:'https://registry.npmjs.org/cli-truncate/-/cli-truncate-'+version+'.tgz',integrity:'sha512-YWJjZA=='});
const canonical={lockfileVersion:3,packages:{'':{},'node_modules/cli-truncate':row(),'node_modules/typescript':{dev:true},'node_modules/@types/react':{devOptional:true}}};
const installedPath='node_modules/harness-buddy/node_modules/cli-truncate';
const bundledRow=(version='6.2.0')=>({...row(version),inBundle:true});
const installed={packages:{'':{},'node_modules/harness-buddy':{version:'1.0.0'},[installedPath]:bundledRow()}};
test('single canonical shrinkwrap required; duplicate or absent lock fails',()=>{
  const root=mkdtempSync(join(tmpdir(),'hb-shrinkwrap-'));
  try {
    assert.throws(()=>readConsumerLock(root),/ENOENT/);
    writeFileSync(join(root,'npm-shrinkwrap.json'),JSON.stringify(canonical));
    assert.equal(readConsumerLock(root).lock.lockfileVersion,3);
    writeFileSync(join(root,'package-lock.json'),'{}');
    assert.throws(()=>readConsumerLock(root),/Ambiguous lockfiles/);
  } finally {rmSync(root,{recursive:true,force:true});}
});
test('consumer graph excludes dev-only entries and fails exact dependency drift, missing or extra',()=>{
  assert.equal(requiredProductionGraph(canonical).length,1);
  assert.deepEqual(assertInstalledProductionGraph(canonical,installed,'harness-buddy'),{expected:1,actual:1});
  for(const actual of [
    {...installed,packages:{...installed.packages,[installedPath]:bundledRow('6.2.1')}},
    {...installed,packages:{'':{},'node_modules/harness-buddy':{version:'1.0.0'}}},
    {...installed,packages:{...installed.packages,'node_modules/harness-buddy/node_modules/rogue':bundledRow()}},
    {...installed,packages:{...installed.packages,[installedPath]:{...bundledRow(),integrity:'sha512-YWJjZQ=='}}},
  ]) assert.throws(()=>assertInstalledProductionGraph(canonical,actual,'harness-buddy'),/dependency graph differs/);
  assert.throws(()=>assertInstalledProductionGraph(canonical,{packages:{'node_modules/harness-buddy':{},'node_modules/cli-truncate':row()}},'harness-buddy'),/must be bundled/);
  assert.throws(()=>requiredProductionGraph({...canonical,packages:{...canonical.packages,'node_modules/cli-truncate':{...row(),optional:true}}}),/Platform-dependent/);
});

test('exact bundled file and license receipt detects actual file tampering or missing notice',()=>{
  const root=mkdtempSync(join(tmpdir(),'hb-bundle-bytes-'));
  try {
    const lock={...canonical,packages:{...canonical.packages,'':{bundleDependencies:['ink','react','semver','yaml']}}};
    const bytes=Buffer.from(JSON.stringify(lock));
    const dep=join(root,'node_modules','cli-truncate'),notice=join(root,'licenses','third-party');
    mkdirSync(dep,{recursive:true});mkdirSync(notice,{recursive:true});
    writeFileSync(join(dep,'package.json'),JSON.stringify({version:'6.2.0'}));
    writeFileSync(join(dep,'LICENSE'),'test permitted MIT fixture');
    writeFileSync(join(dep,'index.js'),'export default 1;');
    const receipt=bundleReceipt(lock,bytes,root,notice);
    writeFileSync(join(notice,'production-bundle.json'),JSON.stringify(receipt));
    assert.equal(verifyBundleReceipt(lock,bytes,root).packageCount,1);
    writeFileSync(join(dep,'index.js'),'export default 2;');
    assert.throws(()=>verifyBundleReceipt(lock,bytes,root),/bytes or notices differ/);
    writeFileSync(join(dep,'index.js'),'export default 1;');
    rmSync(join(dep,'LICENSE'));
    assert.throws(()=>verifyBundleReceipt(lock,bytes,root),/requires an exact third-party notice/);
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('release packaging refuses manifest/version/dependency drift and new unbundled runtime roots',()=>{
  const manifest={name:'harness-buddy',version:'1.0.0',license:'UNLICENSED',bin:{'harness-buddy':'dist/cli.js'},dependencies:{ink:'^8'},bundleDependencies:['ink']};
  const lock={packages:{'':{...manifest}}};
  assert.doesNotThrow(()=>assertBundleManifest(manifest,lock));
  assert.throws(()=>assertBundleManifest({...manifest,version:'1.0.1'},lock),/manifest differs.*version/);
  assert.throws(()=>assertBundleManifest({...manifest,license:'MIT'},lock),/manifest differs.*license/);
  assert.throws(()=>assertBundleManifest({...manifest,bin:{'harness-buddy':'dist/other.js'}},lock),/manifest differs.*bin/);
  assert.throws(()=>assertBundleManifest({...manifest,dependencies:{ink:'^9'}},lock),/manifest differs.*dependencies/);
  const changed={...manifest,dependencies:{ink:'^8',unbundled:'1'}};
  assert.throws(()=>assertBundleManifest(changed,{packages:{'':changed}}),/Every direct production dependency/);
  const optional={...manifest,optionalDependencies:{unverified:'1'}};
  assert.throws(()=>assertBundleManifest(optional,{packages:{'':optional}}),/explicit reviewed platform dependency contract/);
});
