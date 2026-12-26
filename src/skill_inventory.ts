import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { capabilitySupport, type NativeHarness } from './capabilities.js';
import { harnessStatus } from './harness.js';
import { runtimeEligibility } from './lifecycle-state.js';
import { scanSkills } from './skills.js';
import { dataHome, readRegistry, searchIndex, skillPermissions } from './store.js';
import type { DiscoveredSkill, Registry, ScanResult } from './types.js';

const nativeHarnesses: NativeHarness[] = ['codex', 'claude', 'gemini', 'opencode', 'antigravity', 'pi', 'cursor', 'goose', 'freebuff'];
const idFor = (skill: DiscoveredSkill): string => `${skill.name}--${skill.sha256.slice(0, 16)}`;
const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function skillInventoryReport(scan: ScanResult = scanSkills(), registry: Registry = readRegistry(), home = dataHome()) {
  const byHash = new Map(registry.skills.map(skill => [skill.sha256, skill]));
  const byName = new Map<string, typeof registry.skills>();
  for (const skill of registry.skills) byName.set(skill.name, [...(byName.get(skill.name) ?? []), skill]);
  const harnesses = harnessStatus().map(row => ({
    id: row.id,
    detected: row.detected,
    connected: row.connected,
    liveVerified: row.verified,
    skillSupport: nativeHarnesses.includes(row.id as NativeHarness) ? capabilitySupport('skill', row.id as NativeHarness) : 'unsupported'
  }));
  const seen = new Set<string>();
  const packages = scan.skills.map(skill => {
    const registered = byHash.get(skill.sha256);
    const sameName = byName.get(skill.name) ?? [];
    const duplicate = seen.has(skill.sha256);
    seen.add(skill.sha256);
    return {
      id: idFor(skill), name: skill.name, description: skill.description, sha256: skill.sha256,
      harness: skill.harness, path: skill.path,
      state: !skill.valid ? 'invalid' : duplicate ? 'duplicate' : registered ? 'managed' : sameName.length ? 'changed' : 'new',
      valid: skill.valid, errors: skill.errors,
      registeredId: registered?.id ?? sameName[0]?.id
    };
  });
  const missingSources = registry.skills.flatMap(skill => skill.sources.filter(source => source.rootPath && scan.roots.some(root => root.path === source.rootPath && root.exists) && !existsSync(source.path)).map(source => ({ id: skill.id, name: skill.name, harness: source.harness })));
  const alerts = [
    ...packages.filter(item => ['new', 'changed', 'invalid', 'duplicate'].includes(item.state)).map(item => ({ kind: item.state, id: item.id, name: item.name, sha256: item.sha256 })),
    ...missingSources.map(source => ({ kind: 'source-missing', id: source.id, name: source.name, sha256: '' })),
    ...scan.inaccessible.map((path, index) => ({ kind: 'inaccessible', id: `root-${index}`, name: path, sha256: '' }))
  ];
  return {
    schemaVersion: 1,
    complete: scan.complete,
    counts: {
      discovered: packages.length,
      new: packages.filter(item => item.state === 'new').length,
      changed: packages.filter(item => item.state === 'changed').length,
      invalid: packages.filter(item => item.state === 'invalid').length,
      duplicates: packages.filter(item => item.state === 'duplicate').length,
      inaccessibleRoots: scan.inaccessible.length,
      missingSources: missingSources.length
    },
    roots: scan.roots,
    inaccessible: scan.inaccessible,
    incompleteReasons: scan.incompleteReasons,
    harnesses,
    packages,
    alerts
  };
}

const gapAreas = [
  { id: 'testing', title: 'Testing and test design', priority: 1, query: 'test-driven development testing test design integration tests', match: /^(?:tdd|testing|test-|unit-test|integration-test|software-test|qa(?:-|$))|(?:^|[-_])(?:tdd|test-driven|test-design|unit-test|integration-test|software-test)(?:$|[-_])|quality-assurance/i },
  { id: 'code-review', title: 'Code review', priority: 1, query: 'code review review changes pull request', match: /code-review|reviewer|review-agent|pull-request-review|typescript-review|pr-review/i },
  { id: 'debugging', title: 'Debugging and diagnosis', priority: 1, query: 'debugging diagnose bugs root cause', match: /debug|diagnos|bug-triage|root-cause|troubleshoot/i },
  { id: 'typescript-node', title: 'TypeScript and Node.js', priority: 1, query: 'TypeScript Node.js JavaScript CLI package development', match: /typescript|nodejs|node-js|javascript|npm-package|cli-development/i },
  { id: 'mcp-api', title: 'MCP servers and API design', priority: 2, query: 'MCP server protocol API design tools schemas', match: /mcp-server|model-context-protocol|api-design|api-development/i },
  { id: 'data-integrity', title: 'SQLite and data integrity', priority: 2, query: 'SQLite database transactions data integrity migration recovery', match: /sqlite|database|data-integrity|data-migration|transaction-recovery/i },
  { id: 'architecture', title: 'Architecture and refactoring', priority: 2, query: 'architecture design refactoring module boundaries', match: /architecture|architect|codebase-design|domain-model|refactor|system-design/i },
  { id: 'security', title: 'Security engineering', priority: 1, query: 'security threat modeling vulnerability review', match: /security|threat-model|secure-code|vulnerability|attack-path/i },
  { id: 'frontend', title: 'Frontend quality and accessibility', priority: 2, query: 'frontend UI accessibility responsive design', match: /frontend|front-end|ui-design|accessibility|responsive|product-design|web-performance|web-perf/i },
  { id: 'release', title: 'Release engineering and performance', priority: 3, query: 'release CI CD performance profiling observability', match: /release|deploy|devops|ci-cd|performance|observability|build-engineer/i }
];

