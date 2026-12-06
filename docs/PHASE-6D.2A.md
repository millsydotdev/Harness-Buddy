# Phase 6D.2A — Full integration audit and unified runtime correctness

## Status: historical pre-follow-up snapshot; see [Phase 6D.2A.1](PHASE-6D.2A.1.md) for current evidence and acceptance status

Starting revision: `491ac3d8fd1222b6865f45e0fe8e455aaf1f8f61`.

This work reconciles the full repository and fixes shared-runtime issues found in source tracing. It does not certify all harnesses and does not remediate the owner's installed CLI or real harness configuration. See [Full integration audit](FULL-INTEGRATION-AUDIT.md), [Tool capability matrix](TOOL-CAPABILITY-MATRIX.md), [Unified runtime contract](UNIFIED-RUNTIME-CONTRACT.md), [Harness adapter contract](HARNESS-ADAPTER-CONTRACT.md), and [Integration acceptance](INTEGRATION-ACCEPTANCE.md).

## Implemented in this worktree

- A versioned shared retrieval workflow now generates MCP, project, and universal gateway guidance against the runtime/admin tool profile.
- Native skill publication and prompt-hook resource lists use current resource authorization; denied, binary, and unknown resources are omitted, and linkage checks use the currently allowed file set.
- Malformed project guidance no longer prevents an MCP receipt session from starting or a skill from loading.
- MCP request arguments are validated against the currently used tool-schema subset before dispatch.
- `product_status` returns an explicit per-tool availability report.
- Synthetic regressions cover these findings.

## Acceptance items not yet complete

- Extract a shared application service layer for all retrieval, permissions, paging, receipts, tool errors, and capability profiles.
- Associate intended requirements and complete dependency closures with receipts; distinguish requested/complete/missing/revoked/stale coverage.
- Unify output continuation envelopes and structured error schemas for every advertised tool.
- Implement an explicit validated client-workspace context separate from MCP server `cwd`.
- Complete bounded-output and response-budget tests for every tool, including large dependency/admin results.
- Bind setup and diagnostics consistently to an exact runtime launch descriptor; exercise old PATH entries, Node selection, disabled/foreign entries, paths with spaces, and stale config states.
- Complete MCP protocol validation with an independent reference client for cancellation, malformed inputs, response bounds, disconnect, and every supported revision.
- Certify current versions of every harness from official documentation and actual-client discovery tests.
- Complete every cross-transport adversarial equivalence case and packed-install rehearsal against the final candidate.
- Run required Node 24/26 local/package validation and hosted CI when the billing blocker is cleared.
- Update all project-level quality, threat, feature, and roadmap summaries after final evidence is available.

## Decisions

- Keep runtime/admin separation and do not enable additional privileges by default.
- Use the existing standard-library code and current schema definitions; no runtime dependency was added.
- Keep prompt-hook and native file delivery as distinct evidence categories because their semantics are not MCP receipt reads.
- Preserve the universal-certification claim as unverified until actual clients are tested.
- Keep PR #3 open and unmerged; do not publish a package.

## Phase 6D.2B order

1. Shared application retrieval/authorization service and cross-route parity tests.
2. Requirement-aware dependency receipts and complete paged output contracts.
3. Validated workspace context and stable machine-readable errors/capability negotiation.
4. Exact runtime launch descriptor through setup, status, preview, apply, and repair.
5. Independent MCP reference-client protocol suite and packed-install acceptance.
6. Per-harness official-version research, disposable configuration acceptance, and evidence-bound verification.
7. Refresh the feature matrix, threat model, roadmap, and quality rating from passing evidence only.
