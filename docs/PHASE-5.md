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

## Runtime activation decision

The approved runtime report was regenerated after excluding Canva packages and any package that failed verification. Of the 1,413 candidates in the earlier plan, 1,409 unchanged eligible packages were activated transactionally. The final library has 1,434 runtime-trusted packages out of 1,610. Runtime approval did not grant executable-resource permission or private GitHub backup permission. The private report and transaction backup remain outside this repository; rollback is available by transaction ID through `skill-manager policy restore <transaction-id>`.

## Installed-harness library expansion

The follow-up import covered 4,614 skill package instances across the installed harness roots and plugin package roots, excluding Canva-named subtrees before package files were read. It added 141 unique packages and recorded matching provenance for existing content. Fifty-three invalid or credential-like packages were excluded. The library now contains 1,753 hash-verified packages, with 1,435 runtime-trusted and 318 untrusted. All imported content remains subject to the existing hash-bound permissions; the import granted no new trust, executable-resource, or backup permissions. A user-authored `skill-manager-personal` gateway is trusted by its current hash and exposed through supported native skill roots.

## Current operational state

- Library: 1,753 packages; 1,435 hash-bound runtime-trusted packages; 0 quarantined; 0 private GitHub backup approvals.
- The existing Codex hook is installed and reviewed through Codex's ordinary hook trust flow. Six post-change hook invocations are recorded: four delivered context (18 skill entries total), two delivered none, and none recorded errors. Total estimated context was 6,289 tokens; the largest invocation used 1,993 of the 2,000-token budget. Prompts are not retained, so this small sample cannot distinguish short prompts from relevant tasks that missed. Phase 4's earlier manual session sample measured 9/10 targeted initial tasks and 3/3 post-consolidation tasks; those events predate telemetry.
- A normal read-only `codex exec` after installing the packed global runtime delivered the trusted `skill-manager-personal` instructions and `check-skills` instructions. Hook telemetry recorded five candidates, two instruction deliveries, 1,951 estimated tokens, and 552 ms latency. The session made no workspace edits.
- Codex consolidation disabled 984 exact-hash user skill duplicates. The enabled native count is 242 (1,226 before consolidation); plugin, system, and project skills remain protected. Native skill-description overflow is still present and needs a supported Codex control.
- Current GitHub sync approval remains 0. Unknown-license packages remain local-only. The separate backup candidate set is limited to packages with observed license text granting redistribution.
- A separate exact-hash backup review found 8 documentation-only packages with a complete Apache-2.0 license marker set. Backup-plan digest: `cee42047af22345b7216e11fae7462b8c364ae0c481c9482a35220fc02f76885`. Upload remains pending package-integrity, licensing, and security verification, then separate owner approval; no sync approval or push is authorized.
- Codex `--profile` layers a named config file over the base user config. The installed CLI exposes no profile switch that isolates skill discovery; a profile alone is not a supported way to remove the native catalogue. The normal profile remains the fallback.
- The latest automated review for `c33a7277` had no findings. Dedicated security review remains unconfirmed. Canva and its integration were excluded from the current work.

## Release status

The v0.1 package metadata, build-on-pack, documentation, tests, and CI definition are present. Phase 6 remains in development: client adapters beyond Codex are not yet connected or live-verified. The stable global runtime remains separate from this development checkout.
