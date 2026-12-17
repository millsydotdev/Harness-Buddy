# Troubleshooting

## `Unsupported skill registry version`

This means the selected executable cannot read the registry schema it encountered. It does not mean the library is empty. Do not delete, reset, or open the registry with an older executable.

Run these read-only checks in the same shell that launches the harness:

```sh
command -v harness-buddy
harness-buddy doctor --installations --json
harness-buddy doctor --harness-buddy-mcp --json
harness-buddy --version --json
harness-buddy compatibility --json
harness-buddy doctor --json
```

On macOS/Linux, list duplicate PATH candidates with `type -a harness-buddy` and `type -a harness-buddy`; on Windows use `where.exe harness-buddy` and `where.exe harness-buddy`. The opt-in installation report lists PATH candidates without executing them. `doctor --harness-buddy-mcp` reads the legacy manager entry from the known Codex config file; configuration presence does not prove that an MCP process is running. Compare the configured executable's `--version --json`, `compatibility --json`, and `doctor --json`, then restart the harness and query MCP `product_status` to verify the running process build ID.

These commands do not identify every external process already running or inspect arbitrary harness configuration. If the CLI sees an incompatible schema, stop writers and preserve the data home unchanged. Capture the sanitized reports and have the owner choose a compatible executable. Never downgrade a registry or restore a backup in place to make a mismatch disappear.

### Diagnosed owner installation (5 December 2026)

The read-only check of the environment that reported the error found one PATH-selected npm-global CLI at version `0.1.0`, with no embedded build identity and no `compatibility` or `doctor` subcommands. Under the available Node `22.23.1` runtime, it returned `Unsupported skill registry version` while reading the owner's schema-4 registry. A bounded read confirmed valid JSON metadata and schema `4`; the transaction journal was absent. The MCP configuration points to that same old executable with `mcp serve` arguments. A current source build on supported Node `24.15.0` reported schema 4 as valid and supported, with no migration or recovery required.

This reproduces the cause: the selected old CLI does not support the registry's schema. Node 22 is an additional unsupported runtime. The connected environment did not provide an observed running-server `product_status` response, so the live MCP process identity remains unverified. The real installation, registry, and harness configuration were not changed. Follow the staged procedure in [Upgrade and Compatibility](UPGRADE-AND-COMPATIBILITY.md) only after separately authorizing the real installation update.

The old global installation must not create the real backup because it cannot parse the registry. The compatible built-in backup is partial: it covers the registry, immutable package store, approved-source metadata and supported sidecars, plus memory export. It omits the whole data home, active update-plan/transaction state, Codex configuration, and external project metadata; verification hashes every package file. Do not use it on a real library where that could inspect excluded package contents. Before a real change, obtain approval for a private, byte-preserving snapshot of the complete data home and the exact affected external configuration files. Do not restore a backup in place.

To check whether an already-running MCP server is stale, compare the selected CLI build ID from `harness-buddy --version --json` with the running server's `product_status` response. Pass that CLI build ID as `clientBuildId`; `cliServerBuildMismatch: true` means the server process is serving a different build. Restarting the harness is a separate owner action.

## Node runtime mismatch

Harness Buddy supports Node `^22.13.0 || ^24.15.0 || ^26.0.0`. Check `node --version` and the resolved CLI path. Install a supported runtime in an isolated prefix if needed; do not change a system-wide runtime as part of troubleshooting.

## Pending recovery

`recoveryRequired: true` means a transaction journal exists. Diagnostics do not recover it. Do not remove the journal or registry files. Use the matching supported application build and follow [Transactions and Recovery](TRANSACTIONS-AND-RECOVERY.md); collect a local backup before any separately authorized maintenance action.

## Invalid or unsupported metadata

The compatibility probe is bounded and read-only. It identifies missing, malformed, oversized, linked, unsupported, and pending-journal states, but it is not a full package integrity check. Do not interpret an unknown schema as zero packages. Use a compatible build or preserve the data for investigation.

## Safe upgrade rehearsal

Build or obtain a package tarball, install it into an isolated npm prefix, and set `HARNESS_BUDDY_HOME` to a new synthetic directory. Run `--version`, `help`, `doctor`, core-only setup preview/apply, package listing, and runtime/admin MCP checks there. Do not point the rehearsal at the owner's private data home or rewrite harness configuration.
