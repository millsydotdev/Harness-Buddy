# Phase 6N.1 — Native-first skill integration

## Implemented in this milestone

- Added a project-scoped native catalogue using exact logical/content identities and explicit required metadata.
- Added dependency-closure preview and publication through the existing trust, resource-permission and transactional wiring code.
- Added explicit dry-run/apply reconciliation. Cleanup replays recorded transactions and stops when files, hashes or publication records no longer match.
- Canonicalized managed publication ownership by native destination, with guarded migration from one legacy per-harness record.
- Added compensation when a multi-package publication fails partway through.
- Preserved native Codex skills during consolidation previews; central import/trust alone no longer authorizes disabling a native route.
- Made MCP instruction and resource reads usable without receipt sessions. Trust and resource permission checks still run on every read; optional receipts remain available for diagnostics.
- Added version 2 activity events and changed evaluation to require complete observed transfers. Prompt-hook recommendations and partial pages do not count as loaded.
- Rewrote managed gateway, project and SDK guidance as native-first.

## Evidence and limits

The packed-install fixture uses Node 24.22.3 and checks that the published Codex directory contains the complete `SKILL.md`, a permitted reference, and no executable resource; it also removes a revoked resource permission and verifies that unrelated native files remain. The receipt-free MCP load creates a versioned complete-transfer event. Unit and failure-injection fixtures cover modified-file refusal, publication rollback and shared native-root ownership.

Discovery benchmark baseline (synthetic, owner-labeled, 14 tasks / 10 skills): top-1 recall 0.75, top-5 recall 0.764, precision 0.764, false-positive cases 0, correct no-match 2, no-match misses 1, p50 candidate latency 5.42 ms, p95 11.39 ms, and native description availability 100%. The proposed 0.95 top-5 recall target is not met. This small corpus is a repeatable baseline, not representative quality evidence; ranking was not changed.

Installed client evidence, using disposable home/data/project directories and no provider model call:

- Codex CLI 0.158.0: the real App Server `skills/list` returned the project skill with its exact name, description, `.agents/skills/<name>/SKILL.md` path, repo scope and enabled state. This proves native metadata discovery, not task activation, complete instruction delivery, or reference loading.
- Claude Code 2.1.311: CLI and help inspection did not expose a model-free skill enumeration command. No provider-backed task was run, so current live discovery, activation and delivery remain unverified.

Hosted checks for commit `724f40a8c3ee0ba941910a6f7a702ee766fcc828` did not reach a runner. Both the [push run](https://github.com/millsydotdev/Skill-Manager/actions/runs/47597862362) and [pull-request run](https://github.com/millsydotdev/Skill-Manager/actions/runs/47597867436) failed before their first step; GitHub's check annotation says account billing or spending limits prevented job startup. This is an infrastructure block, not a code-test result. The existing six-job Linux/macOS and Node 24/26 matrix runs for both branch pushes and pull requests; proposed CI cleanup is to drop ordinary branch-push runs while retaining pull-request checks and the full matrix for version tags. That workflow change is not part of this implementation.

Protected-operation enforcement beyond its exact-ID policy decision fixture, real native activation observability, and representative relevance evaluation remain open. Canonical publication migration and guarded stale-publication reconciliation are implemented; reconciliation is sequential, not a filesystem-wide atomic swap.

References: [Agent Skills specification](https://agentskills.io/specification), [Codex skills](https://developers.openai.com/api/docs/guides/tools-skills), [Codex hooks](https://developers.openai.com/codex/hooks), [Claude Code skills](https://code.claude.com/docs/en/skills).
