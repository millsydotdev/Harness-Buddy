# Phase 6UX.1 — installation, onboarding, and everyday usability

## Status

**Implementation completed in Phase 6UX.1.1; publication checks are tracked in the follow-up report.** The CLI retains broad legacy `init` behavior and adds preview-first guided setup, grouped help, local status, bounded compatibility diagnostics, and readable terminal summaries.

Phase 6UX.1.1 completed the project-setup and packed lifecycle acceptance gaps, refined the build ID, and diagnosed the owner's original `Unsupported skill registry version` error. The actual old installation remains unchanged; its cause and the safe upgrade rehearsal are documented in [Phase 6UX.1.1](PHASE-6UX.1.1.md).

## Initial implementation

- CLI and MCP report one package-embedded build ID; ordinary MCP status exposes no executable or data-home path.
- Compatibility and doctor make bounded, read-only registry and journal checks. They do not recover transactions or validate all package hashes.
- Grouped help works without a readable registry. Redirected output retains the existing JSON/text contract, while `--json` is explicit and stable.
- `status` reports bounded local counts and recovery state without network requests or full-library hashing.
- `setup --guided` previews core-only setup by default and accepts explicitly selected library roots, project guidance, or Codex integration. Application requires the matching plan ID. Trust is not granted.
- Legacy `init` behavior remains broad and unchanged. Shell completion is deferred.

## Evidence

See [Phase 6UX.1.1](PHASE-6UX.1.1.md) for the current baseline, Node 24 validation, packed workflow, measured fixture timings, compatibility limitations, owner diagnosis, and separate real-install status. Hosted checks for the final implementation commit are the remaining publication gate.
