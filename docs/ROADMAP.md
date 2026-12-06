# Roadmap

The canonical implementation ledger is the [Feature Matrix](FEATURE-MATRIX.md); current usability evidence is in [Phase 6UX.1.1](PHASE-6UX.1.1.md) and operational work is tracked in [Phase 6UX.2](PHASE-6UX.2.md), with broader product work in [Phase 6C.2B](PHASE-6C.2B.md). Earlier phase reports are historical.

Phase 6N.1 establishes native-first guidance and initial catalogue publication. Phase 6N.2A separates catalogue solver limits, adds saved review plans, makes direct owned-file cleanup independent of transaction history, and records typed managed delivery ranges. Same-name replacement transactions, recovery across multiple filesystem destinations, task-level activity summaries and approved-policy enforcement remain open. Phase 6N.2 owns protected-operation enforcement and real native activation observability. Phase 6N.4 owns ranking changes and benchmark optimization.

## Product priorities

1. Complete upstream lifecycle verification and its release gate.
2. Deterministic dependency and compatibility resolution.
3. Independent core distribution and optional harness adapters.
4. Complete Phase 6UX.2 current-head review and authorized owner-runtime acceptance before expanding harness scope.
5. Universal harness compatibility.
6. Discovery and large-library performance.
7. Profiles, lockfiles, portability, and recovery.
8. Authoring and source ecosystem.
9. Practical product validation and release acceptance.

Acceptance dimensions, evidence classes, proposed performance targets, and release blockers are defined in [Product Quality](PRODUCT-QUALITY.md).

## Phase 6B — Integrity, bounds, and recovery (P0)

Dependencies: reconciled 6A.1 baseline.

- Bound local package scan, import, read, and index work by file count, per-file bytes, total bytes, and elapsed work; bound Git source operations.
- Bind executable-resource classification to immutable package metadata and exact-hash approvals.
- Filter resolver resource metadata through effective permissions while retaining direct broker authorization.
- Keep add, replace, remove, portable pull, and portable repair on the documented journal; deliver a durable multi-store backup restore before re-enabling in-place restore.
- Send reports only to explicit paths or private data-home locations; remove implicit writes into arbitrary working directories.
- Add fault injection, adversarial symlink/mode, and cross-process/crash recovery tests.
- Add a structurally read-only runtime MCP profile separated from administration.

Acceptance: adversarial and injected-failure fixtures prove no package content executes, no denied resource is disclosed/read, no unbounded input is accepted, and every interrupted update is either rolled back or recoverable without losing approved state.

## Phase 6C.1 — Package identities and provenance (complete implementation; validation in report)

Dependencies: Phase 6B transaction and recovery foundation.

- Additive source-qualified logical identities, immutable SemVer/unversioned records, structured provenance, registry v4 compatibility, and bounded read-only CLI inspection are implemented. See [Phase 6C.1](PHASE-6C.1.md).

## Phase 6C.2A — Local package lifecycle (implemented; validation in report)

Dependencies: Phase 6C.1 identity and version model.

- Explicitly select and pin installed immutable content; archive, compare, uninstall, and roll back with stale-plan checks.
- Enforce lifecycle selection through managed search, resolver, exact loads, resource delivery, and native publication eligibility.
- Keep shared content until its final package relationship is removed; journal final removal and clear trust on removal.
- Keep legacy registry v4 content eligible until its logical identity enters explicit selection mode.

See [Phase 6C.2A](PHASE-6C.2A.md) and [Package Lifecycle](PACKAGE-LIFECYCLE.md). This phase does not implement upstream updates or dependency version solving.

## Phase 6C.2B — Source management and upstream updates (accepted)

Dependencies: Phase 6C.1 identity model and Phase 6C.2A transaction/lifecycle foundation.

- Preserve approved-source IDs through deterministic v1-to-v2 compatibility; add manager-owned source type, label, config revision, and stable canonical namespace.
- Preview and apply local source relocation while preserving the source handle and package namespace; clear cached discovery metadata.
- Refresh bounded source metadata and report failed/incomplete/stale discovery separately.
- Bind one-candidate update plans to exact content, source configuration, and registry state; install without selection, pin, or trust transfer.
- Allow an explicit stable identity for subsequent authored package revisions.

