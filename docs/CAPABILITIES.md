# Capability catalog

Registry v4 records all twelve resource kinds: skill, rule, workflow, tool, MCP, LSP, prompt-command, shell-command, agent, subagent, plugin and hook. Agent and subagent definitions are disabled by default; supported bounded declarative formats require explicit import and wiring opt-in, exact trust and activation approval. Harness Buddy does not dispatch agents or confer model/tool authority. Older registry formats migrate on read; legacy records without current package integrity require review before new native activation. Package files and provenance stay in the private data home.

## CLI

```sh
harness-buddy capability list
harness-buddy capability search "code review"
harness-buddy capability import tool ./lookup --name lookup --description "Look up approved local records"
harness-buddy capability import rule ./rules --name local-rules --native-entrypoints '{"version":1,"byHarness":{"codex":"rule.md","cursor":"rule.mdc"}}'
harness-buddy capability trust tool--lookup--<hash>
harness-buddy capability approve-activation tool--lookup--<hash>
harness-buddy capability approve-sync tool--lookup--<hash>
harness-buddy capability wire tool--lookup--<hash> opencode
harness-buddy migrate out codex <skill-id> --dry-run
harness-buddy migrate out codex <skill-id> --apply
harness-buddy migrate restore <transaction-id>
harness-buddy capability restore <transaction-id>
harness-buddy plugin discover claude
harness-buddy plugin marketplace list
harness-buddy plugin list
harness-buddy plugin status opencode --scope global
harness-buddy plugin status opencode --scope project --project ./worktree
harness-buddy plugin review <plugin-id>
harness-buddy plugin install <plugin-id> gemini
harness-buddy plugin enable <plugin-id> gemini
harness-buddy plugin disable <plugin-id> claude
harness-buddy plugin rollback <transaction-id>
```

OpenCode scoped status reports the exact local package target selected by `--scope` and keeps configuration enablement and host-loaded state unobserved unless an authenticated server-plugin identity readback is available. Project-scoped status requires an explicit existing project directory. Project-scoped activation is currently unavailable and refused without changing configuration; global activation continues to require the native V1 schema, exact package bytes, trust, and separate activation approval.

Imports reject credential-like paths and common literal secrets. New records start untrusted. Native wiring requires exact-hash runtime trust plus a separate activation approval; existing Agent Skills use their runtime trust and executable-resource policy. Wiring creates a private rollback snapshot. Restore refuses if a wired file changed after activation.

`--native-entrypoints` accepts one version-1 JSON object with a `byHarness` map. Each value is one safe package-relative definition path, for example `{"version":1,"byHarness":{"codex":"rule.md"}}`. The file remains part of the complete package and package digest, including its license and companions; the map separately selects the logical native definition and is bound by a metadata digest. Changing the map invalidates any prior entrypoint activation approval. Multi-file native rules and declarative agents need a map for each target harness. Definition files that reference sibling files are refused until that harness has a verified companion-file projection. Bundle components use the same object in `nativeEntrypoints`; reviewed intake manifests and their independent review receipt must bind the same map.

## Native support

