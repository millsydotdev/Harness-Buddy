import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { generateBlueprintLock, initProjectBlueprint, type BlueprintPolicyRule, type ProjectBlueprint } from './blueprints.js';
import { runtimeEligibility } from './lifecycle-state.js';
import type { SecurityPolicyProfile } from './security_guard.js';
import { dataHome, readRegistry } from './store.js';

export type OnboardRecommendation = {
  schemaVersion: 1;
  projectName: string;
  detectedStacks: string[];
  recommendedSecurityProfile: SecurityPolicyProfile;
  recommendedLspPresets: string[];
  recommendedChecks: string[];
  recommendedPolicyRules: BlueprintPolicyRule[];
  recommendedSkills: { id: string; name: string; matchedTerms: string[] }[];
  recommendedMcpPresets: string[];
  blueprint: ProjectBlueprint;
  applied: boolean;
  writtenPaths: string[];
  automaticTrust: false;
};

/**
 * Scans a repository's manifest/config files (`package.json`, `pyproject.toml`, `Cargo.toml`,
 * `go.mod`, `project.godot`, `Dockerfile`, CI, migrations, Terraform), recommends matching
 * trusted local skills, LSP presets, security policy, and checks, and optionally writes
 * `companion.json` + `companion.lock.json`.
 */
export function onboardProject(options: {
  projectPath?: string;
  apply?: boolean;
  securityProfile?: SecurityPolicyProfile;
  home?: string;
} = {}): OnboardRecommendation {
  const root = resolve(options.projectPath ?? process.cwd());
  const home = options.home ?? dataHome();
  const projectName = basename(root).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 64) || 'project';

  const stacks = new Set<string>();
  const lspPresets = new Set<string>();
  const checks = new Set<string>();
  const policyRules: BlueprintPolicyRule[] = [];
  const mcpPresets = new Set<string>();
  let strictHint = false;

  const entries = existsSync(root) ? new Set(readdirSync(root)) : new Set<string>();

  if (entries.has('package.json')) {
    stacks.add('node');
    try {
      const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
      if (allDeps.typescript || entries.has('tsconfig.json')) {
        stacks.add('typescript');
        lspPresets.add('typescript');
      }
      if (allDeps.react || allDeps.next || allDeps.vue || allDeps.svelte || allDeps.vite) {
        stacks.add('frontend');
        mcpPresets.add('playwright');
      }
      if (allDeps.next) stacks.add('nextjs');
      if (allDeps.react) stacks.add('react');
      if (allDeps.tailwindcss) stacks.add('tailwind');
      if (pkg.scripts?.test) checks.add('tests');
      if (pkg.scripts?.build) checks.add('build');
      if (pkg.scripts?.lint) checks.add('lint');
      if (pkg.scripts?.typecheck) checks.add('typecheck');
    } catch { /* ignore invalid package.json */ }
  }

  if (entries.has('pyproject.toml') || entries.has('requirements.txt') || entries.has('setup.py')) {
    stacks.add('python');
    lspPresets.add('python');
    checks.add('tests');
  }
  if (entries.has('Cargo.toml')) {
    stacks.add('rust');
    lspPresets.add('rust');
    checks.add('tests');
    checks.add('build');
  }
  if (entries.has('go.mod')) {
    stacks.add('go');
    lspPresets.add('go');
    checks.add('tests');
  }
  if (entries.has('project.godot')) {
    stacks.add('godot');
    stacks.add('gdscript');
    lspPresets.add('gdscript');
  }
  if (entries.has('Dockerfile') || entries.has('docker-compose.yml') || entries.has('compose.yaml')) {
    stacks.add('docker');
  }
  if (existsSync(join(root, '.github/workflows'))) {
    stacks.add('github-actions');
  }
  if (entries.has('migrations') || existsSync(join(root, 'prisma/migrations')) || existsSync(join(root, 'supabase/migrations'))) {
    stacks.add('database');
    mcpPresets.add('postgres');
    strictHint = true;
    policyRules.push({
      id: 'protect-migrations',
      action: 'ask',
      pathPattern: '(?:^|/)migrations/',
      message: 'Confirm before editing existing database migration files.'
    });
  }
  const hasTerraform = [...entries].some(e => e.endsWith('.tf')) || entries.has('terraform');
  if (hasTerraform) {
    stacks.add('terraform');
    strictHint = true;
    policyRules.push({
      id: 'confirm-terraform-apply',
      action: 'ask',
      commandPattern: '\\bterraform\\s+(?:apply|destroy)\\b',
      message: 'Infrastructure mutation via terraform apply/destroy requires confirmation.'
    });
  }

  const securityProfile: SecurityPolicyProfile = options.securityProfile ?? (strictHint ? 'strict' : 'balanced');
  const stackTerms = [...stacks];

  // Match only already runtime-eligible trusted local skills.
  const registry = readRegistry(home);
  const matchedSkills = registry.skills
    .filter(s => runtimeEligibility(registry, s).eligible)
    .map(s => {
      const hay = `${s.name} ${s.description}`.toLowerCase();
      const matched = stackTerms.filter(t => hay.includes(t));
      return { id: s.id, name: s.name, matchedTerms: matched };
    })
    .filter(item => item.matchedTerms.length > 0)
    .sort((a, b) => b.matchedTerms.length - a.matchedTerms.length || a.name.localeCompare(b.name))
    .slice(0, 10);

  const blueprint: ProjectBlueprint = {
    schemaVersion: 1,
    name: projectName,
    securityProfile,
    requiredChecks: [...checks].sort(),
    requiredSkills: [],
    lspPresets: [...lspPresets].sort(),
    skills: matchedSkills.map(s => s.name),
    capabilities: [],
    ...(policyRules.length ? { policyRules } : {})
  };

  const writtenPaths: string[] = [];
  if (options.apply) {
    const init = initProjectBlueprint(root, {
      name: blueprint.name,
      securityProfile: blueprint.securityProfile,
      requiredChecks: blueprint.requiredChecks,
      requiredSkills: blueprint.requiredSkills,
      lspPresets: blueprint.lspPresets,
      skills: blueprint.skills,
      capabilities: blueprint.capabilities,
      home
    });
    if (policyRules.length) {
      const updated: ProjectBlueprint = { ...init.blueprint, policyRules };
      writeFileSync(init.path, `${JSON.stringify(updated, null, 2)}\n`, { mode: 0o644 });
    }
    writtenPaths.push(init.path);
    const lock = generateBlueprintLock(root, home);
    writtenPaths.push(lock.path);
  }

  return {
    schemaVersion: 1,
    projectName,
    detectedStacks: [...stacks].sort(),
    recommendedSecurityProfile: securityProfile,
    recommendedLspPresets: [...lspPresets].sort(),
    recommendedChecks: [...checks].sort(),
    recommendedPolicyRules: policyRules,
    recommendedSkills: matchedSkills,
    recommendedMcpPresets: [...mcpPresets].sort(),
    blueprint,
    applied: Boolean(options.apply),
    writtenPaths,
    automaticTrust: false
  };
}
