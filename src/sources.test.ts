import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { fetchNpmArchive, fetchNpmArchiveWithIntegrity, fetchNpmCatalogue, fetchPublicHttps, parseNpmCatalogue, type HttpsTransport } from './sources.js';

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

test('mocked npm catalogue and exact acquisition retain production HTTPS and identity validation', async () => {
  const original = process.env.SKILL_MANAGER_TESTING;
  process.env.SKILL_MANAGER_TESTING = '1';
  const archive = Buffer.from('synthetic npm tarball bytes');
  const integrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
  const name = '@scope/demo';
  const requests: string[] = [];
  let metadata: Record<string, unknown> = { name, version: '1.2.3', dist: { tarball: 'https://registry.npmjs.org/demo.tgz', integrity } };
  const catalogueBytes = Buffer.from(JSON.stringify({ name, versions: { '1.2.3': metadata }, 'dist-tags': { latest: '1.2.3' } }));
  const transport: HttpsTransport = {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }] as never,
    request: async url => {
      requests.push(url.toString());
      return { status: 200, location: undefined, bytes: catalogueBytes };
    }
  };
  const archiveTransport: HttpsTransport = { ...transport, request: async url => {
    requests.push(url.toString());
    return { status: 200, location: undefined, bytes: url.pathname.endsWith('.tgz') ? archive : Buffer.from(JSON.stringify(metadata)) };
  } };
  try {
    const catalogue = await fetchNpmCatalogue(name, transport);
    assert.equal(catalogue.name, name);
    assert.equal(requests.length, 1);
    requests.length = 0;
    assert.deepEqual(await fetchNpmArchiveWithIntegrity('npm:@scope/demo@1.2.3', archiveTransport), { archive, integrity, version: '1.2.3' });
    assert.equal(requests.length, 2);
    for (const invalid of [
      { name: 'wrong', version: '1.2.3', dist: { tarball: 'https://registry.npmjs.org/demo.tgz', integrity } },
      { name, version: '1.2.4', dist: { tarball: 'https://registry.npmjs.org/demo.tgz', integrity } },
      { name, version: '1.2.3', dist: { tarball: 'https://user:pass@registry.npmjs.org/demo.tgz', integrity } },
      { name, version: '1.2.3', dist: { tarball: 'https://registry.npmjs.org/demo.tgz', integrity: 'sha512-invalid' } }
    ]) {
      metadata = invalid;
      await assert.rejects(fetchNpmArchiveWithIntegrity('npm:@scope/demo@1.2.3', archiveTransport));
    }
    metadata = { name, version: '1.2.3', dist: { tarball: 'https://registry.npmjs.org/demo.tgz', integrity } };
    const tampered: HttpsTransport = { ...archiveTransport, request: async url => ({ status: 200, location: undefined, bytes: url.pathname.endsWith('.tgz') ? Buffer.from('tampered') : Buffer.from(JSON.stringify(metadata)) }) };
    await assert.rejects(fetchNpmArchiveWithIntegrity('npm:@scope/demo@1.2.3', tampered), /integrity check/);
  } finally {
    if (original === undefined) delete process.env.SKILL_MANAGER_TESTING;
    else process.env.SKILL_MANAGER_TESTING = original;
  }
});

test('unscoped npm acquisition rejects oversized metadata, invalid URLs, redirects, and transport failures', async () => {
  const original = process.env.SKILL_MANAGER_TESTING;
  process.env.SKILL_MANAGER_TESTING = '1';
  const name = 'plain-demo'; const version = '2.3.4'; const archive = Buffer.from('unscoped archive');
  const integrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
  const transport: HttpsTransport = {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }] as never,
    request: async url => url.pathname.endsWith('.tgz')
      ? { status: 200, location: undefined, bytes: archive }
      : { status: 200, location: undefined, bytes: Buffer.from(JSON.stringify({ name, version, dist: { tarball: `https://registry.npmjs.org/${name}/-/${version}.tgz`, integrity } })) }
  };
  try {
    assert.deepEqual(await fetchNpmArchiveWithIntegrity(`npm:${name}@${version}`, transport), { archive, integrity, version });
    const oversized: HttpsTransport = { ...transport, request: async () => ({ status: 200, location: undefined, bytes: Buffer.alloc(2_000_001) }) };
    await assert.rejects(fetchNpmCatalogue(name, oversized), /size limit/);
    const invalidUrl: HttpsTransport = { ...transport, request: async () => ({ status: 200, location: undefined, bytes: Buffer.from(JSON.stringify({ name, version, dist: { tarball: 'http://127.0.0.1/package.tgz', integrity } })) }) };
    await assert.rejects(fetchNpmArchiveWithIntegrity(`npm:${name}@${version}`, invalidUrl), /public HTTPS/);
    const redirect: HttpsTransport = { ...transport, request: async () => ({ status: 302, location: 'https://localhost/redirect' }) };
    await assert.rejects(fetchNpmCatalogue(name, redirect), /public HTTPS/);
    const failed: HttpsTransport = { ...transport, request: async () => { throw new Error('fixture network failure'); } };
    await assert.rejects(fetchNpmCatalogue(name, failed), /fixture network failure/);
  } finally {
    if (original === undefined) delete process.env.SKILL_MANAGER_TESTING;
    else process.env.SKILL_MANAGER_TESTING = original;
  }
});
