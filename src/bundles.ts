import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import semver from 'semver';
import { approveCapabilityActivation, assertNoPackageSiblingReferences, capabilitySupportInfo, importCapability, nativeCapabilityTarget, parseNativeEntrypoints, previewOpenCodeBundleDefinition, previewOpenCodeBundleConfig, previewCursorBundleRule, readCursorBundleRuleSource, previewCapabilityWiring, restoreWiring, trustCapability, wireCapability, type CapabilitySupport, type NativeHarness, type WiringScope } from './capabilities.js';
import { assertNoRawSecrets, impliedPermissionsForKind, workflowDefinitionFormatIssue, workflowProjectedFilename } from './native_config.js';
import { importSkills, scanSkills, trustSkill } from './skills.js';
import { dataHome } from './store.js';
import type { CapabilityKind, CapabilityNativeEntrypoints } from './types.js';

const allowedBundleKinds: CapabilityKind[] = ['skill', 'rule', 'workflow', 'prompt-command', 'shell-command', 'tool', 'hook', 'mcp', 'lsp', 'plugin', 'agent', 'subagent'];

export type BundleComponentManifest = {
  id: string;
  kind: CapabilityKind;
  name: string;
  version: string;
  path: string;
  description?: string;
  required?: boolean;
  dependsOn?: string[];
  conflictsWith?: string[];
  nativeEntrypoints?: CapabilityNativeEntrypoints;
};

export type BundleManifest = {
  schemaVersion: 1;
  name: string;
  version: string;
  description: string;
  publisher?: string;
  license?: string;
  minHostVersions?: Partial<Record<NativeHarness, string>>;
  components: BundleComponentManifest[];
};

export type BundleComponentPreview = {
  id: string;
  kind: CapabilityKind;
  name: string;
  version: string;
  path: string;
  sha256: string;
  required: boolean;
  selected: boolean;
  support: CapabilitySupport | 'disabled-by-policy';
  adapterEvidence: 'official-contract' | 'adapter-fixture';
  supportReason: string;
  destination: string | null;
  permissions: string[];
  referencedCredentials: string[];
  dependsOn: string[];
  conflictsWith: string[];
  issues: string[];
  nativeEntrypoints?: CapabilityNativeEntrypoints;
};

export type BundlePreviewPlan = {
  schemaVersion: 2;
  planId: string;
  createdAt: string;
  bundleDir: string;
  manifestSha256: string;
  homeDir: string;
  bundleName: string;
  bundleVersion: string;
  publisher: string;
  license: string;
  harness: NativeHarness;
  scope: WiringScope;
  allowDeclarativeAgents?: boolean;
  hostVersion: string | null;
  minHostVersion: string | null;
  hostCompatible: boolean;
  valid: boolean;
  blockers: string[];
  components: BundleComponentPreview[];
};

export type BundleInstalledComponent = {
  componentId: string;
  kind: CapabilityKind;
  name: string;
  version: string;
  sha256: string;
  registryId: string;
  wiringTransaction: string;
};

export type BundleTransactionRecord = {
  transactionId: string;
  planId: string;
  bundleName: string;
  bundleVersion: string;
  harness: NativeHarness;
  scope?: WiringScope;
  homeDir: string;
  state: 'applied' | 'rolled-back';
  appliedAt: string;
  rolledBackAt?: string;
  upgradedFromTransactionId?: string;
  components: BundleInstalledComponent[];
};

type BundleStateFile = {
  version: 1;
  transactions: BundleTransactionRecord[];
};

const bundlesDir = (home: string): string => join(home, 'bundles');
const bundlePlansDir = (home: string): string => join(bundlesDir(home), 'plans');
const bundleStatePath = (home: string): string => join(bundlesDir(home), 'state.json');

function readBundleState(home: string): BundleStateFile {
  const path = bundleStatePath(home);
  if (!existsSync(path)) return { version: 1, transactions: [] };
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as BundleStateFile;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.transactions)) {
    throw new Error('Invalid bundle state file.');
  }
  return parsed;
}

