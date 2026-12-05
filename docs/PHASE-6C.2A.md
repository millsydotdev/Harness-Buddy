# Phase 6C.2A — Local package lifecycle

Phase 6C.2A implements explicit local version lifecycle management on the registry v4 identity and transaction foundations. It does not acquire upstream updates or implement global versioned dependency solving.

## Capability status

| Capability | Status | Evidence |
| --- | --- | --- |
| Legacy-compatible installations and optional lifecycle overlay | Implemented | `src/lifecycle-state.ts`; registry v4 fixture without overlay |
| Explicit selection and deselection | Implemented | `src/lifecycle.ts`; selection, import, alias, trust, and quarantine fixtures |
| Exact content pin and unpin | Implemented | Lifecycle planner and pin-conflict fixture |
| Bounded immutable package comparison | Implemented | Integrity-checked metadata/file diff, UTF-8 limits, path redaction, MCP admin separation fixture |
| Archive and restore | Implemented | Shared eligibility and selection/pin conflict fixture |
| Relationship uninstall and final content removal | Implemented | Shared-reference, preferred/dependency blocker, and reinstall-without-trust fixtures |
| Selection rollback | Implemented | Previously installed, lower SemVer, trust, integrity, and revocation checks |
| Managed runtime selection enforcement | Implemented | Shared eligibility in store indexes, resolver loads, resources, MCP/Codex receipts, and native publication eligibility |
| Stale plans and concurrent changes | Implemented | Expected registry revision plus recomputed plan digest; trust/selection child-process race fixture |
| Recoverable final-reference uninstall | Implemented | Real child-process termination after original move and registry recovery fixture |
| Bounded package inspection pagination | Implemented | List/version/provenance/status/history paging contract; CLI version/history fixture |

The feature matrix tracks these separately. “Implemented” means the named local path has source and synthetic fixture evidence; it does not mean all harnesses or operating systems were live-tested.

## State and compatibility

The registry remains version 4. `packageLifecycle` is an optional manager-owned extension, separate from immutable bytes and existing trust, resource permission, quarantine, and backup approval fields. Legacy registry v4 records without the extension keep their current eligible runtime behavior until that logical identity is explicitly managed. No migration auto-selects a newest version. Existing v1-v3 normalization remains unchanged.

Pinning requires an existing selection and binds the exact logical/content ID pair. Pins block conflicting lifecycle operations until explicit unpin. Archive retains bytes and trust state but excludes that relationship from runtime. Uninstall removes a relationship; shared content is physically removed only after its final relationship is removed. Final removal deletes its trust policy so reinstall cannot revive prior approval. Lifecycle history retains at most 1,000 events.

Exact-ID operations remain content-addressed. For shared content, an unscoped exact-ID request is eligible if any associated logical relationship permits it. Callers can provide optional `logicalId` to enforce one alias's selection. This keeps existing exact-ID clients compatible while enabling identity-scoped retrieval.

All mutations require an explicit plan ID to apply. Plans expose the expected registry file revision, target, current/proposed state, effects and blockers. Apply recomputes all of these and rejects stale state. Selection, archive, and metadata changes use the existing registry journal; final content removal uses the journaled remove operation. Native copies already placed in harness directories cannot be revoked by changing local selection.

## Validation record

Validation was run from the clean detached checkout at implementation commit `d3a43bdb1dd8744f4ae436ac9cf7f412c1dc90af`:

- `npm ci` completed.
- `npm test`: 192/192 passed.
- `npm audit --audit-level=high`: zero vulnerabilities.
- `npm pack --dry-run --json`: passed; 70 files, including both lifecycle modules and the phase documentation.
- Installed the packed tarball in an isolated prefix; installed CLI help passed.
- Runtime/admin MCP protocol smoke passed; runtime hides `package_diff` and rejects direct calls, admin lists it.
- GitHub Actions CI run [47448693868](https://github.com/millsydotdev/Skill-Manager/actions/runs/47448693868) passed both test jobs. CodeRabbit status completed successfully without new review threads.
- PR #2's three historic review findings were replied to with commit and regression-test references, then resolved.

This file does not treat CLI syntax or type declarations alone as acceptance evidence.

## Deferred scope

Upstream update discovery/acquisition, stable movable source handles, publisher authenticity, dependency version solving, project profiles/lockfiles, general garbage collection, multi-store backup restoration, additional adapters, and GUI remain deferred. See [Package Lifecycle](PACKAGE-LIFECYCLE.md) and [Roadmap](ROADMAP.md).
