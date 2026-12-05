# CLI user guide

## Discover commands

Run `skill-manager help`, `skill-manager packages --help`, `skill-manager sources --help`, `skill-manager harness --help`, or `skill-manager setup --help`. Help and version queries do not read the package registry.

## Output modes

Interactive object results receive a plain-text summary. Redirected commands retain their established output: object results remain JSON and legacy text commands remain text. `--json` always requests JSON, suitable for scripts. Do not parse the human presentation; the documented JSON payload and exit codes are the automation contract. No prompts or progress are written to JSON stdout.

## Package workflow

1. `packages list` to see logical packages, versions, selected version, and pin state.
2. `packages show <logical-id>` and `packages versions <logical-id>` to inspect exact installed content IDs and trust state.
3. For an update, use `packages outdated --all`, prepare `packages update <logical-id> --source <source-id> --candidate <content-id> --dry-run`, inspect the candidate with `packages update-plan <plan-id>` and `packages update-diff --plan-id <plan-id>`, then apply the exact plan.
4. Review newly acquired content explicitly. Acquisition does not transfer trust or switch the selected version.
5. Plan lifecycle changes with `--dry-run`; apply only with the matching `--plan-id`.

Display names may be ambiguous. Mutating lifecycle commands require exact logical/content identities and never guess which package to change.

## Review

Use `review report` to see review groups and `review <content-id>` to inspect one immutable package. Runtime instruction trust, supporting-resource access, executable-resource access, sync approval, and backup permission remain distinct decisions. Imported content is never executed by review.

## Diagnostics and local status

`status` reads bounded local registry metadata and reports content/version/trust/lifecycle counts, source registration count, index presence, and pending recovery. Cached or unknown values are labeled; status performs no network requests or full package hash scan. `doctor` reports Node and registry compatibility, bounded metadata shape, and whether package hashes were checked (they are not checked by doctor). Run `maintenance run` for package integrity validation.

`compatibility --server-version <version> --server-build-id <build-id>` compares known client metadata with this installation. `doctor --installations` explicitly shows the running CLI path and all PATH candidates without executing them. It does not inspect harness config files; compare absolute MCP command paths manually. `doctor --integrations` is optional and reads selected harness integration state; it does not launch an external model process.

## Onboarding

`setup --guided` previews core-only setup by default. Add `--library <path>` once per local root, `--project <path>` for managed project guidance, or `--harness codex` for that explicit integration. The output contains a plan ID; review it and repeat the same options with `--apply --plan-id <id>`. The command rejects a stale plan when registry or selected discovery content changes. Integration files are separate writes and are not one atomic transaction.

The legacy `init` command remains broad and separate. `setup` without `--guided` continues to retain the historical alias behavior for compatibility.

## Shell completion

Shell completion scripts are not included in this milestone. Use contextual help or shell history; completion remains a tracked usability gap.
