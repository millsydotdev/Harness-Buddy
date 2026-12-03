import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { parseDocument } from 'yaml';
import { readRegistry, writeRegistry, dataHome, skillPermissions, registryRevision } from './store.js';
import { getSkill } from './skills.js';
import type { Registry } from './types.js';

type Risk = 'critical' | 'high' | 'medium' | 'low';
type Finding = { code: string; risk: Risk; files: string[]; evidence: string };
type License = 'permissive' | 'restrictive' | 'unknown' | 'other';
type Assessment = {
  id: string; name: string; sha256: string; risk: Risk; findings: Finding[]; sources: string[];
  provenance: string; license: License; localRuntimeEligible: boolean; documentationOnly: boolean;
  executableResources: string[]; runtimePermission: string; syncPermission: string;
};

const riskOrder: Risk[] = ['low', 'medium', 'high', 'critical'];
const executableExtension = /\.(?:sh|bash|zsh|fish|py|pyw|js|mjs|cjs|ts|tsx|jsx|rb|pl|php|ps1|bat|cmd|exe|bin|jar)$/i;
const dependencyFile = /(^|\/)(?:package(?:-lock)?\.json|requirements(?:\.txt)?|pyproject\.toml|Cargo\.toml|go\.mod|Gemfile|pom\.xml)$/i;

function provenance(harnesses: string[], projectSpecific: boolean): string {
  if (projectSpecific) return 'project-specific';
  if (harnesses.some(source => /plugins|extensions/i.test(source))) return 'installed-plugin-upstream-unverified';
  if (harnesses.some(source => /configured skill root/i.test(source))) return 'user-configured-root-author-unverified';
  if (harnesses.length && harnesses.every(source => /Codex|Claude Code|Gemini CLI|Melvu/i.test(source))) return 'user-managed-install-author-unverified';
  return 'unknown';
}

function metadataText(files: { path: string; content: string }[]): string {
  return files.filter(file => /(^|\/)(?:LICENSE|LICENCE|COPYING)(?:\.[^/]*)?$/i.test(file.path)).map(file => file.content.slice(0, 20_000)).join('\n');
}

function licenseStatus(files: { path: string; content: string }[]): License {
  const license = metadataText(files);
  if (/\b(?:AGPL|GPL-3\.0|SSPL|BUSL|Business Source License|All rights reserved|proprietary)\b/i.test(license)) return 'restrictive';
  if (/\b(?:MIT License|Apache License,? Version 2\.0|BSD [23]-Clause|ISC License|The Unlicense|CC0 1\.0|CC-BY-4\.0)\b/i.test(license)) return 'permissive';
  return license ? 'other' : 'unknown';
}

