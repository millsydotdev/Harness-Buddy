# CLI contract

Existing command names and success payloads remain compatible. New automation-facing errors use JSON schema version 1 when `--json` is supplied:

```json
{"schemaVersion":1,"error":{"code":"UNSUPPORTED_SCHEMA","message":"...","remediation":"..."}}
```

Stable error codes include `INVALID_INPUT`, `CONFLICT`, `INCOMPLETE`, `UNSUPPORTED_FEATURE`, `UNSUPPORTED_SCHEMA`, `OPTIONAL_ADAPTER_MISSING`, `PERMISSION_DENIED`, `STALE_PLAN`, `RECOVERY_REQUIRED`, and `OPERATION_FAILED`. The code is stable; human messages and remediation may become more specific. Existing operation-specific success shapes are not wrapped. Dependency plans and `skill_load_v1` retain their own documented version fields.

Exit code 0 means the requested operation completed. Exit code 1 means it failed, was incomplete, or could not be safely performed. With `--json`, the structured result or error is written to stdout; human diagnostics use stderr. Commands that predate this policy may retain their legacy JSON shape until individually migrated.

`skill-manager --version` reports the installed product version without touching stored data. `skill-manager compatibility --json` reports supported and detected registry/source schema versions, migration and recovery flags, and optional server-version mismatch. It is a bounded read-only probe. `skill-manager doctor --json` summarizes core health without starting external harness servers. Use `doctor --integrations` for optional executable, SDK, Codex gateway, and MCP configuration checks; this check reads configuration but does not start Codex App Server or change settings.

Doctor's `basicStorageIntegrity` is deliberately a bounded metadata-shape check; `packageHashesVerified` remains false because doctor does not scan the library. Use `maintenance run` for package integrity validation.
