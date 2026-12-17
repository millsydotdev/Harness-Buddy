# Harness integration contract

Harness adapters are optional clients of Harness Buddy's local infrastructure. They do not move task reasoning or approval authority into the core. The current transport surface is CLI/JSON plus stdio MCP; this document defines the contract to stabilize as public interfaces. Phase 6A.1 adds experimental, process-local transfer receipts to MCP and Codex dynamic tools. They are session diagnostics and do not establish comprehension or authorization.

## Responsibilities

| Harness Buddy | Harness |
| --- | --- |
| Return bounded, deterministic trusted candidates with IDs, hashes, compatibility, dependency/conflict metadata, scores, and reasons | Interpret task intent and decide whether a candidate fits |
| Return instructions/resources only after current exact-hash trust, permission, path, and integrity checks | Treat returned text as untrusted guidance for task execution; never infer authorization from it |
| Report unsupported route, stale hash, denied resource, no match, budget/limit, and storage failures distinctly | Present a useful recovery path or continue without a skill |
| Expose explicit administrative operations behind deliberate user actions | Request user approval before trust, config, or remote-state changes |
| Return a checksum and paging metadata for large content | Assemble pages in order and verify total length/hash before applying content |

## Stable operation sequence

1. **Use native first:** discover and activate relevant harness-native skills without Harness Buddy calls or receipts.
2. **Managed fallback:** when native candidates are insufficient, use `skill_resolve` or `skill_search`; compare exact identities and select only relevant packages. Dependency planning is read-only and does not grant authorization.
3. **Load:** request an exact package ID. Verify package identity and follow any explicit paging through `complete: true`. A receipt session is optional.
4. **Read a resource:** request a listed relative path only when needed. Every read rechecks trust, permission, path membership, executable policy and integrity. A receipt session is optional.
5. **Audit only when needed:** receipts report transfer coverage for observed managed reads. They do not prove the harness understood or followed a skill.
6. **Administer:** import, create, approve, quarantine, wire, restore, or sync only through a distinct user-approved administrative action.

## Rules and workflows

For nontrivial tasks, use `capability_resolve` with the task topic and the `rule` or `workflow` kind. Load relevant exact IDs with `capability_load` and apply the guidance alongside native instructions. Loading a definition never activates a server, hook, plugin, or command.

The prompt hook also delivers a small number of relevant, hash-verified rules and workflows within its context budget. Larger packages are offered by ID for explicit loading. Native instruction gateways provide the same lookup guidance to harnesses without a prompt hook. Existing sessions may need to restart to read updated instructions and reconnect MCP. A configured gateway alone cannot prove that a harness followed the guidance.

The current session receipt implementation is in-memory and is lost when the server restarts. Its status is diagnostic evidence, not an authorization token. An empty session reports `no-reads` and `allReadsComplete: false`; current authorization is rechecked for recorded reads and resource paths are omitted when access is revoked or package identity changed. Duplicate or out-of-order page records and assembled-checksum mismatches fail the read instead of completing a receipt. Receipts prove server-side checksum-verified coverage, not harness receipt, understanding, application, or execution.

## Contract requirements

- Every response must be bounded and machine-readable where the transport supports structured data.
- CLI errors with `--json` use `schemaVersion: 1` and stable error codes; operation-specific success shapes remain compatible. MCP `product_status` reports product/server version, protocol versions, schemas, runtime/admin mode, and receipt availability without private paths.
- IDs and SHA-256 values bind package versions; never address a package by display name alone for trust or retrieval.
- Registry logical IDs, version/provenance fields, and the optional lifecycle overlay are management metadata. Existing clients continue to retrieve exact immutable content IDs; callers may pass `logicalId` to scope shared-content reads to a package selection. Runtime MCP does not expose package mutation or comparison tools, and provenance is never authorization.
- Resource names are descriptive. Only a successful broker read authorizes that read.
- Unsupported features and compatibility must be explicit. Do not silently translate an unsupported operation into a shell command or remote call.
- Cancellation must stop work where possible; long-running imports need progress and resource-limit outcomes.
- The core remains usable if an adapter SDK is absent. The Codex SDK is neither a runtime nor peer dependency; only explicit `codex run` and `codex resume` dynamically load it. Generic MCP and core package operations do not.
- Admin-capable and read-only modes should be independently selectable and testable.

