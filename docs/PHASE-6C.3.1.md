# Phase 6C.3.1 — Dependency integration and baseline reconciliation

## Scope

This phase reconciles the previously uncommitted deterministic planner, integrates it into regular runtime resolution, and establishes the bounded and permission-aware dependency contract. It does not add persistent project lockfiles, profile management, remote dependency installation, or capability dependency syntax.

## Delivered

- One shared deterministic solver serves the explicit dependency command, read-only MCP planning, and normal resolver dependency closure.
- Root relevance ranking remains lexical and capped independently; a valid dependency closure can contain more packages than the root shortlist.
- Backtracking considers lower compatible versions when later constraints reject the highest version. Solver exhaustion is `incomplete`, not a false incompatibility.
- Current runtime trust, instruction permission, package hash, logical identity, and lifecycle selection/pin/archive state gate candidate eligibility and delivery.
- The versioned read-only plan contains roots, exact logical/content identities, hashes, versions, dependency edges, registry revision, usage, and diagnostics without local paths, source provenance, raw package content, or trust authorization.
- Independent bounds cover candidate versions, packages, depth, edges, manifest bytes, package bytes, supporting-resource bytes, instruction tokens, and solver steps.
- Uninstall protection recognizes structured logical-ID dependency declarations.

See [Dependency Resolution](DEPENDENCY-RESOLUTION.md) for selector syntax, solving semantics, defaults, accounting, output shape, and deferred features.

## Evidence

Primary regression evidence: `src/dependencies.test.ts`, `src/lifecycle.test.ts`, and `src/skills.test.ts`. Runtime protocol and package distribution checks are recorded below after release validation.

## Acceptance status

Local validation on 5 December 2026: `npm ci` completed with 0 reported vulnerabilities; `npm test` passed all 230 tests in the working tree and a clean detached checkout at `8915e06`; `npm audit --audit-level=high` found 0 vulnerabilities; and `npm pack --dry-run --json` included the solver, shared dependency service, and phase documentation. The tarball installed in an isolated prefix and the packaged CLI returned a bounded missing-root result against an empty synthetic data home. `git diff --check` passed. Hosted CI is checked after publication and recorded in the task handover. Persistent lockfiles and remote dependency acquisition remain outside this phase.
