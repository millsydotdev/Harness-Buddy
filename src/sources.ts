import { lookup as lookupDns } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request, Agent } from 'node:https';
import { verifyNpmIntegrity } from './archive.js';
import semver from 'semver';

const maxCatalogBytes = 2_000_000;
const maxArchiveBytes = 25_000_000;
export type HttpsTransport = { lookup: typeof lookupDns; request: typeof requestBytes };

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

async function checkPublicHost(url: URL, lookup: typeof lookupDns): Promise<string[]> {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'https:' || url.username || url.password || hostname === 'localhost' || hostname.endsWith('.localhost')) throw new Error('Remote sources must use a public HTTPS URL without credentials.');
  const literal = isIP(hostname);
  const addresses = literal ? [{ address: hostname }] : await lookup(hostname, { all: true, verbatim: true });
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
    const req = request(url, { agent, headers: { 'user-agent': 'harness-buddy/0.1' } }, response => {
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

export async function fetchPublicHttps(urlText: string, maxBytes = maxArchiveBytes, transport: HttpsTransport = { lookup: lookupDns, request: requestBytes }, options?: { fixedOrigin: string }): Promise<Buffer> {
  if ((transport.lookup !== lookupDns || transport.request !== requestBytes) && process.env.HARNESS_BUDDY_TESTING !== '1') throw new Error('Custom HTTPS transports are available only to isolated tests.');
  let url: URL;
  try { url = new URL(urlText); } catch { throw new Error('Invalid remote source URL.'); }
  if (options && url.origin !== options.fixedOrigin) throw new Error('Remote source origin is not approved.');
  for (let redirects = 0; redirects <= 4; redirects++) {
    const addresses = await checkPublicHost(url, transport.lookup);
    const response = await transport.request(url, addresses, maxBytes);
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      if (options) throw new Error('Redirects are not allowed for this source.');
      const location = response.location;
      if (!location || redirects === 4) throw new Error('Remote source has too many or invalid redirects.');
      url = new URL(location, url);
      continue;
    }
    if (response.status !== 200 || !response.bytes) throw new Error(`Remote source returned HTTP ${response.status}.`);
    if (response.bytes.byteLength > maxBytes) throw new Error('Remote source exceeds its size limit.');
    return response.bytes;
  }
  throw new Error('Remote source redirect limit exceeded.');
}

export async function fetchNpmArchiveWithIntegrity(spec: string, transport?: HttpsTransport): Promise<{ archive: Buffer; integrity: string; version: string }> {
  if (!spec.startsWith('npm:')) throw new Error('Invalid npm package source.');
  const requested = spec.slice(4);
  const versionSeparator = requested.lastIndexOf('@');
  const name = requested.slice(0, versionSeparator);
  const version = requested.slice(versionSeparator + 1);
  if (versionSeparator < 1 || !/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i.test(name) || !semver.valid(version)) throw new Error('Npm sources require an exact package version using SemVer, for example npm:@scope/name@1.2.3.');
  const metadataUrl = `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
  const metadataBytes = await fetchPublicHttps(metadataUrl, maxCatalogBytes, transport);
  let metadata: { name?: unknown; version?: unknown; dist?: { tarball?: string; integrity?: string } };
  try { metadata = JSON.parse(metadataBytes.toString('utf8')) as typeof metadata; } catch { throw new Error('Npm registry returned invalid package metadata.'); }
  if (metadata.name !== name || metadata.version !== version) throw new Error(`Npm registry returned metadata for a different package than ${name}@${version}.`);
  const dist = metadata.dist;
  if (!dist?.tarball || typeof dist.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(dist.integrity)) throw new Error(`Npm registry has no valid SHA-512 verified archive for ${name}@${version}.`);
  const archive = await fetchPublicHttps(dist.tarball, maxArchiveBytes, transport);
  if (!verifyNpmIntegrity(archive, dist.integrity)) throw new Error('Npm package archive failed its registry SHA-512 integrity check.');
  return { archive, integrity: dist.integrity, version };
}

export async function fetchNpmArchive(spec: string, transport?: HttpsTransport): Promise<Buffer> { return (await fetchNpmArchiveWithIntegrity(spec, transport)).archive; }

export type NpmCatalogue = { name: string; versions: { version: string; stable: boolean; tarball: string; integrity: string }[]; distTags: Record<string, string> };

export function parseNpmCatalogue(name: string, bytes: Buffer): NpmCatalogue {
  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i.test(name) || bytes.byteLength > maxCatalogBytes) throw new Error('Invalid or oversized npm catalogue.');
  let metadata: { name?: unknown; versions?: unknown; 'dist-tags'?: unknown };
  try { metadata = JSON.parse(bytes.toString('utf8')) as typeof metadata; } catch { throw new Error('Npm registry returned invalid catalogue metadata.'); }
  if (metadata.name !== name || !metadata.versions || typeof metadata.versions !== 'object' || Array.isArray(metadata.versions)) throw new Error('Npm registry catalogue identity or versions are invalid.');
  const entries = Object.entries(metadata.versions as Record<string, unknown>);
  if (entries.length > 10_000) throw new Error('Npm catalogue has too many versions.');
  const versions = entries.map(([version, raw]) => {
    const parsed = semver.parse(version);
    if (!parsed || parsed.raw !== version || !raw || typeof raw !== 'object') throw new Error('Npm catalogue contains an invalid version record.');
    const item = raw as { name?: unknown; version?: unknown; dist?: { tarball?: unknown; integrity?: unknown } };
    if (item.name !== name || item.version !== version || typeof item.dist?.tarball !== 'string' || typeof item.dist.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(item.dist.integrity)) throw new Error('Npm catalogue contains invalid package identity or integrity metadata.');
    let tarball: URL;
    try { tarball = new URL(item.dist.tarball); } catch { throw new Error('Npm catalogue contains an invalid tarball URL.'); }
    if (tarball.protocol !== 'https:' || tarball.username || tarball.password || tarball.search || tarball.hash) throw new Error('Npm catalogue tarballs must use public HTTPS URLs without credentials or query data.');
    return { version, stable: !semver.prerelease(version), tarball: tarball.toString(), integrity: item.dist.integrity };
  }).sort((a, b) => semver.rcompare(a.version, b.version) || a.version.localeCompare(b.version));
  const distTagsRaw = metadata['dist-tags'];
  if (!distTagsRaw || typeof distTagsRaw !== 'object' || Array.isArray(distTagsRaw)) throw new Error('Npm registry catalogue has invalid dist-tags.');
  const distTags: Record<string, string> = {};
  for (const [tag, version] of Object.entries(distTagsRaw as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) {
    if (!/^[a-z0-9._-]{1,64}$/i.test(tag) || typeof version !== 'string' || !versions.some(item => item.version === version)) throw new Error('Npm registry catalogue has an invalid mutable dist-tag.');
    distTags[tag] = version;
  }
  return { name, versions, distTags };
}

export async function fetchNpmCatalogue(name: string, transport?: HttpsTransport): Promise<NpmCatalogue> {
  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i.test(name)) throw new Error('Invalid npm package name.');
  const bytes = await fetchPublicHttps(`https://registry.npmjs.org/${encodeURIComponent(name)}`, maxCatalogBytes, transport);
  return parseNpmCatalogue(name, bytes);
}
