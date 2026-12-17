# Full integration audit

## Status and scope

Audit baseline: `491ac3d8fd1222b6865f45e0fe8e455aaf1f8f61`; current Phase 6D.2A changes are under review and are not yet an accepted release. The audit covers the complete tracked application, test, example, and documentation trees, with focused runtime tracing across MCP, native skill wiring, project guidance, and prompt hooks. This is not universal harness certification.

Follow-up work from `d32ca822aafd738484b15650b15e6a3ac10348a8` is recorded in [Phase 6D.2A.1](PHASE-6D.2A.1.md); its per-finding statuses supersede summary claims below where they conflict. The follow-up remains partial and the acceptance gate remains open.

Harness Buddy remains a local package manager and deterministic retrieval service. It does not own task reasoning, execute imported scripts, require a model, or make a harness SDK mandatory. Canva packages, integrations, and configuration were excluded.

## Source inventory

| Area | Production modules | Responsibility / evidence boundary |
| --- | --- | --- |
| Contracts and product | `src/types.ts`, `src/product.ts`, `src/core.ts`, `src/compatibility.ts` | Registry and package types, build/schema identity, SDK-free exports, runtime compatibility report. |
| Package acquisition and integrity | `src/skills.ts`, `src/archive.ts`, `src/sources.ts`, `src/approved_sources.ts`, `src/packages.ts` | Scan, inert extraction, approved source retrieval, immutable content identity, trust and permissions. |
| Registry and catalogue | `src/store.ts`, `src/maintenance.ts` | Authoritative registry, recovery journal, FTS index, diagnostics, local maintenance. |
| Selection and dependencies | `src/resolver.ts`, `src/routing.ts`, `src/dependencies.ts`, `src/dependency_service.ts`, `src/lifecycle-state.ts`, `src/lifecycle.ts` | Deterministic candidate selection, bounded dependency closure, eligibility and lifecycle operations. |
| Review and quality data | `src/review.ts`, `src/evaluation.ts`, `src/feedback.ts` | Static review, owner-labelled routing evaluation, explicit user feedback. Review does not authorize. |
| Optional contextual features | `src/memory.ts` | Local approved-memory search and pending proposals; exposed only in admin MCP mode. |
| Transports and adapters | `src/mcp.ts`, `src/cli.ts`, `src/codex.ts`, `src/harness.ts`, `src/capabilities.ts` | MCP, CLI, optional Codex integration, harness configuration, native capability export. |
| Guidance and receipts | `src/guidance.ts`, `src/project.ts`, `src/skill_sessions.ts` | Shared retrieval workflow, managed project block, in-memory transfer receipts. |
| Test and distribution support | `src/*.test.ts`, `scripts/*.mjs`, `scripts/*.test.mjs`, `examples/openai-agents-sdk/*` | Unit, adversarial, child-process, package, benchmark, and example evidence. |

The source inventory comprises every production module under `src/`; test inventory comprises every `src/*.test.ts` file and `scripts/*.test.mjs`. Build and distribution are defined by `package.json`, `scripts/write-build-info.mjs`, `scripts/verify-packed-install.mjs`, and `.github/workflows/ci.yml`.

## Confirmed defects and fixes in this change

| Finding | Reproduction | Change | Remaining limit |
| --- | --- | --- | --- |
| Native skill publication and prompt-hook metadata used route-specific resource filtering; binary and unknown files could appear in hook context even though MCP omitted them. | A trusted fixture with denied, binary, unknown, and executable resources was compared across MCP/native/hook routes. | Native publication and prompt-hook context now call `trustedSkillResourcePaths`; publication linkage checks compare the currently allowed file set. | A native copy is an independent filesystem copy. Revocation cannot remove or control a copy that the consuming harness or user has moved. Same-user filesystem access remains outside this boundary. |
| Malformed or unregistered `AGENTS.md` could block receipt creation because MCP called `projectStatus` before starting the session. | A project with an incomplete Harness Buddy marker made `projectStatus` throw during `skill_session_start`. | MCP treats project context as optional during session start and proceeds without a project ID if it cannot be read. | Direct `project_status` and explicit `project_register` still report malformed guidance. Client-supplied workspace context is not yet modeled separately from server `cwd`. |
| MCP dispatched arguments using per-handler checks without consistently enforcing the advertised tool schemas, including unknown fields. | `skill_session_start` accepted an extra field despite `additionalProperties: false`. | Added a bounded validator for the JSON Schema subset used in the tool catalogue; malformed calls fail before worker/service dispatch. | This is an in-process subset validator, not a general JSON Schema implementation. Its supported keywords are schema-tested; future schema keywords must be added with tests. |
| MCP, project, and universal gateway instructions had different retrieval/session rules; some runtime-facing copy named admin-only tools. | Compared `src/mcp.ts`, `src/project.ts`, and `src/harness.ts` guidance against runtime/admin tool sets. | Added versioned `retrievalWorkflow` generation in `src/guidance.ts`; runtime guidance is generated against the 13-tool set and admin-only instructions against the complete catalogue. | Prompt-hook direct context and native copied skills do not use MCP receipts; adapter-specific completion evidence remains separate. |

