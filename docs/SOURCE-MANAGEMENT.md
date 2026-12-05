# Source management

Approved acquisition sources live in the private `approved-sources.json` registry. They are separate from runtime trust: adding or relocating a source never trusts its packages, grants resource permissions, or approves backup/sync.

## Identity and compatibility

Registry v2 records a manager-owned source ID, display label, source type, current private location, stable canonical package namespace, and configuration revision. Existing v1 source IDs are retained and receive deterministic defaults when read; the next source mutation writes v2. Local directory namespaces preserve the existing `local:<sha256-of-resolved-path>` form. Existing source records and installed package records are not rewritten. Local archives keep their existing content-hash namespace. Remote source namespace behavior remains compatible with existing canonical URL/npm identities.

Source IDs are derived from the original normalized registration and remain fixed through relocation. Labels are human-readable metadata, not identity. Source paths stay in the private registry and the CLI source list is path-free. Runtime MCP does not expose source registration or locations.

## Commands

```sh
skill-manager sources list
skill-manager sources add <local-directory|local-archive|npm-spec|public-https-source>
skill-manager sources show <source-id>
skill-manager sources relocate <source-id> <new-location> --dry-run
skill-manager sources relocate <source-id> <new-location> --apply --plan-id <plan-id>
skill-manager sources refresh <source-id>
skill-manager sources revoke <source-id>
```

The existing `approve` command remains an alias for `add`. Source registration is capped at 20. Local directory and archive locations must exist and cannot themselves be symlinks; local archives are limited to 25 MB. Remote Git sources remain public GitHub/GitLab HTTPS and npm registration still requires an exact version. No publisher identity is asserted.

Relocation is limited to local sources of the same type. Preview scans and validates the destination, reports bounded package names and hashes, rejects duplicate registrations/incomplete scans, and binds the plan to the source ID, source configuration revision, original and proposed locations, and scanned content. Apply rescans and rejects changed destinations, retains source ID and canonical package namespace, increments the config revision, and clears cached discovery data. It does not alter installed records, selection, pins, or hash-bound trust. New content remains untrusted. A relocated source that cannot be read reports an acquisition failure; installed content is not removed.

Revocation blocks future source lookup/install and removes that source's cached candidates. Installed packages, provenance observations, selection, pins, and trust remain unchanged. A plan tied to a revoked source cannot be applied. Relocating or re-registering a source does not transfer approvals to different hashes.

## Refresh cache

Refresh is user-initiated. The private metadata index retains at most 1,000 candidates per source and expires after 15 minutes for source search. Explicit refresh reports attempted/successful/failed times, source config revision, completeness, count, and whether retained candidates are stale. A failed or incomplete refresh is not evidence that no update exists. Cached metadata is never proof that upstream bytes remain available and never grants trust.

The current source scanner and transport enforce package/archive bounds. Pagination beyond the 1,000-candidate index cap, resumable scans, and background refresh are not implemented.
