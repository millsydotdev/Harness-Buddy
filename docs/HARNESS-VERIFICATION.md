# Harness verification

Keep route availability and actual skill delivery as separate checks. `harness list` reports installed, detected, connected, and live-verified independently; a native skill directory or a successful MCP handshake does not prove that an agent used a skill in a session.

## Automated local checks

Run `npm test`. The suite checks MCP tool behavior and verifies native skill copy and rollback for Codex, Claude Code, Gemini CLI, OpenCode, Antigravity, Pi, Goose, and Cursor in temporary directories. These checks do not start the harness applications.

Run `harness-buddy harness list --json` to inspect the current machine. `connected: true` means a native skill route or managed Codex gateway was found. `mcpConfigured: true` means a Harness Buddy server entry exists in one of the inspected client config files; it does not establish that the server starts or that the harness used it. `false` applies only to those inspected files, and system-wide configs may exist outside the inspected set. The inspected clients and paths are listed in [the harness plan](PHASE6-HARNESSES.md). `connected: null` means a route has not been confirmed. `verified: true` is reserved for an observed session that loaded a trusted skill.

The opt-in [native host qualification operator](NATIVE-HOST-QUALIFICATION.md) adds real no-model discovery or schema checks for explicitly pinned hosts. It never writes live delivery records. It is not automatically run by the local or hosted package suite.

For Codex, run `harness-buddy codex doctor --json` to check SDK/App Server availability and native skill-list errors. This checks the App Server protocol and discovery response, not model-driven skill selection.

## Live acceptance procedure

Use a disposable, harmless, explicitly runtime-trusted test skill with a unique name and a short instruction that returns a unique marker. Record its package ID and SHA-256.

For each harness:

1. Record the harness and version, and whether the route uses native skills or MCP.
2. For native routes, run `migrate out <harness> <skill-id> --dry-run`, then `--apply`. Confirm the exact skill appears in that harness's native skill list.
3. For MCP routes, confirm the client lists Skill-Manager tools. Use `skill_search`, then load the exact trusted test skill ID with `skill_load_v1`.
4. Start a normal harness session and request the task the test skill covers. Confirm the unique marker appears as evidence that the skill instructions were loaded and followed.
5. If the skill declares a supporting resource, verify allowed reads work and denied resources remain inaccessible.
6. Restore the native export with its transaction ID, or disconnect the test MCP entry through its normal reversible configuration flow. Confirm the test skill is no longer available through that route.

After steps 1–4 succeed, record the operator-observed result so `harness list` can distinguish it from route detection:

```sh
harness-buddy harness record-verification codex \
  --route native-skills --version 0.158.0 \
  --skill-id live-verification-probe--ef0f1d70ebc4b7ba \
  --sha256 ef0f1d70ebc4b7ba531b804b8906c4db9e3406ec2f19ed777a9cf6f0a3ec98de \
  --observed
```

`--observed` is an operator attestation after the marker appeared; Skill-Manager does not inspect harness transcripts. The private `harness-verifications.json` stores only route, version, skill ID/hash, time, and whether resource permissions were checked. `harness list` reports the record as active only while that route is still configured. Add `--permissions-verified` only after separately confirming allowed and denied resource reads.

Do not record prompts, transcripts, credentials, or unrelated user content. Mark a harness `live-verified` only after steps 1–4 succeed; record resource permission verification separately. If the harness does not expose enough evidence to confirm loading, leave it unverified.

## Result record

Keep a concise record per harness: date, harness version, route, test skill ID and hash, discovery result, observed delivery result, permission result, and restore result. Keep machine-specific paths and configuration in the private local registry, not this document or the portable repository.

## Session checks — 3 December 2026