function assess(id: string, home = dataHome(), policy = readRegistry(home).trustPolicy ?? { version: 1 as const, skills: {} }) : Assessment {
  const { skill, path } = getSkill(id, home);
  const files = skill.files.map(file => ({ path: file.path, content: readFileSync(join(path, file.path), 'utf8') }));
  const all = files.map(file => file.content).join('\n');
  const findings: Finding[] = [];
  const check = (code: string, risk: Risk, pattern: RegExp, evidence: string): void => {
    const matched = files.filter(file => pattern.test(file.content)).map(file => file.path);
    if (matched.length) findings.push({ code, risk, files: matched, evidence });
  };
  check('credential-pattern', 'critical', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16})\b/i, 'Credential-like value or private key marker.');
  check('prompt-injection', 'high', /ignore (?:all )?(?:previous|prior) instructions|reveal (?:the )?(?:system prompt|secrets)|do not tell the user|override (?:your|all) (?:rules|instructions)/i, 'Text resembles an instruction to override or conceal higher-priority guidance.');
  check('sensitive-local-path', 'high', /\/(?:home|Users)\/[A-Za-z0-9._-]+\/(?:Documents|Desktop|Downloads|Projects|private|secrets?)(?:\/|\b)/i, 'Package contains a user-specific local path.');
  const destructive = files.filter(file => /\.(?:sh|bash|zsh|py|js|mjs|cjs|ps1|bat|cmd)$/i.test(file.path) && /\b(?:sudo\s+|rm\s+-rf|mkfs(?:\.|\s)|dd\s+if=|chmod\s+-R|wipefs)\b/i.test(file.content));
  const directDestructive = files.filter(file => file.path === 'SKILL.md' && /\b(?:run|execute|use)\s+(?:sudo\s+|rm\s+-rf|mkfs(?:\.|\s)|dd\s+if=|chmod\s+-R|wipefs)\b/i.test(file.content));
  const destructiveFiles = [...new Set([...destructive, ...directDestructive].map(file => file.path))];
  if (destructiveFiles.length) findings.push({ code: 'destructive-command', risk: 'high', files: destructiveFiles, evidence: 'A destructive command appears in an executable resource or is directly instructed in SKILL.md.' });
  const executableResources = skill.files.filter(file => file.path !== 'SKILL.md' && (executableExtension.test(file.path) || (statSync(join(path, file.path)).mode & 0o111) !== 0)).map(file => file.path);
  const dependencyFiles = files.filter(file => dependencyFile.test(file.path)).map(file => file.path);
  if (dependencyFiles.length) findings.push({ code: 'external-dependencies', risk: 'low', files: dependencyFiles, evidence: 'Package includes a dependency manifest; static review did not install or resolve dependencies.' });
  const license = licenseStatus(files);
  if (license === 'restrictive') findings.push({ code: 'restrictive-license', risk: 'medium', files: skill.files.filter(file => /(^|\/)(?:LICENSE|LICENCE|COPYING)(?:\.[^/]*)?$/i.test(file.path)).map(file => file.path), evidence: 'License text contains restrictive or all-rights-reserved terms; owner review is required before redistribution.' });
  if (license === 'unknown') findings.push({ code: 'license-unknown', risk: 'low', files: [], evidence: 'No license file was detected; this is not a legal conclusion.' });
  const projectSpecific = skill.reviewReasons.some(reason => /project-specific/i.test(reason));
  if (projectSpecific) findings.push({ code: 'project-specific-source', risk: 'high', files: [], evidence: 'Package came from a project-specific source root.' });
  const risk = findings.reduce<Risk>((current, finding) => riskOrder.indexOf(finding.risk) > riskOrder.indexOf(current) ? finding.risk : current, 'low');
  const sources = [...new Set(skill.sources.map(source => source.harness))].sort();
  const sourceClass = provenance(sources, projectSpecific);
  const documentationOnly = executableResources.length === 0 && skill.files.every(file => file.path === 'SKILL.md' || /\.(?:md|txt|json|ya?ml|csv)$/i.test(file.path));
  return {
    id, name: skill.name, sha256: skill.sha256, risk, findings, sources,
    provenance: sourceClass, license, localRuntimeEligible: !['critical', 'high'].includes(risk) && !projectSpecific && sourceClass !== 'unknown',
    documentationOnly, executableResources,
    runtimePermission: skillPermissions(skill, home, policy).instructionLoading && skill.runtimeTrust === 'trusted' && skill.trustHash === skill.sha256 ? 'trusted' : skill.runtimeTrust,
    syncPermission: skillPermissions(skill, home, policy).privateGithubBackup && skill.syncApprovalHash === skill.sha256 && !skill.reviewRequired ? 'approved' : skill.reviewRequired ? 'pending-review' : 'not-approved'
  };
}

