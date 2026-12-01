# Project instructions

- Keep the local skill library outside harness discovery directories and outside this repository by default.
- Treat each Agent Skill as a complete package. Preserve relative supporting resources; never execute imported scripts.
- Keep source paths and provenance in the private local registry, not generated repository documentation.
- Imported packages require explicit human approval before `sync` can stage them.
- `sync` must verify the GitHub remote is private and stage only approved, hash-verified package files.
- Use Node's built-in SQLite and test runner; avoid new frameworks without a concrete need.
- Run `npm test` for implementation changes.
