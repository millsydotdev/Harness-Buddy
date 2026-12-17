# Transactions and recovery

`registry.json` remains authoritative. `index.sqlite` is derived and can be rebuilt from the registry and stored package files.

Package format 2 binds each file's content hash, byte size, path, normalized executable bit, and classification into the package hash. Classes are instructions, documentation, text reference, template, binary asset, executable, or unknown. Binary and unknown assets cannot be returned through the text resource API; executable resources require separate permission. The format version is stored in the private registry and portable package manifest. Legacy records keep their existing IDs and hashes; runtime policy denies executable-resource access for those records.

## Registry, package trees, and index

`registry.json` is authoritative and `index.sqlite` is derived. `writeRegistry` serializes through the SQLite writer lock, verifies the expected registry revision, validates operation paths and preconditions, writes a `prepared` journal, then durably changes it to `committing` before moving package trees. Add, replace, and remove operations move only paths owned by the transaction under `transactions/<id>/`; replacements/removals retain the original tree there until registry and index publication finish. The writer publishes the registry, reconciles the index, marks the journal `reconciled`, and only then cleans up. Recovery compares exact before/after snapshots and the explicit decision state, validates trees before moving them, finishes a committed operation or discards a prepared one, rebuilds the index under the same lock, then removes the journal. A pending journal blocks any new writer. A registry-less prepared transaction rolls back without trying to rebuild an index from a missing registry.

`packages purge-untrusted` previews and removes every runtime-untrusted package in one journaled transaction. For these explicit removals, package content hashes and declared file-size limits are not required to match; the original package record must be untrusted, and the package tree must still contain only regular files and directories with no symlinks or special files. The transaction preserves the whole tree until registry and index publication complete, so recovery can restore or finish removal without interpreting the files.

Registry files are capped at 16 MiB, journals at 34 MiB, operations at 20,000, and staged trees at 50,000 entries. Files and journal contents are synced before rename; directory sync is best-effort where unsupported. The journal contains private registry state and is mode `0600`. Recovery is idempotent across process termination when the filesystem retains completed writes; it does not promise protection against power loss, storage-controller failure, or filesystem corruption.

Portable pull stages newly registered package trees and publishes them untrusted. Standalone portable repair verifies remote hashes and package identity first, then replaces only the exact registered package in a journaled operation while preserving runtime trust, sync approval, and provenance. Failed or killed repair is completed from the journal before readers proceed.

## Staging and backup limitations

`harness-buddy maintenance stages` is a bounded, read-only diagnostic. With no journal it lists transaction directories as suspected abandoned stages; it does not delete them. With a journal it reports recovery pending and suppresses orphan claims. There is no automatic garbage collection because age alone cannot prove a stage is abandoned.

In-place local backup restoration is disabled before any live mutation. Backups remain creatable, listable, and verifiable with `maintenance run`, `maintenance backups`, and `maintenance verify <id>`. The CLI does not currently offer restore into an isolated new data home; preserve or copy a verified backup manually until a recoverable multi-store restore exists. A backup spans package files, registry, memory SQLite, and sidecars, so treating it as one transaction would be unsafe.

Private registry snapshots, approvals, provenance, and source paths must never be copied into portable repository documentation. Sync continues to stage only explicitly approved and hash-verified package paths plus the portable manifest.
