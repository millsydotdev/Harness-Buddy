# Roadmap

## Phase 1

- [x] Local package registry, hashes, provenance, and idempotent import
- [x] Agent Skills manifest validation and supporting-resource preservation
- [x] SQLite FTS5 search and JSON CLI output
- [x] Safe local, Git, and GitHub-tree installation
- [x] Codex adapter, master skill, and private-only approved sync
- [x] Environment inventory and migration report

## Next

1. Review imported packages and approve only the ones intended for private Git sync.
2. Add richer import diagnostics for inaccessible nested roots and ambiguous package ownership.
3. Confirm Codex implicit selection in normal sessions across the installed skill catalog; use explicit `$skill-manager` invocation when a task needs a guaranteed gateway path.
4. Add further harness adapters after the core data model has been used in daily work.
5. Consider semantic ranking only if lexical search misses real use cases.

Desktop UI remains deferred.
