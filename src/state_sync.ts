import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { listCollections, upsertCollection, type SkillCollection } from './collections_lint.js';
import { getCompanionProfile, setCompanionProfile, type CompanionProfile } from './companion.js';
import { addContext, listContext, type ContextEntry } from './context.js';
import { listCheckpoints, type SessionCheckpoint } from './goals.js';
import { listLspServers, registerLspServer } from './lsp.js';
import { listProxyServers, registerProxyServer } from './mcp_proxy.js';
import { listMemories } from './memory.js';
import { recordAuditEvent } from './security_guard.js';
import { dataHome } from './store.js';
import { listTools, registerTool } from './tool_runner.js';

export type EncryptedStateEnvelope = {
  schemaVersion: 1;
  cipher: 'aes-256-gcm';
  kdf: 'scrypt';
  salt: string;
  iv: string;
  authTag: string;
  ciphertext: string;
  plaintextSha256: string;
  createdAt: string;
};

type PortableStatePayload = {
  schemaVersion: 1;
  exportedAt: string;
  globalProfile: CompanionProfile;
  collections: SkillCollection[];
  approvedMemories: { scope: string; title: string; body: string; profileName?: string }[];
  contextEntries: Pick<ContextEntry, 'scope' | 'kind' | 'title' | 'body' | 'pinned'>[];
  lspServers: { name: string; command: string; args: string[]; extensions: string[]; languageIds: Record<string, string>; rootMarkers: string[]; env?: Record<string, string> }[];
  proxyServers: { name: string; transport: 'stdio' | 'http'; command?: string; args?: string[]; url?: string; headers?: Record<string, string>; env?: Record<string, string>; allowedTools?: string[]; description?: string }[];
  vettedTools: { name: string; command: string; baseArgs: string[]; allowedArgPatterns: string[]; maxExtraArgs: number; allowFileArgs: boolean; env?: Record<string, string>; timeoutMs: number; description: string }[];
  checkpoints: Pick<SessionCheckpoint, 'sourceHarness' | 'gitSha' | 'summary' | 'nextAction' | 'createdAt'>[];
};

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  if (!passphrase || passphrase.length < 8) {
    throw new Error('Encrypted state passphrase must be at least 8 characters.');
  }
  return scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
}

function encryptPayload(payload: PortableStatePayload, passphrase: string): EncryptedStateEnvelope {
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveKey(passphrase, salt);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    schemaVersion: 1,
    cipher: 'aes-256-gcm',
    kdf: 'scrypt',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    plaintextSha256: createHash('sha256').update(plaintext).digest('hex'),
    createdAt: new Date().toISOString()
  };
}

function decryptEnvelope(envelope: EncryptedStateEnvelope, passphrase: string): PortableStatePayload {
  if (!envelope || envelope.schemaVersion !== 1 || envelope.cipher !== 'aes-256-gcm' || envelope.kdf !== 'scrypt') {
    throw new Error('Unsupported or malformed encrypted state envelope.');
  }
  const salt = Buffer.from(envelope.salt, 'base64');
  const iv = Buffer.from(envelope.iv, 'base64');
  const authTag = Buffer.from(envelope.authTag, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
  const key = deriveKey(passphrase, salt);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  let plaintext: Buffer;
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error('Failed to decrypt state bundle: wrong passphrase or tampered ciphertext.');
  }
  const actualSha = createHash('sha256').update(plaintext).digest('hex');
  if (actualSha !== envelope.plaintextSha256) {
    throw new Error('Encrypted state bundle integrity check failed.');
  }
  const parsed = JSON.parse(plaintext.toString('utf8')) as PortableStatePayload;
  if (!parsed || parsed.schemaVersion !== 1) throw new Error('Invalid decrypted state payload.');
  return parsed;
}

/**
 * Exports portable, path-free Companion state (global profile, collections, approved memories,
 * context entries, checkpoints, and unapproved LSP/proxy/tool definitions) encrypted with AES-256-GCM.
 */
export function exportEncryptedStateBundle(options: {
  passphrase: string;
  outputPath: string;
  projectPath?: string;
  home?: string;
}): {
  path: string;
  plaintextSha256: string;
  counts: { memories: number; context: number; collections: number; lspServers: number; proxyServers: number; tools: number; checkpoints: number };
} {
  const home = options.home ?? dataHome();
  const payload: PortableStatePayload = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    globalProfile: getCompanionProfile({ scope: 'global', home }),
    collections: listCollections(home),
    approvedMemories: listMemories({ home }).map(m => ({
      scope: m.scope,
      title: m.title,
      body: m.body,
      ...(m.profileName ? { profileName: m.profileName } : {})
    })),
    contextEntries: listContext({ scope: 'global', home }).map(c => ({
      scope: c.scope,
      kind: c.kind,
      title: c.title,
      body: c.body,
      pinned: c.pinned
    })),
    lspServers: listLspServers(home).map(({ name, command, args, extensions, languageIds, rootMarkers, env }) => ({
      name, command, args, extensions, languageIds, rootMarkers, ...(env ? { env } : {})
    })),
    proxyServers: listProxyServers(home).map(({ name, transport, command, args, url, headers, env, allowedTools, description }) => ({
      name, transport,
      ...(command ? { command, args: args ?? [] } : {}),
      ...(url ? { url } : {}),
      ...(headers ? { headers } : {}),
      ...(env ? { env } : {}),
      ...(allowedTools ? { allowedTools } : {}),
      ...(description ? { description } : {})
    })),
    vettedTools: listTools(home).map(({ name, command, baseArgs, allowedArgPatterns, maxExtraArgs, allowFileArgs, env, timeoutMs, description }) => ({
      name, command, baseArgs, allowedArgPatterns, maxExtraArgs, allowFileArgs, ...(env ? { env } : {}), timeoutMs, description
    })),
    checkpoints: listCheckpoints({ ...(options.projectPath ? { projectPath: options.projectPath } : {}), limit: 10, home }).map(c => ({
      sourceHarness: c.sourceHarness, gitSha: c.gitSha, summary: c.summary, nextAction: c.nextAction, createdAt: c.createdAt
    }))
  };

  const envelope = encryptPayload(payload, options.passphrase);
  const dest = resolve(options.outputPath);
  if (existsSync(dest) && lstatSync(dest).isSymbolicLink()) throw new Error('Refusing symlinked export destination.');
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  writeFileSync(dest, `${JSON.stringify(envelope, null, 2)}\n`, { mode: 0o600 });

  return {
    path: dest,
    plaintextSha256: envelope.plaintextSha256,
    counts: {
      memories: payload.approvedMemories.length,
      context: payload.contextEntries.length,
      collections: payload.collections.length,
      lspServers: payload.lspServers.length,
      proxyServers: payload.proxyServers.length,
      tools: payload.vettedTools.length,
      checkpoints: payload.checkpoints.length
    }
  };
}