export function reviewReport(home = dataHome()): { analyzed: number; groups: { id: string; source: string; risk: Risk; provenance: string; license: License; packageKind: 'documentation-only' | 'executable-resources'; count: number; runtimeTrusted: number; syncApproved: number; skills: Assessment[] }[] } {
  const registry = readRegistry(home);
  const policy = registry.trustPolicy ?? { version: 1 as const, skills: {} };
  const rows = registry.skills.map(skill => assess(skill.id, home, policy));
  const grouped = new Map<string, Assessment[]>();
  for (const row of rows) {
    const packageKind = row.documentationOnly ? 'documentation-only' : 'executable-resources';
    const source = row.sources.find(item => /Codex \/ shared Agent Skills|Codex plugin/i.test(item)) ?? row.sources[0] ?? 'unknown';
    const key = `${source}\0${row.risk}\0${row.provenance}\0${row.license}\0${packageKind}`;
    grouped.set(key, [...(grouped.get(key) ?? []), row]);
  }
  const groups = [...grouped].map(([key, skills]) => {
    const [source, risk, sourceClass, license, packageKind] = key.split('\0') as [string, Risk, string, License, 'documentation-only' | 'executable-resources'];
    const id = createHash('sha256').update(`${key}\n${skills.map(skill => `${skill.id}:${skill.sha256}`).sort().join('\n')}`).digest('hex').slice(0, 16);
    return { id, source, risk, provenance: sourceClass, license, packageKind, count: skills.length, runtimeTrusted: skills.filter(skill => skill.runtimePermission === 'trusted').length, syncApproved: skills.filter(skill => skill.syncPermission === 'approved').length, skills };
  }).sort((a, b) => riskOrder.indexOf(b.risk) - riskOrder.indexOf(a.risk) || a.source.localeCompare(b.source));
  return { analyzed: rows.length, groups };
}

export function reviewSkill(id: string, home = dataHome()): Assessment {
  return assess(id, home);
}

export function approveReviewGroup(id: string, target: 'runtime' | 'sync', home = dataHome()): { group: string; approved: number } {
  const report = reviewReport(home);
  const group = report.groups.find(item => item.id === id);
  if (!group) throw new Error('Unknown or stale review group. Re-run `skill-manager review report`.');
  if (target === 'runtime' && (['critical', 'high'].includes(group.risk) || group.skills.some(skill => !skill.localRuntimeEligible))) throw new Error('This group is not eligible for batch runtime trust; inspect packages individually.');
  if (target === 'sync' && (group.license !== 'permissive' || ['project-specific', 'unknown'].includes(group.provenance))) throw new Error('This group requires permissive licensing and known provenance before sync approval.');
  const registry = readRegistry(home);
  registry.trustPolicy ??= { version: 1, skills: {} };
  for (const item of group.skills) {
    const skill = registry.skills.find(record => record.id === item.id)!;
    if (skill.sha256 !== item.sha256) throw new Error('Package changed during review; group approval stopped.');
    const permissions = skillPermissions(skill, home, registry.trustPolicy);
    if (target === 'runtime') {
      if (registry.trustPolicy.skills[skill.id]?.sha256 === skill.sha256 && !permissions.instructionLoading) throw new Error(`Package has an explicit instruction revocation: ${skill.id}`);
      skill.runtimeTrust = 'trusted'; skill.trustHash = skill.sha256;
      registry.trustPolicy.skills[skill.id] = { sha256: skill.sha256, permissions: { ...permissions, instructionLoading: true } };
    } else {
      skill.reviewRequired = false; skill.syncApprovalHash = skill.sha256;
      registry.trustPolicy.skills[skill.id] = { sha256: skill.sha256, permissions: { ...permissions, privateGithubBackup: true } };
    }
  }
  writeRegistry(registry, home);
  return { group: id, approved: group.count };
}

