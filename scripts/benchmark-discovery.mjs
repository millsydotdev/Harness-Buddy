import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { importSkills, scanSkills, trustSkill } from '../dist/skills.js';
import { resolveSkills } from '../dist/resolver.js';
import { readRegistry } from '../dist/store.js';

const cases = JSON.parse(readFileSync(new URL('./discovery-benchmark-cases.json', import.meta.url), 'utf8'));
const descriptions = {
  'code-review': ['code-review', 'Review TypeScript changes for correctness, behavioral regressions and risky edge cases.'],
  'research-synthesis': ['research-synthesis', 'Research a question using primary sources, compare evidence and write a sourced synthesis.'],
  'product-design': ['product-design', 'Critique product screen hierarchy, interaction flows, usability and interface behavior.'],
  'unit-testing': ['unit-testing', 'Write and improve focused unit tests for code paths, parsers and boundary conditions.'],
  'technical-writing': ['technical-writing', 'Write API documentation, user guides, examples, migration notes and compatibility references.'],
  'debugging': ['debugging', 'Diagnose intermittent failures, trace errors to root causes and verify targeted fixes.'],
  'security-audit': ['security-audit', 'Audit handlers and data flows for authorization, injection, secrets and exposure risks.'],
  'coding-workflow': ['coding-workflow', 'Implement a requested TypeScript feature while preserving existing interfaces and behavior.'],
  'api-helper': ['api-helper', 'Integrate REST APIs, configure clients and handle HTTP retries, timeouts and response errors.'],
  'visual-api-helper': ['api-helper', 'Design visual API documentation and examples for product integrations.']
};
const root = mkdtempSync(join(tmpdir(), 'skill-manager-discovery-benchmark-'));
const source = join(root, 'source');
mkdirSync(source);
try {
  for (const [folder, [name, description]] of Object.entries(descriptions)) {
    const container = join(source, folder);
    const path = join(container, name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\nSynthetic benchmark instructions for ${name}.\n`);
  }
  mkdirSync(join(source, 'security-audit', 'security-audit', 'references'), { recursive: true });
  writeFileSync(join(source, 'security-audit', 'security-audit', 'references', 'security-checklist.md'), 'Review token handling, storage and data exposure.\n');
  const home = join(root, 'library');
  const roots = Object.keys(descriptions).map(folder => ({ path: join(source, folder), harness: 'benchmark' }));
  const imported = importSkills(scanSkills(source, roots), home).skills;
  imported.forEach(skill => trustSkill(skill.id, home));
  const byName = new Map(imported.map(skill => [skill.name, skill]));
  const registry = readRegistry(home);
  const latencies = [];
  let top1 = 0, top5Recall = 0, precision = 0, falsePositiveCases = 0, correctNoMatch = 0, noMatchMisses = 0;
  for (const input of cases) {
    const started = performance.now();
    const selected = resolveSkills(input.task, { home, maxCandidates: 5 }).skills;
    latencies.push(performance.now() - started);
    const names = selected.map(skill => skill.name);
    if (input.expected === null) {
      if (names.length) falsePositiveCases++;
      else correctNoMatch++;
      continue;
    }
    const expected = input.expected;
    const hits = names.filter(name => expected.includes(name)).length;
    if (!names.length) noMatchMisses++;
    if (names[0] && expected.includes(names[0])) top1++;
    top5Recall += hits / expected.length;
    precision += hits / Math.max(1, names.length);
  }
  latencies.sort((a, b) => a - b);
  const relevantCases = cases.filter(item => item.expected !== null).length;
  assert.equal(registry.skills.length, Object.keys(descriptions).length);
  const result = {
    corpus: 'synthetic, owner-labeled, fixed before measurement',
    cases: cases.length,
    skills: registry.skills.length,
    metrics: {
      top1Recall: top1 / relevantCases,
      top5Recall: top5Recall / relevantCases,
      precision: precision / relevantCases,
      falsePositiveCases,
      correctNoMatch,
      noMatchMisses,
      candidateLatencyP50Ms: Math.round(latencies[Math.floor(latencies.length * 0.5)] * 100) / 100,
      candidateLatencyP95Ms: Math.round(latencies[Math.ceil(latencies.length * 0.95) - 1] * 100) / 100,
      nativeDescriptionAvailability: [...byName.values()].filter(skill => !!skill.description).length / byName.size,
      requiredDependencyCoverage: 'not measured by this discovery-only harness; dependency closure has a separate packed fixture',
      completeResourceDelivery: 'not measured by this discovery-only harness; paging and permission have separate tests',
      incorrectSkillUseReporting: 'not inferred from resolver output; versioned activity tests cover it'
    },
    proposedTop5RecallTarget: 0.95,
    targetMet: top5Recall / relevantCases >= 0.95
  };
  console.log(JSON.stringify(result, null, 2));
} finally { rmSync(root, { recursive: true, force: true }); }
