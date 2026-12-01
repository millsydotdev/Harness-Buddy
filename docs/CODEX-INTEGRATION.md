# Codex integration

## Verified native capabilities

The adapter uses the official [`@openai/codex-sdk`](https://github.com/openai/codex/tree/main/sdk/typescript) for a read-only, non-interactive Codex task. Its public TypeScript interface starts or resumes threads and runs turns; it does not expose skill discovery or skill configuration methods.

The local Codex App Server exposes `skills/list` (with `forceReload`), `skills/config/write`, and a `skills/changed` notification when watched skill files change. The adapter uses `skills/list` to refresh and inspect discovery, and `skills/config/write` to enable or disable a skill by path. A fresh `skills/list` request with `forceReload: true` refreshes metadata.

Codex invokes a skill explicitly with `$skill-name`; it may also select a skill when its description matches a request. Native skill files are installed at `~/.agents/skills/skill-manager`, matching the current Agent Skills user-level discovery path. The gateway asks Codex to search the local index, retrieve one complete package, and read supporting resources only when needed.

## Lifecycle, tools, and limits

The SDK provides thread start/resume and turn execution. Its public TypeScript options do not expose dynamic tools or native `UserInput` skill elements. The installed App Server schema does support `thread/start.dynamicTools`, native skill input, and `item/tool/call`. Skill-Manager now has an opt-in App Server runner with four fixed client-owned tools; it uses read-only sandbox permissions and disables network access.

`skill-manager harness connect codex` adds a reversible block to the supported user-level `~/.codex/AGENTS.md`. It tells ordinary sessions to resolve trusted skills for substantial tasks and skip trivial conversation. The installed Codex build reads user-level instruction files from `~/.codex`; gateway activation still depends on model behavior and is measured separately.

## Smoke tests

The build records whether the SDK completed an authenticated read-only task, whether App Server returned the skill catalog, and ordinary-session gateway activation. See `docs/PHASE-2.md` for the current eval results. The adapter never claims successful access when an SDK or App Server request fails.

Live verification on Codex CLI 0.158.0 found 1,251 native skills and no App Server discovery errors. An SDK read-only run completed. The optional App Server dynamic-tool run completed and called `skill_search` four times; no skills were returned because the registry currently has no runtime-trusted packages. An isolated temporary Codex home also verified the App Server enable/disable/restore operation. The ordinary-session gateway invoked resolution in 2 of 15 substantial prompts and 0 of 5 trivial prompts; this is not reliable automatic activation.

## References

- [Codex TypeScript SDK](https://github.com/openai/codex/tree/main/sdk/typescript)
- [Codex App Server README](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md)
- [Codex build skills documentation](https://learn.chatgpt.com/docs/build-skills)
- [Agent Skills specification](https://agentskills.io/specification)
