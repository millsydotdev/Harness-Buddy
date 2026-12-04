# Phase 6B.1 — transactional integrity and recovery

Current project status: **Phase 6B remains incomplete.** This change strengthens the registry transaction boundary, routes portable pull and capability import through it, distinguishes incomplete discovery, fixes receipt completion/redaction, and prevents backup restore from applying a broad rollback after publication. It does not provide one crash-atomic transaction across backup package files, registry, memory SQLite, and sidecars. The canonical feature ledger is [Feature Matrix](FEATURE-MATRIX.md); [Phase 6B](PHASE-6B.md) is historical.

Implementation commits: transaction and package publication `36aad25`; bounded discovery and receipt correctness `e28d19c`. This report, feature ledger, benchmark harness, and roadmap corrections are committed separately after those changes.

## Evidence and disposition

| ID | Requirement | Evidence | Status and remaining limitation |
|---|---|---|---|
| TX-01 | Journaled registry/package/index publication | `src/store.ts`; `registry journal recovers...`, package rollback/commit fixtures, and `a fresh process completes journal recovery...` in `src/skills.test.ts` | Improved: bounded validated journal, synced temporary files, unique names, and journal retained through index rebuild under SQLite writer lock. Directory sync is best-effort by platform. No exhaustive fault-injection matrix yet. |
| TX-02 | Local import, authored skill, sources, archive/Git installs | `src/skills.ts` routes additions through `writeRegistry` package moves | Covered by common journal after staging. Pre-journal stage can remain after abrupt death; no automatic orphan cleanup because active ownership is not identified. |
| TX-03 | Capability import | `src/capabilities.ts` stages under `transactions/<id>` and publishes through `writeRegistry` | Covered for newly imported capabilities; capability replacement/lifecycle operations are not implemented. |
| TX-04 | Portable repository pull | `src/remote.ts`; existing pull retry fixture plus registry journal tests | Newly registered packages are all staged before one registry publication and never inherit runtime trust. Existing IDs are skipped, including damaged registered content; replacement is deferred. No child-process pull crash matrix. |
| TX-05 | Local backup restore | `src/maintenance.ts`; backup validation/restore fixtures | Partial. Scope includes `library/`, `registry.json`, memory SQLite snapshot, and approved-source/index, exclusion, harness-verification, and feedback sidecars present in the backup. It creates a rollback backup. It does not have a durable multi-store journal. Pre-publication compensation checks the original registry revision; after publication it preserves state and points to the rollback backup instead of overwriting later changes. Abrupt crash can still leave mixed stores. |
| TX-06 | Stale revision and concurrency | existing separate-process registry writer test; optimistic revisions in `writeRegistry` | Registry writers serialize and stale snapshots are rejected. Package update/trust/recovery contention matrix and concurrent reader publication guarantees need broader child-process tests. |
| SCAN-01 | Bounded large-library discovery | `src/skills.ts`, `src/types.ts`, `docs/RESOURCE-LIMITS.md`, 68 MiB regression fixture | Aggregate byte ceiling is 256 MiB (raised from 64 MiB); 60-second and 50,000-entry ceilings remain. Scan returns `complete` and `incompleteReasons`; package-invalid and scan-incomplete are distinct. Bulk source installation/update refuses incomplete inventory. No continuation cursor or cancellation; results above limits remain incomplete. |
| RCPT-01 | Empty session and historical authorization | `src/skill_sessions.ts`, `src/skills.test.ts` | Empty session returns `no-reads` and `allReadsComplete: false`; denied historical resource records omit their paths. Status work remains bounded by 128 reads/session and 20 rows/page. Receipt covers server-side transfer only. |
| COMP-01 | Format 1/2 compatibility | package verification and portable manifest code in `src/skills.ts`/`src/remote.ts` | Format 1 IDs/hash verification remain compatible and executable resources remain denied. Format 2 identities bind classification and normalized mode. No migration or approval transfer is performed. Previewable identity migration remains future work. |
| MCP-01 | Runtime/admin separation | MCP runtime allowlist and direct-dispatch tests in `src/skills.test.ts` | Existing protocol tests remain in force; no new recovery/admin tool was exposed. Full malformed protocol-message matrix is not added in this change. |

## Transaction and recovery guarantees

