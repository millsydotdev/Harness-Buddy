# Explicit no-model native host qualification

This operator is separate from `harness verify-live` (which checks Harness Buddy's own MCP runtime and host binary versions), static adapter fixtures, and live model delivery. It is a runnable qualification design, not an observed successful host run. It is Linux-only until equivalent OS isolation and exact host contracts are reviewed. It is deliberately **not** invoked by default CI, package installation, or startup.

## Operator authorization and provenance

Provision the exact official host binaries/packages separately in a dedicated operator-reviewed root, outside real user homes, system/config/credential roots, checkout/project and disposable fixture trees. The manifest's `hostRoot` must be a canonical dedicated directory, and each package must occupy its direct `<harness>-<reviewed-version>` child. Ambient HOME/XDG/credential-related roots and overlaps are rejected before package reads or mounts. The manifest itself is read by one bounded nofollow single-link descriptor. Never hand this script a downloaded arbitrary executable, package installation command, live user profile, or unreviewed host bundle. The operator does not download hosts. The selected host version and executable path must be explicitly pinned. Entire host package trees are hashed independently of the authored Harness Buddy fixture hashes; the entrypoint alone is insufficient. A package containing symlinks, hardlinks, special files, group/other writable paths, or unsupported modes/paths is refused. Prepare a self-contained, separately verified host tree with canonical executable path (Python virtual environments may need independently supplied copied executables rather than symlink launchers). System Node/Python/OS libraries are trusted platform prerequisites, not claimed part of the vendor package hash.

Use an explicit owner-reviewed manifest (the angle-bracket values below are placeholders, not actual pins). The exact inventory digest is SHA-256 of UTF-8 compact JSON array sorted by portable relative path, rows `["d",path,mode]` for directories and `["f",path,mode,size,sha256]` for files, with decimal Unix permission mode (0777 mask), exact bytes, all entries, and no root directory row. Compare independent official artifact verification/provenance before supplying this digest. This is not a self-approval routine; a hash alone is not authenticity. The manifest is not committed with private machine paths.

```json
{"schemaVersion":1,"hostRoot":"/tmp/operator-reviewed-hb-hosts","hosts":[{"harness":"goose","version":"1.64.0","root":"/tmp/operator-reviewed-hb-hosts/goose-1.64.0","entry":"goose","treeSha256":"<64 lowercase hex characters>","entrySha256":"<64 lowercase hex characters>"}]}
```

From a built checkout, run `npm run verify:native-hosts -- --manifest /absolute/private/approved-hosts.json`. In an independently qualified installed package, run its exact `scripts/verify-native-host-discovery.mjs` with Node and that manifest. The packed verifier checks the installed operator bytes and rejection without a manifest, **not** any host execution.

Launch this standalone operator with a clean environment and an exact trusted Node executable (for example `env -i PATH=/usr/bin:/bin /absolute/trusted/node /absolute/qualified/harness-buddy/scripts/verify-native-host-discovery.mjs --manifest /absolute/private/approved-hosts.json`). Do not use ambient Node preloads or invoke it inside a shared long-running worker. The operator temporarily scopes its own HB calls to disposable cwd and clean fixture environment as well, restoring that process state and refusing concurrent qualification. This prevents default skill-exclusion/data-home lookups from reaching the real library.

The operator requires /usr/bin/bwrap with new network/PID/mount/user namespaces, verifies a distinct actual network namespace, no IPv4 route and only loopback, uses clean environment and disposable HOME/project/registry, binds only the selected dedicated host tree read-only and the disposable fixture, plus standard read-only system runtime directories and minimal synthetic passwd/group. It never falls back to unsandboxed launch, user config, account authentication, package installation, or a model. Host launchers that need omitted dependencies or external access remain held. Host commands have bounded output/time and child-process cleanup. Qualification is not a proof against a malicious OS/runtime or concurrent changes by the trusted operator account; the original host tree is checked again after the probe. No raw stdout, prompts, paths from discovery, provider config, or credentials are recorded in the JSON receipt. The script publishes only its internally authored inert fixtures through the real current HB adapter and removes the disposable root. No live verification record is written.

## Reviewed command routes

| Exact host version | No-model route under test | Honest evidence boundary |
|---|---|---|
| Codex 0.158.0 | App Server initialize/initialized and skills/list for the fixture cwd | exact skill owner path before/after actual adapter wire and rollback; no thread/turn/model |
| Gemini CLI 0.62.0 | skills list | native name, enabled state and exact reported Location; no project trust or provider |
| OpenCode 1.18.35 | debug skill | exact native debug catalogue owner, not model visibility or invocation |
| Pi 1.0.1 | RPC get_commands in no-session/no-extensions mode | exact sourceInfo.path and source type for skill and prompt, no prompt command |
| Goose 1.64.0 | skills list, recipe list --format json and recipe validate absolute YAML path | exact file stem/title/description/local owner and positive/negative native validation, no run or provider |
| Claude Code 2.1.358 | plugin validate --strict, mcp list | actual valid/invalid authored manifest check; separately actual local authored MCP initialize/status and optional tools/list receipt + removal; not plugin load, workflow selection or Harness Buddy skill delivery |
| Aider 0.86.2 | explicit verified --read plan and --show-prompts | exact authored marker appears in locally assembled read-only context and disappears without --read; no model request, not native skills/MCP |

A missing host, unreviewed version, ambiguous owner, hidden fixture after rollback, unrecognized native response, isolation refusal, timeout, failure or hash mismatch returns held. No green mock substitutes for these probes. Claude native workflow discovery/execution, actual plugin loading, rules in other hosts, workflow invocation, physical desktop hosts, MCP delivery of real HB tools through each client, newer versions, Antigravity, Freebuff and Cursor remain separate explicit qualification work. Actual model-driven selection/use and permissions are independent gates, as are OS-specific package/runtime checks.

Pinned upstream source supporting the no-model boundary:
- [Codex App Server source](https://github.com/openai/codex/tree/rust-v0.158.0/codex-rs/app-server), existing HB App Server skills/list protocol; exact runtime still requires actual discovery.
- [Gemini native skills list implementation](https://github.com/google-gemini/gemini-cli/blob/v0.62.0/packages/cli/src/commands/skills/list.ts), blob bc05c6c2afa3cb8686d7e9ca0321b8c1abad4960.
- [OpenCode debug skill implementation](https://github.com/anomalyco/opencode/blob/v1.18.35/packages/opencode/src/cli/cmd/debug/skill.ts), blob 3b120da3cb742e54fea6f058d7bf9badf9126c68.
- [Pi RPC commands](https://github.com/earendil-works/pi/blob/v1.0.1/packages/coding-agent/docs/rpc-commands.md), blob 24f6032651175018d3802a52de4d5bdc90237156.
- [Goose pinned native CLI source](https://github.com/aaif-goose/goose/tree/360f14ee4502bc815f57a632632dd516c983e816/crates/goose-cli/src/commands), skills blob 5b031e81240d896f1fcb911828e3d3cf70cbe918; see [native workflows](NATIVE-WORKFLOWS.md).
- [Claude plugin validation and CLI documentation](https://code.claude.com/docs/en/skills) and [official plugin manifest](https://code.claude.com/docs/en/plugins/manifest-reference); closed-source host binary must be explicitly pinned and independently qualified.
- [Aider startup implementation](https://github.com/Aider-AI/aider/blob/v0.86.2/aider/main.py), blob afb3f836624363dac1c3e58326808af42bfb2f1c; show_prompts builds messages, prints and returns before inference. No provider credentials are supplied.

Tests in the ordinary suite exercise manifest rejection, exact package inventory and parser failure (including duplicate/wrong owner), not actual vendor hosts. A real qualified run is required for every claimed observation.