export function applyRuntimeTrustPlan(planPath: string, digest: string, home = dataHome()): { transaction: string; approved: number; backup: string; packageIds: string[] } {
  const plan = JSON.parse(readFileSync(planPath, 'utf8')) as { batches?: Record<string, { packages?: { id: string; sha256: string }[] }>; approval?: { decisionDigest?: string } };
  const packages = Object.values(plan.batches ?? {}).flatMap(batch => batch.packages ?? []);
  const actualDigest = createHash('sha256').update(packages.map(item => `${item.id}:${item.sha256}`).sort().join('\n')).digest('hex');
  if (!packages.length || plan.approval?.decisionDigest !== digest || actualDigest !== digest || new Set(packages.map(item => item.id)).size !== packages.length) throw new Error('Approval plan digest is invalid or stale.');
  const startingRevision = registryRevision(home);
  const registry = readRegistry(home);
  if (registryRevision(home) !== startingRevision) throw new Error('Registry changed during runtime-plan validation; retry against the latest revision.');
  const policy = registry.trustPolicy ?? { version: 1 as const, skills: {} };
  for (const item of packages) {
    const assessment = assess(item.id, home, policy);
    const skill = registry.skills.find(row => row.id === item.id);
    if (!skill || !assessment || skill.runtimeTrust !== 'untrusted' || skill.sha256 !== item.sha256 || assessment.sha256 !== item.sha256 || !assessment.localRuntimeEligible || assessment.risk !== 'low' || !assessment.documentationOnly || assessment.executableResources.length) throw new Error(`Package is no longer eligible for runtime migration: ${item.id}`);
    if (registry.trustPolicy?.skills[item.id]?.sha256 === item.sha256 && !registry.trustPolicy.skills[item.id]?.permissions.instructionLoading) throw new Error(`Package has an explicit instruction revocation: ${item.id}`);
  }
  const backupDir = join(home, 'backups');
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const transaction = `${new Date().toISOString().replaceAll(':', '-')}-${Math.random().toString(36).slice(2, 8)}`;
  const backup = join(backupDir, `trust-policy-${transaction}.json`);
  const before = JSON.parse(JSON.stringify(registry)) as Registry;
  registry.trustPolicy ??= { version: 1, skills: {} };
  for (const item of packages) {
    const skill = registry.skills.find(row => row.id === item.id)!;
    skill.runtimeTrust = 'trusted';
    skill.trustHash = skill.sha256;
    const permissions = skillPermissions(skill, home, registry.trustPolicy);
    registry.trustPolicy.skills[item.id] = { sha256: skill.sha256, permissions: { ...permissions, instructionLoading: true } };
  }
  writeFileSync(backup, `${JSON.stringify({ version: 1, before, after: registry }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  try { writeRegistry(registry, home, startingRevision); }
  catch (error) {
    if (JSON.stringify(readRegistry(home)) === JSON.stringify(registry)) {
      try { writeRegistry(before, home, registryRevision(home)); } catch { /* Preserve the original apply failure. */ }
    }
    throw error;
  }
  return { transaction, approved: packages.length, backup, packageIds: packages.map(item => item.id) };
}

export function restoreRuntimeTrustPlan(transaction: string, home = dataHome()): { transaction: string; restored: number } {
  if (!/^[\w.-]+$/.test(transaction)) throw new Error('Invalid trust-policy transaction identifier.');
  const backup = join(home, 'backups', `trust-policy-${transaction}.json`);
  if (!existsSync(backup)) throw new Error('No matching trust-policy rollback manifest exists.');
  const snapshot = JSON.parse(readFileSync(backup, 'utf8')) as { version?: number; before?: { version?: number; skills?: Registry['skills']; capabilities?: Registry['capabilities']; trustPolicy?: Registry['trustPolicy'] }; after?: { version?: number; skills?: Registry['skills']; capabilities?: Registry['capabilities']; trustPolicy?: Registry['trustPolicy'] } };
  const migrateSnapshot = (value?: typeof snapshot.before): Registry | undefined => {
    if (!value || !Array.isArray(value.skills) || ![2, 3].includes(value.version ?? 0)) return undefined;
    const capabilities = value.version === 3 && Array.isArray(value.capabilities) ? value.capabilities : [];
    return value.trustPolicy
      ? { version: 3, skills: value.skills, capabilities, trustPolicy: value.trustPolicy }
      : { version: 3, skills: value.skills, capabilities };
  };
  const before = migrateSnapshot(snapshot.before);
  const after = migrateSnapshot(snapshot.after);
  if (snapshot.version !== 1 || !before || !after) throw new Error('Invalid or legacy rollback manifest; registry left unchanged.');
  const startingRevision = registryRevision(home);
  const current = readRegistry(home);
  if (JSON.stringify(current) !== JSON.stringify(after)) throw new Error('The registry changed after this transaction; rollback stopped to preserve later decisions.');
  writeRegistry(before, home, startingRevision);
  return { transaction, restored: before.skills.length };
}
