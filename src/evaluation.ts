import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { resolveSkills, resolveSkillsForEvaluation, type RequiredSkillSelector } from './resolver.js';
import { readRegistry, skillPermissions } from './store.js';
import type { SkillToolTrace } from './store.js';
import type { SkillRecord } from './types.js';

export type ResolverEvalCase = { task: string; expected: string | string[] | null; requiredSkills?: RequiredSkillSelector[] };

type ResolverEvalCaseResult = ResolverEvalCase & {
  selected: string[];
  missingExpected: string[];
  precisionAtK: number | null;
  recallAtK: number | null;
  resolutionStatus: string;
  result: 'top-1' | 'top-k' | 'miss' | 'false-positive' | 'correct-none' | 'skipped-missing' | 'required-unavailable';
};

type ResolverEvalResult = {
  total: number;
  evaluated: number;
  skippedMissing: number;
  requiredUnavailable: number;
  top1: number;
  topK: number;
  topKLimit: number;
  precisionAtK: number;
  recallAtK: number;
  missingExpected: number;
  negativeFalsePositives: number;
  cases: ResolverEvalCaseResult[];
};

function parseCases(value: unknown): ResolverEvalCase[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 500) throw new Error('Evaluation data must contain 1–500 cases.');
  return value.map((item, index) => {
    const expected = item && typeof item === 'object' ? item.expected : undefined;
    const validName = (name: unknown): name is string => typeof name === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);
    if (!item || typeof item !== 'object' || typeof item.task !== 'string' || !item.task.trim() || item.task.length > 2000 || !(expected === null || validName(expected) || (Array.isArray(expected) && expected.length > 0 && expected.length <= 20 && expected.every(validName)))) throw new Error(`Invalid resolver evaluation case ${index + 1}.`);
    const requiredSkills = item.requiredSkills;
    if (requiredSkills !== undefined && (!Array.isArray(requiredSkills) || requiredSkills.length < 1 || requiredSkills.length > 10 || requiredSkills.some((selector: unknown) => typeof selector !== 'string' && (!selector || typeof selector !== 'object' || Array.isArray(selector))))) throw new Error(`Invalid resolver evaluation case ${index + 1}.`);
    return { task: item.task.trim(), expected: Array.isArray(expected) ? [...new Set(expected)] : expected, ...(requiredSkills ? { requiredSkills: requiredSkills as RequiredSkillSelector[] } : {}) };
  });
}

