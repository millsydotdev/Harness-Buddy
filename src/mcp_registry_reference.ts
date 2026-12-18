import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { fetchPublicHttps, type HttpsTransport } from './sources.js';

const origin = 'https://registry.modelcontextprotocol.io';
const official = 'io.modelcontextprotocol.registry/official';
const idPattern = /^[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99}$/i;
const versionPattern = /^[a-z0-9][a-z0-9._+-]{0,79}$/i;
const knownVersion = (version: string) => versionPattern.test(version) && version.toLowerCase() !== 'latest';
const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const object = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

async function fetchMetadata(path: string, limit: number, transport?: HttpsTransport) {
  const bytes = await fetchPublicHttps(origin + path, limit, transport, { fixedOrigin: origin });
  return { value: object(JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes))), digest: hash(bytes) };
}

function identity(record: unknown) {
  const entry = object(record);
  const server = object(entry.server);
  const meta = object(object(entry._meta)[official]);
  if (typeof server.name !== 'string' || !idPattern.test(server.name) || typeof server.version !== 'string' ||
      !knownVersion(server.version) || meta.status !== 'active') return null;
  return { name: server.name, version: server.version, status: 'active' as const };
}

export async function discoverMcpRegistryReferences(search: string, cursor = '', transport?: HttpsTransport) {
  if (search.trim().length < 3 || search.length > 100 || /[\u0000-\u001f\u007f]/.test(search) ||
      cursor.length > 1024 || /[\u0000-\u001f\u007f]/.test(cursor)) throw new Error('Enter a bounded MCP registry search of 3–100 characters.');
  const params = new URLSearchParams({ search:search.trim(), limit:'10' });
  if (cursor) params.set('cursor', cursor);
  const {value} = await fetchMetadata('/v0.1/servers?' + params, 1_000_000, transport);
  if (!Array.isArray(value.servers) || value.servers.length > 10) throw new Error('Invalid MCP Registry result page.');
  const next = object(value.metadata).nextCursor;
  return { provider: 'official-mcp-registry', references: value.servers.map(identity).filter(x => x !== null),
    nextCursor: typeof next === 'string' && next.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(next) ? next : null, runtimeReady: false };
}

function inputFlags(value: unknown) {
  if (!Array.isArray(value)) return {required:0, secret:0, declared:0};
  const items = value.map(object);
  return {declared:items.length, required:items.filter(x => x.isRequired === true).length, secret:items.filter(x => x.isSecret === true).length};
}

const recognizedTransport = (value: unknown) => ['stdio', 'sse', 'streamable-http'].includes(String(value)) ? value as string : 'unknown';
const recognizedPackage = (value: unknown) => ['npm', 'pypi', 'nuget', 'oci', 'mcpb'].includes(String(value)) ? value as string : 'unknown';

export async function previewMcpRegistryReference(input: { name: string; version: string; transport?: HttpsTransport }) {
  if (!idPattern.test(input.name) || !knownVersion(input.version)) throw new Error('Select an exact MCP Registry server identifier and version, not latest.');
  const path = '/v0.1/servers/' + encodeURIComponent(input.name) + '/versions/' + encodeURIComponent(input.version);
  const {value, digest} = await fetchMetadata(path, 180_000, input.transport);
  const selected = identity(value);
  if (!selected || selected.name !== input.name || selected.version !== input.version)
    throw new Error('MCP Registry result is inactive or does not match the pinned identity.');
  const server = object(value.server);
  const packages = Array.isArray(server.packages) ? server.packages : [];
  const remotes = Array.isArray(server.remotes) ? server.remotes : [];
  if (packages.length > 25 || remotes.length > 25) throw new Error('MCP Registry entry exceeds the bounded metadata shape.');
  // Deliberately omit URLs, descriptions, argument/default values and header contents.
  // Arguments and auth metadata are publisher declarations, not runtime verification.
  const reference = { provider:'official-mcp-registry', ...selected, schemaVersion:1,
    registryUrl: origin + path, providerResponseSha256:digest,
    packages: packages.map(value => {
      const item = object(value);
      return { registryType:recognizedPackage(item.registryType), transport:recognizedTransport(object(item.transport).type),
        environment:inputFlags(item.environmentVariables), packageArguments:inputFlags(item.packageArguments),
        runtimeArguments:inputFlags(item.runtimeArguments) };
    }),
    remotes: remotes.map(value => {
      const item = object(value);
      return {transport:recognizedTransport(item.type), headers:inputFlags(item.headers)};
    }),
    authEvidence:'publisher-declarations-only', runtimeReady:false, executableFetched:false, activationSupported:false };
  return { reference, planId: hash(JSON.stringify(reference)), saved:false };
}

export async function saveMcpRegistryReference(input: { name: string; version: string; path: string; planId: string; transport?: HttpsTransport }) {
  if (!/^[a-f0-9]{64}$/.test(input.planId)) throw new Error('Saving requires the reviewed MCP reference --plan-id.');
  const plan = await previewMcpRegistryReference(input);
  if (plan.planId !== input.planId) throw new Error('Registry metadata changed; review a new pinned preview.');
  writeFileSync(input.path, JSON.stringify(plan.reference, null, 2) + '\n', {flag:'wx',mode:0o600});
  return {...plan, saved:true, registered:false};
}
