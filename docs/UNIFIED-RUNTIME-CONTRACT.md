# Unified runtime contract

## Boundary

Harness Buddy supplies deterministic local discovery, package integrity, trust and permission checks, dependency planning, and bounded retrieval. The consuming harness supplies reasoning and task execution. Skill content is data, never authorization. No model, AI service, provider SDK, or network connection is required by the core.

## Retrieval sequence

`src/guidance.ts` generates capability-specific runtime instructions from the tool set in `src/tool_catalog.ts`.

1. Use only tools listed by the active profile. Inspect `product_status` when compatibility is uncertain; `project_status` is optional context.
2. Native skill activation requires no Harness Buddy session or receipt. Managed reads also work without receipts; start one only when exact transfer coverage needs diagnostic evidence.
3. Discover with `skill_resolve`. It returns at most five exact candidate identities plus an explicitly bounded dependency summary. `resolvedRoot` marks a chosen root; `skills` lists dependencies only, avoiding duplicate root identities. Inspect candidate name, namespace, logical ID, content ID, full hash, version, selection/pin/archive state, and runtime eligibility. Use `skill_search` when candidates are truncated, the shortlist is weak, or the task spans domains. No match is valid.
4. Select exact logical/content roots. Inspect all `dependency_resolve` package/edge pages when needed. Register roots with `skill_session_require`; continue its bounded plan with the same `sessionId`, `continuationId`, and offsets through `complete: true`. Conflicts and incomplete plans cannot become requirements.
5. Load every required package with `skill_load_v1`, passing exact content ID, logical ID, and session ID. A complete single response needs no continuation. If the result is a page envelope, follow `nextOffset` in order through `complete: true`.
6. Read only listed resources needed for the task with the same exact identity and session ID. A complete single response is raw resource text; a page envelope has an explicit checksum and offsets. Denial remains final for that request.
7. Read `summary`, `requirements`, `edges`, and `reads` status sections separately, following each `nextOffset`. Confirm both `requirementsComplete` and `allReadsComplete`, then close the session.
8. Continue safely without a skill when no relevant trusted package exists, a permission is denied, identity or registry state changes, or the receipt expires.

## Service and bounds

`src/retrieval_service.ts` is the shared application service used by MCP handlers, Codex dynamic tools, and CLI package/resource retrieval. It delegates to `src/dependency_service.ts`, `src/skills.ts`, and `src/skill_sessions.ts` for planning, authorization, and receipt state. The CLI dependency command follows the service's bounded pages before returning its complete terminal output.

Managed tool responses target 6,000 estimated tokens. `skill_resolve` omits echoed task text and duplicate package-plan detail, and falls back to an explicitly truncated summary when needed. Dependency plans page up to 8 packages and 20 edges, shrinking as needed. The 32-entry/8 MiB continuation cache expires at five minutes and binds data home, operation, registry revision, and requirement session. Receipt status uses separate sections and at most 20 rows per page. Active receipts cap at 32 and expire after 30 minutes; tombstones use fixed memory. See [retrieval and receipts](RETRIEVAL-AND-RECEIPTS.md) for exact limits and restart semantics.

The shared error contract is version 1 `{schemaVersion, error: {code, message}}` for MCP/Codex and the same retrieval codes in CLI JSON. Administrative tools outside managed retrieval retain their existing error behavior.

Prompt-hook text injection and native filesystem publication remain distinct from receipt-backed MCP reads. A copied native skill cannot be revoked remotely. `mcp serve` exposes runtime tools only; administration requires `mcp serve --admin`.

## Evidence

Phase 6D.2A.1 provides the shared tool catalogue and earlier runtime foundation. Phase 6D.2A.2 records exact identity discovery, shared service behavior, paging, session bounds, and current acceptance evidence. Neither report certifies every real harness client or hosted CI unless the evidence section says so.