export function evaluateResolver(cases: unknown, options: { home?: string; top?: number; candidateIds?: string[] } = {}): ResolverEvalResult {
  const inputs = parseCases(cases);
  const topKLimit = Math.max(1, Math.min(5, options.top ?? 5));
  const registry = readRegistry(options.home);
  const candidateIds = options.candidateIds ?? [];
  if (candidateIds.length > 5 || new Set(candidateIds).size !== candidateIds.length || candidateIds.some(id => !registry.skills.some(skill => skill.id === id && skill.runtimeTrust === 'untrusted'))) throw new Error('Evaluation candidates must be existing, runtime-untrusted skill IDs (up to five).');
  const provisionalNames = registry.skills.filter(skill => candidateIds.includes(skill.id)).map(skill => skill.name);
  const names = new Set([...registry.skills.filter((skill: SkillRecord) => skill.runtimeTrust === 'trusted' && skill.trustHash === skill.sha256 && skillPermissions(skill, options.home, registry.trustPolicy).instructionLoading).map(skill => skill.name), ...provisionalNames]);
  let evaluated = 0;
  let skippedMissing = 0;
  let requiredUnavailable = 0;
  let top1 = 0;
  let topK = 0;
  let precisionAtKTotal = 0;
  let recallAtKTotal = 0;
  let missingExpected = 0;
  let negativeFalsePositives = 0;
  const results = inputs.map(input => {
    const resolveOptions = { ...(options.home ? { home: options.home } : {}), maxCandidates: topKLimit, ...(input.requiredSkills ? { requiredSkills: input.requiredSkills } : {}) };
    const resolved = candidateIds.length ? resolveSkillsForEvaluation(input.task, candidateIds, resolveOptions) : resolveSkills(input.task, resolveOptions);
    const selected = resolved.skills.map(skill => skill.name);
    if (input.expected === null) {
      const falsePositive = selected.length > 0;
      if (falsePositive) negativeFalsePositives++;
      return { ...input, selected, missingExpected: [], precisionAtK: null, recallAtK: null, resolutionStatus: resolved.resolutionStatus, result: falsePositive ? 'false-positive' as const : 'correct-none' as const };
    }
    const expected = Array.isArray(input.expected) ? input.expected : [input.expected];
    const availableExpected = expected.filter(name => names.has(name));
    const unavailableExpected = expected.filter(name => !names.has(name));
    missingExpected += unavailableExpected.length;
    if (!availableExpected.length && !input.requiredSkills) {
      skippedMissing++;
      return { ...input, selected, missingExpected: unavailableExpected, precisionAtK: null, recallAtK: null, resolutionStatus: resolved.resolutionStatus, result: 'skipped-missing' as const };
    }
    evaluated++;
    const hits = selected.filter(name => availableExpected.includes(name)).length;
    const precisionAtK = hits / topKLimit;
    const recallAtK = hits / (availableExpected.length || (input.requiredSkills ? Math.max(1, unavailableExpected.length) : availableExpected.length));
    precisionAtKTotal += precisionAtK;
    recallAtKTotal += recallAtK;
    const firstRelevant = selected[0] !== undefined && availableExpected.includes(selected[0]);
    if (firstRelevant) top1++;
    if (hits) topK++;
    const requiredMiss = !!input.requiredSkills && resolved.resolutionStatus === 'required-unavailable';
    if (requiredMiss) requiredUnavailable++;
    return { ...input, selected, missingExpected: unavailableExpected, precisionAtK, recallAtK, resolutionStatus: resolved.resolutionStatus, result: requiredMiss ? 'required-unavailable' as const : firstRelevant ? 'top-1' as const : hits ? 'top-k' as const : 'miss' as const };
  });
  const average = (total: number): number => evaluated ? Math.round(total / evaluated * 10_000) / 10_000 : 0;
  return { total: inputs.length, evaluated, skippedMissing, requiredUnavailable, top1, topK, topKLimit, precisionAtK: average(precisionAtKTotal), recallAtK: average(recallAtKTotal), missingExpected, negativeFalsePositives, cases: results };
}

export function evaluateResolverFile(path: string, options: { home?: string; top?: number; candidateIds?: string[] } = {}): ReturnType<typeof evaluateResolver> {
  let value: unknown;
  try {
    if (statSync(resolve(path)).size > 1_000_000) throw new Error('Evaluation JSON exceeds the 1 MB limit.');
    value = JSON.parse(readFileSync(resolve(path), 'utf8'));
  } catch (error) { throw new Error(`Could not read evaluation JSON: ${error instanceof Error ? error.message : 'unknown error'}`); }
  return evaluateResolver(value, options);
}

export type AnswerChecks = { mustContain?: string[]; mustNotContain?: string[] };
export type AnswerCheckResult = { status: 'pass' | 'fail' | 'not-evaluated'; failedMustContain: string[]; matchedMustNotContain: string[] };
export function validateAnswerChecks(value: unknown): AnswerChecks {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.entries(value).some(([key, terms]) => !['mustContain', 'mustNotContain'].includes(key) || !Array.isArray(terms) || terms.length > 10 || terms.some(term => typeof term !== 'string' || !term.trim() || term.length > 200))) throw new Error('Invalid answer checks.');
  return value as AnswerChecks;
}
export function evaluateAnswerChecks(answer: string | undefined, checks?: AnswerChecks): AnswerCheckResult {
  if (answer === undefined || !checks) return { status: 'not-evaluated', failedMustContain: [], matchedMustNotContain: [] };
  const text = answer.toLocaleLowerCase();
  const failedMustContain = (checks.mustContain ?? []).filter(term => !text.includes(term.toLocaleLowerCase()));
  const matchedMustNotContain = (checks.mustNotContain ?? []).filter(term => text.includes(term.toLocaleLowerCase()));
  return { status: failedMustContain.length || matchedMustNotContain.length ? 'fail' : 'pass', failedMustContain, matchedMustNotContain };
}
export type SkillPackageIdentity = { logicalId: string; contentId: string };
export type SkillUseEvalCase = { caseId: string; task: string; expectedSkills: string[]; expectedPackages?: (SkillPackageIdentity | { anyOf: SkillPackageIdentity[] })[]; expectedResources?: { skill: string; path: string }[]; outcome?: 'pass' | 'fail'; answerChecks?: AnswerChecks };
export type SkillUseEvalResult = { total: number; passed: number; fullyPassed: number; outcomes: { evaluated: number; passed: number; passRate: number }; cases: { caseId: string; runId?: string; harnesses: string[]; budget: { usedTokens: number; limitTokens: number }; expectedSkills: string[]; expectedPackages: SkillUseEvalCase['expectedPackages']; observedSkills: { name: string; id: string; logicalId?: string }[]; missingSkills: string[]; unexpectedSkills: string[]; missingPackages: (SkillPackageIdentity | { anyOf: SkillPackageIdentity[] })[]; expectedResources: { skill: string; path: string }[]; observedResources: { skill: string; id: string; path: string }[]; missingResources: { skill: string; path: string }[]; outcome?: 'pass' | 'fail'; answerChecks: { status: 'pass' | 'fail' | 'not-evaluated'; failedMustContain: string[]; matchedMustNotContain: string[] }; status: 'pass' | 'missing-trace' | 'tool-failure' | 'ambiguous-trace' | 'skill-mismatch' | 'resource-mismatch' }[] };

