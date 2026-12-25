import assert from 'node:assert/strict';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

// npm-shrinkwrap is the single authoritative lock for checkout AND consumers.
// npm's ordinary package-lock is intentionally not published.
export function readConsumerLock(root = process.cwd()) {
  assert.ok(!existsSync(join(root, 'package-lock.json')), 'Ambiguous lockfiles: use npm-shrinkwrap.json only.');
  const raw = readFileSync(join(root, 'npm-shrinkwrap.json'));
  const lock = JSON.parse(raw);
  assert.equal(lock.lockfileVersion, 3, 'Expected npm v3 shrinkwrap.');
  assert.ok(lock.packages && typeof lock.packages === 'object' && !Array.isArray(lock.packages), 'Invalid shrinkwrap package map.');
  return { raw, lock };
}

function graphRow(path, entry) {
  assert.equal(typeof entry.version, 'string', 'Missing exact dependency version: ' + path);
  assert.ok(typeof entry.resolved === 'string' && entry.resolved.startsWith('https://registry.npmjs.org/'), 'Unapproved dependency origin: ' + path);
  assert.match(entry.integrity ?? '', /^sha512-[A-Za-z0-9+/]+={0,2}$/, 'Missing exact dependency integrity: ' + path);
  return [path, entry.version, entry.resolved, entry.integrity];
}

// Release packaging must not use a manifest changed independently of the
// canonical consumer lock, even if a previously installed tree still hashes.
export function assertBundleManifest(manifest, lock) {
  const canonical=lock.packages?.[''];
  assert.ok(canonical,'Missing canonical root package.');
  for (const field of ['name','version','license','bin','engines','dependencies','devDependencies','optionalDependencies','peerDependencies','peerDependenciesMeta','bundleDependencies']) {
    assert.deepEqual(manifest[field],canonical[field],'Package manifest differs from canonical shrinkwrap: '+field);
  }
  assert.deepEqual(Object.keys(manifest.dependencies ?? {}).sort(),[...(manifest.bundleDependencies ?? [])].sort(),'Every direct production dependency must be an explicitly locked bundle root.');
  assert.ok(!Object.keys(manifest.optionalDependencies ?? {}).length && !Object.keys(manifest.peerDependencies ?? {}).length,'New optional/peer runtime root requires an explicit reviewed platform dependency contract.');
}

export function requiredProductionGraph(lock) {
  // devOptional records here are optional type-only dev peers, not required
  // consumer packages. If a later runtime dependency is optional/platform-
  // specific, require an explicit platform contract before certifying it.
  return Object.entries(lock.packages ?? {}).filter(([path, entry]) =>
    path.startsWith('node_modules/') && entry.dev !== true && entry.devOptional !== true
  ).sort(([a], [b]) => a.localeCompare(b)).map(([path, entry]) => {
    assert.ok(entry.optional !== true && !entry.os && !entry.cpu, 'Platform-dependent runtime package requires explicit consumer gate: ' + path);
    return graphRow(path, entry);
  });
}

export function assertInstalledProductionGraph(lock, installedLock, packageName) {
  const expected = requiredProductionGraph(lock);
  const root = 'node_modules/' + packageName;
  const actual = Object.entries(installedLock.packages ?? {}).filter(([path]) =>
    path.startsWith('node_modules/') && path !== root
  ).map(([path,entry]) => {
    assert.ok(path.startsWith(root + '/node_modules/') && entry.inBundle === true, 'Consumer dependency must be bundled, not hoisted or fetched: ' + path);
    return graphRow(path.slice(root.length+1),entry);
  }).sort(([a],[b])=>a.localeCompare(b));
  assert.deepEqual(actual, expected, 'Packed consumer dependency graph differs from canonical npm-shrinkwrap.');
  return { expected: expected.length, actual: actual.length };
}

