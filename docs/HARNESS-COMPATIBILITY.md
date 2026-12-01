# Harness compatibility

| Harness | Detection | Connected | Mechanism |
|---|---|---|---|
| Codex CLI / app | Executable, user config and verified App Server skills listing | User-level managed `AGENTS.md` gateway; SDK runner; optional App Server tools | Implemented |
| Claude Code | Executable, `~/.claude`, and at least one valid `SKILL.md` package | No | No adapter verified |
| Gemini CLI | Executable, `~/.gemini`, and a valid skill package or extension | No | No adapter verified |
| Antigravity | Executable, configuration, and a valid skill package | No | No adapter verified |
| Melvu | Executable, `~/.melvu`, and at least one valid `SKILL.md` package | No | No adapter verified |
| OpenAI Agents SDK | Not detected by the current executable/config checks | No | Unsupported |
| Custom | `SKILL_MANAGER_CUSTOM_HARNESS` marker | No | Unsupported |

Installed, detected, connected, verified and unsupported are reported as separate states. An executable alone does not imply a connection. Codex user instructions use supported `~/.codex/AGENTS.md` discovery; connection is reversible and does not replace existing text.

Only Codex has an active adapter. Other harnesses remain read-only inventory entries until their supported integration mechanisms are verified.

Current detection on the development machine: Codex, Claude Code, Gemini CLI, and Melvu were detected. Antigravity was installed but not detected because no valid skill package was found in its checked skill directory. OpenAI Agents SDK and custom harness adapters remain unsupported.
