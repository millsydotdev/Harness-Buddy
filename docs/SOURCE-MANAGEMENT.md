# Source management

Approved acquisition sources live in the private `approved-sources.json` registry. They are separate from runtime trust: adding or relocating a source never trusts its packages, grants resource permissions, or approves backup/sync.

## Identity and compatibility

Registry v3 records a manager-owned source ID, registration generation, display label, source type, current private location, stable canonical package namespace, and configuration revision. Existing v1/v2 source IDs are retained and receive deterministic generations when read; the next source mutation writes v3. Local directory namespaces preserve the existing `local:<sha256-of-resolved-path>` form. Existing source records and installed package records are not rewritten. Local archives keep their existing content-hash namespace. Remote source namespace behavior remains compatible with existing canonical URL/npm identities.

Source IDs are derived from the original normalized registration and remain fixed through relocation. Labels are human-readable metadata, not identity. Source paths stay in the private registry and the CLI source list is path-free. Runtime MCP does not expose source registration or locations.

## Commands

```sh
skill-manager sources list
skill-manager sources add <local-directory|local-archive|npm-spec|public-https-source>
skill-manager sources show <source-id>
skill-manager sources relocate <source-id> <new-location> --dry-run
skill-manager sources relocate <source-id> <new-location> --apply --plan-id <plan-id>
skill-manager sources refresh <source-id>
skill-manager packages outdated --all [--offset N --limit N]
skill-manager sources versions <source-id> [--include-prerelease]
skill-manager sources revoke <source-id>
```

The existing `approve` command remains an alias for `add`. Source registration is capped at 20. Local directory and archive locations must exist and cannot themselves be symlinks; local archives are limited to 25 MB. Remote Git sources remain public GitHub/GitLab HTTPS. Existing `npm:<name>@<version>` registrations remain exact; users opt into catalogue discovery with `npm-track:<name>`. Catalogue results are metadata only, dist-tags are mutable, and exact acquisition is SHA-512 verified. No publisher identity is asserted.

Relocation is limited to local sources of the same type. Preview scans and validates the destination, reports bounded package names and hashes, rejects duplicate registrations/incomplete scans, and binds the plan to the source ID, source configuration revision, original and proposed locations, and scanned content. Apply rescans and rejects changed destinations, retains source ID and canonical package namespace, increments the config revision, and clears cached discovery data. It does not alter installed records, selection, pins, or hash-bound trust. New content remains untrusted. A relocated source that cannot be read reports an acquisition failure; installed content is not removed.

Revocation blocks future source lookup/install and removes that source's cached candidates. Installed packages, provenance observations, selection, pins, and trust remain unchanged. Source mutations, cache publication, and plan invalidation share a SQLite `BEGIN IMMEDIATE` lock; registration generations prevent revoke/re-register ABA. Refresh and search acquire outside the lock, then recheck generation and config revision before publishing. Source-state lock precedes the package registry lock; network operations never hold either publication lock. A plan tied to a revoked source cannot be applied. Relocating or re-registering a source does not transfer approvals to different hashes.

Source JSON/index updates use private temporary files, `fsync`, atomic rename, and parent-directory sync. Cache data is derived and generation/config-bound; it cannot authorize acquisition. Refresh attempts carry their start timestamp; an older completed scan cannot replace a newer accepted cache entry. The lock is recoverable after abrupt process exit because SQLite rolls back an abandoned transaction. Child-process tests cover five repeated rounds of independent and duplicate-location registrations, competing relocations, relocation versus destination registration, revoke-versus-install/apply/refresh publication, older refresh ordering, and selected registry/relocation/revocation/cache interruption boundaries. These focused acceptance tests pass; broader OS-specific filesystem failure combinations remain future validation. See [Phase 6C.2B.2](PHASE-6C.2B.2.md).

## Refresh cache

Refresh is user-initiated. The private metadata index retains at most 1,000 candidates per source and expires after 15 minutes for source search. Explicit refresh reports attempted/successful/failed times, source config revision, completeness, count, and whether retained candidates are stale. A failed or incomplete refresh is not evidence that no update exists. Per-source update reports distinguish scan completeness, index completeness, index-cap truncation, and page truncation. `packages outdated --all` pages over the bounded set of at most 20 approved sources and returns an explicit outcome for every source in that page. Tracked npm sources are labelled `catalogue-only`; they require an exact version choice before planning. Cached metadata is never proof that upstream bytes remain available and never grants trust.

`skill-manager discover <skill-name|content-id> [--query <text>]` and the read-only MCP `skill_discover` tool first verify the exact requirement against the trusted local registry. A verified local match returns immediately without scanning sources. Otherwise discovery refreshes only the already-approved sources, searches them for candidates, and returns exact hashes, source labels/types, validation findings, and any declared version/integrity metadata. Undeclared publisher, license, compatibility, dependency, and conflict data is explicitly marked unknown; a source scan is not a security or compatibility approval. Stale candidates from failed or incomplete sources are withheld. Discovery never imports, trusts, selects, or activates content. `sources install` or `source_install` is a separate explicit import action; imported bytes remain runtime-untrusted and exact-hash approval remains separate.

The current source scanner and transport enforce package/archive bounds. Pagination beyond the 1,000-candidate index cap, resumable scans, and background refresh are not implemented.
