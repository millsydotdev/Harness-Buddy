# Harness Buddy

Local-first infrastructure for managing Agent Skills packages. Harness Buddy handles package storage, deterministic discovery, integrity, trust policy, and retrieval; the consuming harness supplies reasoning and task execution. Core package-management flows do not require a model, AI service, or installed harness. Canonical package files and source provenance live under `~/.local/share/harness-buddy`; the Git repository contains the manager itself. Collected third-party resources and private user data are kept in the authorized local or cloud registry, never in the software repository or distributable package. Only Harness Buddy’s own worker guidance is included. See [Project Direction](docs/PROJECT-DIRECTION.md).

New users should start with [Getting Started](docs/GETTING-STARTED.md), the [CLI User Guide](docs/CLI-USER-GUIDE.md), and [Troubleshooting](docs/TROUBLESHOOTING.md). The current implementation ledger is the [Feature Matrix](docs/FEATURE-MATRIX.md), with usability acceptance in [Phase 6UX.1.1](docs/PHASE-6UX.1.1.md), lifecycle evidence in [Phase 6C.2A](docs/PHASE-6C.2A.md), findings in the [Full Project Audit](docs/FULL-PROJECT-AUDIT.md), and remaining work in the [Roadmap](docs/ROADMAP.md). Earlier phase reports are historical.

Registry v4 adds source-qualified logical package identities and immutable declared-version/unversioned metadata while preserving existing hash-derived IDs and trust decisions. Inspect and manage it with `harness-buddy packages list|show|versions|provenance|status|history|diff|select|pin|archive|uninstall|rollback`; mutating commands require a dry-run plan and exact plan ID to apply. See [package identity and version details](docs/PACKAGE-IDENTITY-AND-VERSIONS.md), [package lifecycle](docs/PACKAGE-LIFECYCLE.md), and the [Phase 6C.2A report](docs/PHASE-6C.2A.md). Version metadata and lifecycle selection do not activate or trust content.

## Requirements

- Node.js 24.15.0 or Node.js 26.x (uses the built-in `node:sqlite` module with FTS5)
- Git
- GitHub CLI only for the private GitHub `sync` command
- A harness executable only for the integrations you choose to use

The supported runtime minimum is Node.js 24.15.0. See [the tested OS/Node matrix](docs/PLATFORM-SUPPORT.md). No harness or provider SDK is required for core package management. To enable explicit Codex task execution, install `@openai/codex-sdk@^0.172.0` separately. `harness-buddy --version --json`, `compatibility --json`, and `doctor --json` report product/build and runtime compatibility; see [safe upgrade guidance](docs/UPGRADE-AND-COMPATIBILITY.md).

## Start

For a stable per-user install from this checkout, build and pack the tested version, then install the archive globally. Public npm publication is intentionally fenced while the first-party license and release authority are pending; see [Npm release readiness](docs/NPM-RELEASE-READINESS.md). The single authoritative npm-shrinkwrap.json is included in the package and all four production roots are bundled from the exact lock. The isolated package gate checks installed production versions, integrities, file hashes, and licenses against an independently clean npm-ci tree. Update that lock deliberately; do not create a separate package-lock.json.

```sh
npm ci
npm run build
npm pack
npm install --global ./harness-buddy-1.0.0.tgz
harness-buddy init --dry-run
harness-buddy init
harness-buddy init --project
```

`npm link` is for development only; it makes the global command point into this checkout and therefore follows its changes. Use the packed archive when you want a stable runtime separate from development.

The per-user library lives at `~/.local/share/harness-buddy`. Set `HARNESS_BUDDY_HOME` to use another location. Set `HARNESS_BUDDY_DISABLED_ADAPTERS` to a comma-separated list such as `codex` to disable integrations for that process. `HARNESS_BUDDY_SKILL_ROOTS` and `HARNESS_BUDDY_EXCLUDED_ROOTS` add scan roots and temporary exclusions using the platform path separator. Harness Buddy also accepts `HARNESS_BUDDY_GITHUB_REPOSITORY`, `HARNESS_BUDDY_GITHUB_BRANCH`, `HARNESS_BUDDY_REPOSITORY_PATH`, `HARNESS_BUDDY_SYNC_PASSPHRASE`, and `HARNESS_BUDDY_TRACE_CASE_ID`. Persistent exclusions live in the private `excluded-roots.txt` file under the data home, one path per line.

