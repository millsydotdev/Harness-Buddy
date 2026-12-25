/** Claude native saved workflow metadata subset. The body is retained exactly,
 * never imported, evaluated, transpiled or certified safe by Harness Buddy.
 * Execution remains under Claude's own workflow permission and model gates. */
type WorkflowMeta = { name: string; description: string };
const namePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const maxText = 128 * 1024;
const invalidText = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
function fail(): never {
  throw new Error('Invalid or unsupported Claude workflow: expected first-statement literal meta with name and description.');
}

export function parseClaudeWorkflow(source: string, expectedName?: string): WorkflowMeta {
  if (Buffer.byteLength(source,'utf8') > maxText || invalidText.test(source) || source.includes('\uFEFF')) fail();
  let at = 0;
  const skip = () => {
    while (at < source.length) {
      if (/[\t\r\n\u2028\u2029 ]/u.test(source[at]!)) { at++; continue; }
      if (source.startsWith('//',at)) {
        const end = source.slice(at+2).search(/[\r\n\u2028\u2029]/u);
        at = end < 0 ? source.length : at+2+end+1;
        continue;
      }
      if (source.startsWith('/*',at)) {
        const end = source.indexOf('*/',at+2);
        if (end < 0) fail();
        at = end+2; continue;
      }
      break;
    }
  };
  const require = (literal: string) => {
    skip();
    if (!source.startsWith(literal,at)) fail();
    at += literal.length;
  };
  const word = (literal: string) => {
    require(literal);
    if (/[A-Za-z0-9_$]/.test(source[at] ?? '')) fail();
  };
  const stringValue = (): string => {
    skip();
    const quote = source[at++];
    if (quote !== '"' && quote !== "'") fail();
    let value = '';
    while (at < source.length) {
      const character = source[at++]!;
      if (character === quote) return value;
      if (/[\r\n\u2028\u2029]/u.test(character)) fail();
      if (character !== '\\') { value += character; continue; }
      const escaped = source[at++];
      // Deliberately only accept simple literal escapes, no dynamic/surrogate
      // encodings. Common native scripts need ordinary metadata strings.
      if (escaped === '\\' || escaped === quote || escaped === '"' || escaped === "'") value += escaped;
      else fail();
    }
    return fail();
  };
  skip(); word('export'); word('const'); word('meta'); require('='); require('{');
  let name: string | undefined, description: string | undefined;
  while (true) {
    skip();
    if (source[at] === '}') { at++; break; }
    let field: string;
    if (source[at] === '"' || source[at] === "'") field = stringValue();
    else {
      const match = /^(name|description)(?![A-Za-z0-9_$])/.exec(source.slice(at));
      if (!match) fail();
      field = match[1]!; at += field.length;
    }
    require(':');
    const value = stringValue();
    if (field === 'name' && name === undefined) name = value;
    else if (field === 'description' && description === undefined) description = value;
    else fail();
    skip();
    if (source[at] === '}') { at++; break; }
    require(',');
  }
  if (!name || !namePattern.test(name) || name.length > 64 || expectedName !== undefined && name !== expectedName ||
      !description?.trim() || description.length > 1024) fail();
  // Require a genuine statement boundary. A continuation expression could
  // otherwise turn a correctly parsed prefix into nonliteral metadata.
  const end = at;
  skip();
  if (source[at] === ';') { at++; skip(); }
  else if (!/[\r\n\u2028\u2029]/u.test(source.slice(end,at)) ||
      !/^(?:const\b|let\b|var\b|return\b|await\b|if\b|for\b|while\b|try\b|throw\b|switch\b|phase\s*\(|log\s*\(|agent\s*\(|pipeline\s*\(|parallel\s*\()/.test(source.slice(at))) fail();
  if (!source.slice(at).trim()) fail();
  return { name, description };
}

type PluginWorkflow = WorkflowMeta & { path: string; slashCommand: string };
function safePath(value: string): string {
  const clean = value.startsWith('./') ? value.slice(2) : value;
  const path = clean.endsWith('/') ? clean.slice(0,-1) : clean;
  if (!path || !path.split('/').every(part => /^[A-Za-z0-9_.-]+$/.test(part) && part !== '.' && part !== '..') ||
      path.includes('\\') || path.startsWith('/')) throw new Error('Claude workflow plugin contains an invalid component path.');
  return path;
}

/** Static component inventory from exact verified package entries. Custom paths
 * replace defaults. Only direct children are accepted for this bounded adapter.
 * This is not a Claude plugin load or native slash-command discovery receipt. */
export function inspectClaudePluginWorkflows(manifest: Record<string, unknown>, scripts: ReadonlyMap<string,string>): PluginWorkflow[] {
  const pluginName = manifest.name;
  if (typeof pluginName !== 'string' || !namePattern.test(pluginName) || pluginName.length > 64)
    throw new Error('Invalid Claude plugin namespace.');
  const configured = manifest.workflows;
  const roots = configured === undefined ? ['workflows'] : typeof configured === 'string' ? [configured] : configured;
  if (!Array.isArray(roots) || !roots.length || roots.length > 32 || roots.some(root => typeof root !== 'string'))
    throw new Error('Invalid Claude plugin workflow manifest paths.');
  const result: PluginWorkflow[] = [];
  const paths = new Set<string>(), names = new Set<string>();
  for (const raw of roots as string[]) {
    if (configured !== undefined && !raw.startsWith('./')) throw new Error('Claude workflow plugin contains an invalid component path.');
    const path = safePath(raw);
    const matches = scripts.has(path) ? [path] : [...scripts.keys()].filter(file => file.startsWith(path+'/'));
    if (!matches.length && configured !== undefined) throw new Error('Claude plugin workflow manifest path is missing.');
    for (const file of matches) {
      if (!file.endsWith('.js') || file !== path && file.slice(path.length+1).includes('/') || paths.has(file))
        throw new Error('Unsupported or duplicate Claude plugin workflow file.');
      const meta = parseClaudeWorkflow(scripts.get(file)!);
      if (names.has(meta.name)) throw new Error('Duplicate Claude plugin workflow name.');
      names.add(meta.name); paths.add(file);
      result.push({...meta,path:file,slashCommand:'/'+pluginName+':'+meta.name});
    }
  }
  return result.sort((a,b) => a.slashCommand < b.slashCommand ? -1 : a.slashCommand > b.slashCommand ? 1 : 0);
}
