# Phase 5: full-library activation and v0.1 readiness

## Implemented

- Added exact-content-hash permission records in the private local registry for instruction loading, supporting-resource access, executable-resource use, and private GitHub backup. Existing v2 runtime and sync approvals retain their compatibility behavior. Executable-resource permission defaults to denied; Skill-Manager still does not execute imported scripts.
- Added `policy show`, `policy set`, a hash-checked batch plan apply command, and registry rollback by transaction ID. Batch application uses one atomic registry replacement, writes a private backup first, validates the library, and restores the prior registry if validation fails. Rollback refuses if the registry changed afterward, preserving later trust and backup decisions.
- Added exact skill and named-pack preferences. Preferences only bias skills that already match the task and are runtime-trusted; they cannot make an unrelated or untrusted package eligible.
- Added accessibility-language aliases and explicit negative relevance signals to reduce domain misroutes. Short continuations can reload the most recently delivered, still-trusted skills from hashed session telemetry.
- The Codex hook now packs whole skill instructions incrementally within the 2,000-token rendered-context budget. An oversized skill gets a short discovery entry with its integrity-verified package directory and `SKILL.md` path; mandatory instructions are never truncated. Supporting-resource paths are included only when that separate permission is allowed.
- Removed the 30-day per-session suppression that could block reloads after compaction or later turns.
- Added local SQLite hook telemetry for timestamp, hashed session ID, selected package IDs and hashes, delivery IDs and mode, estimated context size, latency, budget skips, errors, and fallback. Prompt text is not stored. `activity` reads recent records; `explain` reports the resolver's selected skills and reasons.
- Added a Node 22 CI workflow for `npm test` and high-severity dependency audit, plus `prepack` build behavior for the v0.1 npm package.

On a 15-task, hand-labeled relevance set using actual package candidates, resolver top-1 was 13/15 and top-5 was 15/15. The candidate set was the 25 currently trusted packages from the personal library, not the other 1,585 untrusted packages. This small manually authored set is a routing check, not an independent held-out quality evaluation.

## Pending owner decision

A fresh exact-hash report was generated from the current 1,610-package registry. It contains three low-risk documentation-only batches of 966, 8, and 439 packages. Its content digest is `f51e2728121e6513e5805026398b2e7d8c13a5283309a5cf4db0c33986de11a5`.

No batch is trusted until the owner approves the exact digest. The private report with exact IDs, hashes, source paths, Git metadata, plugin manifests, installation records, and license evidence is stored outside this repository. Those records do not independently prove an author or publisher owns an associated repository.

After approval, apply the consolidated runtime decision with:

```sh
skill-manager policy apply-plan <private-plan.json> --digest f51e2728121e6513e5805026398b2e7d8c13a5283309a5cf4db0c33986de11a5 --apply
```

The command does not grant private GitHub backup permission. Restore a transaction with `skill-manager policy restore <transaction-id>`.

## Current operational state

- Library: 1,610 packages; 25 hash-bound runtime-trusted packages; 0 quarantined; 0 private GitHub backup approvals.
- The existing Codex hook is installed and reviewed through Codex's ordinary hook trust flow. Six post-change hook invocations are recorded: four delivered context (18 skill entries total), two delivered none, and none recorded errors. Total estimated context was 6,289 tokens; the largest invocation used 1,993 of the 2,000-token budget. Prompts are not retained, so this small sample cannot distinguish short prompts from relevant tasks that missed. Phase 4's earlier manual session sample measured 9/10 targeted initial tasks and 3/3 post-consolidation tasks; those events predate telemetry.
- The previous pilot consolidation left 1,226 enabled native skills and did not clear Codex's native skill-description overflow. A new exact-hash consolidation plan is deferred until the runtime batch decision is made. Plugin, system, and project skills remain protected by the existing planner.
- Current GitHub sync approval remains 0. Unknown-license packages remain local-only. The separate backup candidate set is limited to packages with observed license text granting redistribution.
- A separate exact-hash backup review found 8 documentation-only packages with a complete Apache-2.0 license marker set. Backup-plan digest: `cee42047af22345b7216e11fae7462b8c364ae0c481c9482a35220fc02f76885`. This does not grant sync approval or authorize a push; the private report records package IDs, hashes, and license-file hashes.
- Codex `--profile` layers a named config file over the base user config. The installed CLI exposes no profile switch that isolates skill discovery; a profile alone is not a supported way to remove the native catalogue. The normal profile remains the fallback.
- The previous environment findings remain separate from manager behavior: `vibeue`, `vgpu`, and Canva authentication failures; unrecognized Ponytail `trusted_content_hash` settings; missing `legacy_notify` command. They were observed before this phase and were not changed.

## Release status

The v0.1 package metadata, build-on-pack, documentation, tests, and CI definition are present. Merge readiness still depends on review of the final commit, a security review for that commit, live telemetry records, evaluation of resolver top-1/top-5 on a labeled set of actual library skills, a post-expansion consolidation dry run, and the owner decision above. No merge, tag, publish, or GitHub library upload was performed.
