# Upgrade and compatibility

1. Identify the command and version actually selected by the shell: `command -v skill-manager` on POSIX or `where.exe skill-manager` on Windows, then run that path with `--version --json`. Check for duplicate paths and MCP configurations that pin an older absolute executable. Compare both the semantic version and embedded build ID.
2. Run that executable's `compatibility --json` and `doctor --json` against the selected data home. These commands inspect schema headers and transaction-journal presence without invoking registry recovery or migration. An unsupported newer schema is left unchanged and normal package operations fail closed.
3. Install the locally prepared tarball in an isolated prefix and point `SKILL_MANAGER_HOME` at a synthetic fixture first. Verify `--version`, help, `doctor`, core-only guided setup, package listing, and runtime/admin MCP behavior there. No automatic update fetch or install is performed.
4. Before upgrading a real data home, preserve a verified local backup and keep the old executable available. Start the new version against the existing data home only after its compatibility report supports the stored schema. Registry migration, when required, runs through the existing recoverable registry publication mechanism.
5. Update an MCP command only after reviewing the exact old and new executable paths and arguments. Apply that change explicitly in the harness. Restart the MCP process and call `product_status` to verify the running server version and schema compatibility.
6. If upgrade fails, stop writers. Keep the journal, registry, and package trees intact; start the matching new version to recover a pending journal. Do not point an older binary at a newer registry and do not restore a backup in place. Rollback to an old binary is safe only when the current data schema remains within its supported range; otherwise restore into a separate data home and recover packages deliberately.

For a locally prepared tarball, stage it before deciding whether to change the real installation:

```sh
stage="$(mktemp -d)"
npm install --prefix "$stage/prefix" ./skill-manager-0.1.0.tgz
"$stage/prefix/node_modules/.bin/skill-manager" --version --json
"$stage/prefix/node_modules/.bin/skill-manager" compatibility --json
```

The candidate compatibility command reads only bounded schema metadata from the currently selected `SKILL_MANAGER_HOME`; it does not migrate, recover, or repair it. Use it only when you intend to inspect that local registry. To isolate the rehearsal, set `SKILL_MANAGER_HOME` to a new synthetic data home. Review all reported Node/schema/recovery facts, then separately inspect any absolute executable paths in harness MCP configuration. Preserve both installations until the owner has approved a specific configuration change.

`compatibility --server-version <version>` compares a known MCP server version with the current CLI package. `product_status` returns bounded product/server versions, supported schemas, registry compatibility, runtime/admin mode, and receipt/tool availability without private paths or registry records. It does not claim that an external MCP client has negotiated a particular protocol beyond the server's advertised supported versions.
