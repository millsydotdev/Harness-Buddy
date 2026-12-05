# Phase 6A — Repository baseline and readiness

Historical snapshot: this report records the initial Phase 6A assessment before the Phase 6A.1 reconciliation. Its “uncommitted” inventory and test/branch numbers are not current. Use [Phase 6A.1](PHASE-6A.1.md), [Feature Matrix](FEATURE-MATRIX.md), and [Roadmap](ROADMAP.md) for the reconciled baseline and next work.

## Status

Assessment and documentation are published on the development branch. The initial documentation commit `978be22742633797116cf378822e72143d6e35d1` was pushed and independently verified against both `git ls-remote` and the GitHub branch API. Existing user edits remain uncommitted and unstaged by this assessment.

## Snapshot

- Repository: `millsydotdev/Skill-Manager` (`origin`); GitHub reports it is private.
- Branch: `codex/phase-6-universal-harnesses`.
- Starting local HEAD: `b134dc1` (`test modern MCP skill tool calls`).
- Remote branch at inspection: `7edde255d93747a765a6e1a3ce43025cd08b4e54`.
- Existing local commits not on remote: `104287a` (`feat: add universal harness support and setup flows`), `b134dc1`.
- Root `main` is locally behind its remote by 16 commits; no work was based on or pushed to `main`.
- Existing user changes at start: 16 modified tracked files, one deleted example, three untracked source/example files. They were preserved and not staged by the assessment.

## Validation results

| Check | Result | Limit |
| --- | --- | --- |
| `npm ls --depth=0` | Pass; installed dependencies match declared top-level packages | Does not verify a clean install from scratch |
| `npm test` | Pass; TypeScript build and 146 tests passed | Tests are local fixtures, not complete platform or live-harness coverage |
| `npm audit` | Pass; zero reported vulnerabilities | Advisory database and dependency graph can change |
| `npm pack --dry-run --json` | Pass; build succeeded and package contained 50 entries | Dry run does not publish or prove consumer install behavior |
| Installed runtime maintenance validation | 1,871 packages valid; index rebuilt | The command created a local backup snapshot and rebuilt the installed index; no trust or harness settings were changed |
| Harness status | Codex, Claude, Gemini, OpenCode, Pi, Cursor, Antigravity, Melvu, Goose, and Aider detected/configured to varying levels | OpenCode, Pi, Goose report live permission verification; Codex live route was observed but its permission check is false; other installed routes lack live verification or are unknown |
| Remote identity | `millsydotdev/Skill-Manager`, private, default branch `main` | Read-only repository metadata check |
| Remote branch comparison | Remote phase-6 branch at `7edde255`; local branch is two commits ahead | No push performed by the baseline checks |

The Skill-Manager MCP methods `project_status`, `skill_session_start`, and `skill_session_status` were unavailable in this runtime tool catalog. The audit used the installed CLI, repository evidence, and available `skill_resolve`/`skill_search`/`skill_load_v1` operations instead.

## Feature baseline

Use [Feature Matrix](FEATURE-MATRIX.md) as the canonical feature ledger. High-level current state:

- **Implemented and exercised:** local package discovery/import, content hashing, SQLite FTS5 search, exact-hash trust, direct resource permission checks, static review, bounded resolver output, archive extraction, backup/restore, MCP, CLI, and multiple reversible harness configuration paths.
- **Partial:** general package lifecycle, version/dependency model, local-input limits, transactional imports, project-scoped preferences, resource metadata filtering, public API contracts, adapter compatibility, and cross-platform support.
- **Experimental:** in-memory transfer receipts and Codex dynamic-tool route.
- **Missing:** stable exported SDK, lockfile/version constraints, general uninstall/replace/deprecate/offline export, profile-scoped policy, formal API compatibility policy, read-only MCP profile, full cross-platform CI, and lifecycle/audit logging.

## Confirmed issues and architectural risks

1. Local package scan/import lacks aggregate byte/file/time limits. Archive extraction is bounded.
2. Executable-resource classification depends partly on filesystem mode that is not part of the package hash.
3. Resolver resource metadata is not filtered by effective resource permission. Direct resource reads are still checked.
4. The resolver hard-caps selection/dependency closure at five packages and uses heuristic score thresholds.
5. Preferences are user-global, not project/profile-scoped.
6. Scan/import/review reports write to paths relative to the current working directory by default.
7. Package files, registry, and index publication are not one recoverable transaction.
8. One MCP surface includes read and administrative/write tools.
9. The npm package requires the Codex SDK even when only core or MCP functionality is used.
10. Cross-platform and real-corpus performance/relevance evidence is incomplete.

Detailed verification for all 18 supplied suspected findings is in [Full Project Audit](FULL-PROJECT-AUDIT.md); threat boundaries and follow-up controls are in [Security Threat Model](SECURITY-THREAT-MODEL.md).

## Known debt and open decisions

- Bound local scan/import/index work and test adversarial large trees.
- Add crash-safe package/registry/index recovery and failure-injection tests.
- Bind executable classification to immutable package metadata.
- Filter resource path metadata through current policy.
- Remove implicit current-working-directory report writes.
- Define publisher-qualified package identity, semantic versions, dependency constraints, and lock format before migrating the registry.
- Decide public CLI/MCP/library compatibility and structured error schemas.
- Isolate Codex SDK as an optional adapter dependency.
- Define project/profile configuration precedence.
- Confirm licensing, security disclosure, release provenance, and supported OS matrix.

## Next implementation phase: Phase 6B

See [Roadmap](ROADMAP.md). Acceptance criteria:

1. Local scan/import rejects packages above documented file-count, per-file, total-byte, and elapsed-work limits without partial registration.
2. Executable-resource classification and policy are bound to the exact package hash; changing mode or content cannot silently change its classification/approval.
3. Resolver outputs omit resource names that current policy denies, while direct reads remain independently denied and hash-verified.
4. Failure injection after file copy, registry publication, and index update leaves a consistent registry/library/index or a documented recovery transaction.
5. CLI scan/import/review reports require an explicit output path or use a private data-home destination; unrelated CWDs remain unchanged by default.
6. Cross-process tests prove registry writes serialize or fail with a stale-revision error, with no lost updates or shared temporary-file collision.
7. Read-only MCP mode exposes no mutating tool; test calls cannot create/import, change trust/configuration, or perform remote actions.

No registry migration, broad rewrite, trust changes, skill activation, or native-skill consolidation was performed.
