# Unified runtime contract

## Boundary

The product core provides deterministic local package discovery, policy checks, dependency planning, and bounded retrieval. The harness provides reasoning and task execution. Skill content is data, never authorization. This contract does not make an AI service, model, provider SDK, or network connection mandatory.

## Retrieval workflow v1

`src/guidance.ts` defines the versioned `retrievalWorkflow`; `src/tool_catalog.ts` defines the 14-tool runtime profile. MCP initialize/discover instructions, project guidance, the universal harness gateway, and semantic prompt-hook discovery use this workflow. Each profile receives instructions generated against its available tool names; admin tools are only described for the explicit admin profile.

1. Optionally inspect `product_status` for product/build/registry compatibility. `project_status` is contextual only; unknown, unregistered, or malformed project guidance does not block retrieval.
2. Start a `skill_session_start` receipt. Keep its `sessionId` for instruction and resource reads.
3. Call `skill_resolve` for a deterministic shortlist. Compare task domain and intended outcome; use grouped `skill_search` when the task spans domains or the shortlist is weak. No match is a valid outcome.
4. When selected packages declare dependencies, use `dependency_resolve` with exact selectors; register the chosen exact roots and full closure through `skill_session_require`. Conflicts and incomplete plans cannot become receipt requirements.
5. Load only the selected exact trusted package with `skill_load_v1` and `sessionId`. Follow offsets in order through `complete: true`; don't infer completeness from a short page.
6. Read only a listed supporting resource needed for the task, after current authorization. Use exact relative path and `sessionId`; page in order through completion. Denial is final for that request; do not retry with broader access.
7. Read `skill_session_status` through every page. It reports stale plans, missing closure packages, current authorization and transfer coverage. It does not establish understanding, correct application, or task success. Close the session after reads are complete.
8. Continue safely without a skill if no relevant trusted package exists, an optional tool is absent, a permission is denied, identity changed, or the session expired/restarted.

The runtime tool set and schemas are declared in `src/tool_catalog.ts`; generated workflow guidance is in `src/guidance.ts`. `product_status.toolAvailability` reports required mode and availability. Admin-only source, memory, authored-draft, review/evaluation, feedback, and project-registration tools remain disabled in default runtime mode.

## Service boundary and current limits

`src/dependency_service.ts` centralizes package dependency planning. `src/skills.ts` centralizes package integrity, trust, and resource permission checks. `src/store.ts` owns registry and index state. However, a complete shared application service layer for search, resolution, paging, receipts, errors, and every route is not yet present: MCP, CLI, prompt hooks, Codex tools, and harness wiring still call overlapping lower-level functions and retain route-specific behavior.

MCP schema validation happens before handler/worker dispatch and uses only the JSON Schema keywords exercised by the tool definitions. It is not a general JSON Schema library. Output formats and structured error codes remain uneven outside the versioned skill package and dependency contracts. The 6,000-token response ceiling remains for results without paging. Receipts remain process-local and bounded.

Prompt-hook context delivery and native filesystem copies are not receipt-backed MCP reads. Hook resource lists use the shared authorization decision, but direct hook delivery remains a separate evidence category. Native copies can be checked against currently allowed content, but a consuming harness or user can copy them elsewhere and they cannot be revoked remotely. See [Harness adapter contract](HARNESS-ADAPTER-CONTRACT.md).

Phase 6D.2A.1 adds the shared [tool catalogue](../src/tool_catalog.ts), the single-resource CLI operation, directory exposure checks and managed native-publication manifests. See the [resource authorization contract](RESOURCE-AUTHORIZATION-CONTRACT.md) and [retrieval/receipt contract](RETRIEVAL-AND-RECEIPTS.md). This remains partial application-service convergence: dependency-aware receipt closure and transport-wide paging/error behavior are not complete.
