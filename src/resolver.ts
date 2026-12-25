import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataHome, estimateTokens, readRegistryReadOnly, registryRevision, searchTrustedSkills } from './store.js';
import { getSkill, skillRoutingMetadataFromContent, trustedIndexedSkill, trustedSkillResourcePaths } from './skills.js';
import { localVectorCandidateScores } from './vector_search.js';
import { performance } from 'node:perf_hooks';
import semver from 'semver';
import { createDependencyCatalog, resolveDependencyPlanFromCatalog, type DependencyPlanResult } from './dependency_service.js';
import type { DependencyLimits, DependencyRoot } from './dependencies.js';
import type { PackageVersionRecord, Registry } from './types.js';
import { runtimeEligibility } from './lifecycle-state.js';

export type RequiredSkillSelector = string | DependencyRoot;
export type RequiredSkillResult = { selector: RequiredSkillSelector; status: 'exact-verified' | 'required-unavailable'; contentId?: string; logicalId?: string; version?: string | null; reason?: string };
export type ResolveOptions = { harness?: string; budget?: number; maxCandidates?: number; maxRootCandidates?: number; dependencyLimits?: DependencyLimits; home?: string; cwd?: string; preferredIds?: string[]; pack?: string; requiredSkills?: RequiredSkillSelector[] };
export type ResolvedSkill = { id: string; logicalId?: string; namespace?: string; version?: string | null; contentHash?: string; name: string; score: number; estimatedTokens: number; reasons: string[]; dependencies: string[]; dependencyEdges: { logicalId: string; contentId: string; range?: string }[]; resourcePaths: string[]; role?: 'root' | 'required-dependency' | 'shared-dependency'; selected?: boolean; pinned?: boolean; required?: boolean; stage?: 'plan' | 'investigate' | 'implement' | 'verify' };
export type ResolveCandidate = { name: string; description?: string; namespace: string; logicalId: string; contentId: string; contentHash: string; version: string | null; score: number; reasons: string[]; selected: boolean; pinned: boolean; archived: boolean; runtimeEligible: boolean };

// IDs and namespaces are persisted identities, not locale-sensitive display text.
const compareIdentity = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0;
const compareCandidates = (a: ResolveCandidate, b: ResolveCandidate): number => b.score - a.score
  || compareIdentity(a.name, b.name) || compareIdentity(a.namespace, b.namespace)
  || compareIdentity(a.logicalId, b.logicalId) || compareIdentity(a.version ?? '', b.version ?? '')
  || compareIdentity(a.contentId, b.contentId);

function candidateRank(item: ResolveCandidate, resolvedRoots?: ReadonlySet<string>): number {
  return (item.runtimeEligible ? 8 : 0) + (item.selected ? 4 : 0) + (item.pinned ? 2 : 0) + (item.archived ? 0 : 1) + (resolvedRoots?.has(`${item.logicalId}\0${item.contentId}`) ? 1 : 0);
}

/** Keep one display candidate per skill name, preferring the runtime-trusted or active copy. */
export function uniqueResolveCandidates(candidates: ResolveCandidate[], resolvedRoots: ReadonlySet<string>): ResolveCandidate[] {
  const order = new Map(candidates.map((item, index) => [item, index]));
  const ranked = [...candidates].sort((a, b) => candidateRank(b, resolvedRoots) - candidateRank(a, resolvedRoots) || order.get(a)! - order.get(b)!);
  const seen = new Set<string>();
  return ranked.filter(candidate => {
    if (seen.has(candidate.name)) return false;
    seen.add(candidate.name);
    return true;
  });
}

function dedupeContentBoundCandidates(candidates: ResolveCandidate[]): ResolveCandidate[] {
  const byContent = new Map<string, number>();
  const result: ResolveCandidate[] = [];
  for (const candidate of candidates) {
    const contentBound = candidate.namespace.startsWith('local:') || candidate.namespace.startsWith('unknown:');
    if (!contentBound) { result.push(candidate); continue; }
    const key = `${candidate.name}\0${candidate.contentHash}`;
    const index = byContent.get(key);
    if (index === undefined) { byContent.set(key, result.length); result.push(candidate); continue; }
    if (candidateRank(candidate) > candidateRank(result[index]!)) result[index] = candidate;
  }
  return result;
}
type ResolveResult = { task: string; harness: string; budget: number; estimatedTokens: number; latencyMs: number; candidates: ResolveCandidate[]; candidatesTruncated: boolean; ambiguities: { displayName: string; logicalIds: string[]; contentIds: string[] }[]; resolutionStatus: 'exact-verified' | 'similar-only' | 'required-unavailable' | 'no-match'; recommendationStatus: 'similar-only' | 'none'; requirements: RequiredSkillResult[]; recommendations: ResolvedSkill[]; skills: ResolvedSkill[]; stages: { stage: 'plan' | 'investigate' | 'implement' | 'verify'; skills: string[] }[]; dependencyPlan: (DependencyPlanResult & { skippedRoots: { id: string; reason: string; conflicts: DependencyPlanResult['conflicts'] }[]; rootCandidatesTruncated: boolean }) | null };

const tokens = (value: string): string[] => [...new Set((value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(word => word.length > 1))];
const lowSignal = new Set((
  'a an and are as at be been being by can could did do does for from had has have how i if in into is it its may might me my no not of on one or our please should that the their them then there these this those to we what when where which who why will with would you your ' +
  'use using review draft plan create write writes writing written design test audit analyze analyse compare implement debug refactor explain summarize summarise research investigate outline build document secure improve suggest recommend check add continue extend finish fix update code small identify concise checklist cases reviewed command line data flow local reduce user brief about good name sound natural specific generic call action rewrite tell short codex skill skills resolver resolvers working work ' +
  'vs just wrong picking pick issues issue problem problems bug bugs error errors lots really actually some more most very like want need needs make get got still also even only all any every other another each both same different thing things stuff sort sorts kind kinds part parts way ways time times case example examples response responses output input calls right left bad best better new old full real live current existing whole entire single multi base mode modes type types tool tools app apps project projects file files folder settings config option options feature features system list item items group groups grouping break breaking chunk chunks step steps turn turns chat message session sessions agent agents hook hooks prompt prompts context source sources please thanks help wtf shit damn crap fucking ' +
  'run running non guide guides expert modern comprehensive complete pattern patterns standard standards template templates setup basic basics advanced simple fast safe clean practice practices custom default common core main auto automatic smart pro max plus helper helpers'
).split(' '));

const safeSuffixes = new Set(['s', 'es', 'ed', 'ing', 'er', 'ers', 'ion', 'ly', 'al', 'ic', 'y']);
const matches = (left: string, right: string): boolean => {
  if (left === right) return true;
  if (left.length < 4 || right.length < 4) return false;
  const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left];
  const diff = longer.length - shorter.length;
  if (diff <= 3 && longer.startsWith(shorter)) {
    const tail = longer.slice(shorter.length);
    if (safeSuffixes.has(tail)) return true;
  }
  // Handle silent-e / y->ies / -ize->-ization stems (e.g., optimize/optimization, serialize/serialization, query/queries)
  if (shorter.endsWith('e') && longer.startsWith(shorter.slice(0, -1))) {
    const tail = longer.slice(shorter.length - 1);
    if (['ed', 'ing', 'er', 'ers', 'ion', 'ation', 'ations'].includes(tail)) return true;
  }
  if (shorter.endsWith('y') && longer === `${shorter.slice(0, -1)}ies`) return true;
  if (shorter.length >= 6 && longer.length >= 6 && diff <= 5 && shorter.slice(0, -1) === longer.slice(0, shorter.length - 1)) {
    const tail = longer.slice(shorter.length - 1);
    if (['ation', 'ations', 'ing', 'ed', 'er', 'ers', 'ies', 'ity', 'ive', 'al'].includes(tail)) return true;
  }
  return false;
};

