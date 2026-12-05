# Phase 6C.2B.1 — Upstream lifecycle hardening

This change closes several source and update safety gaps. It is not the full 6C.2B.1 acceptance milestone: the remaining items below must stay visible until independently implemented and tested.

## Implemented in this increment

| Area | Behavior | Evidence |
| --- | --- | --- |
| Source writers | Source registry and cache writes share a SQLite `BEGIN IMMEDIATE` lock. Registry writes use a private temp file, `fsync`, atomic rename, and parent-directory sync. SQLite rolls back abandoned lock transactions after process death. | `src/approved_sources.ts`; independent CLI source-add test |
| Source authorization | Each registration has a generation UUID. Relocation preserves source ID and generation while incrementing config revision; revoke removes plans and cache; re-registration receives a new generation. Refresh/search results publish only after source generation and config revision are rechecked under lock. | source mutation and relocation tests |
| Lock ordering | The only nested writer order is source-state lock then package-registry lock. Network scanning and archive acquisition happen before either publication lock is held. | `applyApprovedUpdate`; registry transaction stays journaled |
| Update plans | Plans are private, atomic JSON records, capped at 100 active plans and 2 MiB, and expire after seven days. They bind source generation/config revision, exact candidate hash/version/revision/integrity, package registry revision, current installed relationships, selection, and pin. Plans can be inspected in a fresh CLI process. | `packages update-plan`; restart and apply fixture |
| Publication | Apply reacquires the planned exact candidate, verifies full SHA-256 and planned Git/npm metadata, then rechecks plan/source/registry under the source lock before calling the journaled package writer with an explicit expected registry revision. A crash after package commit is reconciled as applied when the exact package relationship is present. | approved update fixture; package transaction recovery suite |
| npm | `npm-track:<name>` is opt-in and leaves existing `npm:<name>@<version>` semantics unchanged. Catalogue parsing is bounded to 2 MB/10,000 versions, validates package/version identity, HTTPS tarball metadata and SHA-512 integrity strings, and returns deterministic SemVer ordering and mutable dist-tags. Exact archive acquisition verifies SHA-512 and records integrity provenance. | `sources versions`; mocked catalogue parser fixture; archive integrity tests |
| Candidate diff | `packages update-diff --plan-id <id>` reacquires and verifies the exact planned candidate, compares it to an installed version, redacts paths and bounds pages/text. It does not publish or trust the candidate. | `diffPackageCandidate`; further lifecycle-specific tests remain required |
| Reporting and compatibility | Reports retain multiple candidate versions, distinguish scan and index completeness, and do not infer missing upstream when the 1,000-item index cap is exceeded. Legacy `updates <source> --apply` is disabled with an exact-plan migration message. | report and CLI fixtures |

The source-state lock is a SQLite transaction lock, not a lock held across network work. Package publication continues to use the existing journal. A source revocation that wins the source lock blocks an in-flight candidate at its publication boundary; if candidate publication commits first, a later revoke does not uninstall it.

## Still required before calling the milestone complete

- Candidate-diff tests for restart, candidate change, binary resources, classification changes, path privacy, and zero registry/trust/activation mutation.
- Independent-process race tests for relocation versus add, conflicting relocations, revoke versus refresh/apply, and source publication interruption/repeated recovery.
- A transaction fault test that kills a child during the staged update-plan publication path and proves fresh-process recovery.
- Truncation fixtures above 1,000 candidates, explicit cache freshness and acquisition-success fields, and consolidated reports across sources.
- npm catalogue integration fixtures for scoped/unscoped packages, bad URLs/tags/integrity, missing versions, oversized payloads, and exact version install conflicts. Live network is not used in tests.
- Git branch-advance fixture proving exact planned commit retrieval or rejection.
- Complete documentation/acceptance evidence review and hosted PR CI review.

## Validation record

The full test run was started after the implementation changes; its final result and the remaining release checks are recorded in the handover. No live AI service or real private library was used. Source locations remain confined to temporary fixtures for the added source tests.
