# Native integration architecture

## Product boundary

Skill-Manager owns package identity, trust, selection, deterministic discovery, permission checks, native publication and transfer telemetry. The harness owns reasoning, activation decisions and task execution. The core does not require a model, embeddings, cloud account or AI SDK.

| Mechanism | Meaning | Evidence currently exposed |
| --- | --- | --- |
| Native skill directory | Standards-compatible `skill-name/SKILL.md` plus permitted relative resources in a harness discovery root | A published file tree is not evidence the harness indexed it |
| Native activation | Harness chooses or explicitly loads a native skill | Record only when the client exposes an observable event |
| External provider | Harness-documented API that supplies skills dynamically | No provider API is assumed by this milestone |
| Native filesystem | Harness reads package files after discovery | Independent copies cannot be revoked by Skill-Manager |
| Prompt hook | Optional context recommendation at prompt submission | Advisory delivery only; not a native activation record |
| Pre/post/completion hook | Harness lifecycle event | Adapter inventory must document the specific supported events |
| MCP | Managed search and permission-checked instruction/resource retrieval | Receipts are optional diagnostics; reads remain authorized per call |
| CLI | Local fallback and administration | Never a replacement for a working native loader |

Native packages use the open Agent Skills directory format. Current reference routes are Codex user/project skill directories and Claude Code user/project skill directories. Codex and Claude use separate user roots, while Codex, Gemini CLI and Goose may share `.agents/skills`; shared destination ownership is keyed by the physical target in catalogue planning. See [native catalogue behavior](NATIVE-CATALOGUE.md).

## Delivery evidence

Discovery, recommendation, activation, instruction transfer, resource transfer, application and task outcome are separate events. A successful metadata search is not a load. A complete MCP transfer is not proof of comprehension or application. A native client may report only activation and may not expose byte-complete delivery.

## Reference adapter inventory

| Harness | Native route | Managed route | Current milestone evidence |
| --- | --- | --- | --- |
| Codex | Agent Skills directory; project `.agents/skills`, user `~/.agents/skills` | MCP and optional prompt hook | Synthetic and packed fixtures; live client discovery is recorded separately in Phase 6N.1 |
| Claude Code | `.claude/skills` directories | MCP and optional prompt hook | Synthetic and packed fixtures; live client discovery is recorded separately in Phase 6N.1 |
| Gemini CLI, Goose | Shared Agent Skills roots where supported | Harness-specific MCP configuration | Adapter inventory only; no universal live-compatibility claim |
| OpenCode, Pi, Cursor, Antigravity, Melvu | Adapter-specific native roots | Optional MCP where documented | Existing wiring support is not certification of current client behavior |

The native route should work when MCP is stopped. MCP may extend discovery and provide permission-checked updates, but it is not a prerequisite for native activation.
