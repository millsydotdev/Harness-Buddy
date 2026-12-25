import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCodexMcpTables } from './mcp_config_parse.js';

test('read exact Codex MCP tables, comments, multiline argv and quoted names', () => {
  const rows = parseCodexMcpTables(`
[projects."/ignored"]
trust_level = "trusted"
[mcp_servers.python]
command = "uvx"
args = [
  'mcp-server', # comment
  "literal#fragment",
]
enabled = false
env = { TOKEN = "${'{env:TOKEN}'}", "OTHER" = 'test' }
[mcp_servers.python.env_http_headers]
Authorization = "MCP_AUTH"
[mcp_servers."managed.remote"]
url = "https://example.com/mcp"
bearer_token_env_var = "REMOTE_AUTH"
[mcp_servers."managed.remote".http_headers]
"Accept" = "application/json"
`);
  assert.deepEqual(Object.keys(rows), ['python','managed.remote']);
  assert.deepEqual((rows.python as { args: string[] }).args, ['mcp-server','literal#fragment']);
  assert.equal((rows.python as { enabled: boolean }).enabled, false);
  assert.equal((rows.python as { env: Record<string,string> }).env.TOKEN, '{env:TOKEN}');
  assert.equal((rows.python as { env_http_headers: Record<string,string> }).env_http_headers.Authorization, 'MCP_AUTH');
  assert.equal((rows['managed.remote'] as { bearer_token_env_var: string }).bearer_token_env_var, 'REMOTE_AUTH');
  assert.equal((rows['managed.remote'] as { http_headers: Record<string,string> }).http_headers.Accept, 'application/json');
});
test('ambiguous or malformed MCP configuration is refused', () => {
  for (const source of [
    '[mcp_servers.a]\ncommand = "python"\ncommand = "uvx"',
    '[mcp_servers.a]\ncommand = "python"\n[mcp_servers.a]\nargs = ["x"]',
    '[mcp_servers.a]\nargs = ["unfinished"',
    '[mcp_servers.a]\nenabled = banana',
    '[mcp_servers.a]\nenv = { A = "x", A = "y" }'
  ]) assert.throws(() => parseCodexMcpTables(source));
});
