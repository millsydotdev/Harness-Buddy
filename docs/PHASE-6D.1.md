# Phase 6D.1 — independent core and runtime compatibility

## Implementation record

- Core package entry point: `skill-manager` exports `dist/core.js` and does not import the Codex adapter.
- Codex SDK: development dependency only; CLI and harness integration dynamically import it only for explicit Codex task execution, and the core package declares no SDK peer or runtime dependency.
- Product version: read from `package.json` by one helper and reused by CLI compatibility output and MCP server metadata.
- Compatibility: read-only schema probe supports registry v1–v4 and source registry v1–v3, detects corrupt/unknown schema, migration state, pending recovery, and CLI/server mismatch. It does not call `readRegistry` or recover/migrate data.
- Executable search: PATH-based, checks executable permission on POSIX, uses PATHEXT on Windows, and honors `CODEX_CLI_PATH`.
- Packed-install verifier: packs the built tree, installs into a temporary prefix without lifecycle scripts, checks the production tree for the SDK, runs the installed CLI/core import, and negotiates runtime/admin MCP.
- CI matrix: Ubuntu 24.04 x64 and macOS 15 arm64/Intel on Node 24 and 26. Windows was evaluated and is explicitly unsupported because its full regression suite currently exposes platform-specific failures; see [platform support](PLATFORM-SUPPORT.md).

## Evidence and acceptance

Record the final SHA, focused commits, hosted CI run, every matrix result, audit, tarball contents, isolated install tree, and PR review status in the Phase 6D.1 handover. A matrix combination is certified only after its required job succeeds. Local tests cannot establish hosted cross-platform support.

Known boundaries: optional Codex SDK task execution remains an explicit external integration. Native harness configuration is separate and never changed by diagnostics. OS/filesystem crash guarantees remain limited as documented in [Transactions and Recovery](TRANSACTIONS-AND-RECOVERY.md). No real private library or harness configuration is used by the verification fixtures.
