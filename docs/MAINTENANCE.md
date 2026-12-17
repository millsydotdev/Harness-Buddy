# Local maintenance and recovery

`harness-buddy maintenance run` validates every registered skill and capability against its manifest. When all package hashes match, it creates a local snapshot if the current state differs from the newest verified snapshot, then rebuilds the derived FTS index. If any package fails validation, the command reports the package ID, creates no snapshot, and leaves the index alone so it does not index damaged content.

```sh
harness-buddy maintenance run
harness-buddy maintenance backup
harness-buddy maintenance backups
harness-buddy maintenance restore <backup-id>
```

Snapshots are stored under `<data-home>/backups/snapshots/` with private directory/file permissions. They include the registry and hash-bound trust policy, skill and capability packages, approved-source entries and metadata, local exclusions, harness verification records, and approved/pending user and project memory. Project memory retains only its canonical-path hash. The rebuildable search index, activity traces, private Git repository checkout, and harness configuration outside the data home are excluded.

Each snapshot has a manifest containing file sizes and SHA-256 hashes. Restore validates every listed file and every registered package before touching the live library. It creates a snapshot of the current state first and returns that rollback ID. Restore replaces the library and registry, restores memory in a SQLite transaction, restores local metadata, then rebuilds the index. It does not change external harness settings or trust anything that was not already in the snapshot.

Snapshots are local, unencrypted files; protect the account and data-home directory. Identical state reuses its latest verified snapshot. The manager keeps up to 20 distinct snapshots and refuses to create another when full; remove an old snapshot manually only after preserving it elsewhere. Each snapshot is capped at 100,000 files and 2 GB. Remote source metadata can be up to 15 minutes old, but each install still rescans and verifies its candidate hash.
