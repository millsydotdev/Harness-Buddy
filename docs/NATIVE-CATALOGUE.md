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
skill-manager catalogue show --project .
skill-manager catalogue select <logical-id> [content-id] --project . [--required]
skill-manager catalogue unselect <logical-id> --project .
skill-manager catalogue plan codex --project .
skill-manager catalogue publish codex --project . --dry-run
skill-manager catalogue publish codex --project . --apply
skill-manager catalogue reconcile codex --project . --dry-run
skill-manager catalogue reconcile codex --project . --apply
```

`plan` and `reconcile --dry-run` are read-only. `publish --apply` uses the existing per-package transaction and compensates earlier writes if a later package fails. Re-running publication updates an owned package after checking its recorded hashes. A foreign directory or conflicting package name is preserved and reported. `reconcile --apply` first publishes the resolved selection, then removes stale Skill-Manager publications by replaying their saved transactions. Every affected file and publication record must still match its recorded hash; modified or ambiguous state stops reconciliation. These operations are sequential rather than one filesystem-wide atomic swap. Merely importing or deselecting a package never removes native files.

An owner can mark a package required in project selection. That metadata is not a universal enforcement claim. The policy contract defines a decision fixture for adapters that can observe prerequisites; full protected-operation enforcement is Phase 6N.2.
