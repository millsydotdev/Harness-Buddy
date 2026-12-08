import { createHash, createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { assertNoRawSecrets } from './native_config.js';
import { recordAuditEvent } from './security_guard.js';
import { listTrustedPublisherKeys } from './signatures.js';
import { dataHome } from './store.js';

export type PackCatalogEntry = {
  name: string;
  description: string;
  source: string;
  kinds: string[];
  tags: string[];
  expectedDigest?: string;
};

export type SignedPackCatalogDocument = {
  schemaVersion: 1;
  catalogId: string;
  name: string;
  keyId: string;
  publisher: string;
  signedAt: string;
  entries: PackCatalogEntry[];
  signatureBase64: string;
};

export type RegisteredPackCatalog = {
  catalogId: string;
  name: string;
  keyId: string;
  publisher: string;
  signedAt: string;
  catalogSha256: string;
  entries: PackCatalogEntry[];
  addedAt: string;
};

type CatalogRegistryFile = { version: 1; catalogs: RegisteredPackCatalog[] };

const validId = /^[a-z0-9][a-z0-9._-]{1,63}$/i;
const catalogsPath = (home: string): string => join(home, 'approved-pack-catalogs.json');

function readCatalogStore(home: string): CatalogRegistryFile {
  const path = catalogsPath(home);
  if (!existsSync(path)) return { version: 1, catalogs: [] };
  if (lstatSync(path).isSymbolicLink()) throw new Error('Refusing symlinked approved-pack-catalogs.json.');
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as CatalogRegistryFile;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.catalogs)) throw new Error('Invalid approved-pack-catalogs.json.');
  return parsed;
}

function writeCatalogStore(data: CatalogRegistryFile, home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(catalogsPath(home), `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

function canonicalCatalogPayload(doc: Omit<SignedPackCatalogDocument, 'signatureBase64'>): Buffer {
  return Buffer.from(JSON.stringify({
    schemaVersion: doc.schemaVersion,
    catalogId: doc.catalogId,
    name: doc.name,
    keyId: doc.keyId,
    publisher: doc.publisher,
    signedAt: doc.signedAt,
    entries: doc.entries
  }), 'utf8');
}

/**
 * Signs a team or community pack catalog JSON document using an Ed25519 publisher private key.
 */
export function signPackCatalog(options: {
  catalogId: string;
  name: string;
  keyId: string;
  publisher: string;
  entries: PackCatalogEntry[];
  privateKeyPem: string;
}): SignedPackCatalogDocument {
  if (!validId.test(options.catalogId)) throw new Error(`Invalid catalogId: ${options.catalogId}`);
  assertNoRawSecrets(options.entries, 'pack-catalog');
  const key = createPrivateKey(options.privateKeyPem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Pack catalog signing requires an Ed25519 private key.');
  const unsigned: Omit<SignedPackCatalogDocument, 'signatureBase64'> = {
    schemaVersion: 1,
    catalogId: options.catalogId.trim().toLowerCase(),
    name: options.name.trim().slice(0, 120),
    keyId: options.keyId.trim(),
    publisher: options.publisher.trim().slice(0, 120),
    signedAt: new Date().toISOString(),
    entries: options.entries
  };
  const signature = cryptoSign(null, canonicalCatalogPayload(unsigned), key);
  return { ...unsigned, signatureBase64: signature.toString('base64') };
}

/**
 * Registers an opt-in signed pack catalog file after verifying its Ed25519 signature against
 * the local `trusted-publishers.json` keyring. Never installs or trusts packs automatically.
 */
export function registerSignedPackCatalog(catalogFilePath: string, home = dataHome()): RegisteredPackCatalog {
  const full = resolve(catalogFilePath);
  if (!existsSync(full) || lstatSync(full).isSymbolicLink()) throw new Error('Pack catalog file not found or symlinked.');
  const doc = JSON.parse(readFileSync(full, 'utf8')) as SignedPackCatalogDocument;
  if (!doc || doc.schemaVersion !== 1 || !validId.test(doc.catalogId ?? '') || !Array.isArray(doc.entries) || typeof doc.signatureBase64 !== 'string') {
    throw new Error('Invalid signed pack catalog document.');
  }
  assertNoRawSecrets(doc.entries, `catalog:${doc.catalogId}`);
  const trustedKey = listTrustedPublisherKeys(home).find(k => k.keyId === doc.keyId);
  if (!trustedKey) {
    throw new Error(`Catalog publisher key "${doc.keyId}" is not in trusted-publishers.json; add it with \`skill-manager trust-key add\`.`);
  }
  const { signatureBase64, ...unsigned } = doc;
  const payload = canonicalCatalogPayload(unsigned);
  const ok = cryptoVerify(null, payload, createPublicKey(trustedKey.publicKeyPem), Buffer.from(signatureBase64, 'base64'));
  if (!ok) {
    throw new Error(`Ed25519 signature verification failed for pack catalog "${doc.catalogId}".`);
  }

  const record: RegisteredPackCatalog = {
    catalogId: doc.catalogId.trim().toLowerCase(),
    name: doc.name,
    keyId: trustedKey.keyId,
    publisher: trustedKey.publisher,
    signedAt: doc.signedAt,
    catalogSha256: createHash('sha256').update(payload).digest('hex'),
    entries: doc.entries,
    addedAt: new Date().toISOString()
  };
  const store = readCatalogStore(home);
  const next = store.catalogs.filter(c => c.catalogId !== record.catalogId);
  next.push(record);
  next.sort((a, b) => a.catalogId.localeCompare(b.catalogId));
  writeCatalogStore({ version: 1, catalogs: next }, home);
  recordAuditEvent({
    harness: 'admin',
    category: 'policy',
    action: 'pack-catalog-add',
    decision: 'allow',
    reason: `Registered signed pack catalog "${record.catalogId}" verified by "${trustedKey.publisher}" (${record.entries.length} entries).`,
    home
  });
  return record;
}

