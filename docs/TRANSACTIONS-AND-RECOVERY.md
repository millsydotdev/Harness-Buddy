# Transactions and recovery

`registry.json` remains authoritative. `index.sqlite` is derived and can be rebuilt from the registry and stored package files.

Package format 2 binds each file's content hash, byte size, path, normalized executable bit, and classification into the package hash. Classes are instructions, documentation, text reference, template, binary asset, executable, or unknown. Binary and unknown assets cannot be returned through the text resource API; executable resources require separate permission. The format version is stored in the private registry and portable package manifest. Legacy records keep their existing IDs and hashes; runtime policy denies executable-resource access for those records.

## Registry and index publication

`writeRegistry` holds the SQLite writer lock, checks the expected registry revision, and writes a private `registry-transaction.json` journal containing the exact before and after registry snapshots plus any staged package-directory moves. It moves staged package directories, atomically renames the new registry, updates or rebuilds the FTS index, removes the journal, and releases the lock. If the process stops with a journal present, the next registry read compares registry bytes with the journal snapshots: it completes package moves when the new registry was published, or removes moved package directories when it was not. It then removes the journal and rebuilds the index. Import packages are copied and verified under `transactions/<id>/` before this journaled publication. The journal stores private registry content under the local data home and uses mode `0600`.

Concurrent writers still use the SQLite lock and revision checks. Do not edit `registry.json` while a Skill-Manager process is active. A stale index is recoverable; it never grants trust by itself.

The journal and containing directories are not explicitly synchronized with `fsync`. Recovery covers process interruption when the filesystem retains completed writes; it does not claim durability across sudden power loss or storage-controller failure.

## Current coverage boundary

The journal covers import package moves, registry publication, and derived-index consistency. A process interruption before journal creation can leave an unregistered staging directory under `transactions/`; it cannot leave a package registered without its files. Backup restore and portable pull retain their existing per-operation rollback and idempotency behavior; they are not yet routed through this journal. Do not claim a complete filesystem-wide transaction until those mutation paths share durable staging and restart recovery.

Private registry snapshots, approvals, provenance, and source paths must never be copied into portable repository documentation. Sync continues to stage only explicitly approved and hash-verified package paths plus the portable manifest.
