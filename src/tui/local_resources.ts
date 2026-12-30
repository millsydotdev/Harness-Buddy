import { createHash } from 'node:crypto';
import { listContext, searchContext } from '../context.js';

export interface TuiLocalResourceMetadata {
  key: string;
  kind: 'context';
  scope: 'Personal' | 'Project';
  status: 'Enabled' | 'Disabled' | 'Expired';
  token: string;
  sourceRecorded: boolean;
  updatedAt: string;
  expiresAt?: string;
  consent: 'Not applicable';
  allowedHarnessCount: 0;
  contextKind?: string;
  pinned?: boolean;
}

function shortId(id: string): string {
  return createHash('sha256').update(id).digest('hex').slice(0, 10);
}

function contextRows(projectPath: string, home: string): TuiLocalResourceMetadata[] {
  return listContext({ projectPath, includeDisabled: true, home }).map(entry => ({
    key: `context:${shortId(entry.id)}`,
    kind: 'context',
    scope: entry.scope === 'project' ? 'Project' : 'Personal',
    status: entry.enabled ? 'Enabled' : 'Disabled',
    token: shortId(entry.id),
    sourceRecorded: Boolean(entry.sourceHarness),
    updatedAt: entry.updatedAt,
    consent: 'Not applicable',
    allowedHarnessCount: 0,
    contextKind: entry.kind,
    pinned: entry.pinned
  }));
}

export function listTuiLocalResourceMetadata(projectPath: string, home: string): TuiLocalResourceMetadata[] {
  return contextRows(projectPath, home)
    .sort((left, right) => left.kind.localeCompare(right.kind) || left.scope.localeCompare(right.scope) || left.token.localeCompare(right.token));
}

export function searchTuiLocalResourceMetadata(query: string, projectPath: string, home: string): TuiLocalResourceMetadata[] {
  const trimmed = query.trim();
  if (!trimmed || trimmed.length > 120) return [];
  return searchContext(trimmed, { projectPath, home, limit: 20 }).map(entry => ({
    key: `context:${shortId(entry.id)}`,
    kind: 'context' as const,
    scope: entry.scope === 'project' ? 'Project' as const : 'Personal' as const,
    status: 'Enabled' as const,
    token: shortId(entry.id),
    sourceRecorded: Boolean(entry.sourceHarness),
    updatedAt: entry.updatedAt,
    consent: 'Not applicable' as const,
    allowedHarnessCount: 0 as const,
    contextKind: entry.kind,
    pinned: entry.pinned
  })).sort((left, right) => left.scope.localeCompare(right.scope) || left.token.localeCompare(right.token));
}
