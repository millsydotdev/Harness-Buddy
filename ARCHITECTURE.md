# Architecture

## Product boundary

Skill-Manager is a personal, local-first, autonomous capability system. It owns one central library, memory and knowledge, context engine, index, and trust policy. Native harness adapters present that shared system to compatible AI tools. The product is a CLI and interactive TUI; it has no desktop GUI or web dashboard.

The system can discover and acquire skills from GitHub, GitLab, registries, websites, archives, and local sources. It detects capability gaps, proposes acquisition from approved sources, and can create and evaluate a custom skill when no suitable capability exists. Skill composition, packs, dependency graphs, reusable workflows, scoped memory, evaluations, feedback, continuous improvement, maintenance, versioning, backup, and restoration build on the same library.

Autonomy does not change trust. Package integrity, instruction loading, supporting-resource access, executable-resource use, and backup approval remain separate, explicit, and bound to reproducible package versions. Skill-Manager never grants itself permissions or replaces its installed stable runtime with untested development code.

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
                                     bounded task-specific context
```

`SKILL.md` and copied supporting files are canonical. Registry v3 keeps the existing skill records and adds typed capability packages for agents, tools, MCP definitions, commands, plugins, and hooks. Package file hashes, source evidence, runtime trust, activation approval, and private-sync approval stay separate. Registry v1 and v2 migrate while retaining existing skill trust and sync hashes.

The SQLite database is a rebuildable search index. Resolution filters for exact-hash runtime trust, ranks relevant candidates, follows bounded dependencies, and enforces context budgets. Package loading verifies the complete registered file set before returning instructions or permitted supporting resources. Executable resources require their own permission and are never run by import, static review, resolution, or synchronization.

Current modules:

- `src/skills.ts`: safe discovery, manifest validation, package hashing, import, provenance, and local installs.
- `src/store.ts`: local registry, SQLite FTS5 index, search, and trust policy.
- `src/resolver.ts`: deterministic ranking, trust filtering, dependency closure, cycle detection, and token budgets.
- `src/review.ts`: read-only static checks, review groups, and explicit hash-bound approvals.
- `src/harness.ts`: harness detection, Codex gateway, consolidation plans, and backup-based restore.
- `src/remote.ts`: canonical private repository checks, dry run, approved portable push, and verified restore.
- `src/codex.ts`: Codex SDK start/resume and optional App Server dynamic-tool execution.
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
- Use indexed database queries, bounded result counts, and bounded ranking/dependency expansion. No resolver or harness adapter may enumerate the entire catalogue to answer a task.
- Cache metadata and verified package reads with hash-keyed invalidation.
- Apply explicit context budgets after ranking; only selected instructions and permission-checked resources enter the active session.
- `npm run benchmark` measures 10,000, 100,000, and 1,000,000 synthetic entries with 20 warmed trusted FTS5 searches and a 25-result cap. The result is a search stress check; full registry ingestion, memory, cache, and context measurements remain future work. See [catalogue benchmark](CATALOGUE-BENCHMARK.md).

The catalogue can grow without growing agent context: discovery returns bounded metadata candidates, and activation loads only the selected, verified package content.

## Universal harness model

Every adapter uses the same package IDs, content store, registry, trust policy, scoped memory, context engine, and evaluation data. Adapters are thin protocol boundaries, not independent skill stores. They use a harness's native skills, hooks, and SDK when supported; MCP or the CLI carries shared operations such as search, resolve, acquire, memory access, and evaluation when native mechanisms are insufficient.

Prefer on-demand activation and lifecycle hooks that can inject selected context. When a harness only discovers files from native skill directories, expose a shared central package location where supported, or use a bounded native bridge. Do not copy each package into multiple harness stores unless a harness requires it and the copy can be kept hash-identical. Preserve built-in, plugin-owned, system, and workspace skills.

Adapters must report what was selected, delivered, skipped, and why, without storing prompt text by default. Delivery should be verified with actual harness telemetry and real-session checks, not inferred from configuration alone.

## Safety and lifecycle

The import path does not run scripts. Symlink traversal stays inside the selected scan root; loops are detected. Credential-like files and common token/private-key patterns exclude a package. Imported content remains untrusted until a human approves its exact hash. Runtime trust does not grant executable-resource or GitHub-backup permission. External acquisition, publication, and backup remain explicit actions.

Stable deployment is a separate installation from the development checkout. Development may use Skill-Manager to improve itself only through the installed stable runtime and its approved capabilities. New code is tested before promotion; self-hosting cannot approve its own permissions or overwrite the stable version with untested changes.

## Current limits

- Search currently uses local SQLite FTS5 lexical retrieval; remote metadata catalogues, semantic ranking, and incremental large-scale ingestion remain future work.
- Native skill and MCP wiring is implemented for multiple harnesses, but live delivery is only recorded when a real session loads a trusted marker skill. The current machine's verification results are in [harness verification](HARNESS-VERIFICATION.md).
- Codex's persistent gateway is instruction-based; selection in an ordinary session is measured, not guaranteed.
- App Server dynamic tools are experimental and opt-in. SDK start/resume uses supported SDK types and supplies selected instructions in the prompt.
- Desktop GUI and web dashboard work are out of scope.
