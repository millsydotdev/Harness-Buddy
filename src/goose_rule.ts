/** Goose .goosehints is a plain-text instruction file consumed by the
 * Developer extension. No extension enablement or host trust is performed. */
export function mergeGooseHintsRule(existing: string, name: string, markdown: string, label = 'Goose hints'): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64) throw new Error('Invalid ' + label + ' rule name.');
  if (!markdown.trim() || markdown.includes('\0') || /^---[ \t]*\r?\n/.test(markdown) || /<!--\s*harness-buddy-rule:/i.test(markdown)) throw new Error(label + ' rule must be plain Markdown without activation frontmatter or reserved managed markers.');
  if (existing.includes('\0')) throw new Error('Existing ' + label + ' contains invalid text.');
  const begin = '<!-- harness-buddy-rule:' + name + ':begin -->';
  const end = '<!-- harness-buddy-rule:' + name + ':end -->';
  const from = existing.indexOf(begin);
  const to = existing.indexOf(end);
  const fullLine = (index: number, marker: string): boolean => {
    const after = existing.slice(index + marker.length);
    return (index === 0 || existing[index-1] === '\n') && (after === '' || after.startsWith('\n') || after.startsWith('\r\n'));
  };
  // Validate all existing reserved boundaries before editing one block. An
  // unmatched, duplicate, nested or crossing block may belong to another
  // owner and is never repaired or deleted implicitly.
  let active: string | undefined;
  const seen = new Set<string>();
  for (const match of existing.matchAll(/<!--\s*harness-buddy-rule:[\s\S]*?-->/gi)) {
    const marker = /^<!-- harness-buddy-rule:([a-z0-9][a-z0-9._-]{0,63}):(begin|end) -->$/.exec(match[0]);
    if (!marker || !fullLine(match.index!, match[0])) throw new Error(label + ' managed rule boundaries conflict; owner text left unchanged.');
    const name = marker[1]!;
    if (marker[2] === 'begin') {
      if (active !== undefined || seen.has(name)) throw new Error(label + ' managed rule boundaries conflict; owner text left unchanged.');
      active = name; seen.add(name);
    } else {
      if (active !== name) throw new Error(label + ' managed rule boundaries conflict; owner text left unchanged.');
      active = undefined;
    }
  }
  if (active !== undefined) throw new Error(label + ' managed rule boundaries conflict; owner text left unchanged.');
  if ((from < 0) !== (to < 0) || (from >= 0 && (to < from + begin.length
    || existing.indexOf(begin, from + begin.length) >= 0 || existing.indexOf(end, to + end.length) >= 0
    || !fullLine(from, begin) || !fullLine(to, end)
    || /<!--\s*harness-buddy-rule:/i.test(existing.slice(from + begin.length, to))))) {
    throw new Error(label + ' managed rule boundaries conflict; owner text left unchanged.');
  }
  const nl = existing.includes('\r\n') && !existing.replaceAll('\r\n','').includes('\n') ? '\r\n' : '\n';
  const block = begin + nl + markdown.trim().replace(/\r\n?/g, '\n').replaceAll('\n',nl) + nl + end;
  if (from >= 0) return existing.slice(0,from) + block + existing.slice(to + end.length);
  const sep = !existing ? '' : existing.endsWith(nl + nl) ? '' : existing.endsWith(nl) ? nl : nl + nl;
  return existing + sep + block + nl;
}
