# Target architecture

Current state: the repository has a local package manager, deterministic catalogue, CLI, MCP server, optional Codex adapter, other harness configuration paths, and a shared adapter registry. This target describes boundaries to preserve and interfaces to complete; it is not a claim that every box is a stable public API. See the [Phase 6A.1 audit](PHASE-6A.1.md) and the granular [feature matrix](FEATURE-MATRIX.md).

Phase 6D.2A.1 adds `src/tool_catalog.ts` as the shared schema/profile authority, keeps `src/skills.ts` as the managed resource authorization boundary, and adds exact closure registration to receipts. CLI, MCP and Codex adapters still have transport-specific control flow; the complete transport-independent service layer, common paging/error contracts and independently packed protocol acceptance remain open. See [Phase 6D.2A.1](PHASE-6D.2A.1.md).

## Shape

Keep one local application with modules and explicit interfaces. The core must run without an installed AI harness. A persistent server, plugin host, or distributed service is not justified by the current evidence.

```text
CLI / public library API
        │
        ├── optional MCP and harness adapters
        │
        └── application services
             ├── package + source manager
             ├── deterministic catalogue + resolver
             ├── policy + resource broker
             ├── project/profile configuration
             ├── diagnostics + audit
             └── local transaction/recovery services
                    │
             registry + content-addressed package files
                    │
             rebuildable SQLite search index
```

## Existing module placement

| Responsibility | Existing owner | Target boundary |
| --- | --- | --- |
| Package scan, validation, integrity, import, install, package reads | `src/skills.ts`, `src/archive.ts`, `src/sources.ts` | Core package/source services; inputs remain inert and bounded |
| Registry, policy, index, search | `src/store.ts` | Storage and deterministic catalogue; index is rebuildable, registry is authoritative |
| Ranking, dependencies, budgets, conflicts | `src/resolver.ts` | Deterministic resolution service returning evidence and constraints |
| Static review and hash-bound approvals | `src/review.ts` | Administrative policy workflow, separate from retrieval |
| CLI and JSON contracts | `src/cli.ts` | Stable user and automation interface; version machine-readable output |
| MCP and Codex interfaces | `src/mcp.ts`, `src/codex.ts` | Optional adapters calling shared core services |
| Harness setup, diagnostics, reversible wiring | `src/harness.ts` | Adapter package; must not own core policy or package identity |
| Private portable backup | `src/remote.ts` | Explicit optional sync adapter; remote identity and privacy verified before writes |
| Guidance, scoped memory, feedback, evaluations, transfer receipts | `src/project.ts`, `src/memory.ts`, `src/feedback.ts`, `src/evaluation.ts`, `src/skill_sessions.ts` | Optional support services; receipts describe transfer coverage only and must not turn task execution into a core responsibility |

## Data and trust flow

1. A source manager fetches or scans bytes under size, path, and time limits. It does not execute package content.
2. Validation produces a candidate package and provenance record. Import stores immutable package files and an exact content hash.
3. A human review action may bind runtime trust or a separate permission to that hash. New or changed hashes do not inherit approval.
4. The deterministic catalogue indexes bounded metadata and searchable text. Index state can be rebuilt from authoritative files and registry state.
5. The resolver returns bounded candidate IDs, evidence, dependencies, conflicts, estimated cost, and compatible routes. It does not interpret the task with a model.
6. A resource broker rechecks identity, package integrity, policy, and requested relative path at every read. Listing paths is descriptive metadata, not access control.
7. An adapter translates the shared result into a harness protocol. The harness decides whether to consume and apply it.

## Interfaces and state

- Keep package operations behind typed core functions; CLI, MCP, and adapters call those functions instead of implementing trust checks independently.
- Keep `src/codex.ts` optional at the product boundary. The SDK is now an optional peer and explicit Codex commands load it dynamically; core entry points and MCP do not import it.
- Keep every native harness behind an optional adapter boundary. Adapter registration and enablement must be independent, shared discovery must have no implicit harness preference, and each adapter owns its own paths, formats, and configuration behavior.
- Keep registry changes serialized and revision-checked. Make multi-file package replacement transactional with a recovery record and reconcile the search index after commit.
- Keep source metadata, package identity, publisher/source identity, version, content hash, and local provenance distinct. Do not place private paths in portable manifests.
- Make errors structured at public boundaries: invalid input, not found, untrusted, denied, stale version, conflict, resource limit, and storage failure.
- `project_status` and managed project guidance exist; project-scoped preferences/policy do not yet. Add those behind an explicit namespace before project-specific behavior is introduced.
- Version CLI JSON and MCP output contracts and publish compatibility tests for each supported adapter.
- Keep the OS/Node support claim tied to every passing required job in the [platform matrix](PLATFORM-SUPPORT.md).

## Not in the core

Model inference, semantic embeddings, agent loops, skill execution, cloud sync, GUI, remote service deployment, and autonomous approval are optional future products or explicit exclusions. None is required to search, install, inspect, trust, or retrieve skills locally.

## Decisions to settle before implementation

1. Choose a package/version identity model that supports multiple publishers and immutable versions without breaking existing `name--hash-prefix` IDs.
2. Decide whether the registry stays JSON or moves to SQLite only after measured write/read contention and recovery tests. Do not migrate it in Phase 6A.
3. Define whether dependency declarations are exact IDs, names with constraints, or both, and how unavailable or conflicting versions are surfaced.
4. Specify which CLI/MCP contracts are public and their compatibility window.
5. Define portable project/profile config and precedence among defaults, project settings, and explicit request parameters.
