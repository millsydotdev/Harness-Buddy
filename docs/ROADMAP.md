# Roadmap

The canonical implementation ledger is the [Feature Matrix](FEATURE-MATRIX.md); current evidence and audit findings are in [Phase 6A.1](PHASE-6A.1.md). [Phase 6A](PHASE-6A.md) is the historical initial assessment. The current published baseline is Phase 6A.1. Phase 6B implementation has not started.

## Phase 6B — Integrity, bounds, and recovery (P0)

Dependencies: reconciled 6A.1 baseline.

- Bound local package scan, import, read, and index work by file count, per-file bytes, total bytes, and elapsed work; bound Git source operations.
- Bind executable-resource classification to immutable package metadata and exact-hash approvals.
- Filter resolver resource metadata through effective permissions while retaining direct broker authorization.
- Make package file, registry, and index publication recoverable as a documented transaction.
- Send reports only to explicit paths or private data-home locations; remove implicit writes into arbitrary working directories.
- Add fault injection, adversarial symlink/mode, and cross-process/crash recovery tests.
- Add a structurally read-only runtime MCP profile separated from administration.

Acceptance: adversarial and injected-failure fixtures prove no package content executes, no denied resource is disclosed/read, no unbounded input is accepted, and every interrupted update is either rolled back or recoverable without losing approved state.

## Phase 6C — Package lifecycle and catalogue semantics (P1)

Dependencies: Phase 6B transaction and identity design.

- Define publisher-qualified immutable package identities and version records without breaking existing IDs.
- Add lock data, dependency constraints, conflict reports, and closure limits based on bytes/count with explicit incomplete outcomes.
- Complete pin/update/replace/archive/remove/rollback lifecycle operations, preserving approval separation.
- Add safe offline bundles and orphan cleanup after transaction semantics are established.
- Add project/profile-scoped preferences and explicit precedence.
- Add alternative candidates, structured no-match evidence, categories/tags, and metadata-quality checks.

Acceptance: a clean environment reproduces an exact lock; deterministic update/rollback and dependency-conflict tests preserve trust bindings and unrelated packages.

## Phase 6D — Stable interfaces and portability (P1)

Dependencies: define public contracts before increasing adapter scope.

- Version CLI JSON, MCP results/errors, and any supported public library API.
- Separate optional Codex SDK integration from core/MCP runtime installation.
- Document adapter capability negotiation, supported versions, cancellation, error, and fallback contracts.
- Add supported Linux, macOS, and Windows CI after declaring the OS/Node support matrix.
- Confirm license, disclosure path, contribution expectations, and reproducible release provenance.

Acceptance: core install/use works without a harness or AI credentials; every declared platform passes clean install, tests, pack, and isolated CLI/protocol checks.

## Phase 6E — Scale, quality, and ergonomics (P2)

Dependencies: transaction safety and stable public contracts.

- Benchmark package ingestion, registry read/write, search, resolution, full integrity checks, memory, disk, and retrieval latency at stated catalogue sizes.
- Use benchmark results to decide incremental indexing, cache, or recovery improvements.
- Expand owner-labeled evaluation cases for relevant selection, alternatives, misses, and false positives without copying private package contents into the repository.
- Add shell completion, consistent progress, bulk management, and recovery diagnostics.
- Improve package author lint/format/reference checks and lifecycle reporting.

Acceptance: reproducible benchmarks and documented resource budgets guide changes; diagnostics and automation have stable machine-readable results.

## Decisions requiring an explicit product choice

- Publisher and version identity model; registry schema migration policy.
- Project/profile configuration format and preference precedence.
- Whether to publish a library SDK and its compatibility window.
- Local backup retention and portable bundle format.
- Supported operating systems and Node versions.

Inference, mandatory embeddings, an autonomous agent, script execution, hosted service, and GUI remain outside the current core. No Phase 6B work is included in the Phase 6A.1 reconciliation.
# Phase 6B status

The partial implementation ledger is [Phase 6B](PHASE-6B.md). Remaining P0 work includes unifying backup restore and portable pull with the import registry journal, cleaning pre-journal staging after a crash, and completing the interruption/failure-injection matrix. Local clean-checkout, isolated package, audit, pack, and protocol-smoke checks pass; close the phase only after hosted CI succeeds and the transaction gaps are addressed.
