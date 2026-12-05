# Phase 6C.2B — Source management and exact-candidate updates

This phase extends the existing approved-source registry and package lifecycle. It does not create a separate package manager.

## Implemented

| Capability | Evidence |
| --- | --- |
| Deterministic v1-to-v2 approved-source compatibility preserving existing IDs | `src/approved_sources.ts`; migration fixture in `src/approved_sources.test.ts` |
| Manager-owned source records with labels, type, private location, canonical namespace, and config revision | v2 source records and registration fixture |
| Local directory/archive validation, explicit local relocation preview/apply, duplicate destination checks, stale plan rejection, cache clearing, stable namespace | `planSourceRelocation`/`applySourceRelocation`; relocation fixture |
| Explicit metadata refresh with attempt/success/failure/completeness and stale cache reporting | `refreshApprovedSource`; cache and failure fields in the private source index |
| Bounded per-source update reports for available, up-to-date, new, changed-unversioned, missing-upstream, incomplete, and unavailable states | `outdatedApprovedSource`; source update report fixtures |
| Source revocation removes cached candidates without uninstalling or changing installed trust | Existing revoke fixture and registry behavior |
| Exact-candidate update plan binds content hash, source revision, and registry revision; apply imports exact reacquired content | `planApprovedUpdate`/`applyApprovedUpdate`; update fixture |
| Update installation preserves lifecycle selection/pin and grants no trust | update fixture and existing journaled import path |
| Authored package identity primitive | `create --identity <stable-package-key>` selects an explicit path-independent `authored:<sha256>` namespace |
| Runtime/admin boundary | Existing MCP tests; no source mutation or update tools were added to runtime MCP |

The default source list is path-free. Source identities and source locations remain in the private manager registry, not portable package metadata or runtime MCP output.

Phase 6C.2B.1 source/update hardening is recorded separately in [Phase 6C.2B.1](PHASE-6C.2B.1.md). Follow-on acceptance and current gaps are in [Phase 6C.2B.2](PHASE-6C.2B.2.md).

## Compatibility

Existing approved-source IDs and v1 records are preserved. Existing local package namespaces remain path-derived and installed package records are not migrated or merged. New registrations use the same path-derived namespace initially; after explicit relocation the stored canonical namespace remains stable. Existing content IDs, trust hashes, permissions, pins, and selections are untouched. An explicitly supplied authored identity allows a deliberate authored package revision to retain a stable namespace; without it, existing path-derived authored behavior remains.

## Validation

- Starting SHA: `eb2f4d7b5f84a9b78fd7f4ac042d3d9a795e0cb0`; baseline `npm test`: 192/192 passed.
- Implementation `npm ci`: completed, zero dependency vulnerabilities reported.
- `npm run build`: passed.
- `npm test`: 197/197 passed, including source migration, relocation, update, authored identity, package transaction, contention, and runtime/admin MCP fixtures.
- `npm audit --audit-level=high`: passed with zero vulnerabilities.
- `npm pack --dry-run --json`: passed; 73 files, including the source/update modules and docs.
- Packed npm installation in a fresh temporary prefix and installed CLI `--help`: passed.
- Clean detached checkout validation is recorded in the final handover after commit.

## Current follow-up

- npm version discovery is opt-in for `npm-track:<name>` and exact archive installation checks metadata identity and SHA-512. The 6C.2B.2 synthetic tests exercise mocked catalogue and durable exact acquisition; exhaustive malformed-input and conflict permutations remain open.
- Per-source and bounded all-source reports are implemented. Index-cap truncation is separate from page truncation; scans above the 1,000 candidate index cap do not produce missing-upstream claims.
- Exact candidate update plans persist and apply against source generation, registry revision, and exact bytes. The disabled legacy `updates <source> --apply` path provides migration guidance. Recovery uses an exact plan ID in committed package provenance.
- Git plans reacquire the recorded commit even after branch advancement, demonstrated with a local bare repository. Hosted provider behavior is not claimed.
- Source-state writes are serialized and atomic. Child-process coverage includes repeated concurrent additions, selected revoke/install/apply races, refresh ordering, and selected source/cache interruption boundaries. Competing relocations and exhaustive failure injection remain open.
- HTTPS/archive provenance is not publisher authentication. Signed publisher metadata is not verified.
- Candidate diffs reacquire exact content and are read-only in registry snapshot checks; dedicated binary/executable/resource-change fixtures remain open.

Publisher authenticity, dependency solving, lockfiles, background refresh, general garbage collection, and broader source catalog services remain separate work.
