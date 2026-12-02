# Architecture

## Data flow

```text
known harness roots
      │ scan and validate
      ▼
complete package tree ──SHA-256──► local library/<skill-id>/<skill-name>
      │                                  │
      └── source paths / harnesses ──────┤ registry.json
                                         ▼ rebuild
                                   index.sqlite (FTS5)
                                         │
                         CLI resolve / SDK runner
                                         │
                 integrity + runtime trust + sync approval
                                         ▼
                         private GitHub library/skills
```

`SKILL.md` and the copied supporting files are canonical. Registry v2 records stable IDs, file hashes, source paths, harness labels, separate runtime trust and private-sync approvals, and timestamps. Approvals are bound to package hashes. Registry v1 migrates to v2 without granting runtime trust. Every package load verifies the complete registered file set and hashes before returning instructions. The SQLite database is a rebuildable FTS5 search index.

Each ID contains the Agent Skills name and a package-tree hash prefix. Identical package trees share one ID and accumulate provenance; distinct trees with the same name remain separate.

## Modules

- `src/skills.ts`: safe discovery, manifest validation, package hashing, import, provenance, and local installs.
- `src/store.ts`: local registry, SQLite FTS5 index and search.
- `src/resolver.ts`: deterministic FTS5, metadata and name ranking, trust filtering, dependency closure, cycle detection and token budgets.
- `src/review.ts`: read-only static checks, risk groups and explicit hash-bound group approvals.
- `src/harness.ts`: harness detection, reversible Codex instruction block, skill preservation plan and backup-based restore.
- `src/remote.ts`: canonical private repository checks, dry run, approved portable push and verified restore.
- `src/codex.ts`: official SDK start/resume and optional App Server dynamic-tool execution.
- `src/cli.ts`: commands, JSON output, reports, and private-repository sync.

The import path does not run scripts. Symlink traversal stays inside the selected scan root; loops are detected. Credential-like files and common token/private-key patterns cause that package to be excluded. Every imported package stays pending review until explicitly approved.

## Deliberate limits

- Search is SQLite FTS5 lexical search; it does not require embeddings or cloud services.
- No remote synchronization runs during import. `sync` is an explicit Git action and checks remote visibility first.
- Runtime-trusted packages must be approved by a person. The 1,610 imported packages are not automatically trusted.
- The persistent user-level gateway is instruction-based; activation in ordinary Codex sessions is measured, not guaranteed.
- App Server dynamic tools are experimental and opt-in. SDK start/resume uses the supported SDK types and supplies selected instructions in the prompt.
- Claude Code, Gemini CLI, Antigravity, Melvu, OpenAI Agents SDK and custom adapters are detected where possible but not connected.
- Codex consolidation is reversible; the real-machine plan is dry-run only until the user runs `--apply`.
