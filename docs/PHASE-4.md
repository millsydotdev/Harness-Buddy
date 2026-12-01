# Phase 4: live deployment

## Local deployment

- The validated library contains 1,610 packages; all pass integrity validation.
- Exactly 25 pilot packages are runtime-trusted by content hash. GitHub sync approvals remain 0; quarantined packages remain 0.
- The Codex gateway and `UserPromptSubmit` hook are installed. Codex's `/hooks` review identified the absolute `skill-manager` command; that hook was reviewed and trusted through Codex's normal UI. Existing user instructions and hooks remain present.
- The hook uses an absolute user-local CLI path, and ordinary Codex CLI sessions invoked it successfully.

## Ordinary-session checks

Ten fresh substantial sessions were used for the initial activation sample. Nine targeted prompts selected the expected pilot skill; one general accessibility prompt selected `research` instead of an accessibility skill. Three fresh post-consolidation sessions selected their expected pilot skills (3/3). Hook payloads stayed below the 2,000-token estimate, with the largest measured targeted payload at 1,306 tokens. The first general prompt's payload was 292 tokens. The `tdd` package exposed three supporting-resource paths, and those files were readable.

The hook uses Codex's `session_id` to avoid injecting the same package hash again in a conversation. It stores only a hash of the session ID plus skill IDs and content hashes in the local SQLite index; stale entries expire after 30 days. A changed package hash can be injected again after it is trusted.

The selection rate depends on prompt wording and package size. The 2,000-token cap skips a package whose full instructions exceed the limit; several approved packages are larger than the cap. Codex also reported that its separate native skill catalog exceeded its context budget and omitted 942 skill descriptions. Disabling the 23 exact shared copies did not clear that warning.

An ordinary `workspace-write` session with `on-request` approval created the expected README in a disposable Git workspace. The file was verified as uncommitted; no workspace files outside that temporary repository were changed.

## Limited consolidation

A fresh App Server plan proposed 23 exact, hash-verified shared copies for disable and kept the two plugin-owned pilot copies. Applying the plan changed 23 Codex enable flags; original package files were not deleted.

| State | Enabled native skills |
|---|---:|
| Before pilot | 1,249 |
| After pilot | 1,226 |

Transaction: `2026-12-01T22-06-50.338Z-o6k698`.

Rollback:

```sh
skill-manager harness restore codex 2026-12-01T22-06-50.338Z-o6k698
```

## Operational findings

The user-level Codex hook is installed, trusted, and active. Codex CLI version 0.158.0 completed the ordinary sessions and the workspace edit. The desktop UI itself was not available to the local UI automation surface, so desktop rendering was not independently verified.

Session startup reported three pre-existing MCP connection problems: `vibeue` could not connect to its local endpoint, `vgpu` rejected the configured protocol version, and `canva` lacked a valid access token. Codex also reported unrecognized `trusted_content_hash` settings for another hook and a missing `legacy_notify` hook command. These issues did not stop the test sessions, but those integrations did not pass this check.

## Scalable approval plan

Static review covers all 1,610 packages in 33 hash-bound review groups. It found 1,450 documentation-only packages, 122 packages with executable resources, 22 high-risk packages, 11 medium-risk packages, and 1,577 low-risk packages. There are 1,559 unknown-license signals, 39 permissive-license signals, 11 restrictive-license signals, and one other license signal. Static eligibility is not proof of provenance or safety.

The local policy simulation proposes three low-risk, documentation-only runtime batches containing 1,413 remaining packages. The batches are separate because their recorded source and license groupings differ. With each batch approved by review group after source verification and a fresh hash check, exact shared native matches would project as follows:

| Proposed batch | Packages | Matching enabled shared copies | Projected enabled native skills |
|---|---:|---:|---:|
| Current pilot state | — | — | 1,226 |
| First documentation-only group | 966 | 253 | 973 |
| Second documentation-only group | 8 | 5 | 968 |
| Third documentation-only group | 439 | 466 | 502 |

These batches are proposals only; no additional runtime trust was granted. Unknown or restrictive licensing blocks GitHub sync approval even when local runtime use is separately approved. The 122 packages with executable resources require individual review before runtime trust. High-risk and project-specific packages remain held for individual review. Skill-Manager never executes imported scripts. The current GitHub sync approval count remains 0; local runtime trust does not grant upload permission. Exact package IDs, hashes, private provenance groupings, and source paths remain in the local report and registry.

## Merge readiness

The local pilot is operational and reversible. The remaining native catalog budget warning, MCP failures, routing miss, and unverified desktop UI prevent a clean operational-readiness claim. Do not merge until the requested security review is complete and these limitations have an owner decision.
