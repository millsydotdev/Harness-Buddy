import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { recordAuditEvent } from './security_guard.js';
import { dataHome } from './store.js';

export type TrustedPublisherKey = {
  keyId: string;
  publisher: string;
  algorithm: 'ed25519';
  publicKeyPem: string;
  fingerprintSha256: string;
  addedAt: string;
};

export type PublisherSignatureEnvelope = {
  schemaVersion: 1;
  algorithm: 'ed25519';
  keyId: string;
  publisher?: string;
  signedAt: string;
  manifestSha256: string;
  fileCount: number;
  signatureBase64: string;
};

export type SignatureVerificationResult = {
  present: boolean;
  verified: boolean;
  trustedKey: boolean;
  keyId: string | null;
  publisher: string | null;
  manifestSha256: string | null;
  reason: string;
};

type TrustedKeysFile = { version: 1; keys: TrustedPublisherKey[] };

const SIGNATURE_FILE = 'companion.sig.json';
const validKeyId = /^[a-z0-9][a-z0-9._-]{1,63}$/i;
const skippedDirs = new Set(['.git', 'node_modules', '.cache', '__pycache__']);
const keysPath = (home: string): string => join(home, 'trusted-publishers.json');

function readTrustedKeys(home: string): TrustedKeysFile {
  const path = keysPath(home);
  if (!existsSync(path)) return { version: 1, keys: [] };
  if (lstatSync(path).isSymbolicLink()) throw new Error('Refusing symlinked trusted-publishers.json.');
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as TrustedKeysFile;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.keys)) {
    throw new Error('Invalid trusted-publishers.json.');
  }
  return parsed;
}

function writeTrustedKeys(data: TrustedKeysFile, home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(keysPath(home), `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

export function generatePublisherKeyPair(): { publicKeyPem: string; privateKeyPem: string; fingerprintSha256: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const fingerprintSha256 = createHash('sha256').update(publicKey).digest('hex');
  return { publicKeyPem: publicKey, privateKeyPem: privateKey, fingerprintSha256 };
}

export function addTrustedPublisherKey(options: {
  keyId: string;
  publisher: string;
  publicKeyPem: string;
  home?: string;
}): TrustedPublisherKey {
  const home = options.home ?? dataHome();
  const keyId = options.keyId.trim();
  if (!validKeyId.test(keyId)) throw new Error(`Invalid publisher keyId: ${options.keyId}`);
  const publisher = options.publisher.trim().slice(0, 120);
  if (!publisher) throw new Error('Publisher name is required.');
  // Validate that the supplied PEM is a genuine Ed25519 public key.
  const keyObj = createPublicKey(options.publicKeyPem);
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Unsupported publisher key algorithm "${keyObj.asymmetricKeyType ?? 'unknown'}"; expected ed25519.`);
  }
  const normalizedPem = keyObj.export({ type: 'spki', format: 'pem' }).toString();
  const fingerprintSha256 = createHash('sha256').update(normalizedPem).digest('hex');

  const store = readTrustedKeys(home);
  const entry: TrustedPublisherKey = {
    keyId,
    publisher,
    algorithm: 'ed25519',
    publicKeyPem: normalizedPem,
    fingerprintSha256,
    addedAt: new Date().toISOString()
  };
  const next = store.keys.filter(k => k.keyId !== keyId);
  next.push(entry);
  next.sort((a, b) => a.keyId.localeCompare(b.keyId));
  writeTrustedKeys({ version: 1, keys: next }, home);
  recordAuditEvent({
    harness: 'admin',
    category: 'policy',
    action: 'publisher-key-add',
    decision: 'allow',
    reason: `Added trusted Ed25519 publisher key "${keyId}" (${publisher}, ${fingerprintSha256.slice(0, 12)}).`,
    home
  });
  return entry;
}

export function listTrustedPublisherKeys(home = dataHome()): TrustedPublisherKey[] {
  return readTrustedKeys(home).keys;
}

export function removeTrustedPublisherKey(keyId: string, home = dataHome()): boolean {
  const store = readTrustedKeys(home);
  const next = store.keys.filter(k => k.keyId !== keyId.trim());
  if (next.length === store.keys.length) return false;
  writeTrustedKeys({ version: 1, keys: next }, home);
  recordAuditEvent({
    harness: 'admin',
    category: 'policy',
    action: 'publisher-key-remove',
    decision: 'allow',
    reason: `Removed trusted publisher key "${keyId.trim()}".`,
    home
  });
  return true;
}

/**
 * Computes a deterministic SHA-256 manifest digest over all non-signature files in a pack or skill directory.
 */
