# Capability catalog

Registry v3 preserves the existing skill records and adds hash-bound records for tools, MCP definitions, prompt commands, shell commands, plugins, and hooks. Agent and subagent records remain readable for compatibility, but new agent/subagent imports and all their wiring are disabled. Registry v1 and v2 files migrate on read; old skill trust and sync hashes are retained unchanged. Package files and provenance stay in the private data home.

## CLI

```sh
skill-manager capability list
skill-manager capability search "code review"
skill-manager capability import tool ./lookup --name lookup --description "Look up approved local records"
skill-manager capability trust tool--lookup--<hash>
skill-manager capability approve-activation tool--lookup--<hash>
skill-manager capability approve-sync tool--lookup--<hash>
skill-manager capability wire tool--lookup--<hash> opencode
skill-manager migrate out codex <skill-id> --dry-run
skill-manager migrate out codex <skill-id> --apply
skill-manager migrate restore <transaction-id>
skill-manager capability restore <transaction-id>
skill-manager plugin discover claude
skill-manager plugin marketplace list
skill-manager plugin list
skill-manager plugin review <plugin-id>
skill-manager plugin install <plugin-id> gemini
skill-manager plugin enable <plugin-id> gemini
skill-manager plugin disable <plugin-id> claude
skill-manager plugin rollback <transaction-id>
```

Imports reject credential-like paths and common literal secrets. New records start untrusted. Native wiring requires exact-hash runtime trust plus a separate activation approval; existing Agent Skills use their runtime trust and executable-resource policy. Wiring creates a private rollback snapshot. Restore refuses if a wired file changed after activation.

## Native support

Codex, Claude Code, Gemini CLI, OpenCode, Antigravity, Melvu, Pi, and Cursor support reversible Agent Skill directory wiring. Codex, Claude Code, Gemini CLI, and OpenCode report support by capability type. Prompt command formats are checked per harness. Codex, Claude, and Gemini hook JSON configs and Claude/Gemini/OpenCode MCP JSON configs are merged with existing settings and can be rolled back. Goose's stdio MCP extension is merged into `~/.config/goose/config.yaml` while retaining comments and unrelated extensions. OpenCode MCP and plugin state edits require strict global JSON; existing JSONC config is left untouched. Claude plugins with `.claude-plugin/plugin.json`, Gemini extensions with `gemini-extension.json`, and OpenCode local plugins can be wired into native discovery locations. Claude and Gemini enable/disable actions use their native CLIs; OpenCode toggles append the plugin ID or `-plugin-id` to the global config and return a rollback transaction. Custom tools and shell-command Markdown definitions are supported for OpenCode; shell blocks run only when OpenCode evaluates the approved command. Agent/subagent support reports unsupported; Codex MCP, non-native plugin formats, OpenCode hooks, and tools/commands for other harnesses report partial support. The existing `harness connect|disconnect codex` commands continue to manage Skill-Manager's own Codex gateway and prompt hook.

Capabilities can be approved for private sync separately from runtime trust with `capability approve-sync <id>`. The portable manifest includes only package metadata and hashes; local provenance and machine paths remain private. `plugin discover claude` reads marketplace-available listings from Claude Code, while `plugin marketplace list` lists configured Claude marketplaces. Adding, removing, or publishing marketplaces is outside this manager flow. Plugin removal uses the wiring rollback transaction.

## Harness-authored skill packages

The MCP server exposes `project_status` and dry-run-first `project_register` for current-project guidance, plus `skill_session_start`, `skill_session_require`, `skill_session_status`, and `skill_session_close` for in-memory retrieval receipts. `skill_session_require` accepts exact package roots and registers only a complete server-resolved dependency closure; it does not grant trust or permission. All instruction and resource reads require an active receipt session ID and recheck current authorization. Receipts track checksummed character coverage and never store content. The Codex dynamic-tool route uses the same session behavior. `skill_create` accepts `name`, `description`, `instructions`, and an optional `resources` object that maps safe relative paths to UTF-8 text. It creates the complete package in the personal library and returns its ID and hash without its local path. Resource paths cannot be absolute, traverse outside the package, overwrite `SKILL.md`, or target `.git`/`node_modules`; packages allow at most 32 resource files, 50 KB per file, and 100 KB total. Imported drafts remain runtime-untrusted and require local exact-hash approval.

## Local memory

Memories are stored separately in `memory.sqlite` under the private data home and are never included in portable sync. The MCP server accepts concise user- or project-scoped proposals, which remain pending until approved from the CLI. Search returns approved entries only. Project scope is isolated by a hash of the canonical project directory; the raw directory path is not stored in memory records. Raw prompts are not an input field; callers should submit short summaries, never transcripts or credentials.

```sh
skill-manager memory proposals
skill-manager memory approve <proposal-id>
skill-manager memory reject <proposal-id>
skill-manager memory list --scope project --project .
skill-manager memory search "format preference" --scope project --project .
skill-manager memory delete <memory-id>
```

Wiring only copies approved files into harness discovery locations. `init` and `harness connect --all` preserve existing Claude/Gemini prompt hooks while adding Skill-Manager's bounded local context hook; `init --dry-run` previews these changes. Skill-Manager does not execute imported scripts or launch MCP servers. The harness controls their later execution. Do not treat a catalog entry as safe merely because it was imported or statically inspected.
## Phase 6B runtime surface

`mcp serve` runs the runtime allowlist by default. `mcp serve --admin` explicitly exposes administrative tools. Receipt sessions cap concurrent live sessions, age, reads, and calls; status returns pages of at most 20 reads and can report no reads, partial, complete, closed, or expired state. Local scan/import reports are private by default and can be disabled with `--no-report` or redirected with `--report-output <directory>`. See [Resource Limits](RESOURCE-LIMITS.md) for package ceilings and [Phase 6B](PHASE-6B.md) for gaps.
