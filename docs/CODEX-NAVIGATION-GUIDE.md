# Codex navigation guide

## Ownership map

- `src/skills.ts`: skill package discovery, integrity, import and trust state transitions.
- `src/store.ts`: versioned registry and rebuildable SQLite FTS5 index.
- `src/resolver.ts`: deterministic ranking and bounded dependency selection.
- `src/review.ts`: static assessment and content-hash-bound review groups.
- `src/codex.ts`: official SDK and App Server protocols.
- `src/harness.ts`: harness state, private live-verification records, persistent gateway block and reversible consolidation.
- `src/remote.ts`: canonical private repository, portable manifest and sync.
- `src/archive.ts` and `src/sources.ts`: bounded inert archive extraction and public HTTPS/npm source retrieval.
- `src/evaluation.ts`: local resolver evaluation against owner-labeled JSON cases.
- `src/capabilities.ts`, `src/memory.ts`, and `src/project.ts`: typed capability wiring, scoped memory, and project guidance.
- `src/cli.ts`: CLI entry points and JSON output.

## Review packet

Before pushing, inspect `git diff --check`, run `npm test`, inspect the staged file list, verify the configured GitHub repository is private, and confirm that only approved package paths plus the portable manifest are staged during a library sync. Keep local provenance and machine-specific config out of the repository.
