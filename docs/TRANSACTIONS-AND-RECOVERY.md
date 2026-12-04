# Transactions and recovery

`registry.json` remains authoritative. `index.sqlite` is derived and can be rebuilt from the registry and stored package files.

Package format 2 binds each file's content hash, byte size, path, normalized executable bit, and classification into the package hash. Classes are instructions, documentation, text reference, template, binary asset, executable, or unknown. Binary and unknown assets cannot be returned through the text resource API; executable resources require separate permission. The format version is stored in the private registry and portable package manifest. Legacy records keep their existing IDs and hashes; runtime policy denies executable-resource access for those records.

## Registry and index publication

`writeRegistry` holds the SQLite writer lock, checks the expected registry revision, and writes a private `registry-transaction.json` journal containing the exact before and after registry snapshots plus staged package-directory moves. Registry files are capped at 16 MiB, journals at 34 MiB, move records at 20,000, and staged tree sync at 50,000 entries. Staged regular files, the journal temp file, and registry temp file are synced before atomic rename; relevant parent directories are synced where the platform permits. Recovery validates bounded journal contents and relative paths, compares the registry to the before/after snapshots, completes or rolls back package moves, rebuilds the index while still holding the writer lock, then removes the journal. Repeated recovery is safe. Index failure leaves the journal for a later retry. Import packages are copied and verified under `transactions/<id>/` before publication. The journal stores private registry content under the local data home and uses mode `0600`.

Concurrent writers still use the SQLite lock and revision checks. Do not edit `registry.json` while a Skill-Manager process is active. A stale index is recoverable; it never grants trust by itself.

Directory synchronization is best-effort because some platforms do not support opening/syncing directories. These measures cover process interruption when the filesystem retains completed writes; they do not promise protection against sudden power loss, storage-controller failure, or filesystem corruption.

## Current coverage boundary

The journal covers import package moves, registry publication, and derived-index consistency. Portable repository pull now validates and stages all newly registered packages before a single registry publication; it skips already registered IDs and does not transfer runtime trust. Standalone `restorePortablePackage` remains a filesystem repair helper and is not a registry transaction. Local backup restore still spans the package library, registry, memory SQLite database, and sidecar files; it is not a single crash-atomic transaction. A failed restore only compensates before registry publication when the original registry revision is still current; after publication it preserves state and reports the rollback backup for explicit reconciliation instead of overwriting later changes. A crash before journal creation can leave unregistered staging under `transactions/`; cleanup is deliberately not automatic because active owners are not yet distinguished from abandoned stages. Do not claim complete cross-store atomicity.

Private registry snapshots, approvals, provenance, and source paths must never be copied into portable repository documentation. Sync continues to stage only explicitly approved and hash-verified package paths plus the portable manifest.
