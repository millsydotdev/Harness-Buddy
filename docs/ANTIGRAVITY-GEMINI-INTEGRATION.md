# Antigravity (`agy`) & Gemini CLI (`gemini`) Native Integration

Skill-Manager integrates natively with both **Antigravity** (`agy` / `antigravity`, `~/.gemini/config/`) and **Gemini CLI** (`gemini`, `~/.gemini/`) while keeping model inference, reasoning, tool execution, and permission enforcement inside the consuming harness.

## Native Capability Map

| Capability | Antigravity (`agy`) Native Target | Gemini CLI (`gemini`) Native Target | Safety & Rollback |
|---|---|---|---|
| **Skills** | `~/.gemini/config/skills/<name>/SKILL.md` & `~/.gemini/config/skills.json` | `~/.agents/skills/<name>/SKILL.md` | Exact SHA-256 trust & integrity check; reversible backup snapshot |
| **Rules** | `~/.gemini/config/rules/<name>.md` | Preview-only: Gemini CLI guidance uses `GEMINI.md` and policy TOML; generic Markdown rules are not merged | Data-only Markdown; Antigravity target only |
| **Workflows / commands** | Legacy native `~/.gemini/config/workflows/<name>.md` workflow (deprecated in favor of skills) | `~/.gemini/commands/<name>.md` | Markdown command format; reversible wiring transaction |
| **Hooks** | `~/.gemini/config/hooks.json` (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`) | `~/.gemini/settings.json` (`BeforeAgent`) | Named-hook merge preserves unrelated hooks; rejects raw secrets |
| **MCP Servers** | `~/.gemini/config/mcp_config.json` (`mcpServers`, Stdio or Streamable HTTP `url`) | `~/.gemini/settings.json` (`mcpServers`) | Preserves unrelated servers; requires `${ENV_VAR}` references; health-verified with rollback |
| **Plugins** | `~/.gemini/config/plugins/<name>/` (`plugin.json`, `hooks.json`, `mcp_config.json`, `rules/`, `skills/`) & `~/.gemini/config/config.json` (`plugins.<name>.enabled`) | `~/.gemini/extensions/<name>/` (`gemini-extension.json`) | Manifest + schema verified; reversible enable/disable & uninstall |
| **Context & Memory** | Runtime MCP `memory_search` + CLI/Admin `memory` (user / project / profile scopes) | Runtime MCP `memory_search` + CLI/Admin `memory` | Opt-in consent, provenance, secret/transcript rejection, retention expiry, disable & delete |
| **Mixed Bundles** | `skill-manager bundle preview\|apply\|status\|rollback --harness antigravity` | `skill-manager bundle preview\|apply\|status\|rollback --harness gemini` | Per-component exact-hash approval, host floor check, atomic rollback on failure |
| **Agents / Subagents** | `disabled-by-policy` (harness owns subagent dispatch) | `disabled-by-policy` (harness owns subagent dispatch) | Explicit policy refusal; never delegates or auto-executes |

## Runtime MCP Tools (Default `skill-manager mcp serve`)

Runtime mode exposes bounded, read-only discovery, integrity-checked loading, receipts, capability inspection, online-pack listing, and opt-in approved memory lookup — so heavy libraries live in the Companion ("we are the overload") instead of bloating every harness's prompt:

- `project_status`, `product_status`, `companion_status`
- `skill_session_start`, `skill_session_status`, `skill_session_close`
- `skill_resolve` (with exact `requiredSkills` support), `skill_search`, `skill_discover`, `dependency_resolve`
- `skill_load_v1`, `skill_load`, `skill_read_resource`
- `capability_resolve`, `capability_load` (on-demand integrity-verified rules, workflows, commands, hooks, MCP definitions, plugins, tools)
- `memory_search` (approved, enabled, non-expired, opt-in scoped memories only)
- `harness_status`, `harness_matrix`, `capability_status`, `bundle_status`, `pack_list`

Write/administrative MCP tools (`memory_propose`, `source_install`, `skill_create`, `skill_review`, `package_diff`, `project_register`, etc.) remain gated behind `skill-manager mcp serve --admin` or explicit local CLI commands.

## Online Packs & Multi-Harness Global/Project Companion Sync

```bash
# Preview and download/install online packs (HTTPS archive, npm:<pkg>@<ver>, Git URL, or local pack)
skill-manager pack preview https://example.com/team-pack-1.0.0.tar.gz --json
skill-manager pack install https://example.com/team-pack-1.0.0.tar.gz --expected-digest <sha256> --json
skill-manager pack list --json

# Manage one shared Companion profile across all installed harnesses (global OR per-project)
skill-manager companion profile set --scope global --harnesses antigravity,gemini,codex,claude,opencode,cursor --add <id> --json
skill-manager companion profile set --scope project --project . --harnesses antigravity,claude,codex --add <id> --json

# Preview & atomically sync native assets across ALL target harnesses (keeping the rest on-demand via MCP)
skill-manager companion sync --scope project --project . --dry-run --json
skill-manager companion sync --apply --plan-id <plan-id> --json
skill-manager companion rollback <transaction-id> --json
skill-manager companion status --project . --json
```

## Token Cost Controls

1. **Progressive Disclosure**: `skill_resolve`, `skill_search`, and `skill_discover` return compact metadata cards and relative `resourcePaths`; full instructions and resources load only on demand and are bounded by the 6,000-token per-call MCP budget with sequential checksum-verified paging.
2. **Single-Invocation Turn Guard (`PreInvocation`)**: `skill-manager hook prompt --harness antigravity` inspects Antigravity's `invocationNum` field and returns `{}` (0 injected tokens) when `invocationNum > 1`, preventing repeated prompt injection during multi-tool turns.
3. **Hard Hook Budget**: Combined skill + approved scoped memory injection in `PreInvocation` is capped at `HOOK_CONTEXT_BUDGET` (2,000 tokens); `SessionStart` stays under ~100 tokens.
4. **Non-Destructive Native Skill Consolidation**: `skill-manager harness consolidate antigravity --dry-run|--apply` identifies duplicate native skills in `~/.gemini/config/skills/` that exactly match runtime-trusted Skill-Manager packages and adds exact `exclude` patterns in `~/.gemini/config/skills.json` (with a reversible backup snapshot via `harness restore antigravity`) so Antigravity stops burning system-prompt tokens on duplicate skill cards without deleting any files.

## Key CLI Commands

```bash
# Preview and connect Antigravity or Gemini CLI natively
skill-manager harness connect antigravity --dry-run --json
skill-manager harness connect antigravity --json
skill-manager harness connect gemini --dry-run --json

# Inspect full declared capability matrix across all harnesses
skill-manager harness matrix --json

# Build a strict-valid native Antigravity plugin bundle (verifiable with `agy plugin validate --strict`)
skill-manager harness build-plugin antigravity --output ./skill-manager-agy-plugin --json

# Preview & apply non-destructive skill consolidation to save system-prompt tokens
skill-manager harness consolidate antigravity --dry-run --json
skill-manager harness consolidate antigravity --apply --json
skill-manager harness restore antigravity --json

# Preview, explicitly approve, apply, and roll back mixed native bundles
skill-manager bundle preview ./my-bundle --harness antigravity --host-version 2.0.0 --json
skill-manager bundle apply --plan-id <plan-id> --approve <comp>=<sha256> --json
skill-manager bundle rollback <transaction-id> --json

# Manage opt-in scoped context and memory
skill-manager memory consent set --scope project --project . --opt-in --harnesses antigravity,gemini --json
skill-manager memory disable <id> --json
skill-manager memory prune --json
```

## LSP, Guardrails, Goals, Checkpoints & Budget

| Area | CLI | Runtime MCP (read-only) |
|---|---|---|
| Language servers | `lsp detect\|list\|register-preset\|register\|approve [--digest]\|remove\|query <file> --op symbols\|hover\|definition\|references\|diagnostics` | `lsp_status`, `lsp_query` |
| `PreToolUse` guardrails + audit | `hook pre-tool --harness antigravity\|claude\|gemini`, `guard policy get\|set --profile strict\|balanced\|fast`, `guard audit` | `audit_recent` |
| Drift watchdog | `companion doctor` | `companion_doctor` |
| Goals / milestones / verification | `goal add\|list\|update\|milestone add\|update\|verify\|gate` | `goal_status` |
| Cross-harness checkpoints | `checkpoint save\|latest\|list` | `checkpoint_latest` |
| Prompt budget | `companion budget [--budget N]` | `prompt_budget` |

- LSP servers are executed only after exact-digest approval; query files must resolve (after symlinks) inside the project root; one-shot with hard timeout and guaranteed child cleanup. Native `lsp` capabilities are wired per harness (Antigravity `lsp_config.json`, Claude `.lsp.json`/`lsp.json`, OpenCode `opencode.json#lsp`, others `lsp.json`) with rollback.
- `PreToolUse` (Antigravity matcher `run_command|write_file|edit_file`) denies catastrophic commands, raw secrets and credential-file writes; `balanced` asks and `strict` denies risky git/SQL commands and out-of-workspace writes. Every non-allow decision is logged, secret-redacted, to `audit.sqlite`.
- The `Stop` hook is unified: task gate + required milestones + SHA-bound verification (stale after a new commit). `continuationActive` always short-circuits to prevent loops.
- Guard hooks install with `guard install [--dry-run]` (also part of `harness connect --all` and `harness connect gemini`); `guard uninstall` removes only Skill-Manager entries. Claude gets `PreToolUse` (`Bash|Write|Edit|MultiEdit|NotebookEdit`), `PostToolUse` todo sync and the unified `Stop` gate in `settings.json`; Gemini gets `BeforeTool` (`run_shell_command|write_file|replace`) and `AfterTool` (`write_todos`). Gemini hooks only support allow/deny, so a would-be "ask" becomes a deny with an explanation.
- `goal run <check> [--timeout s] -- <cmd...>` runs a command you give it (no shell, bounded time and output) and records the real exit status against git HEAD, so a gate such as `ui-visual` or `npm-test` can be satisfied by an actual run. It is CLI-only and not exposed through runtime MCP.
- Limits: Codex, OpenCode, Cursor, Pi, Goose and Melvu get LSP/config wiring but no `PreToolUse` guard, because their hook contracts are not verified here. No UI-specific checker is built in; a UI gate is any command you register (for example a Playwright test) via `goal run`.

## Companion Power-Ups (Phases 1–4)

| Area | CLI | Runtime MCP |
|---|---|---|
| Lazy MCP tool gateway | `proxy list\|register\|approve\|remove\|discover\|call` | `mcp_proxy_discover`, `mcp_proxy_call` |
| Warm LSP pool & workspace symbols | `lsp query --op workspace_symbols --query <text>` | `lsp_query` (warm-pooled inside MCP) |
| Drift reconciler | `companion doctor --plan\|--fix` | `companion_doctor` |
| Sandboxed vetted CLI runner | `tool list\|register\|approve\|remove\|run <name> -- [args]` | `tool_list`, `tool_run` |
| Visual / UI QA gate | `goal ui-check <url> [--check ui-qa]` | `goal_status` |
| Portable blueprints & lockfiles | `blueprint init\|lock\|preview\|apply` | `blueprint_status` |
| Collections, tags & package lint | `collection list\|create\|add\|remove\|search`, `prefer project`, `lint <dir>` | `collection_search` |
| Loopback HTTP MCP & completions | `mcp serve --http [--port 3847]`, `completion bash\|zsh\|fish` | Streamable HTTP (`127.0.0.1` + Bearer token) |
| Local Web Control Center & telemetry | `ui [--port 3850]`, `telemetry` / `companion telemetry` | `companion_telemetry` |
| E2E-encrypted state sync | `state export\|inspect\|import [--apply]` (AES-256-GCM + scrypt, zero trust inheritance) | CLI-only |
| Safe isolated restore & orphan GC | `maintenance restore <backup-id> --to <empty-dir>`, `maintenance prune-stages [--apply]` | CLI-only |

