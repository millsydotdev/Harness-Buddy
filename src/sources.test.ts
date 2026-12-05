import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchNpmArchive, fetchPublicHttps, parseNpmCatalogue } from './sources.js';

test('remote source downloads require public HTTPS hosts', async () => {
  await assert.rejects(fetchPublicHttps('http://example.com/package.zip'), /public HTTPS/);
  await assert.rejects(fetchPublicHttps('https://127.0.0.1/package.zip'), /public IP/);
  await assert.rejects(fetchPublicHttps('https://[2001:db8::1]/package.zip'), /public IP/);
  await assert.rejects(fetchPublicHttps('https://[2002:c000:0201::1]/package.zip'), /public IP/);
});

test('npm sources require an exact package version before any network request', async () => {
  await assert.rejects(fetchNpmArchive('npm:some-skill'), /exact package version/);
  await assert.rejects(fetchNpmArchive('npm:some-skill@latest'), /exact package version/);
});

test('npm catalogue validates package identity and returns stable releases before prereleases by SemVer', () => {
  const name = '@scope/example';
  const integrity = `sha512-${Buffer.alloc(64).toString('base64')}`;
  const version = (value: string) => ({ name, version: value, dist: { tarball: `https://registry.npmjs.org/${encodeURIComponent(name)}/-/${value}.tgz`, integrity } });
  const result = parseNpmCatalogue(name, Buffer.from(JSON.stringify({ name, versions: { '2.0.0-beta.1': version('2.0.0-beta.1'), '1.0.0': version('1.0.0'), '1.0.0+build.1': version('1.0.0+build.1') }, 'dist-tags': { latest: '1.0.0' } })));
  assert.deepEqual(result.versions.map(item => item.version), ['2.0.0-beta.1', '1.0.0', '1.0.0+build.1']);
  assert.deepEqual(result.versions.map(item => item.stable), [false, true, true]);
  assert.equal(result.distTags.latest, '1.0.0');
  assert.throws(() => parseNpmCatalogue(name, Buffer.from(JSON.stringify({ name: 'wrong', versions: {}, 'dist-tags': {} }))), /identity/);
  assert.throws(() => parseNpmCatalogue(name, Buffer.from(JSON.stringify({ name, versions: { latest: version('latest') }, 'dist-tags': {} }))), /invalid version/);
});
