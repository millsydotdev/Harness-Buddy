type JsonObject = Record<string, unknown>;
const asObject = (value: unknown): JsonObject | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;

function stripTomlComment(line: string): string {
  let quote = '', escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\' && quote === '"') escaped = true;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') return line.slice(0, i);
  }
  return line;
}

/** Deliberately bounded MCP-table reader. Unrelated tables are never parsed. Accepted
 * values are TOML basic/literal strings, booleans, arrays, and inline maps of these.
 * Unsupported MCP syntax is refused rather than silently interpreted. */
export function parseCodexMcpTables(source: string): JsonObject {
  const servers: JsonObject = Object.create(null);
  const explicitTables = new Set<string>();
  let target: JsonObject | undefined;
  let pending = '';
  let pendingKey = '';
  const parseValue = (raw: string): unknown => {
    let p = 0;
    const ws = () => { while (/\s/.test(raw[p] ?? '') && p < raw.length) p++; };
    const stringValue = () => {
      const quote = raw[p++];
      if (quote !== '"' && quote !== "'") throw new Error('Unsupported MCP string.');
      const start = p - 1;
      while (p < raw.length) {
        const ch = raw[p++]!;
        if (quote === '"' && ch === '\\') { p++; continue; }
        if (ch === quote) return quote === '"' ? JSON.parse(raw.slice(start, p)) as string : raw.slice(start + 1, p - 1);
      }
      throw new Error('Incomplete MCP string.');
    };
    const value = (depth = 0): unknown => {
      if (depth > 8) throw new Error('MCP config too deeply nested.');
      ws();
      if (raw[p] === '"' || raw[p] === "'") return stringValue();
      if (raw[p] === '[' || raw[p] === '{') {
        const array = raw[p++] === '[';
        const end = array ? ']' : '}';
        const list: unknown[] = [];
        const map: JsonObject = Object.create(null);
        ws();
        while (p < raw.length && raw[p] !== end) {
          if (array) list.push(value(depth + 1));
          else {
            const quoted = raw[p] === '"' || raw[p] === "'";
            const key = quoted ? stringValue() : /^[A-Za-z0-9_-]+/.exec(raw.slice(p))?.[0];
            if (!key) throw new Error('Invalid MCP inline map key.');
            if (!quoted) p += key.length;
            ws();
            if (raw[p++] !== '=' || Object.hasOwn(map, key)) throw new Error('Invalid MCP inline map.');
            map[key] = value(depth + 1);
          }
          ws();
          if (raw[p] === end) break;
          if (raw[p++] !== ',') throw new Error('Incomplete MCP sequence.');
          ws();
        }
        if (raw[p++] !== end) throw new Error('Incomplete MCP sequence.');
        return array ? list : map;
      }
      const token = /^(?:true|false|[0-9]+(?:\.[0-9]+)?)/.exec(raw.slice(p))?.[0];
      if (!token) throw new Error('Unsupported MCP value.');
      p += token.length;
      return token === 'true' ? true : token === 'false' ? false : Number(token);
    };
    const parsed = value();
    ws();
    if (p !== raw.length) throw new Error('Unsupported trailing MCP syntax.');
    return parsed;
  };
  const flush = () => {
    if (!target || !pendingKey) return;
    const parsed = parseValue(pending);
    if (Object.hasOwn(target, pendingKey)) throw new Error('Duplicate MCP key.');
    target[pendingKey] = parsed;
    pending = pendingKey = '';
  };
  for (const raw of source.split(/\r?\n/)) {
    const line = stripTomlComment(raw).trim();
    if (!line) continue;
    if (pendingKey) {
      pending += '\n' + line;
      try { flush(); } catch { /* A multiline sequence can continue, final failure is refused. */ }
      continue;
    }
    const header = /^\[\s*mcp_servers\s*\.\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*(?:\.\s*([A-Za-z0-9_-]+))?\s*\]$/.exec(line);
    if (header) {
      const name = (header[1] ?? header[2] ?? header[3])!;
      const tableId = JSON.stringify([name, header[4] ?? '']);
      if (explicitTables.has(tableId)) throw new Error('Duplicate MCP table.');
      explicitTables.add(tableId);
      const server = asObject(servers[name]) ?? Object.create(null) as JsonObject;
      servers[name] = server;
      const sub = header[4];
      if (sub) {
        if (!['env', 'headers', 'http_headers', 'env_http_headers', 'oauth'].includes(sub)) { target = undefined; continue; }
        if (Object.hasOwn(server, sub)) throw new Error('Duplicate MCP table.');
        server[sub] = Object.create(null);
        target = asObject(server[sub]);
      } else target = server;
      continue;
    }
    if (line.startsWith('[')) {
      if (/^\[\s*mcp_servers\s*\./.test(line)) throw new Error('Unsupported MCP table.');
      target = undefined;
      continue;
    }
    if (!target) continue;
    const assignment = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*=\s*(.+)$/.exec(line);
    if (!assignment) throw new Error('Unsupported MCP assignment.');
    pendingKey = (assignment[1] ?? assignment[2] ?? assignment[3])!;
    pending = assignment[4]!;
    try { flush(); } catch {
      if (!pending.startsWith('[') && !pending.startsWith('{')) throw new Error('Unsupported MCP value.');
    }
  }
  if (pendingKey) throw new Error('Incomplete MCP value.');
  return servers;
}
