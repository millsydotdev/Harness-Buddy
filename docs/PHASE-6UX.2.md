# Phase 6UX.2 — review closure and operational acceptance

## Scope and current verdict

This milestone addresses PR review findings, packages a candidate, and rehearses data preservation and runtime retrieval only in isolated synthetic state. It does not upgrade the owner installation, create a real data backup, edit harness configuration, restart Codex, or retrieve owner-private skill content.

| Gate | Result |
|---|---|
| Review finding A: symlinked executable discovery | Fixed in `8f42f24`; regressions cover two physical targets and a duplicate symlink alias. |
| Review finding B: complete CLI identities | Fixed in `8f42f24`; PTY regression checks logical ID, content ID, and plan ID at 42 and 100 columns. |
| Additional Codex findings | Nested review evidence and pagination fixed in `86cea78`; unknown registry counts fixed in `567a2ff`; terminal control characters escaped in `0c79108`. Each thread has a reply and is resolved. |
| Current-head Codex review | Codex reviewed `3537796adb` and reported no major issues. A final documentation-only closeout commit will receive a separate current-head review. |
| Hosted CI | Both six-job runs for `3537796` failed before tests because GitHub reported an account spending-limit/payment block: [push](https://github.com/millsydotdev/Skill-Manager/actions/runs/47567609446), [PR](https://github.com/millsydotdev/Skill-Manager/actions/runs/47567613574). |
| Isolated supported-runtime rehearsal | Passed on the exact packed `3537796` candidate under Node `24.15.0`; details below. |
| Owner installation, live MCP, practical retrieval | Pending separate explicit authorization; no real changes made. |

## Review finding evidence

The executable check in `installationDiagnostics()` follows symlinks with `statSync`, checks executable permission on POSIX, and canonicalizes each candidate with `realpathSync` before deduplication. Commit `8f42f24` contains the implementation fix. The added regression creates links to two different executable installations plus an alias to the first; it expects both canonical targets once and a duplicate count of one. The synthetic scripts are never executed by the diagnostic.

The human renderer prints identity-bearing rows vertically and wraps long fields instead of shortening them. Commit `8f42f24` contains the original renderer fix. A later current-head review found that detailed review reports still compressed nested findings into abbreviated table cells and that pagination hints ignored a requested starting offset. The renderer now recursively prints nested records and evidence, wraps the resulting lines, and derives continuation offsets from the response page metadata. Regression coverage checks review content ID, risk code, file path, executable-resource evidence, lifecycle plan IDs, and package-list continuation from offset 10 at 42 and 100 columns. The full JSON report remains the comparison source for exact identities.

The original two findings and each additional Codex finding were replied to with the fixing commit and regression evidence, then resolved. Review of `567a2ff` found control-sequence injection in package-controlled terminal text; `0c79108` escapes terminal controls before rendering. Review of `0c79108` found that doctor findings still truncated recovery guidance; `3537796` switches long-text rows to word-wrapped vertical rendering. PTY coverage checks synthetic ANSI text and complete doctor recovery commands at 42 and 100 columns. Codex completed its review of `3537796adb` with “Didn't find any major issues”; the final docs-only closeout commit will get a separate review. The latest CodeRabbit comment is a free-plan walkthrough comparing `350b3b9` to `53e97f1`, so it is stale and is not line-by-line review of this head. Historical review and prior green CI do not verify these changes.

## Repository and isolated acceptance evidence

A clean detached checkout of `3537796` on Linux x64 / Node `24.15.0` passed `npm ci`, `npm run build`, `npm test` (250/250), `npm run test:package`, `npm audit --audit-level=high` (0 vulnerabilities), `npm pack --dry-run --json` (96 files), and `git diff --check`. The package reports version `0.1.0`, build ID `3537796adb80-2e425743ef0e`, Node range `^24.15.0 || ^26.0.0`, and registry schemas 1–4. Its production tree contains only `semver` and `yaml`; the optional Codex SDK is absent. Packed-install workflow elapsed time was 6,427 ms in the synthetic fixture.

The isolated prefix installed the exact tarball and invoked its CLI and runtime MCP server with Node `24.15.0`. On a synthetic schema-4 library, compatibility required no migration or recovery; dependency planning returned the trusted two-package closure; trusted instructions and permitted supporting notes loaded; executable resource reads stayed denied; the receipt completed; and `product_status` reported the packaged build ID. Existing project metadata and authoritative registry bytes remained unchanged during retrieval. A staged backup verified, a tampered copy failed verification, stale lifecycle plans were rejected, and in-place restore remained disabled. No imported script was executed. The tarball SHA-256 is recorded in the task handover rather than this package-included document.

## Candidate and synthetic rehearsal procedure

After the final current-head review is complete, use that reviewed SHA in a clean detached checkout and run the repository validation gate. Pack locally, record the tarball SHA-256, and install it only under a temporary prefix. Invoke its CLI with the isolated Node 24.15.0 executable by absolute path; do not overwrite the global 0.1.0 installation or depend on the old `node` found on PATH.

The rehearsal data home is synthetic schema 4. Seed it with immutable package content, logical/content identities, a selected and pinned version, instruction trust, supporting-resource permission, denied executable-resource permission, a local approved source, and unrelated project `AGENTS.md` content. Before and after candidate operations, compare the registry revision and these exact state values. Verify supported-schema compatibility without migration, trusted search/resolve/load, denied resource access, dependency planning, and runtime MCP `product_status`, receipt start/search/load/page/status/close, and preservation of the project file. Do not execute any package script.

Create and verify a staged maintenance backup against the synthetic home, then exercise verification failure using a separate copied fixture. Never restore in place. Keep the source tree, package tarball, and backup outside the repository.

Record the final candidate's source SHA, embedded build ID, package version, tarball SHA-256, Node engine range, schema range, and production dependency tree in the handover. The installed production tree must not contain the optional Codex SDK.

## Real-installation plan — not authorized or applied

The previously diagnosed selected executable is an old npm-global CLI, resolving through the global package's `dist/cli.js` entry point. It reports package version `0.1.0`, has no embedded build ID or compatibility command, and is selected with Node `v22.23.1`. The known Codex Skill-Manager stanza currently runs that executable with `mcp serve`. The product's data-home rule is `SKILL_MANAGER_HOME` when set, otherwise `$HOME/.local/share/skill-manager`; retain the current effective choice unchanged.

Proposed candidate layout: install the reviewed tarball into a dedicated user-local versioned prefix, preserving the old global package. Provision a supported Node runtime in a stable user-local versioned path, then configure only the Skill-Manager MCP entry with that runtime's absolute executable and the candidate's absolute `dist/cli.js` plus `mcp serve` arguments. Codex configuration does not expand `$HOME`; substitute resolved absolute paths only after approval. Do not change other MCP entries, Canva configuration, the data home, or shell PATH. The exact candidate commit/build must be rechecked against the final reviewed head before application.

Before any application, recheck the exact executable, Node, selected data home, Skill-Manager MCP stanza, bounded registry schema, and pending journal state. If the schema is not 4, metadata is invalid, or a journal is pending, stop before connecting the candidate to the real home.

The candidate's built-in maintenance backup is compatible with schema 4 and is appropriate for synthetic rehearsal. It snapshots the registry, immutable package store, approved-source metadata and listed sidecars, and memory export, then checks file hashes and package manifests. It does **not** preserve the entire data home, active transaction/update-plan state, Codex configuration, or external project metadata. Its integrity verification reads every copied package file. Since this task excludes Canva package contents and the real library has not been inspected for their presence, do not run it against the owner home. A real change needs an owner-approved, local, byte-preserving snapshot of the complete data home plus the exact affected Codex stanza and relevant project metadata; the owner must select a preservation method that can include excluded bytes without asking this task to inspect them. That snapshot is not an in-place restore mechanism.

Only after separate approval identifying the reviewed commit/build and these exact scopes may the owner installation be changed. The proposed change is limited to installing the candidate in its dedicated prefix and updating the one Skill-Manager MCP command. Do not change registry contents or permissions. Keep the old executable and approved snapshot. Restart/reconnect Codex only after the command edit, then obtain `product_status` from the live server and compare product version, build ID, schema support/detection, compatibility, runtime mode, receipt support, and available tools. If checks fail, stop writers and restore the prior MCP command; do not reconnect the known incompatible old binary to schema 4. Restoring the command restores configuration, not a working runtime.

## Practical retrieval and acceptance boundaries

After an authorized live reconnection, perform a real-harness receipt workflow only for a relevant existing trusted non-Canva skill: start session; search and resolve; resolve declared dependencies; load exact trusted IDs and every page; read only permitted relevant resources; check receipt coverage; close session. Report only sanitized IDs/status/latency metadata, never instruction or resource text. Discovery is distinct from full delivery, and receipt coverage does not prove comprehension or task success.

Current owner-runtime verdict is **pending**: the old CLI is diagnosed but remains installed; no real backup, installation, Codex setting, process, registry, trust, permission, or project file has been changed. Live MCP identity and actual harness skill delivery remain unverified until the separate approval gate is passed.
