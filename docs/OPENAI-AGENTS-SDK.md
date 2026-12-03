# OpenAI Agents SDK adapter

The Python Agents SDK can run Skill-Manager as a local stdio MCP server. The host owns the agent and model call; Skill-Manager supplies bounded, trusted skill search and loading, plus tools for the host agent to create, review, and evaluate untrusted drafts. No chat UI or model runtime is added to this package.

Install the SDK and install Skill-Manager as described in the [setup guide](../README.md#start). Set `OPENAI_API_KEY` in the host environment, then run the example from a shell where the `skill-manager` command is on `PATH`:

```sh
python -m pip install openai-agents
python examples/openai-agents-sdk/skill_manager_agent.py --check
python examples/openai-agents-sdk/skill_manager_agent.py
```

`--check` connects over stdio and lists the allowlisted MCP tools without making a model call. The normal run is a minimal host application. It exposes only the trusted skill lookup/load tools and the user-directed draft creation, static review, and resolver evaluation tools. It does not expose source installation or memory mutation. Drafts created by the harness remain runtime-untrusted and require the normal local review and exact-hash approval flow before they can be loaded as trusted instructions.

The integration uses the SDK's `MCPServerStdio` client and a static tool allowlist. It includes `skill_feedback`, which the host should call only after the user explicitly supplies a pass/fail outcome. Feedback stores the case ID, outcome, harness, and aggregate phrase-check counts locally; answer text and criteria are discarded. See the [official MCP integration guide](https://openai.github.io/openai-agents-python/mcp/) for transport, filtering, approval, and lifecycle details. The SDK is intentionally not a dependency of the Skill-Manager package.

The `--check` path was verified with OpenAI Agents SDK 0.26.2 and MCP Python 2.3.0 in a temporary environment; it discovered all eight allowlisted tools. No live model session was run.
