# Phase 6C.1 — Package identities and immutable versions

Phase 6C.1 adds source-qualified logical identities and immutable version/provenance records while preserving the established content-addressed package and exact-hash trust model.

## Implemented

- Registry v4 adds a journal-published `packageVersions` overlay; existing `SkillRecord.id`, content hashes, source records, capabilities, trust policy, and hash-bound permissions remain intact.
- Logical IDs hash a normalized source namespace plus the Agent Skills display name. Unknown legacy provenance stays explicit and does not infer a publisher.
- Declared SemVer and unversioned content revisions coexist. Conflicting content under one logical identity and declared version is rejected; repeated imports are idempotent.
- Local scans/imports, authored installs, Git installs, npm installs, HTTPS/local archives, and portable pulls record structured provenance where evidence exists. Portable source claims are marked unverified; actual package bytes are hash-checked.
- CLI inspection is read-only and bounded. Portable manifest v1 accepts optional package identity metadata without changing exact-ID retrieval.
- Resolver metadata matches are considered alongside bounded FTS results. Named dependencies retain ranked variant selection, exact-ID precedence, and deterministic index fallback.
- Legacy v2/v3 rollback snapshots normalize to the current registry before comparison; later changes still block restore.

## Compatibility and trust

Registry v1/v2/v3 are accepted and deterministically migrated through the existing journaled write. Legacy packages receive null versions and an `unknown:<content-id>` namespace. IDs, hashes, capabilities, and trust/sync decisions remain unchanged. New hashes do not inherit trust. Package identity, source metadata, or publisher claims do not authorize runtime loads or resource access. Runtime MCP tools and exact immutable content-ID loads remain unchanged.

## Review-finding dispositions

- Metadata recall (database / “Database performance tuning” / “Optimize databases”): resolved with a bounded indexed metadata candidate query and regression coverage.
- Named dependency variants: confirmed correct; existing tests cover task-relevant ranked selection and exact-ID behavior, with deterministic fallback coverage added. No resolver selection rewrite was needed.
- Legacy v2 trust rollback snapshots: resolved with shared registry normalization and fixtures for successful restoration and rejection of intervening quarantine.

The original GitHub review threads remain open for the repository owner to disposition.

## Acceptance and limits

Acceptance requires multi-version coexistence, distinct same-name source identities, trust preservation for the same content hash, untrusted changed content, legacy unversioned usability, path-free CLI metadata, portable compatibility, journaled publication, and regression tests. Source paths stay private; local identity currently hashes the resolved source root, so moving it changes namespace while content-hash deduplication remains. Publisher authenticity, stable movable local source handles, update activation, pinning, versioned dependency solving, lockfiles, lifecycle rollback, uninstall, and all work assigned to Phase 6C.2 are not implemented here.

See [Package Identity and Versions](PACKAGE-IDENTITY-AND-VERSIONS.md) for the format, canonicalization rules, migration behavior, and CLI contract.

## Validation

- `npm ci` completed successfully; dependency audit reported zero vulnerabilities.
- `npm test`: 180 tests passed.
- `npm audit --audit-level=high`: passed with zero vulnerabilities.
- `npm pack --dry-run --json`: passed; 66 files included, including the package identity module and its documentation.
- Installed the generated package in an isolated prefix; the installed CLI help and runtime/admin MCP tool-list smoke checks passed. Runtime tools exclude management operations, and admin tools include them.
- `git diff --check` passed before commit.
- Repeated `npm ci`, `npm test` (180/180), `npm audit --audit-level=high`, and package dry run from a clean detached checkout at implementation commit `1f078c4`.
- Packed that checkout and installed its tarball in an isolated prefix; CLI help passed and MCP exposed 11 runtime tools and 21 admin tools, with `skill_create` hidden from runtime.
- PR #2 hosted CI passed on commit `b07df429f41a1324f26d38f95ca972ef9a86df3a`: [CI run 47439661402](https://github.com/millsydotdev/Skill-Manager/actions/runs/47439661402) and [CI run 47439667403](https://github.com/millsydotdev/Skill-Manager/actions/runs/47439667403). Both test jobs completed successfully.
