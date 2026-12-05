# MCP tool capability matrix

The source of truth is the schema catalogue and runtime/admin profiles in `src/tool_catalog.ts`. `product_status` reports the same availability list in machine-readable form. The default `mcp serve` profile exposes 14 tools; `mcp serve --admin` exposes all 25. Admin mode is explicit and must not be enabled by routine harness setup.

| Tool | Profile | Permission / effect | Handler and output boundary |
| --- | --- | --- | --- |
| `skill_search` | Runtime | Read-only trusted search | FTS query or up to four grouped searches; bounded candidates. |
| `skill_resolve` | Runtime | Read-only deterministic selection | Resolver result with exact IDs and bounded metadata. |
| `dependency_resolve` | Runtime | Read-only exact dependency planning | `src/dependency_service.ts`; bounded plan; does not install/select/trust. |
| `skill_load` | Runtime | Requires active receipt and runtime trust | Legacy instruction text; bounded. |
| `skill_load_v1` | Runtime | Requires active receipt and runtime trust | Format-versioned package envelope; pages large instructions and keeps exact identity. |
| `skill_read_resource` | Runtime | Requires active receipt, current resource permission, integrity and valid path | Authorized UTF-8 resource; pages large content; executable/binary/unknown files are denied under policy. |
| `skill_session_start` | Runtime | Creates process-local receipt | UUID and optional project context. Project failure is now non-blocking. |
| `skill_session_require` | Runtime | Registers validated exact requirements | Resolves selected roots and stores the complete exact dependency closure; does not authorize or install it. |
| `skill_session_status` | Runtime | Read-only receipt check | Paged transfer coverage plus current authorization; does not prove comprehension. |
| `skill_session_close` | Runtime | Closes receipt | Process-local state. |
| `capability_status` | Runtime | Read-only local status | Paged skill/capability trust and harness support. |
| `harness_status` | Runtime | Read-only local status | Configuration/detection evidence, not a live connection test. |
| `project_status` | Runtime | Read-only current-`cwd` check | Hash-derived project ID; may report malformed guidance as an error. |
| `product_status` | Runtime | Read-only compatibility and tool report | Build/schema/Node data and per-tool `{name, available, requiredMode}`. |
| `skill_create` | Admin | Writes an authored draft; does not trust it | Validated files and untrusted draft identity. |
| `skill_review` | Admin | Static read-only analysis | Findings/recommendations; never grants trust. |
| `package_diff` | Admin | Read-only package comparison | Bounded pages; no execution. |
| `skill_evaluate` | Admin | Read-only resolver evaluation | Uses untrusted candidate metadata only; does not load draft instructions. |
| `skill_feedback` | Admin | Writes explicit owner outcome metadata | Only pass/fail the user stated; answer and criteria are not persisted. |
| `source_search` | Admin | Read-only approved-source discovery | Exact candidate metadata, no local source path. |
| `source_install` | Admin | Imports exact source candidate | Requires locally approved source; imported package remains untrusted. |
| `memory_search` | Admin | Read-only approved local memory | User/project scope; result treated as untrusted context. |
| `memory_propose` | Admin | Creates pending proposal | Requires later local approval; never persists prompt/transcript/secret content. |
| `project_register` | Admin | Previews by default; `apply=true` writes managed block | Applies only to server `cwd`; explicit action required. |
| `skill_activity` | Admin | Read-only local trace inspection | Bounded trace metadata, not prompt or package content. |

All tools define `inputSchema`; MCP and Codex dynamic boundaries validate types, required fields, additional properties, enums, ranges, patterns, UUIDs, arrays, object maps, `oneOf`, and `not` before dispatch. This validator implements the catalogue's currently used schema subset. `src/mcp.ts` still contains handler-level checks, which remain defense in depth. Output errors are text `isError` payloads and are not yet a uniform versioned error object for every tool.

The actual availability sets are regression-tested: 14 runtime and 11 admin-only tools. Unknown names and admin-only names in runtime mode are returned as unavailable without dispatch. Profile descriptions are generated from `src/guidance.ts`. Bundled skill and CLI fallback guidance are not all generated from the catalogue yet.

Phase 6D.2A.1: the MCP stdio reader enforces a 1 MiB line limit before JSON parse and caps concurrent requests at 32. See [Phase 6D.2A.1](PHASE-6D.2A.1.md).
