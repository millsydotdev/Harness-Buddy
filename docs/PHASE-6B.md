# Phase 6B — core boundaries and recovery

Historical snapshot of the Phase 6B implementation at its original commit. Current corrections and follow-up evidence are in [Phase 6B.1](PHASE-6B.1.md); this file is retained for history and is not the current status summary.

## Implemented in this change

- Local package manifest, file, total-byte, file-count, entry-count, depth, path-length, traversal-count, and elapsed-time bounds. Reads are descriptor-based and checked for file changes; symlinks and malformed UTF-8 are rejected. Binary assets are hash-bound but withheld from text delivery, and unknown resources fail closed.
- Resolver resource metadata now uses the same effective permission filter as the trusted package loader. Direct resource reads continue to recheck trust, membership, permission, and content hash.
- New package format 2 records hash-bind a normalized executable bit and a deterministic class: instructions, documentation, text reference, template, binary asset, executable, or unknown. Binary and unknown resources stay unavailable through text delivery; executable content also needs separate permission. Legacy packages keep their IDs and hashes and cannot receive executable-resource access because mode was not previously bound.
- MCP runtime mode has an explicit allowlist enforced for tool discovery and direct dispatch. `skill-manager mcp serve --admin` selects the management surface; default harness configuration remains runtime mode.
- Receipt sessions are capped at 32 live sessions, 30 minutes, 128 reads, and 512 calls per session. They merge page coverage as pages arrive, page status output, reject silent eviction, and expose close/expired/no-read/partial/completed states.
- Scan/import reports default to the private data home under `reports/`; `--no-report` disables them and `--report-output <directory>` opts into another destination. JSON remains on stdout.
- Sync requires `SKILL_MANAGER_GITHUB_REPOSITORY`; there is no personal repository fallback.
- Registry writes journal before/after snapshots and recover the authoritative registry plus the derived SQLite index after interruption.

## Not complete

- Import package moves, registry publication, and index rebuild share a recovery journal. Backup restore and portable pull retain rollback/idempotency behavior but do not use the same journal. A crash before journal creation may leave an unregistered staging directory under the private `transactions/` tree.
- The complete failure-injection matrix and abrupt process-kill recovery tests remain. Existing concurrent registry-writer coverage is in-process; separate-process prompt-hook concurrency is covered.
- The clean detached checkout and CI result below were recorded for the original Phase 6B commit; see Phase 6B.1 for current verification.

## Verification

Starting from the 146-test Phase 6A.1 baseline, the branch passes `npm ci`, `npm run build`, and `npm test` with 155/155 tests. `npm audit --audit-level=high` reported zero vulnerabilities. `npm pack --dry-run --json` listed 61 package files; a tarball installed in an isolated temporary prefix and its CLI launched successfully. A detached clean checkout also passed install, all tests, audit, pack checks, and isolated CLI launch. Separate runtime/admin MCP stdio smokes passed, including direct runtime denial of an admin-only tool. `git diff --check` passed. Hosted CI run [47420303857](https://github.com/millsydotdev/Skill-Manager/actions/runs/47420303857) completed successfully with install, tests, audit, and pack steps passing.