export function inspectEncryptedStateBundle(options: { passphrase: string; inputPath: string }): {
  schemaVersion: 1;
  exportedAt: string;
  plaintextSha256: string;
  counts: { memories: number; context: number; collections: number; lspServers: number; proxyServers: number; tools: number; checkpoints: number };
  trustInherited: false;
} {
  const src = resolve(options.inputPath);
  if (!existsSync(src) || lstatSync(src).isSymbolicLink()) throw new Error('Encrypted state bundle file not found or symlinked.');
  const envelope = JSON.parse(readFileSync(src, 'utf8')) as EncryptedStateEnvelope;
  const payload = decryptEnvelope(envelope, options.passphrase);
  return {
    schemaVersion: 1,
    exportedAt: payload.exportedAt,
    plaintextSha256: envelope.plaintextSha256,
    counts: {
      memories: payload.approvedMemories.length,
      context: payload.contextEntries.length,
      collections: payload.collections.length,
      lspServers: payload.lspServers.length,
      proxyServers: payload.proxyServers.length,
      tools: payload.vettedTools.length,
      checkpoints: payload.checkpoints.length
    },
    trustInherited: false
  };
}

/**
 * Imports portable state from an AES-256-GCM encrypted bundle. Zero executable trust is inherited:
 * all imported LSP servers, MCP proxy servers, and CLI tools remain `approved: false` until approved locally.
 */
export function importEncryptedStateBundle(options: {
  passphrase: string;
  inputPath: string;
  apply?: boolean;
  home?: string;
}): {
  applied: boolean;
  imported: { collections: number; context: number; lspServers: number; proxyServers: number; tools: number; globalHarnesses: number };
  trustInherited: false;
} {
  const home = options.home ?? dataHome();
  const src = resolve(options.inputPath);
  if (!existsSync(src) || lstatSync(src).isSymbolicLink()) throw new Error('Encrypted state bundle file not found or symlinked.');
  const envelope = JSON.parse(readFileSync(src, 'utf8')) as EncryptedStateEnvelope;
  const payload = decryptEnvelope(envelope, options.passphrase);

  if (!options.apply) {
    return {
      applied: false,
      imported: {
        collections: payload.collections.length,
        context: payload.contextEntries.length,
        lspServers: payload.lspServers.length,
        proxyServers: payload.proxyServers.length,
        tools: payload.vettedTools.length,
        globalHarnesses: payload.globalProfile.harnesses.length
      },
      trustInherited: false
    };
  }

  if (payload.globalProfile.harnesses.length) {
    setCompanionProfile({ scope: 'global', harnesses: payload.globalProfile.harnesses, home });
  }
  for (const col of payload.collections) {
    upsertCollection({ name: col.name, description: col.description, tags: col.tags, aliases: col.aliases, itemIds: col.itemIds, home });
  }
  for (const ctx of payload.contextEntries) {
    try { addContext({ scope: 'global', kind: ctx.kind, title: ctx.title, body: ctx.body, pinned: ctx.pinned, sourceHarness: 'encrypted-sync', home }); } catch { /* skip duplicate/invalid */ }
  }
  for (const lsp of payload.lspServers) {
    registerLspServer({ ...lsp, home });
  }
  for (const p of payload.proxyServers) {
    registerProxyServer({ ...p, home });
  }
  for (const t of payload.vettedTools) {
    registerTool({ ...t, home });
  }

  recordAuditEvent({
    harness: 'companion',
    category: 'policy',
    action: 'state-sync-import',
    decision: 'allow',
    reason: `Imported encrypted state bundle (${envelope.plaintextSha256.slice(0, 12)}); all executables remain unapproved.`,
    home
  });

  return {
    applied: true,
    imported: {
      collections: payload.collections.length,
      context: payload.contextEntries.length,
      lspServers: payload.lspServers.length,
      proxyServers: payload.proxyServers.length,
      tools: payload.vettedTools.length,
      globalHarnesses: payload.globalProfile.harnesses.length
    },
    trustInherited: false
  };
}
