# Harness compatibility

| Harness | Installed / detected | Connected | Live verification | Shared mechanism |
|---|---|---|---|---|
| Codex CLI / app | Yes | Yes; gateway, hook, App Server skill entry | Verified 3 Dec 2026 with a read-only ephemeral native-skill session; resource permissions not tested | Native hook, resolver, SDK/App Server; multi-skill turns can delegate independent research and review to configured native agents |
| Claude Code | Yes | Yes; native skill and MCP entry | Not live-verified. Isolated Ollama sessions did not load the requested skill; hosted auth status is logged out. MCP health check connected. | MCP server and native skill |
| Gemini CLI | Yes | Yes; shared native skill route; MCP disabled in untrusted workspaces | Delivery not live-verified; no auth method configured. CLI discovers the shared guide and reports an existing same-name Gemini-specific copy as shadowed; that copy is preserved. | Shared Agent Skills root and optional MCP |
| OpenCode | Yes | Yes; native skill and local MCP entry | Live-verified 3 Dec 2026 with local-model MCP delivery and allowed/denied resource reads. | Native skill and MCP |
| Pi | Yes | Yes; native skill and MCP entry | Live-verified 3 Dec 2026 with local-model MCP delivery and allowed/denied resource reads. Its list command also reports unrelated configured MCP failures. | Native skill and MCP |
| Antigravity | App present | Yes; native skill and MCP entry | Not verified; no CLI session route was available | Native skill and MCP |
| Melvu | Yes | Native skill linked; hub connection not inspected | Not verified; no CLI session route was available | Native skill and optional connectors hub; [setup steps](PHASE6-HARNESSES.md#melvu-connector-setup) |
| Cursor | App present | Yes; native skill and MCP entry | Not verified; `cursor-agent` CLI is absent | Native skill and MCP |
| Goose | Yes | `goose skills list` discovers the shared guide; MCP entry is configured | Live-verified 3 Dec 2026 with local-model MCP delivery and allowed/denied resource reads. | Shared Agent Skills root and MCP extension |
| Aider | Binary detected | Unknown; no documented native skill or MCP route | Not verified | No supported route identified |
| OpenAI Agents SDK | Not installed in host; smoke-tested in temporary environment (0.26.2) | Eight allowlisted tools discovered over local stdio MCP (MCP 2.3.0) | No model session | See [adapter example](OPENAI-AGENTS-SDK.md) |
| Custom | Environment marker only | No | No | Unsupported |

Installed, detected, connected, and live-verified are separate states. The private local verification record identifies the test skill and exact hash, route, harness version, timestamp, and whether resource permissions were checked. `harness list` marks a harness verified only while that recorded route remains configured. A configured MCP entry or native skill directory alone is not proof of live delivery. Read-only client checks on 3 December confirmed Skill-Manager connections in Claude Code, OpenCode, and Pi; Gemini reported MCP disabled because the workspace is untrusted, and Goose's CLI discovered its shared native skill. OpenCode's live check used a temporary V1 config because that installed build rejected the V2 provider shape. Goose, OpenCode, and Pi used local Ollama model sessions; no hosted model was used.

Codex multi-agent delegation requires the host's multi-agent feature and specialist roles to be enabled. Skill-Manager gives the lead agent ordered stage guidance and asks it to delegate independent, read-only research and final review when those roles are available; implementation stays coordinated in the lead. Other harnesses receive the skill guidance but may not support native agent delegation.

## Personal, global, and business scope

`skill-manager-personal` is the name of a small agent guide for using this owner's Skill-Manager library; “personal” is not a library scope. The globally installed `skill-manager` command is installed for this OS user and is separate from the development checkout. Its data home is also per-user, shared by that user's harnesses, not system-wide or company-wide. The current project scope applies to local memory isolation; there is no separate global-vs-personal library namespace. Business/team libraries, organization identity, membership/ACLs, policy inheritance, and shared business memory are not implemented. The optional private-repository sync is a single-owner package backup path, not a team workspace.

Project initialization on 3 December scanned 2,530 package instances: 2,499 were valid, 31 were excluded, and the scan reported 1,050 duplicate directories. Import added 0 packages and reported 1,040 duplicates. The registry contains 1,871 skill records, 1,435 runtime-trusted records, and no sync-approved records. Imported packages remain untrusted unless already covered by exact hash-bound runtime approvals. One small, hash-identical `skill-manager-personal` gateway package is exposed in native skill roots; the full catalogue is not copied into each harness.

The native catalogue has no documented global overflow-disable switch. Codex guidance recommends concise skill descriptions because descriptions enter startup context and may be shortened when many are installed ([OpenAI guidance](https://developers.openai.com/blog/rethinking-skills-and-prompts-for-gpt-6-astra)). Exact-hash per-skill consolidation is the supported control used here; an on-demand shared catalogue remains the long-term route for millions of records.
