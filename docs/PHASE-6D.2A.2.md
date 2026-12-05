# Phase 6D.2A.2 — Shared exact retrieval

## Status: implementation present; acceptance gate open

Starting revision: `558cc3440cf723a80c529f2803b79ee3e24df247` on `codex/phase-6-universal-harnesses`. This is a focused implementation record, not a certification of external harnesses.

## Implemented contracts

- Resolver candidates preserve display name, logical identity, immutable content identity/hash, namespace, version, selection, pin, archive and runtime eligibility. Shared content retains its eligible relationships; the resolver does not auto-load same-name alternatives.
- Routing carries root/dependency roles and dependency edges as fields. Root shortlist and dependency closure remain distinct.
- `SkillRetrievalService` is transport-independent and owns discovery, exact root resolution, dependency-plan pages, requirement registration, instruction/resource reads, and typed receipt delivery. MCP, Codex dynamic handlers, and CLI call shared operations; core imports no mandatory harness SDK.
- CLI `get` and `resource` accept `--logical-id`. Without it, content-only access means any current eligible logical relationship authorizes that content; it is not a binding to a planned root.
- Requirement plans are server-resolved and bound to the receipt, exact roots/packages/edges, and registry revision. A failed or incomplete replacement invalidates the previous requirement closure and reports that outcome. Every read rechecks current eligibility.
- Dependency plans use ordered package/edge pages with continuation IDs bound to operation, data home, receipt when applicable, and registry revision. Continuations have a 32-entry, 8 MiB, five-minute cache bound. Receipt status separates summary, reads, packages, and edges and returns explicit totals and offsets.
- Receipts cap active sessions at 32, expire at 30 minutes, retain bounded terminal metadata (64 IDs) and a fixed 128 KiB Bloom tombstone. Session identity is process-local; no persistent or cross-restart identity guarantee is made.
- Receipt delivery records typed byte-range metadata, not fields inferred by parsing resource contents. Retrieval errors use shared stable codes.
- Guidance describes complete single-response and paged shapes separately and parity tests compare generated surfaces.

## Current completion criteria

| # | Criterion | Status | Evidence / gap |
|---|---|---|---|
| 1 | Same-name logical packages remain distinguishable | PASS (unit + packed CLI) | Two approved source namespaces with same-name trusted candidates remain distinct and require exact scoped selection |
| 2 | Semantic routing preserves logical identity | PASS (unit) | Routing fixtures |
| 3 | Dependency roles are structured | PASS (unit) | Resolver/routing role assertions |
| 4 | No arbitrary first relationship is selected | PASS (unit) | Shared-content relationship fixture |
| 5 | CLI and MCP scoped retrieval agree | PASS (partial packed) | Packed exact scoped reads; matrix across aliases/lifecycle states remains unit coverage |
| 6 | MCP and Codex use shared retrieval behavior | PARTIAL | Shared service is used by both; packed dynamic-handler subprocess fixture is absent |
| 7 | Exact requirements are recorded and verified | PASS (unit + packed) | Exact receipt tests and packed root/dependency workflow |
| 8 | Requirement/status responses obey output bounds | PASS (unit) | Serialization budget/page assertions; no maximum packed status fixture |
| 9 | Large dependency results continue | PASS (unit) | Multi-page 12-package closure fixture; not yet packed |
| 10 | Session metadata remains bounded | PASS (unit) | Lifecycle/tombstone bounds; restart persistence is intentionally not provided |
| 11 | Resource bytes cannot impersonate transport metadata | PASS (unit + packed) | Typed receipt JSON-like resource fixtures |
| 12 | Shared retrieval errors are actionable | PASS (unit) | Typed error cases; packed schema-error assertion needs final verification |
| 13 | Generated guidance matches behavior | PASS (unit) | Gateway/project text parity and sequence assertions |
| 14 | Mandatory packed-product workflow passes | PARTIAL | Packed CLI/MCP workflow passes with nine synthetic packages and an eight-package closure; same-name exact selection is also packed CLI-tested. Codex handler and stale-continuation scenarios are not in that packed run |

## Validation and publication record

Node 24.22.3 is the local runtime. `npm ci` passed with zero audit findings; `npm run build` passed; `npm test` passed 269/269; `npm run test:package` passed with `packageCount: 9`, `dependencyClosure: 8`, `productionDependencyContainsCodexSdk: false`, and a managed workflow covering eight-package MCP closure, root-only incomplete status, permitted/denied resources, Unicode paging, JSON resource bytes, revocation, session close, and two exact same-name CLI alternatives. `npm audit --audit-level=high` found zero vulnerabilities; `npm pack --dry-run --json` listed 111 entries including the retrieval service and gateway skill; `git diff --check` passed. A detached worktree at `e60b6bf8ecd7af76f76c8074d660f48870196034` passed `npm ci`, `npm test` (269/269), and `npm run test:package`. After pushing `e60b6bf`, both push and PR CI runs failed on all six matrix jobs with zero steps created and no logs (`47584911726`, `47584918122`). The latest available review is for `0c791083f52f87357a85e748e0b7f348e771a257`, so it does not cover this implementation. No package release is authorized. PR #3 remains open and unmerged.

## Decisions and limits

- Candidate discovery exposes eligibility metadata for untrusted candidates but never returns their instructions.
- Requirement replacement invalidates the prior closure before planning to avoid stale successful status.
- The session tombstone is a bounded Bloom filter, so a false positive can reject a caller-selected UUID; generated UUIDs remain the normal path.
- Packed acceptance demonstrates an eight-package closure with a shared transitive dependency and same-name exact CLI selection. Stale continuation invalidation in a packed server and dynamic Codex handler subprocess parity remain explicit acceptance gaps.