## Capability classification

| Capability | Current classification | Evidence and boundary |
| --- | --- | --- |
| Local package scan/import, content integrity, exact-hash runtime trust, quarantine, permission changes | Implemented; independently exercised by CLI and unit tests | `src/skills.ts`, `src/store.ts`, package and security tests. No imported script execution. |
| Indexed search, deterministic resolve, exact loading, dependency planning | Implemented; synthetic coverage | `src/store.ts`, `src/resolver.ts`, `src/dependencies.ts`, `src/dependency_service.ts`; no real private library was inspected. |
| MCP runtime/admin separation and stdio transport | Implemented; synthetic reference-client coverage | `src/mcp.ts`, `src/skills.test.ts`. Live compatibility with every listed client remains unverified. |
| Session receipts | Partial, process-local | `src/skill_sessions.ts`; in-memory, count/age limited, transfer coverage only, no task-comprehension claim. |
| Prompt-hook retrieval | Implemented with synthetic tests; receipt-independent delivery | `src/harness.ts`; it can deliver directly without a receipt. |
| Native skill publication | Permission-filtered in this change; external copy semantics remain | `src/capabilities.ts`; current state and exact hashes can be checked, but ongoing revocation is not enforceable on independent copies. |
| Individual harness adapters | Partial and evidence-limited | See [Harness adapter contract](HARNESS-ADAPTER-CONTRACT.md). Fixtures are not proof of current client compatibility. |
| Memory, source install, draft creation, review, feedback, project registration | Administrative/additional capabilities | `src/mcp.ts`; unavailable in the default runtime profile; preserve explicit local approval boundaries. |
| Public stable SDK, persistent task/project profiles, lockfiles, universal native adapter certification | Missing or later milestone | No claim of completion; prioritized in [Phase 6D.2A status](PHASE-6D.2A.md). |

## Confirmed architectural gaps

1. Retrieval policy is not yet fully factored into one application service. MCP handlers, prompt-hook routing, Codex tools, CLI commands, and native publication still have route-specific behavior.
2. Receipts cover MCP text transfer only. They do not represent requested dependency closures, prompt-hook delivery, client workspace identity, comprehension, or task success.
3. `projectStatus` and MCP project tools use the server's process working directory. The active client workspace is not negotiated or independently validated.
4. The MCP argument validator enforces its declared schema subset, but output schemas and structured error codes are not yet uniform across all tools.
5. A 6,000-token MCP result budget still rejects some non-pageable tool outputs. Skill/resource reads page; not every administrative result has a continuation envelope.
6. Existing harness status can distinguish configured routes and recorded verification, but recorded evidence is not live protocol connectivity. Current client version compatibility is not established by configuration presence.
7. Prompt-hook and native delivery cannot enforce revocation over content already copied into a harness-owned directory.
8. Full all-harness current-version research, live discovery, and actual-client acceptance scenarios have not been completed. Historical fixtures are not current compatibility evidence.
9. Storage reads, registry recovery, and derived-index maintenance still need a formal read-only/runtime policy pass; no storage-engine rewrite is claimed here.

## Evidence policy

Tests use disposable data homes and synthetic skills. No real private skill files, owner registry, Canva content, real harness configuration, owner PATH, or system Node installation are read or changed by this milestone. Local tests, isolated packed-install evidence, hosted CI, and live harness evidence must be reported separately. See [Integration acceptance](INTEGRATION-ACCEPTANCE.md) and [Phase 6D.2A](PHASE-6D.2A.md).