See [Phase 6C.2B](PHASE-6C.2B.md), [Source Management](SOURCE-MANAGEMENT.md), [Package Updates](PACKAGE-UPDATES.md), and [Phase 6C.2B.2 evidence](PHASE-6C.2B.2.md). Required upstream lifecycle acceptance passed with synthetic, mocked, protocol, and hosted-CI evidence. Publisher authentication, cross-platform runs, and live harness workflows remain product-quality work; they are not implied by this phase gate.

## Phase 6C.3 — Deterministic dependency locks

- Parse legacy names and exact IDs plus structured logical-package/content selectors and SemVer ranges.
- Produce deterministic, hash-bound plans from installed runtime-eligible packages, with backtracking and explicit missing, ambiguous, incompatible, conflict, cycle, unavailable, integrity, and incomplete outcomes.
- Use the same solver in explicit planning and normal runtime resolution, with independent closure, graph, package/resource byte, instruction-token, and solver-work limits.

See [Phase 6C.3](PHASE-6C.3.md), [Phase 6C.3.1 acceptance](PHASE-6C.3.1.md), and [Dependency Resolution](DEPENDENCY-RESOLUTION.md). Persistent locks, profiles, capability dependency syntax, and remote acquisition remain deferred.

## Remaining Phase 6C.2 work

- Extend platform-specific crash coverage as supported operating systems are declared, and make a product decision on publisher authenticity.
- Add safe offline bundles and orphan cleanup after transaction semantics are established.
- Add project/profile-scoped preferences, alternative candidates, structured no-match evidence, categories/tags, and metadata-quality checks.

Acceptance: deterministic plans resolve complete closures only from locally installed runtime-eligible candidates and preserve current trust, permission, integrity, and lifecycle checks at delivery.

## Phase 6D — Stable interfaces and portability (P1)

Phase 6D.1 implementation adds an independent core entry point, optional lazy Codex SDK integration, compatibility diagnostics, portable executable discovery, and a required OS/Node CI matrix. See [Phase 6D.1 evidence](PHASE-6D.1.md); certification remains gated on every hosted matrix job.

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

## Phase 6UX.1 — Installation, onboarding, and everyday usability

**Focused implementation is complete; see [Phase 6UX.1.1](PHASE-6UX.1.1.md) for test and publication evidence.** The installed owner's old CLI/schema mismatch is diagnosed, but the real CLI and Codex MCP configuration remain unchanged pending separate authorization. Shell completion and broader usability research remain deferred.

## Phase 6UX.2 — Review closure and operational acceptance

CLI review findings have targeted regressions and replies; the latest findings cover nested review evidence, pagination, unreadable-registry counts, terminal-control escaping, and complete diagnostic recovery guidance. Current-head review, isolated package rehearsal, hosted CI status, and real owner-runtime operation are tracked separately in [Phase 6UX.2](PHASE-6UX.2.md). No real backup or configuration change is authorized. Keep Phase 6D.2 deferred until the operational outcome is documented.

## Decisions requiring an explicit product choice

- What independent publisher-authentication model (if any) is required.
- Project/profile configuration format and preference precedence.
- Whether to publish a library SDK and its compatibility window.
- Local backup retention and portable bundle format.
- Supported operating systems and Node versions.

Inference, mandatory embeddings, an autonomous agent, script execution, hosted service, and GUI remain outside the current core. Phase 6B.2 completes journaled package mutation and process-kill recovery coverage. Backup restore remains disabled, suspected orphan stages are diagnostic-only, and resumable scanning remains incomplete. See [Phase 6B.2 status and evidence](PHASE-6B.2.md).

Phase 6C.2B.1 hardened approved-source writers, persisted exact-candidate update plans, added npm catalogue discovery and staged candidate diffs, and disabled bulk legacy update apply. Phase 6C.2B.2 completed the required focused acceptance gate; the synthetic evidence and future product-quality limits are listed in [its evidence record](PHASE-6C.2B.2.md).

## Phase 6D.2A — Full integration audit and shared-runtime correctness (P0)

The retrieval foundation is implemented in [Phase 6D.2A.2](PHASE-6D.2A.2.md): exact logical candidate identity, shared MCP/Codex/CLI retrieval operations, dependency-plan continuations, paged receipt status, scoped CLI reads, typed delivery records, stable retrieval errors, and bounded session metadata. The phase gate remains open until that evidence record confirms every criterion, including an independently packed cross-transport workflow, supported Node validation, and current-head hosted checks. Phase 6D.2A.1 remains the historical baseline; broader protocol/workspace/repair acceptance continues in 6D.2A.3.