export function listPackCatalogs(home = dataHome()): { catalogId: string; name: string; publisher: string; keyId: string; entryCount: number; signedAt: string }[] {
  return readCatalogStore(home).catalogs.map(c => ({
    catalogId: c.catalogId,
    name: c.name,
    publisher: c.publisher,
    keyId: c.keyId,
    entryCount: c.entries.length,
    signedAt: c.signedAt
  }));
}

export function removePackCatalog(catalogId: string, home = dataHome()): boolean {
  const store = readCatalogStore(home);
  const next = store.catalogs.filter(c => c.catalogId !== catalogId.trim().toLowerCase());
  if (next.length === store.catalogs.length) return false;
  writeCatalogStore({ version: 1, catalogs: next }, home);
  return true;
}

/**
 * Searches all locally registered, Ed25519-verified pack catalogs by keyword, tag, or capability kind.
 */
export function searchPackCatalogs(
  query: string,
  options: { tag?: string; kind?: string; limit?: number; home?: string } = {}
): (PackCatalogEntry & { catalogId: string; publisher: string; keyId: string; score: number })[] {
  const home = options.home ?? dataHome();
  const terms = [...new Set((query.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? []).filter(w => w.length > 1))];
  const tagFilter = options.tag?.trim().toLowerCase();
  const kindFilter = options.kind?.trim().toLowerCase();
  const results: (PackCatalogEntry & { catalogId: string; publisher: string; keyId: string; score: number })[] = [];

  for (const cat of readCatalogStore(home).catalogs) {
    for (const entry of cat.entries) {
      if (tagFilter && !entry.tags.some(t => t.toLowerCase() === tagFilter)) continue;
      if (kindFilter && !entry.kinds.some(k => k.toLowerCase() === kindFilter)) continue;
      const hay = `${entry.name} ${entry.description} ${entry.tags.join(' ')} ${entry.kinds.join(' ')}`.toLowerCase();
      let score = terms.length ? 0 : 1;
      for (const term of terms) {
        if (entry.name.toLowerCase().includes(term)) score += 10;
        else if (entry.tags.some(t => t.toLowerCase().includes(term))) score += 6;
        else if (hay.includes(term)) score += 3;
      }
      if (score > 0) {
        results.push({ ...entry, catalogId: cat.catalogId, publisher: cat.publisher, keyId: cat.keyId, score });
      }
    }
  }
  return results
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, Math.max(1, Math.min(30, options.limit ?? 15)));
}