function parseSkillUseCases(value: unknown): SkillUseEvalCase[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) throw new Error('Skill-use evaluation data must contain 1–100 cases.');
  const ids = new Set<string>();
  return value.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`Invalid skill-use evaluation case ${index + 1}.`);
    const row = item as Record<string, unknown>;
    const expectedSkills = row.expectedSkills;
    const expectedPackages = row.expectedPackages ?? [];
    const validIdentity = (value: unknown): value is SkillPackageIdentity => !!value && typeof value === 'object' && !Array.isArray(value) && /^pkg--[a-f0-9]{32}$/.test(String((value as Record<string, unknown>).logicalId ?? '')) && /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(String((value as Record<string, unknown>).contentId ?? ''));
    const validExpectedPackage = (value: unknown): value is SkillPackageIdentity | { anyOf: SkillPackageIdentity[] } => validIdentity(value) || !!value && typeof value === 'object' && !Array.isArray(value) && Array.isArray((value as { anyOf?: unknown }).anyOf) && ((value as { anyOf: unknown[] }).anyOf.length > 0) && ((value as { anyOf: unknown[] }).anyOf.length <= 5) && ((value as { anyOf: unknown[] }).anyOf.every(validIdentity));
    if (typeof row.caseId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(row.caseId) || ids.has(row.caseId) || typeof row.task !== 'string' || !row.task.trim() || row.task.length > 2000 || !Array.isArray(expectedSkills) || expectedSkills.length > 5 || expectedSkills.some((name: unknown) => typeof name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) || new Set(expectedSkills).size !== expectedSkills.length || !Array.isArray(expectedPackages) || expectedPackages.length > 5 || expectedPackages.some((item: unknown) => !validExpectedPackage(item)) || row.outcome !== undefined && !['pass', 'fail'].includes(String(row.outcome))) throw new Error(`Invalid skill-use evaluation case ${index + 1}.`);
    ids.add(row.caseId);
    const expectedResources = row.expectedResources ?? [];
    if (!Array.isArray(expectedResources) || expectedResources.length > 20 || expectedResources.some((item: unknown) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return true;
      const resource = item as Record<string, unknown>;
      return typeof resource.skill !== 'string' || !expectedSkills.includes(resource.skill) || typeof resource.path !== 'string' || !resource.path || resource.path.includes('\\') || resource.path.startsWith('/') || resource.path.split('/').some((part: string) => !part || part === '.' || part === '..');
    })) throw new Error(`Invalid expected resource in skill-use evaluation case ${index + 1}.`);
    const answerChecks = row.answerChecks;
    if (answerChecks !== undefined) {
      try { validateAnswerChecks(answerChecks); }
      catch { throw new Error(`Invalid answer checks in skill-use evaluation case ${index + 1}.`); }
    }
    return { caseId: row.caseId, task: row.task.trim(), expectedSkills: expectedSkills as string[], ...(expectedPackages.length ? { expectedPackages: expectedPackages as NonNullable<SkillUseEvalCase['expectedPackages']> } : {}), expectedResources: expectedResources.map(item => { const resource = item as { skill: string; path: string }; return { skill: resource.skill, path: resource.path }; }), ...(row.outcome ? { outcome: row.outcome as 'pass' | 'fail' } : {}), ...(answerChecks ? { answerChecks: answerChecks as AnswerChecks } : {}) };
  });
}