Agent Skill directory wiring is available for Codex, Claude Code, Gemini CLI, OpenCode, Antigravity, Goose, Pi, Cursor and Freebuff. Copilot CLI is MCP-inventory-only: read-only discovery inspects candidate `COPILOT_HOME/mcp-config.json`, project `.mcp.json` and `.github/mcp.json` files independently. It does not resolve effective ancestor precedence or establish that Copilot selected any candidate; configuration writing and live host use are not verified. Zed is MCP-inventory-only: read-only discovery covers user settings under XDG config (or Windows APPDATA) and project `.zed/settings.json`; explicit empty or invalid config roots are unresolved rather than silently falling back. It does not inspect ACP registrations or claim external-agent connection. Aider has an explicit reviewed read-only conventions plan, not native skills or MCP. Other capability support is reported by exact kind and scope. Codex and Gemini CLI use managed Markdown blocks in AGENTS.md and GEMINI.md respectively; their existing user prose is preserved. Codex global custom prompts are partial and deprecated, while project prompt/workflow mappings are preview-only. Pi v1.0.1 uses the active user agent directory or selected project AGENTS.md for contextual guidance. Harness Buddy writes checked plain Markdown managed blocks, refuses AGENTS.override.md and creation that would shadow AGENTS.MD or CLAUDE variants, and preserves exact owner bytes. Explicit non-absolute Pi agent-directory overrides are not admitted. No native model context consumption is claimed. All four project AGENTS.md adapters (Pi, Codex, OpenCode, Freebuff) use the same physical project-root native writer and checked owner-byte merge/rollback; an existing different same-name managed block requires explicit review or rollback. Existing per-host render formats are preserved. [Pinned Pi resource-loader contract](https://github.com/earendil-works/pi/blob/v1.0.1/packages/coding-agent/src/core/resource-loader.ts). OpenCode managed rules use global or project AGENTS.md, not a standalone rules directory. A new AGENTS.md is refused if it would replace an existing CLAUDE.md fallback. Gemini CLI custom commands use native TOML; Harness Buddy can validate one native TOML definition or render one approved Markdown command into TOML before writing it. This is separate from native subagents and from observed host execution. Claude saved workflows use native JavaScript in the project or active personal workflows directory, not Markdown slash commands. Harness Buddy checks a bounded literal metadata subset and publishes the exact independently trusted and activation-approved script without executing it; native discovery and body execution are not implied. Namespaced workflow-bearing Claude plugins require native plugin loading and are not wired to the skills directory as a substitute. Goose uses native YAML recipes in the active config recipes directory or project .goose/recipes. Approved Markdown is explicitly converted to a plain prompt recipe; native recipe parameters are validated within a bounded scalar subset. Extensions, file parameters, sub-recipes, retries, model/provider settings and advanced template expressions are not wired by this adapter. Native model execution remains a separate authorization and verification step. Fixture evidence, official adapter contracts and actual native host observation are separate. See [native host qualification](NATIVE-HOST-QUALIFICATION.md) for the opt-in no-model operator.

Claude global file capabilities use `CLAUDE_CONFIG_DIR` when set (otherwise `~/.claude`); project files stay under the project's `.claude/` directory. A changed config-dir override makes rollback refuse the stale transaction until the original authority is restored.
Gemini CLI global user-scope files follow its effective home: `GEMINI_CLI_HOME` when set, otherwise the operating-system home. This covers the `.gemini` roots and the user `.agents/skills` alias; global rules remain in `.gemini/GEMINI.md`, and global hook/MCP settings remain in `.gemini/settings.json`. Project paths stay project-local. Relative and linked global override roots fail closed, skill-name collision checks cover both user aliases at the selected home, and rollback refuses after root drift. Gemini LSP remains preview-only. These adapter checks do not establish native CLI discovery or execution. The pinned host contract is in [Gemini CLI v0.74.1 paths](https://github.com/google-gemini/gemini-cli/blob/b562fd5bb55fe49ecd85f68a8d96c9e14d81f2a0/packages/core/src/utils/paths.ts), [storage](https://github.com/google-gemini/gemini-cli/blob/b562fd5bb55fe49ecd85f68a8d96c9e14d81f2a0/packages/core/src/config/storage.ts), and [skill discovery](https://github.com/google-gemini/gemini-cli/blob/b562fd5bb55fe49ecd85f68a8d96c9e14d81f2a0/packages/core/src/skills/skillManager.ts).

The `harness matrix` includes `capabilityEvidence` for each kind (`official-contract`, `adapter-fixture`, or `no-adapter`) and a separate `componentHostVerification` state. A harness being installed, configured, or generally verified does not verify each component type; component-level host verification remains `unobserved` until recorded separately. The existing `harness connect|disconnect codex` commands continue to manage Harness Buddy's own Codex gateway and prompt hook.

Capabilities can be approved for private sync separately from runtime trust with `capability approve-sync <id>`. The portable manifest includes only package metadata and hashes; local provenance and machine paths remain private. `plugin discover claude` reads marketplace-available listings from Claude Code, while `plugin marketplace list` lists configured Claude marketplaces. Adding, removing, or publishing marketplaces is outside this manager flow. Plugin removal uses the wiring rollback transaction.

## Harness-authored skill packages

The MCP server exposes `project_status` and dry-run-first `project_register` for current-project guidance, plus `skill_session_start`, `skill_session_require`, `skill_session_status`, and `skill_session_close` for in-memory retrieval receipts. `skill_session_require` accepts exact package roots and registers only a complete server-resolved dependency closure; it does not grant trust or permission. All instruction and resource reads require an active receipt session ID and recheck current authorization. Receipts track checksummed character coverage and never store content. The Codex dynamic-tool route uses the same session behavior. `skill_create` accepts `name`, `description`, `instructions`, and an optional `resources` object that maps safe relative paths to UTF-8 text. It creates the complete package in the personal library and returns its ID and hash without its local path. Resource paths cannot be absolute, traverse outside the package, overwrite `SKILL.md`, or target `.git`/`node_modules`; packages allow at most 32 resource files, 50 KB per file, and 100 KB total. Imported drafts remain runtime-untrusted and require local exact-hash approval.

## Local memory

Memories are stored separately in `memory.sqlite` under the private data home and are never included in portable sync. The MCP server accepts concise user- or project-scoped proposals, which remain pending until approved from the CLI. Search returns approved entries only. Project scope is isolated by a hash of the canonical project directory; the raw directory path is not stored in memory records. Raw prompts are not an input field; callers should submit short summaries, never transcripts or credentials.

```sh
harness-buddy memory proposals
harness-buddy memory approve <proposal-id>
harness-buddy memory reject <proposal-id>
harness-buddy memory list --scope project --project .
harness-buddy memory search "format preference" --scope project --project .
harness-buddy memory delete <memory-id>
```

Wiring only copies approved files into harness discovery locations. `init` and `harness connect --all` preserve existing Claude/Gemini prompt hooks while adding Harness Buddy's bounded local context hook; `init --dry-run` previews these changes. Harness Buddy does not execute imported scripts or launch MCP servers. The harness controls their later execution. Do not treat a catalog entry as safe merely because it was imported or statically inspected.
## Phase 6B runtime surface

`mcp serve` runs the runtime allowlist by default. `mcp serve --admin` explicitly exposes administrative tools. Receipt sessions cap concurrent live sessions, age, reads, and calls; status returns pages of at most 20 reads and can report no reads, partial, complete, closed, or expired state. Local scan/import reports are private by default and can be disabled with `--no-report` or redirected with `--report-output <directory>`. See [Resource Limits](RESOURCE-LIMITS.md) for package ceilings and [Phase 6B](PHASE-6B.md) for gaps.

### Checked native definition recovery

Companion doctor reports existing changed Gemini named commands/subagents, Pi prompts and context rules, Antigravity rules and managed OpenCode/Goose instruction files as conflicts, not as overwrite permission. The explicit fix operation may recreate an absent checked definition only from a confirmed manager-created publication whose current exact trusted and approved source still renders the same bytes. It refuses unconfirmed attempts, current owner bytes, missing previously owner-supplied files and declarative-agent recovery without explicit activation. Review the conflicting file before manually resolving or re-wiring it. This is not a same-user filesystem race guarantee.


Drift inspection itself requires a confirmed publication receipt, current registered package and exact supported adapter destination. It follows no symlinks, reads bounded regular files only, and reports a physical identity conflict on named definitions before opening their contents, even if a replacement has the same bytes. Legacy unconfirmed receipts require review. Existing changed files and generic multi-file/configuration repairs require explicit reviewed re-wiring instead of bulk doctor overwrite.


Doctor inspection is scoped to the current canonical HOME and selected project, not to paths asserted by backup records. CLI use can select a project with `companion doctor --project PATH`. Other recorded roots are reported as unverified, never inspected or repaired implicitly. A missing checked repair revalidates the original receipt and exact absent destination immediately before exclusive creation; a competing owner file is refused without opening its contents. This remains best-effort revalidation, not a same-user filesystem lock or CAS.


A missing-file repair requires a complete current receipt inventory with an unambiguous latest owner for every inspected slot. A malformed, unconfirmed or out-of-scope receipt may be newer than a known valid receipt; doctor reports unresolved ownership and reads or repairs none of those destinations until reviewed. Equal canonical timestamps with different receipt identities or creation authority also block inspection. Repair rechecks the exact latest receipt and inventory digest again before exclusive publication. This is a conservative local guard, not a same-user transaction lock.

Managed instruction-file writes and restores for Pi, Codex, OpenCode, Freebuff project rules, Gemini and Goose cooperate with registry-free project/gateway setup through the same canonical physical directory lease. Setup dry-run is read-only and creates no lease or registry. Gateways and rules refuse linked, malformed, oversized or non-roundtrippable owner text, compare the exact checked preimage and verify the resulting bytes. This is coordination among Harness Buddy writers, not a filesystem CAS against outside editors, proof of native host execution, or a transaction over unrelated MCP/hook/skill setup files. If the physical directory sibling lease is unavailable, the write refuses rather than bypassing coordination.
Pi gateway setup selects the first existing regular context file in the documented host priority, refuses an owner override or an ambiguous/linked file, and rechecks the exact selection under its writer lease. Existing supported fallback files are edited in place, never shadowed by a newly created AGENTS.md. Codex gateway disconnect removes only its explicit managed marker block; without a recorded original preimage adjacent blank lines are not treated as manager-owned.
Checked shared writes and publication confirmation do not extend automatic Doctor repair authority to generic Codex, Gemini or Freebuff instruction files. These remain inspectable but missing or changed destinations require explicit reviewed re-wiring; only individually qualified native single-file routes are eligible for the existing missing-only repair workflow.