function writeBundleState(state: BundleStateFile, home: string): void {
  mkdirSync(bundlesDir(home), { recursive: true, mode: 0o700 });
  writeFileSync(bundleStatePath(home), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

function hashDirectorySafe(rootDir: string, relPath: string, cursorRule=false): { fullPath: string; sha256: string; referencedCredentials: string[]; files: string[]; contents?:Map<string,Buffer>; modes?:Map<string,number>; singleContent?: Buffer; cursorPackageSha256?:string } {
  const base = realpathSync(resolve(rootDir));
  const candidate = resolve(base, relPath);
  if (candidate !== base && !candidate.startsWith(`${base}${sep}`)) {
    throw new Error(`Bundle component path escapes bundle root: ${relPath}`);
  }
  if (!existsSync(candidate) || lstatSync(candidate).isSymbolicLink() || !lstatSync(candidate).isDirectory()) {
    throw new Error(`Bundle component directory is missing or invalid: ${relPath}`);
  }
  const physical = realpathSync(candidate);
  if (physical !== base && !physical.startsWith(`${base}${sep}`)) {
    throw new Error(`Bundle component path resolves outside bundle root: ${relPath}`);
  }
  if(cursorRule){
    if(physical!==candidate)throw new Error('Cursor bundle source must be canonical.');
    const entries=readdirSync(physical,{withFileTypes:true});
    const entry=entries[0];
    if(entries.length!==1||!entry?.isFile()||entry.isSymbolicLink())throw new Error('Cursor bundle rule requires one ordinary direct file.');
    const {bytes,mode,packageSha256}=readCursorBundleRuleSource(join(physical,entry.name),entry.name);
    const referencedCredentials=assertNoRawSecrets(bytes.toString('utf8'),'Cursor bundle rule');
    const digest=createHash('sha256').update(bytes).digest('hex');
    return {fullPath:physical,sha256:createHash('sha256').update(`${entry.name}\0${digest}\0${bytes.length}\0${mode}`).digest('hex'),referencedCredentials:[...referencedCredentials].sort(),files:[entry.name],contents:new Map([[entry.name,bytes]]),modes:new Map([[entry.name,mode&0o777]]),singleContent:bytes,cursorPackageSha256:packageSha256};
  }
  const files: { rel: string; sha256: string; size: number; mode: number }[] = [];
  const contents=new Map<string,Buffer>();
  const modes=new Map<string,number>();
  const referenced = new Set<string>();
  let singleContent:Buffer|undefined;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const target = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Bundle component cannot contain symlinks: ${target}`);
      if (entry.isDirectory()) { walk(target); continue; }
      if (!entry.isFile()) throw new Error(`Unsupported file entry in bundle component: ${target}`);
      const bytes = readFileSync(target);
      singleContent=files.length===0&&bytes.length<=128*1024?bytes:undefined;
      const rel = relative(physical, target).split(sep).join('/');
      contents.set(rel,bytes);
      modes.set(rel,lstatSync(target).mode&0o777);
      if (rel.endsWith('.json')) {
        const parsed = JSON.parse(bytes.toString('utf8')) as unknown;
        for (const ref of assertNoRawSecrets(parsed, `${relPath}/${rel}`)) referenced.add(ref);
      } else {
        assertNoRawSecrets(bytes.toString('utf8'), `${relPath}/${rel}`);
      }
      files.push({ rel, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.byteLength, mode: lstatSync(target).mode & 0o777 });
    }
  };
  walk(physical);
  if (!files.length) throw new Error(`Bundle component directory is empty: ${relPath}`);
  const digest = createHash('sha256').update(files.map(f => `${f.rel}\0${f.sha256}\0${f.size}\0${f.mode}`).join('\n')).digest('hex');
  return { fullPath: physical, sha256: digest, referencedCredentials: [...referenced].sort(), files: files.map(file => file.rel), contents, modes, ...(files.length===1&&singleContent?{singleContent}:{}) };
}

function projectedDefinitionPath(kind: CapabilityKind, name: string, harness: NativeHarness, files: string[]): string | undefined {
  if(harness==='opencode'&&kind==='tool'&&files.length===1&&/\.(?:ts|js)$/i.test(files[0]!))return name+files[0]!.slice(files[0]!.lastIndexOf('.')).toLowerCase();
  if (kind === 'skill') return `${name}/`;
  if (!['rule', 'workflow', 'prompt-command', 'shell-command', 'agent', 'subagent'].includes(kind) || files.length !== 1) return undefined;
  if(kind==='workflow'||kind==='prompt-command') return workflowProjectedFilename(kind,name,harness,files);
  const sourcePath = files[0]!;
  const sourceExtension = sourcePath.slice(sourcePath.lastIndexOf('.')).toLowerCase();
  if (kind === 'agent' || kind === 'subagent') return `${name}.${harness === 'codex' ? 'toml' : sourceExtension.slice(1)}`;
  if (kind === 'rule') return `${name}${harness === 'cursor' ? '.mdc' : '.md'}`;
  return `${name}${sourceExtension}`;
}

function loadBundleManifest(bundleDir: string): BundleManifest {
  const dir = resolve(bundleDir);
  if (!existsSync(dir) || lstatSync(dir).isSymbolicLink() || !lstatSync(dir).isDirectory()) {
    throw new Error(`Bundle directory does not exist: ${bundleDir}`);
  }
  const manifestPath = join(dir, 'bundle.json');
  if (!existsSync(manifestPath) || !lstatSync(manifestPath).isFile() || lstatSync(manifestPath).size > 2 * 1024 * 1024) {
    throw new Error('Bundle directory must contain a regular bundle.json manifest.');
  }
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<BundleManifest>;
  if (!parsed || parsed.schemaVersion !== 1 || typeof parsed.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(parsed.name) || typeof parsed.version !== 'string' || !semver.valid(parsed.version) || typeof parsed.description !== 'string' || !parsed.description.trim() || !Array.isArray(parsed.components) || !parsed.components.length) {
    throw new Error('Invalid bundle.json manifest (requires schemaVersion 1, name, valid SemVer version, description, and non-empty components array).');
  }
  if (parsed.minHostVersions !== undefined && (!parsed.minHostVersions || typeof parsed.minHostVersions !== 'object' || Array.isArray(parsed.minHostVersions) || Object.values(parsed.minHostVersions).some(version => typeof version !== 'string' || semver.valid(version) === null))) {
    throw new Error('Invalid bundle minimum host versions; use exact SemVer floors.');
  }
  const seenIds = new Set<string>();
  for (const component of parsed.components) {
    if (!component || typeof component.id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(component.id)) throw new Error('Invalid bundle component id.');
    if (seenIds.has(component.id)) throw new Error(`Duplicate bundle component id: ${component.id}`);
    seenIds.add(component.id);
    if (!allowedBundleKinds.includes(component.kind)) throw new Error(`Unsupported component kind in bundle: ${component.kind}`);
    if (typeof component.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(component.name)) throw new Error(`Invalid component name: ${component.name}`);
    if (typeof component.version !== 'string' || !semver.valid(component.version)) throw new Error(`Invalid SemVer version for component ${component.id}`);
    if (typeof component.path !== 'string' || !component.path.trim()) throw new Error(`Missing component path for ${component.id}`);
    if(component.nativeEntrypoints!==undefined)component.nativeEntrypoints=parseNativeEntrypoints(component.nativeEntrypoints,component.kind);
  }
  return parsed as BundleManifest;
}

function bundleTargetRoot(path: string): string {
  const absolute = resolve(path);
  if (!existsSync(absolute)) return absolute;
  if (!lstatSync(absolute).isDirectory()) throw new Error('Bundle target must be an actual directory.');
  return realpathSync(absolute);
}

function bundlePlanIdentity(plan: Omit<BundlePreviewPlan, 'planId' | 'createdAt'>): string {
  return `bundle-plan--${createHash('sha256').update(JSON.stringify(plan)).digest('hex')}`;
}

function buildBundlePlan(
  bundleDir: string,
  options: {
    harness: NativeHarness;
    scope?: WiringScope;
    allowDeclarativeAgents?: boolean;
    hostVersion?: string;
    includeOptional?: string[];
    excludeOptional?: string[];
    homeDir?: string;
    home?: string;
  }
): BundlePreviewPlan {
  const scope: WiringScope = options.scope ?? 'global';
  const allowAgents = options.allowDeclarativeAgents === true;
  const homeDir = bundleTargetRoot(options.homeDir ?? (scope === 'project' ? process.cwd() : process.env.HOME ?? process.cwd()));
  const manifest = loadBundleManifest(bundleDir);
  const physicalBundleDir = realpathSync(resolve(bundleDir));
  const manifestSha256 = createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
  const harness = options.harness;
  const minHostVersion = manifest.minHostVersions?.[harness] ?? null;
  const hostVersion = options.hostVersion ?? null;
  const hostCompatible = minHostVersion === null
    ? hostVersion === null || semver.valid(hostVersion) !== null
    : hostVersion !== null && semver.valid(hostVersion) !== null && semver.gte(hostVersion, minHostVersion);
  const blockers: string[] = [];
  if (!hostCompatible) {
    blockers.push(minHostVersion === null
      ? `Host ${harness} declared version must be exact SemVer.`
      : `Host ${harness} declared version ${hostVersion ?? 'not supplied'} does not meet minimum required floor ${minHostVersion}; provide an exact SemVer version.`);
  }

  const includeOptional = options.includeOptional ? new Set(options.includeOptional) : null;
  const excludeOptional = new Set(options.excludeOptional ?? []);
  const componentMap = new Map(manifest.components.map(c => [c.id, c]));

  const hashedConfigSources=new Map<string,{files:string[];content:Buffer|undefined}>();
  const previews: BundleComponentPreview[] = manifest.components.map(component => {
    const required = component.required !== false;
    const supportInfo = capabilitySupportInfo(component.kind, harness, scope, allowAgents);
    const adapterSupport = (component.kind === 'agent' || component.kind === 'subagent') && !allowAgents
      ? 'disabled-by-policy' as const
      : supportInfo.support;
    const issues: string[] = [];
    let sha256 = '';
    let referencedCredentials: string[] = [];
    let files: string[] = [];
    let projectionFiles:string[]=[];
    let singleContent:Buffer|undefined;
    try {
      const hashed = hashDirectorySafe(physicalBundleDir,component.path,harness==='cursor'&&component.kind==='rule');
      sha256 = hashed.sha256;
      referencedCredentials = hashed.referencedCredentials;
      files = hashed.files;
      projectionFiles=files;
      singleContent=hashed.singleContent;
      if(['rule','agent','subagent'].includes(component.kind)){
        const selectedEntry=component.nativeEntrypoints?.byHarness[harness];
        if(selectedEntry){
          const entryMode=hashed.modes?.get(selectedEntry);
          if(!hashed.files.includes(selectedEntry)||entryMode===undefined||(entryMode&0o111)!==0)throw new Error('Explicit native entrypoint is missing from the package or is executable.');
          projectionFiles=[selectedEntry];singleContent=hashed.contents?.get(selectedEntry);
          if(!singleContent)throw new Error('Explicit native entrypoint bytes were not captured from the verified package.');
          if(/\.(?:md|mdc)$/i.test(selectedEntry))assertNoPackageSiblingReferences({path:selectedEntry,mode:0,size:singleContent.length,sha256:createHash('sha256').update(singleContent).digest('hex')} as never,singleContent);
        }else if(hashed.files.length>1)throw new Error('Multi-file native bundle component requires an explicit version-1 entrypoint for the selected harness.');
      }
      if(harness==='opencode'&&(component.kind==='mcp'||component.kind==='lsp'))hashedConfigSources.set(component.id,{files,content:singleContent});
    } catch (error) {
      issues.push(error instanceof Error ? error.message : 'Component validation failed.');
    }

    const formatIssue=sha256&&adapterSupport==='native'?(workflowDefinitionFormatIssue(component.kind,harness,projectionFiles)??(harness==='opencode'?previewOpenCodeBundleDefinition(component.kind,component.name,projectionFiles,singleContent,homeDir,scope):harness==='cursor'&&component.kind==='rule'?previewCursorBundleRule(component.name,projectionFiles,singleContent,homeDir,scope):undefined)):undefined;
    const rawSupport=formatIssue?'unsupported' as const:adapterSupport;
    if(formatIssue) issues.push(formatIssue);
    let selected: boolean;
    if (required) {
      selected = true;
    } else if (excludeOptional.has(component.id)) {
      selected = false;
    } else if (includeOptional) {
      selected = includeOptional.has(component.id);
    } else {
      selected = rawSupport === 'native';
    }

    if (selected && rawSupport !== 'native') {
      issues.push(required
        ? `Required component "${component.id}" (${component.kind}) is ${rawSupport} on ${harness}.`
        : `Selected optional component "${component.id}" (${component.kind}) is ${rawSupport} on ${harness}.`);
    }

    const targetRoot = rawSupport === 'native' ? nativeCapabilityTarget(component.kind, harness, homeDir, scope) : undefined;
    const destination = targetRoot ? relative(homeDir, targetRoot) || '.' : null;

    return {
      id: component.id,
      kind: component.kind,
      name: component.name,
      version: component.version,
      path: component.path,
      sha256,
      required,
      selected,
      support: rawSupport,
      adapterEvidence: supportInfo.evidence,
      supportReason: formatIssue ?? supportInfo.reason,
      destination,
      permissions: impliedPermissionsForKind(component.kind,harness),
      referencedCredentials,
      dependsOn: component.dependsOn ?? [],
      conflictsWith: component.conflictsWith ?? [],
      ...(component.nativeEntrypoints?{nativeEntrypoints:component.nativeEntrypoints}:{}),
      issues
    };
  });

  // Named commands and raw dynamic config cannot share a statically
  // qualified OpenCode command namespace. Use the same native renderer as
  // registered Companion/direct wiring, with the exact bytes already hashed.
  const selectedOpenCodeCommands=harness==='opencode'&&previews.some(item=>item.selected&&item.support==='native'&&['workflow','prompt-command','shell-command'].includes(item.kind));
  if(selectedOpenCodeCommands){
    for(const preview of previews){
      if(!preview.selected||preview.support!=='native'||(preview.kind!=='mcp'&&preview.kind!=='lsp'))continue;
      const source=hashedConfigSources.get(preview.id);
      if(!source){
        preview.issues.push('OpenCode mixed bundle configuration source is not verified; no component can be imported.');continue;
      }
      const health=previewOpenCodeBundleConfig(preview.kind,source.files,source.content,homeDir,scope);
      if(health.usesRawSubstitutions){
        preview.issues.push('OpenCode named commands cannot be combined with projected configuration containing raw environment/file substitutions; use static configuration or a separate host authority. No secret values were resolved.');
      }else if(!health.ok){
        preview.issues.push('OpenCode mixed bundle prospective configuration could not be safely qualified from the exact hashed source.');
      }
    }
  }

  const projected = new Map<string, BundleComponentPreview>();
  for (const preview of previews) {
    if (!preview.selected || preview.support !== 'native' || !preview.sha256) continue;
    const manifestComponent = componentMap.get(preview.id)!;
    const hash = hashDirectorySafe(physicalBundleDir,manifestComponent.path,harness==='cursor'&&preview.kind==='rule');
    const nativeFile=preview.nativeEntrypoints?.byHarness[harness];
    const projectionFiles=nativeFile?[nativeFile]:hash.files;
    const relativePath = projectedDefinitionPath(preview.kind, preview.name, harness, projectionFiles);
    if (!relativePath || !preview.destination) continue;
    // Native standalone .js/.ts tools share a logical basename. Commands
    // (workflow/prompt/shell) also share one namespace, regardless of kind.
    const key = harness==='opencode'&&['tool','workflow','prompt-command','shell-command'].includes(preview.kind)
      ? `${preview.destination}/${preview.name}` : `${preview.destination}/${relativePath}`;
    const prior = projected.get(key);
    if (prior) {
      const issue = `Destination collision: component "${preview.id}" and "${prior.id}" both write ${key}.`;
      preview.issues.push(issue);
      prior.issues.push(issue);
    } else projected.set(key, preview);
  }

  const selectedIds = new Set(previews.filter(c => c.selected).map(c => c.id));
  for (const preview of previews) {
    if (!preview.selected) continue;
    for (const dep of preview.dependsOn) {
      if (!componentMap.has(dep)) {
        preview.issues.push(`Missing declared dependency "${dep}" in bundle manifest.`);
      } else if (!selectedIds.has(dep)) {
        preview.issues.push(`Required dependency "${dep}" is not selected.`);
      }
    }
    for (const conflict of preview.conflictsWith) {
      if (selectedIds.has(conflict)) {
        preview.issues.push(`Selected component "${preview.id}" conflicts with selected component "${conflict}".`);
      }
    }
    blockers.push(...preview.issues);
  }

  const material: Omit<BundlePreviewPlan, 'planId' | 'createdAt'> = {
    schemaVersion: 2,
    bundleDir: physicalBundleDir,
    manifestSha256,
    homeDir,
    bundleName: manifest.name,
    bundleVersion: manifest.version,
    publisher: manifest.publisher ?? 'not-asserted',
    license: manifest.license ?? 'not-declared',
    harness,
    scope,
    ...(allowAgents ? { allowDeclarativeAgents: true } : {}),
    hostVersion,
    minHostVersion,
    hostCompatible,
    valid: blockers.length === 0,
    blockers,
    components: previews
  };

  return { ...material, planId: bundlePlanIdentity(material), createdAt: new Date().toISOString() };
}

export function previewBundlePlan(bundleDir: string, options: Parameters<typeof buildBundlePlan>[1]): BundlePreviewPlan {
  const home = options.home ?? dataHome();
  const plan = buildBundlePlan(bundleDir, options);
  mkdirSync(bundlePlansDir(home), { recursive: true, mode: 0o700 });
  const path = join(bundlePlansDir(home), `${plan.planId}.json`);
  if (existsSync(path)) return loadPreparedBundlePlan(plan.planId, home);
  writeFileSync(path, `${JSON.stringify(plan, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  return plan;
}

function loadPreparedBundlePlan(planId: string, home: string): BundlePreviewPlan {
  if (!/^bundle-plan--[a-f0-9]{64}$/.test(planId)) throw new Error('Invalid or legacy bundle plan ID; run preview again.');
  const path = join(bundlePlansDir(home), `${planId}.json`);
  if (!existsSync(path)) throw new Error(`Prepared bundle plan not found: ${planId}`);
  if (!lstatSync(path).isFile() || lstatSync(path).size > 2 * 1024 * 1024) throw new Error('Prepared bundle plan is not a bounded regular file.');
  const plan = JSON.parse(readFileSync(path, 'utf8')) as BundlePreviewPlan;
  if (!plan || plan.schemaVersion !== 2 || plan.planId !== planId) throw new Error('Invalid prepared bundle plan; run preview again.');
  const { planId: _id, createdAt: _createdAt, ...material } = plan;
  if (bundlePlanIdentity(material) !== planId) throw new Error('Prepared bundle plan identity changed; run preview again.');
  return plan;
}

export function applyBundlePlan(
  planId: string,
  options: {
    approveComponentHashes: Record<string, string>;
    homeDir?: string;
    home?: string;
    failAtComponentIndex?: number;
  }
): BundleTransactionRecord {
  const home = options.home ?? dataHome();
  const plan = loadPreparedBundlePlan(planId, home);
  const scope: WiringScope = plan.scope ?? 'global';
  const allowAgents = plan.allowDeclarativeAgents === true;
  const homeDir = bundleTargetRoot(options.homeDir ?? (scope === 'project' ? process.cwd() : process.env.HOME ?? process.cwd()));
  if (homeDir !== plan.homeDir) throw new Error('Bundle target differs from the reviewed plan; run preview again.');
  if (!plan.valid || plan.blockers.length) {
    throw new Error(`Cannot apply invalid bundle plan (${plan.blockers.join('; ')})`);
  }
  const selected = plan.components.filter(c => c.selected);
  if (!selected.length) throw new Error('Bundle plan selects no components to apply.');

  // Verify explicit per-component exact-hash approval (zero trust inheritance) and re-check disk bytes before any write.
  const verifiedPaths = new Map<string, string>();
  const cursorPackageDigests=new Map<string,string>();
  for (const component of selected) {
    if (options.approveComponentHashes[component.id] !== component.sha256) {
      throw new Error(`Component "${component.id}" requires explicit exact-hash approval (${component.sha256}); trust is never inherited across a bundle.`);
    }
    const fresh = hashDirectorySafe(plan.bundleDir,component.path,plan.harness==='cursor'&&component.kind==='rule');
    if (fresh.sha256 !== component.sha256) {
      throw new Error(`Bundle component "${component.id}" changed on disk after preview; re-run preview before applying.`);
    }
    verifiedPaths.set(component.id, fresh.fullPath);
    if(plan.harness==='cursor'&&component.kind==='rule'){
      if(!fresh.cursorPackageSha256)throw new Error('Exact reviewed Cursor rule package digest unavailable.');
      cursorPackageDigests.set(component.id,fresh.cursorPackageSha256);
    }
  }

  // Re-evaluate manifest, all selected and unselected components, permissions, support and destinations
  // against the current adapter before any import/trust/native writes. Host version here is declared,
  // not a verified native handshake or executable observation.
  const freshPlan = buildBundlePlan(plan.bundleDir, {
    harness: plan.harness, scope, allowDeclarativeAgents: allowAgents,
    ...(plan.hostVersion === null ? {} : { hostVersion: plan.hostVersion }),
    includeOptional: plan.components.filter(component => !component.required && component.selected).map(component => component.id),
    homeDir
  });
  if (!freshPlan.valid || freshPlan.planId !== planId) {
    const rawExpansion=freshPlan.blockers.some(blocker=>blocker.includes('raw environment/file substitutions'));
    throw new Error('Bundle manifest or reviewed wiring plan changed; run preview again.'+(rawExpansion?' OpenCode named commands cannot be combined with raw environment/file substitutions.':''));
  }

  // Handle upgrade cleanly: if an older applied version of this bundle exists on the same harness, remember it.
  const state = readBundleState(home);
  const previousApplied = [...state.transactions].reverse().find(tx => tx.bundleName === plan.bundleName && tx.harness === plan.harness && (tx.scope ?? 'global') === scope && tx.homeDir === homeDir && tx.state === 'applied');
  let rolledBackPrevious = false;
  if (previousApplied) {
    for (const comp of [...previousApplied.components].reverse()) {
      restoreWiring(comp.wiringTransaction, home, previousApplied.homeDir);
    }
    rolledBackPrevious = true;
  }

  const landed: BundleInstalledComponent[] = [];
  const appliedTransactions: string[] = [];

  try {
    selected.forEach((component, index) => {
      if (options.failAtComponentIndex !== undefined && index === options.failAtComponentIndex) {
        throw new Error(`Injected bundle apply failure at component index ${index} (${component.id}).`);
      }
      const sourcePath = verifiedPaths.get(component.id)!;
      let registryId: string;
      if (component.kind === 'skill') {
        const scan = scanSkills(dirname(sourcePath), [{ path: sourcePath, harness: `bundle:${plan.bundleName}` }]);
        const imported = importSkills(scan, home);
        const skill = imported.skills.find(s => s.name === component.name);
        if (!skill) throw new Error(`Failed to stage skill component "${component.id}".`);
        trustSkill(skill.id, home);
        registryId = skill.id;
      } else {
        const imported = importCapability(component.kind, sourcePath, {
          home,
          name: component.name,
          description: `${plan.bundleName}@${plan.bundleVersion} component ${component.id}`,
          allowDeclarativeAgents: allowAgents,
          ...(component.nativeEntrypoints?{nativeEntrypoints:component.nativeEntrypoints}:{}),
          ...(plan.harness==='cursor'&&component.kind==='rule'?{expectedPackageSha256:cursorPackageDigests.get(component.id)!,strictCursorRuleSource:true,refuseRegistryRecovery:true}: {})
        });
        trustCapability(imported.id, home);
        approveCapabilityActivation(imported.id, home, plan.harness);
        registryId = imported.id;
      }
      // Run dry preview health check before wiring each component.
      const preview = previewCapabilityWiring(registryId, plan.harness, homeDir, home, scope, allowAgents);
      if (!preview.health.ok) {
        throw new Error(`Pre-wire health check failed for bundle component "${component.id}".`);
      }
      const wired = wireCapability(registryId, plan.harness, homeDir, home, scope, allowAgents);
      appliedTransactions.push(wired.transaction);
      landed.push({
        componentId: component.id,
        kind: component.kind,
        name: component.name,
        version: component.version,
        sha256: component.sha256,
        registryId,
        wiringTransaction: wired.transaction
      });
    });
  } catch (error) {
    // Atomic rollback of every component wired during this failed bundle apply.
    for (const txId of [...appliedTransactions].reverse()) {
      try { restoreWiring(txId, home, homeDir); } catch { /* Best-effort restore of remaining components. */ }
    }
    // If we had rolled back a previous version for an upgrade, re-wire the previous version so upgrade failure leaves prior state intact!
    if (rolledBackPrevious && previousApplied) {
      const restoredComps: BundleInstalledComponent[] = [];
      for (const comp of previousApplied.components) {
        try {
          const rewired = wireCapability(comp.registryId, previousApplied.harness, previousApplied.homeDir, home, previousApplied.scope ?? 'global');
          restoredComps.push({ ...comp, wiringTransaction: rewired.transaction });
        } catch { /* Preserve original error if rewire fails. */ }
      }
      if (restoredComps.length === previousApplied.components.length) {
        previousApplied.components = restoredComps;
        writeBundleState(state, home);
      }
    }
    throw error;
  }

  if (previousApplied) {
    previousApplied.state = 'rolled-back';
    previousApplied.rolledBackAt = new Date().toISOString();
  }

  const record: BundleTransactionRecord = {
    transactionId: `bundle-tx--${randomUUID()}`,
    planId,
    bundleName: plan.bundleName,
    bundleVersion: plan.bundleVersion,
    harness: plan.harness,
    scope,
    homeDir,
    state: 'applied',
    appliedAt: new Date().toISOString(),
    ...(previousApplied ? { upgradedFromTransactionId: previousApplied.transactionId } : {}),
    components: landed
  };
  state.transactions.push(record);
  writeBundleState(state, home);
  return record;
}

export function rollbackBundle(
  transactionId: string,
  options: { home?: string; homeDir?: string } = {}
): { transactionId: string; harness: NativeHarness; restoredComponents: number } {
  const home = options.home ?? dataHome();
  const state = readBundleState(home);
  const record = state.transactions.find(tx => tx.transactionId === transactionId);
  if (!record) throw new Error(`Unknown bundle transaction: ${transactionId}`);
  if (record.state === 'rolled-back') throw new Error(`Bundle transaction is already rolled back: ${transactionId}`);
  const targetHome = bundleTargetRoot(options.homeDir ?? record.homeDir);
  if (targetHome !== bundleTargetRoot(record.homeDir)) throw new Error('Bundle rollback target differs from the recorded transaction.');
  for (const comp of [...record.components].reverse()) {
    restoreWiring(comp.wiringTransaction, home, targetHome);
  }
  record.state = 'rolled-back';
  record.rolledBackAt = new Date().toISOString();
  writeBundleState(state, home);
  return { transactionId, harness: record.harness, restoredComponents: record.components.length };
}

export function listBundleStatus(home = dataHome()): { version: 1; transactions: Omit<BundleTransactionRecord, 'homeDir'>[] } {
  const state = readBundleState(home);
  return {
    version: 1,
    transactions: state.transactions.map(({ homeDir: _homeDir, ...rest }) => rest)
  };
}
