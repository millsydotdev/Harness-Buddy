# Full project audit — Phase 6A.1

> Architecture follow-up: this historical audit's statement that the Codex SDK was a required runtime dependency was superseded. The current package keeps it out of runtime dependencies, and core package operations do not import it. The Harness Buddy adapter-independence correction is tracked in the current source, [Project Direction](PROJECT-DIRECTION.md), and [Target Architecture](TARGET-ARCHITECTURE.md); the dated Phase 6A.1 findings below are retained as historical evidence.

## Scope and method

This audit rechecks the reconciled implementation on `codex/phase-6-universal-harnesses`, including tracked and previously untracked source, tests, package metadata, workflow, examples, and documentation. It considers the whole source surface (`approved_sources`, archive, capabilities, CLI, Codex, evaluation, feedback, guidance, harness, maintenance, MCP, memory, project, remote, resolver, review, routing, skill sessions, skills, sources, store, and shared types), and uses existing fixture tests plus the current changes. It does not inspect the private local skill library or registry, alter trust/configuration state, execute imported skill content, or run a live model.

The code audit is local and static plus fixture execution; no managed/cloud source-code scanner was run. Dependency advisories were checked separately with npm audit. Feature-by-feature status, evidence, dependencies, priorities, and completion criteria are in the [feature matrix](FEATURE-MATRIX.md).

## Reconciled product and architecture

The package remains local-first Agent Skills infrastructure: package/source lifecycle, exact-hash trust, deterministic search, permission-checked reads, CLI/MCP protocols, diagnostics, and optional harness setup. It does not perform model inference. The restored Agents SDK example is an external host-side integration; a separate tool-discovery script performs no model call. New agent and subagent capability imports/wiring are disabled while legacy records remain represented. Core and MCP do not require an Agents SDK dependency, although `@openai/codex-sdk` remains a required runtime package dependency, which is an outstanding packaging-boundary gap.

New unpublished implementation now present in the branch adds project status/registration operations, in-memory transfer receipts, paged/checksummed skill and resource reads, paginated capability/activity results, Codex dynamic-tool support, and shared current-chat guidance. Receipt status proves only character coverage. Sessions are process-local and disappear on server restart.

## Earlier Phase 6A findings disposition

| # | Earlier finding | Phase 6A.1 status | Current evidence and remaining gap |
|---|---|---|---|
| 1 | Registry read-modify-write lacked concurrency protection | Partially resolved | `src/store.ts` has SQLite write locking and revision checks, with a concurrent-writer fixture. Crash consistency and broad cross-process fault injection remain unverified. |
| 2 | Registry writes shared a temporary filename | Resolved | `src/store.ts` creates unique PID/UUID temporary names and atomically renames. Retain collision/failure tests. |
| 3 | Resource path filtering is not enforceable access control | Resolved as an access-control concern | `src/skills.ts` rechecks trust, membership, permission, and integrity on direct reads. Listing resource names remains metadata, not authorization. |
| 4 | Resolver returns resource metadata despite permission denial | Confirmed | Resolved in Phase 6B: `src/resolver.ts` and `src/skills.ts` share the effective permission filter; direct reads still recheck policy and identity. |
| 5 | Executable classification is not bound to package integrity hash | Confirmed | Resolved for new imports in Phase 6B: format 2 binds normalized mode and deterministic class; legacy hashes stay unchanged and legacy executable reads remain denied. |
| 6 | Native consolidation ignored effective instruction-loading permission | Resolved | Current consolidation eligibility checks exact-hash trust and instruction-loading permission in `src/cli.ts`/`src/harness.ts`; existing tests cover denied cases. |
| 7 | Import/index paths lacked resource limits | Confirmed | Phase 6B adds bounded local scan/import reads and Git time/storage limits. Registry/index size ceilings are absent; Git storage polling can overshoot briefly. |
| 8 | Repeated full registry loading and hashing may harm performance | Partially confirmed | FTS bounds ordinary search, while registry parsing and package verification may scale with total data. No broad import/hash/memory/latency benchmark establishes a current limit. |
| 9 | Lexical thresholds can exclude relevant candidates | Confirmed product limitation | Deterministic relevance gates are explainable but can false-negative; owner-labeled evaluation coverage is limited. |
| 10 | Five-skill cap can truncate dependency closure | Confirmed | Resolver clamps the candidate/closure count at five; it lacks an explicit incomplete-closure result and byte/count policy. |
| 11 | Preferences are not project/profile scoped | Confirmed | Preferred skill/pack policy is user-global. New project status IDs and managed guidance do not create project-scoped resolver policy. |
| 12 | Sync defaults to the project owner's private repository | Resolved for missing configuration | `src/remote.ts` now requires `HARNESS_BUDDY_GITHUB_REPOSITORY`; configured destinations still undergo canonical identity and private-visibility checks. |
| 13 | Executable/path behavior may limit portability | Partially confirmed | `node:path` is broadly used, but executable/mode and native configuration behavior vary. CI currently covers Ubuntu and one Node version only. |
| 14 | Evaluation coverage may not represent the current catalogue | Unverified | `src/evaluation.ts` has owner-labeled fixtures, but corpus breadth and representativeness are not established. No private corpus was copied into this audit. |
| 15 | Codex-specific dependency is coupled to core install | Confirmed packaging gap | `package.json` requires `@openai/codex-sdk` even for core/MCP-only use. Adapter code is separated in `src/codex.ts`, but installation is not optional. |
| 16 | Reports write into arbitrary current working directories | Confirmed | Resolved for CLI scan/import reports in Phase 6B: defaults use the private data home; `--no-report` and `--report-output` are available. Review summary defaults to the private report directory. |
| 17 | Runtime/admin interfaces are insufficiently separated | Partially confirmed | Phase 6B adds a runtime MCP allowlist with direct-dispatch checks and explicit `--admin`. CLI remains an administrative surface by design. |
| 18 | Import/index failures can leave partial filesystem/registry state | Partially confirmed | Phase 6B journals staged import moves, registry snapshots, and index recovery. Backup restore/pull, pre-journal staging cleanup, and full interruption injection remain open. |

