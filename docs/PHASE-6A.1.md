# Phase 6A.1 — Reconciled development baseline

## Outcome and scope

Phase 6A.1 reconciles the previously unpublished implementation with the existing `codex/phase-6-universal-harnesses` branch, fixes the clean-checkout CI test dependency, updates the full feature/security audit, and publishes the complete baseline. No Phase 6B feature implementation is included.

Starting local and remote commit: `ee461b5f5617baa0b0770c8ede48a3641dea155e`. The starting branch had no unpublished commits or divergence; the working tree held unstaged implementation, tests, example changes, and documentation. There were no stashes or additional worktrees. Local branches were `codex/phase-6-universal-harnesses`, `main`, and `phase-2-automatic-runtime`; their remote counterparts were inspected. `main` was already behind its remote and was not changed. Generated `dist/` and `node_modules/` are ignored and excluded.

The branch remains `codex/phase-6-universal-harnesses`; commits and verified remote SHA are reported in the final handover and branch history. This report is the durable record of baseline state and validation, while the [feature matrix](FEATURE-MATRIX.md) is the actionable capability ledger.

## Reconciled implementation

Previously unpublished implementation now in the branch:

- `src/guidance.ts`: shared current-chat/no-agent-dispatch guidance.
- `src/skill_sessions.ts`: in-memory task receipt sessions and range-completeness reporting.
- `src/project.ts`: opaque project status and dry-run-first project registration operations.
- `src/mcp.ts`: project/harness/capability/activity tools, required session IDs for reads, paged package/resource content, and trace pagination.
- `src/codex.ts`: current-chat guidance, receipt-aware dynamic tools, and Unicode-safe budgeted content pages.
- `src/store.ts`: offset pagination for local tool traces.
- `src/capabilities.ts`: disables new agent/subagent import and wiring; legacy registry records remain represented.
- `package.json`: includes the two new runtime modules in the package file list.
- `package.json`, `src/package.test.ts`: include runtime modules and exclude generated runtime reports from npm tarballs.
- `src/project.test.ts`, `src/skills.test.ts`: project, session, paging, MCP, security-boundary, and capability tests.

The OpenAI Agents SDK integration remains as an external host-side example in `examples/openai-agents-sdk/skill_manager_agent.py` and now follows the receipt contract. `skill_manager_mcp_check.py` separately checks MCP tool discovery without a model call. The Skills Manager core does not invoke a model. Agent/subagent capability import/wiring is disabled; useful external harness integrations remain supported.

## CI failure and correction

