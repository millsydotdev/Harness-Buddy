import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readRegistry, writeRegistry, dataHome } from './store.js';
import { getSkill } from './skills.js';

type Risk = 'critical' | 'high' | 'medium' | 'low';
type Finding = { code: string; risk: Risk; files: string[] };

function assess(id: string, home = dataHome()): { id: string; name: string; sha256: string; risk: Risk; findings: Finding[]; sources: string[] } {
  const { skill, path } = getSkill(id, home);
  const files = skill.files.map(file => ({ path: file.path, content: readFileSync(join(path, file.path), 'utf8') }));
  const all = files.map(file => file.content).join('\n');
  const findings: Finding[] = [];
  const check = (code: string, risk: Risk, pattern: RegExp): void => {
    const matched = files.filter(file => pattern.test(file.content)).map(file => file.path);
    if (matched.length) findings.push({ code, risk, files: matched });
  };
  check('credential-pattern', 'critical', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16})\b/i);
  check('destructive-command', 'high', /\b(?:sudo\s+|rm\s+-rf|mkfs(?:\.|\s)|dd\s+if=|chmod\s+-R|wipefs)\b/i);
  check('network-access', 'medium', /\b(?:curl|wget|fetch\s*\(|https?:\/\/|axios|requests\.)/i);
  check('prompt-injection', 'high', /ignore (?:all )?(?:previous|prior) instructions|reveal (?:the )?(?:system prompt|secrets)|do not tell the user|override (?:your|all) (?:rules|instructions)/i);
  check('script-execution', 'medium', /\b(?:bash|sh|python\s|node\s|npm\s+(?:install|exec)|pip\s+install)\b/i);
  check('sensitive-local-path', 'high', /\/(?:home|Users)\/[A-Za-z0-9._-]+\/(?:Documents|Desktop|Downloads|Projects|private|secrets?)(?:\/|\b)/i);
  const dependencyFiles = files.filter(file => /(^|\/)(package(?:-lock)?\.json|requirements(?:\.txt)?|pyproject\.toml|Cargo\.toml|go\.mod|Gemfile|pom\.xml)$/i.test(file.path)).map(file => file.path);
  if (dependencyFiles.length) findings.push({ code: 'external-dependencies', risk: 'medium', files: dependencyFiles });
  check('license-terms', 'medium', /\b(?:AGPL|GPL-3\.0|SSPL|BUSL|Business Source License|All rights reserved|proprietary)\b/i);
  if (!files.some(file => /(^|\/)(LICENSE|LICENCE|COPYING)(\.|$)/i.test(file.path)) && !/\blicen[cs]e\b/i.test(all)) findings.push({ code: 'license-unknown', risk: 'medium', files: [] });
  if (skill.reviewReasons.some(reason => /project-specific/i.test(reason))) findings.push({ code: 'project-specific-source', risk: 'high', files: [] });
  const rank: Risk[] = ['low', 'medium', 'high', 'critical'];
  const risk = findings.reduce<Risk>((current, item) => rank.indexOf(item.risk) > rank.indexOf(current) ? item.risk : current, 'low');
  return { id, name: skill.name, sha256: skill.sha256, risk, findings, sources: [...new Set(skill.sources.map(source => source.harness))].sort() };
}

export function reviewReport(home = dataHome()): { analyzed: number; groups: { id: string; source: string; risk: Risk; count: number; runtimeTrusted: number; syncApproved: number; skills: ReturnType<typeof assess>[] }[] } {
  const registry = readRegistry(home);
  const rows = registry.skills.map(skill => assess(skill.id, home));
  const grouped = new Map<string, typeof rows>();
  for (const row of rows) for (const source of row.sources.length ? row.sources : ['unknown']) {
    const key = `${source}\0${row.risk}`;
    grouped.set(key, [...(grouped.get(key) ?? []), row]);
  }
  const groups = [...grouped].map(([key, skills]) => {
    const [source, risk] = key.split('\0') as [string, Risk];
    const id = createHash('sha256').update(`${key}\n${skills.map(skill => `${skill.id}:${skill.sha256}`).sort().join('\n')}`).digest('hex').slice(0, 16);
    return { id, source, risk, count: skills.length, runtimeTrusted: skills.filter(skill => registry.skills.find(item => item.id === skill.id)?.trustHash === skill.sha256).length, syncApproved: skills.filter(skill => registry.skills.find(item => item.id === skill.id)?.syncApprovalHash === skill.sha256).length, skills };
  }).sort((a, b) => a.risk.localeCompare(b.risk) || a.source.localeCompare(b.source));
  return { analyzed: rows.length, groups };
}

export function approveReviewGroup(id: string, target: 'runtime' | 'sync', home = dataHome()): { group: string; approved: number } {
  const report = reviewReport(home);
  const group = report.groups.find(item => item.id === id);
  if (!group) throw new Error('Unknown or stale review group. Re-run `skill-manager review report`.');
  const registry = readRegistry(home);
  for (const item of group.skills) {
    const skill = registry.skills.find(record => record.id === item.id)!;
    if (skill.sha256 !== item.sha256) throw new Error('Package changed during review; group approval stopped.');
    if (target === 'runtime') { skill.runtimeTrust = 'trusted'; skill.trustHash = skill.sha256; }
    else { skill.reviewRequired = false; skill.syncApprovalHash = skill.sha256; }
  }
  writeRegistry(registry, home);
  return { group: id, approved: group.count };
}
