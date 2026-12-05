# Phase 6UX.2 — review closure and operational acceptance

## Scope and current verdict

This milestone closes two CLI review findings, prepares a candidate package, and rehearses data preservation and runtime retrieval only in isolated synthetic state. It does not upgrade the owner installation, create a real data backup, edit harness configuration, restart Codex, or retrieve owner-private skill content.

| Gate | Result |
|---|---|
| Review finding A: symlinked executable discovery | Fix present; regression now covers two physical targets and a duplicate symlink alias. |
| Review finding B: complete CLI identities | Fix present; PTY regression checks logical ID, content ID, and plan ID at 42 and 100 columns. |
| Current-head Codex review | Review of `86cea78` found one additional status-count issue; fixed locally with a regression, then request review of the final pushed SHA. |
| Hosted CI | The two prior workflows passed all six supported jobs at `1adf44e`. Changes in this milestone require fresh checks at the final SHA. |
| Isolated supported-runtime rehearsal | To be run against the exact current-head-reviewed package. |
| Owner installation, live MCP, practical retrieval | Pending separate explicit authorization; no real changes made. |

## Review finding evidence

The executable check in `installationDiagnostics()` follows symlinks with `statSync`, checks executable permission on POSIX, and canonicalizes each candidate with `realpathSync` before deduplication. Commit `8f42f24` contains the implementation fix. The added regression creates links to two different executable installations plus an alias to the first; it expects both canonical targets once and a duplicate count of one. The synthetic scripts are never executed by the diagnostic.

The human renderer prints identity-bearing rows vertically and wraps long fields instead of shortening them. Commit `8f42f24` contains the original renderer fix. A later current-head review found that detailed review reports still compressed nested findings into abbreviated table cells and that pagination hints ignored a requested starting offset. The renderer now recursively prints nested records and evidence, wraps the resulting lines, and derives continuation offsets from the response page metadata. Regression coverage checks review content ID, risk code, file path, executable-resource evidence, lifecycle plan IDs, and package-list continuation from offset 10 at 42 and 100 columns. The full JSON report remains the comparison source for exact identities.

The two original review threads and the current-head renderer, pagination, and status-count findings should be replied to and resolved only after their regressions pass on the final pushed SHA. The newly requested Codex review must identify that exact SHA. Historical review at `350b3b9` and prior green CI do not verify this changed commit.

## Candidate and synthetic rehearsal procedure

After the final current-head review is complete, use that reviewed SHA in a clean detached checkout and run the repository validation gate. Pack locally, record the tarball SHA-256, and install it only under a temporary prefix. Invoke its CLI with the isolated Node 24.15.0 executable by absolute path; do not overwrite the global 0.1.0 installation or depend on the old `node` found on PATH.

The rehearsal data home is synthetic schema 4. Seed it with immutable package content, logical/content identities, a selected and pinned version, instruction trust, supporting-resource permission, denied executable-resource permission, a local approved source, and unrelated project `AGENTS.md` content. Before and after candidate operations, compare the registry revision and these exact state values. Verify supported-schema compatibility without migration, trusted search/resolve/load, denied resource access, dependency planning, and runtime MCP `product_status`, receipt start/search/load/page/status/close, and preservation of the project file. Do not execute any package script.

Create and verify a staged maintenance backup against the synthetic home, then exercise verification failure using a separate copied fixture. Never restore in place. Keep the source tree, package tarball, and backup outside the repository.

Record the final candidate's source SHA, embedded build ID, package version, tarball SHA-256, Node engine range, schema range, and production dependency tree in the handover. The installed production tree must not contain the optional Codex SDK.

## Real-installation plan — not authorized or applied

The previously diagnosed selected executable is an old npm-global CLI, resolving through the global package's `dist/cli.js` entry point. It reports package version `0.1.0`, has no embedded build ID or compatibility command, and is selected with Node `v22.23.1`. The known Codex Skill-Manager stanza currently runs that executable with `mcp serve`. The product's data-home rule is `SKILL_MANAGER_HOME` when set, otherwise `$HOME/.local/share/skill-manager`; retain the current effective choice unchanged.

Proposed candidate layout: install the reviewed tarball into a dedicated user-local versioned prefix, preserving the old global package. Configure only the Skill-Manager MCP entry to invoke the absolute supported Node 24.15.0 (or Node 26) executable with the candidate's absolute `dist/cli.js` path and `mcp serve` arguments. Do not change other MCP entries, Canva configuration, the data home, or shell PATH in this plan. Until the user chooses and approves a stable supported Node executable path, the MCP command remains a plan template, not an executable change.

Before any application, recheck the exact executable, Node, selected data home, Skill-Manager MCP stanza, bounded registry schema, and pending journal state. If the schema is not 4, metadata is invalid, or a journal is pending, stop before connecting the candidate to the real home.

The candidate's built-in maintenance backup is compatible with schema 4 and is appropriate for synthetic rehearsal. It snapshots the registry, immutable package store, approved-source metadata and listed sidecars, and memory export, then checks file hashes and package manifests. It does **not** preserve the entire data home, active transaction/update-plan state, Codex configuration, or external project metadata. Its integrity verification reads every copied package file. Since this task excludes Canva package contents and the real library has not been inspected for their presence, do not run it against the owner home. A real change needs an owner-approved, local, byte-preserving snapshot of the complete data home plus the exact affected Codex stanza and relevant project metadata; the owner must select a preservation method that can include excluded bytes without asking this task to inspect them. That snapshot is not an in-place restore mechanism.

Only after separate approval identifying the reviewed commit/build and these exact scopes may the owner installation be changed. The proposed change is limited to installing the candidate in its dedicated prefix and updating the one Skill-Manager MCP command. Do not change registry contents or permissions. Keep the old executable and approved snapshot. Restart/reconnect Codex only after the command edit, then obtain `product_status` from the live server and compare product version, build ID, schema support/detection, compatibility, runtime mode, receipt support, and available tools. If checks fail, stop writers and restore the prior MCP command; do not reconnect the known incompatible old binary to schema 4. Restoring the command restores configuration, not a working runtime.

## Practical retrieval and acceptance boundaries

After an authorized live reconnection, perform a real-harness receipt workflow only for a relevant existing trusted non-Canva skill: start session; search and resolve; resolve declared dependencies; load exact trusted IDs and every page; read only permitted relevant resources; check receipt coverage; close session. Report only sanitized IDs/status/latency metadata, never instruction or resource text. Discovery is distinct from full delivery, and receipt coverage does not prove comprehension or task success.

Current owner-runtime verdict is **pending**: the old CLI is diagnosed but remains installed; no real backup, installation, Codex setting, process, registry, trust, permission, or project file has been changed. Live MCP identity and actual harness skill delivery remain unverified until the separate approval gate is passed.
