import { parseDocument } from 'yaml';

/** Bounded, native Goose v1 recipe subset. No extension process, file
 * parameters, sub-recipe, retries, model/provider settings or template
 * control-flow are admitted here. The exact YAML is retained, not executed. */
type Dict = Record<string,unknown>;
type GooseRecipe = Dict & { title: string; description: string };
function fail(): never { throw new Error('Invalid or unsupported Goose YAML recipe; expected a bounded declarative v1 recipe.'); }
function record(value: unknown): Dict {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return fail();
  return value as Dict;
}
function keys(value:Dict, allowed:readonly string[]): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) fail();
}
function text(value: unknown, maximum: number): string {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value,'utf8') > maximum ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) return fail();
  return value;
}
export function parseGooseRecipe(source:string): GooseRecipe {
  if (Buffer.byteLength(source,'utf8') > 128*1024 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(source)) fail();
  // Goose preprocesses the complete raw recipe, even YAML comments and
  // parameter metadata, before parsing. Admit only literal identifier slots.
  const scanSlots = (value:string): Map<string,number> => {
    const slots = new Map<string,number>();
    const remainder = value.replace(/\{\{[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*\}\}/g,(match) => {
      slots.set(match,(slots.get(match) ?? 0)+1); return '';
    });
    if (/\{\{|\}\}|\{%|%\}|\{#|#\}/.test(remainder)) fail();
    return slots;
  };
  // Refuse YAML escape forms capable of manufacturing delimiters or
  // joining fragments across lines before the scalar is decoded. This
  // intentionally bounds accepted syntax even in comments and plain text.
  if (/\\(?:[xXuU][0-9A-Fa-f]|[\r\n])/u.test(source)) fail();
  const rawSlots = scanSlots(source);
  const doc = parseDocument(source,{uniqueKeys:true,strict:true,schema:'core'});
  if (doc.errors.length || doc.warnings.length) fail();
  let value: unknown;
  try { value = doc.toJS({maxAliasCount:0}); } catch { fail(); }
  const recipe = record(value);
  keys(recipe,['version','title','description','instructions','prompt','parameters','activities']);
  if (recipe.version !== undefined && recipe.version !== '1.0.0') fail();
  const title = text(recipe.title,512), description = text(recipe.description,4096);
  const bodies = ['instructions','prompt'].filter(key => Object.hasOwn(recipe,key)).map(key => text(recipe[key],64000));
  if (!bodies.length) fail();
  const activities = recipe.activities === undefined ? [] : recipe.activities;
  if (!Array.isArray(activities) || activities.length > 16) fail();
  const activityTexts = activities.map(entry => text(entry,1024));
  const parameters = recipe.parameters === undefined ? [] : recipe.parameters;
  if (!Array.isArray(parameters) || parameters.length > 32) fail();
  const names = new Set<string>();
  let totalSelectOptions=0;
  for (const item of parameters) {
    const param = record(item);
    keys(param,['key','input_type','requirement','description','default','options']);
    const name = text(param.key,64);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || name === 'recipe_dir' || names.has(name)) fail();
    if (typeof param.input_type !== 'string' || !['string','number','boolean','date','select'].includes(param.input_type) ||
        typeof param.requirement !== 'string' || !['required','optional','user_prompt'].includes(param.requirement)) fail();
    if(scanSlots(text(param.description,1024)).size) fail();
    if (param.requirement === 'optional' && param.default === undefined) fail();
    if (param.default !== undefined) {
      if (typeof param.default !== 'string' || param.default.length > 4096 || /[\u0000-\u001f\u007f]/u.test(param.default) || /[{}]/.test(param.default)) fail();
    }
    if (param.input_type === 'select') {
      if (!Array.isArray(param.options) || !param.options.length || param.options.length > 32 ||
          param.options.some(option => typeof option !== 'string' || !option || option.length > 1024 || /[\u0000-\u001f\u007f{}]/u.test(option)) ||
          new Set(param.options).size !== param.options.length ||
          param.default !== undefined && !param.options.includes(param.default)) fail();
      totalSelectOptions += param.options.length;
      if(totalSelectOptions > 200) fail();
    } else if (param.options !== undefined) fail();
    names.add(name);
  }
  const used = new Set<string>(), decodedSlots = new Map<string,number>();
  for (const value of [title,description,...bodies,...activityTexts]) {
    for(const [slot,count] of scanSlots(value)) {
      const key=slot.slice(2,-2).trim();
      if(!names.has(key)) fail();
      used.add(key);
      decodedSlots.set(slot,(decodedSlots.get(slot) ?? 0)+count);
    }
  }
  // Exact literal multiset comparison rejects slots hidden in comments or
  // parameter metadata and slots manufactured by YAML escapes/folding.
  if(rawSlots.size !== decodedSlots.size ||
     [...rawSlots].some(([slot,count]) => decodedSlots.get(slot)!==count)) fail();
  if ([...names].some(key => !used.has(key))) fail();
  return recipe as GooseRecipe;
}