GitHub run [47403721384](https://github.com/millsydotdev/Skill-Manager/actions/runs/47403721384) failed because `src/skills.test.ts` invoked `which skill-manager` and required the developer's global package installation. The test now creates an explicit temporary executable in its controlled PATH and compares exact configuration against that fixture. Assertions for idempotent setup, rollback, and preserving a different server configuration remain intact. A scan of test subprocesses found no other global `skill-manager` lookup; remaining subprocess use is Node, temporary harness executables, or temporary Git fixture repositories.

## Private-data review

Only repository source, tests, examples, package metadata, and public documentation were considered for staging. `dist/` and `node_modules/` remain ignored. No private registry, imported skill package, user library, credentials, authentication configuration, private source path, session log, telemetry, review report, backup, or local harness configuration was included. The package allowlist now explicitly excludes the generated `docs/INVENTORY.md` and `docs/MIGRATION.md` reports; their contents were not inspected, and their tracked repository copies remain untouched. No Canva package or integration was inspected, modified, or activated. The optional SDK example's task call was not run.

## Validation

| Check | Result | Scope and limits |
|---|---|---|
| `npm test` | Pass: 146 tests, 0 failures | Includes build and fixture tests; does not establish cross-platform/live harness compatibility. |
| `npm ci` | Pass in detached clean worktree at `4275348`; installed 8 packages from the lockfile | npm reported 0 vulnerabilities. |
| `npm run build` | Pass in the clean worktree | TypeScript compilation succeeded. |
| `npm audit --audit-level=high` | Pass: 0 vulnerabilities | Point-in-time registry advisory result. |
| `npm pack --dry-run --json` | Pass: 58 entries; includes `dist/guidance.js`, `dist/skill_sessions.js`, docs, and both SDK examples; excludes the two generated reports | Does not publish the package. |
| CLI smoke | Pass: `--help` and `init --project <temporary-directory> --dry-run` | Clean worktree with isolated `HOME` and `SKILL_MANAGER_HOME`. |
| MCP protocol/tool discovery | Pass: MCP `2025-06-18` stdio handshake, 20 tools discovered, session start returned an ID | Clean worktree; no skill content was transferred by the standalone smoke. |
| Registry/integrity tests | Pass in isolated fixtures within the 146-test suite | No user's real registry/library was read or changed. |
| Harness adapter tests | Pass for isolated configuration fixtures within the suite | Distinct from live harness verification; none was run in Phase 6A.1. |
| Fresh checkout and clean install | Pass in `/tmp/skill-manager-phase6a1-clean`, detached at `4275348`; `npm ci`, build, and all 146 tests passed | Only the report-only documentation follow-up is outside this exact worktree run; all source/tests/package metadata/audit docs were present. |
| Isolated package install/use | Pass: temporary tarball install and packaged `skill-manager --help` smoke | `npm install --ignore-scripts` used a temporary local tarball; no npm publish or release. |
| `git diff --check` | Pass | Checked before staging and repeated on the final committed diff. |
| SDK example syntax | Pass: both Python examples compile | Syntax-only; no SDK installation or model call. |

The initial historical local audit recorded four harnesses with then-current live permission checks on 3 December 2026. Those checks were not repeated here; do not treat them as current. This pass distinguishes fixture tests, protocol smoke checks, and live harness checks.

The clean worktree test result was 146 passed, 0 failed, 0 skipped. `npm audit --audit-level=high` reported 0 vulnerabilities. An npm tarball was installed in an isolated prefix and its packaged CLI returned usage successfully. These checks did not use a global Skill-Manager, the private registry/library, existing user harness settings, AI authentication, or a live model.

## Audit conclusions and remaining gaps

Earlier Phase 6A findings were re-evaluated in [Full Project Audit](FULL-PROJECT-AUDIT.md). Resolved findings include unique registry temporary filenames and the consolidation instruction-loading permission check. The resource broker enforces permission on direct reads, but resolver metadata filtering remains open. Registry write locking is implemented and has a concurrency fixture, while crash/fault recovery remains incomplete. The full matrix covers package install/update/versioning/pinning/removal/archive/replace/rollback, sources/offline bundles/locks/dependencies, catalogue filtering/alternatives/profiles/duplicates, harness/CLI/MCP interfaces, trust/resource/path/transaction security, scale, UX, distribution, memory, project/session state, feedback, evaluation, maintenance, source verification, and backup/sync.

Remaining P0 findings: bound local scan/import/index work; bind executable classification to package hash; filter permission-denied resource metadata; make package/registry/index updates recoverable; stop implicit CWD report writes; and provide structural read-only/admin interface separation. Other high-priority gaps are the five-skill closure cap, global-only preferences, incomplete API/versioning, required Codex SDK dependency, incomplete platform CI, and lack of broad crash/resource/performance tests.

## External verification and status

The repository was verified private (`millsydotdev/Skill-Manager`) before publication. The branch was pushed without force after reviewing the staged set. Implementation and audit commits are `ac3c725` (receipt-backed delivery and retained external SDK example), `94c57b5` (receipt/paging tests and isolated PATH fixture), and `4275348` (granular feature/security audit). A report-only follow-up records the final clean-checkout results. Final local/remote SHA and the new GitHub Actions run URL/status are recorded in the handover; pending CI is reported as pending, not passed.

## Next phase

Phase 6B should address the P0 integrity and recovery items first, in the dependency order in [Roadmap](ROADMAP.md). Do not start publisher/version identity, broad adapter expansion, or Phase 6C work until the Phase 6B acceptance criteria are met. No owner decision about registry migration, SDK API policy, backup retention, or OS support is implied by this audit.
