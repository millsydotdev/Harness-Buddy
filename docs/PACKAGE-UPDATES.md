# Package updates

Update discovery reuses the approved source scanner and immutable package identities. Run `sources refresh <source-id>` to refresh cached metadata, then `packages outdated --source <source-id> [--offset N --limit N]` for a bounded report or `sources search <query>` to find exact candidate content IDs. Reports include logical package IDs, installed/selected/pinned content, candidate hash/version/revision when known, verification level, and statuses such as up-to-date, new version available, changed unversioned content, installed but not selected, pinned, conflicting declared version, new package, invalid source content, missing upstream, incomplete discovery, or source unavailable. Missing-upstream appears only after a complete scan and never removes installed content.

## Exact candidate plan

```sh
skill-manager packages update <logical-id> --source <source-id> --candidate <content-id> --dry-run
skill-manager packages update <logical-id> --source <source-id> --candidate <content-id> --apply --plan-id <plan-id>
skill-manager packages diff <old-content-id> <new-content-id>
```

The preview requires a complete source scan and records the exact candidate hash, logical package ID, source ID/config revision, current package registry revision, installed content IDs, and current selection/pin. Apply recomputes the preview and rejects a changed candidate, source configuration, registry state, or revoked source; it then rescans and imports only the exact content ID. Import is journaled by the existing package publication transaction. It does not select or pin the new version and does not transfer runtime trust, resource permissions, quarantine state, or backup approval. Existing selection, pin, and trust records remain bound to their prior content hashes.

`packages diff` compares installed content IDs using the bounded, path-redacted package diff. It does not fetch or execute package files. Source candidate hashes and cache entries are discovery hints; the apply path reacquires and verifies the exact candidate.

The legacy `updates <source>` report/apply command remains available for compatibility. Its apply behavior can import all changed same-name candidates from a complete scan; prefer the per-candidate `packages update` plan for controlled updates.

## Source-type coverage and limits

Local directory and archive discovery reports unversioned content hashes. Git sources resolve through the existing Git scanner, which records the acquired commit for installed packages; mutable references are rechecked by candidate hash at apply. npm acquisition supports an exact declared version and verifies npm SHA-512 archive integrity. This release does not enumerate npm's full version catalog or provide npm stable/prerelease update selection. Archive bytes are hashed and extracted within existing limits; publisher authenticity is not established. Ambiguous lineage, package-version conflicts, and incomplete scans must be resolved explicitly; absent upstream content never removes an installed version.

There is no dependency solver, lockfile, automatic background update service, or publisher-signature verification in this phase.
