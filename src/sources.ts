import { lookup as lookupDns } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request, Agent } from 'node:https';
import { verifyNpmIntegrity } from './archive.js';

const maxCatalogBytes = 2_000_000;
const maxArchiveBytes = 25_000_000;

function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const octets = address.split('.').map(Number);
    const [a, b] = octets;
    const c = octets[2];
    return a !== undefined && b !== undefined && c !== undefined && a !== 0 && a !== 10 && a !== 127 && a < 224 && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && (b === 0 || b === 168)) && !(a === 100 && b >= 64 && b <= 127) && !(a === 198 && (b === 18 || b === 19 || b === 51)) && !(a === 203 && b === 0) && !(a === 192 && b === 88 && c === 99);
  }
  if (version !== 6) return false;
  const value = address.toLowerCase();
  const mapped = value.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPublicAddress(mapped[1]!);
  const first = Number.parseInt(value.split(':')[0] || '0', 16);
  return (first & 0xe000) === 0x2000 && (first & 0xff00) !== 0x2000 && !value.startsWith('2001:db8:') && !value.startsWith('2002:');
}

async function checkPublicHost(url: URL): Promise<string[]> {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'https:' || url.username || url.password || hostname === 'localhost' || hostname.endsWith('.localhost')) throw new Error('Remote sources must use a public HTTPS URL without credentials.');
  const literal = isIP(hostname);
  const addresses = literal ? [{ address: hostname }] : await lookupDns(hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(result => !isPublicAddress(result.address))) throw new Error('Remote source host must resolve only to public IP addresses.');
  return addresses.map(result => result.address);
}

function requestBytes(url: URL, addresses: string[], maxBytes: number): Promise<{ status: number; location: string | undefined; bytes?: Buffer }> {
  const agent = new Agent({ lookup: (_hostname, options, callback) => {
    const rows = addresses.map(address => ({ address, family: isIP(address) }));
    if (options?.all) callback(null, rows);
    else callback(null, rows[0]!.address, rows[0]!.family);
  } });
  return new Promise((resolve, reject) => {
    const req = request(url, { agent, headers: { 'user-agent': 'skill-manager/0.1' } }, response => {
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      if ([301, 302, 303, 307, 308].includes(status)) { response.resume(); resolve({ status, location }); return; }
      if (status !== 200) { response.resume(); reject(new Error(`Remote source returned HTTP ${status}.`)); return; }
      const contentLength = Number(response.headers['content-length'] ?? 0);
      if (contentLength > maxBytes) { response.destroy(); reject(new Error('Remote source exceeds its size limit.')); return; }
      const chunks: Buffer[] = [];
      let length = 0;
      response.on('data', (chunk: Buffer) => {
        length += chunk.byteLength;
        if (length > maxBytes) { response.destroy(new Error('Remote source exceeds its size limit.')); return; }
        chunks.push(chunk);
      });
      response.on('end', () => resolve({ status, location, bytes: Buffer.concat(chunks, length) }));
      response.on('error', reject);
    });
    req.setTimeout(20_000, () => req.destroy(new Error('Remote source request timed out.')));
    const totalTimeout = setTimeout(() => req.destroy(new Error('Remote source request timed out.')), 30_000);
    req.on('error', reject);
    req.on('close', () => { clearTimeout(totalTimeout); agent.destroy(); });
    req.end();
  });
}

export async function fetchPublicHttps(urlText: string, maxBytes = maxArchiveBytes): Promise<Buffer> {
  let url: URL;
  try { url = new URL(urlText); } catch { throw new Error('Invalid remote source URL.'); }
  for (let redirects = 0; redirects <= 4; redirects++) {
    const addresses = await checkPublicHost(url);
    const response = await requestBytes(url, addresses, maxBytes);
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.location;
      if (!location || redirects === 4) throw new Error('Remote source has too many or invalid redirects.');
      url = new URL(location, url);
      continue;
    }
    return response.bytes!;
  }
  throw new Error('Remote source redirect limit exceeded.');
}

export async function fetchNpmArchive(spec: string): Promise<Buffer> {
  if (!spec.startsWith('npm:')) throw new Error('Invalid npm package source.');
  const requested = spec.slice(4);
  const versionSeparator = requested.lastIndexOf('@');
  const name = requested.slice(0, versionSeparator);
  const version = requested.slice(versionSeparator + 1);
  if (versionSeparator < 1 || !/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i.test(name) || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) throw new Error('Npm sources require an exact package version, for example npm:@scope/name@1.2.3.');
  const metadataUrl = `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
  const metadataBytes = await fetchPublicHttps(metadataUrl, maxCatalogBytes);
  let metadata: { dist?: { tarball?: string; integrity?: string } };
  try { metadata = JSON.parse(metadataBytes.toString('utf8')) as typeof metadata; } catch { throw new Error('Npm registry returned invalid package metadata.'); }
  const dist = metadata.dist;
  if (!dist?.tarball || !dist.integrity?.startsWith('sha512-')) throw new Error(`Npm registry has no SHA-512 verified archive for ${name}@${version}.`);
  const archive = await fetchPublicHttps(dist.tarball);
  if (!verifyNpmIntegrity(archive, dist.integrity)) throw new Error('Npm package archive failed its registry SHA-512 integrity check.');
  return archive;
}
