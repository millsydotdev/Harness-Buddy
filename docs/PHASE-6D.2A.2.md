# Phase 6D.2A.2 — Shared exact retrieval

## Status: local acceptance gate passed; hosted certification blocked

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
| 5 | CLI and MCP scoped retrieval agree | PASS (unit + packed) | Packed CLI and MCP use exact logical scope; alias and lifecycle denial cases remain unit coverage |
| 6 | MCP and Codex use shared retrieval behavior | PASS | Packed synthetic App Server process called the packaged Codex dynamic handler and verified the same identity shortlist as CLI discovery |
| 7 | Exact requirements are recorded and verified | PASS (unit + packed) | Exact receipt tests and packed root/dependency workflow |
| 8 | Requirement/status responses obey output bounds | PASS (unit + packed) | Serialized plan pages fit budget; receipt sections return bounded pages and totals |
| 9 | Large dependency results continue | PASS (unit + packed) | Packed MCP registered and completed a 37-package/36-edge plan across pages; a separate continuation failed with `STALE_PLAN` after a registry revision change |
| 10 | Session metadata remains bounded | PASS (unit) | Lifecycle/tombstone bounds; restart persistence is intentionally not provided |
| 11 | Resource bytes cannot impersonate transport metadata | PASS (unit + packed) | Typed receipt JSON-like resource fixtures |
| 12 | Shared retrieval errors are actionable | PASS (unit + packed) | Typed error cases and packed unsupported-schema response assertion |
| 13 | Generated guidance matches behavior | PASS (unit) | Gateway/project text parity and sequence assertions |
| 14 | Mandatory packed-product workflow passes | PASS | Packed CLI/MCP/Codex fixtures demonstrate exact same-name selection, complete eight-package closure, root-only incomplete status, scoped reads, permitted/denied resources, paged Unicode and plan results, permission revocation, stale continuation rejection, and receipt close |

## Validation and publication record

Node 24.22.3 is the local runtime. On detached final candidate `f68903f1aef57973cc6a34d94c55244b74133e00`, `npm ci`, `npm test` (269/269), `npm run test:package`, and `npm audit --audit-level=high` passed; audit found zero vulnerabilities. The packed run reports `packageCount: 9`, `dependencyClosure: 8`, `productionDependencyContainsCodexSdk: false`, and a workflow covering same-name alternatives, Codex dynamic dispatch, eight-package closure, 37-package paged requirement registration, stale revision rejection, scoped reads, resource permissions, Unicode paging, revocation, and close. `npm pack --dry-run --json` listed 111 entries including the retrieval service and gateway skill; `git diff --check` passed. Hosted push and PR runs for `f68903f` failed across all six matrix jobs with zero steps created and no logs (`47585581386`, `47585585666`). The latest available review is for `0c791083f52f87357a85e748e0b7f348e771a257`, so it does not cover this implementation. PR #3 remains open and unmerged; no package release was published.

## Decisions and limits

- Candidate discovery exposes eligibility metadata for untrusted candidates but never returns their instructions.
- Requirement replacement invalidates the prior closure before planning to avoid stale successful status.
- The session tombstone is a bounded Bloom filter, so a false positive can reject a caller-selected UUID; generated UUIDs remain the normal path.
- Lifecycle selected/pinned/archived alternatives remain covered by unit tests rather than the packed retrieval fixture. Node 26 was unavailable; hosted checks failed before test execution.