export function assertCanonicalProductionTree(lock, installedLock) {
  const expected = requiredProductionGraph(lock);
  const canonical=lock.packages;
  const actual=Object.entries(installedLock.packages ?? {}).filter(([path,entry])=>{
    if (!path.startsWith('node_modules/')) return false;
    if (canonical[path]?.devOptional === true) {
      assert.deepEqual(graphRow(path,entry),graphRow(path,canonical[path]),'Optional peer differs from canonical lock: '+path);
      return false;
    }
    return true;
  }).map(([path,entry])=>graphRow(path,entry)).sort(([a],[b])=>a.localeCompare(b));
  assert.deepEqual(actual,expected,'Production-only canonical installation differs from npm-shrinkwrap.');
}

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const NOTICE_FILE='yoga-layout-3.2.1-LICENSE.txt';
const NOTICE_SHA='55a2428c9ce7748b3389df9505f92f3fabe0329fa4e46469269c968c52e2e97d';

// Hash every regular file of each exact package, excluding nested dependency
// roots which are independently present in the canonical graph. No links.
function packageFiles(dir) {
  assert.ok(lstatSync(dir).isDirectory() && !lstatSync(dir).isSymbolicLink(),'Missing/linked bundled package');
  const files=[];
  const walk=(path,prefix='')=>{
    for(const row of readdirSync(path,{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)) {
      if (row.name==='node_modules' && row.isDirectory()) continue;
      const file=join(path,row.name),name=prefix+row.name;
      assert.ok(!row.isSymbolicLink(),'Unexpected bundled symlink: '+name);
      if(row.isDirectory()) walk(file,name+'/');
      else {
        assert.ok(row.isFile(),'Unexpected non-regular bundled file: '+name);
        files.push([name,sha(readFileSync(file))]);
      }
    }
  };
  walk(dir);return files.sort(([a],[b])=>a<b?-1:a>b?1:0);
}

export function bundleReceipt(lock, lockBytes, packageRoot, noticeRoot) {
  const roots=lock.packages['']?.bundleDependencies;
  assert.deepEqual(roots,['ink','react','semver','yaml'],'Canonical bundle roots changed; review packaging contract.');
  const packages=requiredProductionGraph(lock).map(([path,version,resolved,integrity])=>{
    const dir=join(packageRoot,path),files=packageFiles(dir);
    const manifest=JSON.parse(readFileSync(join(dir,'package.json'),'utf8'));
    assert.equal(manifest.version,version,'Bundled actual package version differs: '+path);
    const notices=files.filter(([name])=>/(?:^|\/)(?:licen[cs]e|notice|copying)(?:[._-]|$)/i.test(name));
    let supplementalNotice;
    if(path==='node_modules/yoga-layout' && version==='3.2.1'){
      assert.equal(sha(readFileSync(join(noticeRoot,NOTICE_FILE))),NOTICE_SHA,'Yoga notice missing/changed.');
      supplementalNotice=[NOTICE_FILE,NOTICE_SHA];
    }
    assert.ok(notices.length||supplementalNotice,'Bundled dependency requires an exact third-party notice: '+path);
    return {path,version,resolved,integrity,files:files.length,filesSha256:sha(JSON.stringify(files)),notices,...(supplementalNotice?{supplementalNotice}:{})};
  });
  return {schemaVersion:1,canonicalLockSha256:sha(lockBytes),roots,packageCount:packages.length,totalFiles:packages.reduce((acc,p)=>acc+p.files,0),packages};
}

export function verifyBundleReceipt(lock, lockBytes, packageRoot, manifestRoot=packageRoot) {
  const noticeRoot=join(manifestRoot,'licenses','third-party');
  const expected=JSON.parse(readFileSync(join(noticeRoot,'production-bundle.json'),'utf8'));
  const actual=bundleReceipt(lock,lockBytes,packageRoot,noticeRoot);
  assert.deepEqual(actual,expected,'Bundled package bytes or notices differ from independently installed canonical dependency receipt.');
  return actual;
}
