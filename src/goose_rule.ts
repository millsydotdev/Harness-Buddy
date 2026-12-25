/** Goose .goosehints is a plain-text instruction file consumed by the
 * Developer extension. No extension enablement or host trust is performed. */
export function mergeGooseHintsRule(existing: string, name: string, markdown: string, label = 'Goose hints'): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64) throw new Error('Invalid ' + label + ' rule name.');
  if (!markdown.trim() || markdown.includes('\0') || /^---[ \t]*\r?\n/.test(markdown) || containsManagedInstructionMarker(markdown)) throw new Error(label + ' rule must be plain Markdown without activation frontmatter or reserved managed markers.');
  if (existing.includes('\0')) throw new Error('Existing ' + label + ' contains invalid text.');
  const begin = '<!-- harness-buddy-rule:' + name + ':begin -->';
  const end = '<!-- harness-buddy-rule:' + name + ':end -->';
  const from = existing.indexOf(begin);
  const to = existing.indexOf(end);
  const fullLine = (index: number, marker: string): boolean => {
    const after = existing.slice(index + marker.length);
    return (index === 0 || existing[index-1] === '\n') && (after === '' || after.startsWith('\n') || after.startsWith('\r\n'));
  };
  validateManagedRuleBoundaries(existing,label);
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

export function containsManagedInstructionMarker(text:string):boolean{
  return /<!--\s*harness-buddy(?:-rule)?:/i.test(text);
}

/** Shared rule and gateway boundaries are single, complete lines and may
 * never nest, cross, duplicate, or include an unterminated reserved prefix. */
export function validateManagedRuleBoundaries(existing:string,label='Native instructions'):void{
  if(existing.includes('\0'))throw new Error(label+' contains invalid text.');
  let active:string|undefined;
  const seen=new Set<string>();
  for(const match of existing.matchAll(/<!--\s*harness-buddy(?:-rule)?:/gi)){
    const index=match.index!;
    const parsed=/^<!-- harness-buddy(?:(-rule):([a-z0-9][a-z0-9._-]{0,63}))?:(begin|end) -->/.exec(existing.slice(index));
    const fail=()=>{throw new Error(label+' managed rule boundaries conflict (including gateway blocks); owner text left unchanged.')};
    if(!parsed)throw new Error(label+' managed rule boundaries conflict (including gateway blocks); owner text left unchanged.');
    const after=existing.slice(index+parsed[0].length);
    if(!(index===0||existing[index-1]==='\n')||!(after===''||after.startsWith('\n')||after.startsWith('\r\n')))fail();
    const key=parsed[1]?'rule:'+parsed[2]:'gateway';
    if(parsed[3]==='begin'){
      if(active!==undefined||seen.has(key))fail();
      active=key;seen.add(key);
    }else{
      if(active!==key)fail();
      active=undefined;
    }
  }
  if(active!==undefined)throw new Error(label+' managed rule boundaries conflict (including gateway blocks); owner text left unchanged.');
}
