# Phase 6C.3 — Deterministic dependency locks

## Delivered

- Parse legacy dependency names and exact skill IDs, plus `name`/`logicalId` selectors with optional SemVer ranges.
- Build deterministic lock plans from locally installed, integrity-verified, runtime-eligible package versions.
- Select the highest compatible SemVer per logical package and include exact content IDs and hashes in the lock.
- Report missing, ambiguous, incompatible, and cyclic dependencies. Candidate, package-count, and manifest-byte limits return an explicit `incomplete` status.
- Expose the read-only command `skill-manager dependencies resolve <logical-id|content-id> [additional-root ...] --json`.
- Preserve uninstall protection for dependencies expressed as legacy names or structured package identities.

The lock output contains portable logical/content IDs, versions, and hashes. It does not contain local paths or provenance. Resolving a lock reads local state only; it does not install, select, trust, approve, or persist packages.

## Semantics and limits

- Name references resolve only when the installed compatible candidates identify one logical package. Multiple logical identities are reported as ambiguous.
- Exact content references pin a content ID. Logical IDs may carry a range; an exact content ID cannot carry a range.
- A package selected or pinned through lifecycle state is the only candidate for that logical identity. Archived, untrusted, quarantined, permission-denied, or integrity-invalid content is excluded.
- Defaults are 1,000 candidate versions, 64 packages in the dependency closure, and 2 MiB of manifest text. The parser caps each manifest at 128 declarations and roots at 32.
- Byte accounting covers each package's `SKILL.md` manifest text, not supporting resources.

The normal instruction resolver retains its existing legacy closure behavior. Lock planning is an explicit package-management operation; it does not mutate or silently replace the runtime resolver's selected skills. Lock persistence, profile/project constraints, and live harness consumption remain deferred.

## Evidence

`src/dependencies.test.ts` covers declaration parsing, deterministic compatible-version choice, missing/incompatible/ambiguous/cyclic graphs, constraint conflicts, and candidate/package/byte limits. `src/lifecycle.test.ts` covers structured uninstall blockers and the CLI lock path over trusted installed packages. Validation observed for this phase: 227 tests pass; `npm audit` reports no vulnerabilities; the package dry run includes `dist/dependencies.js`; `git diff --check` passes.
