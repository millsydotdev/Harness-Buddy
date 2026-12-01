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
                               CLI list/search/get
                                         │
                       explicit review approval before sync
                                         ▼
                         private GitHub library/skills
```

`SKILL.md` and the copied supporting files are canonical. `registry.json` records stable IDs, file hashes, source paths, harness labels, review state, and timestamps. The SQLite database is a rebuildable search and metadata index; `skill-manager init` rebuilds it from those files and the registry.

Each ID contains the Agent Skills name and a package-tree hash prefix. Identical package trees share one ID and accumulate provenance; distinct trees with the same name remain separate.

## Modules

- `src/skills.ts`: safe discovery, manifest validation, package hashing, import, provenance, and local installs.
- `src/store.ts`: local registry, SQLite FTS5 index and search.
- `src/codex.ts`: official Codex SDK task execution and the documented App Server skills RPCs.
- `src/cli.ts`: commands, JSON output, reports, and private-repository sync.

The import path does not run scripts. Symlink traversal stays inside the selected scan root; loops are detected. Credential-like files and common token/private-key patterns cause that package to be excluded. Every imported package stays pending review until explicitly approved.

## Deliberate limits

- Search is SQLite FTS5 lexical search; it does not require embeddings or cloud services.
- No remote synchronization runs during import. `sync` is an explicit Git action and checks remote visibility first.
- Native adapter methods are limited to the official SDK thread runner and App Server skills operations verified here. Dynamic tool registration is not implemented.
- No other harness adapter is implemented in this phase.
