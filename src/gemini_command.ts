/** Gemini CLI custom-command safe declarative TOML subset.
 * Full host shell/file interpolation is intentionally not an automatic wiring
 * feature: these are prompt/workflow entries, not approved shell/file tools.
 */
type Command = { prompt: string; description?: string };

function validate(value: Command): Command {
  if (!value.prompt.trim()) throw new Error('Gemini command prompt must not be empty.');
  if (value.description !== undefined && /[\r\n]/.test(value.description)) throw new Error('Gemini command description must be one line.');
  for (const text of [value.prompt, value.description ?? '']) {
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text) || /[\ud800-\udfff]/u.test(text)) throw new Error('Gemini command contains invalid text.');
    if (/(?:!|@)\s*\{/u.test(text)) throw new Error('Gemini command shell or file interpolation requires a separately approved native capability; automatic command wiring refuses it.');
  }
  return value;
}

/** Parse only the host's two declarative top-level string fields. Accept TOML
 * basic/literal, single/multiline strings and comments; refuse tables, duplicate
 * keys, unknown fields and malformed escapes rather than silently dropping them.
 */
export function parseGeminiCommand(source: string): Command {
  const text = source.replaceAll('\r\n', '\n');
  if (text.includes('\r')) throw new Error('Invalid Gemini command TOML line ending.');
  let at = 0;
  let prompt: string | undefined, description: string | undefined;
  const fail = (): never => { throw new Error('Invalid or unsupported Gemini command TOML; expected only prompt and description strings.'); };
  const horizontal = () => { while (text[at] === ' ' || text[at] === '\t') at++; };
  const lineEnd = () => {
    horizontal();
    if (text[at] === '#') while (at < text.length && text[at] !== '\n') at++;
    if (at < text.length && text[at] !== '\n') fail();
    if (text[at] === '\n') at++;
  };
  const stringValue = (): string => {
    const quote = text[at];
    if (quote !== '"' && quote !== "'") return fail();
    const multiline = text.slice(at, at + 3) === quote.repeat(3);
    at += multiline ? 3 : 1;
    if (multiline && text[at] === '\n') at++;
    let out = '';
    while (at < text.length) {
      if (text[at] === quote) {
        let count = 0;
        while (text[at + count] === quote) count++;
        if (!multiline) { at++; return out; }
        if (count >= 3) {
          if (count > 5) fail();
          out += quote.repeat(count - 3);
          at += count;
          return out;
        }
        out += quote.repeat(count); at += count; continue;
      }
      const char = text[at++]!;
      if (char === '\n' && !multiline) fail();
      if (char !== '\\' || quote === "'") { out += char; continue; }
      // A TOML multiline basic string can trim newline and surrounding whitespace.
      if (multiline && /[ \t\n]/.test(text[at] ?? '')) {
        const start = at;
        horizontal();
        if (text[at] !== '\n') { at = start; fail(); }
        while (/[ \t\n]/.test(text[at] ?? '')) at++;
        continue;
      }
      const escape = text[at++];
      const escapes: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };
      if (escape && Object.hasOwn(escapes, escape)) { out += escapes[escape]; continue; }
      if (escape === 'u' || escape === 'U') {
        const digits = escape === 'u' ? 4 : 8;
        const hexadecimal = text.slice(at, at + digits);
        if (hexadecimal.length !== digits || !/^[0-9a-fA-F]+$/.test(hexadecimal)) fail();
        const code = Number.parseInt(hexadecimal, 16);
        if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) fail();
        out += String.fromCodePoint(code); at += digits; continue;
      }
      fail();
    }
    return fail();
  };
  while (at < text.length) {
    horizontal();
    if (text[at] === '\n' || text[at] === '#') { lineEnd(); continue; }
    if (at === text.length) break;
    const field = /^(prompt|description)(?=[ \t=])/.exec(text.slice(at))?.[1];
    if (!field) fail();
    at += field!.length;
    horizontal();
    if (text[at++] !== '=') fail();
    horizontal();
    const value = stringValue();
    if (field === 'prompt') { if (prompt !== undefined) fail(); prompt = value; }
    else { if (description !== undefined) fail(); description = value; }
    lineEnd();
  }
  if (prompt === undefined) fail();
  return validate({ prompt: prompt!, ...(description === undefined ? {} : { description }) });
}

/** Canonical TOML basic strings escape any newlines/quotes/backslashes, so
 * imported Markdown cannot introduce extra configuration keys or tables.
 */
export function renderGeminiCommand(source: string, extension: '.md' | '.toml', fallbackDescription: string): string {
  const command = extension === '.toml' ? parseGeminiCommand(source) : validate({ prompt: source, ...(fallbackDescription ? { description: fallbackDescription } : {}) });
  const result = `${command.description === undefined ? '' : `description = ${JSON.stringify(command.description)}\n`}prompt = ${JSON.stringify(command.prompt)}\n`;
  const roundTrip = parseGeminiCommand(result);
  if (roundTrip.prompt !== command.prompt || roundTrip.description !== command.description) throw new Error('Gemini command encoding could not be verified.');
  return result;
}
