import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync,realpathSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import { test } from 'node:test';
import { assertPublicNpmLock,npmRegistryEgress,publicNpmRegistry,withoutRegistryEgress } from './npm-registry-egress.mjs';

test('npm egress admits only the reviewed public registry, direct or credential-free proxy; fixtures strip all proxy and CA settings',()=>{
  const direct=npmRegistryEgress({UNRELATED_AUTH:'not forwarded'});
  assert.equal(direct.npm_config_registry,publicNpmRegistry);assert.equal(direct.npm_config_strict_ssl,'true');
  assert.equal(direct.HTTPS_PROXY,undefined);assert.equal(direct.UNRELATED_AUTH,undefined);
  const configured={HTTPS_PROXY:'http://proxy.example.invalid:8080',https_proxy:'http://proxy.example.invalid:8080',NO_PROXY:'127.0.0.1,private.example.invalid',ALL_PROXY:'socks5h://generic.example.invalid:1080',NPM_TOKEN:'not forwarded'};
  const network=npmRegistryEgress(configured);
  assert.equal(network.HTTPS_PROXY,'http://proxy.example.invalid:8080');assert.equal(network.https_proxy,network.HTTPS_PROXY);assert.equal(network.HTTP_PROXY,network.HTTPS_PROXY);
  assert.equal(network.NO_PROXY,'127.0.0.1,localhost');assert.equal(network.ALL_PROXY,undefined);assert.equal(network.NPM_TOKEN,undefined);
  assert.equal(npmRegistryEgress({...configured,NO_PROXY:'.npmjs.org'}).HTTPS_PROXY,undefined);
  assert.equal(npmRegistryEgress({...configured,NO_PROXY:'npmjs.org'}).HTTPS_PROXY,network.HTTPS_PROXY);
  const isolated=withoutRegistryEgress({...network,NODE_USE_ENV_PROXY:'1',NODE_TLS_REJECT_UNAUTHORIZED:'0',PATH:'fixture-path'});
  assert.deepEqual(isolated,{PATH:'fixture-path'});
  for(const candidate of [
    {HTTPS_PROXY:'http://fixture:password@proxy.example.invalid:8080'},
    {HTTPS_PROXY:'http://proxy.example.invalid/path'},
    {HTTPS_PROXY:'http://proxy.example.invalid/?token=fixture'},
    {HTTPS_PROXY:'http://proxy.example.invalid/#fixture'},
    {HTTPS_PROXY:'socks5h://proxy.example.invalid:1080'},
    {HTTPS_PROXY:'http://proxy.example.invalid:8080',https_proxy:'http://other.example.invalid:8080'},
    {ALL_PROXY:'socks5h://proxy.example.invalid:1080'},
    {NODE_TLS_REJECT_UNAUTHORIZED:'0'}
  ])assert.throws(()=>npmRegistryEgress(candidate),error=>error.message.startsWith('Configured npm registry egress')&&!error.message.includes('fixture'));
  assert.doesNotThrow(()=>assertPublicNpmLock({packages:{'':{},'node_modules/fixture':{resolved:'https://registry.npmjs.org/fixture/-/fixture-1.0.0.tgz'}}}));
  for(const resolved of ['http://registry.npmjs.org/fixture.tgz','https://foreign.example.invalid/fixture.tgz','https://registry.npmjs.org/fixture.tgz?token=fixture','https://fixture:password@registry.npmjs.org/fixture.tgz','file:fixture.tgz'])assert.throws(()=>assertPublicNpmLock({packages:{'':{},'node_modules/fixture':{resolved}}}),/unapproved non-public dependency origin/);
});
test('npm egress accepts bounded actual public CA certificates and refuses other file contents or unqualified trust override',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-npm-egress-ca-')));
  try{
    const ca=join(root,'certificate.crt'),other=join(root,'other.crt');
    const certificate=rootCertificates.find(value=>new X509Certificate(value).ca);assert.ok(certificate);
    writeFileSync(ca,certificate+'\n',{mode:0o644});writeFileSync(other,'not a certificate\n',{mode:0o644});
    assert.equal(npmRegistryEgress({NODE_EXTRA_CA_CERTS:ca,SSL_CERT_FILE:ca}).NODE_EXTRA_CA_CERTS,ca);
    assert.equal(npmRegistryEgress({SSL_CERT_FILE:ca}).NODE_EXTRA_CA_CERTS,ca);
    assert.throws(()=>npmRegistryEgress({NODE_EXTRA_CA_CERTS:other}),/Configured npm registry egress/);
    assert.throws(()=>npmRegistryEgress({NODE_EXTRA_CA_CERTS:ca,SSL_CERT_FILE:other}),/Configured npm registry egress/);
    assert.throws(()=>npmRegistryEgress({NODE_EXTRA_CA_CERTS:'relative.crt'}),/Configured npm registry egress/);
  }finally{rmSync(root,{recursive:true,force:true});}
});
