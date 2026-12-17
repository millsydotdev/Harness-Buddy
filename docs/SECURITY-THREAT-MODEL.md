# Security threat model

Phase 6D.1 adds a read-only compatibility probe that reads only bounded registry/source JSON headers and journal presence; it never invokes migration or recovery. Unknown schema versions fail closed. The production core dependency set excludes the optional Codex SDK, and missing SDK behavior is confined to explicit adapter operations. Phase 6N.2A adds bounded destination snapshots, stale reviewed-plan rejection, exact-current-file cleanup and typed delivery ranges. Same-name replacement is detected but rejected pending a slot-level recoverable transaction; multi-destination apply is sequential. See [Phase 6N.2A](PHASE-6N.2A.md); this does not replace security review or platform-specific filesystem testing.

This threat model was reconciled against the committed Phase 6A.1 implementation on 4 December 2026. It records code-level controls and known gaps, not a security certification or a managed external code scan.

## Native publication boundary

Native copies are independent files in harness discovery roots. Publication verifies trust and each resource permission at copy time, refuses foreign or modified files, and excludes executable resources unless separately permitted. Revoking a permission or package cannot erase a previously delivered external copy. Reconciliation must report this limit and must never silently delete native files. The manager does not execute imported package files.

## Scope and trust boundaries

Harness Buddy is local-first package infrastructure. The primary assets are the private package library, registry and trust policy, project/harness configuration, credentials used for source access, and the integrity of data returned to consuming harnesses.

| Boundary | Untrusted input or actor | Protected asset | Existing control | Remaining risk |
| --- | --- | --- | --- | --- |
| Source to scanner | Malicious local package, Git repository, npm package, archive | Local filesystem and user time/memory | Inert reads, secret checks, public HTTPS filter, bounded archive extraction, npm SHA-512 check | Local file count/bytes and Git clone work lack complete limits |
| Scanner to private library | Path tricks, symlink changes, oversized files | Package files, provenance, registry | Real-path containment and content hashes | TOCTOU and partial package/registry/index publication |
| Registry to resolver | Tampered registry, stale index, malicious metadata | Trust decisions and instruction delivery | Schema checks, hash bindings, FTS index, revision checks | Registry parse cost; crash recovery and audit trail need work |
| Resolver to harness | Prompt-injection instructions, hidden resource names, stale permissions, partial pages | Harness context and policy | Exact-hash trust, lifecycle selection/archive checks, bounded result count/budget, direct resource checks, checksum/page metadata, in-memory transfer receipt; denied historical receipt paths are redacted | Fixed five-item closure cap remains; receipt is bounded transfer coverage only |
| Harness adapter to user config | Adapter bug or malformed configuration | Native harness configuration and skills | Dry-run/reversible transactions and path checks in supported flows | Platform and client-version coverage is incomplete |
| Local library to GitHub backup | Wrong repository, public destination, modified package | Private skill content and provenance | Canonical repository/private visibility check, exact hashes, allowlisted staged files | Default repo belongs to project owner; sync targets need explicit user ownership |
| Runtime tool surface | Client can invoke administrative MCP tools | Trust and configuration state | Runtime tool allowlist is separate from admin; package diff is admin-only; lifecycle writes require CLI preview and exact plan ID | Same-user filesystem access and stale native copies remain outside managed routing |

## Adversaries and failure modes

- Malicious or compromised skill author embeds instructions that manipulate a harness or request privileged tools.
- Malformed archives or local trees attempt traversal, symlink escape, decompression/resource exhaustion, or parser abuse.
- A package changes after review or a resource permission decision is made.
- Concurrent processes or crashes interrupt registry, package, or index updates.
- A harness client misunderstands a tool result, treats metadata as permission, or consumes a partial paged transfer.
- A client treats a transfer receipt as proof of comprehension, compliance, or authorization. The receipt records character coverage only and is lost when the server process exits.
- A client treats the stable project ID as anonymized. It is an unkeyed, truncated hash of the canonical absolute path and may be guessed for common paths.
- A sync configuration points at the wrong private repository or a repository changes after verification.
- A benign bug exposes private provenance, writes reports into the caller's current directory, or returns inaccessible resource names.

## Security invariants

1. Imported package files are data and are never executed by scan, review, resolve, sync, or validation.
2. New or changed package hashes have no inherited runtime, resource, activation, or sync approval.
3. Logical package IDs, declared versions, publisher claims, and transported provenance are descriptive metadata; they do not establish authenticity or grant permissions. Trust remains bound to the immutable content hash.
4. Every instruction/resource response is checked against current exact-hash, permission, quarantine, and applicable lifecycle policy; resource path listing is never authorization.
5. Source paths, credentials, and machine-specific provenance remain outside portable manifests and generated repo documentation.
6. External writes require explicit user intent and the configured destination is verified before staging or pushing.
7. Administrative tools cannot silently grant trust or execute package content.

## Current controls