export function evaluateSkillUse(casesValue: unknown, tracesValue: unknown, answers: ReadonlyMap<string, string> = new Map()): SkillUseEvalResult {
  const cases = parseSkillUseCases(casesValue);
  if (!Array.isArray(tracesValue) || tracesValue.length > 2000) throw new Error('Skill-use traces must be an array with at most 2,000 records.');
  const traces = tracesValue.filter((trace): trace is SkillToolTrace => !!trace && typeof trace === 'object' && typeof trace.runId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(trace.runId) && typeof trace.caseId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(trace.caseId) && typeof trace.harness === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(trace.harness) && typeof trace.tool === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(trace.tool) && Array.isArray(trace.skillIds) && trace.skillIds.every((id: unknown) => typeof id === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id)) && typeof trace.success === 'boolean' && Number.isSafeInteger(trace.budgetUsedTokens) && trace.budgetUsedTokens >= 0 && Number.isSafeInteger(trace.budgetLimitTokens) && trace.budgetLimitTokens > 0 && trace.budgetUsedTokens <= trace.budgetLimitTokens && (trace.resourcePath === undefined || (typeof trace.resourcePath === 'string' && trace.resourcePath.length <= 240 && !trace.resourcePath.includes('\\') && !trace.resourcePath.startsWith('/') && !trace.resourcePath.split('/').some((part: string) => !part || part === '.' || part === '..'))));
  const results = cases.map(input => {
    const records = traces.filter(trace => trace.caseId === input.caseId);
    const runIds = [...new Set(records.map(trace => trace.runId))];
    const relevant = records.filter(trace => trace.success);
    const loaded = new Map<string, { name: string; logicalId?: string }>();
    const resources = new Map<string, {skill: string;id:string;path:string}>();
    const deliveries = new Map<string, { kind: string; id: string; name: string; logicalId?: string; path?: string; total: number; ranges: [number, number][] }>();
    for (const trace of relevant) {
      const delivery = trace.delivery;
      if (!delivery || !Number.isSafeInteger(delivery.offset) || !Number.isSafeInteger(delivery.deliveredCharacters) || !Number.isSafeInteger(delivery.totalCharacters) || delivery.offset < 0 || delivery.deliveredCharacters < 0 || delivery.offset + delivery.deliveredCharacters > delivery.totalCharacters) continue;
      const key = `${delivery.kind}\0${delivery.logicalId ?? ''}\0${delivery.skillId}\0${delivery.path ?? ''}\0${delivery.sha256}`;
      const entry = deliveries.get(key) ?? { kind: delivery.kind, id: delivery.skillId, name: delivery.skillId.split('--')[0] ?? delivery.skillId, ...(delivery.logicalId ? { logicalId: delivery.logicalId } : {}), ...(delivery.path ? { path: delivery.path } : {}), total: delivery.totalCharacters, ranges: [] };
      if (entry.total !== delivery.totalCharacters) continue;
      entry.ranges.push([delivery.offset, delivery.offset + delivery.deliveredCharacters]);
      deliveries.set(key, entry);
    }
    for (const item of deliveries.values()) {
      const ranges = item.ranges.sort((a, b) => a[0] - b[0]);
      let end = 0;
      for (const [from, to] of ranges) { if (from > end) break; end = Math.max(end, to); }
      const complete = item.total === 0 || end === item.total;
      if (complete && (item.kind === 'instructions' || item.kind === 'package')) loaded.set(`${item.logicalId ?? ''}\0${item.id}`, { name: item.name, ...(item.logicalId ? { logicalId: item.logicalId } : {}) });
      if (complete && item.kind === 'resource' && item.path) resources.set(`${item.id}\0${item.path}`, { skill: item.name, id: item.id, path: item.path });
    }
    const expected = new Set(input.expectedSkills);
    const observedSkills = [...loaded].map(([key, value]) => ({ ...value, id: key.split('\0').at(-1)! }));
    const missingSkills = input.expectedSkills.filter(name => !observedSkills.some(skill => skill.name === name));
    const unexpectedSkills = observedSkills.filter(skill => !expected.has(skill.name)).map(skill => skill.name);
    const expectedPackages = input.expectedPackages ?? [];
    const missingPackages = expectedPackages.filter(item => {
      const alternatives = 'anyOf' in item ? item.anyOf : [item];
      return !alternatives.some(identity => observedSkills.some(skill => skill.id === identity.contentId && skill.logicalId === identity.logicalId));
    });
    const expectedResources = input.expectedResources ?? [];
    const observedResources = [...resources.values()];
    const missingResources = expectedResources.filter(resource => !observedResources.some(observed => observed.skill === resource.skill && observed.path === resource.path));
    const harnesses = [...new Set(relevant.map(trace => trace.harness))].sort();
    const status: SkillUseEvalResult['cases'][number]['status'] = runIds.length === 0 ? 'missing-trace' : runIds.length > 1 ? 'ambiguous-trace' : !relevant.length ? 'tool-failure' : missingSkills.length || unexpectedSkills.length || missingPackages.length ? 'skill-mismatch' : missingResources.length ? 'resource-mismatch' : 'pass';
    const budgetUsedTokens = records.reduce((maximum, trace) => Math.max(maximum, trace.budgetUsedTokens), 0);
    const budgetLimitTokens = records.reduce((maximum, trace) => Math.max(maximum, trace.budgetLimitTokens), 0);
    const answer = answers.get(input.caseId);
    const answerChecks = evaluateAnswerChecks(answer, input.answerChecks);
    return { caseId: input.caseId, ...(runIds.length === 1 ? { runId: runIds[0] } : {}), harnesses, budget: { usedTokens: budgetUsedTokens, limitTokens: budgetLimitTokens }, expectedSkills: input.expectedSkills, expectedPackages: input.expectedPackages, observedSkills, missingSkills, unexpectedSkills: [...new Set(unexpectedSkills)], missingPackages, expectedResources, observedResources, missingResources, ...(input.outcome ? { outcome: input.outcome } : {}), answerChecks, status };
  });
  const outcomes = results.filter(item => item.outcome !== undefined);
  const outcomePasses = outcomes.filter(item => item.outcome === 'pass').length;
  return { total: results.length, passed: results.filter(item => item.status === 'pass').length, fullyPassed: results.filter(item => item.status === 'pass' && (!cases.find(input => input.caseId === item.caseId)?.answerChecks || item.answerChecks.status === 'pass')).length, outcomes: { evaluated: outcomes.length, passed: outcomePasses, passRate: outcomes.length ? Math.round(outcomePasses / outcomes.length * 10_000) / 10_000 : 0 }, cases: results };
}

