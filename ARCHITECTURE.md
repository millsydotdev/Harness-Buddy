# Architecture

## Product boundary

Skill-Manager is independent, local-first infrastructure for managing Agent Skills. It owns package storage, metadata, deterministic discovery, integrity checks, and trust policy. The consuming harness owns reasoning, planning, and task execution. Harness adapters are optional clients of shared core services; package management and discovery do not require an AI service or a particular harness. See [Project Direction](docs/PROJECT-DIRECTION.md) and [Target Architecture](docs/TARGET-ARCHITECTURE.md) for the intended product boundary and future design. This file describes the current implementation, including experimental support services.

Current optional features include approved-source acquisition, skill authoring, evaluation, scoped memory, feedback, maintenance, backup, and restoration. Their presence does not make model use, autonomous task execution, or skill execution part of the core product.

Package integrity, instruction loading, supporting-resource access, executable-resource use, and backup approval remain separate and explicit. Trust decisions are bound to package hashes. Imported content is data and is not run by the manager.

## Current local architecture

```text
local and harness skill roots
      │ scan, validate, hash, record provenance
      ▼
local package library ──► versioned registry + SQLite FTS5 index
      │                               │
      │                               ├─ CLI / SDK resolver
      │                               └─ native harness adapters and hooks
      │                                          │
      └── hash verification + trust policy ─────┤
                                                 ▼
                                     bounded skill records and resources for a harness
```

`SKILL.md` and copied supporting files are canonical. Registry v4 keeps existing skill and capability records and adds `packageVersions` plus an optional manager-owned `packageLifecycle` overlay described in [Package Identity and Versions](docs/PACKAGE-IDENTITY-AND-VERSIONS.md) and [Package Lifecycle](docs/PACKAGE-LIFECYCLE.md). Existing name/hash IDs remain exact retrieval and trust keys. New agent and subagent imports and wiring are disabled. Package file hashes, source evidence, runtime trust, lifecycle selection, activation approval, and private-sync approval stay separate. Registry v1, v2, and v3 migrate while retaining existing skill trust and sync hashes; older v4 registries remain legacy-compatible until a logical package is explicitly managed.

Approved acquisition locations are held in the separate private source registry. Its v2 records preserve existing manager source IDs while adding source type, label, config revision, and stable canonical namespace. Relocation is an explicit preview/apply operation and never changes installed package records or exact-hash approvals. Source refresh data is rebuildable metadata; exact update apply reacquires and validates one selected candidate. See [Source Management](docs/SOURCE-MANAGEMENT.md) and [Package Updates](docs/PACKAGE-UPDATES.md).

The SQLite database is a rebuildable search index. Resolution filters for exact-hash runtime trust, ranks relevant roots, then uses the shared bounded dependency planner for complete package closure and context budgets. Plans distinguish manifest, package, permitted supporting-resource, executable-resource, and instruction-token usage. Package delivery verifies the complete registered file set and rechecks current permission and lifecycle state. Supporting resources remain demand-loaded through the broker. Executable resources require their own permission and are never run by import, static review, resolution, or synchronization. See [Dependency Resolution](docs/DEPENDENCY-RESOLUTION.md).

Current modules:

- `src/skills.ts`: safe discovery, manifest validation, package hashing, import, provenance, and local installs.
- `src/store.ts`: local registry, SQLite FTS5 index, search, and trust policy.
- `src/packages.ts`: canonical source identity, SemVer version records, and deterministic registry migration.
- `src/lifecycle.ts` and `src/lifecycle-state.ts`: shared runtime eligibility, exact-version lifecycle plans, bounded package comparison, and selection/archive/uninstall operations.
- `src/dependencies.ts` and `src/dependency_service.ts`: bounded deterministic solving, registry snapshots, integrity-checked candidate loading, and read-only lock plans.
- `src/resolver.ts`: lexical root ranking and shared-planner runtime closure with stage and token budgets.
- `src/review.ts`: read-only static checks, review groups, and explicit hash-bound approvals.
- `src/harness.ts`: harness detection, Codex gateway, consolidation plans, and backup-based restore.
- `src/remote.ts`: canonical private repository checks, dry run, approved portable push, and verified restore.
- `src/codex.ts`: Codex SDK start/resume and optional App Server dynamic-tool execution; imported only by explicit Codex operations.
- `src/core.ts`: SDK-independent package entry point for version, compatibility, resolver, storage, dependency, and MCP services.
- `src/mcp.ts`: shared stdio MCP tools backed by the same resolver, package store, and hash-bound permissions.
- `src/capabilities.ts`: typed capability imports, integrity checks, harness support reporting, explicit activation approvals, and reversible native wiring.
- `src/archive.ts` and `src/sources.ts`: public HTTPS/npm retrieval and bounded extraction of ZIP and tar archives; archive members are never executed.
- `src/evaluation.ts`: deterministic resolver evaluation against owner-labeled cases; it records no prompts and changes no trust decisions.
- `src/memory.ts` and `src/project.ts`: approval-gated scoped memory and reversible project guidance initialization.
- `src/cli.ts`: commands, JSON output, reports, and private-repository sync.

