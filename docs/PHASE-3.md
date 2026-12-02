# Phase 3: operational readiness

## Delivered

- Fixed NUL-delimited Git status parsing, dependency closures that exceeded the candidate limit, and unrelated resolver matches caused by generic words or harness provenance.
- Changed review grouping to count each package once. Static assessment now separates risk, provenance class, license signal, runtime eligibility, executable resources and sync permission.
- `get` loads only hash-verified runtime-trusted instructions; `inspect` is administrative and warns that untrusted text is not executable guidance.
- Added supported Codex `UserPromptSubmit` hook wiring under `$CODEX_HOME/hooks.json`, a concise managed instruction block, prompt filtering, and CODEX_HOME-aware discovery.
- Kept SDK run/resume read-only by default and added `--sandbox workspace-write` with `approvalPolicy: on-request`.
- Added cumulative dynamic tool call and context budgets. Library sync now uses a dedicated checkout and configured `skill-library` branch, merges the existing portable manifest and rejects same-ID metadata conflicts.
- Consolidation verifies both package copies and current runtime trust, always keeps the gateway, writes transaction-specific restore manifests and never deletes files.
- Added `skill-manager health` for the current registry, native catalog, gateway, App Server and private GitHub backup readiness.

## Current machine state

The read-only health check found 1,610 manager packages, 0 runtime-trusted, 0 quarantined and 0 approved for sync. Codex App Server reported 1,249 enabled native skills. The gateway and prompt hook are not installed, App Server discovery completed without errors, and GitHub confirmed the configured repository is private with `skill-library` configured as the backup branch. No real Codex files, enabled flags, package trust, sync approvals or GitHub library contents were changed.

## Static inventory and pilot

Static analysis covered all 1,610 packages: 22 high-risk, 11 medium-risk and 1,577 low-risk; 1,450 are documentation-only, while 122 contain executable resources. License checks found 39 permissive signals, 11 restrictive signals, 1,559 unknown licenses and one other license text. These are pattern findings, not manual safety or authorship verification. High-risk packages remain runtime-untrusted; no quarantine labels were changed based on pattern matches alone.

A 25-package pilot request spans development, design, research, testing and documentation. Candidates are low-risk under static checks, documentation-only and have no executable resources. The request is for local runtime trust only. Exact package IDs, hashes, findings, source provenance and private source paths are in the local owner approval report. None is approved for GitHub sync.

Simulating trust for those exact hashes against the live App Server catalog found 25 native matches: 23 enabled shared-skill copies are disable candidates, while two plugin-owned copies are kept. Current dry-run proposals remain zero because the real registry is still untrusted. Review the private exact-path plan and run a fresh dry run before any apply. Roll back an applied transaction with `skill-manager harness restore codex <transaction-id>`.

The UserPromptSubmit hook is a Codex-only configuration change. Consolidation toggles Codex enable flags for exact shared skill copies; skill files remain in place for other harnesses. Plugin, project and system skills remain enabled. See [consolidation details](CONSOLIDATION.md) and the [activation benchmark](ACTIVATION-BENCHMARK.md).

## Verification

- `npm test`: 28 passed, 0 failed.
- `npm audit --audit-level=high`: 0 vulnerabilities.
- A temporary Codex home discovered eight synthetic trusted skills through the installed App Server schema and accepted a native skill input in a successful read-only App Server turn.
- The 20-prompt hook and SDK replay is documented in [ACTIVATION-BENCHMARK.md](ACTIVATION-BENCHMARK.md).

The real gateway remains uninstalled until the owner approves the pilot and applies the reviewed local setup. The isolated benchmark does not establish that the existing 1,249-skill native catalog will stop overflowing in real sessions; the pilot alone would reduce it by only 23 exact copies.