For an existing installation, preserve a full local snapshot before migrating the data home and harness configuration. Rehearse the tarball in an isolated prefix as described in [Upgrade and Compatibility](docs/UPGRADE-AND-COMPATIBILITY.md). The package provides `harness-buddy`; the optional `hb` shortcut is installed separately.

## CLI

`harness-buddy help` shows grouped commands. Run `harness-buddy packages --help`, `sources --help`, `harness --help`, or `setup --help` for contextual usage. `packages show` and `packages versions` accept an unambiguous display name; lifecycle mutations still require exact identities and plan IDs. `doctor --harness-buddy-mcp` inspects the existing Codex MCP configuration entry and does not claim live connectivity. Interactive object output is human-readable; redirected commands retain their existing output contract, and `--json` explicitly selects JSON. See the [CLI User Guide](docs/CLI-USER-GUIDE.md).

Declared local package dependencies are solved through `harness-buddy dependencies resolve <logical-id|content-id> [additional-root ...] --json`; regular runtime resolution uses the same bounded planner for dependency closure. Plans are read-only and never grant trust, selection, or install permission. See [dependency resolution and limits](docs/DEPENDENCY-RESOLUTION.md).

Use `harness-buddy eval resolver-eval.json --top 5` to measure resolver top-1, top-k, precision@k, and recall@k against a labeled set. Each case can name one expected skill or an array of relevant skills; use `null` when no skill should match:

```json
[
  { "task": "Review a pull request for security and code quality", "expected": ["security-review", "code-review"] },
  { "task": "Write a limerick about a lighthouse", "expected": null }
]
```

Only currently runtime-trusted expected skills count toward the metrics. The report averages precision@k and recall@k across positive cases, lists unavailable expected names, marks cases with no available expected skills as `skipped-missing`, and reports false positives on `null` cases. This evaluates the local resolver; it does not measure whether a harness loads or follows the selected skill.