export function skillGapReport(scan: ScanResult = scanSkills(), home = dataHome()) {
  const registry = readRegistry(home);
  const skills = new Map(registry.skills.map(skill => [skill.id, skill]));
  const local = scan.skills.filter(skill => skill.valid);
  const localNames = new Set(local.map(skill => skill.name.toLowerCase()));
  return {
    schemaVersion: 1,
    basis: 'Package-name matching against known local roots and manager catalogue metadata. Disk presence does not prove a harness has enabled a skill; recommendations do not acquire or trust packages.',
    areas: gapAreas.map(area => {
      const presentByName = new Map<string, { id: string; name: string; harnesses: Set<string> }>();
      for (const skill of local.filter(item => area.match.test(item.name))) {
        const present = presentByName.get(skill.name) ?? { id: idFor(skill), name: skill.name, harnesses: new Set<string>() };
        present.harnesses.add(skill.harness);
        presentByName.set(skill.name, present);
      }
      const candidates = searchIndex(area.query, 20, home).filter(item => area.match.test(item.name) && !localNames.has(item.name.toLowerCase())).slice(0, 5).map(item => {
        const skill = skills.get(item.id);
        const runtimeEligible = Boolean(skill && runtimeEligibility(registry, skill).eligible && skillPermissions(skill, home, registry.trustPolicy ?? { version: 1, skills: {} }).instructionLoading);
        return { id: item.id, name: item.name, description: item.description, runtimeEligible };
      });
      const present = [...presentByName.values()].slice(0, 5).map(item => ({ ...item, harnesses: [...item.harnesses] }));
      return { id: area.id, title: area.title, priority: area.priority, detected: presentByName.size > 0, present, candidates };
    })
  };
}

export function skillImportPlan(scan: ScanResult, candidateId: string, registry: Registry, revision: string) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(candidateId)) throw new Error('Candidate ID is invalid.');
  const candidate = scan.skills.find(skill => skill.valid && idFor(skill) === candidateId);
  if (!candidate) throw new Error('Candidate is unavailable or invalid; run scan again.');
  if (registry.skills.some(skill => skill.sha256 === candidate.sha256)) throw new Error('Candidate content is already managed.');
  const identity = { candidateId, sha256: candidate.sha256, path: candidate.path, rootPath: candidate.rootPath, revision };
  return { schemaVersion: 1, planId: digest(identity).slice(0, 24), candidateId, name: candidate.name, sha256: candidate.sha256, path: candidate.path, harness: candidate.harness, registryRevision: revision, permissionsGranted: false };
}

export async function watchSkillInventory(options: { intervalMs?: number; signal: AbortSignal; scan?: () => ScanResult; onChange: (report: ReturnType<typeof skillInventoryReport>, initial: boolean) => void | Promise<void> }): Promise<void> {
  const interval = options.intervalMs ?? 30_000;
  if (!Number.isSafeInteger(interval) || interval < 10) throw new Error('Watch interval must be at least 10 milliseconds.');
  let previous = new Set<string>();
  let initial = true;
  while (!options.signal.aborted) {
    const report = skillInventoryReport((options.scan ?? scanSkills)());
    if (options.signal.aborted) break;
    const current = new Set(report.alerts.map(alert => `${alert.kind}:${alert.id}:${alert.sha256}`));
    const added = initial ? report.alerts : report.alerts.filter(alert => !previous.has(`${alert.kind}:${alert.id}:${alert.sha256}`));
    if (added.length) await options.onChange({ ...report, alerts: added }, initial);
    previous = current;
    initial = false;
    if (options.signal.aborted) break;
    await new Promise<void>(resolve => {
      const finish = () => { clearTimeout(timer); options.signal.removeEventListener('abort', finish); resolve(); };
      const timer = setTimeout(finish, interval);
      options.signal.addEventListener('abort', finish, { once: true });
      if (options.signal.aborted) finish();
    });
  }
}