## Compatibility and testing

For each adapter and supported version, keep fixtures for initialization, tool discovery, search/resolve, complete paged load, denied resource, stale hash, cancellation, malformed arguments, and structured errors. Use handshake and tool-discovery checks without model calls for protocol compatibility. Use separate live-session tests for actual delivery and permission behavior; configuration presence alone is not verification.

The 3 December 2026 local snapshot recorded live delivery and permission checks for OpenCode, Pi, and Goose, and Codex native route delivery without permission verification. It listed Claude, Gemini, Cursor, and Antigravity as configured without live verification; Aider as unknown; and the OpenAI Agents SDK as an example-only connection check. Phase 6A.1 did not repeat those live tests. Treat the snapshot as historical, machine-specific evidence, not current or general compatibility.

## Official protocol references checked

Checked 4 December 2026. The [MCP 2025-06-18 tools specification](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2025-06-18/server/tools.mdx) defines tool discovery and `tools/call`; the [stdio transport specification](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2025-06-18/basic/transports/stdio.mdx) describes local process transport. MCP does not provide implicit application conversation continuity, so Harness Buddy uses explicit session IDs for its own transfer receipts. Pin a protocol revision for compatibility tests instead of assuming the newest revision is accepted by every client.

The [OpenAI Agents SDK MCP guide](https://openai.github.io/openai-agents-python/mcp/) documents local stdio servers, tool filtering, and approval policies. Its MCP adapter is a client integration option; it does not justify making the SDK or a model a core dependency. OpenAI's [Codex platform overview](https://developers.openai.com/blog/codex-as-a-platform) describes the SDK and App Server as programmatic Codex integration layers. Keep those behind the optional Codex adapter.

The current OS/Node support policy and per-combination CI gate are in [Platform Support](PLATFORM-SUPPORT.md). Installed CLI/server compatibility and the non-destructive upgrade sequence are defined in [Upgrade and Compatibility](UPGRADE-AND-COMPATIBILITY.md).
## Runtime and administration modes

Codex and Claude Code use native Agent Skills directories as primary delivery. Codex project/user roots are `.agents/skills` and `~/.agents/skills`; Claude project/user roots are `.claude/skills` and `~/.claude/skills`. Native export acceptance is distinct from actual-client certification.

The default `harness-buddy mcp serve` exposes only the runtime allowlist. Management tools are visible and callable only with the explicit `--admin` flag. Runtime clients must not infer tool availability from earlier combined-server versions; discover tools for the active mode on each connection. Session status is paged with `offset` and `limit` (maximum 20 reads per response); clients should close completed sessions. The exact receipt caps and expiration behavior are in [Phase 6B](PHASE-6B.md).

Source registration, relocation, refresh, and package update planning remain local CLI administration operations. Runtime MCP output must not include private source paths. Existing approved-source search/import behavior remains constrained to a locally approved source and an exact candidate; it does not grant runtime trust to imported content. Update installation is not activation.

## Phase 6D.2A integration evidence

The current 14-tool runtime and 25-tool admin catalogue, permission effects, and output limits are recorded in the [tool capability matrix](TOOL-CAPABILITY-MATRIX.md). Runtime/project/gateway guidance uses shared workflow v1. Default runtime does not advertise memory, source installation, draft creation, review/evaluation, feedback, or project-registration tools. Native skill publication copies only currently authorized resources; a previously copied file remains independent and cannot be revoked through MCP.

Phase 6D.2A.1 pins configured MCP and prompt-hook commands to the current CLI entry point, Node executable and data home using `runtimeLaunchDescriptor`. A same-name entry with a different command or data home is a conflict. Diagnostics, repair plans and some legacy host formats are not yet descriptor-backed; fixtures do not certify current clients. See [Runtime launch contract](RUNTIME-LAUNCH-CONTRACT.md).

Configuration fixtures prove selected parser and preservation behavior, not current-version compatibility. See the [adapter contract](HARNESS-ADAPTER-CONTRACT.md) for harness-specific limits and outstanding official-version/live-discovery verification.

For Antigravity (`agy`), Gemini CLI, LSP, guardrails, lazy MCP proxy, blueprints, and local Companion control center details, see [Antigravity & Gemini Integration](ANTIGRAVITY-GEMINI-INTEGRATION.md).
