# CLI user guide

Native package selection and publication use `catalogue select`, `catalogue plan`, and `catalogue publish`; see [Native Catalogue](NATIVE-CATALOGUE.md). Project catalogues contain exact identities, not private source paths.

## Discover commands

Run `harness-buddy help`, `harness-buddy packages --help`, `harness-buddy sources --help`, `harness-buddy harness --help`, or `harness-buddy setup --help`. Help and version queries do not read the package registry.

## Output modes

Interactive object results receive a plain-text summary. Redirected commands retain their established output: object results remain JSON and legacy text commands remain text. `--json` always requests JSON, suitable for scripts. Do not parse the human presentation; the documented JSON payload and exit codes are the automation contract. No prompts or progress are written to JSON stdout.

## Package workflow

1. `packages list` to see logical packages, versions, selected version, and pin state.
2. `packages show <logical-id-or-unambiguous-name>` and `packages versions <logical-id-or-unambiguous-name>` to inspect exact installed content IDs and trust state. If a display name matches multiple logical packages, choose one of the exact IDs listed in the error.
3. For an update, use `packages outdated --all`, prepare `packages update <logical-id> --source <source-id> --candidate <content-id> --dry-run`, inspect the candidate with `packages update-plan <plan-id>` and `packages update-diff --plan-id <plan-id>`, then apply using `--apply --plan-id <plan-id>`.
4. Review newly acquired content explicitly with `review <content-id>`, then grant only intended permissions. Acquisition does not transfer trust or switch the selected version.
5. Preview lifecycle changes with `--dry-run`; apply only with the matching `--plan-id`. `packages rollback <logical-id> <older-content-id>` also requires a preview and exact plan ID.

Display names may be ambiguous. Mutating lifecycle commands require exact logical/content identities and never guess which package to change.

## External skill inventory

`scan --json` compares valid skills in known user, project, plugin, and configured roots with the managed library. It reports new, changed, invalid, duplicate, missing-source, and inaccessible findings with per-harness support and verification state. `status --skills` adds a compact alert summary and development skill-gap report; it opts into a bounded filesystem scan. `gaps --json` reports development areas and matching catalogue candidates without acquiring or trusting anything.

To import one detected package, run `import --candidate <name--hash> --dry-run`, review the exact hash and plan ID, then repeat with `--apply --plan-id <id>`. A changed package or registry makes the plan stale. Imports remain runtime-untrusted and receive no new permissions. `watch --json` polls the known roots every 30 seconds in the foreground and prints only initial or newly changed findings; stop it with Ctrl-C.

## Review

Use `review report` to see review groups and `review <content-id>` to inspect one immutable package. Runtime instruction trust, supporting-resource access, executable-resource access, sync approval, and backup permission remain distinct decisions. Imported content is never executed by review.

## Diagnostics and local status

`status` reads bounded local registry metadata and reports content/version/trust/lifecycle counts, source registration count, index presence, and pending recovery. Cached or unknown values are labeled; status performs no network requests or full package hash scan. `doctor` reports Node and registry compatibility, bounded metadata shape, and whether package hashes were checked (they are not checked by doctor). Its read-only journal check validates the bounded transaction envelope, not the full package transaction. Run `maintenance run` for package integrity validation.

`compatibility --server-version <version> --server-build-id <build-id>` compares known client metadata with this installation. `doctor --installations` explicitly shows the running CLI path and all PATH candidates without executing them. `doctor --harness-buddy-mcp` reads only the configured Codex Harness Buddy MCP command and argument list; it redacts secret-like arguments and does not establish live connectivity. `doctor --integrations` reports broader optional Codex integration status.

## Onboarding

`setup --guided` previews core-only setup by default. Add `--library <path>` once per local root, `--project <path>` for managed project guidance, or `--harness codex` for that explicit integration. The output contains a plan ID; review it and repeat the same options with `--apply --plan-id <id>`. The command rejects a stale plan when registry, selected discovery content, or selected configuration changes. If a later step fails, the result lists completed and incomplete steps; take a fresh preview before retrying. Integration files are separate writes and are not one atomic transaction.

`init` configures only a uniquely detected active harness by default. With no active harness, it initializes the shared library without writing harness configuration. Use `init --harness <name>` to choose a harness, or `init --all` for broad setup across enabled native adapters. The legacy `init` command remains separate from guided `setup`.

## Shell completion

Shell completion scripts are not included in this milestone. Use contextual help or shell history; completion remains a tracked usability gap.

## Optional `hb` shortcut

`harness-buddy` is the official command. To add the optional short command to the same executable directory as `harness-buddy`, run `harness-buddy shortcut install`; use `harness-buddy shortcut status` to inspect it and `harness-buddy shortcut remove` to remove it. Installation refuses an unrelated `hb` executable on `PATH` or a recognized shell alias/function in the user's shell profile. It does not edit shell profiles. On Linux, macOS and WSL, rerunning install updates an existing manager-owned POSIX launcher. Run `hb` to open the dashboard in the current project; arguments are forwarded, so `hb status` runs the status command. On actual Windows, the optional shortcut is `hb.ps1` for PowerShell, bound to the exact supported npm Node launcher and using direct native argument forwarding without executing a batch wrapper. Run `hb` or `hb.ps1` in PowerShell where local execution policy permits it; Command Prompt users should use the existing npm `harness-buddy.cmd`. Do not bypass PowerShell policy. Older exact manager-owned Windows launcher files must be explicitly removed with `harness-buddy shortcut remove` before reinstalling; ambiguous or changed files are refused. Existing Windows shortcuts are never rewritten: exact current bytes are already-installed; changed bindings require explicit safe removal, and an exact copy elsewhere on PATH remains a conflict. Windows qualification requires its actual CI/runtime gates; no unsupported shell or installed-host claim is implied. The TUI can also be started with `harness-buddy tui`.

The short name is already used by unrelated tools, including [HookBridge](https://docs.hookbridge.io/guides/cli/installation/), [HarnessBridge](https://pkg.go.dev/github.com/mlaccetti/harness-bridge), and [Hatchbox](https://github.com/hatchbox-ai/hatchbox-cli). Install the shortcut only when the local conflict check says the name is available; do not rename those tools or use uppercase `HB` as a workaround.
