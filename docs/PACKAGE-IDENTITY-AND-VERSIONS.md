# Package identity, versions, and provenance

Harness Buddy keeps the existing immutable skill ID (`<name>--<first-16-sha256>`) as the retrieval and trust key. Registry v4 adds a manager-owned `packageVersions` overlay; it does not edit `SKILL.md`, rename library folders, or replace content IDs.

## Identity and version records

Each overlay record binds a source-qualified logical ID, display name, namespace, optional declared SemVer, exact content ID and full SHA-256, optional source revision, and one or more provenance observations. A logical ID is `pkg--` followed by the first 32 hex characters of SHA-256 over `canonicalNamespace + NUL + displayName`. The ID is deterministic and opaque. It does not authenticate the namespace or publisher. `publisherDeclared` records whether a publisher assertion exists; current acquisition paths do not establish one, so it is false.

Namespaces currently use normalized npm package names, canonical HTTPS Git/archive URLs, or opaque `local:`, `authored:`, `portable:`, and `unknown:` identifiers. HTTPS credentials, queries, and fragments are rejected; host names are lowercase, GitHub paths are lowercase, trailing slashes and `.git` suffixes are removed. Local path identity is a SHA-256 digest of the resolved source root, so paths never enter package identity metadata. Different local roots remain separate namespaces. Existing packages with no trustworthy source identity receive `unknown:<content-id>` and an explicit null (unversioned) version; display names are never used to guess a publisher.

`version: null` means unversioned. Declared versions use the `semver` package and retain prerelease/build metadata after SemVer normalization. Versions sort descending by SemVer, then lexically for equal-precedence build variants, then by immutable content ID. An unversioned source may have multiple content revisions, each separately keyed by content ID. For a declared identity/version pair, repeating the same content is idempotent and adds only new provenance observations. A different content ID for the same identity/version is rejected as a conflict. Different versions coexist. Identical content discovered through another source retains one library package and adds another identity/provenance relationship.

## Provenance and verification

Registry provenance records source type, path-free canonical source identity, repository/subdirectory/branch metadata when known, exact acquired Git revision or declared npm version when known, content hash, and acquisition time. Mutable branches/tags are context only; the exact Git commit is the acquired revision. npm archive integrity is checked before extraction. Archive/local/portable records bind the acquired package tree hash. These checks establish bytes, not publisher authenticity, authorship, or upstream immutability. Portable imports preserve source claims as unverified and add a separate hash-verified portable acquisition observation. Raw local paths remain only in the existing private source records.

Provenance and identity metadata never grants trust. Runtime trust, resource permissions, quarantine, and private-sync approval remain independently bound to the existing content hash. A new content hash remains untrusted; metadata aliases cannot change this. Portable manifests may carry optional `packageVersions` metadata and older manifests remain valid. The optional registry `packageLifecycle` extension adds per-logical-package selection, pin, archive, and bounded history state without changing immutable package content or trust fields; see [Package Lifecycle](PACKAGE-LIFECYCLE.md). Runtime MCP and exact-ID retrieval remain compatible, with optional logical identity context for scoped loads of shared content.

## Migration and commands

Registry v1, v2, and v3 migrate deterministically to v4 with the same skill IDs, package hashes, source records, capability records, trust policy, and exact trust/sync hashes. Legacy entries become unknown/unversioned records; no SemVer or publisher is invented. The established read path persists the upgrade through the journaled registry transaction. `harness-buddy packages migrate --dry-run` previews counts and hash-bound trust preservation; `--apply` performs that same transaction explicitly. Legacy v2/v3 runtime rollback snapshots are normalized before comparison; a changed registry still blocks rollback.

- `harness-buddy packages list|show|versions|provenance <id> [--offset N --limit N]` use bounded pages with total and continuation metadata.
- `harness-buddy packages status|history <logical-id> [--offset N --limit N]` inspect lifecycle state and bounded events.
- `harness-buddy packages diff <old-content-id> <new-content-id> [--offset N --limit N]` shows bounded, hash-verified comparison data.
- `harness-buddy packages select|deselect|pin|unpin|archive|unarchive|uninstall|rollback ... --dry-run|--apply --plan-id <id>` preview and apply lifecycle changes.
- `harness-buddy packages migrate --dry-run|--apply [--json]` previews or applies the schema migration.

Display-name lookups are not used by these commands. An ambiguous display name is reported with exact logical-ID alternatives. The CLI does not load package contents to list metadata.

## Current limits and deferred work

Unregistered local source identities remain derived from the resolved source-root path. Approved sources now have stable manager-owned handles; explicit local relocation preserves that handle and its stored canonical package namespace, while existing installed package records and their approvals remain unchanged. Registration does not establish publisher authenticity. Lifecycle pinning is content-exact and does not itself solve versioned dependencies; the shared runtime planner does that separately. Persistent lockfiles, profile-specific constraints, capability dependency syntax, and general garbage collection remain deferred; see [Dependency Resolution](DEPENDENCY-RESOLUTION.md), [Source Management](SOURCE-MANAGEMENT.md), and [Package Updates](PACKAGE-UPDATES.md).
