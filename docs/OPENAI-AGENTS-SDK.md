# OpenAI Agents SDK examples

These optional Python examples are external OpenAI Agents SDK clients of Harness Buddy's local MCP server. The SDK host owns agent reasoning and model calls; Harness Buddy remains local package/trust/retrieval infrastructure and does not start an AI runtime. Use the protocol check when only tool discovery is needed, or the separately named agent example to exercise an externally hosted task.

Install the SDK and Harness Buddy as described in the [setup guide](../README.md#start), then run from a shell where `harness-buddy` is on `PATH`:

```sh
python -m pip install openai-agents
python examples/openai-agents-sdk/harness_buddy_mcp_check.py --check
# Optional external model-host example:
python examples/openai-agents-sdk/harness_buddy_agent.py
```

The `harness_buddy_mcp_check.py` script connects over stdio, applies a static tool allowlist, and prints the discovered tool names. It never makes a model call. `harness_buddy_agent.py` is an example host-side Agent/Runner invocation and does make a model call when run; it is not used by Harness Buddy's CLI, MCP server, or core package. Skill reads require a receipt session; the connected harness must pass the returned session ID to every read, fetch all pages, and check transfer coverage. Project registration remains dry-run unless a host explicitly passes `apply: true`. Drafts remain runtime-untrusted until locally reviewed and approved by exact hash.

Both examples use the SDK's `MCPServerStdio` client and a static tool allowlist. See the [official MCP integration guide](https://openai.github.io/openai-agents-python/mcp/) for transport, filtering, approval, and lifecycle details. The SDK is intentionally not a dependency of the Harness Buddy package.

The static allowlist contains only the 14 runtime tools available from the default `mcp serve` profile, including exact receipt-requirement registration. Administrative draft, memory, source, evaluation, feedback, and project-registration tools require `mcp serve --admin` and are intentionally excluded. No model session is started by the check example.
