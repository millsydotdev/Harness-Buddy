# Phase 2: automatic skill runtime (historical baseline)

Phase 3 supersedes the operational status and benchmark conclusions below; this page preserves the original baseline for comparison.

## Delivered in this branch

- Registry v2 migrates v1 records. Legacy sync approval is retained as a package-hash binding; runtime trust defaults to untrusted.
- `getSkill` verifies the current package file set, each file hash and the complete package hash before returning instructions.
- The local deterministic resolver combines SQLite FTS5 matches with name and description relevance, caps selection at five, resolves declared dependencies, detects cycles and applies an estimated token budget.
- Codex SDK start/resume and an optional App Server runner are exposed through the CLI. Dynamic tools and native skill input use the installed App Server schema and remain opt-in.
- A reversible instruction block can be installed in the supported user-level `~/.codex/AGENTS.md` file.
- Harness listing, detection, connection state, dry-run consolidation, explicit apply and restoration are available. Only Codex is connected.
- Static package review creates risk groups; approval remains an explicit action and binds to current content hashes.
- GitHub synchronization uses the configured private repository and a portable manifest without source paths.

## Current personal library state

Phase 1 imported 1,610 unique packages. All remain runtime-untrusted unless individually or group-approved. Sync approval is stored separately, and pushing also requires the registry's matching approval hash and a complete integrity check. No imported scripts are run by scan, review, resolution or sync.

## Runtime modes

`skill-manager codex run` and `resume` use `@openai/codex-sdk` and put only resolver-selected trusted instructions into the task prompt. They retain the read-only sandbox and `never` approval policy established in Phase 1. The SDK type declarations do not expose native skill inputs or dynamic tools.

`codex run --dynamic-tools` uses the installed App Server schema for a fresh thread, supplies selected packages as native skill inputs, and registers four fixed client-owned tools. It remains experimental and uses a read-only sandbox with network access disabled. App Server dynamic tools are not exposed by the SDK.

Ordinary user sessions receive a short persistent gateway instruction. It can request local resolution but remains model-directed. The activation rate must be reported from actual ordinary-session tests; a connected instruction file is not proof of activation.

## Verification status

See [the resolver design](RESOLVER.md), [trust review](TRUST-REVIEW.md), [consolidation plan](CONSOLIDATION.md), and [harness compatibility](HARNESS-COMPATIBILITY.md) for detailed results and remaining work.

### Live machine results

- `npm test`: 17 passed, 0 failed. `npm audit --audit-level=high`: 0 vulnerabilities.
- `skill-manager codex doctor --json`: Codex CLI 0.158.0, SDK start/resume available, App Server dynamic tools and native skill inputs available, 1,251 native skills, 0 discovery errors.
- SDK read-only run completed and returned a thread ID. A separate App Server run called `skill_search` four times and completed; it found no trusted packages.
- Resolver latency over 30 local runs: median 22.79 ms, p95 31.34 ms. The current resolver selected 0 packages because the library has no runtime-trusted packages.
- Static review analyzed 1,610 packages in 21 source/risk groups: 0 critical, 47 high, 1,533 medium, and 30 low unique packages. These are pattern findings, not a security verdict. Runtime trusted: 0. Approved for sync: 0.
- Private sync dry run verified `millsydotdev/Skill-Manager` is private; it would upload 0 packages, with 1,610 pending review.
- Real Codex dry run listed 1,251 skills: 1,129 disable proposals and 122 keeps. An isolated temporary Codex home verified the native enable → disable → restore cycle (`true → false → true`). No real-machine skills were changed.

### Ordinary-session activation evaluation

The gateway was tested in 20 fresh, ephemeral, read-only `codex exec` sessions whose prompts did not mention Skill-Manager or skills. Of 15 substantial tasks, 2 invoked the resolver; none of 5 trivial prompts did. No manager `get` call loaded a package because none are trusted. Codex read native skill instructions in 3 sessions (6 reads). All 20 sessions reported a native skills-context-budget overflow. Average input usage was about 57,942 tokens. This is evidence that the persistent instruction is not a reliable default gateway while the existing native catalog remains enabled.

The requested before/after task comparison was limited to the isolated App Server skill-enable state check. We did not run ordinary task prompts after changing the real Codex catalog; the real plan remains unapplied. Do not infer an activation improvement from the isolated toggle.
