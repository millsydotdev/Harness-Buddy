# Project instructions

- Keep the local skill library outside harness discovery directories and outside this repository by default.
- Treat each Agent Skill as a complete package. Preserve relative supporting resources; never execute imported scripts.
- Keep source paths and provenance in the private local registry, not generated repository documentation.
- Imported packages require explicit human approval before `sync` can stage them.
- `sync` must verify the GitHub remote is private and stage only approved, hash-verified package files.
- Use Node's built-in SQLite and test runner; avoid new frameworks without a concrete need.
- Run `npm test` for implementation changes.
- Registry v2 separates runtime trust from private sync approval; preserve both hash bindings.
- Resolve only runtime-trusted packages and verify integrity before returning any instructions or resources.
- Never execute imported scripts. Static review reads files only and recommends groups; it never grants trust or sync approval.
- Keep the canonical repository identity explicit and private. Use `sync` dry run by default and stage only approved, verified package paths plus the portable manifest.
- Codex consolidation must preserve plugin, system, and project skills, save a reversible manifest before disabling anything, and never apply during routine setup.
- Keep all source paths and machine-specific configuration in the private local registry; portable manifests contain only approved package metadata and file hashes.