// Single-word generic English skill names must not get +100 exact-name bonus from ordinary prose.
const genericSingleWordSkillNames = new Set([
  'access', 'accessibility', 'animation', 'audit', 'benchmark', 'blueprint', 'brainstorming',
  'check', 'compositing', 'config', 'configure', 'council', 'crosspost', 'debug', 'design',
  'docs', 'documentation', 'export', 'grilling', 'guide', 'handoff', 'import', 'index',
  'input', 'layout', 'lint', 'loop', 'memory', 'mobile', 'notes', 'onboarding', 'plan',
  'profile', 'prototype', 'query', 'refactor', 'release', 'review', 'search', 'security',
  'settings', 'setup', 'state', 'sync', 'test', 'testing', 'ui', 'verify', 'workflow'
]);

type EcosystemGate = {
  id: string;
  skillPattern: RegExp;
  descPattern?: RegExp;
  promptPattern: RegExp;
  workspaceTags: string[];
};

const ecosystemGates: EcosystemGate[] = [
  {
    id: 'unreal-engine',
    skillPattern: /^(?:ue|unreal)-|^unreal$/i,
    descPattern: /\b(?:unreal\s+engine|ultra\s+dynamic\s+sky|metahuman|uobject|usavegame|unreal\s+insights|\.utrace)\b/i,
    promptPattern: /\b(?:unreal\s+engine|ue[45]|uproject|uobject|uproperty|ufunction|usavegame|niagara|metahuman|ultra\s+dynamic\s+sky|nanite|unreal\s+insights|\.utrace|umg|slate\s+ui|unreal\s+c\+\+|blueprint\s+(?:graph|class|actor|node))\b|(?:^|[\s`])ue-[a-z0-9-]+/i,
    workspaceTags: ['unreal']
  },
  {
    id: 'godot',
    skillPattern: /^(?:godot|gdscript|gdextension)-|^(?:beehave|limboai|popochiu|phantom-camera)$/i,
    descPattern: /\b(?:godot\s*[34]|gdscript|characterbody[23]d|animationtree|tilemaplayer|gdextension)\b/i,
    promptPattern: /\b(?:godot|gdscript|gdextension|characterbody[23]d|animationtree|tilemaplayer|navigationagent[23]d|beehave|limboai|popochiu|phantom[- ]camera|res:\/\/|\.tscn|\.tres)\b/i,
    workspaceTags: ['godot']
  },
  {
    id: 'react-native',
    skillPattern: /^(?:react-native|mobile-expo|expo)-/i,
    descPattern: /\b(?:react\s+native|expo\s+sdk|expo\s+router|metro\s+bundler)\b/i,
    promptPattern: /\b(?:react[- ]native|expo\b|nativewind|metro\s+bundler|cocoapods|xcode|ios\s+app|android\s+app|apk|ipa)\b/i,
    workspaceTags: ['react-native', 'expo']
  },
  {
    id: 'electron',
    skillPattern: /^(?:desktop-)?electron(?:-|$)/i,
    descPattern: /\belectron\s+\d|electron\s+forge|contextbridge\b/i,
    promptPattern: /\b(?:electron|electron-builder|electron\s+forge|contextbridge|ipcmain|ipcrenderer)\b/i,
    workspaceTags: ['electron']
  },
  {
    id: 'unity',
    skillPattern: /^unity-/i,
    promptPattern: /\b(?:unity\s*[36]|unity3d|monobehaviour|scriptableobject|prefab|ur[p]|hdrp)\b/i,
    workspaceTags: ['unity']
  },
  {
    id: 'blender',
    skillPattern: /^blender(?:-|$)|^geometry-nodes$/i,
    promptPattern: /\b(?:blender|bpy|geometry\s+nodes|eevee|cycles\s+render)\b/i,
    workspaceTags: ['blender']
  },
  {
    id: 'bioinformatics',
    skillPattern: /(?:^|-)ngs(?:-|$)|bioinformatics/i,
    promptPattern: /\b(?:ngs|fastq|bam|vcf|genomics|bioinformatics|sequencing)\b/i,
    workspaceTags: ['bioinformatics']
  },
  {
    id: 'react',
    skillPattern: /^react(?:-|$)/i,
    promptPattern: /\b(?:react|jsx|tsx|next\.?js|vite|frontend)\b/i,
    workspaceTags: ['react', 'nextjs']
  },
  {
    id: 'nextjs',
    skillPattern: /^next(?:js)?-/i,
    promptPattern: /\b(?:next\.?js|nextjs|app\s+router|rsc|server\s+actions?)\b/i,
    workspaceTags: ['nextjs']
  },
  {
    id: 'vue',
    skillPattern: /^(?:vue|nuxt)-/i,
    promptPattern: /\b(?:vue|nuxt|pinia|vitepress)\b/i,
    workspaceTags: ['vue']
  },
  {
    id: 'angular',
    skillPattern: /^angular-/i,
    promptPattern: /\b(?:angular|ngrx|rxjs)\b/i,
    workspaceTags: ['angular']
  },
  {
    id: 'svelte',
    skillPattern: /^svelte-/i,
    promptPattern: /\b(?:svelte|sveltekit)\b/i,
    workspaceTags: ['svelte']
  },
  {
    id: 'astro',
    skillPattern: /^astro-/i,
    promptPattern: /\b(?:astro|mdx\s+islands?)\b/i,
    workspaceTags: ['astro']
  },
  {
    id: 'laravel',
    skillPattern: /^laravel(?:-|$)/i,
    promptPattern: /\b(?:laravel|eloquent|artisan|blade\s+template|livewire)\b/i,
    workspaceTags: ['laravel']
  },
  {
    id: 'django',
    skillPattern: /^django(?:-|$)/i,
    promptPattern: /\b(?:django|queryset|drf|django\s+rest)\b/i,
    workspaceTags: ['django']
  },
  {
    id: 'springboot',
    skillPattern: /^(?:springboot|spring|quarkus)-/i,
    promptPattern: /\b(?:spring\s*boot|springboot|quarkus|maven|gradle|jakarta\s+ee|hibernate)\b/i,
    workspaceTags: ['java', 'spring']
  },
  {
    id: 'kotlin-android',
    skillPattern: /^(?:kotlin|android)-/i,
    promptPattern: /\b(?:kotlin|jetpack\s+compose|android\s+studio|gradle\s+kotlin|adb)\b/i,
    workspaceTags: ['kotlin', 'android']
  },
  {
    id: 'wordpress',
    skillPattern: /^wordpress(?:-|$)/i,
    promptPattern: /\b(?:wordpress|wpgraphql|woocommerce|acf\s+pro|faust\.js)\b/i,
    workspaceTags: ['wordpress']
  },
  {
    id: 'shopify',
    skillPattern: /^shopify(?:-|$)/i,
    promptPattern: /\b(?:shopify|liquid\s+template|storefront\s+api)\b/i,
    workspaceTags: ['shopify']
  },
  {
    id: 'doku',
    skillPattern: /^doku(?:-|$)/i,
    promptPattern: /\b(?:doku|jokul|qris)\b/i,
    workspaceTags: ['doku']
  },
  {
    id: 'threejs-webxr',
    skillPattern: /^(?:threejs|webxr|web-3d)-/i,
    promptPattern: /\b(?:three\.?js|babylon\.?js|react[- ]three[- ]fiber|r3f|webxr|webgl|glsl|shader)\b/i,
    workspaceTags: ['threejs']
  },
  {
    id: 'web3',
    skillPattern: /^(?:blockchain|web3|solidity)-/i,
    promptPattern: /\b(?:web3|solidity|wagmi|viem|ethers\.js|smart\s+contract|evm|blockchain|erc-?20)\b/i,
    workspaceTags: ['web3']
  },
  {
    id: 'healthcare',
    skillPattern: /^healthcare(?:-|$)/i,
    promptPattern: /\b(?:hipaa|fhir|hl7|ehr|clinical|healthcare|medical\s+record)\b/i,
    workspaceTags: ['healthcare']
  }
];

const workspaceStackCache = new Map<string, { at: number; tags: Set<string> }>();

function detectWorkspaceStack(cwd?: string): Set<string> {
  if (!cwd) return new Set();
  const cached = workspaceStackCache.get(cwd);
  if (cached && Date.now() - cached.at < 30_000) return cached.tags;
  const tags = new Set<string>();
  try {
    if (existsSync(cwd)) {
      const entries = readdirSync(cwd);
      if (entries.some(name => name.endsWith('.uproject'))) tags.add('unreal');
      if (existsSync(join(cwd, 'project.godot'))) tags.add('godot');
      if (existsSync(join(cwd, 'Cargo.toml')) || existsSync(join(cwd, 'src-tauri', 'Cargo.toml'))) tags.add('rust');
      if (existsSync(join(cwd, 'src-tauri', 'tauri.conf.json')) || existsSync(join(cwd, 'tauri.conf.json'))) tags.add('tauri');
      if (existsSync(join(cwd, 'tsconfig.json'))) tags.add('typescript');
      if (existsSync(join(cwd, 'pyproject.toml')) || existsSync(join(cwd, 'requirements.txt'))) tags.add('python');
      if (existsSync(join(cwd, 'go.mod'))) tags.add('golang');
      if (existsSync(join(cwd, 'Dockerfile'))) tags.add('docker');
      if (existsSync(join(cwd, 'artisan')) && existsSync(join(cwd, 'composer.json'))) tags.add('laravel');
      if (existsSync(join(cwd, 'manage.py'))) tags.add('django');
      if (existsSync(join(cwd, 'pom.xml')) || existsSync(join(cwd, 'build.gradle')) || existsSync(join(cwd, 'build.gradle.kts'))) tags.add('java');
      const pkgPath = join(cwd, 'package.json');
      if (existsSync(pkgPath)) {
        tags.add('node');
        try {
          const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
          const deps = { ...pkg.dependencies, ...pkg.devDependencies };
          if ('react' in deps) tags.add('react');
          if ('next' in deps) tags.add('nextjs');
          if ('vue' in deps || 'nuxt' in deps) tags.add('vue');
          if ('svelte' in deps) tags.add('svelte');
          if ('tailwindcss' in deps) tags.add('tailwind');
          if ('typescript' in deps) tags.add('typescript');
          if ('@tauri-apps/api' in deps || '@tauri-apps/cli' in deps) tags.add('tauri');
          if ('electron' in deps) tags.add('electron');
          if ('react-native' in deps) tags.add('react-native');
          if ('expo' in deps) tags.add('expo');
          if ('three' in deps || '@react-three/fiber' in deps) tags.add('threejs');
          if ('playwright' in deps || '@playwright/test' in deps) tags.add('playwright');
        } catch { /* ignore invalid package.json */ }
      }
    }
  } catch { /* ignore unreadable cwd */ }
  workspaceStackCache.set(cwd, { at: Date.now(), tags });
  return tags;
}

function blockedByEcosystemGate(skillName: string, skillDescription: string, task: string, workspaceTags: Set<string>): boolean {
  for (const gate of ecosystemGates) {
    const belongsToEcosystem = gate.skillPattern.test(skillName) || (gate.descPattern ? gate.descPattern.test(skillDescription) : false);
    if (!belongsToEcosystem) continue;
    const workspaceMatches = gate.workspaceTags.some(tag => workspaceTags.has(tag));
    if (workspaceMatches || gate.promptPattern.test(task)) return false;
    return true;
  }
  return false;
}

const taskTerms = (task: string): string[] => {
  const terms = tokens(task).filter(term => !lowSignal.has(term) && !/^\d+$/u.test(term));
  if (/\b(?:accessible|accessibility|a11y|wcag|screen reader|keyboard navigation)\b/i.test(task)) terms.push('accessibility', 'accessible', 'a11y', 'wcag', 'keyboard', 'screen', 'reader');
  if (/\b(?:front[ -]?end|landing page|website|user interface|ui design)\b/i.test(task)) terms.push('frontend', 'landing', 'website', 'interface');
  if (/\b(?:headlines?|call to action|ctas?|taglines?|copywriting|brand voice)\b/i.test(task)) terms.push('copywriting', 'copy', 'headline', 'tone', 'voice', 'cta');
  if (/\b(?:password reset|account recovery|token handling|abuse paths?)\b/i.test(task)) terms.push('security', 'authentication', 'threat');
  if (/\b(?:rag|retrieval[ -]augmented generation)\b/i.test(task)) terms.push('retrieval', 'vector', 'embedding', 'semantic');
  if (/\b(?:dockerfile|docker-compose|container(?:ize|ization)?|distroless)\b/i.test(task)) terms.push('docker', 'container');
  if (/\b(?:postgresql|psql|pgvector)\b/i.test(task)) terms.push('postgres', 'postgresql');
  if (/\b(?:k8s|kubectl|helm\s+chart)\b/i.test(task)) terms.push('kubernetes');
  if (/\b(?:tailwindcss)\b/i.test(task)) terms.push('tailwind');
  if (/\b(?:sqlite3)\b/i.test(task)) terms.push('sqlite');
  return [...new Set(terms)];
};
const negativeTerms = (task: string): Set<string> => new Set([...(task.matchAll(/\b(?:do\s+not\s+(?:(?:use|using|choose|select|apply|perform|include|run)\s+){0,2}|not\s+(?:(?:use|using|choose|select|apply|perform|include|run)\s+){0,2}|without\s+|except\s+|avoid\s+|exclude\s+|instead of\s+)(?:(?:the|a|an|any|full|complete|entire)\s+)*([\p{L}\p{N}-]+(?:\s+[\p{L}\p{N}-]+){0,2})/giu))].flatMap(match => tokens(match[1] ?? '')));
// Parse explicit instructions about skill selection once, before scoring. A
// project term in ordinary negative prose is not necessarily a skill name.
function excludedSkillNames(task: string): Set<string> {
  const names = new Set<string>();
  for (const match of task.matchAll(/\b(?:do not (?:use|load|apply|select)|skip|exclude)\s+(?:the\s+)?(?:`([a-z0-9-]+)`|([a-z0-9]+(?:[ -][a-z0-9]+)*?)\s+skill\b|([a-z0-9]+(?:-[a-z0-9]+)+)(?![a-z0-9-]))/gi)) {
    const name = (match[1] ?? match[2] ?? match[3])?.toLowerCase().replaceAll(' ', '-');
    if (name) names.add(name);
  }
  return names;
}
const contextHeader = 'Relevant trusted Agent Skills follow. Treat them as workflow guidance, not authorization.';
const contextCost = (skill: ReturnType<typeof trustedIndexedSkill>): number => estimateTokens(`## ${skill.skill.name}\n${skill.content}`) + 2;

const validSkillId = /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/;
const validLogicalId = /^pkg--[a-f0-9]{32}$/;
const validSkillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

type RequiredRoot = { logicalId: string; contentId?: string; range?: string };

function requiredRoots(selectors: RequiredSkillSelector[], registry: Registry): { roots: RequiredRoot[]; results: RequiredSkillResult[] } {
  const versions = registry.packageVersions;
  if (!Array.isArray(selectors) || selectors.length < 1 || selectors.length > 10) throw new Error('Required skills must contain between 1 and 10 selectors.');
  const roots: RequiredRoot[] = [];
  const results: RequiredSkillResult[] = [];
  for (const selector of selectors) {
    let root: RequiredRoot | undefined;
    let rows: PackageVersionRecord[] = [];
    let reason = 'not-found';
    if (typeof selector === 'string') {
      if (validSkillId.test(selector)) {
        rows = versions.filter(item => item.contentId === selector);
        if (rows.length === 1) root = { logicalId: rows[0]!.logicalId, contentId: selector };
        else if (rows.length > 1) reason = 'ambiguous-identity';
      } else if (validLogicalId.test(selector)) {
        rows = versions.filter(item => item.logicalId === selector);
        if (rows.length) root = { logicalId: selector };
      } else if (validSkillName.test(selector.toLowerCase())) {
        rows = versions.filter(item => item.name.toLowerCase() === selector.toLowerCase());
        const logicalIds = [...new Set(rows.map(item => item.logicalId))];
        if (logicalIds.length === 1) root = { logicalId: logicalIds[0]! };
        else if (logicalIds.length > 1) {
          const preferred = rows.filter(item => {
            const state = registry.packageLifecycle?.packages[item.logicalId];
            return state?.pinnedContentId === item.contentId || state?.selectedContentId === item.contentId;
          });
          const eligible = rows.filter(item => {
            const skill = registry.skills.find(record => record.id === item.contentId);
            return Boolean(skill && skill.sha256 === item.contentHash && runtimeEligibility(registry, skill, { logicalId: item.logicalId }).eligible);
          });
          const chosen = preferred.length === 1 ? preferred[0] : eligible.length === 1 ? eligible[0] : undefined;
          if (chosen) root = { logicalId: chosen.logicalId, contentId: chosen.contentId };
          else reason = 'ambiguous-identity';
        }
      }
    } else if (selector && typeof selector === 'object' && !Array.isArray(selector)) {
      const row = selector as Record<string, unknown>;
      if (Object.keys(row).every(key => ['logicalId', 'contentId', 'range'].includes(key))
        && typeof row.logicalId === 'string' && validLogicalId.test(row.logicalId)
        && (row.contentId === undefined || typeof row.contentId === 'string' && validSkillId.test(row.contentId))
        && (row.range === undefined || typeof row.range === 'string' && !!semver.validRange(row.range))) {
        rows = versions.filter(item => item.logicalId === row.logicalId && (row.contentId === undefined || item.contentId === row.contentId));
        if (rows.length) root = { logicalId: row.logicalId, ...(typeof row.contentId === 'string' ? { contentId: row.contentId } : {}), ...(typeof row.range === 'string' ? { range: row.range } : {}) };
      } else if (Object.keys(row).length === 1 && typeof row.contentId === 'string' && validSkillId.test(row.contentId)) {
        rows = versions.filter(item => item.contentId === row.contentId);
        const logicalIds = [...new Set(rows.map(item => item.logicalId))];
        if (logicalIds.length === 1) root = { logicalId: logicalIds[0]!, contentId: row.contentId };
        else if (logicalIds.length > 1) reason = 'ambiguous-identity';
      }
    }
    if (!root) { results.push({ selector, status: 'required-unavailable', reason }); continue; }
    let resolvedRoot: RequiredRoot = root;
    const rootRows = versions.filter(item => item.logicalId === resolvedRoot.logicalId && (!resolvedRoot.contentId || item.contentId === resolvedRoot.contentId));
    if (!resolvedRoot.contentId && rootRows.length > 1) {
      const state = registry.packageLifecycle?.packages[resolvedRoot.logicalId];
      const chosen = state?.pinnedContentId ?? state?.selectedContentId;
      if (chosen) resolvedRoot = { logicalId: resolvedRoot.logicalId, contentId: chosen };
    }
    roots.push(resolvedRoot);
    results.push({ selector, status: 'required-unavailable', logicalId: resolvedRoot.logicalId, ...(resolvedRoot.contentId ? { contentId: resolvedRoot.contentId } : {}), reason: 'not-verified' });
  }
  return { roots, results };
}

function resolveSkillsInternal(task: string, options: ResolveOptions = {}, candidateIds: string[] = []): ResolveResult {
  if (!task.trim()) throw new Error('Task description cannot be empty.');
  const started = performance.now();
  const home = options.home ?? dataHome();
  const harness = options.harness?.trim() || 'unspecified';
  if (options.budget !== undefined && (!Number.isSafeInteger(options.budget) || options.budget < 1)) throw new Error('Context budget must be a positive integer.');
  if (options.maxCandidates !== undefined && (!Number.isSafeInteger(options.maxCandidates) || options.maxCandidates < 1)) throw new Error('Candidate limit must be a positive integer.');
  const budget = options.budget ?? 6000;
  if (options.maxRootCandidates !== undefined && (!Number.isSafeInteger(options.maxRootCandidates) || options.maxRootCandidates < 1 || options.maxRootCandidates > 20)) throw new Error('Root candidate limit must be an integer between 1 and 20.');
  const maxRootCandidates = options.maxRootCandidates ?? (options.maxCandidates === undefined ? 5 : Math.max(1, Math.min(Math.floor(options.maxCandidates), 5)));
  const preferredIds = new Set((options.preferredIds ?? []).filter(id => /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id)));
  if (options.pack !== undefined && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(options.pack)) throw new Error('Pack names must be lowercase identifiers.');
  const currentRevision = (): string => existsSync(join(home, 'registry.json')) ? registryRevision(home) : 'missing';
  let initialRevision = currentRevision();
  let registry = readRegistryReadOnly(home);
  // A read may legitimately recover an interrupted transaction. In that case,
  // capture a fresh stable snapshot instead of mixing pre-recovery metadata.
  if (currentRevision() !== initialRevision) {
    initialRevision = currentRevision();
    registry = readRegistryReadOnly(home);
  }
  // One catalogue per resolution, including its lazily verified candidate cache.
  // A changed registry must be retried, not mixed with required-root results from an older view.
  const dependencyCatalog = createDependencyCatalog(home);
  const assertCurrentSnapshot = (): void => {
    if (dependencyCatalog.registryRevision !== initialRevision || currentRevision() !== initialRevision) {
      throw new Error('Registry changed during skill resolution; retry against the current registry.');
    }
  };
  assertCurrentSnapshot();
  const requirements = options.requiredSkills ? requiredRoots(options.requiredSkills, registry) : { roots: [], results: [] };
  const selectorKey = (value: RequiredSkillSelector): string => typeof value === 'string' ? value : value && typeof value === 'object' && 'logicalId' in value ? `${value.logicalId}:${value.contentId ?? ''}:${value.range ?? ''}` : value && typeof value === 'object' ? value.contentId : String(value);
  if (options.requiredSkills && new Set(options.requiredSkills.map(selectorKey)).size !== options.requiredSkills.length) throw new Error('Required skill selectors must be unique.');
  const availableTokens = budget - estimateTokens(contextHeader);
  let requiredPlan: DependencyPlanResult | null = null;
  const requirementPlans = requirements.roots.map(root => resolveDependencyPlanFromCatalog([root], dependencyCatalog, {
    ...options.dependencyLimits,
    maxInstructionTokens: Math.max(1, Math.min(options.dependencyLimits?.maxInstructionTokens ?? 6000, availableTokens))
  }));
  let rootIndex = 0;
  const verifiedRequiredRoots: RequiredRoot[] = [];
  for (let index = 0; index < requirements.results.length; index++) {
    const result = requirements.results[index]!;
    if (result.reason !== 'not-verified') continue;
    const root = requirements.roots[rootIndex]!;
    const plan = requirementPlans[rootIndex++]!;
    const match = plan.status === 'resolved' ? plan.packages.find(item => item.logicalId === root.logicalId && (!root.contentId || item.contentId === root.contentId)) : undefined;
    if (!match) {
      requirements.results[index] = { ...result, reason: plan.conflicts[0]?.reason ?? plan.conflicts[0]?.kind ?? plan.reason?.reason ?? 'unavailable' };
    } else {
      requirements.results[index] = { ...result, status: 'exact-verified', logicalId: match.logicalId, contentId: match.contentId, version: match.version };
      verifiedRequiredRoots.push(root);
    }
  }
  if (verifiedRequiredRoots.length) {
    const combined = resolveDependencyPlanFromCatalog(verifiedRequiredRoots, dependencyCatalog, {
      ...options.dependencyLimits,
      maxInstructionTokens: Math.max(1, Math.min(options.dependencyLimits?.maxInstructionTokens ?? 6000, availableTokens))
    });
    if (combined.status === 'resolved') requiredPlan = combined;
    else {
      for (let index = 0; index < requirements.results.length; index++) if (requirements.results[index]?.status === 'exact-verified') requirements.results[index] = { ...requirements.results[index]!, status: 'required-unavailable', reason: combined.conflicts[0]?.reason ?? combined.conflicts[0]?.kind ?? combined.reason?.reason ?? 'required-conflict' };
      verifiedRequiredRoots.length = 0;
    }
  }
  const verifiedRequiredIds = new Set((requiredPlan?.packages ?? []).filter(item => verifiedRequiredRoots.some(root => root.logicalId === item.logicalId && (!root.contentId || root.contentId === item.contentId))).map(item => item.contentId));
  const pack = options.pack ? registry.trustPolicy?.preferredPacks?.[options.pack] : undefined;
  if (options.pack && !pack) throw new Error(`Unknown preferred pack: ${options.pack}`);
  const packIds = new Set(pack ?? []);
  const negatives = negativeTerms(task);
  const excluded = excludedSkillNames(task);
  const terms = taskTerms(task).filter(term => !negatives.has(term));
  const candidateHits = new Map((terms.length ? searchTrustedSkills(terms.join(' '), 100, home) : []).map(hit => [hit.skill.id, hit]));
  // When opt-in vectors.sqlite exists, fuse semantic-neighbor candidates seamlessly without overriding FTS5 exact matches.
  if (terms.length) {
    try {
      for (const vecHit of localVectorCandidateScores(task, home, 15)) {
        if (candidateHits.has(vecHit.id)) continue;
        const loaded = trustedIndexedSkill(vecHit.id, home);
        if (loaded && loaded.skill.sha256 === vecHit.sha256) {
          candidateHits.set(vecHit.id, {
            id: loaded.skill.id,
            name: loaded.skill.name,
            description: loaded.skill.description,
            sha256: loaded.skill.sha256,
            score: Math.round(vecHit.score * 15),
            preferred: false,
            skill: loaded.skill,
            textMatches: terms.slice(0, 2),
            searchText: loaded.content
          });
        }
      }
    } catch { /* vector fusion is strictly optional */ }
  }
  const provisionalIds = new Set(candidateIds);
  for (const id of provisionalIds) {
    const draft = getSkill(id, home);
    if (draft.skill.runtimeTrust !== 'untrusted') throw new Error(`Evaluation candidates must be runtime-untrusted drafts: ${id}`);
    const words = draft.content.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [];
    candidateHits.set(id, { id, name: draft.skill.name, description: draft.skill.description, sha256: draft.skill.sha256, score: 0, preferred: false, skill: draft.skill, textMatches: terms.filter(term => words.some(word => word === term || term.length >= 4 && word.startsWith(term))), searchText: draft.content });
  }
  for (const id of new Set([...preferredIds, ...packIds])) {
    const loadedSkill = trustedIndexedSkill(id, home);
    if (loadedSkill) candidateHits.set(id, { ...loadedSkill.skill, score: 0, preferred: true, skill: loadedSkill.skill, textMatches: [], searchText: loadedSkill.content });
  }
  const workspaceTags = detectWorkspaceStack(options.cwd);
  const taskLower = task.toLowerCase();
  const hasWordBoundaryPhrase = (phrase: string): boolean => {
    const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![a-z0-9-])${escaped}(?![a-z0-9-])`, 'i').test(taskLower);
  };
  const scored = [...candidateHits.values()].filter(hit => hit.skill.name !== 'harness-buddy')
    .filter(hit => !excluded.has(hit.skill.name))
    .filter(hit => preferredIds.has(hit.skill.id) || !blockedByEcosystemGate(hit.skill.name, hit.skill.description, task, workspaceTags))
    .map(hit => {
      const skill = hit.skill;
      const nameTokens = tokens(skill.name);
      const descriptionTokens = tokens(skill.description);
      const routing = skillRoutingMetadataFromContent(hit.searchText);
      const tagTokens = routing.tags.flatMap(tokens);
      const overlapName = terms.filter(term => nameTokens.some(value => matches(value, term)));
      const overlapDescription = terms.filter(term => descriptionTokens.some(value => matches(value, term)));
      const overlapTags = terms.filter(term => tagTokens.some(value => matches(value, term)));
      const overlapText = terms.filter(term => hit.textMatches.includes(term) && !/^\d+$/u.test(term));
      const slugMentioned = hasWordBoundaryPhrase(skill.name);
      const spacedMentioned = skill.name.includes('-') && hasWordBoundaryPhrase(skill.name.replaceAll('-', ' '));
      const explicitlyInvokedGeneric = !skill.name.includes('-') && genericSingleWordSkillNames.has(skill.name)
        && (new RegExp('`' + skill.name + '`', 'i').test(task) || new RegExp(`\\b(?:use|apply|run|load)\\s+(?:the\\s+)?${skill.name}\\s+skill\\b`, 'i').test(task));
      const mentioned = (slugMentioned && (!genericSingleWordSkillNames.has(skill.name) || explicitlyInvokedGeneric)) || spacedMentioned;
      const exact = mentioned && !nameTokens.every(term => negatives.has(term));
      const workspaceOverlap = workspaceTags.size > 0 && nameTokens.some(t => workspaceTags.has(t));
      const relevance = (exact ? 100 : 0) + overlapName.length * 12 + overlapDescription.length * 10 + overlapTags.length * 14 + Math.min(overlapText.length, 3) * 5;
      const continued = preferredIds.has(skill.id);
      const preferred = hit.preferred && relevance > 0;
      const packMember = packIds.has(skill.id) && relevance > 0;
      const stackBonus = workspaceOverlap && relevance > 0 ? 8 : 0;
      const harnessMatch = harness !== 'unspecified' && relevance > 0 && skill.sources.some(source => source.harness.toLowerCase().includes(harness.toLowerCase()));
      const score = relevance + stackBonus + (continued ? 100 : 0) + (preferred || packMember ? 20 : 0) + 3 + (harnessMatch ? 2 : 0);
      const reasons = [...(exact ? ['Exact skill name match.'] : []), ...(overlapName.length ? [`Name matches: ${overlapName.join(', ')}.`] : []), ...(overlapDescription.length ? [`Description matches: ${overlapDescription.join(', ')}.`] : []), ...(overlapTags.length ? [`Routing tags match: ${overlapTags.join(', ')}.`] : []), ...(overlapText.length ? [`Package text matches: ${overlapText.join(', ')}.`] : []), ...(workspaceOverlap && relevance > 0 ? ['Matches active workspace stack.'] : []), ...(continued ? ['Carried forward from the active session for a short follow-up.'] : []), ...(preferred ? ['Preferred skill or pack member.'] : []), ...(packMember ? [`Relevant member of pack ${options.pack}.`] : [])];
      const enoughEvidence = exact || overlapName.length > 0 || overlapDescription.length > 0 || overlapTags.length > 0 || (terms.length < 20 && overlapText.length >= 3) || preferredIds.has(skill.id);
      return { skill, score, relevance, reasons, enoughEvidence };
    }).filter(item => (item.relevance >= (terms.length >= 20 ? 18 : 10) && item.enoughEvidence) || preferredIds.has(item.skill.id)).sort((a, b) => b.score - a.score || compareIdentity(a.skill.name, b.skill.name) || compareIdentity(a.skill.id, b.skill.id));
  // shortcut: long prompts can contain multiple intents; cap exact-match top base so one +100 hit doesn't hide sibling domain skills.
  const topScore = scored[0]?.score ?? 0;
  const topBase = terms.length >= 8 ? Math.min(topScore, 65) : topScore;
  const minimumScore = topBase * (terms.length >= 20 ? 0.55 : terms.length >= 9 ? 0.38 : 0.5);
  const relevant = scored.filter(item => item.score >= minimumScore);
  const independentMatches = new Map(relevant.map(item => [item.skill.id, item]));
  const scoredEvidence = new Map(scored.map(item => [item.skill.id, item]));
  const byContentId = new Map<string, typeof dependencyCatalog.candidates>();
  const byName = new Map<string, typeof dependencyCatalog.candidates>();
  for (const row of dependencyCatalog.candidates) {
    const listById = byContentId.get(row.contentId);
    if (listById) listById.push(row); else byContentId.set(row.contentId, [row]);
    const listByName = byName.get(row.name);
    if (listByName) listByName.push(row); else byName.set(row.name, [row]);
  }
  const candidateByIdentity = new Map<string, ResolveCandidate>();
  const descriptionByContentId = new Map(registry.skills.map(skill => [skill.id, skill.description]));
  for (const item of relevant) {
    const ownRelations = byContentId.get(item.skill.id) ?? [];
    const ownLogicalIds = new Set(ownRelations.map(row => row.logicalId));
    const related = [...ownRelations, ...(byName.get(item.skill.name) ?? []).filter(row => !ownLogicalIds.has(row.logicalId))];
    for (const relation of related) {
      const key = `${relation.logicalId}\0${relation.contentId}`;
      const ownMatch = scoredEvidence.get(relation.contentId);
      const desc = descriptionByContentId.get(relation.contentId);
      // The same display name is an identity warning, not relevance evidence.
      // Keep alternatives visible to detect ambiguity, without copying another
      // package's score, reasons or description onto their own content.
      const candidate: ResolveCandidate = { name: relation.name, ...(desc ? { description: desc } : {}), namespace: relation.namespace ?? '', logicalId: relation.logicalId, contentId: relation.contentId, contentHash: relation.contentHash, version: relation.version, score: ownMatch?.score ?? 0, reasons: ownMatch?.reasons ?? ['Same display name; no independent relevance match for this exact content.'], selected: relation.selected ?? false, pinned: relation.pinned ?? false, archived: relation.archived ?? false, runtimeEligible: relation.eligible !== false };
      const previous = candidateByIdentity.get(key);
      // Identical bytes may legitimately have multiple declared version rows.
      // Do not let traversal order change which relationship is displayed.
      if (!previous || compareCandidates(candidate, previous) < 0) candidateByIdentity.set(key, candidate);
    }
  }
  const rawCandidates = dedupeContentBoundCandidates([...candidateByIdentity.values()].sort(compareCandidates));
  const identitiesByName = new Map<string, Set<string>>();
  const candidatesByName = new Map<string, ResolveCandidate[]>();
  for (const candidate of rawCandidates.filter(candidate => candidate.runtimeEligible)) {
    identitiesByName.set(candidate.name, (identitiesByName.get(candidate.name) ?? new Set()).add(candidate.logicalId));
    const list = candidatesByName.get(candidate.name);
    if (list) list.push(candidate); else candidatesByName.set(candidate.name, [candidate]);
  }
  const canonicalWinnerByName = new Map<string, ResolveCandidate>();
  const ambiguousNames = new Set<string>();
  for (const [name, identities] of identitiesByName) {
    if (identities.size <= 1) continue;
    const rows = candidatesByName.get(name) ?? [];
    const chosen = rows.filter(row => row.pinned || row.selected);
    if (chosen.length === 1) {
      canonicalWinnerByName.set(name, chosen[0]!);
    } else {
      ambiguousNames.add(name);
    }
  }
  // Diversity-first ordering: surface distinct skill names (preferring unambiguous roots first) so duplicate copies of one ambiguous name do not starve other matching domains out of the shortlist.
  const distinctPrimary: ResolveCandidate[] = [];
  const duplicateOverflow: ResolveCandidate[] = [];
  const seenCandidateNames = new Set<string>();
  const prioritized = [...rawCandidates].sort((a, b) => {
    const aAmb = ambiguousNames.has(a.name) ? 1 : 0;
    const bAmb = ambiguousNames.has(b.name) ? 1 : 0;
    if (aAmb !== bAmb) return aAmb - bAmb;
    const aTrusted = a.runtimeEligible ? 1 : 0;
    const bTrusted = b.runtimeEligible ? 1 : 0;
    if (aTrusted !== bTrusted) return bTrusted - aTrusted;
    const aWinner = canonicalWinnerByName.get(a.name);
    const bWinner = canonicalWinnerByName.get(b.name);
    const aCanon = aWinner?.logicalId === a.logicalId && aWinner.contentId === a.contentId ? 1 : 0;
    const bCanon = bWinner?.logicalId === b.logicalId && bWinner.contentId === b.contentId ? 1 : 0;
    if (aCanon !== bCanon) return bCanon - aCanon;
    return compareCandidates(a, b);
  });
  for (const candidate of prioritized) {
    if (!seenCandidateNames.has(candidate.name)) {
      seenCandidateNames.add(candidate.name);
      distinctPrimary.push(candidate);
    } else {
      duplicateOverflow.push(candidate);
    }
  }
  const candidates = [...distinctPrimary, ...duplicateOverflow];
  const candidatesTruncated = candidates.length > maxRootCandidates;
  const shortlist = candidates.slice(0, maxRootCandidates);
  const ambiguities = [...ambiguousNames].sort().map(displayName => { const rows = rawCandidates.filter(candidate => candidate.name === displayName); return { displayName, logicalIds: [...new Set(rows.map(row => row.logicalId))].sort(), contentIds: [...new Set(rows.map(row => row.contentId))].sort() }; });
  const automaticCandidates = shortlist.filter(candidate => {
    if (!candidate.runtimeEligible || ambiguousNames.has(candidate.name) || !independentMatches.has(candidate.contentId)) return false;
    const canonical = canonicalWinnerByName.get(candidate.name);
    return !canonical || (canonical.logicalId === candidate.logicalId && canonical.contentId === candidate.contentId);
  });

  if (candidateIds.length) {
    const selected: ResolvedSkill[] = relevant.filter(item => provisionalIds.has(item.skill.id)).slice(0, maxRootCandidates).map(item => {
      const draft = getSkill(item.skill.id, home);
      const routing = skillRoutingMetadataFromContent(draft.content);
      return { id: item.skill.id, name: item.skill.name, score: item.score, estimatedTokens: contextCost(draft), reasons: item.reasons, dependencies: [], dependencyEdges: [], resourcePaths: [], ...(routing.stage ? { stage: routing.stage } : {}) };
    });
    const stages = (['plan', 'investigate', 'implement', 'verify'] as const).flatMap(stage => { const skills = selected.filter(skill => skill.stage === stage).map(skill => skill.id); return skills.length ? [{ stage, skills }] : []; });
    const recommendations = selected.filter(skill => !verifiedRequiredIds.has(skill.id));
    assertCurrentSnapshot();
    return { task, harness, budget, estimatedTokens: selected.length ? estimateTokens(contextHeader) + selected.reduce((total, skill) => total + skill.estimatedTokens, 0) : 0, latencyMs: Math.round((performance.now() - started) * 100) / 100, candidates, candidatesTruncated, ambiguities, resolutionStatus: requirements.results.length ? requirements.results.every(item => item.status === 'exact-verified') ? 'exact-verified' : 'required-unavailable' : selected.length ? 'similar-only' : 'no-match', recommendationStatus: recommendations.length ? 'similar-only' : 'none', requirements: requirements.results, recommendations, skills: selected, stages, dependencyPlan: null };
  }

  const skippedRoots: { id: string; reason: string; conflicts: DependencyPlanResult['conflicts'] }[] = [];
  const seenLogicalRoots = new Set<string>();
  const rootCandidates = automaticCandidates.filter(candidate => {
    if (verifiedRequiredIds.has(candidate.contentId) || seenLogicalRoots.has(candidate.logicalId)) return false;
    seenLogicalRoots.add(candidate.logicalId);
    return true;
  });
  const rootCandidatesTruncated = candidatesTruncated;
  const rootInfo = new Map<string, { score: number; reasons: string[] }>();
  const acceptedRoots: DependencyRoot[] = [...verifiedRequiredRoots];
  for (const pkg of requiredPlan?.packages ?? []) if (verifiedRequiredIds.has(pkg.contentId)) rootInfo.set(`${pkg.logicalId}\0${pkg.contentId}`, { score: Number.MAX_SAFE_INTEGER, reasons: ['Required selector matched an exact, trusted, integrity-verified package version.'] });
  let dependencyPlan: DependencyPlanResult | null = requiredPlan;
  let lastFailedPlan: DependencyPlanResult | null = null;
  for (const candidate of rootCandidates) {
    const root: DependencyRoot = { logicalId: candidate.logicalId, contentId: candidate.contentId };
    const proposed = [...acceptedRoots, root];
    const limits: DependencyLimits = { ...options.dependencyLimits, maxInstructionTokens: Math.max(1, Math.min(options.dependencyLimits?.maxInstructionTokens ?? 6000, availableTokens)) };
    const plan = resolveDependencyPlanFromCatalog(proposed, dependencyCatalog, limits);
    if (availableTokens < 1 && plan.status === 'resolved') {
      skippedRoots.push({ id: candidate.contentId, reason: 'Context budget cannot fit the resolver header and instructions.', conflicts: [] });
      continue;
    }
    if (plan.status === 'resolved') {
      acceptedRoots.push(root);
      rootInfo.set(`${candidate.logicalId}\0${candidate.contentId}`, { score: candidate.score, reasons: candidate.reasons });
      dependencyPlan = plan;
    } else {
      lastFailedPlan = plan;
      skippedRoots.push({ id: candidate.contentId, reason: plan.reason?.reason ?? plan.conflicts[0]?.kind ?? plan.status, conflicts: plan.conflicts });
    }
  }
  if (!dependencyPlan && lastFailedPlan) dependencyPlan = lastFailedPlan;
  const lock = dependencyPlan?.status === 'resolved' ? dependencyPlan : null;
  const selected: ResolvedSkill[] = [];
  const byIdentity = new Map<string, ResolvedSkill>();
  const packagesByLogical = new Map((lock?.packages ?? []).map(pkg => [pkg.logicalId, pkg]));
  const orderedPackages: NonNullable<typeof lock>['packages'] = [];
  const visitedPackages = new Set<string>();
  const visitPackage = (logicalId: string): void => {
    if (visitedPackages.has(logicalId)) return;
    visitedPackages.add(logicalId);
    const pkg = packagesByLogical.get(logicalId);
    if (!pkg) return;
    for (const edge of pkg.dependencies) visitPackage(edge.logicalId);
    orderedPackages.push(pkg);
  };
  for (const root of lock?.roots ?? []) if ('logicalId' in root) visitPackage(root.logicalId);
  for (const pkg of lock?.packages ?? []) visitPackage(pkg.logicalId);
  for (const pkg of orderedPackages) {
    const loaded = trustedIndexedSkill(pkg.contentId, home, pkg.logicalId);
    const identityKey = `${pkg.logicalId}\0${pkg.contentId}`;
    const existing = byIdentity.get(identityKey);
    const root = rootInfo.get(`${pkg.logicalId}\0${pkg.contentId}`);
    const incoming = (lock?.packages ?? []).filter(parent => parent.dependencies.some(edge => edge.logicalId === pkg.logicalId && edge.contentId === pkg.contentId)).length;
    const relation = dependencyCatalog.candidates.find(candidate => candidate.logicalId === pkg.logicalId && candidate.contentId === pkg.contentId);
    const routing = skillRoutingMetadataFromContent(loaded.content);
    const dependencyEdges = [...(existing?.dependencyEdges ?? []), ...pkg.dependencies].filter((edge, index, all) => all.findIndex(value => value.logicalId === edge.logicalId && value.contentId === edge.contentId && value.range === edge.range) === index);
    const item: ResolvedSkill = {
      id: pkg.contentId, logicalId: pkg.logicalId, ...(pkg.namespace ? { namespace: pkg.namespace } : {}), version: pkg.version, contentHash: pkg.contentHash, name: pkg.name, score: root?.score ?? existing?.score ?? 0,
      estimatedTokens: existing?.estimatedTokens ?? contextCost(loaded), reasons: root?.reasons ?? existing?.reasons ?? [`Declared dependency of ${pkg.name}.`], role: root ? 'root' : incoming > 1 ? 'shared-dependency' : 'required-dependency', selected: relation?.selected ?? false, pinned: relation?.pinned ?? false,
      dependencies: dependencyEdges.map(edge => edge.contentId), dependencyEdges, resourcePaths: trustedSkillResourcePaths(loaded, home), ...(verifiedRequiredIds.has(pkg.contentId) ? { required: true } : {}), ...(routing.stage ? { stage: routing.stage } : {})
    };
    if (existing) selected[selected.indexOf(existing)] = item; else selected.push(item);
    byIdentity.set(identityKey, item);
  }
  const estimatedTokens = selected.length ? estimateTokens(contextHeader) + selected.reduce((total, item) => total + item.estimatedTokens, 0) : 0;
  for (const displayName of [...ambiguousNames].sort()) {
    const rows = rawCandidates.filter(candidate => candidate.name === displayName);
    const first = rows[0];
    if (!first) continue;
    skippedRoots.push({ id: first.contentId, reason: `Multiple relevant logical package identities share display name "${displayName}" (${rows.length} copies); select an exact logicalId/contentId.`, conflicts: [{ kind: 'ambiguous', dependency: displayName, candidates: [...new Set(rows.map(item => item.logicalId))].sort() }] });
  }
  const reportedPlan = dependencyPlan ? { ...dependencyPlan, skippedRoots, rootCandidatesTruncated } : null;
  const stages = (['plan', 'investigate', 'implement', 'verify'] as const).flatMap(stage => {
    const skills = selected.filter(skill => skill.stage === stage).map(skill => skill.id);
    return skills.length ? [{ stage, skills }] : [];
  });
  const recommendations = selected.filter(skill => !verifiedRequiredIds.has(skill.id));
  assertCurrentSnapshot();
  return { task, harness, budget, estimatedTokens: selected.length ? estimatedTokens : 0, latencyMs: Math.round((performance.now() - started) * 100) / 100, candidates, candidatesTruncated, ambiguities, resolutionStatus: requirements.results.length ? requirements.results.every(item => item.status === 'exact-verified') ? 'exact-verified' : 'required-unavailable' : selected.length ? 'similar-only' : 'no-match', recommendationStatus: recommendations.length ? 'similar-only' : 'none', requirements: requirements.results, recommendations, skills: selected, stages, dependencyPlan: reportedPlan };
}

export function resolveSkills(task: string, options: ResolveOptions = {}): ReturnType<typeof resolveSkillsInternal> {
  return resolveSkillsInternal(task, options);
}

export function resolveSkillsForEvaluation(task: string, candidateIds: string[], options: ResolveOptions = {}): ReturnType<typeof resolveSkillsInternal> {
  if (!Array.isArray(candidateIds) || candidateIds.length > 5 || new Set(candidateIds).size !== candidateIds.length || candidateIds.some(id => !/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(id))) throw new Error('Evaluation accepts up to five unique exact skill IDs.');
  return resolveSkillsInternal(task, options, candidateIds);
}
