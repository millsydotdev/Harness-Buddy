# Local package lifecycle

Registry v4 keeps the existing immutable skill IDs, package bytes, hashes, provenance, and trust policy. An optional `packageLifecycle` manager-owned overlay records selection, pin, archive, and bounded history state. Older v4 registries without this field remain in `legacy-compatible` mode; reading or migrating them does not auto-select a version or change runtime eligibility.

## Independent state

- **Installed relationship:** a `packageVersions` row connects one logical package ID to one immutable content ID and declared version. The library tree is shared by all rows with the same content ID.
- **Selection:** once a logical ID is explicitly managed, only its selected content is eligible through that identity. Newly imported versions do not replace it. `deselect` returns that identity to an explicitly managed state with no selected version.
- **Pin:** binds the logical ID to its selected exact content ID. Select, rollback, deselect, archive, or uninstall operations that conflict with the pin are blocked until explicit unpinning.
- **Archive:** keeps the relationship and bytes installed but removes that identity/content pair from runtime eligibility. A selected or pinned target cannot be archived.
- **Security policy:** trust and trust hash, instruction/resource permissions, quarantine, and private backup approval remain in their existing policy fields. Lifecycle commands never grant or restore them.

Lifecycle entries are checked against installed logical/content relationships when the registry is read. History is capped at the most recent 1,000 events. Removing a relationship removes its archive state; removing the final relationship also removes the package record and hash-bound trust policy, so reinstalling those bytes does not resurrect approval. No general garbage collector is included.

## Runtime and shared content

Runtime eligibility is centralized and checks quarantine, current hash-bound trust, instruction permission, archival, and selection. Exact package loading verifies the complete package tree before returning it. Search and resolver indexes use the same lifecycle decision for candidate discovery; exact load and resource reads recheck it. Resource permissions and file integrity remain separately enforced.

Content IDs identify bytes, not logical packages. Existing exact-ID calls remain content-addressed: when a content record has several logical relationships, an unscoped exact-ID call is eligible if at least one relationship permits that content. A caller that selected a particular logical package can pass its optional `logicalId` to exact load/resource and session receipt operations; that scoped call fails if that identity excluded the version. Resolver and dependency selection continue to work with the immutable content ID and current relationship eligibility. A deselected alias does not disable a separately selected alias that shares the same content.

This controls only Harness Buddy managed paths. A native skill copy already published to another harness can remain usable until separately removed; this manager does not rewrite harness configuration as a side effect of selection or archive. A same-user process with direct filesystem access can bypass the manager's interface. Approved-source relocation and exact-candidate update import are separate source operations; importing an update does not change selection, pins, or trust. See [Package Updates](PACKAGE-UPDATES.md).

## Plan and apply

All lifecycle mutations use one plan/apply path. A preview reports exact target identity, expected registry filesystem revision, current and proposed lifecycle state, affected versions, trust/permission implications, blockers, and known filesystem effects. Its deterministic plan ID binds the operation and preview state. Apply requires the plan ID and recomputes the plan; any changed registry revision, trust policy, selection, pin, references, or known publication set rejects the apply as stale. Registry-only changes use `writeRegistry`; final-reference uninstall uses its journaled remove operation so package bytes, registry, and index recover together.

Uninstall previews shared references, pins/selections, dependency and preferred skill/pack references, native publications, trust/backup metadata, and files eligible for removal. It blocks selected or pinned targets, dependencies, preferred references, and cases where another installed package cannot be integrity-checked. Removing one shared relationship leaves the shared tree and its trust policy intact. Removing the last relationship uses the journal; no dependent package is silently rewritten. Native publication detection is advisory because stale copies are outside the registry transaction.

Rollback changes selection only. It requires a currently selected version and a previously selected or lower declared SemVer target, verifies exact package integrity, and requires current trust and instruction permission. It will not restore a revoked approval. This operation is not backup restoration and does not overwrite immutable content.

## CLI

Mutations default to preview. Apply always needs the exact ID returned by the preview:

```sh
harness-buddy packages list --offset 0 --limit 50
harness-buddy packages versions <logical-id> --offset 0 --limit 50
harness-buddy packages status <logical-id>
harness-buddy packages history <logical-id> --offset 0 --limit 50
harness-buddy packages diff <old-content-id> <new-content-id> --offset 0 --limit 20
harness-buddy packages select <logical-id> <content-id> --dry-run
harness-buddy packages select <logical-id> <content-id> --apply --plan-id <plan-id>
harness-buddy packages pin <logical-id> <content-id> --dry-run
harness-buddy packages unpin <logical-id> --dry-run
harness-buddy packages archive <logical-id> <content-id> --dry-run
harness-buddy packages unarchive <logical-id> <content-id> --dry-run
harness-buddy packages deselect <logical-id> --dry-run
harness-buddy packages rollback|uninstall <logical-id> <content-id> --dry-run
```

The apply form uses the same operation and target with `--apply --plan-id <plan-id>`. Listing and inspection commands return `total`, `offset`, `limit`, `nextOffset`, and `truncated`; defaults and caps remain bounded. Package diff is read-only and bounded to 100 files per page, five text diffs, and small UTF-8 text resources. It reports hashes, sizes, classifications, metadata/provenance summaries, and trust differences, redacts sensitive path segments, and never returns unrestricted binary content. It never executes package files.

`package_diff` is available only through administrative MCP mode. Runtime MCP exposes no package lifecycle mutation or comparison tool. Both runtime and admin skill load/resource tools remain subject to runtime trust and lifecycle eligibility.

## Limits

Pins identify content IDs; the separate shared dependency planner resolves required package ranges and closure for runtime use. Persistent lockfiles and profile-specific dependency constraints are deferred. The package manager does not acquire remote dependencies as part of resolution, authenticate publishers, collect orphan trees generally, control prior native copies, or support multi-store backup restore in this phase. Package inspection exposes logical IDs and path-free provenance, not private local roots. See [Dependency Resolution](DEPENDENCY-RESOLUTION.md).
