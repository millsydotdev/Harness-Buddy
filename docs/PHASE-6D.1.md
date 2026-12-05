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

Implementation SHA: `23d793ac1b5c89411b8f8772ccc48c3513665592` (verified starting SHA: `c13d33c2ade49d9e1cdbf1f85ab5632bd6416936`). The full push workflow [47548526656](https://github.com/millsydotdev/Skill-Manager/actions/runs/47548526656) and PR workflow [47548533221](https://github.com/millsydotdev/Skill-Manager/actions/runs/47548533221) both completed successfully. Every declared supported combination passed:

| OS and architecture | Node 24 | Node 26 |
|---|---:|---:|
| Ubuntu 24.04 x64 | Pass | Pass |
| macOS 15 arm64 | Pass | Pass |
| macOS 15 Intel x64 | Pass | Pass |

Each job ran `npm ci`, build, all tests, high-severity audit, pack dry run, and isolated packed-install/CLI/core/MCP checks. The production tree contains `semver` and `yaml`; the isolated `npm ls --omit=dev --all` contains no `@openai/codex-sdk`. The tarball has 89 files and the verifier excludes private registry/library data and credentials. `npm run test:package` passed locally as well. Local `npm test` passed 235/235 on Node 22.23.1; that local runtime is now intentionally outside the declared engine range. Hosted Node 24 and Node 26 runs are the support evidence. `npm audit --audit-level=high` reported zero vulnerabilities.

Windows 2025 was evaluated in the initial matrix and failed the full regression suite on platform-specific process, permission, path, and command-shim cases. Windows is explicitly unsupported and excluded from the certified matrix; synthetic Windows PATH/PATHEXT detection tests remain. These failures are not counted as passes.

The local doctor output below is a synthetic missing-data-home example. It correctly reports Node 22 as unsupported; the CI-supported Node 24/26 lines passed on every declared platform.

```json
{
  "schemaVersion": 1,
  "productVersion": "0.1.0",
  "node": { "version": "22.23.1", "required": "^24.15.0 || ^26.0.0", "supported": false },
  "dataHomeAvailable": false,
  "coreDependenciesAvailable": true,
  "registry": { "state": "missing", "schema": null, "compatible": true, "migrationRequired": false },
  "sourceRegistry": { "state": "missing", "schema": null, "compatible": true, "migrationRequired": false },
  "recoveryRequired": false,
  "searchIndexAvailable": false,
  "basicStorageIntegrity": { "registryMetadataValid": true, "sourceMetadataValid": true, "checkDepth": "bounded-schema-header", "packageHashesVerified": false }
}
```

### Completion criteria

| # | Verdict | Evidence |
|---:|---|---|
| 1 | Pass | Default packed install has no mandatory AI SDK. |
| 2 | Pass | Isolated install exercises core services without harness or credentials. |
| 3 | Pass | Missing optional SDK is isolated to explicit Codex task execution. |
| 4 | Pass | Codex App Server integration remains executable-only; SDK task execution has an explicit install path. |
| 5 | Pass | CLI and MCP versions come from `package.json`. |
| 6 | Pass | Newer schemas fail closed; synthetic tests verify bytes remain unchanged. |
| 7 | Pass | PATH/PATHEXT lookup is covered on declared platforms and with synthetic Windows fixtures. |
| 8 | Pass | Support policy lists only hosted-tested combinations; Windows is explicitly unsupported. |
| 9 | Pass | Both hosted workflows pass all six declared combinations. |
| 10 | Pass | CLI JSON error contract is documented and subprocess-tested. |
| 11 | Pass | MCP version, protocol, tool surface, receipts, and runtime/admin behavior are documented and smoke-tested. |
| 12 | Pass | Core doctor does not start an external harness; integration checks are explicit. |
| 13 | Pass | Packed install imports the exported core and includes required runtime modules. |
| 14 | Pass | Local suite is 235/235; all six hosted combinations pass. |
| 15 | Pass | Branch is pushed and PR #2 remains open; no merge or package publication occurred. |

PR #2 review threads were rechecked at the implementation SHA. The three historical inline findings remain resolved; no new inline findings were present. CodeRabbit reported success with “Review paused.”

Focused commits on the implementation branch:

- `ac7bce0` — separate the portable core from the Codex adapter.
- `3e789aa` — document runtime compatibility and CI support.
- `68af52a` — normalize filesystem sync and excluded paths across supported platforms.
- `fcafba7` — canonicalize isolated package fixture paths.
- `23d793a` — define the verified platform support boundary and fix archive path handling.

The implementation choices made without additional owner guidance were Node `^24.15.0 || ^26.0.0`, with Linux x64 and macOS arm64/x64 supported based on hosted evidence, and Windows unsupported until its failures are addressed and its full suite passes. A useful Phase 6UX.1 scope is install discovery, first-run onboarding, guided diagnostics, and safe upgrade assistance.

Known boundaries: optional Codex SDK task execution remains an explicit external integration. Native harness configuration is separate and never changed by diagnostics. OS/filesystem crash guarantees remain limited as documented in [Transactions and Recovery](TRANSACTIONS-AND-RECOVERY.md). No real private library or harness configuration is used by the verification fixtures.
