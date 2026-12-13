# Native catalogue

Project selections are stored in `.skill-manager/native-catalogue.json`. The file contains only exact logical package IDs, optional exact content IDs and an owner-declared `required` flag; it contains no source paths or machine-specific registry data.

```json
{
  "version": 1,
  "packages": [
    { "logicalId": "pkg--0123456789abcdef0123456789abcdef", "contentId": "review--0123456789abcdef", "required": true }
  ]
}
```

The catalogue resolves selected versions and their dependency closure against the local registry. Unselected versions use the manager's explicit package selection and pin rules. Publication requires current runtime eligibility and instruction permission. It includes `SKILL.md` and only individually permitted resources; executable resources remain excluded unless separately allowed. A same-name collision or foreign/modified managed file stops publication rather than overwriting it.

```sh
harness-buddy catalogue show --project .
harness-buddy catalogue select <logical-id> [content-id] --project . [--required]
harness-buddy catalogue unselect <logical-id> --project .
harness-buddy catalogue plan codex --project .
harness-buddy catalogue publish codex --project . --dry-run
harness-buddy catalogue plan codex --project . --save
harness-buddy catalogue publish codex --project . --plan <plan-id> --apply
harness-buddy catalogue reconcile codex --project . --dry-run
```

`plan` is read-only. `plan --save` persists a 15-minute review plan in the private data home. Apply checks the exact project catalogue, registry revision, physical project path, harness and destination-tree hash, then re-resolves the saved exact selection. A stale plan must be previewed again. The destination scan is bounded at 20,000 entries and 512 MiB. The dependency planner has a separate 500-root, 500-package, 20,000-candidate and 50,000-step limit; native catalogues do not consume the task's instruction-token budget.

Plans report additions, unchanged packages, permission-driven updates, removals, same-logical-ID replacement candidates, foreign conflicts and unsupported targets. A same-name replacement is detected but currently rejected with an actionable conflict because publication ownership is not yet a single slot-level transaction. Publication of distinct names and direct stale cleanup remain sequential; there is no filesystem-wide atomic swap. Cleanup verifies only the current manager ownership record and exact file hashes, removes only those files, and leaves transaction snapshots as rollback evidence. It does not replay historical transactions. Modified managed files stop cleanup. Byte-equivalent external packages remain foreign and are not adopted. Merely importing or deselecting a package never removes native files.

An owner can mark a package required in project selection. That metadata is not a universal enforcement claim. The policy contract defines a decision fixture for adapters that can observe prerequisites; full protected-operation enforcement is Phase 6N.2.
