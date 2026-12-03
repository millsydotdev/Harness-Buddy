import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchNpmArchive, fetchPublicHttps } from './sources.js';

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