Archive extraction rejects unsafe paths and links and caps entry and expanded sizes (`src/archive.ts`). Remote sources require public HTTPS addresses, limit redirects and download size, and npm tarballs are SHA-512 checked (`src/sources.ts`). Registry writes use a SQLite write lock, revision comparison, a unique temporary file, and atomic rename (`src/store.ts`). Lifecycle mutations preview an exact registry revision and operation digest, then revalidate through the same journal; final uninstall is a journaled remove. Package reads verify registered files and hashes (`src/skills.ts`). Runtime trust, supporting-resource, executable-resource, lifecycle selection, and private backup permissions are distinct (`src/types.ts`, `src/store.ts`). Remote sync verifies repository identity/private visibility and stages allowlisted approved hash-verified files (`src/remote.ts`). New agent/subagent capability imports and wiring are disabled; legacy records remain recognizable. MCP and Codex routes allow receipt-free reads through shared retrieval checks. Typed delivery ranges are persisted for managed reads; receipts remain optional diagnostics and do not create authorization. See [Phase 6N.2A](PHASE-6N.2A.md) for packed fixtures and remaining limits.

## Gaps ranked for follow-up

### P0

- Add registry/index input-size ceilings and complete the interruption/failure-injection matrix.
- Keep multi-store backup restore disabled until it has durable recovery; diagnose pre-journal staging without deleting it based only on age.
- Expand adversarial TOCTOU coverage; same-user filesystem races remain bounded by host OS semantics.
- Measure Git disk enforcement headroom; its 100 ms quota polling can overshoot briefly.

### P1

- Add a privacy-safe audit log for trust, quarantine, permission, source, and sync changes.
- Add adversarial TOCTOU, cross-process, crash, and platform-specific path/mode tests.
- Make canonical backup repository ownership explicit before a user's first sync.
- Add resource/time limits and bounded source refresh behavior for Git operations.
- A native copy already published into a harness directory is not removed by selection/archive changes; a same-user process can also read the local library outside managed interfaces.
- Reduce transfer receipt claims to observable coverage; do not use receipts for authorization or compliance decisions.

## Verification plan

Use temporary directories and generated fixtures only. Never execute imported scripts or inspect private package bodies for the repository report. Inject failures at file copy, registry publication, index update, backup creation, and restore. Test symlink swaps, file-mode changes, duplicate IDs, malformed manifests, large trees, redirect/DNS rebinding cases, and concurrent writers. Each denial test should prove both that the content is unavailable and that no approval state changed.

This document is an engineering threat model, not a certification. Static findings and passing tests do not prove the absence of vulnerabilities.
## Phase 6B boundary updates

Local package ingestion applies the ceilings in [Resource Limits](RESOURCE-LIMITS.md). Symlinks and malformed text are rejected; binary assets are hash-bound but withheld from text delivery, and unknown types fail closed. Resource metadata follows effective permissions, while direct reads reauthorize and verify content. MCP runtime discovery and dispatch use an allowlist; administration requires explicit `--admin`. Receipt sessions are bounded and in-memory. Add, replace, and remove package changes, portable pull, and standalone portable repair use the journaled registry transaction with real process-termination tests. Backup restore remains disabled because package files, registry, memory SQLite, and sidecars do not share a durable transaction. Filesystem TOCTOU guarantees remain limited by Node and host OS APIs. New package format 2 binds executable classification; legacy identity is preserved.

## Phase 6C.2B source boundary

Approved-source paths and cache state remain in the private manager home. Source cache entries are untrusted discovery metadata, not proof of current upstream bytes. Relocation plans bind source configuration and preserve the stored namespace; durable update plans bind an exact candidate hash, source generation/config revision, immutable acquisition metadata, and package registry revision. Apply reacquires the candidate through the bounded scanner and rechecks authorization at the journaled package publication boundary. Package provenance binds the exact update-plan ID so restart recovery cannot infer application from matching bytes installed by another operation. New hashes do not inherit trust or permission. Source registry/cache/plan publication is serialized with a SQLite transaction lock and atomic fsynced JSON replacement; generation-bound and attempt-ordered cache results are revalidated before publication. The nested writer order is source lock then package registry lock, and source acquisition occurs outside both locks. Process barriers cover source registration/relocation/revocation publication, duplicate and independent registration, revoke-versus-install/apply, refresh ordering, and update-plan recovery. Selected synthetic boundaries pass; broader filesystem and cross-platform failure combinations remain future product-quality validation. See [Phase 6C.2B.2 evidence](PHASE-6C.2B.2.md).

## Phase 6D.2A boundary updates

Phase 6D.2A.1 adds resource-level CLI authorization and hash-bound cleanup of prior manager-owned native files. Cleanup refuses modified files and unmanaged collisions; it is not a defense against hostile same-user processes and cannot revoke copies made outside the recorded target. Harness setup now pins managed MCP and hook launch commands to the active CLI entry point and Node executable and rejects foreign same-name records. The harness status/repair surface and arbitrary legacy client formats have not yet been reconciled to that descriptor. See [resource authorization](RESOURCE-AUTHORIZATION-CONTRACT.md) and [runtime launch](RUNTIME-LAUNCH-CONTRACT.md).

Native skill publication now copies only `SKILL.md` plus supporting files allowed by current exact-hash permission, and linkage checks compare against that authorized set. MCP arguments are checked against the advertised schema subset before handler dispatch. Runtime/admin availability is exposed in `product_status`; this report is descriptive and grants no access. A native copy remains an independent filesystem copy and cannot be revoked after a harness or user moves it. See the [integration audit](FULL-INTEGRATION-AUDIT.md).
