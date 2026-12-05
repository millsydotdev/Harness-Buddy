# Phase 6C.2B.1 — Upstream lifecycle hardening

This historical increment closed several source and update safety gaps. The follow-on acceptance evidence and remaining blockers are tracked in [Phase 6C.2B.2](PHASE-6C.2B.2.md).

## Implemented in this increment

| Area | Behavior | Evidence |
| --- | --- | --- |
| Source writers | Source registry and cache writes share a SQLite `BEGIN IMMEDIATE` lock. Registry writes use a private temp file, `fsync`, atomic rename, and parent-directory sync. SQLite rolls back abandoned lock transactions after process death. | `src/approved_sources.ts`; independent CLI source-add test |
| Source authorization | Each registration has a generation UUID. Relocation preserves source ID and generation while incrementing config revision; revoke removes plans and cache; re-registration receives a new generation. Refresh/search results publish only after source generation and config revision are rechecked under lock. | source mutation and relocation tests |
| Lock ordering | The only nested writer order is source-state lock then package-registry lock. Network scanning and archive acquisition happen before either publication lock is held. | `applyApprovedUpdate`; registry transaction stays journaled |
| Update plans | Plans are private, atomic JSON records, capped at 100 active plans and 2 MiB, and expire after seven days. They bind source generation/config revision, exact candidate hash/version/revision/integrity, package registry revision, current installed relationships, selection, and pin. Plans can be inspected in a fresh CLI process. | `packages update-plan`; restart and apply fixture |
| Publication | Apply reacquires the planned exact candidate, verifies full SHA-256 and planned Git/npm metadata, then rechecks plan/source/registry under the source lock before calling the journaled package writer with an explicit expected registry revision. A process kill after package commit is recovered only when immutable provenance carries that exact plan ID. | `restart reconciles a package commit interrupted before its update plan records applied`; package transaction recovery suite |
| npm | `npm-track:<name>` is opt-in and leaves existing `npm:<name>@<version>` semantics unchanged. Catalogue parsing is bounded to 2 MB/10,000 versions, validates package/version identity, HTTPS tarball metadata and SHA-512 integrity strings, and returns deterministic SemVer ordering and mutable dist-tags. Exact-version metadata must echo the requested package name and version before archive metadata is accepted. | mocked catalogue, exact acquisition, and durable plan tests; archive integrity tests |
| Candidate diff | `packages update-diff --plan-id <id>` reacquires and verifies the exact planned candidate, compares it to an installed version, redacts paths and bounds pages/text. It does not publish or trust the candidate. | `diffPackageCandidate`; further lifecycle-specific tests remain required |
| Reporting and compatibility | Reports retain multiple candidate versions, distinguish scan and index completeness, and do not infer missing upstream when the 1,000-item index cap is exceeded. CLI supports bounded `packages outdated --all`; page truncation and index truncation are separate. Legacy `updates <source> --apply` is disabled with an exact-plan migration message. | 999/1,000/1,001/1,200 candidate fixtures; all-source report fixture; CLI tests |

The source-state lock is a SQLite transaction lock, not a lock held across network work. Package publication continues to use the existing journal. A source revocation that wins the source lock blocks an in-flight candidate at its publication boundary; if candidate publication commits first, a later revoke does not uninstall it.

## Follow-on acceptance coverage and remaining blockers

- Candidate-diff tests for restart, candidate change, binary resources, classification changes, path privacy, and zero registry/trust/activation mutation.
- Phase 6C.2B.2 covers five repeated rounds of independent and same-location concurrent additions, competing relocations, relocation versus destination registration, and the required focused crash/recovery matrix. Broader OS-specific filesystem failure combinations remain future validation.
- Plan expiration, storage-limit boundary, corruption, and every staging interruption need expanded process-level fixtures.
- npm malformed URL, redirect, size-limit, and same-version conflict permutations need broader isolated tests. Live network is not used in tests.
- Source candidate diff still needs dedicated binary/executable-classification/resource-change fixtures.
- Live harness and multi-OS workflows remain future product-quality gates.

## Validation record

Final validation and hosted CI evidence are recorded in [Phase 6C.2B.2](PHASE-6C.2B.2.md). Synthetic tests do not establish live harness or user-workflow compatibility. No live AI service or real private library was used; added source locations are temporary fixtures.