## Scale architecture target

The initial 1,610-package library was a local prototype, not the scale limit. The current local library has 1,753 packages and must scale to at least one million entries while keeping context use independent of catalogue size.

- Keep searchable metadata for remote entries; download package contents only when a user installs or activates one.
- Address immutable package versions by content hash. A manifest binds metadata, source provenance, and each file hash to that version.
- Incrementally update indexed records on import, update, removal, and source refresh. Full rebuilds remain a recovery operation.
- Use indexed database queries for relevance search and bounded result counts for ranking. The dependency planner currently snapshots package-version metadata from the size-capped registry, but loads and verifies package content only for candidates it explores; an indexed dependency catalog is a scale-phase improvement.
- Cache metadata and verified package reads with hash-keyed invalidation.
- Apply explicit context budgets after ranking; only selected instructions and permission-checked resources enter the active session.
- `npm run benchmark` measures 10,000, 100,000, and 1,000,000 synthetic entries with 20 warmed trusted FTS5 searches and a 25-result cap. The result is a search stress check; full registry ingestion, memory, cache, and context measurements remain future work. See [catalogue benchmark](CATALOGUE-BENCHMARK.md).

The catalogue can grow without growing agent context: discovery returns bounded metadata candidates, and activation loads only the selected, verified package content.

## Universal harness model

Adapters share package IDs, content store, registry, and trust policy. Optional services such as memory and evaluation are exposed only where supported. Adapters are protocol boundaries, not independent skill stores. They use a harness's native skills, hooks, or SDK when supported; MCP or the CLI carries shared package operations when native mechanisms are insufficient.

Prefer on-demand activation and lifecycle hooks that can inject selected context. When a harness only discovers files from native skill directories, expose a shared central package location where supported, or use a bounded native bridge. Do not copy each package into multiple harness stores unless a harness requires it and the copy can be kept hash-identical. Preserve built-in, plugin-owned, system, and workspace skills.

Adapters must report what was selected, delivered, skipped, and why, without storing prompt text by default. Delivery should be verified with actual harness telemetry and real-session checks, not inferred from configuration alone.

## Safety and lifecycle

The import path does not run scripts. Symlink traversal stays inside the selected scan root; loops are detected. Credential-like files and common token/private-key patterns exclude a package. Imported content remains untrusted until a human approves its exact hash. Runtime trust does not grant executable-resource or GitHub-backup permission. External acquisition, publication, and backup remain explicit actions.

Keep installed stable deployments separate from development checkouts. Development code must not grant its own trust or overwrite a stable installation without an explicit, verified release process.

## Current limits

The normal production dependency tree contains no AI SDK. Codex SDK operations use an optional external dependency loaded only for explicit task execution; standard CLI, library, and MCP runtime imports do not load it. See [core and adapters](docs/CORE-AND-ADAPTERS.md), [platform support](docs/PLATFORM-SUPPORT.md), and [Phase 6D.1](docs/PHASE-6D.1.md).

- Search currently uses local SQLite FTS5 lexical retrieval; remote metadata catalogues, semantic ranking, and incremental large-scale ingestion remain future work.
- Native skill and MCP wiring is implemented for multiple harnesses, but live delivery is only recorded when a real session loads a trusted marker skill. The current machine's verification results are in [harness verification](HARNESS-VERIFICATION.md).
- Codex's persistent gateway is instruction-based; selection in an ordinary session is measured, not guaranteed.
- App Server dynamic tools are experimental and opt-in. SDK start/resume uses supported SDK types and supplies selected instructions in the prompt.
- Desktop GUI and web dashboard work are out of scope.
# Phase 6B runtime boundaries

Current status and remaining transaction gaps are in [Phase 6B.1](docs/PHASE-6B.1.md); historical implementation evidence is in [Phase 6B](docs/PHASE-6B.md). The registry journal now remains until index reconciliation completes under the registry lock, and portable pull stages verified new packages with registry publication. Backup restore still spans independent stores and is not a single crash-atomic transaction. MCP runtime mode is the default and has an explicit tool allowlist; `--admin` selects the administrative tool surface. Registry JSON remains authoritative and SQLite FTS remains rebuildable.

## Phase 6D.2A integration boundary

Phase 6D.2A adds a versioned retrieval-guidance generator in `src/guidance.ts`, MCP schema validation at the transport boundary, and explicit runtime/admin tool availability in `product_status`. This is not yet the complete shared application service layer in the target diagram: CLI, MCP, prompt hooks, Codex tools, and native publishing still have route-specific operations. See the [unified runtime contract](docs/UNIFIED-RUNTIME-CONTRACT.md).
