# Phase 6 — Universal harness integration

Historical compatibility notes below reflect checks recorded on 3 December 2026. Phase 6A.1 did not rerun live harness sessions; use the evidence type and date when interpreting each status.

## Shared adapter boundary

The shared surface is `skill-manager mcp serve`, a stdio MCP server. It exposes bounded trusted skill search and resolution, hash-verified instruction loading, separately permission-checked resource reads, harness-authored skill creation and static review, approved-source search and exact-candidate import, approved-memory search, and pending memory proposals. `skill_create` accepts instructions plus up to 32 validated UTF-8 text resources (100 KB total), so a draft can include references and templates while remaining a complete package. The harness supplies the AI authoring; Skill-Manager stores and validates the package, then leaves new content hashes runtime-untrusted for explicit local approval. Sources must be explicitly approved through the local CLI before the harness can search them. It supports MCP's 2025 initialize handshake and the 2026 stateless discovery flow. Protocol tests verify delivery through MCP; only actual harness sessions can be marked live-verified.

Native formats handle skill discovery; MCP carries shared library operations when available. FTS5 returns at most 20 trusted metadata candidates, and the harness AI compares those candidates by meaning before loading selected IDs. Skill-Manager does not call a separate ranking model. Only a small, hash-identical personal gateway skill is mirrored into native skill roots; Gemini and Codex share `~/.agents/skills` to avoid creating another Gemini-specific copy. An existing same-name skill in `~/.gemini/skills` is preserved; Gemini reports that it is shadowed by the shared copy. Full package contents remain centralized. Memory is kept in a separate local SQLite file and is never synced. MCP can propose summaries, but only approved entries are searchable; approval and deletion happen through the local CLI.

Context token counts are estimates based on UTF-8 size and Unicode code points, not tokenizer output. Hook limits are applied to the complete rendered injected text, including its heading and access details.

## Harness investigation

`installed` means the harness executable or SDK is available. `detected` means Skill-Manager found a harness environment. `connected` is true only when a supported native skill route is present or the Codex gateway is configured. `mcpConfigured` reports whether a Skill-Manager entry was found in the inspected client config files; false applies only to those inspected files, and does not claim the server started or the harness used it. `connection-unknown` means the relevant route was not confirmed. `live-verified` requires an actual session to retrieve a trusted skill and confirm delivery. Protocol tests alone do not verify a harness adapter.

