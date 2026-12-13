# Upgrade and compatibility

1. Identify the command and version actually selected by the shell: `command -v harness-buddy` (or the legacy `skill-manager` alias) on POSIX or `where.exe harness-buddy` on Windows, then run that path with `--version --json`. Check for duplicate paths with `doctor --installations --json` and inspect only the known Harness Buddy MCP stanza with `doctor --skill-manager-mcp --json`. Compare semantic version, build ID, executable, and arguments.
2. Run that executable's `compatibility --json` and `doctor --json` against the selected data home. These commands inspect schema headers and transaction-journal presence without invoking registry recovery or migration. An unsupported newer schema is left unchanged and normal package operations fail closed.
3. Install the locally prepared tarball in an isolated prefix and point `HARNESS_BUDDY_HOME` at a synthetic fixture first. Verify `--version`, help, `doctor`, core-only guided setup, package listing, and runtime/admin MCP behavior there. Compare the candidate build and schema range with the real data-home report before changing executable selection. No automatic update fetch or install is performed.
4. Before upgrading a real data home, preserve the complete data home, affected harness stanza, and project metadata with an owner-approved local snapshot method. Keep the old executable available. The built-in backup is a verified partial snapshot, not a full installation snapshot: it covers the registry, library, approved-source state and supported sidecars, but not the entire data home, active update-plan/transaction state, harness configuration, or external project files. Its integrity verification hashes every package file, so do not use it when that would inspect excluded package contents.

   ```sh
   harness-buddy maintenance backup --json
   harness-buddy maintenance backups --json
   harness-buddy maintenance verify <backup-id> --json
   ```

   Start the new version against the existing data home only after its compatibility report supports the stored schema. Registry migration, when required, runs through the existing recoverable registry publication mechanism.
   Use the built-in backup commands only when the selected compatible CLI can read the registry and copying/hashing every package is within the approved scope. The backup is not safe in-place restoration and does not capture external Codex/project configuration.
5. Update an MCP command only after reviewing the exact old and new executable paths and arguments. Pin the command to a supported Node executable and candidate CLI entry point; do not rely on an unrelated `node` found on PATH. Apply that change explicitly in the harness. Restart the MCP process and call `product_status` to verify the running server version, build ID, and schema compatibility. A configuration stanza is not evidence that a server is connected or running.
6. If upgrade fails, stop writers. Keep the journal, registry, and package trees intact; start the matching new version to recover a pending journal. Do not point an older binary at a newer registry and do not restore a backup in place. Rollback to an old binary is safe only when the current data schema remains within its supported range; otherwise restore into a separate data home and recover packages deliberately.

For a locally prepared tarball, stage it before deciding whether to change the real installation. Keep the current prefix and data home in place during this rehearsal:

```sh
stage="$(mktemp -d)"
npm install --prefix "$stage/prefix" ./harness-buddy-1.0.0.tgz
"$stage/prefix/node_modules/.bin/harness-buddy" --version --json
"$stage/prefix/node_modules/.bin/harness-buddy" compatibility --json
HARNESS_BUDDY_HOME="$stage/synthetic-data" "$stage/prefix/node_modules/.bin/harness-buddy" setup --guided --core-only
```

The candidate compatibility command reads only bounded schema metadata from the currently selected data home. `HARNESS_BUDDY_HOME` is preferred; existing `SKILL_MANAGER_HOME` values still work. It does not migrate, recover, or repair the registry. The isolated setup command above writes only to the temporary synthetic data home. Review all reported Node/schema/recovery facts, then separately inspect the exact Harness Buddy MCP executable and arguments. Preserve the old and staged installations until you finish the review. Do not silently switch to an empty library to clear an error. For an isolated Node install, invoke the candidate as `/absolute/path/to/node /absolute/path/to/prefix/node_modules/harness-buddy/dist/cli.js ...` so MCP startup cannot select another runtime through a shebang.

`compatibility --server-version <version>` compares a known MCP server version with the current CLI package. `product_status` returns bounded product/server versions, supported schemas, registry compatibility, runtime/admin mode, and receipt/tool availability without private paths or registry records. It does not claim that an external MCP client has negotiated a particular protocol beyond the server's advertised supported versions.
