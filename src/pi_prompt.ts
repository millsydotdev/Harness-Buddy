import { parseDocument } from 'yaml';

type PiPrompt = { description?: string; argumentHint?: string; body: string };

export function parsePiPrompt(source: string): PiPrompt {
  const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (normalized.includes('\0')) throw new Error('Pi prompt contains invalid text.');
  if (!normalized.startsWith('---')) {
    if (!normalized.trim()) throw new Error('Pi prompt body must not be empty.');
    return { body: normalized };
  }
  // Accept the conventional native declaration, rather than Pi's looser
  // fallback that can treat malformed frontmatter as prompt content.
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*\n([\s\S]*)$/.exec(normalized);
  if (!match || !match[2]!.trim()) throw new Error('Pi prompt requires valid frontmatter and a nonempty body.');
  const doc = parseDocument(match[1]!, { uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length) throw new Error('Pi prompt frontmatter is invalid.');
  let raw: unknown;
  try { raw = doc.toJS({ maxAliasCount: 0 }); } catch { throw new Error('Pi prompt aliases are not supported.'); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Pi prompt frontmatter must be a mapping.');
  const config = raw as Record<string, unknown>;
  if (Object.keys(config).some(key => key !== 'description' && key !== 'argument-hint')) throw new Error('Pi prompt has unsupported frontmatter fields.');
  for (const key of ['description', 'argument-hint'] as const) {
    const value = config[key];
    if (value !== undefined && (typeof value !== 'string' || value.length > 1024 || /[\u0000-\u001f\u007f]/u.test(value))) throw new Error('Pi prompt metadata must be a bounded single-line string.');
  }
  return { body: match[2]!.trim(), ...(typeof config.description === 'string' ? { description: config.description } : {}), ...(typeof config['argument-hint'] === 'string' ? { argumentHint: config['argument-hint'] } : {}) };
}

export function renderPiPrompt(source: string, fallbackDescription: string): string {
  const parsed = parsePiPrompt(source);
  const description = parsed.description ?? fallbackDescription;
  if (!description.trim() || description.length > 1024 || /[\u0000-\u001f\u007f]/u.test(description)) throw new Error('Pi prompt description must be a bounded single-line string.');
  const frontmatter = JSON.stringify({ description, ...(parsed.argumentHint === undefined ? {} : { 'argument-hint': parsed.argumentHint }) });
  // Pi's loader treats frontmatter body as trimmed text. Preserve every
  // argument substitution literally; no shell expansion or host invocation here.
  const output = '---\n' + frontmatter + '\n---\n' + parsed.body.trim() + '\n';
  const checked = parsePiPrompt(output);
  if (checked.description !== description || checked.argumentHint !== parsed.argumentHint || checked.body !== parsed.body.trim()) throw new Error('Pi prompt encoding failed.');
  return output;
}
