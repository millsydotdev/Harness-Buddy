# Phase 6N.2A — Native reconciliation and delivery evidence

## Implemented in this worktree

- Separated native catalogue dependency work from task instruction-token budgeting. Catalogue planning is bounded independently at 500 roots, 500 packages, 20,000 candidates and 50,000 solver steps.
- Added saved 15-minute native publication plans bound to the canonical project, catalogue contents, registry revision, harness, target-tree hash and exact resolved package plan. CLI apply requires the saved plan ID and rejects stale state.
- Added bounded desired-state classification for additions, unchanged packages, permission-driven updates, removals, same-logical replacement candidates, foreign conflicts and unsupported targets.
- Changed managed cleanup to verify and delete only current ownership-record files. It leaves transaction snapshots intact and no longer replays up to 100 historical transactions.
- Made Codex dynamic tool reads accept omitted receipt IDs, matching MCP behavior.
- Changed managed delivery activity to use typed retrieval ranges instead of parsing output text. Evaluation merges contiguous ranges and can require exact logical/content identities or explicit equivalent alternatives.
- Extended packed acceptance to publish 33 selected roots with a saved plan, verify stale-plan rejection after permission changes, preserve an unrelated native skill, and make a receipt-free Codex dynamic read through a synthetic App Server.

## Deliberate limits

Same-name immutable-version replacement is now detected in the desired-state plan and reported as a conflict. A slot-level staged replacement transaction that retains the old version across interruption is not implemented, so those plans are not saveable. Multi-package filesystem changes remain sequential, not globally atomic. `skill_activity` now includes bounded per-task summaries without run UUIDs, but the full requested evidence fields and packed summary acceptance are incomplete. Policy enforcement is not connected to protected operations. The 0.764 synthetic top-five recall baseline is unchanged; the benchmark has not yet been rebuilt around exact identities and separate discovery/delivery metrics.

The exact required-skill policy fixture still accepts a caller-provided enforcement-capability flag. It is not an enforcement authority and must not be used to block real operations. Protected-operation policy storage, scoped authorization evidence, and adapter capability verification remain for the next focused implementation.

## CI and hosted evidence

The existing development branch and workflow triggers were preserved. Branch-protection and ruleset APIs returned GitHub 403 responses due the repository plan; no release tags or releases were listed. Required status-check names could therefore not be verified safely. Hosted Actions runs observed during Phase 6N.1 failed before runner startup because account billing/spending limits prevented job startup. This is not a test result. No billing settings were changed.

## Validation evidence

- Node.js `v24.22.3`, Linux x64.
- `npm test`: 278 passed, 0 failed.
- `npm run test:package`: passed against the packed CLI and isolated 34-package synthetic library. It applied a reviewed 33-root catalogue plan, rejected stale state after resource-permission revocation, reconciled the revoked resource, preserved an unrelated native skill, and exercised receipt-free MCP and synthetic Codex dynamic-tool reads.
- `npm audit --audit-level=high`: 0 vulnerabilities.
- `npm pack --dry-run --json`: passed; 120 entries, 318,070-byte tarball, 1,215,716-byte unpacked package. Production package metadata contains no mandatory Codex SDK dependency.
- `git diff --check`: passed before both commits.
- Clean detached checkout of commit `96689bd`: `npm ci` passed with 0 vulnerabilities, `npm test` passed (278/278), and `npm run test:package` passed with the same packed workflow evidence.

The packed Codex test uses a synthetic App Server. Actual Codex client evidence remains the Phase 6N.1 real App Server metadata listing; this work does not establish actual native activation, large-resource consumption by the real client, or model use. The 33-root packed workflow does not exercise 100- or 500-root publication. Same-name version replacement, interrupted publication recovery, modified-managed-file refusal, and end-to-end user activity summary acceptance remain incomplete.
