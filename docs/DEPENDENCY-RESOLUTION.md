# Dependency resolution

Harness Buddy resolves dependency metadata already present in locally installed Agent Skill packages. The solver is deterministic, bounded, read-only, and independent of a model or harness. It does not install packages, change trust, select lifecycle versions, or persist a lockfile.

## Declarations

Add optional `dependencies` to `SKILL.md` frontmatter or `metadata.dependencies`. Legacy names remain valid. Structured entries may select a package by `name`, `logicalId`, or exact `contentId`; a name or logical ID may include a SemVer `range` (or legacy structured `version` field). Exact content IDs pin immutable content and cannot have a range.

```yaml
dependencies:
  - notes
  - name: parser
    range: ^2.1.0
  - logicalId: pkg--0123456789abcdef0123456789abcdef
    range: ~1.4
  - contentId: parser--0123456789abcdef
```

String declarations also accept `name@range` and exact content IDs. A name is usable only when the compatible installed candidates resolve to one logical package identity. Names shared by distinct namespaces are ambiguous; use a logical ID to disambiguate. SemVer prerelease matching follows the `semver` library's standard range behavior. An unversioned package can satisfy an unversioned name or exact selector, but cannot satisfy a version range.

## Selection and completeness

Candidates are restricted to the requested logical identity and current lifecycle selection/pin, and must pass current hash integrity, runtime trust, quarantine, and instruction-loading permission checks. Archived or otherwise ineligible packages cannot satisfy a dependency. Constraints discovered transitively are solved together; the solver tries versions in descending SemVer order and backtracks when a later constraint makes the current choice unsatisfiable. A `resolved` plan contains the complete required closure. Missing, ambiguous, incompatible, explicit conflict, cycle, unavailable, and integrity outcomes are reported as conflicts. Search or resource ceilings produce `incomplete`, never a partial successful closure.

Package conflicts may be declared as package names in `metadata.conflicts`; conflicts are checked across the completed selected graph. Conflict selectors are currently name-only. Capability dependencies and capability compatibility syntax are not defined by this phase; missing optional capabilities are not treated as missing required packages.

## Bounds and accounting

Defaults are 5,000 candidate versions explored, 64 packages, dependency depth 32, 256 graph edges, 2 MiB total parsed manifests, 16 MiB total immutable packages, 4 MiB permitted supporting resources, 6,000 estimated instruction tokens, and 10,000 solver steps. The library API accepts positive integer overrides up to these hard maxima: 20,000 candidates, 256 packages, depth 64, 2,048 edges, 16 MiB manifests, 64 MiB packages, 16 MiB resources, 20,000 instruction tokens, and 50,000 solver steps. Roots are capped at 32, and each manifest at 128 declarations.

The plan reports separate usage for candidate versions, solver steps, packages, depth, edges, manifest bytes, total package bytes, permitted supporting-resource bytes, permitted executable-resource bytes, and estimated instruction tokens. Incomplete and conflict results retain the roots and the last measured usage when available. Byte counts use validated registry file metadata; package contents are integrity-checked when selected. Supporting resources remain demand-loaded through the existing permission broker and do not count as instructions. Executable resources are never run by Harness Buddy. These plan totals are ceilings/estimates for resolution; actual later delivery is governed by the resource broker and its own output limits.

## Interfaces and lock-plan format

`harness-buddy dependencies resolve <logical-id|content-id> [additional-root ...] --json` and the read-only MCP `dependency_resolve` tool use the shared `SkillRetrievalService`. MCP returns a bounded page with exact roots, registry revision, package rows, separate edges, totals, offsets, and `complete`; the continuation is valid only for the same data home and unchanged registry. CLI follows those bounded pages inside one invocation and returns the assembled plan. The normal resolver returns structured dependency roles and edges. Relevant root ranking remains lexical; the bounded root shortlist is independent from closure size.

Plans contain registry revision, roots, exact logical IDs, content IDs, full hashes, declared versions, edges, usage, status, and diagnostics. They contain no paths, provenance, credentials, raw package contents, or transferable trust. The revision detects a registry change during planning. Delivery rechecks current trust, permission, lifecycle eligibility, and hashes; a plan grants no authority. MCP/Codex plan responses target 6,000 estimated tokens, page at most 8 packages and 20 edges (shrinking to fit), and use a process-local cache capped at 32 entries/8 MiB with a five-minute expiry. Plans larger than the cache return an explicit response-budget error rather than a partial closure.

Persistent project lockfiles, profile-specific constraints, reproducible environment application, remote acquisition, and capability dependency declarations remain deferred. See [Phase 6C.3.1](PHASE-6C.3.1.md) for the acceptance record.
