import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { inspectCapability, isReviewedRuleReference } from './capabilities.js';
import { redactSecretsInText } from './native_config.js';
import { readRegistry } from './store.js';

const ignored = new Set(('a an and are as at be by can for from in into is it of on or that the this to with you your ' +
  'please use using add build change check create do fix implement make run test update verify work task ' +
  'rule rules workflow workflows guidance guide helper standard best practice practices').split(' '));

function terms(value: string): Set<string> {
  return new Set((value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(word => word.length >= 3 && !ignored.has(word))
    .map(word => word.length > 4 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word));
}

export type PromptCapability = { id: string; kind: 'rule' | 'workflow'; name: string; sha256: string; content?: string };

function readVerifiedGuidance(path: string, size: number, sha256: string): string | undefined {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || (before.mode & 0o111) || before.size !== size || size > 8192) return undefined;
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) break;
      offset += count;
    }
    const after = fstatSync(fd);
    if (offset !== size || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) return undefined;
    const content = bytes.subarray(0, offset);
    if (createHash('sha256').update(content).digest('hex') !== sha256) return undefined;
    return redactSecretsInText(content.toString('utf8'));
  } finally { closeSync(fd); }
}

export function resolvePromptCapabilities(prompt: string, home: string, limit = 3): PromptCapability[] {
  const query = terms(prompt);
  if (!query.size) return [];
  const candidates = readRegistry(home).capabilities.flatMap(item => {
    if (isReviewedRuleReference(item)||(item.kind !== 'rule' && item.kind !== 'workflow') || item.runtimeTrust !== 'trusted' || item.trustHash !== item.sha256) return [];
    const name = terms(item.name);
    const description = terms(item.description);
    const nameMatches = [...query].filter(word => name.has(word));
    const matches = [...query].filter(word => name.has(word) || description.has(word));
    const explicit = new RegExp(`(?:^|[^a-z0-9-])${item.name}(?:$|[^a-z0-9-])`, 'i').test(prompt);
    // Description-only matches often cross domains. Require substantial title
    // overlap unless the user explicitly names the capability.
    if (!explicit && (nameMatches.length < 2 || nameMatches.length / name.size < 0.5)) return [];
    const score = matches.reduce((sum, word) => sum + (name.has(word) ? 4 : 1), 0) + (explicit ? 10 : 0);
    return [{ item, score }];
  }).sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id));
  const results: PromptCapability[] = [];
  for (const { item } of candidates.slice(0, Math.min(3, Math.max(0, limit)))) {
    try {
      if (item.kind !== 'rule' && item.kind !== 'workflow') continue;
      const verified = inspectCapability(item.id, home);
      if (verified.capability.runtimeTrust !== 'trusted' || verified.capability.trustHash !== item.sha256 || verified.capability.sha256 !== item.sha256) continue;
      const docs = verified.capability.files.filter(file => /\.(?:md|mdc|markdown)$/i.test(file.path) && !file.mode);
      const file = docs.length === 1 ? docs[0] : undefined;
      const inline = file && file.size <= 8192
        ? readVerifiedGuidance(join(verified.path, file.path), file.size, file.sha256) : undefined;
      results.push({ id: item.id, kind: item.kind, name: item.name, sha256: item.sha256, ...(inline !== undefined ? { content: inline } : {}) });
    } catch { /* Changed or unavailable packages must not be delivered. */ }
  }
  return results;
}
