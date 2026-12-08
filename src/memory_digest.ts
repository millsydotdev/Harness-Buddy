import { listContext } from './context.js';
import { listCheckpoints, listVerifications } from './goals.js';
import { listMemories, proposeMemory } from './memory.js';
import { redactSecretsInText } from './native_config.js';
import { dataHome } from './store.js';

export type DraftMemoryProposal = {
  scope: 'project';
  title: string;
  body: string;
  source: 'checkpoint' | 'verification' | 'context';
  createdId?: string;
};

/**
 * Locally scans recent project checkpoints, passing verification commands, and pinned
 * architecture context to draft concise, secret-scrubbed PENDING memory proposals.
 * Zero cloud calls; proposals stay pending until explicitly approved via `memory approve <id>`.
 */
export function generatePendingMemoryProposals(options: {
  projectPath?: string;
  apply?: boolean;
  maxProposals?: number;
  home?: string;
} = {}): {
  schemaVersion: 1;
  applied: boolean;
  draftCount: number;
  proposals: DraftMemoryProposal[];
  requiresHumanApproval: true;
} {
  const projectPath = options.projectPath ?? process.cwd();
  const home = options.home ?? dataHome();
  const maxProposals = Math.max(1, Math.min(10, options.maxProposals ?? 5));

  const existingTitles = new Set(
    listMemories({ scope: 'project', projectPath, includeDisabled: true, home })
      .map(m => m.title.trim().toLowerCase())
  );

  const drafts: DraftMemoryProposal[] = [];
  const pushDraft = (draft: DraftMemoryProposal): void => {
    if (drafts.length >= maxProposals) return;
    const key = draft.title.trim().toLowerCase();
    if (existingTitles.has(key) || drafts.some(d => d.title.trim().toLowerCase() === key)) return;
    drafts.push({
      ...draft,
      title: redactSecretsInText(draft.title).slice(0, 120),
      body: redactSecretsInText(draft.body).slice(0, 500)
    });
  };

  // 1. Verified working commands (e.g. exact test/build command that passed).
  const passedVerifications = listVerifications({ projectPath, limit: 10, home }).filter(v => v.passed);
  const seenChecks = new Set<string>();
  for (const v of passedVerifications) {
    if (seenChecks.has(v.checkName)) continue;
    seenChecks.add(v.checkName);
    pushDraft({
      scope: 'project',
      title: `Verified ${v.checkName} command`,
      body: `Use \`${v.command}\` to run the project's ${v.checkName} check (last verified passing via ${v.harness}).`,
      source: 'verification'
    });
  }

  // 2. Latest checkpoint next-action / architecture note.
  const checkpoints = listCheckpoints({ projectPath, limit: 3, home });
  for (const cp of checkpoints) {
    pushDraft({
      scope: 'project',
      title: `Checkpoint summary (${cp.createdAt.slice(0, 10)})`,
      body: `${cp.summary}. Next action: ${cp.nextAction}.`,
      source: 'checkpoint'
    });
  }

  // 3. Pinned architecture/convention context entries not yet promoted to memory.
  const pinnedCtx = listContext({ scope: 'project', projectPath, home }).filter(c => c.pinned);
  for (const ctx of pinnedCtx) {
    pushDraft({
      scope: 'project',
      title: `${ctx.kind}: ${ctx.title}`,
      body: ctx.body,
      source: 'context'
    });
  }

  if (options.apply) {
    for (const draft of drafts) {
      const id = proposeMemory({
        scope: 'project',
        projectPath,
        title: draft.title,
        body: draft.body,
        provenance: 'companion-digest',
        home
      });
      draft.createdId = id;
    }
  }

  return {
    schemaVersion: 1,
    applied: Boolean(options.apply),
    draftCount: drafts.length,
    proposals: drafts,
    requiresHumanApproval: true
  };
}
