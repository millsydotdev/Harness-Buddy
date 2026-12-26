import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export const publicNpmRegistry='https://registry.npmjs.org/';
const proxyNames=['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY'];
const isEgressKey=key=>proxyNames.includes(key.toUpperCase())||['NODE_EXTRA_CA_CERTS','SSL_CERT_FILE','SSL_CERT_DIR','NODE_USE_ENV_PROXY','NODE_TLS_REJECT_UNAUTHORIZED'].includes(key.toUpperCase())||/^npm_config_(?:https?_proxy|proxy|noproxy|registry|strict_ssl|ca|cafile)$/i.test(key);
const refuse=()=>{throw new Error('Configured npm registry egress is not supported or is ambiguous; use an approved credential-free HTTP(S) proxy and certificate-only CA file.');};
function alias(source,name){
  const upper=source[name],lower=source[name.toLowerCase()];
  if(upper!==undefined&&lower!==undefined&&upper!==lower)refuse();
  return upper??lower;
}
function proxy(value){
  if(value===undefined||value==='')return undefined;
  if(typeof value!=='string'||value.length>2048||/[\s\u0000-\u001f\u007f]/.test(value))refuse();
  try{
    const url=new URL(value);
    if(!['http:','https:'].includes(url.protocol)||!url.hostname||url.username||url.password||url.search||url.hash||url.pathname!=='/')refuse();
    return url.origin;
  }catch{refuse();}
}
function registryBypass(value){
  if(value===undefined||value==='')return false;
  if(typeof value!=='string'||value.length>16384||/[\u0000-\u001f\u007f]/.test(value))refuse();
  for(const entry of value.split(',')){
    const token=entry.trim().toLowerCase();
    if(token==='*')return true;
    if(!token)continue;
    // Only the official registry matters. Preserve its exact/suffix bypass
    // policy; unrelated internal names are not delivered to npm.
    if(!/^(?:\*?\.?[a-z0-9][a-z0-9.\-]*|\[[0-9a-f:]+\]|[0-9a-f:]+)(?::\d+)?(?:\/\d+)?$/.test(token))refuse();
    const [host,port]=token.split(':');
    if(port&&port!=='443')continue;
    if(host==='registry.npmjs.org'||host.startsWith('.')&&'registry.npmjs.org'.endsWith(host)||host.startsWith('*.')&&'registry.npmjs.org'.endsWith(host.slice(1)))return true;
  }
  return false;
}
function publicCa(path){
  if(path===undefined||path==='')return undefined;
  if(typeof path!=='string'||!isAbsolute(path)||!(/\.(?:crt|pem|cer)$/i.test(path)))refuse();
  let fd;
  try{
    const before=lstatSync(path,{bigint:true});
    if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1n||before.size<1n||before.size>1048576n||realpathSync(path)!==path||process.platform!=='win32'&&(before.mode&0o022n)!==0n)refuse();
    fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
    const exact=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.nlink===b.nlink&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs&&a.mode===b.mode;
    if(!exact(before,fstatSync(fd,{bigint:true})))refuse();
    const bytes=Buffer.alloc(Number(before.size)+1);let length=0;
    while(length<bytes.length){const count=readSync(fd,bytes,length,bytes.length-length,null);if(count===0)break;length+=count;}
    if(length!==Number(before.size))refuse();
    const text=bytes.subarray(0,length).toString('utf8');
    if(!exact(before,fstatSync(fd,{bigint:true}))||!exact(before,lstatSync(path,{bigint:true})))refuse();
    const certs=text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g)??[];
    if(!certs.length||text.replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g,'').trim()||certs.some(value=>!new X509Certificate(value).ca))refuse();
    return path;
  }catch{refuse();}
  finally{if(fd!==undefined)closeSync(fd);}
}
export function assertPublicNpmLock(lock){
  assert.ok(lock&&typeof lock.packages==='object'&&lock.packages!==null,'Exact npm lock inventory required');
  for(const [name,row] of Object.entries(lock.packages)){
    if(name==='')continue;
    try{
      const url=new URL(row.resolved);
      assert.ok(url.origin==='https://registry.npmjs.org'&&!url.username&&!url.password&&!url.search&&!url.hash&&url.pathname!=='/'&&!row.link);
    }catch{throw new Error('The npm lock contains an unapproved non-public dependency origin.');}
  }
}
export function withoutRegistryEgress(source){
  return Object.fromEntries(Object.entries(source).filter(([key])=>!isEgressKey(key)));
}
/** Return only public registry network settings, never raw environment or npm auth. */
export function npmRegistryEgress(source){
  const https=proxy(alias(source,'HTTPS_PROXY')),http=proxy(alias(source,'HTTP_PROXY'));
  const all=alias(source,'ALL_PROXY');
  // A generic SOCKS proxy is intentionally not forwarded or silently bypassed.
  const bypass=registryBypass(alias(source,'NO_PROXY'));
  if(all&&!https&&!http&&!bypass)refuse();
  if(source.NODE_TLS_REJECT_UNAUTHORIZED==='0')refuse();
  const ca=publicCa(source.NODE_EXTRA_CA_CERTS??source.SSL_CERT_FILE);
  // Do not separately inherit SSL_CERT_FILE or custom trust environment. If
  // a distinct trust override was supplied, fail rather than silently replace it.
  if(source.SSL_CERT_FILE&&source.SSL_CERT_FILE!==ca||source.SSL_CERT_DIR)refuse();
  const selected=https??http;
  const noProxy=bypass?'registry.npmjs.org,127.0.0.1,localhost':'127.0.0.1,localhost';
  return {
    ...(selected&&!bypass?{HTTPS_PROXY:selected,https_proxy:selected,HTTP_PROXY:selected,http_proxy:selected}:{}),
    NO_PROXY:noProxy,no_proxy:noProxy,
    ...(ca?{NODE_EXTRA_CA_CERTS:ca}:{}),
    npm_config_registry:publicNpmRegistry,
    npm_config_strict_ssl:'true'
  };
}
