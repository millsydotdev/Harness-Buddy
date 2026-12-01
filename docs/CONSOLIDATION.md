# Codex skill consolidation

`skill-manager harness consolidate codex --dry-run` lists the native Codex skills, their paths, categories, enabled state, proposed action and reason. It proposes disabling only an enabled user/shared skill whose native file set and content hashes exactly match the central package and whose current package hash is runtime-trusted. The Skill-Manager gateway, plugin-owned skills, project-local skills and system skills are kept.

`--apply` records a transaction-specific, permission-restricted restoration manifest before changing App Server enable flags. The result includes a transaction ID. Roll back that transaction with:

```sh
skill-manager harness restore codex <transaction-id>
```

Omitting the ID restores the latest transaction. A failed partial apply attempts to restore its own transaction. Package files are never deleted or moved. Other harnesses keep their files and configuration; only Codex enable flags change.

## Current machine and pilot preview

The real App Server currently reports 1,249 enabled native skills. All central packages are runtime-untrusted, so the current consolidation plan proposes zero disables. No real-machine enable flags were changed.

An isolated preview simulated approval of 25 exact pilot hashes against the live native catalog. It found 25 native matches: 23 enabled shared-skill copies with identical content are possible disables, while two plugin-owned copies are kept. The 23 possible disables and two keeps are recorded with their full native paths in the private owner approval report. The preview changed neither the real registry nor App Server settings. Re-run a fresh dry run after any owner approvals and review the exact paths before applying.
