import { parseDocument } from 'yaml';

type Trigger = 'always_on' | 'model_decision' | 'glob' | 'manual';
type Rule = { trigger: Trigger; description?: string; globs?: string; body: string };

export function parseAntigravityRule(source: string): Rule {
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n([\s\S]*)$/.exec(source);
  if (!match || !match[2]!.trim()) throw new Error('Antigravity modular rule requires valid YAML frontmatter and a nonempty rule.');
  const doc = parseDocument(match[1]!, { uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length) throw new Error('Invalid Antigravity rule frontmatter.');
  let raw: unknown;
  try { raw = doc.toJS({ maxAliasCount: 0 }); } catch { throw new Error('Antigravity rule aliases are not supported.'); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid Antigravity rule frontmatter.');
  const config = raw as Record<string, unknown>;
  if (Object.keys(config).some(key => !['trigger','description','glob','globs'].includes(key))) throw new Error('Antigravity rule has unsupported frontmatter fields.');
  if (config.trigger !== 'always_on' && config.trigger !== 'model_decision' && config.trigger !== 'glob' && config.trigger !== 'manual') throw new Error('Antigravity rule requires a supported trigger.');
  if (config.description !== undefined && (typeof config.description !== 'string' || !config.description.trim() || config.description.length > 1024 || /[\u0000-\u001f\u007f]/u.test(config.description))) throw new Error('Antigravity rule description must be a bounded single-line string.');
  if (config.trigger === 'model_decision' && typeof config.description !== 'string') throw new Error('Antigravity model_decision rule requires a description.');
  if (config.glob !== undefined && config.globs !== undefined) throw new Error('Antigravity rule cannot declare both glob aliases.');
  const globs = config.globs ?? config.glob;
  if (config.trigger === 'glob') {
    if (typeof globs !== 'string' || !globs.trim() || globs.length > 1024 || globs.split(',').some(pattern => {
      const value = pattern.trim();
      return !value || /^[~/\\]/.test(value) || /[:\\\u0000-\u001f\u007f]/u.test(value) || value.split('/').includes('..');
    })) throw new Error('Antigravity glob rule requires bounded relative comma-separated patterns.');
  } else if (globs !== undefined) throw new Error('Antigravity file globs require the glob trigger.');
  const body = match[2]!;
  // Antigravity inline includes expand the referenced file before prompt
  // evaluation. Portable standalone rules cannot silently read other files.
  if (/@\s*\[/.test(body) || /@\s*\[/.test(String(config.description ?? '')) || body.includes('\0')) throw new Error('Antigravity automatic file includes require separate source and permission approval.');
  if (Buffer.byteLength(source,'utf8') > 24000) throw new Error('Antigravity rule exceeds the native 24,000-byte limit.');
  return { trigger: config.trigger, ...(typeof config.description === 'string' ? { description: config.description } : {}), ...(typeof globs === 'string' ? { globs } : {}), body };
}

export function renderAntigravityRule(source: string, fallbackDescription: string): string {
  // Plain reviewed Markdown gains progressive-disclosure activation, not
  // always-on global injection. Explicit native trigger is preserved exactly.
  const parsed = source.replace(/^\uFEFF/, '').startsWith('---')
    ? parseAntigravityRule(source.replace(/^\uFEFF/, ''))
    : parseAntigravityRule('---\ntrigger: model_decision\ndescription: ' + JSON.stringify(fallbackDescription) + '\n---\n' + source);
  const fields: string[] = ['trigger: ' + parsed.trigger];
  if (parsed.description !== undefined) fields.push('description: ' + JSON.stringify(parsed.description));
  if (parsed.globs !== undefined) fields.push('globs: ' + JSON.stringify(parsed.globs));
  const rendered = '---\n' + fields.join('\n') + '\n---\n' + parsed.body;
  parseAntigravityRule(rendered);
  return rendered;
}
