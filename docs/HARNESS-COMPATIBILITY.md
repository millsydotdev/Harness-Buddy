# Harness compatibility

| Harness | Installed / detected | Connected | Live verification | Shared mechanism |
|---|---|---|---|---|
| Codex CLI / app | Yes | Yes; user-level gateway and prompt hook | Yes; actual personal skill delivery recorded in local hook telemetry | Native hook, resolver, SDK/App Server |
| Claude Code | Yes | Yes; user-level stdio server entry | No | MCP server plus native personal gateway skill |
| Gemini CLI | Yes | Yes; user-level stdio server entry | No | MCP server plus native personal gateway skill |
| OpenCode | Yes | No MCP entry | No | Native personal gateway skill; current CLI add command is not global-capable |
| Pi | Yes | No MCP entry | No | Native personal gateway skill |
| Antigravity | App present | No MCP entry | No | Native personal gateway skill in the documented global path and shared `.agents/skills` |
| Melvu | Yes | No MCP entry in the app | No | Native personal gateway skill installed; MCP server can be imported in its connectors hub |
| Cursor | Skill root present | No MCP entry | No | Native personal gateway skill |
| Goose / Aider | Binaries detected | No | No | MCP/CLI route to be verified per installed version |
| OpenAI Agents SDK | SDK package not installed | No | No | Adapter not implemented |
| Custom | Environment marker only | No | No | Unsupported |

Installed, detected, connected, and live-verified are separate states. Claude Code and Gemini CLI have user-level MCP entries pointing to the installed global CLI. The MCP protocol and trusted personal skill load were verified against that installed CLI, but no normal Claude, Gemini, or Melvu model session was run. The Melvu skill file is present in its native skill directory; the app itself was not available to the UI tools, so its display and connector-hub import remain unverified. Codex consolidation is reversible and preserves native files; its applied transaction and rollback manifest are documented in [the Phase 6 harness plan](PHASE6-HARNESSES.md).

The source skill inventory covered 4,614 package instances across the installed roots. The central library now contains 1,753 unique packages; 141 were newly added from that inventory, 53 invalid or secret-bearing packages were excluded, and the established runtime approval set was left intact. The two additional records are versions of the new personal gateway. Imported packages remain untrusted unless already covered by exact hash-bound runtime approvals. One small, hash-identical `skill-manager-personal` gateway package is exposed in native skill roots; the full catalogue is not copied into each harness.

The native catalogue has no documented global overflow-disable switch. Codex guidance recommends concise skill descriptions because descriptions enter startup context and may be shortened when many are installed ([OpenAI guidance](https://developers.openai.com/blog/rethinking-skills-and-prompts-for-gpt-6-astra)). Exact-hash per-skill consolidation is the supported control used here; an on-demand shared catalogue remains the long-term route for millions of records.
