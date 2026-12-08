"""Read-only MCP tool-discovery check for the OpenAI Agents SDK client."""

import asyncio
import argparse
import json

from agents.mcp import MCPServerStdio, create_static_tool_filter

ALLOWED_TOOLS = [
    "skill_search",
    "skill_resolve",
    "skill_discover",
    "dependency_resolve",
    "skill_load",
    "skill_load_v1",
    "skill_read_resource",
    "skill_session_start",
    "skill_session_require",
    "skill_session_status",
    "skill_session_close",
    "skill_activity",
    "memory_search",
    "capability_status",
    "capability_resolve",
    "capability_load",
    "lsp_status",
    "lsp_query",
    "mcp_proxy_discover",
    "mcp_proxy_call",
    "tool_list",
    "tool_run",
    "blueprint_status",
    "collection_search",
    "goal_status",
    "checkpoint_latest",
    "audit_recent",
    "companion_doctor",
    "prompt_budget",
    "companion_telemetry",
    "task_list",
    "task_gate_status",
    "context_search",
    "context_handoff",
    "session_replay",
    "workspace_handoff",
    "hybrid_skill_search",
    "harness_status",
    "harness_matrix",
    "bundle_status",
    "companion_status",
    "pack_list",
    "project_status",
    "product_status",
]


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true", required=True, help="connect and list tools without a model call")
    parser.parse_args()

    async with MCPServerStdio(
        name="Skill-Manager",
        params={"command": "skill-manager", "args": ["mcp", "serve"]},
        tool_filter=create_static_tool_filter(allowed_tool_names=ALLOWED_TOOLS),
    ) as server:
        tools = await server.list_tools()
        print(json.dumps({"tools": sorted(tool.name for tool in tools)}))


if __name__ == "__main__":
    asyncio.run(main())
