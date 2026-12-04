# Full project audit — Phase 6A.1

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
| 4 | Resolver returns resource metadata despite permission denial | Confirmed | `src/resolver.ts` metadata is not filtered by effective resource permission; direct reads remain denied. |
| 5 | Executable classification is not bound to package integrity hash | Confirmed | Package hash records path/content/size but not filesystem mode; `src/store.ts` classification can change with mode. |
| 6 | Native consolidation ignored effective instruction-loading permission | Resolved | Current consolidation eligibility checks exact-hash trust and instruction-loading permission in `src/cli.ts`/`src/harness.ts`; existing tests cover denied cases. |
| 7 | Import/index paths lacked resource limits | Confirmed | Archive extraction is bounded, but local package scan/import/index does not enforce aggregate file/byte/time ceilings. Git source work also needs tighter bounds. |
| 8 | Repeated full registry loading and hashing may harm performance | Partially confirmed | FTS bounds ordinary search, while registry parsing and package verification may scale with total data. No broad import/hash/memory/latency benchmark establishes a current limit. |
| 9 | Lexical thresholds can exclude relevant candidates | Confirmed product limitation | Deterministic relevance gates are explainable but can false-negative; owner-labeled evaluation coverage is limited. |
| 10 | Five-skill cap can truncate dependency closure | Confirmed | Resolver clamps the candidate/closure count at five; it lacks an explicit incomplete-closure result and byte/count policy. |
| 11 | Preferences are not project/profile scoped | Confirmed | Preferred skill/pack policy is user-global. New project status IDs and managed guidance do not create project-scoped resolver policy. |
| 12 | Sync defaults to the project owner's private repository | Confirmed, guarded | `src/remote.ts` checks canonical repository/private visibility and stages approved hashes, but a first-time user may still target a private repository they do not own. |
| 13 | Executable/path behavior may limit portability | Partially confirmed | `node:path` is broadly used, but executable/mode and native configuration behavior vary. CI currently covers Ubuntu and one Node version only. |
| 14 | Evaluation coverage may not represent the current catalogue | Unverified | `src/evaluation.ts` has owner-labeled fixtures, but corpus breadth and representativeness are not established. No private corpus was copied into this audit. |
| 15 | Codex-specific dependency is coupled to core install | Confirmed packaging gap | `package.json` requires `@openai/codex-sdk` even for core/MCP-only use. Adapter code is separated in `src/codex.ts`, but installation is not optional. |
| 16 | Reports write into arbitrary current working directories | Confirmed | `src/cli.ts` report generation writes `docs/INVENTORY.md` and `docs/MIGRATION.md` relative to CWD; review output has similar defaults. |
| 17 | Runtime/admin interfaces are insufficiently separated | Partially confirmed | MCP tools expose retrieval and state-changing actions in one server list. Explicit local approval gates exist; no structural read-only profile exists. |
| 18 | Import/index failures can leave partial filesystem/registry state | Partially confirmed | Individual copy failures clean up, and index rebuild exists, but package files, registry, and index do not publish through one journaled transaction. |

## New implementation review

- Session reads are gated on a valid active UUID, page ranges are recorded with the declared content hash, and missing ranges remain incomplete. The receipt uses an in-memory map capped at 50 sessions; old sessions are evicted. It does not retain content or prove client understanding.
- MCP and Codex page helpers enforce output budgets, offsets, and UTF-16 surrogate boundaries. Fixture coverage checks Unicode reconstruction, hashes, and page limits. Read contents are reauthorized by the existing trusted package/resource readers on each call.
- Project status computes a stable path-derived hash from the canonical project root and uses dry-run initialization. Project registration defaults to preview; applying modifies only the managed AGENTS block. The project ID is not a project policy namespace.
- The project ID is an unkeyed, truncated SHA-256 of the canonical absolute path. It omits the raw path from the response but is deterministic and may be guessed from common paths; treat it as a stable identifier, not anonymization. Avoid exposing it beyond the local harness boundary.
- MCP adds read-only harness/capability/activity views and pagination. State-changing operations remain co-located with reads. Activity traces record tool names, IDs, paths, budgets, and outcomes but not prompt or skill contents.
- Codex dynamic tools receive the same session/page contract and current-chat rule. No live Codex App Server session was run as part of this audit.
- Capability import, support reporting, and wiring reject new agent/subagent operations. This preserves the manager as infrastructure while leaving other external harness integration paths intact.
- The Codex MCP test now uses an explicit temporary `skill-manager` fixture executable instead of searching the host PATH for a globally installed package. Existing other subprocess tests use the current Node executable, temporary harness fixtures, or Git fixture repositories; no second global Skill-Manager lookup was found.
- The OpenAI Agents SDK agent example is retained as an optional external client and updated to pass receipt session IDs. The separate `--check` script is the no-model protocol/discovery smoke test.
- Package allowlisting now excludes generated `docs/INVENTORY.md` and `docs/MIGRATION.md` from npm tarballs. Their contents were not inspected; the packaging rule is the privacy protection, and the tracked repository files remain untouched.

## Security and reliability findings

The most important open risks remain local scan/import resource exhaustion; executable policy that is not mode/hash-bound; resource-name metadata disclosure; partial package/registry/index publication; implicit CWD report writes; and one MCP tool surface combining read and administrative actions. Other material gaps are the five-item resolver cap, project-global preferences, incomplete adapter/platform verification, required Codex SDK dependency, and incomplete audit history. Exact trust/sync hash separation, inert imports, path checks, archive limits, npm integrity checks, direct resource authorization, private sync checks, and restore validation have positive source and fixture evidence but are not a guarantee against all attacks.

The additional session feature introduces no authority escalation: it is process-local diagnostic state. It can be misread as proof of comprehension, so tool descriptions and docs explicitly limit that claim. Package/page checksums are useful for client verification but do not make the harness a trusted execution boundary.

## Validation record

The original failing GitHub run [47403721384](https://github.com/millsydotdev/Skill-Manager/actions/runs/47403721384) failed after 139 of 140 tests passed because the test ran `which skill-manager`. The fixture was corrected without weakening assertions. Local suite result: 146 tests passed. `npm audit --audit-level=high` reported 0 vulnerabilities. `npm pack --dry-run --json` included the new runtime modules and both OpenAI SDK examples, excluded both generated runtime reports, and contained 58 entries. Build, clean install/worktree, explicit MCP protocol smoke, and isolated packaged-install outcomes are recorded in [Phase 6A.1](PHASE-6A.1.md) after the final clean-checkout run.

## Priorities

Phase 6B begins with input limits, executable metadata binding, effective permission filtering, recoverable package/registry/index updates, explicit report destinations, cross-process/crash tests, and a structurally read-only MCP mode. Phase 6C follows with identity/version/lock/dependency semantics. Stable public contracts and optional Codex dependency work precede broader adapter expansion. The [roadmap](ROADMAP.md) contains acceptance criteria and dependency ordering. No Phase 6B implementation is part of this audit baseline.