## New implementation review

- Session reads are gated on a valid active UUID, page ranges are recorded with the declared content hash, and missing ranges remain incomplete. Receipts cap at 32 live sessions and reject capacity without silent eviction; sessions expire after 30 minutes and do not retain content or prove client understanding.
- MCP and Codex page helpers enforce output budgets, offsets, and UTF-16 surrogate boundaries. Fixture coverage checks Unicode reconstruction, hashes, and page limits. Read contents are reauthorized by the existing trusted package/resource readers on each call.
- Project status computes a stable path-derived hash from the canonical project root and uses dry-run initialization. Project registration defaults to preview; applying modifies only the managed AGENTS block. The project ID is not a project policy namespace.
- The project ID is an unkeyed, truncated SHA-256 of the canonical absolute path. It omits the raw path from the response but is deterministic and may be guessed from common paths; treat it as a stable identifier, not anonymization. Avoid exposing it beyond the local harness boundary.
- MCP runtime mode exposes an explicit read-only allowlist; direct calls to hidden administrative tools are rejected. Administrative tools remain available only through explicit `--admin`. Activity traces record tool names, IDs, paths, budgets, and outcomes but not prompt or skill contents.
- Codex dynamic tools receive the same session/page contract and current-chat rule. No live Codex App Server session was run as part of this audit.
- Capability import, support reporting, and wiring reject new agent/subagent operations. This preserves the manager as infrastructure while leaving other external harness integration paths intact.
- The Codex MCP test now uses an explicit temporary `harness-buddy` fixture executable instead of searching the host PATH for a globally installed package. Existing other subprocess tests use the current Node executable, temporary harness fixtures, or Git fixture repositories; no second global Harness Buddy lookup was found.
- The OpenAI Agents SDK agent example is retained as an optional external client and updated to pass receipt session IDs. The separate `--check` script is the no-model protocol/discovery smoke test.
- Package allowlisting now excludes generated `docs/INVENTORY.md` and `docs/MIGRATION.md` from npm tarballs. Their contents were not inspected; the packaging rule is the privacy protection, and the tracked repository files remain untouched.

## Security and reliability findings

The current status is tracked in [Phase 6B.1](PHASE-6B.1.md). Material open risks include local scan resource exhaustion beyond declared bounds, registry/index sizing, sampled Git disk enforcement, crash-atomic multi-store backup restoration, safe orphan-stage cleanup, incomplete process-kill coverage, the five-item resolver cap, project-global preferences, incomplete adapter/platform verification, and required Codex SDK dependency. Receipt status now withholds historical resource paths when current authorization is denied. Exact trust/sync hash separation, inert imports, path checks, archive limits, npm integrity checks, direct resource authorization, private sync checks, and restore validation have positive source and fixture evidence but are not a guarantee against all attacks.

The additional session feature introduces no authority escalation: it is process-local diagnostic state. It can be misread as proof of comprehension, so tool descriptions and docs explicitly limit that claim. Package/page checksums are useful for client verification but do not make the harness a trusted execution boundary.

## Validation record

The original failing GitHub run [47403721384](https://github.com/millsydotdev/Harness Buddy/actions/runs/47403721384) failed after 139 of 140 tests passed because the test ran `which harness-buddy`. The fixture was corrected without weakening assertions. Local suite result: 146 tests passed. `npm audit --audit-level=high` reported 0 vulnerabilities. `npm pack --dry-run --json` included the new runtime modules and both OpenAI SDK examples, excluded both generated runtime reports, and contained 58 entries. Build, clean install/worktree, explicit MCP protocol smoke, and isolated packaged-install outcomes are recorded in [Phase 6A.1](PHASE-6A.1.md) after the final clean-checkout run.

## Priorities

Phase 6B began with input limits, executable metadata binding, effective permission filtering, recoverable package/registry/index updates, explicit report destinations, cross-process/crash tests, and a structurally read-only MCP mode. The implementation delta and remaining gaps are recorded below. Phase 6C follows with identity/version/lock/dependency semantics. Stable public contracts and optional Codex dependency work precede broader adapter expansion. The [roadmap](ROADMAP.md) contains acceptance criteria and dependency ordering.
## Phase 6B implementation delta

`docs/PHASE-6B.1.md` is the current implementation ledger. The registry journal now survives index reconciliation and portable pull stages package moves with the registry. Scan discovery reports incomplete results distinctly, with a 256 MiB aggregate bound. Backup restore remains outside a single durable transaction across package files, registry, memory, and sidecars; safe orphan cleanup and the full process-kill matrix remain unresolved. Verification status for this development commit is recorded in Phase 6B.1 after local checks and remote CI.
