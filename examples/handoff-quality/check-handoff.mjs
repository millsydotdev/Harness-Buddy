import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const KINDS = new Set(['local', 'browser', 'native', 'remote']);
const STATES = new Set(['pass', 'fail', 'blocked', 'not-run']);
const ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_BYTES = 256 * 1024;
const MAX_ROWS = 400;
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const own = (obj, key) => Object.hasOwn(obj, key);
const record = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const label = (v, n = 500) => typeof v === 'string' && v.trim().length > 0 && v.length <= n;
const fields = (v, keys) => record(v) && Object.keys(v).every(k => keys.includes(k));

export function checkHandoff(data) {
  const errors = [];
  const invalid = (reason) => ({ status: 'invalid', errors: [reason], requirements: [] });
  if (!fields(data, ['version', 'task', 'owner', 'base', 'candidate', 'harness', 'requirements', 'evidence']) ||
      data.version !== 1 || !label(data.task) || !label(data.owner, 128) ||
      !label(data.harness, 128) || !matches(SHA, data.base) || !matches(SHA, data.candidate))
    return invalid('Expected a version 1 contract with task, owner, full base and candidate SHAs, and harness/version.');
  if (!Array.isArray(data.requirements) || data.requirements.length < 1 || data.requirements.length > MAX_ROWS ||
      !Array.isArray(data.evidence) || data.evidence.length > MAX_ROWS * KINDS.size)
    return invalid('Expected a nonempty bounded requirements list and a bounded evidence list.');

  const reqs = new Map();
  for (const [index, r] of data.requirements.entries()) {
    if (!fields(r, ['id', 'outcome', 'proof']) || !matches(ID, r.id) || !label(r.outcome) ||
        !Array.isArray(r.proof) || !r.proof.length || r.proof.length > KINDS.size ||
        r.proof.some(k => !KINDS.has(k)) || new Set(r.proof).size !== r.proof.length) {
      errors.push('Invalid requirement at index ' + index); continue;
    }
    if (reqs.has(r.id)) { errors.push('Duplicate requirement ID: ' + r.id); continue; }
    reqs.set(r.id, r.proof);
  }

  const evidence = new Map();
  for (const [index, e] of data.evidence.entries()) {
    if (!fields(e, ['id', 'kind', 'status', 'tested', 'observed', 'reference']) ||
        !reqs.get(e.id)?.includes(e.kind) || !STATES.has(e.status) ||
        !label(e.observed, 1000) || !label(e.reference, 400) ||
        (own(e, 'tested') && !matches(SHA, e.tested)) || (e.status === 'pass' && !own(e, 'tested'))) {
      errors.push('Invalid or unexpected evidence at index ' + index); continue;
    }
    const k = e.id + '\0' + e.kind;
    if (evidence.has(k)) { errors.push('Ambiguous duplicate evidence for ' + e.id + ' (' + e.kind + ')'); continue; }
    evidence.set(k, e);
  }
  if (errors.length) return { status: 'invalid', errors, requirements: [] };

  const requirements = [...reqs].map(([id, kinds]) => ({
    id,
    proof: kinds.map(kind => {
      const item = evidence.get(id + '\0' + kind);
      const status = !item ? 'missing' : item.tested && item.tested !== data.candidate ? 'stale' : item.status;
      return { kind, status };
    })
  }));
  return { status: requirements.every(r => r.proof.every(p => p.status === 'pass')) ? 'ready' : 'open', errors: [], requirements };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let report;
  try {
    if (process.argv.length !== 3) throw new Error('invalid arguments');
    const fd = openSync(process.argv[2], 'r');
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.size > MAX_BYTES) throw new Error('invalid input');
      const bytes = Buffer.alloc(MAX_BYTES + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (!count) break;
        offset += count;
      }
      if (offset > MAX_BYTES) throw new Error('input too large');
      report = checkHandoff(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset))));
    } finally { closeSync(fd); }
  } catch {
    report = { status: 'invalid', errors: ['Usage: node check-handoff.mjs <readable contract JSON under 256 KiB>'], requirements: [] };
  }
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.status === 'ready' ? 0 : report.status === 'open' ? 1 : 2;
}
