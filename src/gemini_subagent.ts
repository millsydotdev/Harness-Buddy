import { parseDocument } from 'yaml';

type GeminiSubagent = {
  name: string;
  description: string;
  kind: 'local';
  tools: string[];
  display_name?: string;
  model?: 'inherit';
  temperature?: number;
  max_turns?: number;
  timeout_mins?: number;
};

const allowedFields = new Set(['name', 'description', 'kind', 'tools', 'display_name', 'model', 'temperature', 'max_turns', 'timeout_mins']);
// These explicitly documented read-only tools are the first supported subset.
// A new executable/network/MCP tool is not implicitly approved by agent wiring.
const allowedTools = new Set(['read_file', 'grep_search', 'list_directory', 'glob']);

export function parseGeminiSubagent(source: string, expectedName: string): { definition: GeminiSubagent; body: string } {
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n([\s\S]*)$/.exec(source);
  if (!match || !match[2]!.trim()) throw new Error('Gemini subagent requires YAML frontmatter and a nonempty system prompt.');
  const doc = parseDocument(match[1]!, { uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length) throw new Error('Invalid Gemini subagent YAML frontmatter.');
  let raw: unknown;
  try { raw = doc.toJS({ maxAliasCount: 0 }); } catch { throw new Error('Gemini subagent aliases are not supported.'); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid Gemini subagent definition.');
  const input = raw as Record<string, unknown>;
  if (Object.keys(input).some(key => !allowedFields.has(key))) throw new Error('Gemini subagent includes an unsupported field (remote endpoints, credentials and inline MCP servers are not approved).');
  if (input.name !== expectedName || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(expectedName)) throw new Error('Gemini subagent name must match the exact capability identity.');
  if (typeof input.description !== 'string' || !input.description.trim() || input.description.length > 1024) throw new Error('Gemini subagent description must be a nonempty string.');
  if (input.kind !== undefined && input.kind !== 'local') throw new Error('Gemini subagent must be local.');
  if (!Array.isArray(input.tools) || input.tools.length > allowedTools.size || !input.tools.every(tool => typeof tool === 'string' && allowedTools.has(tool)) || new Set(input.tools).size !== input.tools.length) throw new Error('Gemini subagent must explicitly declare unique approved read-only tools, without wildcard or inherited access.');
  const definition: GeminiSubagent = { name: expectedName, description: input.description, kind: 'local', tools: [...input.tools] as string[] };
  if (input.display_name !== undefined) {
    if (typeof input.display_name !== 'string' || !input.display_name.trim() || input.display_name.length > 128) throw new Error('Invalid Gemini subagent display name.');
    definition.display_name = input.display_name;
  }
  if (input.model !== undefined) {
    if (input.model !== 'inherit') throw new Error('Gemini subagent must inherit the existing model; provider overrides require separate approval.');
    definition.model = 'inherit';
  }
  if (input.temperature !== undefined) {
    if (typeof input.temperature !== 'number' || !Number.isFinite(input.temperature) || input.temperature < 0 || input.temperature > 2) throw new Error('Invalid Gemini subagent temperature.');
    definition.temperature = input.temperature;
  }
  if (input.max_turns !== undefined) {
    if (typeof input.max_turns !== 'number' || !Number.isSafeInteger(input.max_turns) || input.max_turns < 1 || input.max_turns > 30) throw new Error('Gemini subagent maximum turns must be between 1 and 30.');
    definition.max_turns = input.max_turns;
  }
  if (input.timeout_mins !== undefined) {
    if (typeof input.timeout_mins !== 'number' || !Number.isSafeInteger(input.timeout_mins) || input.timeout_mins < 1 || input.timeout_mins > 10) throw new Error('Gemini subagent timeout must be between 1 and 10 minutes.');
    definition.timeout_mins = input.timeout_mins;
  }
  return { definition, body: match[2]! };
}

export function renderGeminiSubagent(source: string, expectedName: string): string {
  const parsed = parseGeminiSubagent(source, expectedName);
  // A single canonical JSON object is valid YAML, with no custom tags, aliases,
  // implicit scalars or parser-dependent merge keys carried into the host.
  return '---\n' + JSON.stringify(parsed.definition) + '\n---\n' + parsed.body;
}
