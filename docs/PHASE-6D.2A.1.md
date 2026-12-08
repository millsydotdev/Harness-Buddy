# Phase 6D.2A.1 — Unified runtime foundation reconciliation

## Status: partial; release acceptance gate remains open

Starting revision: `d32ca822aafd738484b15650b15e6a3ac10348a8` on `codex/phase-6-universal-harnesses`. This report records only code and tests completed in this worktree. PR #3 remains open; this phase does not certify current harness clients or arbitrary external copies of native skills.

## Reconciled findings

| Finding | Status | Evidence |
|---|---|---|
| CLI and Codex could expose a package directory containing currently denied resources | Fixed with regression coverage | `trustedSkillDirectoryExposure`, CLI `get` and `resource`; `CLI get refuses untrusted instructions...` and permission-focused cases in `src/skills.test.ts` |
| CLI lacked a narrow permission-checked resource read | Fixed with regression coverage | `resource <skill-id> <relative-path>` uses `readTrustedSkillResource`; denial after permission revocation is covered in `src/skills.test.ts` |
| Native publication left manager-owned files after supporting-resource revocation | Fixed with regression coverage for ordinary republish and rollback | Publication manifest/hash checks and transaction snapshots in `src/capabilities.ts`; `native skill republishing removes revoked managed resources and preserves exact rollback state` |
| Native publication could not distinguish its files from legacy or modified content | Partially fixed | Foreign legacy collision and modified manager file fail closed; interrupted process publication and every alias/version/shared-root case are not yet covered |
| Skill receipt IDs could be reused after close or expiry in one process | Fixed with regression coverage | Tombstones in `src/skill_sessions.ts`; `skill receipt sessions do not evict live sessions and expose explicit close state` |
| MCP close telemetry inferred success from output formatting | Fixed with regression coverage | Explicit outcome handling in `src/mcp.ts`; covered by MCP tool trace/receipt cases |
| Tool schemas and Codex dynamic definitions could diverge | Partially fixed | Shared `src/tool_catalog.ts` drives MCP availability, schema validation and dynamic definitions; CLI, gateway, bundled skill and SDK guidance parity still needs a generated cross-surface acceptance test |
| MCP stdio accumulated unbounded request lines before parse | Fixed with regression coverage | 1 MiB chunked line parser and 32-request concurrency ceiling; `MCP rejects oversized input lines before parsing and continues with the next request` |
| Setup preferred an arbitrary global `skill-manager` from PATH | Fixed for MCP/hook setup; diagnostics remain partial | `runtimeLaunchDescriptor` in `src/harness.ts`; setup now uses absolute current CLI, current Node, effective data home, build/version and runtime mode. Coverage includes a PATH decoy, symlink, spaces and explicit home. Harness status/repair reporting is not yet descriptor-backed |
| Resolver reports can lose logical package distinctions and receipts did not register required dependency closure | Partially fixed | `skill_session_require` registers a complete server-resolved closure and `SkillSessions.status` checks required reads, package identity, permissions and registry revision; `src/resolver.ts` still selects a logical relationship for content-based semantic candidates and deduplicates some outputs by content |
| Paging and structured errors are not uniform across every operation/transport | Partially fixed | Instruction/resource paging and bounded MCP request input exist; search/dependency/admin response continuation and a stable shared error taxonomy remain outstanding |
| Independent packed MCP reference-client suite | Unresolved | Existing subprocess MCP tests exercise real CLI stdio but do not cover the complete independent protocol matrix in the brief |
| Hosted CI | Externally blocked at baseline | Starting PR checks did not execute test steps; no billing or spending settings were changed |

## Shared runtime surface delivered

`src/tool_catalog.ts` is now the shared source for the tool schema catalogue, runtime/admin availability, Codex dynamic definitions, and schema-subset validator. `src/skills.ts` owns the current resource/directory authorization decision used by CLI and Codex directory exposure. Native skill publication stores a private manager manifest bound to target, package identity, permission state and per-file hashes. `runtimeLaunchDescriptor` pins setup to the active CLI build rather than PATH lookup.

Public additive CLI change: `skill-manager resource <skill-id> <relative-path> [--json]` returns one currently permitted text resource. Harness MCP configuration now launches `process.execPath` with the resolved absolute `cli.js` and `SKILL_MANAGER_HOME` explicitly set. Foreign same-name configuration is reported as a conflict rather than treated as connected.

## Acceptance gate

The phase is not complete. Exact logical identity through semantic discovery, uniform paging/error contracts, descriptor-backed diagnostics/repair, full cross-transport packed acceptance, and the full reference-client suite remain release blockers. Continue with [Phase 6D.2A follow-up](ROADMAP.md#phase-6d2a--full-integration-audit-and-shared-runtime-correctness-p0); do not represent this report as universal harness certification.

## Local verification

The initial integration commit passed `npm test` 261/261; the exact-requirement receipt follow-up passed 263/263 tests on Node 24.15.0. `npm ci` succeeded. The packed CLI acceptance passed and reported `productionDependencyContainsCodexSdk: false`; `npm audit --audit-level=high` reported 0 vulnerabilities; `npm pack --dry-run --json` listed 108 entries, including the bundled gateway skill, and no bundled dependencies; `git diff --check` passed. Node 26 and the hosted matrix were not run successfully in this environment. Hosted jobs at the initial and follow-up revisions exited before creating any steps; they are failures, not passing tests.

The latest review summary on PR #3 covers `491ac3d8fd1222b6865f45e0fe8e455aaf1f8f61`, not this change. No review evidence exists for the final commit in this record.

## Decisions

- No production dependencies were added.
- The current runtime Node executable is pinned because supported installations already require Node 24 or 26.
- Existing same-name foreign harness entries are left untouched and surfaced as conflicts.
- Prompt-hook and native filesystem delivery remain distinct from receipt-backed MCP reads.
- PR #3 stays open and unmerged; no release is published.

## Follow-up record

The findings above are the historical Phase 6D.2A.1 state. Phase 6D.2A.2 adds identity-aware discovery, a shared retrieval service, scoped CLI reads, bounded plan/status pages, typed delivery records, and bounded receipt lifecycle metadata. Its current evidence and any still-open acceptance rows are tracked in [Phase 6D.2A.2](PHASE-6D.2A.2.md); this earlier report is not the current completion verdict.
