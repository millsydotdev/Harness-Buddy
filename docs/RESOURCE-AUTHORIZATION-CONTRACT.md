# Resource authorization contract

`trustedSkillResourcePaths` and `readTrustedSkillResource` in `src/skills.ts` define which package resources may be delivered. Decisions use current exact-hash trust, package logical identity, runtime eligibility, instruction and supporting-resource permissions, executable-resource approval, format metadata and file integrity. Binary and unknown classifications are withheld. A single resource read revalidates the package and path; callers must not authorize from an earlier search result alone.

`trustedSkillDirectoryExposure` returns true only when every resource in the package currently passes the managed resource policy. CLI `get` omits a broad package path when that test fails; `resource` reads one approved relative path without giving the caller a package-directory handle. Codex only advertises additional directories after the same whole-directory check. Prompt hooks and native publication use the filtered file set.

Native publication ownership is recorded in a private manifest under the manager data home. Cleanup is limited to previously manifested files whose current bytes still match their recorded hashes. Modified files and untracked collisions fail closed. A manifest is not a filesystem-wide revocation mechanism: copies made by a harness or user elsewhere cannot be discovered or revoked. The same-user process can still modify files between checks; this local filesystem boundary is not protection against a hostile process running as the same user.

## Evidence and remaining limits

Regressions cover permission-filtered directory exposure, individual CLI resource reads and denial after revocation, stale manager-owned resource cleanup, permission restoration, rollback, modified manager files and foreign legacy collisions (`src/skills.test.ts`). Crash injection around each native-publication file operation, shared roots, aliased package identities, selected-version changes and a preview API are not yet covered. See [Phase 6D.2A.1](PHASE-6D.2A.1.md).
