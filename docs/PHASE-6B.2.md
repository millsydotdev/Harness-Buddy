# Phase 6B.2 — transaction completion and recovery

Starting commit: `c278c6ea89c9dc83d9b6ea67455642d18df10e25` on `codex/phase-6-universal-harnesses`.

This phase completes the package transaction primitives needed before lifecycle work. It does not add public uninstall, update, or version commands. Registry state remains authoritative; the search index is rebuilt from it.

## Guarantees

- Journaled package operations support add, replace, and remove with exact target identity, transaction-owned stage/rollback paths, path validation, tree/hash checks against the registry snapshots, preconditions, and expected registry revisions.
- A `prepared` journal rolls back; a durable `committing` decision completes the operation. `reconciled` journals verify outcomes before cleanup. A pending journal blocks another registry writer.
- Recovery keeps the SQLite writer lock through registry and index reconciliation. A registry-less first transaction can roll back without manufacturing a registry or requiring an index rebuild.
- Portable pull validates remote hashes before staging and registers packages untrusted. Portable repair requires an exact registered identity and replaces it through a journaled operation while preserving trust and sync approval. First-time imports use the portable pull path.
- `maintenance stages` is bounded and read-only. It reports pending recovery or suspected stages, never deletes them.
- In-place backup restoration is disabled before live state changes. Backup creation, listing, and verification remain available.

## Process-termination evidence

The following table records the deterministic test hooks and tests. Each test kills a real child process with `SIGKILL`, starts a fresh process to recover, and inspects files/registry/index or trust state. Restart recovery is repeated where applicable.

| Mutation | Fault boundaries exercised | Expected and observed recovery | Test | Result |
|---|---|---|---|---|
| New import | After staging; after prepared journal; after package publication; before/after registry publication; during full index rebuild; before cleanup; after transaction-tree cleanup | Pre-journal and prepared states leave no registered package; committing states finish with the package untrusted and indexed | `real import process termination recovers each add-publication boundary` | Pass |
| Replacement | After staging; after prepared journal; after original moved to rollback; after replacement published; before/after registry publication; during index reconciliation; before and after transaction-tree cleanup | Prepared states keep the original; committing states complete replacement and retain hash-bound trust/permissions | `real replacement and removal termination recover registry, package trees, and permissions` | Pass |
| Removal | After staging; after prepared journal; after original moved to rollback; before/after registry publication; during index reconciliation; before and after transaction-tree cleanup | Prepared states keep the package; committing states remove its registry entry and tree without touching unrelated paths | Same test as replacement | Pass |
| Portable pull | After staging; after prepared journal; after package publication; before/after registry publication; during full index rebuild and reconciliation; before and after transaction-tree cleanup | Prepared states leave no registration; committing states publish verified content as untrusted | `portable pull and repair recover real process termination without transferring trust` | Pass |
| Portable repair | After staging; after prepared journal; after original moved; after replacement published; before/after registry publication; during index reconciliation; before and after transaction-tree cleanup | Prepared states leave the damaged tree as-is; committing states replace it with verified remote content while preserving trust and sync approval hashes | Same portable pull/repair test | Pass |
| Restart recovery | During recovery after a killed prepared transaction | Journal remains; next writer recovers idempotently, then performs its import | `pending journals reject stale writers and independent processes retain both imports` | Pass |
| Invalid staged content | Before journal publication | Hash mismatch is rejected; no package move or journal is published | `package transactions verify staged bytes before moving or journaling them` | Pass |

Cross-process fixtures cover two independent successful imports, same-identity concurrent imports, concurrent portable repairs, a stale trust writer competing with an import, a reader during replacement, a pending-journal writer refusal, and a writer that triggers recovery. Existing stale-revision tests remain complementary. These fixtures do not claim power-loss durability or universal filesystem semantics.

## Recovery limitation matrix

| Area | Status | Safe operator action |
|---|---|---|
| Package add/replace/remove | Journaled and covered by process-kill tests | Let the next Skill-Manager read/write recover the pending transaction |
| Portable pull/repair | Journaled; remote hashes checked before publication | Retry after automatic recovery; inspect transaction diagnostics if blocked |
| Pre-journal staging | Read-only suspected-stage diagnostic; no age-based deletion | Preserve the data home and review `maintenance stages`; do not delete a listed directory while a process may be active |
| In-place backup restore | Disabled | Use `maintenance backups` and `maintenance verify <id>`; keep the verified snapshot intact. Restore into a separate data home is not yet implemented |
| Power loss / filesystem corruption | Not guaranteed | Keep independent verified backups |

Validation evidence, final commit SHAs, package verification, and hosted CI status are recorded in the implementation handover when available.
