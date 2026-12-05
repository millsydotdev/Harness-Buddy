# Phase 6UX.1 — installation, onboarding, and everyday usability

## Status

**In progress; not accepted as complete.** This change establishes safer compatibility diagnostics, a package-embedded build identity, grouped help, contextual help, a local status dashboard, a preview-first guided setup path, and entry-level user documentation. It preserves the historical `init` behavior and JSON output for redirected commands.

The user's original recurring `Unsupported skill registry version` error has **not** been diagnosed. This work uses synthetic fixtures only and does not inspect or modify the owner's private registry, installation paths, MCP configuration, or running harness processes.

## Implemented

- Build metadata is embedded in the packed product. The ID combines the source revision available at build time and a digest of emitted JavaScript. CLI `--version --json`, compatibility/doctor, and MCP `product_status` report it. Runtime code makes no Git call; ordinary MCP status reveals no installation path.
- Compatibility metadata reads are size-bounded before reading, reject symbolic links and non-regular files, and report invalid recovery journals without attempting recovery.
- `help`, top-level help, and package/source/harness/setup contextual help are available before registry access.
- Redirected commands preserve their existing per-command output contract. Interactive object output uses a plain-text summary. `--json` always emits JSON.
- `status` reports bounded local counts, index presence (not index integrity), and recovery state without network requests or full-library hashing.
- `setup --guided` previews core-only setup by default. It accepts selected local library roots, project guidance, or explicitly selected Codex configuration. Applying requires the plan ID; registry state and selected package content are checked again. Package trust is not granted. Partial operations are listed if setup stops after an error.
- The previous `setup` alias behavior and broad `init` workflow remain available without reinterpretation.
- New documentation: [Getting Started](GETTING-STARTED.md), [CLI User Guide](CLI-USER-GUIDE.md), and [Troubleshooting](TROUBLESHOOTING.md).

## Evidence so far

- Starting SHA: `6b3a136e06812e316149d767d1cdf23459328840` on `codex/phase-6-universal-harnesses`.
- `npm run build`: passed.
- `npm ci`: passed on an isolated Node 24.15.0 runtime unpacked under `/tmp`; no system-wide Node installation was changed.
- `npm test`: passed, 242/242 tests on Node 24.15.0.
- `npm run test:package`: passed on Node 24.15.0. It installs the produced tarball in an isolated prefix, confirms no Codex SDK is in the production dependency tree, checks build identity parity across CLI and MCP, and exercises guided setup, trust boundaries, source updates, dependency resolution, local diagnostics, selected Codex setup, and runtime/admin MCP against synthetic data.
- The packed workflow runner reports sanitized outcomes and elapsed time from isolated prefix install through acceptance completion; latest clean-checkout run was 5,471 ms. This maintainer-run fixture is not a novice usability study.
- `npm audit --audit-level=high`: zero vulnerabilities. `npm pack --dry-run --json`: passed and included the embedded build metadata and new docs.
- Synthetic subprocess tests cover grouped/context help with a newer registry schema, redirected JSON, pseudo-TTY width and `NO_COLOR`, duplicate PATH candidates without executing them, read-only setup preview, stale-plan rejection, and selected-harness isolation. Compatibility tests cover oversized metadata and linked metadata.
- Build ID is derived per compiled artifact and included in CLI/MCP metadata; it varies with source revision and emitted JavaScript.

## Open acceptance work

The complete Phase 6UX.1 gate remains open. A clean detached checkout passed before the final test-only EOF guard; code commit `155fe06` passed the complete hosted six-job matrix. PR #2 was already merged at the starting SHA, so its earlier review did not cover these UX changes; its three recorded findings were answered and regression-tested before merge.

Upgrade assessment is documented as a read-only owner-run procedure; no automatic updater or harness-configuration editor is included. PATH duplicates are detected without executing them, but MCP-pinned paths still require owner inspection and no external stale process is enumerated automatically. Shell completion is deferred. Windows remains unsupported.

## Acceptance matrix

| Area | Current result | Evidence / gap |
|---|---|---|
| Version/build identity and schema diagnostics | Implemented | Synthetic CLI/MCP build mismatch and bounded oversized/symlink probes; actual owner error remains undiagnosed. |
| Stale/duplicate installations | Partial | Opt-in PATH duplicate report; MCP absolute paths and stale process check require owner-run config inspection and `product_status`. |
| Help and output contract | Implemented for tested cases | Group/context help, redirected JSON compatibility, explicit JSON, and pseudo-TTY width/`NO_COLOR` tests. More terminal edge cases remain possible. |
| Guided setup | Partial | Core-only, selected-library, and selected Codex paths are tested; project setup, repeat-run idempotence, and injected partial-failure acceptance remain open. |
| Local dashboard | Implemented | Read-only synthetic status; no network call or full hash scan by design. |
| Package review/lifecycle/dependency workflows | Partial | Packed CLI covers trust separation, exact update plan/diff/apply, selection preservation, dependency closure and range conflict; selecting the new version after separate review is not exercised. |
| Packed installation | Partial | Actual tarball covers setup, search/show, update, permissions, dependency resolution, status/recovery, selected harness, and runtime/admin MCP. Clean detached checkout passed; the final test-only EOF guard passed in hosted CI. |
| Node/platform matrix | Passed | Hosted CI run 47555438445 passed all six Ubuntu 24.04/macOS 15/macOS 15 Intel × Node 24/26 combinations on `155fe06cc920ded225f04f1765e24571a7855e2e`. |
| Documentation and upgrade rehearsal | Implemented | Owner-run read-only troubleshooting/staged-install steps; no real installation was inspected or changed. |
| Completion | Deferred | Bash/Zsh/Fish completion is a tracked usability gap. |

## Recommended next milestone

Close the remaining guided-setup and installation-diagnostics gaps, then have the owner run the read-only installation and MCP build-ID checks against the environment that produced the original schema error.

No claim is made that the actual registry-version error is resolved, that a novice-user study was run, or that the five-minute target was measured.
