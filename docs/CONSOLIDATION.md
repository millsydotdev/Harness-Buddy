# Codex skill consolidation

`skill-manager harness consolidate codex --dry-run` lists the native Codex skills, their paths, categories, enabled state, proposed action and reason. It proposes disabling only an enabled user/shared skill whose native file set and content hashes exactly match the central package and whose current package hash is runtime-trusted. The Skill-Manager gateway, plugin-owned skills, project-local skills and system skills are kept.

`--apply` records a transaction-specific, permission-restricted restoration manifest before changing App Server enable flags. The result includes a transaction ID. Roll back that transaction with:

```sh
skill-manager harness restore codex <transaction-id>
```

Omitting the ID restores the latest transaction. A failed partial apply attempts to restore its own transaction. Package files are never deleted or moved. Other harnesses keep their files and configuration; only Codex enable flags change.

## Phase 4 pilot result

The App Server reported 1,249 enabled native skills before the pilot and 1,226 afterward. Exactly 25 pilot packages are runtime-trusted by hash. A fresh plan proposed 23 matching shared copies for disable; two plugin-owned copies were kept. No source package was deleted or moved.

The applied transaction is `2026-12-01T22-06-50.338Z-o6k698`. Its private restoration manifest is stored locally. Roll back with `skill-manager harness restore codex 2026-12-01T22-06-50.338Z-o6k698`. The full machine report, paths and package hashes remain private.

See [Phase 4 deployment results](PHASE-4.md) for ordinary-session checks and the proposed full-library batch policy.

## Full-library consolidation

After the runtime library expanded to 1,434 trusted packages, a fresh exact-hash plan disabled 984 matching user skill copies. The App Server then reported 242 enabled native skills. Plugin-owned, project-local, system, and mismatched packages were kept; original files were not deleted or moved.

Transaction: `2026-12-02T04-32-38.529Z-1rlse8`. Restore with `skill-manager harness restore codex 2026-12-02T04-32-38.529Z-1rlse8`. The reversible manifest is private and stored outside this repository. Native description overflow remains unresolved.
