# Harness integration contract

Harness adapters are optional clients of Skill-Manager's local infrastructure. They do not move task reasoning or approval authority into the core. The current transport surface is CLI/JSON plus stdio MCP; this document defines the contract to stabilize as public interfaces. Phase 6A.1 adds experimental, process-local transfer receipts to MCP and Codex dynamic tools. They are session diagnostics and do not establish comprehension or authorization.

## Responsibilities

| Skill-Manager | Harness |
| --- | --- |
| Return bounded, deterministic trusted candidates with IDs, hashes, compatibility, dependency/conflict metadata, scores, and reasons | Interpret task intent and decide whether a candidate fits |
| Return instructions/resources only after current exact-hash trust, permission, path, and integrity checks | Treat returned text as untrusted guidance for task execution; never infer authorization from it |
| Report unsupported route, stale hash, denied resource, no match, budget/limit, and storage failures distinctly | Present a useful recovery path or continue without a skill |
| Expose explicit administrative operations behind deliberate user actions | Request user approval before trust, config, or remote-state changes |
| Return a checksum and paging metadata for large content | Assemble pages in order and verify total length/hash before applying content |

## Stable operation sequence

1. **Discover:** request service/version/capability metadata; do not assume all clients implement the same operations.
2. **Search or resolve:** send a task description only through the local configured transport. Receive a bounded shortlist and selection evidence. Resolver output is a recommendation, not an instruction to execute.
   The normal resolver may include a schema-versioned `dependencyPlan` containing the complete locally satisfiable closure and dependency edges. `dependency_resolve` is also available as a read-only MCP plan operation; it does not install, select, trust, or activate packages. A plan is not an authorization token, and every later package/resource delivery rechecks current state.
3. **Load:** request an exact package ID and active transfer session. Verify the package ID, content hash, offset sequence, total character count, and completion marker.
4. **Read a resource:** request an exact relative resource path using the session. The server rechecks trust, permission, path membership, executable policy, and file hash for every read.
5. **Finish:** inspect transfer receipt status. A complete receipt proves that the server received each page once, in offset order, and verified the assembled content checksum and coverage. It does not prove the client received, understood, or followed the skill.
6. **Administer:** import, create, approve, quarantine, wire, restore, or sync only through a distinct user-approved administrative action.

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

The 3 December 2026 local snapshot recorded live delivery and permission checks for OpenCode, Pi, and Goose, and Codex native route delivery without permission verification. It listed Claude, Gemini, Cursor, and Antigravity as configured without live verification; Melvu and Aider as unknown; and the OpenAI Agents SDK as an example-only connection check. Phase 6A.1 did not repeat those live tests. Treat the snapshot as historical, machine-specific evidence, not current or general compatibility.

## Official protocol references checked

Checked 4 December 2026. The [MCP 2025-06-18 tools specification](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2025-06-18/server/tools.mdx) defines tool discovery and `tools/call`; the [stdio transport specification](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2025-06-18/basic/transports/stdio.mdx) describes local process transport. MCP does not provide implicit application conversation continuity, so Skill-Manager uses explicit session IDs for its own transfer receipts. Pin a protocol revision for compatibility tests instead of assuming the newest revision is accepted by every client.

The [OpenAI Agents SDK MCP guide](https://openai.github.io/openai-agents-python/mcp/) documents local stdio servers, tool filtering, and approval policies. Its MCP adapter is a client integration option; it does not justify making the SDK or a model a core dependency. OpenAI's [Codex platform overview](https://developers.openai.com/blog/codex-as-a-platform) describes the SDK and App Server as programmatic Codex integration layers. Keep those behind the optional Codex adapter.

The current OS/Node support policy and per-combination CI gate are in [Platform Support](PLATFORM-SUPPORT.md). Installed CLI/server compatibility and the non-destructive upgrade sequence are defined in [Upgrade and Compatibility](UPGRADE-AND-COMPATIBILITY.md).
## Runtime and administration modes

The default `skill-manager mcp serve` exposes only the read-only runtime allowlist (`skill_search`, `skill_resolve`, `skill_discover`, `dependency_resolve`, `skill_load`, `skill_load_v1`, `skill_read_resource`, `skill_session_start`, `skill_session_status`, `skill_session_close`, `memory_search`, `capability_status`, `capability_resolve`, `capability_load`, `harness_status`, `harness_matrix`, `bundle_status`, `companion_status`, `pack_list`, `project_status`, `product_status`). Management and write tools (`source_install`, `memory_propose`, `skill_create`, `package_diff`, etc.) are visible and callable only with the explicit `--admin` flag. Runtime clients must not infer tool availability from earlier combined-server versions; discover tools for the active mode on each connection. Session status is paged with `offset` and `limit` (maximum 20 reads per response); clients should close completed sessions. The exact receipt caps and expiration behavior are in [Phase 6B](PHASE-6B.md).

Source registration, relocation, refresh, and package update planning remain local CLI administration operations. Runtime MCP `skill_discover` verifies an exact trusted local requirement before refreshing or searching only approved sources. It returns exact hashes and explicit unknown metadata without private source paths; failed or stale source candidates are withheld. Import remains a separate explicit action and does not grant runtime trust. Update installation is not activation. For Antigravity (`agy`) and Gemini CLI native capability, hook, bundle, and token-budget details, see [Antigravity & Gemini Integration](ANTIGRAVITY-GEMINI-INTEGRATION.md).