| Harness | Supported route | Current status |
|---|---|---|
| Codex CLI / app | Native prompt hook, shared resolver, and stdio MCP | Native project skill delivery was observed in an ephemeral read-only CLI session on 3 December 2026; see the [session record](HARNESS-VERIFICATION.md). This verifies that skill, not every route or resource permission. |
| Claude Code | Native skills, `UserPromptSubmit` context hook, and stdio MCP | Setup configures the user hook and MCP entry. Isolated Ollama sessions did not load the requested skill; Claude remains unverified for live delivery. |
| Gemini CLI | Native skills, `BeforeAgent` context hook, and stdio MCP | Uses the shared `~/.agents/skills` root for its native personal guide. Existing same-name skills in `~/.gemini/skills` remain untouched and may be shadowed. MCP connections remain gated by Gemini's trusted-workspace setting; `mcpConfigured` checks settings presence only. |
| OpenCode | Native skills and stdio/HTTP MCP | Live local-model MCP delivery and allowed/denied resource reads were verified on 3 December 2026. The disposable project config used the V1 format required by installed version 1.18.35. |
| Antigravity | Native skills and stdio MCP; plugins can bundle skills, MCP, agents, rules, and hooks | Native skill delivery and MCP configuration are detected. A plugin is optional packaging for the shared library route; see [official plugin format](https://antigravity.google/docs/build-plugins/). |
| Melvu | Native skills and MCP connectors hub | Native skill delivery is detectable. Hub connection is not inspected. |
| Pi | Native skills and stdio/HTTP MCP | Live local-model MCP delivery and allowed/denied resource reads were verified on 3 December 2026 in an isolated Pi config. |
| Cursor | Native skills and stdio/HTTP MCP | Native skill delivery is detectable. `mcpConfigured` inspects the user MCP file and current workspace `.cursor/mcp.json`. |
| Goose | Shared Agent Skills root and stdio MCP extension | Live local-model MCP delivery and allowed/denied resource reads were verified on 3 December 2026. The shared native guide is also discovered under `~/.agents/skills`. |
| Freebuff Desktop / CLI | Native `.agents/skills`, project `AGENTS.md` rules, and stdio MCP from `.agents/mcp.json` | `harness connect freebuff` writes the shared `~/.agents/mcp.json`. Desktop keeps approvals and connection state in `~/.freebuff/mcp.json`, so the server shows as needing approval until the user runs it in Integrations → Custom. Not live-verified. |
| Aider | No documented native MCP config | Executable detection is reported; no client connection status is inferred. |
| OpenAI Agents SDK | Local stdio MCP client/server integration | The earlier 8-tool allowlist was discovered with SDK 0.26.2 and MCP 2.3.0 in a temporary environment. The updated 12-tool allowlist and session workflow were not rechecked with the SDK. No model session or skill instruction delivery was run. See [OpenAI Agents SDK examples](OPENAI-AGENTS-SDK.md). |

Status inspection is read-only. Explicit setup through `init` or `harness connect --all` updates supported native skill links, Claude/Gemini prompt hooks, and inspected MCP settings while preserving unrelated entries. Melvu's connector hub and Aider's unsupported MCP surface remain unknown. Only the user and current-workspace files listed above are checked; a missing result does not rule out machine-wide settings. A configured entry is not a live verification claim.

Use the repeatable [harness verification procedure](HARNESS-VERIFICATION.md) to distinguish temporary-directory adapter tests, native discovery, MCP connection, and live skill delivery.

### Freebuff setup

Freebuff reads `.agents/mcp.json` from the project, its parent, and the home directory. Later files win, so the home file overrides a project entry with the same name. `skill-manager harness connect freebuff` writes the `skill-manager` stdio server to `~/.agents/mcp.json` and links the personal gateway skill into `.agents/skills`. `init` and `harness connect --all` include the same MCP entry.

Freebuff Desktop loads native skills from the project `.agents/skills` directory only; the home `~/.agents/skills` root is read by the Freebuff CLI, not by Desktop. `harness connect freebuff --project <path>` and `init --project` install the personal gateway into the project automatically. They also write the gateway to Freebuff's own personal skill store at `~/.freebuff/skills/skill-manager-personal.md`, which the app's local skill list and account import read. Other managed skills use `catalogue select <logical-id> <content-id>`, `catalogue plan freebuff --project <path> --save`, and `catalogue publish freebuff --project <path> --plan <id> --apply`. A project skill runs as `/name` in a new chat.

The Settings → Skills panel lists account skills, not project skills. Desktop imports personal skills from `~/.freebuff/skills`, `~/.claude/skills`, and `~/.agents/skills` when it syncs the signed-in account, and materializes them under `~/.config/freebuff-desktop/account-skills`. Without that sync the panel stays empty even when project skills load in chats.

Freebuff Desktop reads `~/.agents/mcp.json` but starts nothing until the server is approved. Open **Integrations → Custom**, select the `skill-manager` server, choose **Review**, then **Run it and show me its tools**, and enable the tools the agent may use. Desktop writes its own approvals to `~/.freebuff/mcp.json`; removing the server there also removes the shared entry. Project instruction files are off by default in Desktop, so enable them before `AGENTS.md` guidance is applied.

### Melvu connector setup

Skill-Manager links the personal gateway skill into Melvu's native skill directory. The local `harness list` command does not inspect Melvu's connectors hub, so it cannot report whether the MCP server has been imported there. In Melvu, open the connectors hub and import the existing `skill-manager` MCP server configuration if it is listed. Otherwise add a local stdio server using the executable returned by `command -v skill-manager` and arguments `mcp serve`. Then verify the Skill-Manager tools appear in the project session. Melvu documents both native skills and importing existing MCP servers in its [features guide](https://melvu.app/features).

## Remaining Phase 6 work

1. Inspect each harness's MCP settings through a read-only, version-specific route before reporting connection state.
2. Run real sessions through each installed harness and confirm trusted skill delivery before marking it live-verified.
3. Keep client configuration changes separate from status inspection and require explicit authorization before applying them.

## Primary references

- [Claude Code Skills](https://code.claude.com/docs/en/skills) and [Hooks](https://code.claude.com/docs/en/hooks)
- [Antigravity skills](https://antigravity.google/docs/skills)
- [Gemini CLI skills](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/skills.md) and [hooks](https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md)
- [OpenAI Agents SDK skills](https://openai.github.io/openai-agents-python/sandbox_agents/) and [MCP](https://openai.github.io/openai-agents-python/mcp/)
- [Melvu features](https://melvu.app/features)
- [OpenCode skills](https://opencode.ai/docs/skills) and [MCP](https://opencode.ai/docs/mcp-servers/)
- [Cursor MCP](https://cursor.com/guides/coding-agent-mcp)
- [Antigravity MCP](https://antigravity.google/docs/mcp)
- [Pi MCP](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md)
- [Goose configuration](https://goose-docs.ai/docs/guides/config-files/)
- [Goose extensions](https://goose-docs.ai/docs/getting-started/using-extensions/)
- [Aider conventions](https://aider.chat/docs/usage/conventions.html)
- [MCP lifecycle and discovery](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/server/discover.mdx), [tools](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/server/tools.mdx), and [stdio transport](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/basic/transports/stdio.mdx)
