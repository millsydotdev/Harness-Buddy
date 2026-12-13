# Codex integration

## Ordinary Codex sessions

`harness-buddy harness connect codex` adds a concise managed block to `$CODEX_HOME/AGENTS.md` and a `UserPromptSubmit` command hook to `$CODEX_HOME/hooks.json` (default `$HOME/.codex`). The supported hook passes the prompt to `harness-buddy hook prompt`. For substantial prompts, the hook resolves only hash-verified, runtime-trusted packages and returns their instructions as `additionalContext`; for trivial prompts or no match it returns nothing. Hook commands are native Codex integration, not an unsupported shell workaround. The legacy `skill-manager` command and MCP configuration key remain supported.

Codex requires the user to review and trust a newly installed or changed hook before it runs in normal sessions. The hook command must also be discoverable on the user's PATH. `CODEX_HOME` overrides are honored. This change was tested using a temporary Codex home; the real user's gateway and hook are not installed.

## SDK and App Server

`harness-buddy codex run` and `resume` use the official TypeScript SDK. Read-only is the default with `approvalPolicy: never`; `--sandbox workspace-write` enables workspace editing with `approvalPolicy: on-request`. Dynamic App Server turns remain read-only and network-disabled. These explicitly Codex-specific commands do not provide a dependency for shared CLI operations.

The installed App Server exposes `skills/list`, `skills/config/write`, native skill input and dynamic client tools. A synthetic trusted skill was discovered through `skills/list` at the native user skill path and used in a successful `turn/start` with a native skill input. The SDK-managed run path instead resolves trusted skills before the turn and includes only those instructions and resource directories.

## Verification and limits

The Phase 3 isolated replay verified hook selection in 15/15 substantial tasks and no selection for five trivial tasks. Both ordinary hook sessions and SDK sessions used eight synthetic trusted skills because the real personal library has no runtime approvals. See [the benchmark](ACTIVATION-BENCHMARK.md).

The real machine currently has 1,249 enabled native skills, and the Skill-Manager gateway is not installed. The reduced-catalogue result therefore measures the isolated configuration; it does not prove the real machine has stopped native skill-catalogue overflow. Enabling the real hook or disabling native skills requires review of the private owner approval report and a fresh dry run.

## References

- [Codex hooks](https://learn.chatgpt.com/docs/hooks)
- [Codex prompting guide](https://developers.openai.com/cookbook/examples/gpt-5/codex_prompting_guide)
- [Codex TypeScript SDK](https://github.com/openai/codex/tree/main/sdk/typescript)
- [Codex App Server README](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md)
- [Agent Skills specification](https://agentskills.io/specification)
