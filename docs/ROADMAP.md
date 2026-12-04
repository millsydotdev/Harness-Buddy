# Roadmap

This roadmap follows the independent infrastructure boundary in [Project Direction](PROJECT-DIRECTION.md). Feature IDs and evidence live in the [feature matrix](FEATURE-MATRIX.md); the current baseline and technical debt live in [Phase 6A](PHASE-6A.md).

## Phase 6A — Baseline and architecture

- [x] Inspect current repository, dirty tree, installed runtime, branch history, and configured remote.
- [x] Run build/tests, dependency audit, package dry run, runtime validation, index rebuild, and harness diagnostics.
- [x] Record the feature and security audit, architecture boundary, harness contract, and prioritized gaps.
- [ ] Publish reviewed Phase 6A documentation on the existing development branch.

## Phase 6B — Correctness and safe boundaries (P0)

Dependencies: Phase 6A.

- Add per-package and aggregate limits to local scan/import/index paths, not only remote archive extraction.
- Make local import/update and registry/index publication recoverable as one operation; test failure injection at each boundary.
- Bind executable-resource classification to immutable package metadata and revalidate it at use.
- Filter resolver resource metadata by effective permissions and maintain broker-side authorization on every read.
- Move scan/import/review reports to an explicit output path or private data home; never write into an arbitrary current working directory implicitly.
- Add cross-process registry/index concurrency and crash-recovery tests.

Acceptance: malicious path/size/mode and injected failure fixtures are rejected without execution or partial published state; concurrent writers preserve all accepted updates; denied resource paths are neither described as available nor readable.

## Phase 6C — Package identity and dependency lifecycle (P1)

Dependencies: Phase 6B; identity decision in [Target Architecture](TARGET-ARCHITECTURE.md).

- Add publisher/source-qualified identities, explicit versions, immutable version records, lock data, and safe update/pin/rollback operations.
- Support dependency version constraints, conflict explanations, and dependency closure that is bounded by bytes and count rather than a fixed five-item ceiling.
- Add replacement, deprecation/archive, offline export/import, bulk operations, and orphan cleanup after a recoverable transaction design.
- Preserve legacy package IDs and trust bindings through an explicit migration plan.

Acceptance: reproducible install from a lock record, deterministic update plan, rollback to a prior hash, and dependency resolution with conflict and limit tests.

## Phase 6D — Public local interfaces and portability (P1)

Dependencies: Phase 6B; define public contracts before adapters expand.

- Version CLI JSON and shared API error types; add schema/compatibility fixtures.
- Separate core interfaces from Codex SDK/runtime dependencies and verify install/use without Codex installed.
- Define project/profile configuration and preference precedence.
- Add platform CI for supported Linux, macOS, and Windows environments; make paths and executable metadata portable.
- Document package authoring, provenance, licenses, contribution rules, and security reporting.

Acceptance: clean install and core package/search flows work on all declared platforms without a harness or AI credentials; supported adapter contract tests pass against versioned fixtures.

## Phase 6E — Catalogue scale and diagnostics (P2)

Dependencies: Phase 6C and public API stability.

- Benchmark realistic package ingestion, registry reads/writes, search, resolution, memory, disk use, and retrieval latency at target library sizes.
- Add incremental refresh, invalidation, garbage collection, and health diagnostics where benchmark evidence justifies them.
- Expand resolver evaluations with owner-labeled data and report no-match, alternatives, confidence evidence, and override paths.
- Add shell completion and more complete non-interactive progress/report options.

Acceptance: published reproducible benchmark fixtures and explicit latency/memory budgets; no catalogue-sized context growth.

## Deferred / excluded

Inference, mandatory embeddings, an autonomous agent, executing skill scripts, a hosted service, and a GUI remain outside the core. Reconsider only through an explicit product decision and threat/data-flow review.
