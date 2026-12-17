# CLI contract

Existing command names and success payloads remain compatible. New automation-facing errors use JSON schema version 1 when `--json` is supplied:

```json
{"schemaVersion":1,"error":{"code":"UNSUPPORTED_SCHEMA","message":"...","remediation":"..."}}
```

Stable error codes include `INVALID_INPUT`, `CONFLICT`, `INCOMPLETE`, `UNSUPPORTED_FEATURE`, `UNSUPPORTED_SCHEMA`, `OPTIONAL_ADAPTER_MISSING`, `PERMISSION_DENIED`, `STALE_PLAN`, `RECOVERY_REQUIRED`, and `OPERATION_FAILED`. The code is stable; human messages and remediation may become more specific. Existing operation-specific success shapes are not wrapped. Dependency plans and `skill_load_v1` retain their own documented version fields.

Exit code 0 means the requested operation completed. Exit code 1 means it failed, was incomplete, or could not be safely performed. With `--json`, the structured result or error is written to stdout; human diagnostics use stderr. Commands that predate this policy may retain their legacy JSON shape until individually migrated.

`harness-buddy --version` reports the installed product version without touching stored data. `harness-buddy compatibility --json` reports supported and detected registry/source schema versions, migration and recovery flags, and optional server-version mismatch. It is a bounded read-only probe. `harness-buddy doctor --json` summarizes core health without starting external harness servers. Use `doctor --integrations` for optional executable, SDK, Codex gateway, and MCP configuration checks; this check reads configuration but does not start Codex App Server or change settings.

`--version --json`, compatibility, doctor, and MCP `product_status` also report a package-embedded build ID. It combines the source revision captured at build time with a digest of shipped runtime modules, relevant package-manifest fields, and production dependency lock metadata. Compiled test files and development-only dependencies do not affect the ID. CLI and MCP import the same embedded value; runtime code does not run Git, and the ID contains no machine paths.

Interactive object results use a plain-text summary. Redirected commands preserve their established per-command output (object results remain JSON; legacy text commands remain text). `--json` explicitly selects JSON in either mode. Human formatting is presentation-only and does not change service payloads or operation exit codes. `help`, top-level `--help`, and group `--help` are registry-independent.

`status` is a local bounded dashboard. It does not make network requests or hash all package files. Unknown counts and cached-source freshness are identified rather than inferred. `setup --guided` previews by default and requires `--apply --plan-id <id>` for application. It supports core-only setup, selected local library roots, project guidance, and explicit Codex selection. A plan binds registry, discovery, project, and selected Codex configuration state; relevant changes invalidate it. Cross-file integration operations are not atomic. A failure reports completed and incomplete steps; retries require a fresh preview. The historical `init` flow remains broad and is not reinterpreted by guided setup.

`doctor --installations` or `compatibility --show-installation` explicitly reports the running CLI path, Node executable, PATH candidates, and duplicate executable count. It does not execute PATH candidates. `doctor --harness-buddy-mcp` reads only the exact Codex Harness Buddy MCP configuration section and reports the command and arguments with secret-like values redacted. Configuration presence is not observed live connectivity; compare the running server using MCP `product_status` after restarting it.

Read-only `packages show` and `packages versions` accept a display name only when it resolves to one logical package. Ambiguous names return exact identity choices; mutating lifecycle commands require exact IDs and plan IDs.

Doctor's `basicStorageIntegrity` is deliberately a bounded metadata-shape check; `packageHashesVerified` remains false because doctor does not scan the library. Journal inspection validates bounded transaction structure but does not validate package payload integrity or perform recovery. Use `maintenance run` for package integrity validation.
