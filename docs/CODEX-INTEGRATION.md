# Codex integration

## Verified native capabilities

The adapter uses the official [`@openai/codex-sdk`](https://github.com/openai/codex/tree/main/sdk/typescript) for a read-only, non-interactive Codex task. Its public TypeScript interface starts or resumes threads and runs turns; it does not expose skill discovery or skill configuration methods.

The local Codex App Server exposes `skills/list` (with `forceReload`), `skills/config/write`, and a `skills/changed` notification when watched skill files change. The adapter uses `skills/list` to refresh and inspect discovery, and `skills/config/write` to enable or disable a skill by path. A fresh `skills/list` request with `forceReload: true` refreshes metadata.

Codex invokes a skill explicitly with `$skill-name`; it may also select a skill when its description matches a request. Native skill files are installed at `~/.agents/skills/skill-manager`, matching the current Agent Skills user-level discovery path. The gateway asks Codex to search the local index, retrieve one complete package, and read supporting resources only when needed.

## Lifecycle, tools, and limits

The SDK provides thread start/resume and turn execution. The App Server provides thread lifecycle RPCs and skill RPCs separately. Its experimental `thread/start.dynamicTools` field can register client-owned tools for a thread; Codex calls the client through `item/tool/call`, and the client returns content items. Dynamic tool names and namespaces must follow Responses API naming constraints and avoid Codex's reserved names. This interface is not exposed as a direct helper by the TypeScript SDK, and this phase does not wire it into the adapter or register one tool per skill.

Implicit selection is supported by Codex's skill description matching, but it is not guaranteed in every normal session: the host may omit skills when the catalog exceeds its context budget. Explicit `$skill-manager` invocation is the reliable route when the gateway must run.

## Smoke tests

The build records whether the Codex SDK completed an authenticated read-only task and whether the App Server returned the skill catalog. Test results and the actual imported-skill retrieval demonstration are recorded in `docs/PROGRESS.md` after verification. The adapter never claims successful access when the SDK or App Server request fails.

## References

- [Codex TypeScript SDK](https://github.com/openai/codex/tree/main/sdk/typescript)
- [Codex App Server README](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md)
- [Codex build skills documentation](https://learn.chatgpt.com/docs/build-skills)
- [Agent Skills specification](https://agentskills.io/specification)