export function computeDirectoryManifestDigest(directory: string): { manifestSha256: string; fileCount: number } {
  const root = realpathSync(resolve(directory));
  const rows: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (skippedDirs.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Refusing symlink in signed directory: ${entry.name}`);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.isFile()) continue;
      const rel = relative(root, full).split(sep).join('/');
      if (rel === SIGNATURE_FILE) continue;
      const bytes = readFileSync(full);
      const hash = createHash('sha256').update(bytes).digest('hex');
      rows.push(`${rel}\0${hash}\0${bytes.byteLength}`);
    }
  };
  walk(root);
  rows.sort();
  if (!rows.length) throw new Error('Directory has no signable files.');
  const manifestSha256 = createHash('sha256').update(rows.join('\n')).digest('hex');
  return { manifestSha256, fileCount: rows.length };
}

function canonicalSigningPayload(envelope: Omit<PublisherSignatureEnvelope, 'signatureBase64'>): Buffer {
  return Buffer.from(JSON.stringify({
    schemaVersion: envelope.schemaVersion,
    algorithm: envelope.algorithm,
    keyId: envelope.keyId,
    publisher: envelope.publisher ?? '',
    signedAt: envelope.signedAt,
    manifestSha256: envelope.manifestSha256,
    fileCount: envelope.fileCount
  }), 'utf8');
}

/**
 * Signs a local pack/package directory with an Ed25519 private key and writes `companion.sig.json`.
 */
export function signDirectory(options: {
  directory: string;
  privateKeyPem: string;
  keyId: string;
  publisher?: string;
}): { path: string; envelope: PublisherSignatureEnvelope } {
  const keyId = options.keyId.trim();
  if (!validKeyId.test(keyId)) throw new Error(`Invalid publisher keyId: ${options.keyId}`);
  const privateKey = createPrivateKey(options.privateKeyPem);
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Only Ed25519 private keys are supported for native signing.');
  }
  const { manifestSha256, fileCount } = computeDirectoryManifestDigest(options.directory);
  const body: Omit<PublisherSignatureEnvelope, 'signatureBase64'> = {
    schemaVersion: 1,
    algorithm: 'ed25519',
    keyId,
    ...(options.publisher ? { publisher: options.publisher.trim().slice(0, 120) } : {}),
    signedAt: new Date().toISOString(),
    manifestSha256,
    fileCount
  };
  const signature = cryptoSign(null, canonicalSigningPayload(body), privateKey);
  const envelope: PublisherSignatureEnvelope = { ...body, signatureBase64: signature.toString('base64') };
  const sigPath = join(resolve(options.directory), SIGNATURE_FILE);
  writeFileSync(sigPath, `${JSON.stringify(envelope, null, 2)}\n`, { mode: 0o644 });
  return { path: sigPath, envelope };
}

/**
 * Verifies `companion.sig.json` inside a directory against the local trusted publisher keyring.
 * Note: valid publisher signature proves provenance/integrity only; it never grants automatic runtime trust.
 */
export function verifyDirectorySignature(directory: string, home = dataHome()): SignatureVerificationResult {
  const sigPath = join(resolve(directory), SIGNATURE_FILE);
  if (!existsSync(sigPath)) {
    return {
      present: false,
      verified: false,
      trustedKey: false,
      keyId: null,
      publisher: null,
      manifestSha256: null,
      reason: 'No companion.sig.json signature file present.'
    };
  }
  if (lstatSync(sigPath).isSymbolicLink()) {
    return {
      present: true,
      verified: false,
      trustedKey: false,
      keyId: null,
      publisher: null,
      manifestSha256: null,
      reason: 'Refused symlinked companion.sig.json.'
    };
  }
  let envelope: PublisherSignatureEnvelope;
  try {
    envelope = JSON.parse(readFileSync(sigPath, 'utf8')) as PublisherSignatureEnvelope;
  } catch {
    return { present: true, verified: false, trustedKey: false, keyId: null, publisher: null, manifestSha256: null, reason: 'Malformed companion.sig.json.' };
  }
  if (!envelope || envelope.schemaVersion !== 1 || envelope.algorithm !== 'ed25519' || typeof envelope.keyId !== 'string' || typeof envelope.manifestSha256 !== 'string' || typeof envelope.signatureBase64 !== 'string') {
    return { present: true, verified: false, trustedKey: false, keyId: envelope?.keyId ?? null, publisher: envelope?.publisher ?? null, manifestSha256: envelope?.manifestSha256 ?? null, reason: 'Invalid signature envelope schema.' };
  }

  const { manifestSha256, fileCount } = computeDirectoryManifestDigest(directory);
  if (manifestSha256 !== envelope.manifestSha256 || fileCount !== envelope.fileCount) {
    return {
      present: true,
      verified: false,
      trustedKey: false,
      keyId: envelope.keyId,
      publisher: envelope.publisher ?? null,
      manifestSha256,
      reason: 'Directory contents changed after signing (manifest SHA-256 mismatch).'
    };
  }

  const trusted = readTrustedKeys(home).keys.find(k => k.keyId === envelope.keyId);
  if (!trusted) {
    return {
      present: true,
      verified: false,
      trustedKey: false,
      keyId: envelope.keyId,
      publisher: envelope.publisher ?? null,
      manifestSha256,
      reason: `Publisher key "${envelope.keyId}" is not in local trusted-publishers.json.`
    };
  }

  const { signatureBase64, ...unsigned } = envelope;
  const ok = cryptoVerify(
    null,
    canonicalSigningPayload(unsigned),
    createPublicKey(trusted.publicKeyPem),
    Buffer.from(signatureBase64, 'base64')
  );
  return {
    present: true,
    verified: ok,
    trustedKey: true,
    keyId: trusted.keyId,
    publisher: trusted.publisher,
    manifestSha256,
    reason: ok ? `Verified Ed25519 signature by trusted publisher "${trusted.publisher}" (${trusted.keyId}).` : 'Ed25519 cryptographic signature verification failed.'
  };
}

/**
 * Optional Git signed-tag verification using local `git verify-tag`.
 */
export function verifyGitSignedTag(repoDir: string, tag: string): { verified: boolean; reason: string } {
  if (!/^[A-Za-z0-9._/@+-]{1,128}$/.test(tag)) throw new Error(`Invalid Git tag name: ${tag}`);
  try {
    execFileSync('git', ['verify-tag', tag], {
      cwd: resolve(repoDir),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
      shell: false
    });
    return { verified: true, reason: `Git tag "${tag}" signature verified.` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Git tag signature verification failed.';
    return { verified: false, reason: msg.slice(0, 300) };
  }
}