`registry.json` remains authoritative; `index.sqlite` remains derived. Registry publication records before/after snapshots and validated package moves, checks the expected registry revision under SQLite `BEGIN IMMEDIATE`, and atomically renames synced temporary files. Recovery selects commit/rollback from exact registry bytes, completes package moves idempotently, rebuilds the index under the same writer lock, and only then removes the journal. A journal/index error is surfaced and leaves the journal available for retry. Directory `fsync` is best-effort where supported. These controls target process crashes and do not guarantee survival of power loss, hardware failure, or filesystem corruption.

Portable pull now shares the registry/package transaction for new IDs. Local imports and capability imports use the same writer. Backup restore spans independent state and remains a compensating workflow rather than a single transaction; no full atomicity claim is made. Standalone portable package repair also remains outside registry publication. Staging before journal publication can leave inert, unregistered files; automatic deletion is unsafe until active transaction ownership and stale-stage policy are defined.

## Large-library benchmark

Reproduce with `npm run build && node scripts/benchmark-discovery.mjs`. On Node v22.23.1, Linux x64, the scanner reported:

| Packages | Scan time | Discovered | Invalid | Complete |
|---:|---:|---:|---:|:---|
| 100 | 108 ms | 100 | 0 | yes |
| 1,000 | 687 ms | 1,000 | 0 | yes |
| 2,000 | 1,210 ms | 2,000 | 0 | yes |
| 5,000 stress | 2,790 ms | 5,000 | 0 | yes |

The benchmark includes varied manifest lengths, reference text, 1–5 KiB PNG-classified binary assets, and executable shell examples. Timings cover scanning only, not fixture generation or importing. A separate regression fixture scans 34 packages with 2 MiB resource files (68 MiB aggregate) and asserts completeness. Results are a single local run, not a cross-platform performance guarantee. The 256 MiB aggregate, 50,000-entry, and 60-second ceilings remain single-pass limits, not resumable batches.

## Phase 6C design prerequisites

- Preserve existing hash-derived IDs as legacy identifiers. Add a publisher/source-qualified logical identity that points to immutable version records; never silently remap IDs or trust.
- Store explicit version metadata separately from content hash. Define a deterministic constraint grammar and lockfile containing exact logical identity, version, content hash, and dependency edges.
- Pins resolve to immutable records. Update/replace writes a new record and package tree through the transaction journal; uninstall/archive removes a record only through reversible journaled moves. Rollback selects a prior immutable record and requires its original hash-bound approvals to match.
- Dependency conflicts are reported before mutation; no partial dependency set is published. Offline bundles carry manifests and verified files but no local trust or source paths.
- Project-scoped profiles and preference precedence remain undecided. Owner decisions needed: publisher namespace source, version grammar, lockfile location/schema, profile precedence, backup restore inclusion of each sidecar, and orphan-stage expiry policy.

## Verification record

- Baseline before edits: `npm test` passed 155/155 at `eb422e18d8c21839a5099f1fb10835effb72802e`.
- `npm ci`: passed; 8 packages installed, audit found 0 vulnerabilities.
- `npm run build`: passed.
- `npm test`: passed 159/159, including the existing runtime/admin, concurrent registry writer, and legacy format fixtures, plus fresh-process journal recovery, transactional portable pull fixture, incomplete-scan distinction, 68 MiB catalogue, empty receipt, and historical path-redaction checks.
- `npm audit --audit-level=high`: passed, 0 vulnerabilities.
- `npm pack --dry-run --json`: passed, 62 files. A separate tarball installed in an isolated temporary prefix; its CLI launched and printed usage with `--help`.
- Runtime/admin stdio MCP smoke: passed without an AI model; runtime exposed 11 tools and omitted `skill_create`, admin exposed 21 and included it.
- Discovery benchmark: Node v22.23.1 Linux x64; 100/1,000/2,000/5,000 package scans complete in 108/687/1,210/2,790 ms (single runs; details above).
- Clean detached checkout at the implementation commit: passed `npm ci`, build, 159/159 tests, audit, 62-file pack dry run, isolated package install, and CLI `--help` launch.
- `git diff --check`: passed before commits.
- Pushed to `https://github.com/millsydotdev/Skill-Manager/tree/codex/phase-6-universal-harnesses`; remote SHA matched `8e9ad353800509991a48fbd6a71d1677e06e3a35`.
- Hosted CI [run 47424964095](https://github.com/millsydotdev/Skill-Manager/actions/runs/47424964095) completed successfully: install, tests, audit, and pack passed.

Skills workflow: no trusted task-specific skill matched; Skill-Manager `project_status` and session-start methods were unavailable in the configured tools.
