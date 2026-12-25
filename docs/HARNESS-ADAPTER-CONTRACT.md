# Harness adapter contract

This is an implementation inventory, not a claim that each current harness release has been tested. The implementation targets advertised mechanisms and local fixtures. Current installed versions, official compatibility for each release, live discovery, permission semantics, and disconnect/repair behavior have not been certified in this milestone.

| Harness / route | Current implementation evidence | Scope and limitation |
| --- | --- | --- |
| Codex | MCP setup/status and disconnect in `src/harness.ts`; optional SDK/App Server in `src/codex.ts`; user gateway and prompt hook | Configuration fixtures and SDK-free core exist. No live all-version client discovery claim. |
| Claude Code | MCP JSON configuration and native skills/hooks in `src/harness.ts`, `src/capabilities.ts` | Fixture coverage only; project/user precedence and current settings semantics need official-version verification. |
| Gemini CLI | MCP configuration, skills/extensions and prompt hook | Fixture coverage only; current extension and MCP schema compatibility not certified. |
| OpenCode | MCP JSON configuration, native skills/tools/plugins, JSONC guard | JSONC requires manual merge in an existing JSONC case. Version-specific shapes and plugin execution limits remain. |
| Pi | MCP configuration and native skill target | Local fixture only; actual client discovery/version not verified. |
| Goose | Shared native skills target and generic MCP status where discoverable | Connector connection is not inspected as live protocol evidence. |
| Cursor | MCP configuration and native skills | Local fixture only; user/project scope precedence and current support not verified. |
| Antigravity | MCP configuration variants and native skills | agy CLI 1.6.4 native add/list and disabled/restored config observed in an isolated home. Desktop version family is separate; actual server startup, tool discovery/execution, skills, hooks and plugins remain unverified. |
| Aider | Detection/status only; no certified native skill or MCP setup route | Not implemented as a verified adapter. |
| OpenAI Agents SDK | Non-autonomous Python example and MCP check in `examples/openai-agents-sdk/` | Example is not a certified adapter; dependency/runtime setup and current SDK compatibility need verification. |
| Custom MCP client | Stdio MCP runtime/admin modes | Protocol behavior is locally tested with model-free reference clients, not every client implementation. |

## Shared adapter contract target

Each adapter should expose a reviewed runtime launch descriptor (executable/entry point, Node, arguments, version/build identity, data-home, mode, and config scope); preview/apply/disconnect/verify/repair operations; exact configuration identity and stale-state checks; and honest evidence fields. An adapter must not infer live connection from a file, native skill directory, or historical verification alone.

Each actual-client certification must record harness and version, Harness Buddy build, protocol, configuration identity, exact synthetic skill, timestamp, and observed discovery/load/resource operations. Do not claim revocation over independent native copies. Do not overwrite foreign same-name entries. Any broader permissions must remain opt-in.

## Next evidence needed

For every harness above, verify official current documentation and configuration parsing against its current version, then exercise install/detect/configure/disconnect/repair in disposable home and project roots. Add a model-free discovery command where the harness provides one. Treat fixture compatibility and live client certification as separate results. The full 12-harness matrix is scheduled in Phase 6D.2B.
