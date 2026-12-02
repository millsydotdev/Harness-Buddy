# Phase 6 — Universal harness integration

## Shared adapter boundary

The first shared surface is `skill-manager mcp serve`, a read-only stdio MCP server. It exposes bounded skill search and resolution, hash-verified trusted instruction loading, and separately permission-checked resource reads. It supports MCP's 2025 initialize handshake and the 2026 stateless discovery flow. Protocol-level tests pass; real client sessions remain required before any harness is marked verified.

All adapters use the same local registry, package hashes, resolver, context budget, and permissions. Native formats handle discovery and lifecycle behavior; MCP carries shared library operations when useful. Only a small, hash-identical personal gateway skill is mirrored into native skill roots; full package contents remain centralized. Scoped memory and evaluations are later shared operations; the current MCP server does not expose them.

## Harness investigation

`installed` means the harness executable or SDK is available. `connected` means its configuration points at the shared server. `live verified` means an actual harness session retrieved a personal trusted skill and observed permission behavior. These are separate states; protocol tests alone do not verify a harness adapter.

| Harness | Supported route | Current status |
|---|---|---|
| Codex CLI / app | Native `UserPromptSubmit` hook and shared local resolver; optional MCP for on-demand operations | Connected. Real personal-skill delivery observed in hook telemetry; consolidation applied with rollback transaction `2026-12-02T04-32-38.529Z-1rlse8`. |
| Claude Code | Native skills/hooks plus stdio MCP | User-level MCP entry points to the installed global CLI; personal gateway skill installed. No normal Claude session run. |
| Gemini CLI | Native skills/hooks plus stdio MCP | User-level MCP entry points to the installed global CLI; personal gateway skill installed. No normal Gemini session run. |
| OpenCode | Native skills and stdio MCP | Personal gateway skill installed. Installed CLI rejected the documented global add flag; no OpenCode config was changed. |
| Pi | Native skills and stdio MCP | Personal gateway skill installed; MCP connection not configured. |
| Antigravity | Native skills and MCP | Personal gateway skill installed in the documented global skill directory; shared `.agents/skills` also exposes it. No app session run. |
| Melvu | Native skills and MCP connectors hub | Personal gateway skill installed in its native skill directory. The global CLI's MCP server is ready to import through Melvu's connectors hub; app UI was unavailable for live verification. |
| Goose / Aider | MCP or CLI where supported by the installed version | Detected; not connected or verified. |
| OpenAI Agents SDK | Official SDK MCP client/server integration | SDK adapter not implemented or verified. |

The tested `skill-manager` 0.1.0 package is installed globally as a packed package, separate from the development checkout. Claude Code and Gemini CLI have user-level MCP entries. No normal model session was run in those harnesses, and Melvu still needs the server imported from its connectors hub. No Melvu config or existing server entry was opened or modified.

## Remaining Phase 6 work

1. Run normal sessions through Claude Code and Gemini CLI and confirm retrieval of `skill-manager-personal`.
2. Import the existing Skill-Manager MCP server in Melvu's connectors hub, then verify it in a Melvu session.
3. Add reversible MCP configuration for OpenCode and Pi using their installed versions' supported interfaces.
4. Verify the personal skill in Antigravity and other native skill hosts.
5. Add the OpenAI Agents SDK adapter when its dependency is intentionally installed.
6. Verify Goose and Aider individually; report only tested connections as live-verified.

## Primary references

- [Claude Code Skills](https://code.claude.com/docs/en/skills) and [Hooks](https://code.claude.com/docs/en/hooks)
- [Antigravity skills](https://antigravity.google/docs/skills)
- [Gemini CLI skills](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/skills.md) and [hooks](https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md)
- [OpenAI Agents SDK skills](https://openai.github.io/openai-agents-python/sandbox_agents/) and [MCP](https://openai.github.io/openai-agents-python/mcp/)
- [Melvu features](https://melvu.app/features)
- [OpenCode skills](https://opencode.ai/docs/skills) and [MCP](https://opencode.ai/docs/mcp-servers/)
- [Pi extensions](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/extensions.md)
- [Goose extensions](https://goose-docs.ai/docs/getting-started/using-extensions/)
- [Aider conventions](https://aider.chat/docs/usage/conventions.html)
- [MCP lifecycle and discovery](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/server/discover.mdx), [tools](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/server/tools.mdx), and [stdio transport](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/basic/transports/stdio.mdx)
