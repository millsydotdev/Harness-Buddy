# Troubleshooting

## `Unsupported skill registry version`

This means the selected executable cannot read the registry schema it encountered. It does not mean the library is empty. Do not delete, reset, or open the registry with an older executable.

Run these read-only checks in the same shell that launches the harness:

```sh
command -v skill-manager
skill-manager doctor --installations --json
skill-manager --version --json
skill-manager compatibility --json
skill-manager doctor --json
```

On macOS/Linux, list duplicate PATH candidates with `type -a skill-manager`; on Windows use `where.exe skill-manager`. The opt-in installation report lists PATH candidates without executing them. Inspect the MCP configuration manually for an absolute command path pinned to a different executable. Compare that executable's `--version --json`, `compatibility --json`, and `doctor --json`, then restart the harness and query MCP `product_status` to verify the running process build ID.

These commands do not identify every external process already running or inspect arbitrary harness configuration. If the CLI sees an incompatible schema, stop writers and preserve the data home unchanged. Capture the sanitized reports and have the owner choose a compatible executable. Never downgrade a registry or restore a backup in place to make a mismatch disappear.

To check whether an already-running MCP server is stale, compare the selected CLI build ID from `skill-manager --version --json` with the running server's `product_status` response. Pass that CLI build ID as `clientBuildId`; `cliServerBuildMismatch: true` means the server process is serving a different build. Restarting the harness is a separate owner action.

## Node runtime mismatch

Skill-Manager supports Node `^24.15.0 || ^26.0.0`. Check `node --version` and the resolved CLI path. Install a supported runtime in an isolated prefix if needed; do not change a system-wide runtime as part of troubleshooting.

## Pending recovery

`recoveryRequired: true` means a transaction journal exists. Diagnostics do not recover it. Do not remove the journal or registry files. Use the matching supported application build and follow [Transactions and Recovery](TRANSACTIONS-AND-RECOVERY.md); collect a local backup before any separately authorized maintenance action.

## Invalid or unsupported metadata

The compatibility probe is bounded and read-only. It identifies missing, malformed, oversized, linked, unsupported, and pending-journal states, but it is not a full package integrity check. Do not interpret an unknown schema as zero packages. Use a compatible build or preserve the data for investigation.

## Safe upgrade rehearsal

Build or obtain a package tarball, install it into an isolated npm prefix, and set `SKILL_MANAGER_HOME` to a new synthetic directory. Run `--version`, `help`, `doctor`, core-only setup preview/apply, package listing, and runtime/admin MCP checks there. Do not point the rehearsal at the owner's private data home or rewrite harness configuration.