| Harness | Version | Route and result | Permission / restore |
|---|---|---|---|
| Codex CLI | 0.158.0 | Project-native Agent Skill; `live-verification-probe--ef0f1d70ebc4b7ba`, SHA-256 `ef0f1d70ebc4b7ba531b804b8906c4db9e3406ec2f19ed777a9cf6f0a3ec98de`; trusted in a disposable Skill-Manager library, then its unique marker was observed in a read-only ephemeral session. `harness list` reports `live-verified`. | Resource permissions not exercised; the temporary library and skill files were removed after the check. |
| Claude Code | 2.1.311 | Not delivery-verified. Read-only `claude mcp list` connected to Skill-Manager. Isolated Ollama-backed sessions did not call `skill_load_v1`; the local model requested unrelated memory tools and the restricted session denied them. Hosted authentication remains unavailable. | No skill delivery or resource permission result. Temporary config only. |
| Gemini CLI | 0.62.0 | Not delivery-verified; no authentication method is configured. `gemini skills list` discovers the guide from `~/.agents/skills` and reports a differing same-name `~/.gemini/skills` guide as shadowed; the existing file was restored and preserved. `gemini mcp list` suppresses servers while this workspace is untrusted. | No workspace trust change or model request. |
| OpenCode | 1.18.35 | A local Qwen session loaded the trusted guide and used `skill_resolve`; the exact guide ID was returned by the live MCP result. A temporary V1 project config was required because this installed build rejects V2 `providers` config. Persistent config was untouched. | A declared text resource on trusted `security-review--0c412dfe9cff1b15` was read; an undeclared resource path was denied. Other configured VGPU and VibeUE servers remain failed. |
| Pi | 1.0.1 | In a temporary `PI_CODING_AGENT_DIR`, Pi connected to Skill-Manager, loaded the trusted guide, and ran the resolver workflow. Tool results included the exact guide ID. | A declared text resource on trusted `security-review--0c412dfe9cff1b15` was read; an undeclared resource path was denied. Persistent Pi config was untouched. |
| Goose | 1.53.0 | A local Qwen session loaded the trusted guide and returned the shared CLI path from its instructions. `goose skills list` also discovers the guide from the shared `.agents/skills` root. | A declared text resource on trusted `security-review--0c412dfe9cff1b15` was read; an undeclared resource path was denied. No persistent Goose profile or provider config was changed. |
| Cursor agent | 3.27.22 | Not verified; the `cursor-agent` launcher is absent. Its help command attempted to install it, so that command was stopped. | Not run. |
| Aider | 0.86.2 | No native Agent Skills or documented MCP route is available to verify. | Not applicable. |
| Antigravity | — | No CLI session route was available in this environment. | Not run. |


External MCP SDK example only: a separate historical OpenAI Agents SDK 0.26.2 / MCP 2.3.0 stdio probe discovered the then-current eight allowlisted tools. It was not a model session or a native Harness Buddy adapter, and does not qualify current tools or host support.
The Codex session also reported existing MCP startup failures from unrelated user configuration; native skill delivery still succeeded. Persistent harness configuration, authentication, and credentials were left unchanged. OpenCode and Pi used disposable local configs; Goose used `--no-profile` and `--no-session`. No hosted model was used.

## Stable-package MCP permission probe — 3 December 2026

An isolated probe against the installed 0.1.0 package used a temporary data home and disposable skill over the actual stdio MCP server. It confirmed that an untrusted skill cannot load, a trusted skill can load, supporting-resource reads are denied by default, an explicitly permitted declared text resource can be read, and executable or undeclared traversal paths remain denied. The temporary package and data home were removed afterward. This validates the server-side permission contract; it does not replace per-client live-session checks or change the Codex `permissionsVerified` record.

Two installed-package flow checks also passed in disposable data homes: (1) `skill_create` authored instructions and a reference resource, kept the draft untrusted, then loaded it only after local trust and resource-permission approval; (2) a locally approved source was searched through MCP and one exact candidate was imported, still untrusted. Temporary data was removed after each run. Neither check made a model request.

## Local-model MCP sessions — 3 December 2026

Goose 1.53.0, OpenCode 1.18.35, and Pi 1.0.1 each completed isolated Ollama-backed sessions through the Skill-Manager stdio MCP server. Tool results confirmed loading the trusted guide `skill-manager-personal--22fdc8bd7742828d` and resolving that exact ID. For each client, an undeclared resource path on the guide was denied, while a declared text resource on the separate trusted package `security-review--0c412dfe9cff1b15` was returned. This checks the allowed and denied resource behavior through each client's live MCP route; it does not claim the guide itself has an allowed supporting resource. OpenCode used a temporary V1 config compatible with the installed 1.18.35 build. Pi used an isolated `PI_CODING_AGENT_DIR`; Goose used `--no-profile` and `--no-session`. Persistent client configuration and credentials were untouched; no hosted model was used. The three private verification records are bound to the guide's current package hash.

Claude Code 2.1.311 also connected to the local Ollama endpoint under an isolated config, but the local model did not call `skill_load_v1`. Two runs requested unrelated `memory_search` or `memory_propose` calls, which the restricted session denied; this does not verify skill delivery. The CLI warned that the local model ID was unrecognized and assumed a 200k context window; Claude Code's [model documentation](https://code.claude.com/docs/en/model-config#fix-a-mistyped-model-name) says deliberate custom IDs are still sent to the configured provider, and [Ollama documents Claude Code support](https://registry.ollama.com/blog/claude), but the tool-call acceptance check did not succeed. No Claude user config or credentials were changed.

Read-only client checks confirmed that Claude Code and OpenCode report Skill-Manager connected. Pi connected to Skill-Manager and listed all 13 tools; its command exits nonzero because separate configured servers fail. Gemini reports the Skill-Manager server disabled while this workspace is untrusted, and reports the existing Gemini-specific skill copy as shadowed by the shared copy. Gemini has no configured authentication method. No native host windows were available to restart and inspect for refreshed routes.
