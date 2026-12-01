# Harness compatibility

| Harness | Detection | Connected | Mechanism |
|---|---|---|---|
| Codex CLI / app | Executable, `$CODEX_HOME` and verified App Server skills listing | User-level `AGENTS.md` gateway, `UserPromptSubmit` hook, SDK runner, optional App Server tools | Implemented |
| Claude Code | Executable, `~/.claude`, and at least one valid `SKILL.md` package | No | No adapter verified |
| Gemini CLI | Executable, `~/.gemini`, and a valid skill package or extension | No | No adapter verified |
| Antigravity | Executable, configuration, and a valid skill package | No | No adapter verified |
| Melvu | Executable, `~/.melvu`, and at least one valid `SKILL.md` package | No | No adapter verified |
| OpenAI Agents SDK | Not detected by the current executable/config checks | No | Unsupported |
| Custom | `SKILL_MANAGER_CUSTOM_HARNESS` marker | No | Unsupported |

Installed, detected, connected, verified and unsupported are reported as separate states. An executable alone does not imply a connection. Codex instructions and hooks use `$CODEX_HOME` (default `~/.codex`); connection is reversible and preserves existing text and hook groups.

Only Codex has an active adapter. Other harnesses remain read-only inventory entries until their supported integration mechanisms are verified.

The Phase 3 read-only health check found Codex App Server available, but the gateway and prompt hook are not connected. Claude Code, Gemini CLI, and Melvu remain inventory-only; other adapters have not been verified. See [Phase 3](PHASE-3.md) for the live status.
