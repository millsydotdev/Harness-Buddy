"""Example external OpenAI Agents SDK host for Skill-Manager's local MCP server."""

import asyncio
import argparse
import json

from agents import Agent, Runner
from agents.mcp import MCPServerStdio, create_static_tool_filter

ALLOWED_TOOLS = [
    "skill_search",
    "skill_resolve",
    "skill_load_v1",
    "skill_read_resource",
    "skill_session_start",
    "skill_session_status",
    "project_status",
    "project_register",
    "skill_create",
    "skill_review",
    "skill_evaluate",
    "skill_feedback",
]


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true", help="connect and list tools without a model call")
    args = parser.parse_args()

    async with MCPServerStdio(
        name="Skill-Manager",
        params={"command": "skill-manager", "args": ["mcp", "serve"]},
        tool_filter=create_static_tool_filter(allowed_tool_names=ALLOWED_TOOLS),
    ) as server:
        if args.check:
            tools = await server.list_tools()
            print(json.dumps({"tools": sorted(tool.name for tool in tools)}))
            return
        agent = Agent(
            name="Skill-Manager user harness",
            instructions=(
                "Use Skill-Manager MCP tools to find and load trusted skills. At task start, "
                "check project_status and call skill_session_start. Pass its sessionId to "
                "each skill_load_v1 and skill_read_resource call. Fetch every page in order "
                "through complete=true, then call skill_session_status before answering. "
                "A complete receipt proves transfer coverage only, not comprehension. "
                "When asked to create a skill, write it with skill_create, then review and "
                "evaluate the draft. A created draft is untrusted: never claim it is trusted "
                "or load it as instructions. Call skill_feedback only when the user explicitly "
                "gives a pass/fail outcome for a case."
            ),
            mcp_servers=[server],
        )
        result = await Runner.run(agent, "Find a trusted skill for reviewing TypeScript APIs.")
        print(result.final_output)


if __name__ == "__main__":
    asyncio.run(main())
