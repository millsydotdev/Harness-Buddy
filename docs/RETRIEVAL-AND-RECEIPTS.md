# Retrieval and receipts

`src/retrieval_service.ts` is the transport-independent managed retrieval service. MCP, Codex dynamic tools, and CLI package/resource reads adapt to its operations. The service uses the existing registry, dependency solver, and authorization broker; it has no harness SDK or model dependency. The shared schemas and generated retrieval instructions remain in `src/tool_catalog.ts` and `src/guidance.ts`.

## Managed workflow

1. Start a process-local receipt before resolving a task.
2. Discover exact candidate cards. Cards retain display name, namespace, logical ID, content ID, full hash, version, selected/pinned/archive state, and runtime eligibility. Same-name candidates from distinct logical packages stay separate; only unique, eligible roots can be auto-loaded by semantic resolution.
3. Select exact logical/content roots and resolve their server-side closure. A client cannot submit dependency edges as authority.
4. Register roots with `skill_session_require`. The service normalizes and binds exact root identities, package identities/full hashes, edges, and registry revision to that session. A plan grants no authorization. A failed or incomplete re-plan clears the previous requirement before returning its result.
5. Load each required package with its exact `logicalId` and `contentId`. Authorization and integrity are rechecked at delivery. Read only listed resources needed for the task; resource permission and integrity are checked separately.
6. Verify `summary`, `requirements`, `edges`, and `reads` status sections, following each page's explicit offset and completion fields. Check both `requirementsComplete` and `allReadsComplete`, then close the session.

## Paging and limits

MCP and Codex tool responses use a 6,000 estimated-token budget. A complete small `skill_load_v1` result is the existing package JSON object; a large result is an explicit page envelope with checksum, `offset`, `nextOffset`, `totalCharacters`, and `complete`. Resource reads preserve legacy raw text when complete in one response; paged resources use the same explicit envelope. Receipt delivery is recorded from typed internal metadata, never inferred by parsing package or resource bytes.

Dependency and requirement plans page package rows (up to 8) and dependency edges (up to 20) per response, shrinking further to fit the response budget. Pages include plan ID, operation, registry revision, exact roots, conflicts, totals, offsets, and completion state. The 32-entry, 8 MiB process-local continuation cache expires entries after 5 minutes; a single plan above 8 MiB returns `RESPONSE_BUDGET_EXCEEDED`. Continuations are tied to the data home, operation, current registry revision, and—when they carry requirements—the original active receipt session. Requirement continuations use `skill_session_require` with the same session ID; dependency plans use `dependency_resolve`.

Receipt status separates the summary from paged requirement packages, reads, and dependency edges. Each page is limited to 20 rows. Verification is bounded by existing session limits (32 active sessions, 128 reads, 128 required packages, 256 edges); each package/read identity is rechecked once within a status calculation. Status reports stale plan, changed identity, revoked permission, missing/partial closure, and read gaps. It proves transfer coverage only, not comprehension or task success.

Sessions are process-local: active sessions expire after 30 minutes, at most 32 remain active, and close/expiry IDs cannot be reused in that process. A fixed 128 KiB Bloom tombstone plus a 64-item terminal-state map bounds lifecycle metadata. A Bloom false positive rejects a new caller-selected UUID safely. Restart clears sessions, tombstones, and continuations; identity is not persisted across restart.

## CLI compatibility

`skill-manager get <content-id> [--logical-id <logical-id>] --json` and `skill-manager resource <content-id> <relative-path> [--logical-id <logical-id>] --json` use the same trust, lifecycle, permission, and integrity broker as MCP. Explicit logical scope must be eligible. Legacy content-only access remains compatible when at least one current relationship for that immutable content is eligible; it does not bind the operation to a planned root. CLI `dependencies resolve` uses the shared plan service and follows all bounded pages within that process before printing its complete command result.

## Errors

The shared `RetrievalError` contract uses stable codes for invalid arguments, unavailable capabilities, unsupported content, unknown packages, ambiguous identity, missing runtime trust, denied permission, integrity failure, incomplete resolution, dependency conflicts, stale plans, expired/unavailable sessions, invalid continuations, and response-budget exhaustion. No-match is a normal empty result. MCP and Codex return `{schemaVersion: 1, error: {code, message}}`; CLI preserves the same retrieval code in its JSON error object. Private data-home paths are removed at the transport boundary.

## Evidence and limits

Source-level regression coverage includes same-name logical candidates, shared-content aliases, structured dependency roles, typed receipt bytes, bounded tombstones, exact requirement status, service continuation and stale-plan checks, scoped CLI reads, and subprocess MCP receipts. The current acceptance record is [Phase 6D.2A.2](PHASE-6D.2A.2.md). Full packed CLI + MCP + Codex fixture parity and the complete multi-transport demonstration remain release gates until explicitly recorded there; unit coverage alone does not close them.