export async function runSkillUseEvaluation(casesValue: unknown, run: (input: Pick<SkillUseEvalCase, 'caseId' | 'task'>) => Promise<{ answer: string; traces: SkillToolTrace[] }>): Promise<SkillUseEvalResult> {
  const cases = parseSkillUseCases(casesValue);
  const answers = new Map<string, string>();
  const traces: SkillToolTrace[] = [];
  for (const { caseId, task } of cases) {
    const result = await run({ caseId, task });
    if (typeof result.answer !== 'string' || result.answer.length > 100_000 || !Array.isArray(result.traces)) throw new Error(`Invalid harness result for case ${caseId}.`);
    answers.set(caseId, result.answer);
    traces.push(...result.traces);
    if (traces.length > 2000) throw new Error('Skill-use evaluation traces exceed 2,000 records.');
  }
  return evaluateSkillUse(cases, traces, answers);
}

export function evaluateSkillUseFiles(casesPath: string, tracesPath: string): SkillUseEvalResult {
  const readJson = (path: string): unknown => {
    try {
      const absolute = resolve(path);
      if (statSync(absolute).size > 1_000_000) throw new Error('JSON exceeds the 1 MB limit.');
      return JSON.parse(readFileSync(absolute, 'utf8')) as unknown;
    } catch (error) { throw new Error(`Could not read evaluation JSON: ${error instanceof Error ? error.message : 'unknown error'}`); }
  };
  return evaluateSkillUse(readJson(casesPath), readJson(tracesPath));
}