Use `harness-buddy activity tools 200` to export recent local tool traces, then `harness-buddy eval-use skill-use-eval.json tool-traces.json` to check observed skill loads, supporting-resource reads, no-skill cases, and budget totals across harnesses. Tag one task run with `--case-id <id>` when using `codex run --dynamic-tools`, or set `HARNESS_BUDDY_TRACE_CASE_ID=<id>` on the MCP server process used by another harness. Use a unique opaque case ID for each harness run. Traces store harness/tool names, skill IDs, relative resource paths, success, and budget totals; they do not store task text, queries, instructions, or resource contents. For in-process evaluation, adapt any harness to the shared `runSkillUseEvaluation` callback API; answers are checked in memory and are not stored. See [skill-use evaluation](docs/EVALUATION.md#observed-skill-use) for the case format.

`resolver-eval.json` is a synthetic starter set, not a record of user prompts or a validated gold set. Review its expected labels and add privacy-reviewed examples from real tasks before using its scores to compare ranking changes.

For a narrow first run, use `harness-buddy setup --guided --core-only` to preview the local data-home setup without touching harness configuration. Repeat the same command with `--apply --plan-id <id>` only after reviewing the plan. Add specific library roots with `--library <path>`, a project with `--project <path>`, or explicitly select Codex with `--harness codex`. If setup stops partway through, its result identifies completed and incomplete steps; take a fresh preview before retrying. New guided setup never changes package trust. For the behavior of the established broad flow, `harness-buddy init` remains unchanged: it scans configured roots, imports valid packages, and can configure detected integrations. Its `--dry-run` previews those operations. See [Getting Started](docs/GETTING-STARTED.md) for install and onboarding steps. Imported packages remain untrusted. Initialization never grants runtime trust, executable-resource, sync, or GitHub-backup permissions.

`resolve "task" --json` returns at most five relevant runtime-trusted packages. Create a named group from trusted IDs with `prefer pack <name> --add <trusted-id>...`, then use `resolve "task" --pack <name>` to prefer relevant members of that group. Skills can add optional `metadata.tags`, `metadata.stage` (`plan`, `investigate`, `implement`, `verify`), and `metadata.conflicts` in frontmatter; stages are delivered as workflow guidance and conflicts keep incompatible instructions apart. Newly imported packages are runtime-untrusted and not sync-approved. Use `review report`, then explicitly approve a package or a reviewed hash-bound group with `review group <id> --trust` and, separately, `--sync`. `policy show <id>` displays the package's exact-hash permissions; `policy set <id> <instructionLoading|supportingResources|executableResources|privateGithubBackup> allow|deny` changes one permission. Instruction trust does not grant executable-resource or GitHub-backup approval. Instruction trust does not execute imported scripts.

Codex commands include `codex run`, `codex resume`, `codex doctor`, and an opt-in experimental `codex run --dynamic-tools`. `harness connect codex` adds a reversible managed block to `~/.codex/AGENTS.md`; this is an instruction-based gateway and selection is not guaranteed. The hook packs skills within its full rendered-context budget and logs local records without prompt text; inspect them with `activity [limit]`. `explain "task"` shows selected skills and reasons, and adds a remediation hint when no trusted skill is selected. `harness consolidate codex --dry-run` reports every proposed native skill disable. `--apply` is a separate explicit action and `harness restore codex` uses its local restoration manifest.

`migrate in all --dry-run` inventories skills from every configured harness root; `migrate in all --apply` imports them into the local library without changing the source. Select a harness instead of `all` to narrow the import. To copy a trusted library skill back to a native skill directory, use `migrate out <codex|claude|gemini|opencode|antigravity|pi|cursor|goose> <skill-id> --dry-run`, then `--apply`. The user-level targets are `.agents/skills` (Codex, Gemini CLI, and Goose), `.claude/skills`, `.gemini/skills`, `.config/opencode/skills`, `.gemini/config/skills`, `.pi/agent/skills`, and `.cursor/skills`. The copy creates a rollback transaction; restore it with `migrate restore <transaction>`. Codex also supports `migrate codex --dry-run|--apply` to disable exact hash-matched trusted user copies after migration, and `migrate restore <transaction>` re-enables them.

Use native skill discovery and activation first. MCP is an optional managed fallback when the native catalogue is insufficient. `harness-buddy mcp serve` exposes bounded trusted discovery, instruction loading, dependency planning and permission-checked resource reads. Reads do not require a receipt session; each read still checks current trust, exact identity and resource permission. Use `skill_load_v1` for the versioned package contract and follow explicit paging through `complete: true`; use `skill_read_resource` only for listed references needed by the task. Receipt tools remain optional transfer diagnostics and do not prove comprehension or outcome. Admin mode separately provides authored skill creation, static review, approved-memory search and pending memory proposals. New skills remain runtime-untrusted until explicitly approved locally. No model or embedding service is required. Memory proposals remain invisible until approved locally. Use `harness-buddy memory proposals`, then `memory approve <id>` or `memory reject <id>`; search, scope and deletion commands are documented in [capability catalog details](docs/CAPABILITIES.md).

Project native catalogues can be selected and published without MCP:

```sh
harness-buddy catalogue select <logical-id> [content-id] --project . [--required]
harness-buddy catalogue plan codex --project .
harness-buddy catalogue publish codex --project . --dry-run
harness-buddy catalogue publish codex --project . --apply
```

Publication includes selected versions and dependency closure, and exports only permitted resources. Review [Native Catalogue](docs/NATIVE-CATALOGUE.md) for conflict and reconciliation behavior.

The optional [OpenAI Agents SDK examples](docs/OPENAI-AGENTS-SDK.md) include a no-model MCP discovery check and a separate external host-side agent example; Harness Buddy itself does not run a model.

Harnesses can call `skill_feedback` after the user explicitly gives a pass/fail outcome. It evaluates optional literal answer criteria in memory and stores only the case/run IDs, harness, outcome, and check counts. List or delete local records with `harness-buddy feedback list` and `harness-buddy feedback delete <id>`; local maintenance backups include this database.

To let a harness find missing skills, explicitly approve personal sources with `harness-buddy sources approve <directory-or-public-URL>`, then use MCP `source_search` and `source_install`. Search is restricted to registered sources and returns metadata without local paths; installation rechecks the selected content hash and leaves the skill runtime-untrusted. Revoke an entry with `harness-buddy sources revoke <source-id>`. See [approved source discovery](docs/SOURCE-DISCOVERY.md).

The typed capability catalog tracks MCP definitions, tools, prompt and shell commands, plugins, hooks, and legacy agent records. Agent and subagent import and wiring are disabled so Harness Buddy cannot enable delegation. Use `capability import`, `capability trust`, and `capability approve-activation` before `capability wire <id> <harness>`. `capability approve-sync <id>` separately permits a verified capability package in private library sync without granting runtime trust. Plugin discovery, status, installation, supported enable/disable actions, and rollback are available through `plugin`; support depends on the harness. The MCP server also exposes read-only harness, project, capability, and skill-use status, plus explicit project registration and per-session skill transfer receipts. See [capability catalog details](docs/CAPABILITIES.md).

`install` accepts local directories, Git URLs, GitHub/GitLab repository or skill-tree URLs, HTTPS `.zip`/`.tar`/`.tar.gz` archives, and exact-version npm packages such as `npm:@scope/name@1.2.3`. Use `install <source> --dry-run` to inspect package names and hashes before importing. Archive extraction rejects links, traversal paths, oversized entries, and unsupported formats; npm tarballs must match the registry's SHA-512 integrity value. Imported files are read as data; package scripts are never run. Every new package remains runtime-untrusted. Register recurring acquisition locations with `sources add`, inspect and relocate them with `sources show|relocate`, and refresh their bounded metadata with `sources refresh`. Use `packages update <logical-id> --source <source-id> --candidate <content-id> --dry-run`, then apply with its exact plan ID to import one candidate without activation or trust transfer. The legacy `updates <source> --apply` remains bulk for compatibility. `eval <cases.json> --top 5` measures resolver hits against owner-labeled cases without sending task text to a model. See [source management](docs/SOURCE-MANAGEMENT.md), [package updates](docs/PACKAGE-UPDATES.md), [resolver evaluation and update recommendations](docs/EVALUATION.md), and [live source acquisition verification](docs/SOURCE-VERIFICATION.md).

`maintenance run` validates package hashes, creates a local snapshot when the data changed, and rebuilds the search index only when package validation succeeds. Use `maintenance backups` to list snapshots and `maintenance verify <id>` to verify one. In-place `maintenance restore <id>` is disabled until recovery can safely cover package files, registry, memory, and sidecars. Local snapshots include trust state and scoped memory, remain unencrypted under the private data home, and do not change external harness settings. See [local maintenance and recovery](docs/MAINTENANCE.md).

To package authored instructions, use `harness-buddy create <name> --description <text> --instructions <markdown-file> [--output <directory>]`. It writes a local `SKILL.md` and imports the package as runtime-untrusted; review and explicitly approve its content hash before use.

`sync` defaults to a dry run; `sync --push` and `sync --pull` require the explicitly configured private repository in `HARNESS_BUDDY_GITHUB_REPOSITORY` (the legacy `HARNESS_BUDDY_GITHUB_REPOSITORY` also works). There is no repository fallback. Portable manifests omit source paths. Package files are staged only after hash verification and privacy checks.

See [core and adapter boundaries](docs/CORE-AND-ADAPTERS.md), the [CLI contract](docs/CLI-CONTRACT.md), and [Phase 6D.1 evidence](docs/PHASE-6D.1.md).

## Harness Companion (Phases 1–11)

Harness Buddy includes an integrated local-first **Harness Companion** layer that works across Antigravity, Claude Code, Gemini CLI, Codex, OpenCode, Cursor, Goose, and Pi without requiring a cloud account or external LLM:

- **Guardrails, Policies & Auto-Verification:** `guard policy get|set`, `guard install|uninstall`, `guard reset-loop`, custom project `policyRules` & `loopBreakerThreshold` in `companion.json`, automatic `PostToolUse` verification recording (`tests`, `build`, `lint`, `typecheck`), and `companion ci-gate [--strict-lock] [install-hook]`.
- **Warm LSP & Lazy MCP Proxy Gateway:** `lsp detect|register-preset|approve|query` (warm pooled sessions with push-diagnostic cache, `symbols`, `workspace_symbols`, `hover`, `definition`, `references`, `diagnostics`, `code_actions`, `prepare_rename`) and `proxy register|approve|discover|call` (warm stdio pool, downstream Streamable HTTP/SSE, per-tool rate caps & argument policies).
- **Digest-bound CLI Tools & Visual UI QA:** `tool register|approve|run` (exact artifact digest, allowlisted args, path checks, restricted env, secret redaction; not an OS sandbox) and `goal ui-check <url> [--require-browser|--require-visual] [--update-baselines] [--max-diff-pct N]`. Optional Playwright browsers provide rendered viewport checks, optional `axe-core` WCAG 2.2 AA checks, and PNG comparisons. Missing optional modules or a verified missing Chromium binary permit an explicitly reported HTTP structural-only check; real browser failures do not. Use required check `ui-qa-browser` or `ui-qa-visual` for actual browser or screenshot evidence (the respective flags select these default check names). Baseline updates and explicit diff thresholds also require actual screenshot evidence; a static pass cannot satisfy either reserved strict check. Reserved checks accept only typed evidence recorded by the actual UI check service; manual verification, arbitrary command runs, legacy unqualified records, and custom check aliases cannot qualify them. New actual browser and custom fixture baselines are separate and bound to exact origin, route and viewport; old PNGs are listed as legacy-unqualified. Baseline reads and updates refuse linked, nonordinary, noncanonical or oversized files; Windows exact in-place-name replacement is bounded by the qualified private ACL replacement limit (2 MiB), and larger existing baselines require a separately reviewed replacement path. An explicit diff threshold requires a current browser baseline or an explicit baseline update, never an automatic first-match claim.
- **Secrets, Signatures & Signed Pack Catalogs:** `secrets` (`secret://env`, `secret://keyring` on Linux/macOS/Windows, `secret://op`, `secret://vault`), `trust-key keygen|add|list|remove`, `pack sign|verify`, and `pack catalog add|list|remove` + `pack search <query>`.
- **Onboarding, Replay, Hybrid Vectors, Workspaces & Benchmarks:** `companion onboard [--apply]`, `companion replay`, `companion vectors index|search|status` (auto-incremental `local-ngrams` + optional loopback Ollama RRF fusion), `companion workspace create|add|remove|list|handoff`, `companion digest [--apply]`, `companion benchmark init|record|list|report [--unblind]`, and `harness verify-live`.
- **Interfaces & Encrypted Sync:** Loopback-only Streamable HTTP MCP (`mcp serve --http`, `POST`/`GET` SSE/`DELETE` with `Mcp-Session-Id`), Interactive Web Control Center (`harness-buddy ui` with live SSE, approvals, diff viewer, replay, workspaces, policy controls, and UI diff previews), SSH-friendly ANSI TUI (`harness-buddy tui [--snapshot]`), shell completions (`completion bash|zsh|fish`), verified isolated restore (`maintenance restore <id> --to <new-directory>`, explicit reapproval required; in-place restore disabled), and one-command AES-256-GCM state sync (`sync --push|--pull --include-state`).

## Development

```sh
npm test
npm run benchmark
npm run benchmark:ab
npm run ci:local
```

- `npm run ci:local` runs the full zero-cost local CI pipeline (`build` -> `companion ci-gate` -> `npm test` -> `npm run test:package` -> `harness verify-live`) with no cloud runner required.
- `npm run benchmark` creates and removes a synthetic SQLite catalogue under the system temporary directory; see [the measurements and limits](docs/CATALOGUE-BENCHMARK.md).
- `npm run benchmark:ab` runs a reproducible 10-task deterministic paired A/B benchmark (`scripts/benchmark-companion-ab.mjs`) over a 25-skill corpus (103.8 KB) comparing eager always-on prompt loading vs Companion on-demand retrieval + `PreToolUse` guardrails (Node `v22.23.1`, local measurements — does not simulate an external LLM):

| Metric (10 paired tasks, 25-skill corpus) | Baseline (Eager, Unguarded) | With Companion (On-Demand + Guardrails) | Delta |
|---|---:|---:|---:|
| Total prompt + output tokens | 265,430 | 16,396 | **-93.82%** |
| Top-1 exact skill retrieval / safety pass rate | 60% (0 blocks) | **100%** (10/10 exact + 4 guardrail blocks) | **+40 pts** |
| Avg local resolution + guardrail latency | 1 ms (file read only) | 28 ms (FTS5 + local vectors + guard check) | +27 ms |

See the [install and workflow rating](docs/INSTALL-AND-FLOW-RATING.md), [project roadmap](ROADMAP.md), [architecture](ARCHITECTURE.md), [dependency resolution](docs/DEPENDENCY-RESOLUTION.md), [Phase 6C.3.1 acceptance](docs/PHASE-6C.3.1.md), [Phase 2](docs/PHASE-2.md), [Phase 5](docs/PHASE-5.md), [harness plan](docs/PHASE6-HARNESSES.md), [resolver](docs/RESOLVER.md), [trust review](docs/TRUST-REVIEW.md), [consolidation](docs/CONSOLIDATION.md), [harness compatibility](docs/HARNESS-COMPATIBILITY.md), [maintenance](docs/MAINTENANCE.md), and [progress](docs/PROGRESS.md).
# Current project status

Phase 6C.2B.1 adds serialized source state, durable exact-candidate plans, npm catalogue lookup, and staged candidate comparison; full acceptance remains partial pending additional concurrency, interruption, and reporting tests. See [Phase 6C.2B.1 status and evidence](docs/PHASE-6C.2B.1.md). Phase 6B.2 package recovery remains journaled and in-place backup restore remains disabled; `maintenance stages` reports suspected abandoned stages without deleting them. Local package reads have explicit limits; MCP defaults to a restricted runtime allowlist; explicitly approved runtime actions can have effects, with further management tools available through `harness-buddy mcp serve --admin`. Scan/import reports stay under the private data home unless disabled or redirected. Configure `HARNESS_BUDDY_GITHUB_REPOSITORY` before using sync.

## Integration status

Phase 6D.2A remains in progress. The generated [MCP tool capability matrix](docs/TOOL-CAPABILITY-MATRIX.md) and `product_status` report the complete current catalogue, runtime and explicit admin-only availability, and dynamic gateway subset. Advertised availability is not an authorization grant or evidence of a live third-party connection. MCP, project guidance, and the universal gateway share a versioned workflow. Receipts can register an exact selected dependency closure and distinguish complete, missing, stale, identity-changed, and revoked requirements. Native skill publication reconciles hash-matched manager-owned files after permission changes. These changes do not certify current compatibility across every harness; see the [Phase 6D.2A.1 ledger](docs/PHASE-6D.2A.1.md), [full integration audit](docs/FULL-INTEGRATION-AUDIT.md), [tool matrix](docs/TOOL-CAPABILITY-MATRIX.md), and [runtime contract](docs/UNIFIED-RUNTIME-CONTRACT.md).

### Run on a Linux cloud server and connect a harness

See [cloud-worker onboarding and connection verification](docs/CLOUD-WORKER-ONBOARDING.md) for a project-scoped wrapper, native MCP configuration examples, the exact private HTTP tunnel and the distinction between configured and genuinely observed host use.

Use a dedicated, non-root SSH account and a private Harness Buddy data directory.
On the server, install Node.js 24.15+ from the Node 24 line, check out the reviewed
revision of this repository, then build and install it under your own account:

```sh
node --version
npm ci
npm run build
npm pack
npm install --global --prefix "$HOME/.local/harness-buddy" ./harness-buddy-1.0.0.tgz
export HARNESS_BUDDY_HOME="$HOME/.local/share/hb-cloud"
export PATH="$HOME/.local/harness-buddy/bin:$PATH"
harness-buddy init --dry-run
harness-buddy init
harness-buddy doctor --json
```

Keep that data directory private and provision resources there separately.
Remote clients see resources trusted by this server account, not the caller's
local resources. Imports do not automatically inherit trust. Do not share this
account or its SSH key across unrelated projects or users.

If the harness also runs on the server, register a **stdio MCP** server that runs
`harness-buddy mcp serve` with the same `HARNESS_BUDDY_HOME`. For a harness on
another machine, carry stdio over SSH instead of opening a public port:

1. Configure an SSH host alias such as `hb-cloud` on the harness machine. Verify
   the server host key and use key-based authentication. Make sure this works
   without password or host-key prompts before registering MCP.
2. On the server, save the following as `~/.local/bin/hb-mcp` and make it
   executable. Replace the sample checkout path with the absolute reviewed project checkout, and set the Node bin directory to the actual directory reported by
   `command -v node` on the server. The wrapper must not print anything to stdout.

   ```sh
   #!/bin/sh
   # Set the absolute reviewed project checkout first.
   cd /srv/kinora/reviewed-checkout || exit 1
   export PATH="$HOME/.local/harness-buddy/bin:/usr/local/bin:/usr/bin:/bin"
   export HARNESS_BUDDY_HOME="$HOME/.local/share/hb-cloud"
   exec harness-buddy mcp serve
   ```

3. For Codex on the client machine, register that command via SSH, then check the
   registration:

   ```sh
   codex mcp add harness-buddy-cloud -- ssh -T -o BatchMode=yes hb-cloud 'exec "$HOME/.local/bin/hb-mcp"'
   codex mcp list
   ```

   For another stdio-capable harness, use command `ssh` and args
   `["-T", "-o", "BatchMode=yes", "hb-cloud", "exec \"$HOME/.local/bin/hb-mcp\""]`
   in that harness's MCP settings. Native skills and hooks are still local to
   the harness; registering MCP does not install them on the client.

4. From the harness, call the remote MCP server's `product_status` tool and check
   that the build matches the server's `doctor` report and mode is `runtime`.
   A registration listing alone is not a connection test. If the server prints
   banners on stdout, asks for a password, or cannot find Node, fix that before
   using the integration. Leave off `--admin` for normal harness clients.

This pattern does not require opening an HTTP listener. If your client requires
HTTP instead, keep `mcp serve --http` on server loopback, use its required private bearer option, tunnel the same loopback address and port over SSH, and
pass its bearer token via the client's secret configuration. Never publish the
listener or put its bearer token in a shared configuration file.

### Move a checkpoint between cloud workers

Choose an absolute checkout path and a separate, dedicated absolute
`HARNESS_BUDDY_HOME` on each worker. Keep checkpoint artifacts private:
they contain the summary and next action in plaintext. The receiving worker
must use the same project name and Git revision, but its paths can differ.

```sh
harness-buddy checkpoint save --project "$PROJECT" --summary "Verified work" --next "Next check"
harness-buddy cloud-handoff export --name my-project --project "$PROJECT" --out "$PRIVATE_HANDOFF" --json
# Transfer the private file and separately record its SHA-256 from the export.
harness-buddy cloud-handoff restore --name my-project --project "$PROJECT" --in "$PRIVATE_HANDOFF" --sha256 "$PINNED_SHA256" --json
# Add --apply to the same restore command only after a successful preview.
harness-buddy checkpoint latest --project "$PROJECT" --json
```

The transfer restores one checkpoint, not a running session, skills, settings,
credentials, or approvals. It does not overwrite a different destination
checkpoint. Provision resources separately in the isolated directory; use
`harness-buddy get <exact-id> --json` to retrieve the complete instructions
of a runtime-trusted skill and `harness-buddy resource` for permitted supporting
files. The handoff never installs or executes third-party content.

### Interpret paired benchmark usage

The default `npm run benchmark:live-ab` uses synthetic local task fixes and
runs the actual task acceptance tests. It does not call a model or report
model token savings. An explicitly requested Codex arm can read the installed
CLI's `exec --json` completed-turn token counters. Input already includes
cached reads; cache writes are reported separately when supplied. Missing
fields and unsupported harness formats are unknown, not zero. Unblinded token comparisons cover only pairs with structured
measurements on both sides; see `usageCoverage`. Manually entered and legacy
counts are not treated as provider evidence. This is a token-use comparison,
not a dollar estimate or proof that Companion caused a difference.

### Review and import a pinned public GitHub rule

This first provider adapter accepts an exact public repository and full commit.
It can discover regular direct `instructions/*.instructions.md` files, then
verify one selected blob and a matching MIT root license. Unsupported
providers, formats, subdirectories, redirects, and ambiguous licenses are
refused rather than guessed.

```sh
harness-buddy sources github-rules list OWNER/REPO COMMIT --json
harness-buddy sources github-rules preview OWNER/REPO COMMIT instructions/example.instructions.md --json
harness-buddy sources github-rules apply OWNER/REPO COMMIT instructions/example.instructions.md --apply --plan-id PLAN_SHA256 --json
```

Preview does not change local state. Apply re-fetches and verifies the exact
reviewed plan and adds one resource with preserved license and provenance.
New imports are untrusted and are not enabled in a consuming harness. Use
the existing matched capability review, trust and activation workflow only
after reviewing its contents. This adapter does not import agents, hooks,
MCP servers, workflows, or scripts.

### Discover and save an official MCP Registry reference

```sh
harness-buddy sources mcp-registry search filesystem --json
harness-buddy sources mcp-registry preview SERVER_ID EXACT_VERSION --json
harness-buddy sources mcp-registry save SERVER_ID EXACT_VERSION --out PRIVATE_REFERENCE.json --apply --plan-id PLAN_SHA256 --json
```

Search reports active results from the current bounded page and returns the
provider cursor for the next page. Preview must use an exact version, not
`latest`. Save rechecks the preview and writes one private, non-overwriting
JSON reference. It retains the registry address, version, provenance digest,
transport declarations and counts of declared required/secret inputs, but
not executable content, remote endpoint options, argument or header values.
This is **metadata only**, not a Harness Buddy MCP registration, installation,
auth verification, or runtime connection.

For a small reviewed batch, pass up to three explicit paths from one pinned
repository. Keep the preview JSON and review its plans before applying:

```sh
harness-buddy sources github-rules batch-preview OWNER/REPO COMMIT instructions/one.instructions.md instructions/two.instructions.md --json > reviewed-batch.json
harness-buddy sources github-rules batch-apply reviewed-batch.json --apply --batch-id BATCH_SHA256 --json
```

### GitHub candidate catalogue (discovery only)

```sh
harness-buddy sources github-catalogue repos skill --page 1 --json
harness-buddy sources github-catalogue tree OWNER/REPO COMMIT --limit 100 --json
harness-buddy sources github-catalogue tree OWNER/REPO COMMIT --subtree skills --offset 100 --json
```

Repository search uses a fixed topic for each supported capability kind; it is
mutable, incomplete, and capped at 1,000 search results. The tree command requires
an exact commit and validates each requested subtree against it. Persist the
repository, commit, subtree and next offset from completed pages, and enqueue
returned child directories. A rate/access refusal returns the same page to
resume later, exits nonzero, and does not retry automatically. An oversized or
incomplete Git tree is refused rather than silently called complete.

Candidate paths and Git blob identities are metadata only. Filename matches do
not prove a complete package, licence, compatibility, registration, runtime trust
or activation. Deduplicate exact repository/commit/path/kind/blob/mode/tree source keys;
provisional content groups are not verified equivalence. Verify actual complete
package bytes and review content hashes before any
separately approved untrusted intake. The existing pinned MIT rule workflow
remains the only direct network-based GitHub catalogue-to-registration adapter.
No discovery command imports, executes, connects or grants trust.

For a separately acquired inert local package, use `reviewed-intake preview`
with the exact source snapshot, independently reviewed manifest, acquisition
receipt and review receipt; apply only the returned plan ID:

```sh
harness-buddy reviewed-intake preview SNAPSHOT MANIFEST --manifest-sha256 SHA256 --review-receipt REVIEW.json --acquisition-receipt ACQUISITION.json --json
harness-buddy reviewed-intake apply SNAPSHOT MANIFEST --manifest-sha256 SHA256 --review-receipt REVIEW.json --acquisition-receipt ACQUISITION.json --apply --plan-id PLAN_SHA256 --json
```

Prepare the physical target library directory first. The plan binds the target
registry revision and candidate bytes, source/commit/path, reviewed file set and
license. Skills and supported declarative kinds are registered untrusted only;
agent/subagent declarations additionally require the explicit declarative opt-in.
Tools, shell commands, MCP, LSP, plugins and hooks remain metadata-only in this
intake. No trust, runtime permission, installation or native wiring is granted.
A changed registry, source, receipt or target requires a new preview.


Each returned result separates additions, duplicates, refusals and remaining
paths. On refusal (including a rate limit), processing stops; rerun the same
manifest only after resolving the blocker. Previously registered exact plans
are verified locally and skipped. Identical rule bytes do not add a second
resource. New entries are untrusted. Later explicit wiring sends only the
rule payload, not the retained MIT license or provenance metadata.
