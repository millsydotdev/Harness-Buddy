# Phase 6C.3 — Deterministic dependency plans

Phase 6C.3 introduced the versioned, read-only dependency lock planner and CLI entry point. It defined legacy name, exact content ID, logical package ID, and SemVer-range selectors; deterministic highest-compatible selection; graph diagnostics; and bounded planning. It also updated uninstall protection for structured dependency references.

The follow-up integration and complete acceptance evidence are recorded in [Phase 6C.3.1](PHASE-6C.3.1.md). The shared solver and current semantics are documented in [Dependency Resolution](DEPENDENCY-RESOLUTION.md).

Phase 6C.3's original limit of 1,000 candidates and manifest-only byte accounting were superseded by the integrated 6C.3.1 bounds and separate package/resource accounting. The normal runtime resolver now uses the shared solver. Persistent lockfiles, profile/project constraints, remote dependency acquisition, capability dependency syntax, and reproducible environment application remain deferred.
