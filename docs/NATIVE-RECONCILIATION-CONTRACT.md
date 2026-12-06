# Native reconciliation contract

Native publication is an explicit project operation. A catalogue is a set of exact logical package selections; dependency closure is solved globally with the catalogue-specific work limits in `src/native_catalogue.ts`. Task activation and model-context budgets remain separate.

`catalogue plan` reads the registry, catalogue, managed publication records and native destination tree. `catalogue plan --save` stores a review plan in the private data home, expiring after 15 minutes. The plan is bound to the canonical project path, exact catalogue hash, registry revision, harness, native target, and a bounded hash of the destination tree. Apply reloads and compares those values and resolves the exact selection again before writing. File, permission, registry, catalogue or foreign destination changes make the plan stale.

The destination snapshot follows no symlinks and rejects a symlinked native root. It has a 20,000-entry and 512 MiB ceiling. The dependency planner supports up to 500 roots and 500 resolved packages, 20,000 candidate versions and 50,000 solver steps. Exceeding a limit is an explicit failure; there is no partial successful plan.

The plan distinguishes additions, unchanged packages, permission-driven updates, removals, replacement candidates, foreign conflicts and unsupported targets. It never adopts a byte-equivalent external directory. Current managed cleanup verifies every recorded current file hash before unlinking, preserves unrelated files, removes only current owned files and retains rollback snapshots. Cleanup does not depend on historical replay count or snapshot size.

**Known limit:** two immutable versions with one logical identity and native name are detected as a replacement candidate and rejected. Slot-level staged replacement with crash recovery is not implemented. Multi-package changes are sequential and are not globally atomic. If a cleanup fails after an earlier effect, the saved plan is marked `recovery-required`; inspect the target and prepare a fresh plan after recovery.

The saved plan is local review state, not a cryptographic signature against another actor who can modify the private data home. Same-user filesystem races remain subject to host filesystem semantics; per-package wiring rechecks trust, permissions, integrity, ownership and symlink paths at write time.
