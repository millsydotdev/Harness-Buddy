import { createHash, randomUUID } from 'node:crypto';
import { assertNativeWriter, markNativeWriterMutation, withNativeWriter, type NativeWriterToken } from './native_writer.js';
import { runNativeHostMutation } from './native_host_process.js';
import { ensureWindowsPrivateDirectory,prepareWindowsAclReplacement,replaceWindowsAclFile,readWindowsPrivateBytes,verifyWindowsPrivateFile,windowsPrivateAcl,writePrivateNewFile } from './windows_acl.js';
import { homedir } from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, opendirSync, openSync, readSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { dataHome, isExecutableResource, readRegistry, skillPermissions, writeRegistry } from './store.js';
import { classifySkillFile, getSkill, skillResourcePathsForPermissions, trustedSkillResourcePaths } from './skills.js';
import { runtimeEligibility } from './lifecycle-state.js';
import { assertGeminiHookPackage, assertNoRawSecrets, assertSafeMcpDefinition, capabilityActivationCurrent, impliedPermissionsForKind, nativeWorkflowDefinitionPath, workflowActivationPermissionsHash, mergeAntigravityHooks, mergeCodexTomlMcp, mergeGooseYamlMcp, mergeManagedRuleBlock, parseJsoncObject, parseOpenCodeNamedCommand, parseCursorMdcRule, parseMcpConfigText, patchJsoncTopLevelKey, redactSecretsInText, renderCursorMdcRule, renderGooseYamlRecipe, renderMarkdownAgentToCodexToml, toggleCodexTomlPlugin, verifyNativeConfigHealth, type NativeConfigHealthReport } from './native_config.js';
import { assertClaudeHookEvents } from './claude_hook.js';
import { renderGeminiCommand } from './gemini_command.js';
import { piAgentDirectory } from './host_config_paths.js';
import { renderPiPrompt } from './pi_prompt.js';
import { renderAntigravityRule } from './antigravity_rule.js';
import { activeGooseConfigDirectory } from './host_config_paths.js';
import { mergeGooseHintsRule, validateManagedRuleBoundaries, containsManagedInstructionMarker } from './goose_rule.js';
import { mergeNativeLspConfig } from './lsp.js';
import { renderGeminiSubagent } from './gemini_subagent.js';
import { assertGeminiSkillManifestName,assertGeminiSkillNamespace } from './gemini_skill_namespace.js';
import { parseClaudeWorkflow, inspectClaudePluginWorkflows } from './claude_workflow.js';
import { parseGooseRecipe } from './goose_recipe.js';
import { recordAuditEvent } from './security_guard.js';
import { REVIEWED_RULE_REFERENCE_MARKER,hasReviewedRuleReferenceMarker,assertReviewedRuleReferenceRecord,capabilityNativeEntrypointsHash } from './types.js';
import { assertReviewedStandaloneRuleAdmission } from './reviewed_candidate_intake.js';
import type { CapabilityKind, CapabilityNativeEntrypoints, CapabilityRecord, Registry, SkillFile } from './types.js';
import type { NativeHarness } from './harness_adapters.js';
import { harnessAdapterEnabled, nativeRoots, projectNativeRoots } from './harness_adapters.js';
import { selectedHostEnvironment } from './host_config_paths.js';
import { openCodeGlobalConfigRoot } from './opencode_setup.js';
import { classifyOpenCodePluginEvidence, resolveOpenCodePluginTarget, type OpenCodePluginLifecycleEvidence, type OpenCodePluginScope } from './opencode-plugin-evidence.js';

export type { NativeHarness } from './harness_adapters.js';

const kinds: CapabilityKind[] = ['skill', 'rule', 'workflow', 'tool', 'mcp', 'lsp', 'prompt-command', 'shell-command', 'agent', 'subagent', 'plugin', 'hook'];
const skippedDirs = new Set(['.git', 'node_modules', '.cache', '__pycache__']);
const sensitivePath = /(^|\/)(\.env(?:\..*)?|credentials?(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519)|[^/]*(?:private[-_]?key|token|secret)[^/]*)$/i;
const sensitiveContent = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16})\b|["'](?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret|secret|token|authorization|x-api-key)["']\s*:\s*["'](?!\$\{)[^"']{8,}["']/i;

export type CapabilityOptions = { name?: string; description?: string; home?: string; allowDeclarativeAgents?: boolean; pinnedSourceUrl?: string; expectedPackageSha256?: string; expectedRevision?: string | null; refuseRegistryRecovery?: boolean; reviewedSource?: { url: string; manifestSha256: string }; reviewedRuleAdmission?:object; strictCursorRuleSource?:boolean; nativeEntrypoints?: CapabilityNativeEntrypoints };

export function parseNativeEntrypoints(value:unknown,kind:CapabilityKind):CapabilityNativeEntrypoints{
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Native entrypoint metadata must be a versioned object.');
  const row=value as Record<string,unknown>;
  if(Object.keys(row).sort().join(',')!=='byHarness,version'||row.version!==1||!row.byHarness||typeof row.byHarness!=='object'||Array.isArray(row.byHarness))throw new Error('Native entrypoint metadata requires version 1 and a byHarness map.');
  if(!['rule','agent','subagent'].includes(kind))throw new Error('Native entrypoint metadata currently applies only to native rule and declarative agent definitions.');
  const raw=row.byHarness as Record<string,unknown>,byHarness:Record<string,string>={};
  if(!Object.keys(raw).length||Object.keys(raw).length>9)throw new Error('Native entrypoint metadata must name at least one supported harness and no more than nine.');
  for(const harness of Object.keys(raw).sort()){
    const path=raw[harness];
    if(!Object.hasOwn(nativeRoots,harness)||typeof path!=='string'||path.length>1024||isAbsolute(path)||path.includes('\\')||path.split('/').some(part=>!part||part==='.'||part==='..'))throw new Error('Native entrypoint metadata contains an unsupported harness or unsafe relative path.');
    if(kind==='rule'?!/\.(?:md|mdc)$/i.test(path):!/\.(?:md|toml)$/i.test(path))throw new Error('Native entrypoint file extension does not match its capability kind.');
    byHarness[harness]=path;
  }
  return {version:1,byHarness};
}

const MAX_CAPABILITY_DEPTH=16;
const MAX_CAPABILITY_ENTRIES=2048;
const MAX_CAPABILITY_FILES=256;
const MAX_CAPABILITY_FILE_BYTES=2*1024*1024;
const MAX_CAPABILITY_BYTES=8*1024*1024;

/** Read a fixed-size regular file; never follow symlinks or let a growing
 * source allocate arbitrary memory after the initial stat. */
function readBoundedCapabilityFile(path:string, singleLink=false,maxBytes=MAX_CAPABILITY_FILE_BYTES,expectedIdentity?:NamedFileIdentity):{contents:Buffer;mode:number;nativeMode:number}{
  if(realpathSync(path)!==path)throw new Error('Capability package path changed or is a symlink.');
  if(singleLink){const owner=lstatSync(path);if(!owner.isFile()||owner.isSymbolicLink()||owner.size>maxBytes)throw new Error('Capability file exceeds its size limit or is not a regular file.');if(owner.nlink!==1)throw new Error('Capability file is not uniquely linked.');}
  const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try {
    const before=fstatSync(fd);
    if (expectedIdentity && JSON.stringify(namedIdentity(fstatSync(fd,{bigint:true})))!==JSON.stringify(expectedIdentity)) throw new Error('Named native definition identity changed before reading.');
    if(!before.isFile()||(singleLink&&before.nlink!==1)||before.size>maxBytes)throw new Error('Capability file exceeds its size limit or is not a regular file.');
    const contents=Buffer.alloc(before.size);
    let total=0;
    while(total<contents.length){
      const n=readSync(fd,contents,total,contents.length-total,total);
      if(!n)throw new Error('Capability file changed during import.');
      total+=n;
    }
    const extra=Buffer.alloc(1);
    const after=fstatSync(fd), current=lstatSync(path);
    if(readSync(fd,extra,0,1,total)!==0||after.size!==before.size||
        after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs||
        current.ino!==before.ino||current.dev!==before.dev||current.mtimeMs!==before.mtimeMs||
        current.ctimeMs!==before.ctimeMs||(singleLink&&(after.nlink!==1||current.nlink!==1))||current.isSymbolicLink())throw new Error('Capability file changed during import.');
    return {contents,mode:before.mode&0o111?1:0,nativeMode:before.mode&0o777};
  }finally{closeSync(fd);}
}

function packageFiles(root: string, formatVersion?: 2, singleLink=false): { files: SkillFile[]; contents: Map<string, Buffer>; sha256: string } {
  if(lstatSync(root).isSymbolicLink())throw new Error('Capability root cannot be a symbolic link.');
  const physicalRoot = realpathSync(root);
  const rows: SkillFile[] = [];
  const contents = new Map<string, Buffer>();
  let entries=0,total=0;
  const visit = (dir: string,depth:number): void => {
    if(depth>MAX_CAPABILITY_DEPTH||realpathSync(dir)!==dir)throw new Error('Capability package exceeds depth limit or contains a symlink.');
    const handle=opendirSync(dir);
    try {
      for(let entry=handle.readSync();entry;entry=handle.readSync()){
        if(++entries>MAX_CAPABILITY_ENTRIES)throw new Error('Capability package exceeds entry-count limit.');
        if (skippedDirs.has(entry.name)) continue;
        const path = join(dir, entry.name);
        if (entry.isSymbolicLink()) throw new Error('Capability packages cannot contain symbolic links.');
        if (entry.isDirectory()) { visit(path,depth+1); continue; }
        if (!entry.isFile()) throw new Error('Unsupported capability package entry.');
        if(rows.length>=MAX_CAPABILITY_FILES)throw new Error('Capability package exceeds file-count limit.');
        const rel = relative(physicalRoot, path).split(sep).join('/');
        if (sensitivePath.test(rel)||/[\0\r\n\\]/.test(rel)) throw new Error('Credential-like or invalid capability file path excluded.');
        const {contents:bytes,mode}=readBoundedCapabilityFile(path,singleLink);
        total+=bytes.byteLength;
        if(total>MAX_CAPABILITY_BYTES)throw new Error('Capability package exceeds aggregate size limit.');
        if (sensitiveContent.test(bytes.toString('utf8'))) throw new Error(`Credential-like content excluded from capability package: ${rel}`);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const classification = classifySkillFile(rel, mode);
        rows.push({ path: rel, sha256, size: bytes.byteLength, ...(formatVersion === 2 ? { mode, classification } : {}) });
        contents.set(rel, bytes);
      }
    }finally{handle.closeSync();}
  };
  visit(physicalRoot,0);
  if (!rows.length) throw new Error('Capability package is empty.');
  rows.sort((a, b) => a.path.localeCompare(b.path));
  const sha256 = createHash('sha256').update(rows.map(file => formatVersion === 2 ? `${file.path}\0${file.sha256}\0${file.size}\0${file.mode}\0${file.classification}` : `${file.path}\0${file.sha256}\0${file.size}`).join('\n')).digest('hex');
  return { files: rows, contents, sha256 };
}

export function isReviewedRuleReference(item:Pick<CapabilityRecord,'kind'|'files'>):boolean {
  return hasReviewedRuleReferenceMarker(item.files);
}
function assertNotReviewedRuleReference(item:Pick<CapabilityRecord,'kind'|'files'>):void {
  if(isReviewedRuleReference(item))throw new Error('Reviewed standalone rule is reference-only; runtime trust, sync and native activation are not available.');
}
export function importCapability(kind: CapabilityKind, source: string, options: CapabilityOptions = {}): CapabilityRecord {
  if (!kinds.includes(kind) || kind === 'skill') throw new Error('Import skills with `harness-buddy install`; capability import accepts tools, rules, workflows, MCPs, commands, plugins, hooks, and opt-in declarative agents.');
  if ((kind === 'agent' || kind === 'subagent') && !options.allowDeclarativeAgents) throw new Error('Agent and subagent capabilities are disabled; delegation is not supported.');
  const home = options.home ?? dataHome();
  const root = resolve(source);
  if (!existsSync(root) || lstatSync(root).isSymbolicLink() || !lstatSync(root).isDirectory()) throw new Error('Capability source must be a real local directory.');
  const name = options.name ?? basename(root).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64) throw new Error('Capability names must use lowercase letters, digits, and single hyphens (max 64 characters).');
  const description = (options.description ?? `${kind} capability imported for native harness use.`).trim();
  if (!description || description.length > 1024) throw new Error('Capability description must be 1–1024 characters.');
  const pinned = options.pinnedSourceUrl;
  if (pinned && !/^https:\/\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/blob\/[a-f0-9]{40}\/instructions\/[a-z0-9-]+\.instructions\.md$/.test(pinned))
    throw new Error('Invalid pinned GitHub rule provenance.');
  const reviewed=options.reviewedSource;
  if(reviewed&&(pinned||!/^https:\/\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/blob\/[a-f0-9]{40}\/[A-Za-z0-9._/-]+$/.test(reviewed.url)||! /^[a-f0-9]{64}$/.test(reviewed.manifestSha256)||! /^[a-f0-9]{64}$/.test(options.expectedPackageSha256??'')||options.expectedRevision===undefined))throw new Error('Invalid exact reviewed capability provenance.');
  if(options.strictCursorRuleSource&&(kind!=='rule'||!options.expectedPackageSha256||!/^[a-f0-9]{64}$/.test(options.expectedPackageSha256)))throw new Error('Strict Cursor rule import requires an exact reviewed rule package digest.');
  const nativeEntrypoints=options.nativeEntrypoints===undefined?undefined:parseNativeEntrypoints(options.nativeEntrypoints,kind);
  const tree = options.strictCursorRuleSource?readStrictCursorRulePackage(root):packageFiles(root,2);
  if(nativeEntrypoints!==undefined){
    for(const [harness,path] of Object.entries(nativeEntrypoints.byHarness)){
      const file=tree.files.find(candidate=>candidate.path===path);
      if(!file||file.mode!==0||!(['instructions','documentation','text-reference','template'].includes(file.classification??'')||/\.mdc$/i.test(file.path)&&file.classification==='unknown'))throw new Error('Native entrypoint must name one exact non-executable text file in the complete package.');
    }
  }
  const referenceOnly=hasReviewedRuleReferenceMarker(tree.files);
  if(referenceOnly){
    const markers=tree.files.filter(file=>hasReviewedRuleReferenceMarker([file]));
    if(kind!=='rule'||markers.length!==1||markers[0]?.path!==REVIEWED_RULE_REFERENCE_MARKER||!reviewed||options.expectedRevision===undefined||!options.refuseRegistryRecovery)throw new Error('Reserved standalone rule marker requires exact reviewed intake admission.');
    assertReviewedStandaloneRuleAdmission(options.reviewedRuleAdmission,{kind,name,home,revision:options.expectedRevision,sourceUrl:reviewed.url,manifestSha256:reviewed.manifestSha256,packageSha256:tree.sha256,markerSha256:markers[0].sha256},root);
  }else if(options.reviewedRuleAdmission)throw new Error('Reviewed standalone rule admission has no reserved marker.');

  const provenance = { path: reviewed?.url ?? pinned ?? root, harness: referenceOnly?'reviewed standalone rule reference':reviewed ? 'reviewed GitHub candidate' : pinned ? 'pinned GitHub rule' : 'local import', firstSeen: new Date().toISOString() };
  if(options.expectedPackageSha256!==undefined&&tree.sha256!==options.expectedPackageSha256)throw new Error('Reviewed capability package digest changed.');
  const id = `${kind}--${name}--${tree.sha256.slice(0, 16)}`;
  const registry = readRegistry(home, options.refuseRegistryRecovery === true);
  const existing = registry.capabilities.find(item => item.id === id);
  if (existing) {
    readVerifiedCapability(existing.id,home, options.refuseRegistryRecovery === true,options.strictCursorRuleSource===true);
    if(referenceOnly)throw new Error('Standalone rule reference already exists; use exact reviewed intake deduplication.');
    let changed=false;
    if(!existing.sources.some(sourceRecord => sourceRecord.path === provenance.path)){existing.sources.push(provenance);changed=true;}
    for(const [harness,path] of Object.entries(nativeEntrypoints?.byHarness??{})){
      const prior=existing.nativeEntrypoints?.byHarness[harness];
      if(prior&&prior!==path)throw new Error('Exact package already has a different native entrypoint for this harness.');
      if(!prior){existing.nativeEntrypoints??={version:1,byHarness:{}};existing.nativeEntrypoints.byHarness[harness]=path;existing.nativeEntrypointsHash=capabilityNativeEntrypointsHash(existing.nativeEntrypoints);changed=true;}
    }
    if(changed)writeRegistry(registry, home, options.expectedRevision);
    return existing;
  }
  const record: CapabilityRecord = {
    id, kind, name, description, sha256: tree.sha256, files: tree.files, packageFormatVersion:2,
    ...(nativeEntrypoints?{nativeEntrypoints,nativeEntrypointsHash:capabilityNativeEntrypointsHash(nativeEntrypoints)}:{}),
    sources: [provenance],
    reviewRequired: true, reviewReasons: ['New capability package requires explicit review.', ...(reviewed ? ['Reviewed local intake manifest: '+reviewed.manifestSha256+'; no runtime permission granted.'] : [])],
    runtimeTrust: 'untrusted', importedAt: new Date().toISOString()
  };
  assertReviewedRuleReferenceRecord(record);
  const transactionId = `transaction-${randomUUID()}`;
  // Qualify the exact staging parent before writing package bytes. Registry
  // publication repeats this check, but that later check is too late to
  // prevent staging through an unsupported Windows alias or linked parent.
  ensureWindowsPrivateDirectory(join(home, 'transactions'));
  const packageRoot = join(home, 'transactions', transactionId, 'capabilities', id, name);
  try {
    mkdirSync(packageRoot, { recursive: true, mode: 0o700 });
    for (const file of tree.files) {
      const target = join(packageRoot, file.path);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, tree.contents.get(file.path)!, { mode: file.mode ? 0o700 : 0o600, flag: 'wx' });
    }
    const staged=options.strictCursorRuleSource?readStrictCursorRulePackage(packageRoot):packageFiles(packageRoot,2);
    if(staged.sha256!==tree.sha256||JSON.stringify(staged.files)!==JSON.stringify(tree.files))throw new Error('Staged capability integrity check failed.');
  }catch(error){
    // Before handing off to the registry transaction, we own this staging root.
    rmSync(join(home,'transactions',transactionId),{recursive:true,force:true});
    throw error;
  }
  registry.capabilities.push(record);
  writeRegistry(registry, home, options.expectedRevision, { id: transactionId, moves: [{ staged: `transactions/${transactionId}/capabilities/${id}/${name}`, target: `library/capabilities/${id}/${name}` }],...(options.reviewedRuleAdmission?{reviewedRuleAdmission:options.reviewedRuleAdmission}:{}) });
  return record;
}

function readVerifiedCapability(id: string, home: string, refuseRegistryRecovery = false, strictCursorRule=false): { capability: CapabilityRecord; path: string; contents: Map<string, Buffer> } {
  const capability = readRegistry(home, refuseRegistryRecovery).capabilities.find(item => item.id === id);
  if (!capability) throw new Error(`Unknown capability id: ${id}`);
  const libraryPath = join(home, 'library', 'capabilities');
  const path = join(libraryPath, id, capability.name);
  if(capability.packageFormatVersion!==2)throw new Error('Legacy capability lacks mode/classification integrity. Re-import and explicitly approve the new exact digest.');
  const packageOwner = lstatSync(path, { bigint: true });
  if (!packageOwner.isDirectory() || packageOwner.isSymbolicLink()) throw new Error('Capability package root is not an ordinary directory.');
  const packageOwnerIdentity = JSON.stringify({dev:String(packageOwner.dev),ino:String(packageOwner.ino),ctimeNs:String(packageOwner.ctimeNs),mtimeNs:String(packageOwner.mtimeNs),birthtimeNs:String(packageOwner.birthtimeNs),size:String(packageOwner.size),mode:String(packageOwner.mode)});
  const physicalLibrary=realpathSync(libraryPath);
  const physicalPath=realpathSync(path);
  if(physicalPath!==join(physicalLibrary,id,capability.name))throw new Error('Capability package escaped its exact library owner.');
  // Hash the exact physical root captured above. Hashing the lexical path can
  // follow an enclosing OS path alias after it has been retargeted, while later
  // native reads still use the originally captured physical root.
  const actual = packageFiles(physicalPath,capability.packageFormatVersion,strictCursorRule&&capability.kind==='rule');
  const packageOwnerAfter = lstatSync(path, { bigint: true });
  if (!packageOwnerAfter.isDirectory() || packageOwnerAfter.isSymbolicLink() ||
      JSON.stringify({dev:String(packageOwnerAfter.dev),ino:String(packageOwnerAfter.ino),ctimeNs:String(packageOwnerAfter.ctimeNs),mtimeNs:String(packageOwnerAfter.mtimeNs),birthtimeNs:String(packageOwnerAfter.birthtimeNs),size:String(packageOwnerAfter.size),mode:String(packageOwnerAfter.mode)}) !== packageOwnerIdentity ||
      realpathSync(path) !== physicalPath || realpathSync(libraryPath) !== physicalLibrary) {
    throw new Error('Capability package path changed during integrity verification.');
  }
  if (actual.sha256 !== capability.sha256 || JSON.stringify(actual.files) !== JSON.stringify(capability.files)) throw new Error(`Capability package integrity check failed: ${id}`);
  assertReviewedRuleReferenceRecord(capability);
  // Keep subsequent verified file reads on the canonical root. On macOS the
  // system temp prefix may be an OS-managed alias (for example /var ->
  // /private/var); retaining the lexical alias makes readBoundedCapabilityFile
  // correctly reject it as an unresolved path. The package root and all files
  // were just verified against the physical library owner above, so returning
  // that captured canonical root preserves the no-follow/symlink checks.
  return { capability, path: physicalPath, contents: actual.contents };
}

export function inspectCapability(id: string, home = dataHome(), refuseRegistryRecovery = false): { capability: CapabilityRecord; path: string } {
  const { capability, path } = readVerifiedCapability(id, home, refuseRegistryRecovery);
  return { capability, path };
}

export function trustCapability(id: string, home = dataHome()): CapabilityRecord {
  const { capability } = inspectCapability(id, home);
  assertNotReviewedRuleReference(capability);
  const registry = readRegistry(home);
  const record = registry.capabilities.find(item => item.id === id)!;
  record.runtimeTrust = 'trusted';
  record.trustHash = record.sha256;
  record.reviewRequired = false;
  record.reviewReasons = [];
  writeRegistry(registry, home);
  try { recordAuditEvent({ harness: 'admin', category: 'policy', action: 'capability-trust', decision: 'allow', reason: `Trusted capability ${record.id} (${record.sha256.slice(0, 12)}).`, home }); } catch { /* non-blocking audit */ }
  return record;
}

export function approveCapabilityActivation(id: string, home = dataHome(), reviewedHarness?:NativeHarness): CapabilityRecord & { activationPermissions: string[] } {
  const { capability } = inspectCapability(id, home);
  assertNotReviewedRuleReference(capability);
  if (capability.runtimeTrust !== 'trusted' || capability.trustHash !== capability.sha256) throw new Error('Trust the exact capability hash before approving native activation.');
  const registry = readRegistry(home);
  const record = registry.capabilities.find(item => item.id === id)!;
  // A scoped bundle may preserve an existing, separately approved all-host
  // grant, but must never manufacture one from a host-specific review.
  const allHash=workflowActivationPermissionsHash(record.kind);
  const retainedAll=allHash!==undefined && record.activationHash===record.sha256 && record.activationPermissionsHash===allHash;
  record.activationHash = record.sha256;
  const permissionsHash=workflowActivationPermissionsHash(record.kind,reviewedHarness);
  if(permissionsHash&&!retainedAll) record.activationPermissionsHash=permissionsHash;
  if(record.nativeEntrypointsHash)record.activationNativeEntrypointsHash=record.nativeEntrypointsHash;
  writeRegistry(registry, home);
  try { recordAuditEvent({ harness: 'admin', category: 'policy', action: 'capability-activate-approve', decision: 'allow', reason: `Approved capability activation ${record.id} (${record.sha256.slice(0, 12)}) for ${reviewedHarness ?? 'all supported harnesses'}.`, home }); } catch { /* non-blocking audit */ }
  return {...record,activationPermissions:impliedPermissionsForKind(record.kind,reviewedHarness)};
}

export function approveCapabilitySync(id: string, home = dataHome()): CapabilityRecord {
  const { capability } = inspectCapability(id, home);
  assertNotReviewedRuleReference(capability);
  const registry = readRegistry(home);
  const record = registry.capabilities.find(item => item.id === id)!;
  record.syncApprovalHash = capability.sha256;
  record.reviewRequired = false;
  record.reviewReasons = [];
  writeRegistry(registry, home);
  try { recordAuditEvent({ harness: 'admin', category: 'policy', action: 'capability-sync-approve', decision: 'allow', reason: `Approved capability sync ${record.id} (${record.sha256.slice(0, 12)}).`, home }); } catch { /* non-blocking audit */ }
  return record;
}

export type WiringScope = 'global' | 'project';

function rootsForScope(scope: WiringScope): Record<NativeHarness, Partial<Record<CapabilityKind, string>>> {
  return scope === 'project' ? projectNativeRoots : nativeRoots;
}

function isPiPrompt(kind: CapabilityKind, harness: NativeHarness): boolean {
  return harness === 'pi' && (kind === 'prompt-command' || kind === 'workflow');
}
function piPromptAuthority(baseDir: string, scope: WiringScope): string {
  const home = resolve(baseDir);
  if (scope === 'project') return home;
  const configured = selectedHostEnvironment(home).PI_CODING_AGENT_DIR;
  if (!configured) return piAgentDirectory(home);

  // Pi v1.0.1 getAgentDir()/normalizePath() expands ~ and file:// before
  // discovering prompts. Never turn those into literal paths under the cwd.
  const invalid = () => new Error('Pi prompt directory requires an absolute path, a home-relative path or a canonical local file URL.');
  if (/[\0\r\n]/.test(configured)) throw invalid();
  if (configured === '~' || configured.startsWith('~/') || (process.platform === 'win32' && configured.startsWith('~\\'))) {
    // Pi expands against os.homedir(). Do not redirect an isolated home or
    // allow a home-relative spelling to escape its selected authority.
    if (home !== resolve(homedir())) throw invalid();
    const target = join(home, configured.slice(2));
    const suffix = relative(home, target);
    if (isAbsolute(suffix) || suffix === '..' || suffix.startsWith('..' + sep)) throw invalid();
    return target;
  }
  if (configured.startsWith('file://')) {
    let path: string;
    try { path = fileURLToPath(configured); } catch { throw invalid(); }
    if (!configured.startsWith('file:///') || configured.startsWith('file:////') ||
        /[\0\r\n]/.test(path) || pathToFileURL(path).href !== configured) throw invalid();
    return resolve(path);
  }
  // A global publication has no stable host working directory. Pi also
  // translates Unix drive aliases on Windows before resolving the path.
  if (!isAbsolute(configured) || (process.platform === 'win32' && /^[/\\](?![/\\])/.test(configured))) throw invalid();
  return resolve(configured);
}
// New native Pi prompts must never select an alias or non-directory parent,
// including when PI_CODING_AGENT_DIR is explicitly outside HOME.
function assertPiPromptDirectory(target: string): void {
  for (let dir = resolve(target); ; dir = dirname(dir)) {
    try {
      const row = lstatSync(dir);
      if (!row.isDirectory() || row.isSymbolicLink() || realpathSync(dir) !== dir) throw new Error('Pi prompt target is not an ordinary, canonical directory.');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (dir === dirname(dir)) break;
  }
}
function assertPiPromptDestination(path: string, desired: Buffer, globalPromptRoot?: string): void {
  if (desired.length > MAX_CAPABILITY_FILE_BYTES) throw new Error('Pi prompt exceeds the checked text size limit.');
  assertPiPromptDirectory(dirname(path));
  if (globalPromptRoot) {
    assertPiPromptDirectory(globalPromptRoot);
    const shadow = join(globalPromptRoot, basename(path));
    try {
      const existing = lstatSync(shadow);
      if (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1) throw new Error('Pi global prompt name is ambiguous.');
      throw new Error('Pi project prompt name is already loaded from the global prompt directory.');
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  try {
    const row = lstatSync(path);
    if (!row.isFile() || row.isSymbolicLink() || row.nlink !== 1 || realpathSync(path) !== path || row.size > MAX_CAPABILITY_FILE_BYTES || !readBoundedCapabilityFile(path,true).contents.equals(desired)) throw new Error('Pi prompt destination already exists; refusing to overwrite an unrelated file.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
function isGeminiNamed(kind: CapabilityKind, harness: NativeHarness): boolean {
  return harness === 'gemini' && (kind === 'workflow' || kind === 'prompt-command' || kind === 'subagent');
}
function geminiGlobalHome(baseDir:string):string {
  const defaultHome=process.env.HOME??process.env.USERPROFILE??homedir();
  const configured=resolve(baseDir)===resolve(defaultHome)?process.env.GEMINI_CLI_HOME:undefined;
  if(configured&&!isAbsolute(configured))throw new Error('Gemini CLI home must be absolute.');
  return resolve(configured||baseDir);
}
function geminiGlobalConfigDirectory(baseDir:string):string {
  return join(geminiGlobalHome(baseDir),'.gemini');
}
function usesGeminiGlobalHome(kind:CapabilityKind,harness:NativeHarness,scope:WiringScope):boolean {
  const root=rootsForScope(scope)[harness][kind];
  return harness==='gemini'&&scope==='global'&&root!==undefined&&kind!=='lsp';
}
function geminiSkillNamespaceRoot(baseDir:string,scope:WiringScope):string {
  return scope==='global'?geminiGlobalHome(baseDir):resolve(baseDir);
}
function isClaudeWorkflow(kind: CapabilityKind, harness: NativeHarness): boolean { return harness === 'claude' && kind === 'workflow'; }
function usesClaudeGlobalConfigDir(kind:CapabilityKind,harness:NativeHarness,scope:WiringScope):boolean {
  return harness==='claude'&&scope==='global'&&rootsForScope(scope)[harness][kind]?.startsWith('.claude/')===true;
}
function isGooseRecipe(kind: CapabilityKind, harness: NativeHarness): boolean { return harness === 'goose' && (kind === 'workflow' || kind === 'prompt-command'); }
function isNativeWorkflow(kind: CapabilityKind, harness: NativeHarness): boolean { return isClaudeWorkflow(kind,harness) || isGooseRecipe(kind,harness); }
function isOpenCodeNamed(kind: CapabilityKind,harness: NativeHarness): boolean {
  return harness==='opencode'&&['tool','shell-command','workflow','prompt-command'].includes(kind);
}
function openCodeDefinitionAuthority(baseDir:string,scope:WiringScope):string {
  const env=scope==='project'?process.env:selectedHostEnvironment(baseDir);
  if(env.OPENCODE_CONFIG_DIR||env.OPENCODE_CONFIG||env.OPENCODE_CONFIG_CONTENT!==undefined)throw new Error('OpenCode active config override is ambiguous; no native definition written.');
  if(scope==='project'){
    if(/^(?:1|true)$/i.test(env.OPENCODE_DISABLE_PROJECT_CONFIG??''))throw new Error('OpenCode project configuration is disabled.');
    return resolve(baseDir,'.opencode');
  }
  return resolve(openCodeGlobalConfigRoot(baseDir,env));
}
// Conservative static selected-root collision check, never a guarantee of
// effective whole-host discovery (plugins/MCP/ancestors).
function assertOpenCodeCommandConfigName(baseDir:string,scope:WiringScope,authority:string,name:string):void {
  if(name==='init'||name==='review')throw new Error('OpenCode built-in command name is reserved.');
  const configPaths=[
    ...['config.json','opencode.json','opencode.jsonc'].map(file=>join(authority,file)),
    ...(scope==='project'?['opencode.json','opencode.jsonc'].map(file=>resolve(baseDir,file)):[])
  ];
  for(const path of configPaths){
    const bytes=readGooseHints(path,'OpenCode selected command config');
    if(!bytes)continue;
    const source=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    // Host substitutes raw text before parse. Never resolve variables/files.
    if(/\{(?:env|file):/.test(source))throw new Error('OpenCode selected config uses dynamic substitutions; native command name review refused.');
    let parsed:Record<string,unknown>;
    try{parsed=parseJsoncObject(source,'OpenCode selected command config');}
    catch{throw new Error('OpenCode selected command config is invalid; native command name review refused.');}
    for(const key of ['command','commands']){
      if(!Object.hasOwn(parsed,key))continue;
      const map=parsed[key];
      if(!map||typeof map!=='object'||Array.isArray(map))throw new Error('OpenCode selected config command map is ambiguous.');
      if(Object.hasOwn(map,name))throw new Error('OpenCode native command name already exists in selected config.');
    }
  }
}
/** Bound the selected native discovery inventory; invalid or aliasing
 * foreign metadata is ambiguous, not permission to shadow its owner. */
function assertOpenCodeCommandInventory(authority:string,destination:string,name:string):void {
  let entries=0,bytes=0;
  const walk=(directory:string,depth:number):void=>{
    assertGooseRuleDirectory(directory,'OpenCode selected commands');
    if(depth>12)throw new Error('OpenCode selected command inventory exceeds depth limit.');
    let handle:ReturnType<typeof opendirSync>;
    try{handle=opendirSync(directory);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
    try{
      for(let entry=handle.readSync();entry;entry=handle.readSync()){
        if(++entries>2048)throw new Error('OpenCode selected command inventory exceeds entry limit.');
        const path=join(directory,entry.name);
        if(entry.isSymbolicLink())throw new Error('OpenCode selected command inventory contains a link.');
        if(entry.isDirectory()){walk(path,depth+1);continue;}
        if(!entry.isFile())throw new Error('OpenCode selected command inventory contains an unsupported entry.');
        if(!entry.name.endsWith('.md')||path===destination)continue;
        if(entry.name.slice(0,-3)===name)throw new Error('OpenCode native definition name already exists in another discovery path.');
        const payload=readBoundedCapabilityFile(path,true,128*1024).contents;
        if((bytes+=payload.length)>8*1024*1024)throw new Error('OpenCode selected command inventory exceeds byte limit.');
        try{parseOpenCodeNamedCommand(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(payload));}
        catch{throw new Error('OpenCode selected foreign command metadata or alias is ambiguous.');}
      }
    }finally{handle.closeSync();}
  };
  for(const folder of ['command','commands'])walk(join(authority,folder),0);
}
function assertOpenCodeNamedDestination(kind:CapabilityKind,baseDir:string,scope:WiringScope,target:string,path:string,desired?:Buffer,missingOnly=false):void {
  const authority=openCodeDefinitionAuthority(baseDir,scope),folder=kind==='tool'?'tools':'commands';
  if(target!==join(authority,folder)||!/^[a-z0-9]+(?:-[a-z0-9]+)*\.(?:md|ts|js)$/.test(path)||
    (kind==='tool'?!/\.(?:ts|js)$/.test(path):!path.endsWith('.md')))throw new Error('OpenCode native definition target or file shape changed.');
  assertGooseRuleDirectory(target,'OpenCode native definition');
  const name=path.slice(0,path.lastIndexOf('.')),extensions=kind==='tool'?['.ts','.js']:['.md'];
  if(kind!=='tool')assertOpenCodeCommandConfigName(baseDir,scope,authority,name);
  // OpenCode's legacy singular discovery directory and plural modern
  // directory share names. Never overwrite or shadow another file.
  for(const candidateFolder of [folder,kind==='tool'?'tool':'command']){
    const directory=join(authority,candidateFolder);
    assertGooseRuleDirectory(directory,'OpenCode native definition');
    for(const extension of extensions){
      const other=join(directory,name+extension);
      if(other===join(target,path))continue;
      try{lstatSync(other);throw new Error('OpenCode native definition name already exists in another discovery path.');}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    }
  }
  const destination=join(target,path);
  if(kind!=='tool')assertOpenCodeCommandInventory(authority,destination,name);
  if(missingOnly)assertNativeDestinationAbsent(destination,'OpenCode native definition');
  else assertAntigravityRulePath(destination,desired,'OpenCode native definition',MAX_CAPABILITY_FILE_BYTES);
}
/** Bundle preview uses the same native shape and selected namespace checks
 * as direct wiring; changed existing OpenCode named-file bundles must be
 * explicitly rolled back then re-previewed. Exact matching bytes are still
 * subject to direct wiring's independent ownership and lease rechecks. */
export function previewOpenCodeBundleDefinition(kind:CapabilityKind,name:string,files:readonly string[],content:Buffer|undefined,baseDir:string,scope:WiringScope):string|undefined {
  if(!isOpenCodeNamed(kind,'opencode'))return undefined;
  if(files.length!==1||!content||!(kind==='tool'?/\.(?:ts|js)$/i:/\.md$/i).test(files[0]??''))return 'OpenCode requires one direct native definition file.';
  const extension=files[0]!.slice(files[0]!.lastIndexOf('.')).toLowerCase();
  const path=name+extension;
  const health=verifyNativeConfigHealth('opencode',kind,[{path,content}]);
  if(!health.ok)return 'OpenCode native definition shape or classification failed.';
  try {
    const target=nativeCapabilityTarget(kind,'opencode',baseDir,scope);
    if(!target)throw new Error('Native definition target unavailable.');
    assertOpenCodeNamedDestination(kind,baseDir,scope,target,path,content);
  }catch{return 'OpenCode selected native definition namespace or destination is occupied or ambiguous; roll back an owned previous bundle before re-previewing changed named files.';}
  return undefined;
}
function claudeGlobalConfigDirectory(baseDir:string):string {
  const configured = selectedHostEnvironment(baseDir).CLAUDE_CONFIG_DIR;
  if (configured && !isAbsolute(configured)) throw new Error('Claude config directory must be absolute.');
  return resolve(configured || join(baseDir,'.claude'));
}
function workflowAuthority(harness: NativeHarness, baseDir: string, scope: WiringScope): string {
  if (scope === 'project') return resolve(baseDir);
  if (harness === 'goose') return resolve(activeGooseConfigDirectory(baseDir));
  return claudeGlobalConfigDirectory(baseDir);
}
function isCursorRule(kind:CapabilityKind,harness:NativeHarness):boolean{return kind==='rule'&&harness==='cursor';}
function namedLabel(harness: NativeHarness): string {
  return harness==='cursor'?'Cursor project rule':harness === 'pi' ? 'Pi prompt' : harness === 'antigravity' ? 'Antigravity rule' : harness === 'claude' ? 'Claude workflow' : harness === 'goose' ? 'Goose recipe' : harness==='opencode' ? 'OpenCode native definition' : 'Gemini named definition';
}
function isNamedExclusive(kind: CapabilityKind, harness: NativeHarness): boolean {
  return isGeminiNamed(kind,harness) || isPiPrompt(kind,harness) || isNativeWorkflow(kind,harness) || isOpenCodeNamed(kind,harness) || (kind === 'rule' && harness === 'antigravity')||isCursorRule(kind,harness);
}
function isSharedProjectInstructions(kind:CapabilityKind,harness:NativeHarness,scope:WiringScope):boolean {
  return kind==='rule'&&scope==='project'&&['codex','opencode','freebuff','pi'].includes(harness);
}
function isSharedInstructionWriter(kind:CapabilityKind,harness:NativeHarness,scope:WiringScope):boolean {
  return kind==='rule'&&(['pi','codex','opencode','goose','gemini'].includes(harness)||harness==='freebuff'&&scope==='project');
}
function isCheckedManagedRule(kind:CapabilityKind,harness:NativeHarness,scope:WiringScope):boolean {
  return isOpenCodeRule(kind,harness)||isGooseRule(kind,harness)||isSharedInstructionWriter(kind,harness,scope);
}
function managedRuleLabel(harness:NativeHarness):string {
  return harness==='pi'?'Pi context rule':harness==='goose'?'Goose hints':harness==='opencode'?'OpenCode instructions':harness==='codex'?'Codex instructions':harness==='gemini'?'Gemini instructions':'Freebuff project instructions';
}
function mergeCheckedManagedRule(ownerText:string,name:string,rule:string,harness:NativeHarness,scope:WiringScope):string {
  const label=managedRuleLabel(harness);
  validateManagedRuleBoundaries(ownerText,label);
  if(containsManagedInstructionMarker(rule)||rule.includes('\0'))throw new Error(label+' source contains reserved managed markers or invalid text.');
  const merged=['codex','freebuff','gemini'].includes(harness)?mergeManagedRuleBlock(ownerText,name,rule):mergeGooseHintsRule(ownerText,name,rule,label);
  validateManagedRuleBoundaries(merged,label);
  if(isSharedInstructionWriter('rule',harness,scope)&&ownerText.includes('<!-- harness-buddy-rule:'+name+':begin -->')&&merged!==ownerText)throw new Error(managedRuleLabel(harness)+' managed block already has different owner bytes; explicit rollback or review is required.');
  return merged;
}
function isCheckedSingleFile(kind: CapabilityKind, harness: NativeHarness, scope:WiringScope='global'): boolean {
  return isNamedExclusive(kind,harness) || isCheckedManagedRule(kind,harness,scope);
}
// Checked IO/confirmation alone does not grant automatic recovery for a
// shared instruction file. Keep generic Codex, Gemini and Freebuff rules on
// explicit reviewed re-wiring even after their normal writes are checked.
function isDoctorRepairableSingleFile(kind:CapabilityKind,harness:NativeHarness):boolean {
  // New OpenCode standalone named kinds have checked IO and rollback, but
  // no separately qualified missing-file doctor repair contract yet.
  return (isNamedExclusive(kind,harness)&&!isOpenCodeNamed(kind,harness)&&!isCursorRule(kind,harness))||isOpenCodeRule(kind,harness)||isGooseRule(kind,harness)||isPiRule(kind,harness);
}
function isOpenCodeRule(kind: CapabilityKind, harness: NativeHarness): boolean {
  return harness === 'opencode' && kind === 'rule';
}
function isPiRule(kind:CapabilityKind,harness:NativeHarness):boolean {
  return harness==='pi'&&kind==='rule';
}
function piRuleAuthority(baseDir:string,scope:WiringScope):string {
  if(scope==='project') return resolve(baseDir);
  const configured=selectedHostEnvironment(baseDir).PI_CODING_AGENT_DIR;
  // Pi expands tilde and then resolves active agentDir. Do not silently
  // reinterpret an unsupported relative or tilde override as a local path.
  if(configured&&!isAbsolute(configured))throw new Error('Pi rule agent directory must be an explicit absolute path.');
  return resolve(piAgentDirectory(baseDir));
}
function piRuleDestination(baseDir:string,scope:WiringScope):string {
  const target=piRuleAuthority(baseDir,scope);
  assertGooseRuleDirectory(target,'Pi context rule');
  const present=(name:string)=>{try{return lstatSync(join(target,name));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}};
  // Native Pi v1.0.1 loadContextFileFromDir selects only the first
  // present regular context file in this exact order, per directory.
  if(present('AGENTS.override.md'))throw new Error('Pi AGENTS.override.md owns this context directory; no rule was written.');
  const current=present('AGENTS.md');
  if(current){
    const path=join(target,'AGENTS.md');
    if(!current.isFile()||current.isSymbolicLink()||current.nlink!==1||realpathSync(path)!==path||current.size>MAX_CAPABILITY_FILE_BYTES)throw new Error('Pi AGENTS.md is linked, ambiguous or too large.');
  }else if(['AGENTS.MD','CLAUDE.md','CLAUDE.MD'].some(name=>present(name)!==undefined)){
    throw new Error('Pi AGENTS.md would shadow an existing context fallback; preserve owner guidance before wiring a rule.');
  }
  return 'AGENTS.md';
}
function isGooseRule(kind: CapabilityKind, harness: NativeHarness): boolean {
  return harness === 'goose' && kind === 'rule';
}
function gooseRuleAuthority(baseDir: string, scope: WiringScope): string {
  return scope === 'global' ? resolve(activeGooseConfigDirectory(baseDir)) : resolve(baseDir);
}
function assertGooseRuleDirectory(target: string, label = 'Goose hints'): void {
  for (let dir = resolve(target); ; dir = dirname(dir)) {
    try {
      const row = lstatSync(dir);
      if (!row.isDirectory() || row.isSymbolicLink() || realpathSync(dir) !== dir) throw new Error(label + ' parent is not an ordinary, canonical directory.');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (dir === dirname(dir)) break;
  }
}
function readGooseHints(path: string, label = 'Goose hints',captureWindows?:(authority:WindowsPostAuthority)=>void): Buffer | undefined {
  assertGooseRuleDirectory(dirname(path), label);
  try {
    const row = lstatSync(path);
    if (!row.isFile() || row.isSymbolicLink() || row.nlink !== 1 || realpathSync(path) !== path) throw new Error(label + ' is not an ordinary, canonical file.');
    if(process.platform==='win32'){const record=windowsPrivateRecord(path,MAX_CAPABILITY_FILE_BYTES);captureWindows?.(record.authority);return record.bytes;}
    return readBoundedCapabilityFile(path,true).contents;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
function assertNativeDestinationAbsent(path:string,label:string):void {
  assertGooseRuleDirectory(dirname(path),label);
  try { lstatSync(path); } catch(error) {
    if ((error as NodeJS.ErrnoException).code==='ENOENT') return;
    throw error;
  }
  throw new Error(label + ' already exists; doctor will not overwrite or read owner bytes.');
}
function readGeminiManagedSkillFile(path:string):{contents:Buffer;mode:number;nativeMode:number}|undefined{
  assertGooseRuleDirectory(dirname(path),'Gemini managed skill');
  try{const row=lstatSync(path);if(!row.isFile()||row.isSymbolicLink()||row.nlink!==1||realpathSync(path)!==path)throw new Error('Gemini managed skill file is not an ordinary canonical uniquely linked file.');}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
  if(process.platform==='win32'){
    const record=windowsPrivateRecord(path,MAX_CAPABILITY_FILE_BYTES),nativeMode=Number(BigInt(record.authority.identity.mode)&0o777n);
    return {contents:record.bytes,mode:nativeMode&0o111?1:0,nativeMode};
  }
  return readBoundedCapabilityFile(path,true);
}
function assertGeminiManagedSkillBytes(path:string,expected:Buffer|undefined,nativeMode?:number):void{
  const actual=readGeminiManagedSkillFile(path);
  if(expected===undefined?actual!==undefined:!actual||!actual.contents.equals(expected)||nativeMode!==undefined&&actual.nativeMode!==nativeMode)throw new Error('Gemini managed skill owner bytes or mode changed; refusing mutation.');
}
function readNativeDefinitionForMerge(path:string,label:string,missingOnly=false,captureWindows?:(authority:WindowsPostAuthority)=>void):Buffer|undefined {
  if (missingOnly) { assertNativeDestinationAbsent(path,label); return undefined; }
  return readGooseHints(path,label,captureWindows);
}
function verifyGooseHints(path: string, expected: Buffer | undefined, label = 'Goose hints'): void {
  const current = readGooseHints(path, label);
  if (expected === undefined ? current !== undefined : !current?.equals(expected)) throw new Error(label + ' changed after the checked read; refusing to overwrite owner text.');
}
// A SHA alone does not establish physical ownership of a named file. Capture
// the descriptor's final identity after exclusive creation, then revalidate
// the exact path and bytes before confirmation and again before rollback.
type NamedFileIdentity = { dev: string; ino: string; ctimeNs: string; mtimeNs: string; birthtimeNs: string; size: string; mode: string };
function namedIdentity(stat: BigIntStats): NamedFileIdentity {
  if (!stat.isFile() || stat.nlink !== 1n || stat.ino === 0n) throw new Error('Named native definition identity is unavailable or not uniquely linked.');
  return { dev: String(stat.dev), ino: String(stat.ino), ctimeNs: String(stat.ctimeNs), mtimeNs: String(stat.mtimeNs), birthtimeNs: String(stat.birthtimeNs), size: String(stat.size), mode: String(stat.mode) };
}
function checkedNamedIdentity(path: string, expectedSha256: string): NamedFileIdentity {
  const before = namedIdentity(lstatSync(path,{bigint:true}));
  const bytes = readGooseHints(path, 'Named native definition');
  const after = namedIdentity(lstatSync(path,{bigint:true}));
  if (!bytes || createHash('sha256').update(bytes).digest('hex') !== expectedSha256 || JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Named native definition changed after activation or during identity verification; rollback stopped.');
  return after;
}
function assertNamedIdentity(path: string, expectedSha256: string, expected: NamedFileIdentity): void {
  if (JSON.stringify(checkedNamedIdentity(path,expectedSha256)) !== JSON.stringify(expected)) throw new Error('Named native definition physical identity changed after activation; rollback stopped.');
}

// Existing file compare is best-effort filesystem revalidation, not a
// cross-process CAS. New files are exclusively created. Replace only after
// the private staged bytes are fsynced and original bytes rechecked.
function windowsAclReceipt(path:string):{windowsAcl?:string}{
  const acl=windowsPrivateAcl(path);
  return acl===undefined?{}:{windowsAcl:acl};
}
function requireWindowsAclReceipt(path:string,expected:string|undefined):void{
  if(process.platform!=='win32')return;
  if(typeof expected!=='string'||expected.length>16*1024||!expected.startsWith('O:')||windowsPrivateAcl(path)!==expected)throw new Error('Native Windows prior owner/DACL receipt is absent or changed; explicit review required.');
}
function writeGooseHints(path: string, expected: Buffer | undefined, bytes: Buffer, mode: number, label = 'Goose hints', captureNamed = false, missingOnly=false,priorWindowsAcl?:string,captureWindows?:(authority:WindowsPostAuthority)=>void,expectedWindowsPrior?:WindowsPostAuthority): NamedFileIdentity | undefined {
  if (bytes.length > MAX_CAPABILITY_FILE_BYTES) throw new Error(label + ' exceeds the checked text size limit.');
  if(expectedWindowsPrior){
    if(process.platform!=='win32'||expected===undefined)throw new Error(label+' exact Windows prior owner receipt is invalid.');
    const prior=windowsPrivateRecord(path,MAX_CAPABILITY_FILE_BYTES);
    if(!sameWindowsOwner(prior.authority.identity,expectedWindowsPrior.identity)||prior.authority.aclSha256!==expectedWindowsPrior.aclSha256||prior.authority.sha256!==expectedWindowsPrior.sha256||!prior.bytes.equals(expected))throw new Error(label+' exact Windows prior physical owner, bytes, ACL, or mode changed.');
    windowsPrivateAcl(dirname(path),'directory',true);
  }
  if (missingOnly) {
    if (expected!==undefined) throw new Error('Doctor cannot replace a native owner file.');
    assertNativeDestinationAbsent(path,label);
  } else verifyGooseHints(path, expected, label);
  if(expected!==undefined)requireWindowsAclReceipt(path,priorWindowsAcl);
  ensureWindowsPrivateDirectory(dirname(path));
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  assertGooseRuleDirectory(dirname(path), label);
  let identity: NamedFileIdentity | undefined;
  let windowsWrittenIdentity:NamedFileIdentity|undefined;
  let windowsWrittenAcl:string|undefined;
  if (expected === undefined) {
    const fd = openSync(path, 'wx', mode);
    try {
      if(priorWindowsAcl!==undefined)prepareWindowsAclReplacement(path,priorWindowsAcl);else verifyWindowsPrivateFile(path);
      if(process.platform==='win32')windowsWrittenAcl=windowsPrivateAcl(path);
      writeFileSync(fd, bytes); fsyncSync(fd);
      if (captureNamed || missingOnly || process.platform==='win32') identity = namedIdentity(fstatSync(fd,{bigint:true}));
      if(process.platform==='win32')windowsWrittenIdentity=identity;
    } finally { closeSync(fd); }
  } else {
    const temporary = join(dirname(path), '.hb-goose-hints-' + randomUUID() + '.tmp');
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      try { prepareWindowsAclReplacement(temporary,priorWindowsAcl);writeFileSync(fd, bytes); fchmodSync(fd, mode); fsyncSync(fd);if(process.platform==='win32'){windowsWrittenIdentity=namedIdentity(fstatSync(fd,{bigint:true}));windowsWrittenAcl=windowsPrivateAcl(temporary);} } finally { closeSync(fd); }
      verifyGooseHints(path, expected, label);
      if(process.platform==='win32')replaceWindowsAclFile(temporary,path,priorWindowsAcl,expected,bytes,expectedWindowsPrior?.identity);else renameSync(temporary,path);
    } finally { try { unlinkSync(temporary); } catch { /* Already renamed or removed. */ } }
  }
  if (missingOnly) {
    if (!identity || JSON.stringify(namedIdentity(lstatSync(path,{bigint:true})))!==JSON.stringify(identity) || !readBoundedCapabilityFile(path,true,MAX_CAPABILITY_FILE_BYTES,identity).contents.equals(bytes)) throw new Error('Native definition identity changed before checked repair readback.');
  } else verifyGooseHints(path, bytes, label);
  if(priorWindowsAcl!==undefined)requireWindowsAclReceipt(path,priorWindowsAcl);else verifyWindowsPrivateFile(path);
  if(process.platform==='win32'){
    const owner=windowsPrivateRecord(path,MAX_CAPABILITY_FILE_BYTES).authority;
    // Qualified same-parent Windows rename retains the staged file ID; the checked replacement preserves original creation time.
    if(!windowsWrittenIdentity||!windowsWrittenAcl||owner.identity.dev!==windowsWrittenIdentity.dev||owner.identity.ino!==windowsWrittenIdentity.ino||(expected===undefined&&owner.identity.birthtimeNs!==windowsWrittenIdentity.birthtimeNs)||owner.aclSha256!==shaBytes(windowsWrittenAcl)||owner.sha256!==shaBytes(bytes))throw new Error('Windows native write physical owner changed before publication confirmation.');
    captureWindows?.(owner);
  }
  return identity;
}
export function nativeCapabilityTarget(kind: CapabilityKind, harness: NativeHarness, baseDir = process.env.HOME ?? process.env.USERPROFILE ?? homedir(), scope: WiringScope = 'global'): string | undefined {
  if(isCursorRule(kind,harness)&&scope!=='project')return undefined;
  if (isPiPrompt(kind, harness)) return scope === 'global' ? join(piPromptAuthority(baseDir, scope), 'prompts') : resolve(baseDir, '.pi/prompts');
  if (isPiRule(kind,harness)) return piRuleAuthority(baseDir,scope);
  if (isGooseRule(kind, harness)) return gooseRuleAuthority(baseDir, scope);
  if (isOpenCodeNamed(kind,harness)) return join(openCodeDefinitionAuthority(baseDir,scope),kind==='tool'?'tools':'commands');
  if (isNativeWorkflow(kind,harness)) {
    const authority = workflowAuthority(harness,baseDir,scope);
    return scope === 'global' ? join(authority,harness === 'claude' ? 'workflows' : 'recipes') : join(authority,harness === 'claude' ? '.claude/workflows' : '.goose/recipes');
  }
  const root = rootsForScope(scope)[harness][kind];
  if (usesClaudeGlobalConfigDir(kind,harness,scope) && root) {
    return join(claudeGlobalConfigDirectory(baseDir), root.slice('.claude/'.length));
  }
  if(usesGeminiGlobalHome(kind,harness,scope)&&root){
    return root==='.'?geminiGlobalHome(baseDir):join(geminiGlobalHome(baseDir),root);
  }
  return root ? resolve(baseDir, root) : undefined;
}

export type CapabilitySupport = 'native' | 'partial' | 'preview-only' | 'unsupported';
export type CapabilitySupportInfo = { support: CapabilitySupport; evidence: 'official-contract' | 'adapter-fixture'; reason: string };

export function capabilitySupportInfo(kind: CapabilityKind, harness: NativeHarness, scope: WiringScope = 'global', allowDeclarativeAgents = false): CapabilitySupportInfo {
  if ((kind === 'agent' || kind === 'subagent') && !allowDeclarativeAgents) {
    return { support: 'unsupported', evidence: 'official-contract', reason: 'Declarative agent wiring is disabled by Harness Buddy policy.' };
  }
  if (harness === 'freebuff' && kind === 'rule') {
    return scope === 'project'
      ? { support: 'native', evidence: 'official-contract', reason: 'Freebuff reads project AGENTS.md; the managed-block renderer merges a rule into it without altering user prose.' }
      : { support: 'unsupported', evidence: 'official-contract', reason: 'Freebuff documents no global instruction file; rules use project AGENTS.md.' };
  }
  if (harness === 'freebuff' && kind === 'mcp') {
    return { support: 'native', evidence: 'official-contract', reason: 'Freebuff reads stdio MCP servers from .agents/mcp.json in the project or home directory.' };
  }
  if (harness === 'freebuff' && kind === 'hook') {
    return { support: 'unsupported', evidence: 'official-contract', reason: 'Freebuff hooks are Desktop approval settings with no documented file contract; this adapter does not write them.' };
  }
  if (harness === 'freebuff' && kind !== 'skill') {
    return { support: 'unsupported', evidence: 'official-contract', reason: `Freebuff documents no ${kind} discovery surface for Harness Buddy to wire.` };
  }
  if (harness === 'codex' && kind === 'rule') {
    return { support: 'native', evidence: 'official-contract', reason: 'Managed rules preserve owner prose in AGENTS.md and refuse a shadowing AGENTS.override.md.' };
  }
  if (harness === 'codex' && scope === 'project' && (kind === 'workflow' || kind === 'prompt-command')) {
    return { support: 'preview-only', evidence: 'official-contract', reason: 'Project workflows should use skills; legacy custom prompts are local-only and deprecated. No project prompt adapter is enabled.' };
  }
  if (harness === 'codex' && (kind === 'workflow' || kind === 'prompt-command')) {
    return { support: 'partial', evidence: 'official-contract', reason: 'Uses Codex legacy custom prompts, which remain available globally but are deprecated.' };
  }
  if (harness === 'opencode' && kind === 'rule') {
    return { support: 'native', evidence: 'official-contract', reason: 'OpenCode discovers global and project AGENTS.md; managed rule blocks preserve user prose and refuse to shadow an existing CLAUDE.md fallback.' };
  }
  if (harness === 'gemini' && kind === 'rule') {
    return { support: 'native', evidence: 'official-contract', reason: 'Managed-block Markdown rule renderer merges idempotently into GEMINI.md without altering user prose.' };
  }
  if (harness === 'cursor' && kind === 'rule') {
    return scope==='project'?{support:'native',evidence:'official-contract',reason:'Cursor project MDC rules use .cursor/rules; checked exclusive publication, native consumption unobserved.'}:{support:'preview-only',evidence:'official-contract',reason:'Cursor User Rules have no established pinned global file loader. Use project scope or configure manually.'};
  }
  if (harness === 'antigravity' && kind === 'workflow') {
    return { support: 'native', evidence: 'official-contract', reason: 'Antigravity legacy Markdown workflows remain discoverable but are deprecated in favor of Agent Skills.' };
  }
  if (isPiRule(kind,harness)) {
    return { support:'native',evidence:'official-contract',reason:'Pi v1 loads AGENTS.md from the active agent or project context directory. Checked managed rules preserve owner prose and refuse override/fallback shadowing; runtime consumption is not asserted.' };
  }
  if (isPiPrompt(kind, harness)) {
    return { support: 'native', evidence: 'official-contract', reason: 'Pi loads declarative Markdown prompt templates from its active user prompts or project prompts directory; project trust remains host-controlled.' };
  }
  if (isClaudeWorkflow(kind,harness)) {
    return { support: 'native', evidence: 'official-contract', reason: 'Claude saved JS workflow files use literal metadata; Harness Buddy validates a bounded metadata subset and copies exact approved bytes, without running the script or certifying the body.' };
  }
  if (isGooseRecipe(kind,harness)) {
    return { support: 'native', evidence: 'official-contract', reason: 'Goose native YAML core recipes and scalar parameters use the active recipe directory. Markdown is explicitly rendered as a plain prompt recipe. Extensions, sub-recipes and execution remain separate.' };
  }
  if (isGooseRule(kind, harness)) {
    return { support: 'native', evidence: 'official-contract', reason: 'Goose reads global or project .goosehints via its Developer extension; this declarative wiring never enables the extension or changes trust.' };
  }
  if (harness === 'goose' && ['agent', 'subagent'].includes(kind)) {
    return { support: 'unsupported', evidence: 'official-contract', reason: 'Goose uses AGENTS.md guidance and YAML recipes; this capability kind has no standalone Goose file adapter.' };
  }
  if(kind==='skill'&&harness==='gemini')return {support:'native',evidence:'official-contract',reason:'Gemini CLI loads .gemini/skills then .agents/skills by declared metadata name; checked selected-scope publication refuses conflicting local aliases. Workspace trust, built-in/extension and effective host discovery remain host-controlled.'};
  if (kind === 'skill' && ['codex', 'claude', 'gemini', 'opencode', 'antigravity', 'goose', 'pi', 'cursor', 'freebuff'].includes(harness)) {
    return { support: 'native', evidence: 'official-contract', reason: 'Agent Skills package format and harness discovery path are documented.' };
  }
  if (harness === 'gemini' && kind === 'subagent') {
    return { support: 'native', evidence: 'official-contract', reason: 'Explicitly approved local Gemini subagent Markdown with bounded read-only tools; no automatic delegation.' };
  }
  if (kind === 'agent' || kind === 'subagent') {
    return ['codex', 'claude', 'opencode', 'antigravity'].includes(harness)
      ? { support: 'native', evidence: 'official-contract', reason: `${harness} documents this agent definition format and discovery path.` }
      : { support: 'preview-only', evidence: 'adapter-fixture', reason: 'The destination has adapter fixture coverage, but native agent discovery and format are not established.' };
  }
  if (harness === 'codex' && kind === 'hook') {
    return { support: 'native', evidence: 'official-contract', reason: 'Codex command hook groups preserve supported event filters. Other handlers and ignored filters are refused. Host trust is separate.' };
  }
  if (harness === 'codex' && kind === 'mcp') {
    return { support: 'native', evidence: 'official-contract', reason: `Codex documents this ${kind} configuration surface.` };
  }
  if (harness === 'claude' && ['rule', 'workflow', 'prompt-command', 'mcp', 'hook', 'plugin'].includes(kind)) {
    return { support: 'native', evidence: 'official-contract', reason: `Claude Code documents this ${kind} format and discovery surface.` };
  }
  if (harness === 'gemini' && kind === 'hook') {
    return { support: 'native', evidence: 'official-contract', reason: 'Gemini CLI supports grouped command hooks with tool patterns or exact session and compression triggers. Folder trust and merged settings remain host decisions.' };
  }
  if (harness === 'gemini' && ['workflow', 'prompt-command', 'mcp', 'plugin'].includes(kind)) {
    return { support: 'native', evidence: 'official-contract', reason: `Gemini CLI documents this ${kind} format and discovery surface.` };
  }
  if (harness === 'opencode' && ['workflow', 'prompt-command', 'mcp', 'plugin'].includes(kind)) {
    return { support: 'native', evidence: 'official-contract', reason: `OpenCode documents this ${kind} format and discovery surface.` };
  }
  if (harness === 'antigravity' && ['rule', 'prompt-command', 'mcp', 'hook', 'plugin'].includes(kind)) {
    return { support: 'native', evidence: 'official-contract', reason: `Antigravity documents this ${kind} format and discovery surface.` };
  }
  if (harness === 'goose' && kind === 'mcp') {
    return { support: 'native', evidence: 'official-contract', reason: 'Goose documents its MCP extension configuration.' };
  }
  if (kind === 'lsp' && ['antigravity', 'claude', 'opencode', 'codex'].includes(harness)) {
    return { support: 'native', evidence: 'official-contract', reason: `${harness} documents an LSP configuration surface implemented by this adapter.` };
  }
  if (kind === 'shell-command' && harness === 'opencode') {
    return { support: 'native', evidence: 'official-contract', reason: 'OpenCode native Markdown shell blocks run during command expansion outside agent tool permissions. Exact executable approval is required; host invocation remains unverified.' };
  }
  if (kind === 'hook' && harness === 'opencode') return { support: 'partial', evidence: 'official-contract', reason: 'OpenCode hooks are configuration-based; this adapter does not safely wire hook definitions.' };
  if (kind === 'plugin' && harness !== 'opencode') return { support: 'partial', evidence: 'adapter-fixture', reason: 'The adapter handles only a subset of native plugin package formats.' };
  if (kind === 'tool') return harness === 'opencode'
    ? { support: 'native', evidence: 'official-contract', reason: 'Pinned official standalone TypeScript/JavaScript tool module shape; full module import is executable authority. Actual installed V1/V2 discovery and plugin registration are not established by this file adapter.' }
    : { support: 'unsupported', evidence: 'official-contract', reason: 'This adapter does not implement a native tool module format for the selected harness.' };
  if (kind === 'shell-command') return { support: 'unsupported', evidence: 'official-contract', reason: 'This adapter does not implement native shell command wiring for the selected harness.' };
  if (rootsForScope(scope)[harness][kind]) {
    return { support: 'preview-only', evidence: 'adapter-fixture', reason: 'Destination is covered by Harness Buddy fixtures only; host discovery and file format are not established.' };
  }
  return { support: 'unsupported', evidence: 'official-contract', reason: `No ${scope} adapter is defined for ${kind} on ${harness}.` };
}

export function capabilitySupport(kind: CapabilityKind, harness: NativeHarness, scope: WiringScope = 'global', allowDeclarativeAgents = false): CapabilitySupport {
  return capabilitySupportInfo(kind, harness, scope, allowDeclarativeAgents).support;
}

type WiringSnapshot = { version: 1; id: string; kind: CapabilityKind; harness: NativeHarness; scope?: WiringScope; homeDir: string; target: string; createdAt: string; operation?: 'plugin-state'; pluginRegistration?:{entry:string;configured:boolean;packageSha256:string}; publicationManifest?: { path: string; previous?: string; previousSha256?: string; afterSha256: string; legacyPath?: string; legacyPrevious?: string; legacyPreviousSha256?: string;windowsPrior?:WindowsPriorSkillPublication }; files: { path: string; existed: boolean; content?: string; mode?: number; afterSha256: string; afterExists?: boolean; afterMode?:number; windowsAcl?:string }[] };
type ManagedSkillPublication = { version: 1; id: string; contentHash: string; harness: NativeHarness; homeDir: string; target: string; transaction: string; permissions: { supportingResources: boolean; executableResources: boolean }; files: { path: string; sha256: string }[] } | { version: 2; id: string; contentHash: string; homeDir: string; target: string; transaction: string; permissions: { supportingResources: boolean; executableResources: boolean }; files: { path: string; sha256: string }[] };

const WINDOWS_WIRE_BACKUP_MAX=16*1024*1024;
const WINDOWS_WIRE_CONFIRM_MAX=512*1024;
type WindowsPostAuthority={identity:NamedFileIdentity;aclSha256:string;sha256:string};
type WindowsPriorSkillPublication={manifest:WindowsPostAuthority;manifestAcl:string;backup:WindowsPostAuthority;confirmation:WindowsPostAuthority;confirmationAcl:string;transaction:string};
type WindowsWireConfirmation={version:3;snapshotSha256:string;files:({path:string;authority:WindowsPostAuthority}|{path:string;absent:true})[];publication?:{path:string;authority:WindowsPostAuthority}};
function shaBytes(bytes:Buffer|string):string{return createHash('sha256').update(bytes).digest('hex');}
function windowsPrivateRecord(path:string,max:number):{bytes:Buffer;authority:WindowsPostAuthority}{
  const before=namedIdentity(lstatSync(path,{bigint:true}));
  const acl=windowsPrivateAcl(path);
  if(!acl)throw new Error('Windows private owner/DACL authority is unavailable.');
  const bytes=readWindowsPrivateBytes(path,max,acl),after=namedIdentity(lstatSync(path,{bigint:true}));
  if(JSON.stringify(before)!==JSON.stringify(after)||windowsPrivateAcl(path)!==acl)throw new Error('Windows private file changed during owner receipt verification.');
  return {bytes,authority:{identity:after,aclSha256:shaBytes(acl),sha256:shaBytes(bytes)}};
}
// Compare historical publication authority using stable physical identity,
// exact size and actual native mode. Mutable timestamps are checked in full
// within every fresh read, not against an earlier successful publication;
// an exact intentionally restored DACL need not restore NTFS change time.
function sameWindowsOwner(a:NamedFileIdentity,b:NamedFileIdentity):boolean{
  return a.dev===b.dev&&a.ino===b.ino&&a.birthtimeNs===b.birthtimeNs&&a.size===b.size&&a.mode===b.mode;
}
function requireWindowsPost(path:string,authority:WindowsPostAuthority,max=MAX_CAPABILITY_FILE_BYTES):Buffer{
  const fresh=windowsPrivateRecord(path,max);
  if(!sameWindowsOwner(fresh.authority.identity,authority.identity)||fresh.authority.aclSha256!==authority.aclSha256||fresh.authority.sha256!==authority.sha256)throw new Error('Windows native file physical owner/DACL or bytes changed after publication; explicit review required.');
  return fresh.bytes;
}
function checkedWindowsPost(value:unknown,expected:string):value is WindowsPostAuthority{
  if(!value||typeof value!=='object')return false;
  const row=value as WindowsPostAuthority;
  const keys=['dev','ino','ctimeNs','mtimeNs','birthtimeNs','size','mode'] as const;
  return Object.keys(row).length===3&&!!row.identity&&Object.keys(row.identity).length===keys.length&&keys.every(key=>typeof row.identity[key]==='string'&&/^-?\d{1,32}$/.test(row.identity[key]))&&/^[a-f0-9]{64}$/.test(row.aclSha256)&&row.sha256===expected;
}
function windowsConfirmation(backup:string,snapshot:WiringSnapshot,bytes:Buffer):{value:WindowsWireConfirmation;authority:WindowsPostAuthority}{
  if(!Array.isArray(snapshot.files)||snapshot.files.length>256)throw new Error('Unqualified Windows native snapshot inventory.');
  let record:ReturnType<typeof windowsPrivateRecord>;
  try{record=windowsPrivateRecord(backup+'.confirmed',WINDOWS_WIRE_CONFIRM_MAX);}
  catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')throw new Error('Windows native publication was not confirmed; explicit review required.');
    throw error;
  }
  let value:WindowsWireConfirmation;
  try{value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(record.bytes)) as WindowsWireConfirmation;}
  catch{throw new Error('Windows native publication confirmation is malformed; explicit review required.');}
  if(value?.version!==3||value.snapshotSha256!==shaBytes(bytes)||!Array.isArray(value.files)||value.files.length!==snapshot.files.length||new Set(value.files.map(row=>row?.path)).size!==value.files.length)throw new Error('Windows native publication lacks exact owner confirmation; explicit review required.');
  for(const file of snapshot.files){
    const row=value.files.find(item=>item.path===file.path);
    if(!row||(file.afterExists===false?(!('absent' in row)||row.absent!==true):(!('authority' in row)||!checkedWindowsPost(row.authority,file.afterSha256))))throw new Error('Windows native publication file authority is incomplete.');
  }
  if(snapshot.publicationManifest){
    if(value.publication?.path!==snapshot.publicationManifest.path||!checkedWindowsPost(value.publication?.authority,snapshot.publicationManifest.afterSha256))throw new Error('Windows managed publication confirmation is incomplete.');
  }else if(value.publication!==undefined)throw new Error('Unexpected Windows managed publication confirmation.');
  return {value,authority:record.authority};
}
function writeWindowsConfirmation(backup:string,snapshot:WiringSnapshot,written:ReadonlyMap<string,WindowsPostAuthority>):void{
  const bytes=windowsPrivateRecord(backup,WINDOWS_WIRE_BACKUP_MAX).bytes;
  if(!bytes.equals(Buffer.from(JSON.stringify(snapshot,null,2)+'\n')))throw new Error('Windows native backup changed before confirmation.');
  const value:WindowsWireConfirmation={version:3,snapshotSha256:shaBytes(bytes),files:snapshot.files.map(file=>{
    const path=resolve(snapshot.target,file.path);
    if(file.afterExists===false){if(publicationRecordPresent(path))throw new Error('Windows removed native file reappeared before confirmation.');return {path:file.path,absent:true};}
    const authority=written.get(path);
    if(!authority||authority.sha256!==file.afterSha256)throw new Error('Windows native publication has no actual write owner receipt.');
    requireWindowsPost(path,authority);
    return {path:file.path,authority};
  })};
  if(snapshot.publicationManifest){
    const authority=written.get(snapshot.publicationManifest.path);
    if(!authority||authority.sha256!==snapshot.publicationManifest.afterSha256)throw new Error('Windows managed publication has no actual write owner receipt.');
    requireWindowsPost(snapshot.publicationManifest.path,authority,128*1024);
    value.publication={path:snapshot.publicationManifest.path,authority};
  }
  const marker=backup+'.confirmed';let markerAuthority:WindowsPostAuthority|undefined;
  writeGooseHints(marker,undefined,Buffer.from(JSON.stringify(value)),0o600,'Windows native publication confirmation',false,false,undefined,owner=>{markerAuthority=owner;});
  try{
    for(const row of value.files){const path=resolve(snapshot.target,row.path);if('authority' in row)requireWindowsPost(path,row.authority);else if(publicationRecordPresent(path))throw new Error('Windows removed native file reappeared during confirmation.');}
    if(value.publication)requireWindowsPost(value.publication.path,value.publication.authority,128*1024);
    windowsConfirmation(backup,snapshot,bytes);
  }catch(error){
    if(markerAuthority){requireWindowsPost(marker,markerAuthority,WINDOWS_WIRE_CONFIRM_MAX);unlinkSync(marker);}
    throw error;
  }
}
function windowsManifestConfirmation(path:string,value:ManagedSkillPublication,raw:string):WindowsWireConfirmation{
  if(value.version!==2)throw new Error('Legacy managed Windows skill receipt lacks owner authority; explicit review required.');
  const backup=join(dirname(path),'capability-wire-'+value.transaction+'.json');
  const bytes=windowsPrivateRecord(backup,WINDOWS_WIRE_BACKUP_MAX).bytes;
  const snapshot=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)) as WiringSnapshot;
  if(snapshot.version!==1||snapshot.kind!=='skill'||snapshot.id!==value.id||snapshot.target!==value.target||snapshot.homeDir!==value.homeDir||snapshot.publicationManifest?.path!==path||snapshot.publicationManifest.afterSha256!==shaBytes(raw))throw new Error('Windows skill receipt does not match the publication owner.');
  const {value:confirmation}=windowsConfirmation(backup,snapshot,bytes);
  if(!confirmation.publication)throw new Error('Windows managed publication confirmation is missing.');
  requireWindowsPost(path,confirmation.publication.authority,128*1024);
  for(const file of value.files){const row=confirmation.files.find(candidate=>candidate.path===file.path);if(!row||!('authority' in row)||row.authority.sha256!==file.sha256)throw new Error('Windows managed publication file receipt is incomplete.');}
  return confirmation;
}
function captureWindowsPriorSkill(path:string,value:ManagedSkillPublication,raw:string):WindowsPriorSkillPublication{
  const verified=windowsManifestConfirmation(path,value,raw),backup=join(dirname(path),'capability-wire-'+value.transaction+'.json');
  const current=windowsPrivateRecord(path,128*1024),backupRecord=windowsPrivateRecord(backup,WINDOWS_WIRE_BACKUP_MAX),confirmation=windowsPrivateRecord(backup+'.confirmed',WINDOWS_WIRE_CONFIRM_MAX);
  if(!verified.publication||current.authority.sha256!==shaBytes(raw)||JSON.stringify(verified.publication.authority)!==JSON.stringify(current.authority)||!confirmation.bytes.equals(Buffer.from(JSON.stringify(verified))))throw new Error('Windows prior skill receipt changed during capture.');
  const manifestAcl=windowsPrivateAcl(path),confirmationAcl=windowsPrivateAcl(backup+'.confirmed');
  if(!manifestAcl||!confirmationAcl||shaBytes(manifestAcl)!==current.authority.aclSha256||shaBytes(confirmationAcl)!==confirmation.authority.aclSha256)throw new Error('Windows prior skill receipt owner/DACL changed during capture.');
  return {manifest:current.authority,manifestAcl,backup:backupRecord.authority,confirmation:confirmation.authority,confirmationAcl,transaction:value.transaction};
}
function assertWindowsPriorSkillAux(path:string,prior:WindowsPriorSkillPublication,expected:ManagedSkillPublication):{backup:string;snapshot:WiringSnapshot;confirmation:WindowsWireConfirmation}{
  if(prior.transaction!==expected.transaction||!/^[0-9a-f-]{36}$/.test(prior.transaction))throw new Error('Invalid Windows prior skill transaction.');
  const backup=join(dirname(path),'capability-wire-'+prior.transaction+'.json');
  const bytes=requireWindowsPost(backup,prior.backup,WINDOWS_WIRE_BACKUP_MAX);
  requireWindowsPost(backup+'.confirmed',prior.confirmation,WINDOWS_WIRE_CONFIRM_MAX);
  const snapshot=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)) as WiringSnapshot;
  if(snapshot.version!==1||snapshot.kind!=='skill'||snapshot.id!==expected.id||snapshot.target!==expected.target||snapshot.homeDir!==expected.homeDir||snapshot.publicationManifest?.path!==path||snapshot.publicationManifest.afterSha256!==prior.manifest.sha256)throw new Error('Windows prior skill snapshot no longer matches the original owner.');
  const {value:confirmation}=windowsConfirmation(backup,snapshot,bytes);
  if(!confirmation.publication||JSON.stringify(confirmation.publication.authority)!==JSON.stringify(prior.manifest)||shaBytes(prior.manifestAcl)!==prior.manifest.aclSha256||shaBytes(prior.confirmationAcl)!==prior.confirmation.aclSha256)throw new Error('Windows prior skill authority no longer matches the original receipt.');
  return {backup,snapshot,confirmation};
}
function assertWindowsSkillPriorFile(path:string,relativePath:string,confirmation:WindowsWireConfirmation|undefined):void{
  if(!confirmation||!publicationRecordPresent(path))return;
  const row=confirmation.files.find(file=>file.path===relativePath);
  if(!row||!('authority' in row))throw new Error('Windows prior native skill file has no exact owner receipt.');
  requireWindowsPost(path,row.authority);
}
function publicationManifestPath(id: string, _harness: NativeHarness, target: string, home: string): string {
  const key = createHash('sha256').update(`${id}\0${resolve(target)}`).digest('hex');
  return join(home, 'backups', `native-skill-${key}.json`);
}

function legacyPublicationManifestPath(id: string, harness: NativeHarness, target: string, home: string): string {
  const key = createHash('sha256').update(`${id}\0${harness}\0${resolve(target)}`).digest('hex');
  return join(home, 'backups', `native-skill-${key}.json`);
}

function readPublicationManifest(path: string, id: string, harness: NativeHarness, target: string, homeDir: string): { value?: ManagedSkillPublication; raw?: string } {
  let stat;
  try { stat = lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw error; }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024) throw new Error('Managed native publication record is unreadable; refusing to modify the target.');
  const raw = (process.platform==='win32'?windowsPrivateRecord(path,128*1024).bytes:readBoundedCapabilityFile(join(realpathSync(dirname(path)), basename(path))).contents).toString('utf8');
  const value = JSON.parse(raw) as ManagedSkillPublication;
  const safeFiles = Array.isArray(value.files) && value.files.length <= 256 && new Set(value.files.map(file => file?.path)).size === value.files.length && value.files.every(file => file && typeof file.path === 'string' && file.path.length <= 1024 && !file.path.includes('\\') && file.path.split('/').every(part => !!part && part !== '.' && part !== '..') && /^[a-f0-9]{64}$/.test(file.sha256));
  if (![1, 2].includes(value.version) || value.id !== id || value.version === 1 && value.harness !== harness || !/^[0-9a-f-]{36}$/.test(value.transaction) || resolve(value.homeDir) !== resolve(homeDir) || resolve(value.target) !== resolve(target) || !/^[a-f0-9]{64}$/.test(value.contentHash) || !safeFiles || !value.permissions || typeof value.permissions.supportingResources !== 'boolean' || typeof value.permissions.executableResources !== 'boolean') throw new Error('Managed native publication record does not match the requested skill and target.');
  if(process.platform==='win32')windowsManifestConfirmation(path,value,raw);
  return { value, raw };
}

function assertHistoricalPublicationInventory(publication: ManagedSkillPublication, verified: ReturnType<typeof getSkill>): Map<string, SkillFile> {
  const skill = verified.skill;
  if (publication.id !== skill.id || publication.contentHash !== skill.sha256) throw new Error('Managed native publication does not match immutable historical package identity.');
  const allowed = new Set(skillResourcePathsForPermissions(verified, publication.permissions));
  const expected = new Map(skill.files.filter(file => file.path === 'SKILL.md' || allowed.has(file.path)).map(file => [skill.name+'/'+file.path, file]));
  if (expected.size !== publication.files.length || publication.files.some(file => expected.get(file.path)?.sha256 !== file.sha256)) throw new Error('Managed native publication inventory does not match immutable historical package bytes and recorded permissions; refusing cleanup.');
  return expected;
}
function publicationRecordPresent(path: string): boolean {
  try { lstatSync(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
// Package removal considers durable publication records in all project scopes,
// without reading any project content or accepting caller-supplied empty lists.
export function nativePublicationRemovalInventory(ids: ReadonlySet<string>, home: string): { labels: string[]; uncertain: boolean } {
  if (!ids.size) return { labels: [], uncertain: false };
  const labels = new Set<string>();
  let uncertain = false, entries = 0, bytes = 0;
  try {
    const dir = join(home, 'backups');
    if (!publicationRecordPresent(dir)) return { labels: [], uncertain: false };
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unverifiable publication backup directory.');
    if(process.platform==='win32')windowsPrivateAcl(dir,'directory',true);
    const physical = realpathSync(dir);
    const handle = opendirSync(physical);
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        if (++entries > 100_000) throw new Error('Publication inventory review bound exceeded.');
        if (!entry.name.startsWith('native-skill-')) continue;
        if (!/^native-skill-[a-f0-9]{64}\.json$/.test(entry.name) || !entry.isFile() || entry.isSymbolicLink()) { uncertain = true; continue; }
        try {
          const path = join(physical, entry.name);
          const stat = lstatSync(path);
          if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 128 * 1024) throw new Error();
          bytes += stat.size;
          if (bytes > 64 * 1024 * 1024) throw new Error('Publication inventory review bound exceeded.');
          const raw = JSON.parse((process.platform==='win32'?windowsPrivateRecord(path,128*1024).bytes:readBoundedCapabilityFile(path).contents).toString('utf8')) as Partial<ManagedSkillPublication>;
          if (!raw || typeof raw.id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(raw.id) || typeof raw.homeDir !== 'string' || !isAbsolute(raw.homeDir) || typeof raw.target !== 'string' || !isAbsolute(raw.target)) throw new Error();
          const candidates = (Object.keys(nativeRoots) as NativeHarness[]).flatMap(harness => (['global','project'] as const).filter(scope => nativeCapabilityTarget('skill', harness, raw.homeDir!, scope) === raw.target).map(scope => ({ harness, scope })));
          const owner = raw.version === 1 ? candidates.find(row => row.harness === ('harness' in raw ? raw.harness : undefined)) : candidates[0];
          if (!owner || basename(raw.version === 1 ? legacyPublicationManifestPath(raw.id, owner.harness, raw.target, home) : publicationManifestPath(raw.id, owner.harness, raw.target, home)) !== entry.name) throw new Error();
          const record = readPublicationManifest(path, raw.id, owner.harness, raw.target, raw.homeDir).value;
          if (!record) throw new Error();
          if (!ids.has(raw.id)) continue;
          for (const candidate of candidates) labels.add(candidate.harness + ':' + candidate.scope);
        } catch { uncertain = true; if (bytes > 64 * 1024 * 1024) break; }
      }
    } finally { handle.closeSync(); }
  } catch { uncertain = true; }
  return { labels: [...labels].sort(), uncertain };
}

function writePublicationManifest(path: string, value: ManagedSkillPublication,prior?:WindowsPriorSkillPublication,previous?:string,captureWindows?:(authority:WindowsPostAuthority)=>void): string {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const raw = `${JSON.stringify(value, null, 2)}\n`;
  if(process.platform==='win32'){
    const expected=prior?requireWindowsPost(path,prior.manifest,128*1024):undefined;
    if(prior&&(!expected||expected.toString('utf8')!==previous))throw new Error('Windows managed prior publication bytes changed.');
    writeGooseHints(path,expected,Buffer.from(raw),0o600,'Managed Windows skill publication',false,false,prior?.manifestAcl,captureWindows);return shaBytes(raw);
  }
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, raw, { mode: 0o600, flag: 'wx' });
  renameSync(temporary, path);
  return createHash('sha256').update(raw).digest('hex');
}

function assertAntigravityRulePath(destination: string, desired?: Buffer, label = 'Antigravity rule', maxBytes = 24000): void {
  if (desired && desired.length > maxBytes) throw new Error(label + ' exceeds the checked text size limit.');
  for (let dir = dirname(resolve(destination)); ; dir = dirname(dir)) {
    try {
      const row = lstatSync(dir);
      if (!row.isDirectory() || row.isSymbolicLink() || realpathSync(dir) !== dir) throw new Error(label + ' parent is not an ordinary, canonical directory.');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (dir === dirname(dir)) break;
  }
  try {
    const row = lstatSync(destination);
    if (!row.isFile() || row.isSymbolicLink() || row.nlink !== 1 || realpathSync(destination) !== destination || row.size > maxBytes || (desired && !readBoundedCapabilityFile(destination,true).contents.equals(desired))) throw new Error(label + ' destination already exists; refusing to overwrite an unrelated file.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
function assertNoSymlinkPath(root: string, target: string): void {
  let current = root;
  for (const segment of relative(root, target).split(sep).filter(Boolean)) {
    current = join(current, segment);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) throw new Error(`Refusing symlink in harness path: ${current}`);
  }
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${label} configuration.`);
  return value as Record<string, unknown>;
}

function readNativeConfigText(path:string):string{
  return process.platform==='win32'?new TextDecoder('utf-8',{fatal:true}).decode(windowsPrivateRecord(path,MAX_CAPABILITY_FILE_BYTES).bytes):readFileSync(path,'utf8');
}
function readJsonObject(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  if (lstatSync(path).isSymbolicLink()) throw new Error(`Refusing to modify symlinked harness configuration: ${path}`);
  const raw = readNativeConfigText(path);
  return path.toLowerCase().endsWith('.jsonc')
    ? parseJsoncObject(raw, basename(path))
    : record(JSON.parse(raw) as unknown, 'harness');
}

// OpenCode reads AGENTS.md in preference to CLAUDE.md. Never create an
// instruction file that silently hides another existing instruction source.
function openCodeRuleDestination(homeDir: string, scope: WiringScope): string {
  const env = selectedHostEnvironment(homeDir);
  if (scope === 'project' && process.env.OPENCODE_DISABLE_PROJECT_CONFIG === '1') throw new Error('OpenCode project instructions are disabled for the active host.');
  if (scope === 'global' && (env.OPENCODE_CONFIG_DIR || env.OPENCODE_CONFIG_CONTENT !== undefined)) throw new Error('OpenCode global instruction configuration is ambiguous; no rule was written.');
  const configRoot = scope === 'project' ? homeDir : openCodeGlobalConfigRoot(homeDir, env);
  const target = resolve(configRoot, 'AGENTS.md');
  if (!target.startsWith(resolve(homeDir) + sep)) throw new Error('OpenCode rule target is outside the selected home.');
  assertNoSymlinkPath(homeDir, dirname(target));
  const whenPresent = (path: string) => {
    try { return lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  };
  const existing = whenPresent(target);
  if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1 || realpathSync(target) !== target || existing.size > 2 * 1024 * 1024)) throw new Error('OpenCode instructions are linked, non-regular or too large; no rule was written.');
  const fallbacks = scope === 'project' ? [join(homeDir, 'CLAUDE.md')] : [join(homeDir, '.claude/CLAUDE.md')];
  if (!existing && fallbacks.some(path => whenPresent(path) !== undefined)) throw new Error('OpenCode AGENTS.md would shadow an existing CLAUDE.md fallback; preserve that guidance before adding a rule.');
  return relative(homeDir, target);
}

// Codex rust-v0.158.0: core/src/agents_md.rs selects the first project
// file before trimming. codex-home/src/instructions skips blank global
// files. Never retarget an approved merge into an owner override.
function codexRuleDestination(baseDir: string, scope: WiringScope): string {
  if (scope === 'global') {
    const configured = selectedHostEnvironment(baseDir).CODEX_HOME;
    if (configured && (!isAbsolute(configured) || resolve(configured) !== resolve(baseDir, '.codex'))) {
      throw new Error('Custom CODEX_HOME requires a separately verified global rule authority. No rule was written.');
    }
  }
  const path = scope === 'project' ? 'AGENTS.md' : '.codex/AGENTS.md';
  const dir = dirname(resolve(baseDir, path));
  const override = join(dir, 'AGENTS.override.md');
  const label = 'Codex AGENTS.override.md';
  if (scope === 'project') {
    assertGooseRuleDirectory(dir, label);
    try { lstatSync(override); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return path;
      throw error;
    }
  } else {
    const bytes = readGooseHints(override, label);
    // Match Rust str::trim, including U+0085 as whitespace and keeping BOM.
    if (!bytes || !/[^\p{White_Space}]/u.test(bytes.toString('utf8'))) return path;
  }
  throw new Error(label + ' takes precedence or is unsafe. Review the override before changing AGENTS.md.');
}

function managedRuleRelativePath(harness:NativeHarness,baseDir:string,scope:WiringScope):string {
  const homeDir=resolve(baseDir);
  if(harness==='pi')return piRuleDestination(homeDir,scope);
  if(harness==='goose')return '.goosehints';
  if(harness==='opencode')return openCodeRuleDestination(homeDir,scope);
  if(harness==='freebuff'&&scope==='project')return 'AGENTS.md';
  if(harness==='codex')return codexRuleDestination(homeDir,scope);
  if(harness==='gemini')return scope==='project'?'GEMINI.md':'.gemini/GEMINI.md';
  throw new Error('Unsupported managed instruction authority.');
}
function managedRuleLeaseTarget(harness:NativeHarness,baseDir:string,scope:WiringScope,target:string):string {
  const destination=resolve(target,managedRuleRelativePath(harness,baseDir,scope));
  if(!destination.startsWith(resolve(target)+sep))throw new Error('Managed instruction target escapes its authority.');
  const physicalParent=dirname(destination);
  assertGooseRuleDirectory(physicalParent,managedRuleLabel(harness));
  return physicalParent;
}

/** Exact hashed source and canonical project authority; never claim an existing owner file. */
function cursorRulePayload(name:string,files:readonly string[],bytes:Buffer|undefined,base:string,scope:WiringScope):{path:string;content:Buffer}{
  if(scope!=='project'||!bytes||files.length!==1||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)||!/\.(?:md|mdc)$/i.test(files[0]!)||/\.instructions\.md$/i.test(files[0]!))throw new Error('Cursor project rules require one plain Markdown or native MDC definition.');
  const raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
  if(files[0]!.toLowerCase().endsWith('.mdc'))parseCursorMdcRule(raw);
  const content=Buffer.from(renderCursorMdcRule(raw,name),'utf8');
  const path=name+'.mdc',project=resolve(base),target=resolve(project,'.cursor/rules');
  if(!lstatSync(project).isDirectory()||realpathSync(project)!==project)throw new Error('Cursor project root must be an existing ordinary canonical directory.');
  assertGooseRuleDirectory(target,'Cursor project rule');
  try{lstatSync(join(target,path));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return {path,content};throw error;}
  throw new Error('Cursor project rule destination already exists; refusing to claim or overwrite it. Explicit verified rollback or owner review is required.');
}
/** Bounded descriptor read of the exact reviewed one-file rule package.
 * Return both bundle raw mode and capability v2 digest from the same bytes. */
export function readCursorBundleRuleSource(path:string,relativePath:string):{bytes:Buffer;mode:number;packageSha256:string}{
  if(sensitivePath.test(relativePath)||/[\0\r\n]/.test(relativePath)||!/^[^/\\]+\.(?:md|mdc)$/i.test(relativePath)||relativePath.toLowerCase().endsWith('.instructions.md'))throw new Error('Cursor bundle requires one ordinary non-executable direct rule file.');
  assertGooseRuleDirectory(dirname(path),'Cursor bundle source');
  const row=lstatSync(path);
  if(!row.isFile()||row.isSymbolicLink()||row.nlink!==1||row.size>128*1024||(row.mode&0o111)!==0||realpathSync(path)!==path)throw new Error('Cursor bundle source is not an ordinary, canonical, uniquely linked non-executable rule file.');
  const {contents:bytes,mode,nativeMode}=readBoundedCapabilityFile(path,true,128*1024);
  if(mode!==0)throw new Error('Cursor bundle source became executable.');
  if(sensitiveContent.test(bytes.toString('utf8')))throw new Error('Credential-like Cursor rule content excluded.');
  const digest=createHash('sha256').update(bytes).digest('hex');
  const classification=classifySkillFile(relativePath,mode);
  return {bytes,mode:nativeMode,packageSha256:createHash('sha256').update(`${relativePath}\0${digest}\0${bytes.length}\0${mode}\0${classification}`).digest('hex')};
}
function readStrictCursorRulePackage(root:string):{files:SkillFile[];contents:Map<string,Buffer>;sha256:string}{
  assertGooseRuleDirectory(root,'Cursor bundle source');
  if(!lstatSync(root).isDirectory()||realpathSync(root)!==root)throw new Error('Cursor bundle source root is not an ordinary canonical directory.');
  const handle=opendirSync(root);
  let name:string;
  try{
    if(realpathSync(root)!==root)throw new Error('Cursor bundle source root changed before enumeration.');
    const first=handle.readSync();
    if(!first?.isFile()||first.isSymbolicLink()||handle.readSync()!==null)throw new Error('Cursor bundle requires exactly one ordinary direct rule file.');
    name=first.name;
  }finally{handle.closeSync();}
  const {bytes,packageSha256}=readCursorBundleRuleSource(join(root,name),name);
  const sha256=createHash('sha256').update(bytes).digest('hex');
  return {files:[{path:name,sha256,size:bytes.length,mode:0,classification:classifySkillFile(name,0)}],contents:new Map([[name,bytes]]),sha256:packageSha256};
}
export function previewCursorBundleRule(name:string,files:readonly string[],bytes:Buffer|undefined,base:string,scope:WiringScope):string|undefined{
  try{const payload=cursorRulePayload(name,files,bytes,base,scope);if(!verifyNativeConfigHealth('cursor','rule',[payload]).ok)return 'Invalid Cursor project rule.';return undefined;}
  catch{return 'Cursor project rule source or destination is not safely qualified; no component can be imported.';}
}
function logicalNativeDefinitionFiles(capability:CapabilityRecord,harness:NativeHarness,files:readonly SkillFile[]):SkillFile[]{
  const declared=capability.nativeEntrypoints?.byHarness[harness];
  let selected:SkillFile|undefined;
  if(declared)selected=files.find(file=>file.path===declared);
  else if(files.length===1)selected=files[0];
  else throw new Error('Multi-file native packages require one explicit per-harness entrypoint; package files remain intact.');
  if(!selected||selected.mode!==0||!(['instructions','documentation','text-reference','template'].includes(selected.classification??'')||/\.mdc$/i.test(selected.path)&&selected.classification==='unknown'))throw new Error('Native entrypoint must be one exact non-executable text file in the verified package.');
  return [selected];
}
export function assertNoPackageSiblingReferences(file:SkillFile,bytes:Buffer):void{
  if(!/\.(?:md|mdc)$/i.test(file.path))return;
  const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  const local=(value:string)=>!/^\s*(?:https?:|mailto:|#|data:|\/\/)/i.test(value);
  const patterns=[
    /\[[^\]]*\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))/g,
    /^\s{0,3}\[[^\]]+\]:\s*(?:<([^>\r\n]+)>|(\S+))/gm,
    /\b(?:href|src)\s*=\s*["']([^"']+)["']/gi,
    /\b(?:href|src)\s*=\s*(?!["'])([^\s>]+)/gi,
    /^\s*(?:!include|!import|@include|@import)\s+["']?([^\s"']+)/gim,
    /\{\{\s*(?:include|import)\s+([^}\s]+)\s*\}\}/gi,
    /(?:^|[\s(])@((?:(?:~\/|\.\.?\/|\/)[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*(?:\.[A-Za-z0-9._-]+)?)|(?:(?:[A-Za-z0-9._~-]+\/)+[A-Za-z0-9._~-]+(?:\.[A-Za-z0-9._-]+)?)|(?:[A-Za-z0-9._~-]+\.[A-Za-z0-9]{1,16}))(?=$|[\s)#])/gm
  ];
  for(const pattern of patterns)for(const match of text.matchAll(pattern)){
    const target=match[1]??match[2]??'';
    if(local(target))throw new Error('Native definition references package siblings; this adapter has no verified companion-file projection, so the complete package is retained but not wired.');
  }
}
/** Validate and retain the exact bytes already captured from the verified package. */
export function projectVerifiedNativeDefinition(file:SkillFile,bytes:Buffer):Buffer{
  if(file.mode!==0||bytes.length!==file.size||createHash('sha256').update(bytes).digest('hex')!==file.sha256)throw new Error('Capability package integrity check failed during native definition projection.');
  return bytes;
}
function verifiedNativeEntryBytes(file:SkillFile,packageRoot:string,verifiedContents?:ReadonlyMap<string,Buffer>):Buffer{
  const captured=readBoundedCapabilityFile(join(packageRoot,file.path),true),bytes=verifiedContents?.get(file.path)??captured.contents;
  if(captured.mode!==file.mode||!captured.contents.equals(bytes))throw new Error('Capability package integrity check failed during native definition projection.');
  return projectVerifiedNativeDefinition(file,bytes);
}

function capabilityPayloads(capability: CapabilityRecord, harness: NativeHarness, homeDir: string, packageRoot: string, scope: WiringScope = 'global', skillResourcePaths?: Set<string>, missingOnly=false, verifiedContents?:ReadonlyMap<string,Buffer>): { path: string; content: Buffer; mode?: number }[] {
  if (capability.kind === 'plugin' && harness === 'claude') {
    const manifestPath = join(packageRoot, '.claude-plugin', 'plugin.json');
    if (!existsSync(manifestPath)) throw new Error('Claude plugin packages require .claude-plugin/plugin.json.');
    const manifest = record(JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown, 'Claude plugin manifest');
    if (manifest.name !== capability.name) throw new Error('Claude plugin manifest name must match the capability name.');
    if (Object.hasOwn(manifest,'workflows') || capability.files.some(file => file.path.startsWith('workflows/') && file.path.endsWith('.js'))) {
      const scripts = new Map(capability.files.filter(file=>file.path.endsWith('.js')).map(file=>[file.path,new TextDecoder('utf-8',{fatal:true}).decode(readFileSync(join(packageRoot,file.path)))]));
      inspectClaudePluginWorkflows(manifest,scripts);
      throw new Error('Claude namespaced workflow plugin needs native plugin loading; copying into the skill directory does not install it. No workflow plugin was wired.');
    }
  }
  if (capability.kind === 'plugin' && harness === 'gemini') {
    const manifestPath = join(packageRoot, 'gemini-extension.json');
    if (!existsSync(manifestPath)) throw new Error('Gemini plugin packages require a gemini-extension.json manifest.');
    const manifest = record(JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown, 'Gemini extension manifest');
    if (manifest.name !== capability.name) throw new Error('Gemini extension manifest name must match the capability name.');
  }
  if (capability.kind === 'plugin' && harness === 'antigravity') {
    const manifestPath = existsSync(join(packageRoot, 'plugin.json'))
      ? join(packageRoot, 'plugin.json')
      : join(packageRoot, '.antigravity-plugin', 'plugin.json');
    if (!existsSync(manifestPath)) throw new Error('Antigravity plugin packages require a plugin.json manifest.');
    const manifest = record(JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown, 'Antigravity plugin manifest');
    if (manifest.name !== undefined && manifest.name !== capability.name) throw new Error('Antigravity plugin manifest name must match the capability name.');
    assertNoRawSecrets(manifest, 'plugin.json');
    const pluginHooksPath = join(packageRoot, 'hooks.json');
    if (existsSync(pluginHooksPath)) {
      const parsedHooks = record(JSON.parse(readFileSync(pluginHooksPath, 'utf8')) as unknown, 'Antigravity plugin hooks.json');
      mergeAntigravityHooks({}, parsedHooks);
    }
    const pluginMcpPath = join(packageRoot, 'mcp_config.json');
    if (existsSync(pluginMcpPath)) {
      const parsedMcp = record(JSON.parse(readFileSync(pluginMcpPath, 'utf8')) as unknown, 'Antigravity plugin mcp_config.json');
      assertNoRawSecrets(parsedMcp, 'mcp_config.json');
    }
  }
  if(isCursorRule(capability.kind,harness)){
    if(capability.sources.some(source=>source.harness==='pinned GitHub rule'||source.harness.toLowerCase().includes('standalone rule')))throw new Error('Cursor project rule does not reinterpret foreign source applicability.');
    const file=logicalNativeDefinitionFiles(capability,harness,capability.files)[0];
    if(!file)throw new Error('Cursor project rule requires exact verified non-executable registered bytes.');
    const bytes=verifiedNativeEntryBytes(file,packageRoot,verifiedContents);
    assertNoPackageSiblingReferences(file,bytes);
    return [cursorRulePayload(capability.name,[file.path],bytes,homeDir,scope)];
  }
  if (capability.kind !== 'mcp' && capability.kind !== 'hook' && capability.kind !== 'lsp') {
    if(['prompt-command','shell-command'].includes(capability.kind)&&capability.files.length!==1)throw new Error(`${capability.kind} wiring requires one native definition file.`);
    let payloadFiles = capability.files;
    if (capability.kind === 'rule' && capability.sources.some(source => source.harness === 'pinned GitHub rule')) {
      const expected = [`${capability.name}.instructions.md`, 'GITHUB-PROVENANCE.json', 'LICENSE'].sort();
      if (JSON.stringify(capability.files.map(file => file.path).sort()) !== JSON.stringify(expected)) {
        throw new Error('Pinned GitHub rule must contain one exact rule, license and provenance.');
      }
      payloadFiles = capability.files.filter(file => file.path === `${capability.name}.instructions.md`);
    }
    if(capability.kind==='rule'||capability.kind==='agent'||capability.kind==='subagent')payloadFiles=logicalNativeDefinitionFiles(capability,harness,payloadFiles);
    const verifiedProjection=new Map<string,Buffer>();
    if(capability.kind==='rule'||capability.kind==='agent'||capability.kind==='subagent'){
      const entry=payloadFiles[0];
      if(!entry)throw new Error('Native definition projection requires exact verified package bytes.');
      const bytes=verifiedNativeEntryBytes(entry,packageRoot,verifiedContents);
      assertNoPackageSiblingReferences(entry,bytes);
      verifiedProjection.set(entry.path,projectVerifiedNativeDefinition(entry,bytes));
    }
    const readPackageBytes=(file:SkillFile):Buffer=>verifiedProjection.get(file.path)??readFileSync(join(packageRoot,file.path));
    return payloadFiles.filter(file => capability.kind !== 'skill' || file.path === 'SKILL.md' || !skillResourcePaths || skillResourcePaths.has(file.path)).map(file => {
      if (capability.kind === 'skill') {
        if(harness==='gemini'){
          const {contents,mode}=readBoundedCapabilityFile(join(packageRoot,file.path),true);
          if(file.mode===undefined)throw new Error('Legacy Gemini skill lacks exact mode authority; re-import and explicitly review the package.');
          if(contents.length!==file.size||createHash('sha256').update(contents).digest('hex')!==file.sha256||file.mode!==mode)throw new Error('Gemini native skill requires exact verified package bytes and mode.');
          if(file.path==='SKILL.md'){if(mode!==0)throw new Error('Gemini SKILL.md must be non-executable.');assertGeminiSkillManifestName(contents,capability.name);}
          return {path:capability.name+'/'+file.path,content:contents,mode};
        }
        return { path: capability.kind==='skill'?capability.name+'/'+file.path:join(capability.name,file.path), content: readPackageBytes(file), ...(file.mode === undefined ? {} : { mode: file.mode }) };
      }
      if (capability.kind === 'rule') {
        if (!/\.(?:md|mdc)$/i.test(file.path)) throw new Error('Rule wiring requires one Markdown rule file.');
        const rawText = readPackageBytes(file).toString('utf8');
        if (harness==='pi') {
          if(!file.path.toLowerCase().endsWith('.md')||file.path.toLowerCase().endsWith('.instructions.md')||capability.sources.some(source=>source.harness==='pinned GitHub rule'||source.harness.toLowerCase().includes('standalone rule')))throw new Error('Pi context rules require plain reviewed Markdown without host-specific source applicability.');
          const target=piRuleAuthority(homeDir,scope),name=piRuleDestination(homeDir,scope);
          const decoder=new TextDecoder('utf-8',{fatal:true});
          const original=readNativeDefinitionForMerge(join(target,name),'Pi context rule',missingOnly);
          const ownerText=original===undefined?'':decoder.decode(original);
          if(original&&!Buffer.from(ownerText,'utf8').equals(original))throw new Error('Pi context encoding cannot be preserved byte-for-byte.');
          const rule=decoder.decode(readPackageBytes(file));
          assertNoRawSecrets(rule,'Pi context rule');
          const merged=mergeCheckedManagedRule(ownerText,capability.name,rule,harness,scope);
          const content=Buffer.from(merged,'utf8');
          if(content.length>MAX_CAPABILITY_FILE_BYTES)throw new Error('Pi context rule exceeds checked text size limit.');
          return {path:name,content};
        }
        if (harness === 'goose') {
          if (!file.path.toLowerCase().endsWith('.md')) throw new Error('Goose hints rules require plain Markdown, not host-specific activation metadata.');
          const target = gooseRuleAuthority(homeDir, scope);
          const decoder = new TextDecoder('utf-8', { fatal: true });
          const existing = readNativeDefinitionForMerge(join(target, '.goosehints'),'Goose hints',missingOnly);
          const original = existing === undefined ? '' : decoder.decode(existing);
          // TextDecoder strips a UTF-8 BOM; preserve every original byte instead.
          if (existing && !Buffer.from(original, 'utf8').equals(existing)) throw new Error('Goose hints encoding cannot be preserved byte-for-byte.');
          const rule = decoder.decode(readPackageBytes(file));
          assertNoRawSecrets(rule, 'Goose hints rule');
          const content = Buffer.from(mergeCheckedManagedRule(original,capability.name,rule,harness,scope),'utf8');
          if (content.length > MAX_CAPABILITY_FILE_BYTES) throw new Error('Goose hints exceeds the checked text size limit.');
          return { path: '.goosehints', content };
        }
        if (harness === 'codex' || harness === 'gemini' || harness === 'freebuff' || harness === 'opencode') {
          const relFile=managedRuleRelativePath(harness,homeDir,scope),destinationRoot=usesGeminiGlobalHome('rule',harness,scope)?geminiGlobalHome(homeDir):homeDir,destPath=join(destinationRoot,relFile),label=managedRuleLabel(harness);
          const original=readNativeDefinitionForMerge(destPath,label,missingOnly);
          const decoder=new TextDecoder('utf-8',{fatal:true});
          const ownerText=original===undefined?'':decoder.decode(original);
          if(original&&!Buffer.from(ownerText,'utf8').equals(original))throw new Error(label+' encoding cannot be preserved byte-for-byte.');
          const rule=decoder.decode(readPackageBytes(file));
          assertNoRawSecrets(rule,label+' rule');
          const content=Buffer.from(mergeCheckedManagedRule(ownerText,capability.name,rule,harness,scope),'utf8');
          if(content.length>MAX_CAPABILITY_FILE_BYTES)throw new Error(label+' exceeds checked text size limit.');
          return {path:relFile,content};
        }
        if (harness === 'antigravity') {
          if (!file.path.toLowerCase().endsWith('.md')) throw new Error('Antigravity modular rule requires a Markdown definition with native trigger metadata.');
          const raw = new TextDecoder('utf-8', { fatal: true }).decode(readPackageBytes(file));
          const rendered = Buffer.from(renderAntigravityRule(raw, capability.description), 'utf8');
          const path = capability.name + '.md';
          const destination=join(nativeCapabilityTarget('rule',harness,homeDir,scope)!,path);
          if (missingOnly) assertNativeDestinationAbsent(destination,'Antigravity rule'); else assertAntigravityRulePath(destination,rendered);
          return { path, content: rendered };
        }
        return { path: `${capability.name}.md`, content: Buffer.from(rawText, 'utf8') };
      }
      if (isPiPrompt(capability.kind, harness)) {
        if (capability.files.length !== 1 || !file.path.toLowerCase().endsWith('.md')) throw new Error('Pi prompt templates require one Markdown definition.');
        const target = nativeCapabilityTarget(capability.kind, harness, homeDir, scope)!;
        assertPiPromptDirectory(target);
        const raw = new TextDecoder('utf-8', { fatal: true }).decode(readPackageBytes(file));
        const content = Buffer.from(renderPiPrompt(raw, capability.description), 'utf8');
        const path = capability.name + '.md';
        if (missingOnly) assertNativeDestinationAbsent(join(target,path),'Pi prompt'); else assertPiPromptDestination(join(target, path), content, scope === 'project' ? join(piPromptAuthority(homedir(), 'global'), 'prompts') : undefined);
        return { path, content };
      }
      if (harness === 'gemini' && (capability.kind === 'workflow' || capability.kind === 'prompt-command')) {
        if (capability.files.length !== 1 || !/\.(?:md|toml)$/i.test(file.path)) throw new Error('Gemini commands require one Markdown or native TOML definition.');
        const extension = file.path.toLowerCase().endsWith('.toml') ? '.toml' : '.md';
        const raw = new TextDecoder('utf-8', { fatal: true }).decode(readPackageBytes(file));
        const content = renderGeminiCommand(raw, extension, capability.description);
        const path = capability.name + '.toml';
        const bytes = Buffer.from(content, 'utf8');
        const destination=join(nativeCapabilityTarget(capability.kind,harness,homeDir,scope)!,path);
        if (missingOnly) assertNativeDestinationAbsent(destination,'Gemini command'); else assertAntigravityRulePath(destination,bytes,'Gemini command',MAX_CAPABILITY_FILE_BYTES);
        return { path, content: bytes };
      }
      if (isClaudeWorkflow(capability.kind,harness)) {
        if (capability.files.length !== 1 || !file.path.endsWith('.js')) throw new Error('Claude saved workflows require one native JavaScript definition, not Markdown.');
        const content = readPackageBytes(file);
        parseClaudeWorkflow(new TextDecoder('utf-8',{fatal:true}).decode(content),capability.name);
        const path = nativeWorkflowDefinitionPath(capability.kind,capability.name,harness)!;
        const destination=join(nativeCapabilityTarget(capability.kind,harness,homeDir,scope)!,path);
        if (missingOnly) assertNativeDestinationAbsent(destination,'Claude workflow'); else assertAntigravityRulePath(destination,content,'Claude workflow',MAX_CAPABILITY_FILE_BYTES);
        return {path,content};
      }
      if (isGooseRecipe(capability.kind,harness)) {
        if (capability.files.length !== 1 || !/\.(?:md|yaml|yml)$/i.test(file.path)) throw new Error('Goose recipes require one native YAML file or approved Markdown prompt template.');
        const raw = readPackageBytes(file);
        const source = new TextDecoder('utf-8',{fatal:true}).decode(raw);
        const content = /\.md$/i.test(file.path) ? Buffer.from(renderGooseYamlRecipe(source,capability.name),'utf8') : raw;
        parseGooseRecipe(new TextDecoder('utf-8',{fatal:true}).decode(content));
        const path = nativeWorkflowDefinitionPath(capability.kind,capability.name,harness)!;
        const destination=join(nativeCapabilityTarget(capability.kind,harness,homeDir,scope)!,path);
        if (missingOnly) assertNativeDestinationAbsent(destination,'Goose recipe'); else assertAntigravityRulePath(destination,content,'Goose recipe',MAX_CAPABILITY_FILE_BYTES);
        return {path,content};
      }
      if (capability.kind === 'workflow') {
        if (capability.files.length !== 1 || !/\.(?:md|toml|yaml|yml)$/i.test(file.path)) throw new Error('Workflow wiring requires one native Markdown, TOML, or YAML workflow file.');
        const extension = file.path.slice(file.path.lastIndexOf('.')).toLowerCase();
        const rawBytes = readPackageBytes(file);
        if (extension !== '.md') throw new Error(`${harness} workflow definitions require Markdown.`);
        return { path: `${capability.name}${extension}`, content: rawBytes };
      }
      if (capability.kind === 'tool') {
        if (harness !== 'opencode' || capability.files.length !== 1 || !/\.(?:ts|js)$/i.test(file.path)) throw new Error('OpenCode tool wiring requires one TypeScript or JavaScript tool module.');
        const extension = file.path.slice(file.path.lastIndexOf('.')).toLowerCase();
        return { path: `${capability.name}${extension}`, content: readPackageBytes(file) };
      }
      if (['agent', 'subagent', 'prompt-command', 'shell-command'].includes(capability.kind)) {
        if (!/\.(?:md|toml)$/i.test(file.path)) throw new Error(`${capability.kind} wiring requires one native definition file.`);
        const extension = file.path.slice(file.path.lastIndexOf('.')).toLowerCase();
        const content = readPackageBytes(file);
        if (harness === 'codex' && ['agent', 'subagent'].includes(capability.kind)) {
          if (extension === '.toml') return { path: `${capability.name}.toml`, content };
          // Deterministically convert standard premade Markdown agent definitions to Codex TOML.
          return { path: `${capability.name}.toml`, content: Buffer.from(renderMarkdownAgentToCodexToml(content.toString('utf8'), capability.name), 'utf8') };
        }
        if (capability.kind === 'shell-command' && (harness !== 'opencode' || extension !== '.md' || !/!`[^`]+`/.test(content.toString('utf8')))) throw new Error('OpenCode shell commands require one Markdown command containing an explicit !`...` shell block.');
        if (capability.kind !== 'shell-command' && extension !== '.md') throw new Error(`${harness} ${capability.kind} definitions require Markdown.`);
        if (harness === 'gemini' && capability.kind === 'subagent') {
          const definition = new TextDecoder('utf-8', { fatal: true }).decode(content);
          const path = capability.name + '.md';
          const bytes = Buffer.from(renderGeminiSubagent(definition, capability.name), 'utf8');
          const destination=join(nativeCapabilityTarget(capability.kind,harness,homeDir,scope)!,path);
          if (missingOnly) assertNativeDestinationAbsent(destination,'Gemini subagent'); else assertAntigravityRulePath(destination,bytes,'Gemini subagent',MAX_CAPABILITY_FILE_BYTES);
          return { path, content: bytes };
        }
        const definition = content.toString('utf8');
        if ((harness === 'gemini' || harness === 'antigravity') && ['agent', 'subagent'].includes(capability.kind)) {
          const frontmatter = /^---\s*\n([\s\S]*?)\n---(?:\s*\n|$)/.exec(definition)?.[1];
          if (!frontmatter || !/^name:\s*[^\s#]+\s*$/m.test(frontmatter) || !/^description:\s*\S.*$/m.test(frontmatter)) throw new Error(`${harness} agent definitions require YAML frontmatter with name and description.`);
        }
        if (harness === 'opencode' && ['agent', 'subagent'].includes(capability.kind)) {
          const frontmatter = /^---\s*\n([\s\S]*?)\n---(?:\s*\n|$)/.exec(definition)?.[1];
          const mode = /^mode:\s*(primary|subagent|all)\s*$/m.exec(frontmatter ?? '')?.[1];
          if (capability.kind === 'subagent' && mode !== 'subagent') throw new Error('OpenCode subagent definitions require `mode: subagent` frontmatter.');
          if (capability.kind === 'agent' && mode === 'subagent') throw new Error('OpenCode agent definitions cannot use `mode: subagent`; import them as a subagent.');
        }
        return { path: `${capability.name}${extension}`, content };
      }
      return { path: join(capability.name, file.path), content: readFileSync(join(packageRoot, file.path)) };
    });
  }
  return configurationPayloads(capability.kind,capability.files,path=>readFileSync(join(packageRoot,path),'utf8'),harness,homeDir,scope);
}

// openai/codex rust-v0.158.0, config/src/hook_config.rs and
// hooks/src/events/common.rs. Only validate incoming groups. The owner
// file can also contain native handlers outside our command permission.
const codexMatchedEvents = new Set([
  'PreToolUse', 'PermissionRequest', 'PostToolUse', 'PreCompact', 'PostCompact',
  'SessionStart', 'SessionEnd', 'SubagentStart', 'SubagentStop',
]);
const codexUnfilteredEvents = new Set(['UserPromptSubmit', 'Stop', 'Interrupt']);
const codexCommandFields = new Set([
  'type', 'command', 'commandWindows', 'command_windows', 'timeout', 'async',
  'statusMessage', 'additionalContextLimit',
]);

function codexHookEvents(config: Record<string, unknown>): Record<string, unknown> {
  const wrapped = Object.hasOwn(config, 'hooks');
  if (wrapped && (Object.keys(config).some(key => key !== 'hooks' && key !== 'description') ||
      (config.description != null && typeof config.description !== 'string'))) {
    throw new Error('Codex hook package has invalid top-level fields.');
  }
  const events = wrapped ? record(config.hooks, 'Codex hook events') : config;
  if (!Object.keys(events).length) throw new Error('Codex hook package requires an event.');
  for (const [event, groups] of Object.entries(events)) {
    if (!codexMatchedEvents.has(event) && !codexUnfilteredEvents.has(event)) {
      throw new Error('Codex hook event is unsupported.');
    }
    if (!Array.isArray(groups) || !groups.length) throw new Error('Codex hook event requires matcher groups.');
    for (const entry of groups) {
      const group = record(entry, 'Codex hook group');
      if (Object.keys(group).some(key => key !== 'matcher' && key !== 'hooks') ||
          !Array.isArray(group.hooks) || !group.hooks.length) {
        throw new Error('Codex hook group requires a nonempty hooks array and optional matcher.');
      }
      const matcher = group.matcher;
      if (matcher != null && typeof matcher !== 'string') throw new Error('Codex hook matcher must be a string.');
      // Codex drops the matcher on these events. Never widen a filter to all occurrences.
      if (codexUnfilteredEvents.has(event) && matcher != null && matcher !== '' && matcher !== '*') {
        throw new Error(`Codex hook ${event} ignores its matcher. Refusing to broaden the event scope.`);
      }
      for (const handler of group.hooks) validateCodexCommandHook(record(handler, 'Codex hook handler'));
    }
  }
  return events;
}

function validateCodexCommandHook(handler: Record<string, unknown>): void {
  if (handler.type !== 'command') {
    throw new Error('Codex hook approval covers lifecycle commands only. Other handler types cannot be wired.');
  }
  const validCommand = (value: unknown) => typeof value === 'string' && /[^\p{White_Space}]/u.test(value) && !value.includes('\0');
  const windows = handler.commandWindows ?? handler.command_windows;
  if (!validCommand(handler.command) || (windows != null && !validCommand(windows)) ||
      (Object.hasOwn(handler, 'commandWindows') && Object.hasOwn(handler, 'command_windows'))) {
    throw new Error('Codex hook requires a nonempty command and at most one nonempty Windows override.');
  }
  const unsigned = (value: unknown) => value == null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
  if (Object.keys(handler).some(key => !codexCommandFields.has(key)) ||
      !unsigned(handler.timeout) || !unsigned(handler.additionalContextLimit) ||
      (handler.async !== undefined && typeof handler.async !== 'boolean') ||
      (handler.statusMessage != null && typeof handler.statusMessage !== 'string')) {
    throw new Error('Codex hook command contains invalid or unsupported fields.');
  }
}

/** Shared native configuration renderer. Bundle admission uses the exact
 * hashed source bytes through its callback, not a fabricated registry row. */
function configurationPayloads(kind:'mcp'|'lsp'|'hook',sourceFiles:readonly {path:string}[],readSource:(path:string)=>string,harness:NativeHarness,homeDir:string,scope:WiringScope,readConfig:(path:string)=>Record<string,unknown>=readJsonObject,readConfigText:(path:string)=>string=readNativeConfigText):{path:string;content:Buffer}[]{
  const configBase=harness==='gemini'&&scope==='global'?geminiGlobalHome(homeDir):homeDir;
  if (kind === 'lsp') {
    const lspFile = sourceFiles.length === 1 && ['lsp.json', 'lsp_config.json', '.lsp.json'].includes(sourceFiles[0]!.path)
      ? sourceFiles[0]!.path
      : undefined;
    if (!lspFile) throw new Error('lsp package must contain only lsp.json, lsp_config.json, or .lsp.json.');
    const packageConfig = record(JSON.parse(readSource(lspFile)) as unknown, lspFile);
    const openCodeJsonc = scope === 'project' ? '.opencode/opencode.jsonc' : '.config/opencode/opencode.jsonc';
    const openCodeJson = scope === 'project' ? '.opencode/opencode.json' : '.config/opencode/opencode.json';
    const openCodeRel = existsSync(join(homeDir, openCodeJsonc)) && !existsSync(join(homeDir, openCodeJson)) ? openCodeJsonc : openCodeJson;
    const targetRel = harness === 'antigravity'
      ? (scope === 'project' ? '.agents/lsp_config.json' : '.gemini/config/lsp_config.json')
      : harness === 'claude'
        ? (scope === 'project' ? '.lsp.json' : '.claude/lsp.json')
        : harness === 'opencode'
          ? openCodeRel
          : harness === 'gemini'
            ? '.gemini/lsp.json'
            : harness === 'codex'
              ? '.codex/lsp.json'
              : harness === 'cursor'
                ? '.cursor/lsp.json'
              : harness === 'pi'
                ? (scope === 'project' ? '.pi/lsp.json' : '.pi/agent/lsp.json')
                : harness === 'goose'
                  ? (scope === 'project' ? '.goose/lsp.json' : '.config/goose/lsp.json')
                  : undefined;
    if (!targetRel) throw new Error('Harness does not support LSP configuration wiring.');
    const outputPath = join(configBase, targetRel);
    const merged = mergeNativeLspConfig(harness, readConfig(outputPath), packageConfig);
    return [{ path: relative(configBase, outputPath), content: Buffer.from(`${JSON.stringify(merged, null, 2)}\n`) }];
  }
  const allowedMcpFiles = ['mcp.json', 'mcp_config.json', 'mcp.yaml', 'mcp.yml', 'mcp.toml'];
  const configFile = kind === 'hook'
    ? (sourceFiles.length === 1 && sourceFiles[0]?.path === 'hooks.json' ? 'hooks.json' : undefined)
    : (sourceFiles.length === 1 && allowedMcpFiles.includes(sourceFiles[0]?.path ?? '') ? sourceFiles[0]!.path : undefined);
  if (!configFile) {
    throw new Error(kind === 'hook'
      ? 'hook package must contain only hooks.json.'
      : `mcp package must contain only one of: ${allowedMcpFiles.join(', ')}.`);
  }
  const rawConfigText = readSource(configFile);
  const packageConfig = kind === 'hook'
    ? record(JSON.parse(rawConfigText) as unknown, configFile)
    : record(parseMcpConfigText(configFile, rawConfigText), configFile);
  assertNoRawSecrets(packageConfig, configFile);
  if (kind === 'mcp' && (harness === 'codex' || harness === 'goose')) {
    const incoming = record(packageConfig.mcpServers ?? packageConfig.servers, 'MCP server');
    const relFile = harness === 'codex'
      ? '.codex/config.toml'
      : (scope === 'project' ? '.goose/config.yaml' : '.config/goose/config.yaml');
    const outputPath = join(homeDir, relFile);
    let existingText = '';
    if (existsSync(outputPath)) {
      if (lstatSync(outputPath).isSymbolicLink()) throw new Error(`Refusing to modify symlinked harness configuration: ${outputPath}`);
      existingText = readNativeConfigText(outputPath);
    }
    const mergedText = harness === 'codex'
      ? mergeCodexTomlMcp(existingText, incoming)
      : mergeGooseYamlMcp(existingText, incoming);
    return [{ path: relative(homeDir, outputPath), content: Buffer.from(mergedText, 'utf8') }];
  }
  const file = kind === 'hook'
    ? harness === 'codex'
      ? '.codex/hooks.json'
      : harness === 'claude'
        ? '.claude/settings.json'
        : harness === 'antigravity'
          ? (scope === 'project' ? '.agents/hooks.json' : '.gemini/config/hooks.json')
          : harness === 'opencode'
            ? (scope === 'project' ? '.opencode/opencode.json' : '.config/opencode/opencode.json')
            : harness === 'cursor'
              ? '.cursor/hooks.json'
              : harness === 'pi'
                ? (scope === 'project' ? '.pi/hooks.json' : '.pi/agent/hooks.json')
              : harness === 'goose'
                ? (scope === 'project' ? '.goose/hooks.json' : '.config/goose/hooks.json')
                : '.gemini/settings.json'
    : harness === 'claude'
      ? (scope === 'project' ? '.mcp.json' : '.claude.json')
      : harness === 'gemini'
        ? '.gemini/settings.json'
        : harness === 'antigravity'
          ? (scope === 'project' ? '.agents/mcp_config.json' : '.gemini/config/mcp_config.json')
          : harness === 'cursor'
            ? '.cursor/mcp.json'
            : harness === 'pi'
              ? (scope === 'project' ? '.pi/mcp.json' : '.pi/agent/mcp.json')
              : harness === 'freebuff'
                ? '.agents/mcp.json'
                : (scope === 'project' ? '.opencode/opencode.json' : '.config/opencode/opencode.json');
  const openCodeJsonc = scope === 'project' ? '.opencode/opencode.jsonc' : '.config/opencode/opencode.jsonc';
  const openCodeJson = scope === 'project' ? '.opencode/opencode.json' : '.config/opencode/opencode.json';
  const resolvedFile = harness === 'opencode' && (kind === 'mcp' || kind === 'hook') && existsSync(join(homeDir, openCodeJsonc)) && !existsSync(join(homeDir, openCodeJson))
    ? openCodeJsonc
    : file;
  const outputPath = join(configBase, resolvedFile);
  let current = readConfig(outputPath);
  if (kind === 'hook' && harness === 'gemini') assertGeminiHookPackage(packageConfig, current);
  if (kind === 'hook') {
    if (harness === 'claude') assertClaudeHookEvents(packageConfig);
    if (harness === 'antigravity') {
      current = mergeAntigravityHooks(current, packageConfig);
    } else {
      const incoming = harness === 'codex' ? codexHookEvents(packageConfig) : record(packageConfig.hooks ?? packageConfig, 'hook event');
      const currentHooks = record(current.hooks ?? {}, 'hook event');
      for (const [event, value] of Object.entries(incoming)) {
        if (!Array.isArray(value)) throw new Error(`Invalid hook list for ${event}.`);
        const existing = currentHooks[event] ?? [];
        if (!Array.isArray(existing)) throw new Error(`Invalid existing hook list for ${event}.`);
        const serialized = new Set(existing.map(item => JSON.stringify(item)));
        currentHooks[event] = [...existing, ...value.filter(item => {
          const key = JSON.stringify(item);
          if (serialized.has(key)) return false;
          serialized.add(key);
          return true;
        })];
      }
      current.hooks = currentHooks;
    }
  } else {
    const incoming = record(packageConfig.mcpServers ?? packageConfig.servers, 'MCP server');
    if (harness === 'opencode') {
      const mcp = record(current.mcp ?? {}, 'OpenCode MCP');
      const nested = Object.hasOwn(mcp, 'servers') || Object.keys(mcp).length === 0;
      const servers = nested ? record(mcp.servers ?? {}, 'OpenCode MCP server') : mcp;
      for (const [name, serverValue] of Object.entries(incoming)) {
        if (Object.hasOwn(servers, name)) throw new Error(`MCP server already exists in OpenCode config: ${name}`);
        const server = record(serverValue, 'MCP server');
        assertSafeMcpDefinition(server);
        const endpoint = typeof server.url === 'string' ? server.url : typeof server.serverUrl === 'string' ? server.serverUrl : undefined;
        if (!endpoint && typeof server.command !== 'string') throw new Error(`MCP server needs a URL or local command: ${name}`);
        if (endpoint && !['http:', 'https:'].includes(new URL(endpoint).protocol)) throw new Error(`MCP server URL must use HTTP or HTTPS: ${name}`);
        if (server.args !== undefined && (!Array.isArray(server.args) || server.args.some(arg => typeof arg !== 'string'))) throw new Error(`MCP server arguments must be strings: ${name}`);
        const env = server.env === undefined ? undefined : record(server.env, 'MCP environment');
        if (env && Object.values(env).some(value => typeof value !== 'string')) throw new Error(`MCP environment values must be strings: ${name}`);
        const openCodeEnv = env && Object.fromEntries(Object.entries(env).map(([key, value]) => [key, typeof value === 'string' ? value.replace(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/, '{env:$1}') : value]));
        servers[name] = endpoint
          ? { type: 'remote', url: endpoint, ...(server.headers ? { headers: server.headers } : {}), ...(server.disabled ? { disabled: true } : {}) }
          : { type: 'local', command: [server.command, ...(Array.isArray(server.args) ? server.args : [])], ...(server.cwd ? { cwd: server.cwd } : {}), ...(openCodeEnv ? { environment: openCodeEnv } : {}), ...(server.disabled ? { disabled: true } : {}) };
      }
      if (nested) mcp.servers = servers;
      current.mcp = mcp;
    } else {
      const servers = record(current.mcpServers ?? {}, 'MCP server');
      for (const [name, server] of Object.entries(incoming)) {
        if (Object.hasOwn(servers, name)) throw new Error(`MCP server already exists in ${harness} config: ${name}`);
        const item = record(server, 'MCP server');
        assertSafeMcpDefinition(item);
        const endpoint = typeof item.url === 'string' ? item.url : typeof item.serverUrl === 'string' ? item.serverUrl : undefined;
        if (!endpoint && typeof item.command !== 'string') throw new Error(`MCP server needs a URL or local command: ${name}`);
        if (endpoint && !['http:', 'https:'].includes(new URL(endpoint).protocol)) throw new Error(`MCP server URL must use HTTP or HTTPS: ${name}`);
        if (item.args !== undefined && (!Array.isArray(item.args) || item.args.some(arg => typeof arg !== 'string'))) throw new Error(`MCP server arguments must be strings: ${name}`);
        servers[name] = server;
      }
      current.mcpServers = servers;
    }
  }
  if (resolvedFile.endsWith('.jsonc') && existsSync(outputPath)) {
    const rawExisting = readConfigText(outputPath);
    const topKey = kind === 'hook' ? 'hooks' : (harness === 'opencode' ? 'mcp' : 'mcpServers');
    const patched = patchJsoncTopLevelKey(rawExisting, topKey, current[topKey]);
    return [{ path: relative(configBase, outputPath), content: Buffer.from(patched.endsWith('\n') ? patched : `${patched}\n`, 'utf8') }];
  }
  return [{ path: harness==='freebuff' && kind==='mcp' ? 'mcp.json' : relative(configBase, outputPath), content: Buffer.from(`${JSON.stringify(current, null, 2)}\n`) }];
}

/** The pinned host expands these raw tokens before parsing config. Only a
 * boolean crosses the renderer boundary; referenced values are never read. */
function openCodeConfigExpansion(payloads:readonly {content:Buffer}[]):boolean {
  return payloads.some(payload=>/\{(?:env|file):/.test(payload.content.toString('utf8')));
}

/** Bound and render a prospective mixed-bundle config directly from its
 * exact hashed single-file source. Current owner files are read with the
 * same canonical, regular, uniquely linked and bounded check as command
 * namespace inventory; no environment/file reference is resolved. */
export function previewOpenCodeBundleConfig(kind:'mcp'|'lsp',sourceFiles:readonly string[],content:Buffer|undefined,baseDir:string,scope:WiringScope):{ok:boolean;usesRawSubstitutions:boolean}{
  if(sourceFiles.length!==1||!content||content.length>128*1024)return {ok:false,usesRawSubstitutions:false};
  try{
    openCodeDefinitionAuthority(baseDir,scope);
    const captured=new Map<string,string|undefined>();
    const checkedText=(path:string):string|undefined=>{
      if(!captured.has(path)){
        const bytes=readGooseHints(path,'OpenCode prospective bundle config');
        captured.set(path,bytes===undefined?undefined:new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes));
      }
      return captured.get(path);
    };
    const readConfig=(path:string):Record<string,unknown>=>{
      const raw=checkedText(path);
      if(raw===undefined)return {};
      return path.toLowerCase().endsWith('.jsonc')?parseJsoncObject(raw,'OpenCode prospective bundle config'):record(JSON.parse(raw),'OpenCode prospective bundle config');
    };
    const readConfigText=(path:string):string=>{
      const raw=checkedText(path);if(raw===undefined)throw new Error('OpenCode prospective config changed.');return raw;
    };
    const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(content);
    const payloads=configurationPayloads(kind,sourceFiles.map(path=>({path})),path=>{
      if(path!==sourceFiles[0])throw new Error('Prospective bundle config source mismatch.');return text;
    },'opencode',resolve(baseDir),scope,readConfig,readConfigText);
    return {ok:verifyNativeConfigHealth('opencode',kind,payloads).ok,usesRawSubstitutions:openCodeConfigExpansion(payloads)||[...captured.values()].some(raw=>raw!==undefined&&/\{(?:env|file):/.test(raw))};
  }catch{return {ok:false,usesRawSubstitutions:false};}
}

export function previewCapabilityWiring(id: string, harness: NativeHarness, homeDir = process.env.HOME ?? process.env.USERPROFILE ?? homedir(), home = dataHome(), scope: WiringScope = 'global', allowDeclarativeAgents = false): { harness: NativeHarness; scope: WiringScope; id: string; kind: CapabilityKind; name: string; support: string; target: string; destinations: { path: string; existed: boolean; bytes: number }[]; permissions: string[]; health: NativeConfigHealthReport; openCodeConfigUsesRawSubstitutions?:boolean } {
  let capability: CapabilityRecord;
  let packageRoot: string;
  let verifiedContents:ReadonlyMap<string,Buffer>|undefined;
  try { ({ capability, path: packageRoot, contents:verifiedContents } = readVerifiedCapability(id,home,harness==='opencode'||harness==='cursor',harness==='cursor')); }
  catch (error) {
    const skill = readRegistry(home,harness==='opencode'||harness==='cursor').skills.find(item => item.id === id);
    if (!skill) throw error;
    const verified = getSkill(id, home);
    capability = { ...skill, kind: 'skill' };
    packageRoot = verified.path;
  }
  assertNotReviewedRuleReference(capability);
  if ((capability.kind === 'agent' || capability.kind === 'subagent') && !allowDeclarativeAgents) throw new Error('Agent and subagent capabilities are disabled; delegation is not supported.');
  const support = capabilitySupport(capability.kind, harness, scope, allowDeclarativeAgents);
  const target = nativeCapabilityTarget(capability.kind, harness, homeDir, scope);
  if (!rootsForScope(scope)[harness][capability.kind] || support !== 'native' || !target) throw new Error(`${capability.kind} wiring is not implemented for ${harness} (${scope}); support is ${support}.`);
  if(capability.kind==='skill'&&harness==='gemini')assertGeminiSkillNamespace(geminiSkillNamespaceRoot(homeDir,scope),capability.name);
  const payloads = capabilityPayloads(capability, harness, resolve(homeDir), packageRoot, scope,undefined,false,verifiedContents);
  if(isOpenCodeNamed(capability.kind,harness))for(const payload of payloads)assertOpenCodeNamedDestination(capability.kind,homeDir,scope,target,payload.path,payload.content);
  const health = verifyNativeConfigHealth(harness, capability.kind, payloads);
  return {
    harness, scope, id, kind: capability.kind, name: capability.name, support, target,
    destinations: payloads.map(p => ({ path: p.path, existed: existsSync(resolve(target, p.path)), bytes: p.content.byteLength })),
    permissions: impliedPermissionsForKind(capability.kind,harness),
    // Expose only a boolean over exact rendered config bytes. Never resolve
    // or return substitution values, including credential references.
    ...(harness==='opencode'&&(capability.kind==='mcp'||capability.kind==='lsp')?{openCodeConfigUsesRawSubstitutions:openCodeConfigExpansion(payloads)}:{}),
    health
  };
}

type NativeMissingRepair = { path:string; sha256:string; transaction:string; receiptSha256:string; inventorySha256:string; authority:ResolvedNativeDriftAuthority; };
export function wireCapability(id: string, harness: NativeHarness, homeDir = process.env.HOME ?? process.env.USERPROFILE ?? homedir(), home = dataHome(), scope: WiringScope = 'global', allowDeclarativeAgents = false, writer?: NativeWriterToken, missingRepair?:NativeMissingRepair): { transaction: string; harness: NativeHarness; scope: WiringScope; id: string; target: string; support: string; health: NativeConfigHealthReport } {
  if(!writer&&isSharedInstructionWriter('rule',harness,scope)&&readRegistry(home,true).capabilities.some(item=>item.id===id&&item.kind==='rule')){
    // Reject reference-only, disabled, untrusted or stale permission records
    // before resolving any native destination or taking a lease that may
    // create parent directories. The inner operation repeats admission.
    const {capability}=inspectCapability(id,home,true);
    assertNotReviewedRuleReference(capability);
    if(scope!=='global'&&scope!=='project')throw new Error('Invalid shared instruction scope.');
    if(!harnessAdapterEnabled(harness))throw new Error('The '+harness+' adapter is disabled.');
    if(capability.kind!=='rule'||capability.runtimeTrust!=='trusted'||capability.trustHash!==capability.sha256||!capabilityActivationCurrent(capability,harness))throw new Error('Native activation requires exact-hash trust and current permission-contract activation approval.');
    if(capabilitySupport(capability.kind,harness,scope,allowDeclarativeAgents)!=='native')throw new Error('Native instruction scope is unsupported.');
    const target=nativeCapabilityTarget('rule',harness,homeDir,scope);
    if(!target)throw new Error('Native instruction target is unavailable.');
    const leaseTarget=managedRuleLeaseTarget(harness,homeDir,scope,target);
    return withNativeWriter(home,leaseTarget,'wire-shared-instruction-rule',lease=>wireCapability(id,harness,homeDir,home,scope,allowDeclarativeAgents,lease,missingRepair));
  }
  if (missingRepair) assertNativeRepairInventoryCurrent(missingRepair,home,id,harness,scope,homeDir);
  if (!writer && harness==='opencode' && readRegistry(home,true).capabilities.some(item=>item.id===id&&item.kind==='plugin')) {
    const target=openCodePluginLeaseTarget(homeDir,scope);
    return withNativeWriter(home,target,'wire-opencode-staged-plugin',lease=>wireCapability(id,harness,homeDir,home,scope,allowDeclarativeAgents,lease,missingRepair));
  }
  if (!writer && readRegistry(home,true).skills.some(skill => skill.id === id)) {
    const target = nativeCapabilityTarget('skill', harness, homeDir, scope);
    if (!target) throw new Error('Unsupported native skill target.');
    if(harness==='gemini'){
      const registry=readRegistry(home,true),verified=getSkill(id,home,registry);
      if(!harnessAdapterEnabled(harness)||!runtimeEligibility(registry,verified.skill).eligible||!skillPermissions(verified.skill,home).instructionLoading)throw new Error('Gemini native skill activation requires current runtime eligibility.');
      assertGeminiSkillNamespace(geminiSkillNamespaceRoot(homeDir,scope),verified.skill.name);
    }
    return withNativeWriter(home, target, 'wire-skill', lease => wireCapability(id,harness,homeDir,home,scope,allowDeclarativeAgents,lease,missingRepair));
  }
  if (!harnessAdapterEnabled(harness)) throw new Error(`The ${harness} adapter is disabled.`);
  let capability: CapabilityRecord;
  let packageRoot: string;
  let verifiedContents:ReadonlyMap<string,Buffer>|undefined;
  let skillResourcePaths: Set<string> | undefined;
  let skillPermissionsAtPublish: ReturnType<typeof skillPermissions> | undefined;
  try { ({ capability, path: packageRoot, contents:verifiedContents } = readVerifiedCapability(id,home,harness==='opencode'||harness==='cursor',harness==='cursor')); }
  catch (error) {
    const skill = readRegistry(home,harness==='opencode'||harness==='cursor').skills.find(item => item.id === id);
    if (!skill) throw error;
    const verified = getSkill(id, home);
    const permissions = skillPermissions(skill, home);
    if (!runtimeEligibility(readRegistry(home), skill).eligible || !permissions.instructionLoading) throw new Error('Native skill activation requires current runtime eligibility.');
    skillPermissionsAtPublish = permissions;
    skillResourcePaths = new Set(trustedSkillResourcePaths({ ...verified, skill, path: verified.path }, home));
    capability = { ...skill, kind: 'skill' };
    packageRoot = verified.path;
  }
  assertNotReviewedRuleReference(capability);
  if ((capability.kind === 'agent' || capability.kind === 'subagent') && !allowDeclarativeAgents) throw new Error('Agent and subagent capabilities are disabled; delegation is not supported.');
  if (capability.kind !== 'skill' && (capability.runtimeTrust !== 'trusted' || capability.trustHash !== capability.sha256 || !capabilityActivationCurrent(capability,harness))) throw new Error('Native activation requires exact-hash trust and current permission-contract activation approval.');
  const support = capabilitySupport(capability.kind, harness, scope, allowDeclarativeAgents);
  const target = nativeCapabilityTarget(capability.kind, harness, homeDir, scope);
  const relativeRoot = rootsForScope(scope)[harness][capability.kind];
  if (!relativeRoot || support !== 'native') throw new Error(`${capability.kind} wiring is not implemented for ${harness} (${scope}); support is ${support}.`);
  if (!target) throw new Error(`${capability.kind} wiring is not implemented for ${harness}.`);
  const openCodeStagedPlugin=capability.kind==='plugin'&&harness==='opencode';
  const openCodeNamed=isOpenCodeNamed(capability.kind,harness);
  const cursorRule=isCursorRule(capability.kind,harness);
  const leaseTarget=openCodeStagedPlugin?openCodePluginLeaseTarget(homeDir,scope):openCodeNamed?openCodeDefinitionAuthority(homeDir,scope):isSharedInstructionWriter(capability.kind,harness,scope)?managedRuleLeaseTarget(harness,homeDir,scope,target):target;
  if(openCodeNamed&&missingRepair&&!isDoctorRepairableSingleFile(capability.kind,harness))throw new Error('OpenCode standalone native definition requires explicit reviewed re-wiring; doctor repair is not yet qualified.');
  if((openCodeNamed||cursorRule)&&!writer){
    // Refuse malformed/disabled/untrusted/stale scope before acquiring any
    // lease that may prepare authority parents. Then repeat inside the lease.
    const preflight=capabilityPayloads(capability,harness,resolve(homeDir),packageRoot,scope,skillResourcePaths,Boolean(missingRepair),verifiedContents);
    if(openCodeNamed)for(const payload of preflight)assertOpenCodeNamedDestination(capability.kind,homeDir,scope,target,payload.path,payload.content,Boolean(missingRepair));
    if(!verifyNativeConfigHealth(harness,capability.kind,preflight).ok)throw new Error('Native configuration health check failed before apply.');
    return withNativeWriter(home,leaseTarget,cursorRule?'wire-cursor-project-rule':'wire-opencode-named-definition',lease=>wireCapability(id,harness,homeDir,home,scope,allowDeclarativeAgents,lease,missingRepair));
  }
  if (capability.kind === 'skill'||openCodeStagedPlugin||openCodeNamed||cursorRule||isSharedInstructionWriter(capability.kind,harness,scope)) assertNativeWriter(writer,home,leaseTarget);
  if(openCodeStagedPlugin) {
    assertGooseRuleDirectory(target,'OpenCode staged plugin');
    assertOpenCodeStagedPluginUnregistered({id,target,homeDir:resolve(homeDir),scope});
  }
  const authority = isPiRule(capability.kind,harness) ? piRuleAuthority(homeDir,scope) : isPiPrompt(capability.kind, harness) ? piPromptAuthority(homeDir, scope) : isGooseRule(capability.kind, harness) ? gooseRuleAuthority(homeDir, scope) : isNativeWorkflow(capability.kind,harness) ? workflowAuthority(harness,homeDir,scope) : isOpenCodeNamed(capability.kind,harness) ? openCodeDefinitionAuthority(homeDir,scope) : usesClaudeGlobalConfigDir(capability.kind,harness,scope) ? claudeGlobalConfigDirectory(homeDir) : usesGeminiGlobalHome(capability.kind,harness,scope) ? geminiGlobalHome(homeDir) : resolve(homeDir);
  if (target !== authority && !target.startsWith(`${authority}${sep}`)) throw new Error('Harness target escapes the target directory.');
  if (isPiPrompt(capability.kind, harness)) assertPiPromptDirectory(target);
  else if (isPiRule(capability.kind,harness)) { if(piRuleAuthority(homeDir,scope)!==target)throw new Error('Pi context rule target changed.'); piRuleDestination(homeDir,scope); }
  else if(isSharedProjectInstructions(capability.kind,harness,scope))assertGooseRuleDirectory(target,managedRuleLabel(harness));
  else if (isGooseRule(capability.kind, harness)) assertGooseRuleDirectory(target);
  else if (isNativeWorkflow(capability.kind,harness)||isOpenCodeNamed(capability.kind,harness)||cursorRule) assertGooseRuleDirectory(target,namedLabel(harness));
  else if(usesClaudeGlobalConfigDir(capability.kind,harness,scope))assertGooseRuleDirectory(target,'Claude native definition');
  else if(usesGeminiGlobalHome(capability.kind,harness,scope))assertGooseRuleDirectory(target,'Gemini CLI native definition');
  else assertNoSymlinkPath(authority, target);
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) throw new Error(`Refusing to replace a symlinked harness target: ${target}`);
  if (missingRepair && !isDoctorRepairableSingleFile(capability.kind,harness)) throw new Error('Doctor missing-only repair requires an explicitly repairable checked native definition.');
  if(capability.kind==='skill'&&harness==='gemini')assertGeminiSkillNamespace(geminiSkillNamespaceRoot(homeDir,scope),capability.name);
  const payloads = capabilityPayloads(capability, harness, resolve(homeDir), packageRoot, scope, skillResourcePaths,Boolean(missingRepair),verifiedContents);
  if(isOpenCodeNamed(capability.kind,harness))for(const payload of payloads)assertOpenCodeNamedDestination(capability.kind,homeDir,scope,target,payload.path,payload.content,Boolean(missingRepair));
  if (missingRepair && (payloads.length!==1 || resolve(target,payloads[0]!.path)!==missingRepair.path || createHash('sha256').update(payloads[0]!.content).digest('hex')!==missingRepair.sha256)) throw new Error('Native repair payload no longer matches the confirmed publication.');
  const health = verifyNativeConfigHealth(harness, capability.kind, payloads);
  if (!health.ok) {
    const failed = health.checks.filter(c => !c.passed).map(c => `${c.check}: ${c.detail}`).join('; ');
    throw new Error(`Native configuration health check failed before apply: ${failed}`);
  }
  const transaction = randomUUID();
  const backupDir = join(home, 'backups');
  ensureWindowsPrivateDirectory(backupDir);
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const snapshot: WiringSnapshot = { version: 1, id, kind: capability.kind, harness, scope, homeDir: resolve(homeDir), target, createdAt: new Date().toISOString(), files: [] };
  let confirmedNamedIdentity: NamedFileIdentity | undefined;
  const windowsWritten=new Map<string,WindowsPostAuthority>();
  const windowsPriorOwners=new Map<string,WindowsPostAuthority>();
  let publication: ManagedSkillPublication | undefined;
  let publicationPath: string | undefined;
  let previousManifest: string | undefined;
  let publicationAfterHash: string | undefined;
  let priorPublication: ManagedSkillPublication | undefined;
  let windowsPriorConfirmation:WindowsWireConfirmation|undefined;
  let windowsPrior:WindowsPriorSkillPublication|undefined;
  if (capability.kind === 'skill') {
    const skill = capability as typeof capability & { packageFormatVersion?: 1 | 2 };
    const permissions = skillPermissionsAtPublish ?? skillPermissions(skill as never, home);
    publicationPath = publicationManifestPath(id, harness, target, home);
    const canonicalPrevious = readPublicationManifest(publicationPath, id, harness, target, resolve(homeDir));
    const legacyRecords = (Object.keys(nativeRoots) as NativeHarness[]).map(owner => ({ owner, path: legacyPublicationManifestPath(id, owner, target, home) })).filter(item => item.path !== publicationPath && existsSync(item.path));
    if (legacyRecords.length > 1) throw new Error('Multiple legacy per-harness publication records share this native destination; inspect them before republishing.');
    const legacy = legacyRecords[0];
    const legacyPrevious = legacy ? readPublicationManifest(legacy.path, id, legacy.owner, target, resolve(homeDir)) : {};
    if (canonicalPrevious.value && legacyPrevious.value) throw new Error('Canonical and legacy publication records both claim this native destination; inspect them before republishing.');
    const previous = canonicalPrevious.value ? canonicalPrevious : legacyPrevious;
    if(process.platform==='win32'&&previous.value){
      if(!canonicalPrevious.value||!canonicalPrevious.raw||legacy)throw new Error('Legacy Windows managed publication replacement lacks exact owner confirmation.');
      windowsPrior=captureWindowsPriorSkill(publicationPath,canonicalPrevious.value,canonicalPrevious.raw);
      windowsPriorConfirmation=assertWindowsPriorSkillAux(publicationPath,windowsPrior,canonicalPrevious.value).confirmation;
    }
    priorPublication = previous.value;
    previousManifest = canonicalPrevious.raw;
    const historical=previous.value?assertHistoricalPublicationInventory(previous.value,getSkill(id,home)):undefined;
    const oldFiles = new Map((previous.value?.files ?? []).map(file => [file.path, file.sha256]));
    const desired = new Map(payloads.map(payload => [payload.path, createHash('sha256').update(payload.content).digest('hex')]));
    const skillRoot = join(target, capability.name);
    if (!previous.value && existsSync(skillRoot)) throw new Error('A legacy or foreign native skill directory already exists; refusing to overwrite it. Inspect or remove it explicitly before publishing.');
    for (const [path, oldHash] of oldFiles) {
      const destination = resolve(target, path);
      if (!destination.startsWith(`${resolve(skillRoot)}${sep}`)) throw new Error('Managed publication record contains a path outside its skill directory.');
      assertNoSymlinkPath(target, destination);
      assertWindowsSkillPriorFile(destination,path,windowsPriorConfirmation);
      if(harness==='gemini'||process.platform==='win32'){
        const current=readGeminiManagedSkillFile(destination);
        if(current&&(createHash('sha256').update(current.contents).digest('hex')!==oldHash||historical?.get(path)?.mode!==undefined&&historical.get(path)?.mode!==current.mode))throw new Error('Gemini managed skill historical bytes or mode changed.');
      }else if (existsSync(destination)) {
        if (lstatSync(destination).isSymbolicLink() || !statSync(destination).isFile() || createHash('sha256').update(readFileSync(destination)).digest('hex') !== oldHash) throw new Error(`Managed native file was modified; refusing to overwrite or remove it: ${path}`);
      }
    }
    for (const payload of payloads) {
      const destination = resolve(target, payload.path);
      if (!destination.startsWith(`${resolve(skillRoot)}${sep}`)) throw new Error('Capability file path escapes the skill target.');
      assertNoSymlinkPath(target, destination);
      const oldHash = oldFiles.get(payload.path);
      if(harness==='gemini'||process.platform==='win32'){
        assertWindowsSkillPriorFile(destination,payload.path,windowsPriorConfirmation);
        if(publicationRecordPresent(destination)&&!oldHash)throw new Error('Gemini native skill file is not manager-owned; refusing to read or overwrite it.');
        const current=readGeminiManagedSkillFile(destination);
        if(current&&(createHash('sha256').update(current.contents).digest('hex')!==oldHash||historical?.get(payload.path)?.mode!==undefined&&historical.get(payload.path)?.mode!==current.mode))throw new Error('Gemini managed skill historical bytes or mode changed.');
        const afterMode=process.platform==='win32'?{}:{afterMode:payload.mode?0o700:0o600};
        snapshot.files.push(current?{path:payload.path,existed:true,content:current.contents.toString('base64'),mode:current.nativeMode,...windowsAclReceipt(destination),afterSha256:desired.get(payload.path)!,...afterMode}:{path:payload.path,existed:false,afterSha256:desired.get(payload.path)!,...afterMode});
        continue;
      }
      if (existsSync(destination) && !oldHash) throw new Error(`Native skill file is not manager-owned; refusing to overwrite it: ${payload.path}`);
      if (existsSync(destination)) snapshot.files.push({ path: payload.path, existed: true, content: readFileSync(destination).toString('base64'), mode: statSync(destination).mode & 0o777, afterSha256: desired.get(payload.path)! });
      else snapshot.files.push({ path: payload.path, existed: false, afterSha256: desired.get(payload.path)! });
    }
    for (const [path, oldHash] of oldFiles) if (!desired.has(path)) {
      const destination = resolve(target, path);
      if(harness==='gemini'||process.platform==='win32'){
        assertWindowsSkillPriorFile(destination,path,windowsPriorConfirmation);
        const current=readGeminiManagedSkillFile(destination);
        if(current&&(createHash('sha256').update(current.contents).digest('hex')!==oldHash||historical?.get(path)?.mode!==undefined&&historical.get(path)?.mode!==current.mode))throw new Error('Gemini managed skill historical bytes or mode changed.');
        snapshot.files.push(current?{path,existed:true,content:current.contents.toString('base64'),mode:current.nativeMode,...windowsAclReceipt(destination),afterSha256:oldHash,afterExists:false}:{path,existed:false,afterSha256:oldHash,afterExists:false});continue;
      }
      if (existsSync(destination)) snapshot.files.push({ path, existed: true, content: readFileSync(destination).toString('base64'), mode: statSync(destination).mode & 0o777, afterSha256: oldHash, afterExists: false });
      else snapshot.files.push({ path, existed: false, afterSha256: oldHash, afterExists: false });
    }
    publication = { version: 2, id, contentHash: capability.sha256, homeDir: resolve(homeDir), target, transaction, permissions: { supportingResources: permissions.supportingResources, executableResources: permissions.executableResources }, files: [...desired].map(([path, sha256]) => ({ path, sha256 })) };
    const raw = `${JSON.stringify(publication, null, 2)}\n`;
    publicationAfterHash = createHash('sha256').update(raw).digest('hex');
    snapshot.publicationManifest = { path: publicationPath, ...(previousManifest === undefined ? {} : { previous: previousManifest, previousSha256: createHash('sha256').update(previousManifest).digest('hex') }), afterSha256: publicationAfterHash, ...(windowsPrior?{windowsPrior}:{}), ...(legacy ? { legacyPath: legacy.path, ...(legacyPrevious.raw ? { legacyPrevious: legacyPrevious.raw, legacyPreviousSha256: createHash('sha256').update(legacyPrevious.raw).digest('hex') } : {}) } : {}) };
  } else for (const payload of payloads) {
    const destination = resolve(target, payload.path);
    if (!destination.startsWith(`${target}${sep}`)) throw new Error('Capability file path escapes the harness target.');
    assertNoSymlinkPath(target, destination);
    if (isCheckedManagedRule(capability.kind,harness,scope)) {
      const label = managedRuleLabel(harness);
      if(isSharedProjectInstructions(capability.kind,harness,scope)&&(target!==resolve(homeDir)||payload.path!=='AGENTS.md'))throw new Error('Shared project instruction target changed while preparing the checked merge.');
      if(isPiRule(capability.kind,harness)&&(piRuleAuthority(homeDir,scope)!==target||piRuleDestination(homeDir,scope)!==payload.path))throw new Error('Pi context rule target changed while preparing the checked merge.');
      if (harness === 'opencode' && openCodeRuleDestination(resolve(homeDir), scope) !== payload.path) throw new Error('OpenCode rule target changed while preparing the checked merge.');
      const existing = readNativeDefinitionForMerge(destination,label,Boolean(missingRepair),owner=>{windowsPriorOwners.set(destination,owner);});
      const current = existing ? new TextDecoder('utf-8', { fatal: true }).decode(existing) : '';
      const ruleFile = capability.sources.some(source => source.harness === 'pinned GitHub rule') ? capability.files.find(file => file.path === capability.name + '.instructions.md') : capability.files[0];
      if (!ruleFile) throw new Error('Managed rule source identity is unavailable.');
      const originalRule = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(join(packageRoot, ruleFile.path)));
      if (existing && !Buffer.from(current,'utf8').equals(existing) || !Buffer.from(mergeCheckedManagedRule(current,capability.name,originalRule,harness,scope),'utf8').equals(payload.content)) throw new Error(label + ' changed while preparing the checked merge; no write performed.');
      const owner=windowsPriorOwners.get(destination);
      const acl=existing===undefined?{}:windowsAclReceipt(destination);
      if(existing!==undefined&&process.platform==='win32'){
        if(!owner||typeof acl.windowsAcl!=='string'||owner.aclSha256!==shaBytes(acl.windowsAcl))throw new Error(label+' checked owner/DACL changed before backup.');
        requireWindowsPost(destination,owner);
      }
      snapshot.files.push(existing === undefined
        ? { path: payload.path, existed: false, afterSha256: createHash('sha256').update(payload.content).digest('hex') }
        : { path: payload.path, existed: true, content: existing.toString('base64'), mode: owner?Number(BigInt(owner.identity.mode)&0o777n):statSync(destination).mode & 0o777, ...acl,afterSha256: createHash('sha256').update(payload.content).digest('hex') });
      continue;
    }
    if (isNamedExclusive(capability.kind, harness)) {
      const label = namedLabel(harness);
      if (missingRepair||cursorRule) assertNativeDestinationAbsent(destination,label);
      else if(isOpenCodeNamed(capability.kind,harness))assertOpenCodeNamedDestination(capability.kind,homeDir,scope,target,payload.path,payload.content);
      else if (harness === 'pi') assertPiPromptDestination(destination, payload.content, scope === 'project' ? join(piPromptAuthority(homedir(), 'global'), 'prompts') : undefined);
      else assertAntigravityRulePath(destination, payload.content, label, harness === 'antigravity' ? 24000 : MAX_CAPABILITY_FILE_BYTES);
      const existing = readNativeDefinitionForMerge(destination,label,Boolean(missingRepair)||cursorRule);
      if (existing && !existing.equals(payload.content)) throw new Error(label + ' changed before checked publication.');
      if (existing){confirmedNamedIdentity = checkedNamedIdentity(destination,createHash('sha256').update(payload.content).digest('hex'));
        if(process.platform==='win32'){const owner=windowsPrivateRecord(destination,MAX_CAPABILITY_FILE_BYTES).authority;if(JSON.stringify(owner.identity)!==JSON.stringify(confirmedNamedIdentity)||owner.sha256!==shaBytes(payload.content))throw new Error('Existing named definition owner changed before publication.');windowsWritten.set(destination,owner);}
      }
      snapshot.files.push(existing === undefined
        ? { path: payload.path, existed: false, afterSha256: createHash('sha256').update(payload.content).digest('hex') }
        : { path: payload.path, existed: true, content: existing.toString('base64'), mode: statSync(destination).mode & 0o777, ...windowsAclReceipt(destination),afterSha256: createHash('sha256').update(payload.content).digest('hex') });
      continue;
    }
    if (existsSync(destination)) {
      if (lstatSync(destination).isSymbolicLink() || !statSync(destination).isFile()) throw new Error(`Refusing to overwrite non-file harness target: ${destination}`);
      const checked=process.platform==='win32'?windowsPrivateRecord(destination,MAX_CAPABILITY_FILE_BYTES):undefined;
      const bytes=checked?.bytes??readFileSync(destination);
      const acl=windowsAclReceipt(destination);
      if(checked){
        if(typeof acl.windowsAcl!=='string'||checked.authority.aclSha256!==shaBytes(acl.windowsAcl))throw new Error('Native Windows prior owner/DACL changed before snapshot.');
        windowsPriorOwners.set(destination,checked.authority);
      }
      snapshot.files.push({ path: payload.path, existed: true, content: bytes.toString('base64'), mode: checked?Number(BigInt(checked.authority.identity.mode)&0o777n):statSync(destination).mode & 0o777,...acl, afterSha256: createHash('sha256').update(payload.content).digest('hex') });
    } else snapshot.files.push({ path: payload.path, existed: false, afterSha256: createHash('sha256').update(payload.content).digest('hex') });
  }
  if (missingRepair) assertNativeRepairInventoryCurrent(missingRepair,home,id,harness,scope,homeDir);
  if(usesGeminiGlobalHome(capability.kind,harness,scope)&&nativeCapabilityTarget(capability.kind,harness,homeDir,scope)!==target)throw new Error('Gemini CLI global home changed before native publication.');
  const backup = join(backupDir, `capability-wire-${transaction}.json`);
  writePrivateNewFile(backup,JSON.stringify(snapshot,null,2)+'\n');
  if (capability.kind === 'skill'||openCodeStagedPlugin||openCodeNamed||cursorRule||isSharedInstructionWriter(capability.kind,harness,scope)) {
    assertNativeWriter(writer,home,leaseTarget);
    if(isSharedProjectInstructions(capability.kind,harness,scope)&&(target!==resolve(homeDir)||snapshot.files[0]?.path!=='AGENTS.md'))throw new Error('Shared project instruction target changed before publication.');
    if(isSharedInstructionWriter(capability.kind,harness,scope)){
      if(managedRuleLeaseTarget(harness,homeDir,scope,target)!==leaseTarget||managedRuleRelativePath(harness,homeDir,scope)!==snapshot.files[0]?.path)throw new Error('Managed instruction destination changed before publication.');
      const fresh=inspectCapability(id,home,true).capability;
      assertNotReviewedRuleReference(fresh);
      if(!harnessAdapterEnabled(harness)||fresh.kind!=='rule'||fresh.sha256!==capability.sha256||fresh.runtimeTrust!=='trusted'||fresh.trustHash!==fresh.sha256||!capabilityActivationCurrent(fresh,harness))throw new Error('Shared instruction approval changed before publication.');
    }
    if(isPiRule(capability.kind,harness)&&(piRuleAuthority(homeDir,scope)!==target||piRuleDestination(homeDir,scope)!==snapshot.files[0]?.path))throw new Error('Pi context rule target changed before publication.');
    if(openCodeNamed||cursorRule){
      const current=readVerifiedCapability(id,home,true,cursorRule);
      if(!harnessAdapterEnabled(harness)||current.path!==packageRoot||current.capability.sha256!==capability.sha256||current.capability.kind!==capability.kind||current.capability.runtimeTrust!=='trusted'||current.capability.trustHash!==capability.sha256||!capabilityActivationCurrent(current.capability,harness)||nativeCapabilityTarget(current.capability.kind,harness,homeDir,scope)!==target)throw new Error(cursorRule?'Cursor project rule approval or target changed before publication.':'OpenCode checked definition approval or target changed before publication.');
      if(cursorRule){
        if(scope!=='project'||payloads.length!==1)throw new Error('Invalid Cursor rule scope or payload.');
        assertNotReviewedRuleReference(current.capability);
        const fresh=capabilityPayloads(current.capability,harness,resolve(homeDir),current.path,scope,undefined,false,current.contents);
        if(fresh.length!==1||fresh[0]?.path!==payloads[0]!.path||!fresh[0]!.content.equals(payloads[0]!.content))throw new Error('Cursor rule verified payload changed before native publication.');
        assertNativeDestinationAbsent(join(target,payloads[0]!.path),'Cursor project rule');
      }
      else for(const payload of payloads)assertOpenCodeNamedDestination(capability.kind,homeDir,scope,target,payload.path,payload.content,Boolean(missingRepair));
    }
    if(openCodeStagedPlugin) assertOpenCodeStagedPluginUnregistered({id,target,homeDir:resolve(homeDir),scope});
    if(capability.kind==='skill'&&harness==='gemini'){
      const registry=readRegistry(home,true),verified=getSkill(id,home,registry);
      const current=skillPermissions(verified.skill,home,registry.trustPolicy??{version:1,skills:{}});
      if(!harnessAdapterEnabled(harness)||verified.path!==packageRoot||verified.skill.sha256!==capability.sha256||!runtimeEligibility(registry,verified.skill).eligible||!current.instructionLoading||!skillPermissionsAtPublish||current.supportingResources!==skillPermissionsAtPublish.supportingResources||current.executableResources!==skillPermissionsAtPublish.executableResources)throw new Error('Gemini native skill approval changed before publication.');
      const currentPaths=new Set(skillResourcePathsForPermissions(verified,current));
      const fresh=capabilityPayloads({...verified.skill,kind:'skill'},harness,resolve(homeDir),verified.path,scope,currentPaths);
      if(fresh.length!==payloads.length||fresh.some((item,index)=>item.path!==payloads[index]?.path||item.mode!==payloads[index]?.mode||!item.content.equals(payloads[index]!.content)))throw new Error('Gemini native skill permitted payload changed before publication.');
      assertGeminiSkillNamespace(geminiSkillNamespaceRoot(homeDir,scope),capability.name);
    }
    markNativeWriterMutation(writer);
  }
  const checkedSingleFile = isCheckedSingleFile(capability.kind,harness,scope);
  try {
    for (const payload of payloads) {
      const destination = join(target, payload.path);
      const capture=process.platform==='win32'?(owner:WindowsPostAuthority)=>windowsWritten.set(destination,owner):undefined;
      if (isPiPrompt(capability.kind, harness)) {
        assertPiPromptDirectory(dirname(destination));
        const prior = snapshot.files.find(file => file.path === payload.path)!;
        if (prior.existed) {
          assertPiPromptDestination(destination, payload.content);
          if (!existsSync(destination)) throw new Error('Existing Pi prompt disappeared before publication.');
        } else {
          mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
          assertPiPromptDirectory(dirname(destination));
          confirmedNamedIdentity = writeGooseHints(destination, undefined, payload.content, 0o600, 'Pi prompt', true,Boolean(missingRepair),undefined,capture);
        }
        if (!missingRepair) assertPiPromptDestination(destination, payload.content);
        if (!existsSync(destination)) throw new Error('Pi prompt publication could not be verified.');
      } else if ((harness === 'antigravity' && capability.kind === 'rule') || isGeminiNamed(capability.kind, harness) || isNativeWorkflow(capability.kind,harness) || isOpenCodeNamed(capability.kind,harness)||cursorRule) {
        const label = namedLabel(harness);
        if(cursorRule)assertNativeWriter(writer,home,leaseTarget);
        const limit = harness === 'antigravity' ? 24000 : MAX_CAPABILITY_FILE_BYTES;
        if (isOpenCodeNamed(capability.kind,harness)){assertNativeWriter(writer,home,leaseTarget);assertOpenCodeNamedDestination(capability.kind,homeDir,scope,target,payload.path,payload.content,Boolean(missingRepair));}
        if (isNativeWorkflow(capability.kind,harness) && nativeCapabilityTarget(capability.kind,harness,homeDir,scope) !== target) throw new Error(label + ' target changed before publication.');
        if (missingRepair||cursorRule) assertNativeDestinationAbsent(destination,label); else assertAntigravityRulePath(destination, payload.content, label, limit);
        const prior = snapshot.files.find(file => file.path === payload.path)!;
        if (prior.existed) {
          if (!existsSync(destination)) throw new Error('Existing ' + label + ' disappeared before publication.');
        } else {
          mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
          if (missingRepair||cursorRule) assertNativeDestinationAbsent(destination,label); else assertAntigravityRulePath(destination, payload.content, label, limit);
          confirmedNamedIdentity = writeGooseHints(destination, undefined, payload.content, 0o600, label, true,Boolean(missingRepair),undefined,capture);
        }
        if (!missingRepair) assertAntigravityRulePath(destination, payload.content, label, limit);
        if (!existsSync(destination)) throw new Error(label + ' publication could not be verified.');
      } else if (isCheckedManagedRule(capability.kind,harness,scope)) {
        const label = managedRuleLabel(harness);
        if(isSharedProjectInstructions(capability.kind,harness,scope)&&(target!==resolve(homeDir)||payload.path!=='AGENTS.md'))throw new Error('Shared project instruction target changed before publication.');
        if(harness==='pi'&&(piRuleAuthority(homeDir,scope)!==target||piRuleDestination(homeDir,scope)!==payload.path))throw new Error('Pi context rule target changed before publication.');
        if (harness === 'codex' && codexRuleDestination(homeDir, scope) !== payload.path) throw new Error('Codex rule target changed before publication.');
        if (harness === 'opencode' && openCodeRuleDestination(resolve(homeDir), scope) !== payload.path) throw new Error('OpenCode rule target changed before publication.');
        const prior = snapshot.files.find(file => file.path === payload.path)!;
        const expected=prior.existed?Buffer.from(prior.content??'','base64'):undefined;
        if(expected!==undefined&&expected.equals(payload.content)){
          // Reapplying the same managed bytes is not a replacement. In
          // particular a Windows atomic rename would change the physical ID
          // and retire an earlier still-valid rollback despite no owner edit.
          verifyGooseHints(destination,expected,label);
          requireWindowsAclReceipt(destination,prior.windowsAcl);
          if((statSync(destination).mode&0o777)!==prior.mode)throw new Error(label+' mode changed before idempotent publication.');
          if(process.platform==='win32'){
            const owner=windowsPriorOwners.get(destination);
            if(!owner)throw new Error(label+' checked physical owner receipt missing before idempotent publication.');
            // Preserve the normal checked-write parent ACL gate without creating or
            // rewriting anything. This receipt must bind the original checked owner.
            windowsPrivateAcl(dirname(destination),'directory',true);
            requireWindowsPost(destination,owner);
            const current=windowsPrivateRecord(destination,MAX_CAPABILITY_FILE_BYTES);
            if(current.authority.identity.dev!==owner.identity.dev||current.authority.identity.ino!==owner.identity.ino||current.authority.identity.birthtimeNs!==owner.identity.birthtimeNs||!current.bytes.equals(expected)||typeof prior.windowsAcl!=='string'||current.authority.aclSha256!==shaBytes(prior.windowsAcl)||Number(BigInt(current.authority.identity.mode)&0o777n)!==prior.mode)throw new Error(label+' physical owner changed before idempotent publication.');
            capture?.(current.authority);
          }
        }else{
          const identity=writeGooseHints(destination,expected,payload.content,prior.mode??0o600,label,false,Boolean(missingRepair),prior.windowsAcl,capture);
          if(missingRepair)confirmedNamedIdentity=identity;
        }
      } else if(capability.kind==='skill'&&(harness==='gemini'||process.platform==='win32')){
        assertNativeWriter(writer,home,leaseTarget);
        const prior=snapshot.files.find(file=>file.path===payload.path)!;
        const expected=prior.existed?Buffer.from(prior.content??'','base64'):undefined;
        assertWindowsSkillPriorFile(destination,payload.path,windowsPriorConfirmation);
        assertGeminiManagedSkillBytes(destination,expected,prior.mode);
        writeGooseHints(destination,expected,payload.content,payload.mode?0o700:0o600,'Gemini managed skill',false,false,prior.windowsAcl,capture);
      } else if(process.platform==='win32'){
        const prior=snapshot.files.find(file=>file.path===payload.path)!;
        const expected=prior.existed?Buffer.from(prior.content??'','base64'):undefined;
        const priorOwner=windowsPriorOwners.get(destination);
        if(expected?.equals(payload.content)){
          if(!priorOwner)throw new Error('Native Windows idempotent publication owner receipt is missing.');
          windowsPrivateAcl(dirname(destination),'directory',true);
          requireWindowsPost(destination,priorOwner);
          const current=windowsPrivateRecord(destination,MAX_CAPABILITY_FILE_BYTES);
          if(!current.bytes.equals(expected)||typeof prior.windowsAcl!=='string'||current.authority.aclSha256!==shaBytes(prior.windowsAcl)||Number(BigInt(current.authority.identity.mode)&0o777n)!==prior.mode)throw new Error('Native Windows idempotent publication owner, bytes, DACL, or mode changed.');
          capture?.(current.authority);
        }else writeGooseHints(destination,expected,payload.content,prior.mode??0o600,'Native Windows definition',false,false,prior.windowsAcl,capture,expected===undefined?undefined:priorOwner);
      } else {
        mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
        writeFileSync(destination, payload.content, { mode: payload.mode ? 0o700 : 0o600 });
      }
    }
    const postWritePayloads = payloads.map(p => {
      const destination = join(target, p.path);
      if (checkedSingleFile) {
        const bytes = missingRepair ? (confirmedNamedIdentity ? readBoundedCapabilityFile(destination,true,MAX_CAPABILITY_FILE_BYTES,confirmedNamedIdentity).contents : undefined) : readGooseHints(destination, 'Native managed definition');
        if (!bytes) throw new Error('Native definition disappeared before readback.');
        return { path: p.path, content: bytes };
      }
      if(capability.kind==='skill'&&(harness==='gemini'||process.platform==='win32')){
        const actual=readGeminiManagedSkillFile(destination);
        const afterMode=snapshot.files.find(file=>file.path===p.path)?.afterMode;
        if(!actual||afterMode!==undefined&&actual.nativeMode!==afterMode)throw new Error('Gemini managed skill file or mode changed before readback.');
        return {path:p.path,content:actual.contents};
      }
      return { path: p.path, content: process.platform==='win32'?windowsPrivateRecord(destination,MAX_CAPABILITY_FILE_BYTES).bytes:readFileSync(destination) };
    });
    if (isPiPrompt(capability.kind, harness) && postWritePayloads.some((written, index) => !written.content.equals(payloads[index]!.content))) throw new Error('Pi prompt publication changed before readback.');
    if (harness === 'antigravity' && capability.kind === 'rule' && postWritePayloads.some((written,index)=>!written.content.equals(payloads[index]!.content))) throw new Error('Antigravity rule publication changed before readback.');
    if(isPiRule(capability.kind,harness)&&(piRuleAuthority(homeDir,scope)!==target||piRuleDestination(homeDir,scope)!==snapshot.files[0]?.path))throw new Error('Pi context rule target changed before readback.');
    if (checkedSingleFile && postWritePayloads.some((written,index)=>!written.content.equals(payloads[index]!.content))) throw new Error('Native definition changed before readback.');
    const postHealth = verifyNativeConfigHealth(harness, capability.kind, postWritePayloads);
    if (!postHealth.ok) throw new Error('Post-write native configuration health verification failed.');
    if(capability.kind==='skill'&&harness==='gemini'){assertNativeWriter(writer,home,leaseTarget);assertGeminiSkillNamespace(geminiSkillNamespaceRoot(homeDir,scope),capability.name);if(postWritePayloads.some((written,index)=>!written.content.equals(payloads[index]!.content)))throw new Error('Gemini native skill publication changed before readback.');}
    if (publication) {
      const desired = new Set(publication.files.map(file => file.path));
      for (const prior of priorPublication?.files ?? []) if (!desired.has(prior.path)) {
        const stale = resolve(target, prior.path);
        if(harness==='gemini'||process.platform==='win32'){
          assertWindowsSkillPriorFile(stale,prior.path,windowsPriorConfirmation);
          const priorFile=snapshot.files.find(file=>file.path===prior.path)!;
          const expected=priorFile.existed?Buffer.from(priorFile.content??'','base64'):undefined;
          assertGeminiManagedSkillBytes(stale,expected,priorFile.mode);
          if(expected!==undefined){requireWindowsAclReceipt(stale,priorFile.windowsAcl);unlinkSync(stale);}
        }else if (existsSync(stale)) rmSync(stale);
        let parent = dirname(stale);
        while (parent.startsWith(`${resolve(join(target, capability.name))}${sep}`)) { try { rmdirSync(parent); } catch { break; } parent = dirname(parent); }
      }
      if(windowsPrior&&priorPublication)assertWindowsPriorSkillAux(publicationPath!,windowsPrior,priorPublication);
      writePublicationManifest(publicationPath!, publication,windowsPrior,previousManifest,process.platform==='win32'?owner=>{windowsWritten.set(publicationPath!,owner);}:undefined);
      if (publicationAfterHash !== shaBytes(process.platform==='win32'?windowsPrivateRecord(publicationPath!,128*1024).bytes:readFileSync(publicationPath!))) throw new Error('Managed publication record failed its write check.');
      if (snapshot.publicationManifest?.legacyPath) rmSync(snapshot.publicationManifest.legacyPath, { force: true });
    }
    {
      if(openCodeNamed||cursorRule)assertNativeWriter(writer,home,leaseTarget);
      if(process.platform==='win32')writeWindowsConfirmation(backup,snapshot,windowsWritten);
      else {
      const snapshotSha256 = createHash('sha256').update(readFileSync(backup)).digest('hex');
      let confirmed = snapshotSha256;
      if (isNamedExclusive(capability.kind,harness)) {
        const file = snapshot.files[0];
        if (!confirmedNamedIdentity || snapshot.files.length !== 1 || !file) throw new Error('Named native definition has no verified physical identity.');
        assertNamedIdentity(join(target,file.path),file.afterSha256,confirmedNamedIdentity);
        confirmed = JSON.stringify({ version: 2, snapshotSha256, identity: confirmedNamedIdentity });
      }
      const fd = openSync(backup + '.confirmed', 'wx', 0o600);
      try { verifyWindowsPrivateFile(backup+'.confirmed');writeFileSync(fd, confirmed); fsyncSync(fd); } finally { closeSync(fd); }
      }
    }
  } catch (error) {
    // A checked single-file publication may refuse because a different owner
    // won an exclusive create or a checked merge changed concurrently.
    // Generic rollback cannot establish our mutation, so preserve the winner
    // and the private backup rather than implicitly changing either.
    if (checkedSingleFile||process.platform==='win32') {
      throw new Error('Native checked publication did not complete; verify the destination before any recovery. Transaction: ' + transaction, { cause: error });
    }
    restoreWiring(transaction, home, resolve(homeDir), writer);
    throw error;
  }
  return { transaction, harness, scope, id, target, support, health };
}

export function loadTrustedCapability(id: string, home = dataHome(), allowDeclarativeAgents = false): { id: string; kind: CapabilityKind; name: string; description: string; sha256: string; files: { path: string; content: string; size: number }[] } {
  const { capability, contents } = readVerifiedCapability(id, home);
  assertNotReviewedRuleReference(capability);
  if ((capability.kind === 'agent' || capability.kind === 'subagent') && !allowDeclarativeAgents) throw new Error('Agent and subagent capabilities are disabled; delegation is not supported.');
  if (capability.runtimeTrust !== 'trusted' || capability.trustHash !== capability.sha256) {
    throw new Error(`Capability is not runtime-trusted for exact hash: ${id}`);
  }
  const files = capability.files.map(file => {
    const raw = contents.get(file.path)!.toString('utf8');
    return { path: file.path, content: redactSecretsInText(raw), size: file.size };
  });
  return { id: capability.id, kind: capability.kind, name: capability.name, description: capability.description, sha256: capability.sha256, files };
}

export function resolveTrustedCapabilities(query: string, options: { kind?: CapabilityKind; limit?: number; allowDeclarativeAgents?: boolean; home?: string } = {}): { id: string; kind: CapabilityKind; name: string; description: string; sha256: string; score: number }[] {
  const home = options.home ?? dataHome();
  const terms = [...new Set((query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(w => w.length > 1))];
  const registry = readRegistry(home);
  const scored = registry.capabilities
    .filter(item => !isReviewedRuleReference(item) && item.packageFormatVersion===2 && item.runtimeTrust === 'trusted' && item.trustHash === item.sha256 && (options.allowDeclarativeAgents || (item.kind !== 'agent' && item.kind !== 'subagent')) && (!options.kind || item.kind === options.kind))
    .map(item => {
      const hayName = item.name.toLowerCase();
      const hayDesc = item.description.toLowerCase();
      let score = 0;
      for (const t of terms) {
        if (hayName === t) score += 20;
        else if (hayName.includes(t)) score += 10;
        if (hayDesc.includes(t)) score += 6;
        if (item.kind.toLowerCase().includes(t)) score += 4;
      }
      return { id: item.id, kind: item.kind, name: item.name, description: item.description, sha256: item.sha256, score };
    })
    .filter(item => !terms.length || item.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const valid:typeof scored=[];
  const limit=Math.max(1,Math.min(20,options.limit??10));
  // Only current exact verified packages are eligible; avoid an unbounded
  // disk scan over a large third-party resource catalogue.
  for(const item of scored.slice(0,Math.min(200,limit*10))){
    try{readVerifiedCapability(item.id,home);valid.push(item);}catch{/* no trust for changed packages */}
    if(valid.length>=limit)break;
  }
  return valid;
}

export function nativeSkillLinked(id: string, harness: NativeHarness, homeDir = process.env.HOME ?? process.env.USERPROFILE ?? homedir(), home = dataHome(), scope: WiringScope = 'global'): boolean {
  const registry = readRegistry(home);
  const skill = registry.skills.find(item => item.id === id);
  const target = nativeCapabilityTarget('skill', harness, homeDir, scope);
  if (!skill || !target || !runtimeEligibility(registry, skill).eligible || !skillPermissions(skill, home, registry.trustPolicy ?? { version: 1, skills: {} }).instructionLoading) return false;
  try {
    const manifest = readPublicationManifest(publicationManifestPath(id, harness, target, home), id, harness, target, resolve(homeDir)).value
      ?? readPublicationManifest(legacyPublicationManifestPath(id, harness, target, home), id, harness, target, resolve(homeDir)).value;
    if (!manifest || manifest.contentHash !== skill.sha256) return false;
    if(process.platform==='win32'){
      const path=publicationManifestPath(id,harness,target,home),raw=windowsPrivateRecord(path,128*1024).bytes.toString('utf8');
      const confirmation=windowsManifestConfirmation(path,manifest,raw);
      assertHistoricalPublicationInventory(manifest,getSkill(id,home));
      for(const file of manifest.files){const row=confirmation.files.find(candidate=>candidate.path===file.path);if(!row||!('authority' in row))return false;requireWindowsPost(resolve(target,file.path),row.authority);}
    }
    if(harness==='gemini')assertGeminiSkillNamespace(geminiSkillNamespaceRoot(homeDir,scope),skill.name);
    const trusted = getSkill(id, home);
    const verified = trusted.skill;
    const allowed = new Set(trustedSkillResourcePaths(trusted, home));
    const expected = verified.files.filter(file => file.path === 'SKILL.md' || allowed.has(file.path));
    if(harness==='gemini'&&verified.packageFormatVersion!==2)return false;
    const actual = packageFiles(join(target, verified.name), verified.packageFormatVersion,harness==='gemini');
    if(JSON.stringify(actual.files)!==JSON.stringify(expected))return false;
    if(harness==='gemini'){
      // An older/shared publication receipt proves bytes, not pinned native
      // name interpretation. Qualify the exact owned installed manifest, too.
      const manifest=actual.contents.get('SKILL.md');
      if(!manifest||actual.files.find(file=>file.path==='SKILL.md')?.mode!==0)return false;
      assertGeminiSkillManifestName(manifest,verified.name);
    }
    return true;
  } catch { return false; }
}

export function knownNativeSkillPublications(id: string, homeDir = process.env.HOME ?? process.env.USERPROFILE ?? homedir(), home = dataHome(), scope: WiringScope = 'global'): NativeHarness[] {
  const skill = readRegistry(home).skills.find(item => item.id === id);
  if (!skill) return [];
  return (['codex', 'claude', 'gemini', 'opencode', 'antigravity', 'pi', 'cursor', 'goose', 'freebuff'] as NativeHarness[]).filter(harness => {
    const target = nativeCapabilityTarget('skill', harness, homeDir, scope);
    if (!target) return false;
    try {
      const manifestPath = publicationManifestPath(id, harness, target, home);
      if (readPublicationManifest(manifestPath, id, harness, target, resolve(homeDir)).value) return true;
      const legacyPath = legacyPublicationManifestPath(id, harness, target, home);
      if (readPublicationManifest(legacyPath, id, harness, target, resolve(homeDir)).value) return true;
      return false;
    } catch { return false; }
  });
}

export function managedNativeSkillPublications(harness: NativeHarness, homeDir = process.env.HOME ?? process.env.USERPROFILE ?? homedir(), home = dataHome(), scope: WiringScope = 'global'): string[] {
  const target = nativeCapabilityTarget('skill', harness, homeDir, scope);
  if (!target) return [];
  const registry = readRegistry(home);
  return registry.skills.filter(skill => {
    const canonical = readPublicationManifest(publicationManifestPath(skill.id, harness, target, home), skill.id, harness, target, resolve(homeDir)).value;
    const legacy = (Object.keys(nativeRoots) as NativeHarness[]).map(owner => ({ owner, path: legacyPublicationManifestPath(skill.id, owner, target, home) })).filter(row => publicationRecordPresent(row.path));
    if (legacy.length > 1 || canonical && legacy.length) throw new Error('Multiple managed publication records claim this native destination.');
    const publication = canonical ?? (legacy[0] && readPublicationManifest(legacy[0].path, skill.id, legacy[0].owner, target, resolve(homeDir)).value);
    if (!publication) return false;
    assertHistoricalPublicationInventory(publication, getSkill(skill.id, home));
    return true;
  }).map(skill => skill.id);
}

export function unpublishNativeSkill(id: string, harness: NativeHarness, homeDir = process.env.HOME ?? process.env.USERPROFILE ?? homedir(), home = dataHome(), scope: WiringScope = 'global', dryRun = false, writer?: NativeWriterToken): number {
  const target = nativeCapabilityTarget('skill', harness, homeDir, scope);
  if (!target) throw new Error(`Skill publication is not implemented for ${harness}.`);
  if (!dryRun && !writer) return withNativeWriter(home,target,'unpublish-skill',lease=>unpublishNativeSkill(id,harness,homeDir,home,scope,false,lease));
  if (!dryRun) assertNativeWriter(writer,home,target);
  const canonicalPath = publicationManifestPath(id, harness, target, home);
  const canonical = readPublicationManifest(canonicalPath, id, harness, target, resolve(homeDir)).value;
  const legacy = (Object.keys(nativeRoots) as NativeHarness[]).map(owner => ({ owner, path: legacyPublicationManifestPath(id, owner, target, home) })).filter(item => item.path !== canonicalPath && publicationRecordPresent(item.path));
  if (legacy.length > 1 || canonical && legacy.length) throw new Error('Multiple managed publication records claim this native destination; inspect them before reconciliation.');
  const publicationPath = canonical ? canonicalPath : legacy[0]?.path;
  const publication = canonical ?? (legacy[0] && readPublicationManifest(legacy[0].path, id, legacy[0].owner, target, resolve(homeDir)).value);
  if (!publication || !publicationPath) return 0;
  const skill = readRegistry(home).skills.find(item => item.id === id);
  if (!skill) throw new Error('Managed native skill identity is unavailable; refusing to remove an unknown destination.');
  const expected = assertHistoricalPublicationInventory(publication, getSkill(id, home));
  const windowsPost=process.platform==='win32'?windowsManifestConfirmation(publicationPath,publication,windowsPrivateRecord(publicationPath,128*1024).bytes.toString('utf8')):undefined;
  const skillRoot = resolve(target, skill.name);
  for (const file of publication.files) {
    const destination = resolve(target, file.path);
    if (!destination.startsWith(`${skillRoot}${sep}`)) throw new Error('Managed publication record contains a path outside its skill directory.');
    assertNoSymlinkPath(target, destination);
    if(windowsPost&&publicationRecordPresent(destination)){const row=windowsPost.files.find(item=>item.path===file.path);if(!row||!('authority' in row))throw new Error('Windows skill removal owner receipt is missing.');requireWindowsPost(destination,row.authority);}
    if(harness==='gemini'||process.platform==='win32'){
      const current=readGeminiManagedSkillFile(destination);
      if(current&&(createHash('sha256').update(current.contents).digest('hex')!==file.sha256||expected.get(file.path)?.mode!==undefined&&expected.get(file.path)?.mode!==current.mode))throw new Error('Gemini managed skill historical bytes or mode changed.');
    }else if (publicationRecordPresent(destination) && (lstatSync(destination).isSymbolicLink() || !statSync(destination).isFile() || createHash('sha256').update(readFileSync(destination)).digest('hex') !== file.sha256 || skill.packageFormatVersion === 2 && Boolean(statSync(destination).mode & 0o111) !== Boolean(expected.get(file.path)?.mode))) throw new Error(`Managed native file was modified; refusing to remove it: ${file.path}`);
  }
  if (dryRun) return publication.files.filter(file => publicationRecordPresent(resolve(target, file.path))).length;
  assertNativeWriter(writer,home,target); markNativeWriterMutation(writer);
  let removed = 0;
  for (const file of publication.files) {
    const destination = resolve(target, file.path);
    if(windowsPost&&publicationRecordPresent(destination)){const row=windowsPost.files.find(item=>item.path===file.path);if(!row||!('authority' in row))throw new Error('Windows skill removal owner receipt is missing.');requireWindowsPost(destination,row.authority);}
    if(harness==='gemini'||process.platform==='win32'){
      const current=readGeminiManagedSkillFile(destination);
      if(current){if(createHash('sha256').update(current.contents).digest('hex')!==file.sha256||expected.get(file.path)?.mode!==undefined&&expected.get(file.path)?.mode!==current.mode)throw new Error('Gemini managed skill changed before unlink.');if(windowsPost){const row=windowsPost.files.find(item=>item.path===file.path);if(!row||!('authority' in row))throw new Error('Windows skill removal owner receipt is missing.');requireWindowsPost(destination,row.authority);}unlinkSync(destination);removed++;}
    }else if (existsSync(destination)) { unlinkSync(destination); removed++; }
    let parent = dirname(destination);
    while (parent.startsWith(`${skillRoot}${sep}`)) { try { rmdirSync(parent); } catch { break; } parent = dirname(parent); }
  }
  if(windowsPost){if(!windowsPost.publication)throw new Error('Windows skill removal manifest receipt is missing.');requireWindowsPost(publicationPath,windowsPost.publication.authority,128*1024);}
  unlinkSync(publicationPath);
  try { rmdirSync(skillRoot); } catch {}
  return removed;
}

function checkedPublicationConfirmation(backup: string, snapshot: WiringSnapshot, snapshotBytes: Buffer): NamedFileIdentity | undefined {
  let confirmedNamedIdentity: NamedFileIdentity | undefined;
  if(process.platform==='win32'){
    const {value}=windowsConfirmation(backup,snapshot,snapshotBytes);
    if(isNamedExclusive(snapshot.kind,snapshot.harness)){
      const row=value.files[0];if(!row||!('authority' in row))throw new Error('Windows named definition owner receipt missing.');
      return row.authority.identity;
    }
    return undefined;
  }
  if (isCheckedSingleFile(snapshot.kind,snapshot.harness,snapshot.scope==='project'?'project':'global')) {
    const confirmed = readGooseHints(backup + '.confirmed', 'Native publication confirmation');
    const snapshotSha256 = createHash('sha256').update(snapshotBytes).digest('hex');
    if (isNamedExclusive(snapshot.kind,snapshot.harness)) {
      // Older hash-only markers do not identify the file. Do not infer or
      // migrate an ambiguous owner from matching bytes.
      try {
        if (!confirmed || confirmed.length > 2048) throw new Error();
        const value = JSON.parse(confirmed.toString('utf8')) as {version?:number;snapshotSha256?:string;identity?:NamedFileIdentity};
        const identity = value.identity;
        const keys = ['dev','ino','ctimeNs','mtimeNs','birthtimeNs','size','mode'] as const;
        if (value.version !== 2 || value.snapshotSha256 !== snapshotSha256 || !identity || Object.keys(identity).length !== keys.length ||
            keys.some(key => typeof identity[key] !== 'string' || !/^-?\d{1,32}$/.test(identity[key]))) throw new Error();
        confirmedNamedIdentity = { dev:identity.dev,ino:identity.ino,ctimeNs:identity.ctimeNs,mtimeNs:identity.mtimeNs,birthtimeNs:identity.birthtimeNs,size:identity.size,mode:identity.mode };
      } catch { throw new Error('Native checked publication was not confirmed with physical identity; automatic repair/rollback refused.'); }
    } else if (!confirmed || confirmed.toString('ascii') !== snapshotSha256 || confirmed.length !== 64) throw new Error('Native checked publication was not confirmed; automatic repair/rollback refused.');
  }
  return confirmedNamedIdentity;
}



const MAX_DRIFT_SNAPSHOT_BYTES=16*1024*1024;
export type NativeDriftAuthority = {globalHome?:string;projectRoot?:string};
type ResolvedNativeDriftAuthority = {globalHome:string;projectRoot:string};
export function resolveNativeDriftAuthority(authority:NativeDriftAuthority={}):ResolvedNativeDriftAuthority {
  return {globalHome:resolve(authority.globalHome??process.env.HOME??homedir()),projectRoot:resolve(authority.projectRoot??process.cwd())};
}
type DriftSnapshotCandidate = {
  transaction: string; createdAt: string; harness: NativeHarness; scope: WiringScope;
  capabilityId: string; kind: CapabilityKind; destination: string; relativePath: string;
  expectedSha256: string; expectedAbsent: boolean; originallyCreated:boolean; receiptSha256:string; baseDir:string; filePath:string; identity?: NamedFileIdentity;
};
export type { DriftSnapshotCandidate };

function nativeDriftAllowedPaths(capability: {kind:CapabilityKind;name:string;files:SkillFile[]}, harness:NativeHarness, scope:WiringScope, base:string): string[] {
  const {kind,name,files}=capability;
  if (kind==='skill' || kind==='plugin') return files.map(file=>join(name,file.path));
  if (isPiPrompt(kind,harness)) return [name+'.md'];
  if (isGeminiNamed(kind,harness)) return [name+(kind==='subagent'?'.md':'.toml')];
  if (kind==='rule') {
    if (harness==='pi') return [piRuleDestination(base,scope)];
    if (harness==='goose') return ['.goosehints'];
    if (harness==='opencode') return [openCodeRuleDestination(base,scope)];
    if (harness==='codex') return [codexRuleDestination(base,scope)];
    if (harness==='gemini') return [scope==='project'?'GEMINI.md':join('.gemini','GEMINI.md')];
    if (harness==='freebuff') return ['AGENTS.md'];
    return [name+(harness==='cursor'?'.mdc':'.md')];
  }
  if (kind==='tool') return files.length===1 ? [name+(files[0]!.path.toLowerCase().endsWith('.ts')?'.ts':'.js')] : [];
  const workflowPath=nativeWorkflowDefinitionPath(kind,name,harness);
  if (workflowPath) return [workflowPath];
  if (kind==='workflow' || kind==='prompt-command') return [name+'.md'];
  if (kind==='agent' || kind==='subagent' || kind==='shell-command') return [name+(harness==='codex'?'.toml':'.md')];
  // These are exact fixed files from the native config renderer, not arbitrary
  // snapshot-supplied paths. Both OpenCode JSON variants are historical
  // legitimate destinations, but repair rechecks the currently selected one.
  const project=scope==='project';
  const openCode=[join(project?'.opencode':'.config/opencode','opencode.json'),join(project?'.opencode':'.config/opencode','opencode.jsonc')];
  const hook:Record<NativeHarness,string[]> = {
    codex:['.codex/hooks.json'],claude:['.claude/settings.json'],gemini:['.gemini/settings.json'],
    opencode:openCode,antigravity:[project?'.agents/hooks.json':'.gemini/config/hooks.json'],
    cursor:['.cursor/hooks.json'],pi:[project?'.pi/hooks.json':'.pi/agent/hooks.json'],
    goose:[project?'.goose/hooks.json':'.config/goose/hooks.json'],freebuff:[]
  };
  const mcp:Record<NativeHarness,string[]> = {
    codex:['.codex/config.toml'],claude:[project?'.mcp.json':'.claude.json'],gemini:['.gemini/settings.json'],
    opencode:openCode,antigravity:[project?'.agents/mcp_config.json':'.gemini/config/mcp_config.json'],
    cursor:['.cursor/mcp.json'],pi:[project?'.pi/mcp.json':'.pi/agent/mcp.json'],
    goose:[project?'.goose/config.yaml':'.config/goose/config.yaml'],freebuff:['mcp.json']
  };
  const lsp:Record<NativeHarness,string[]> = {
    codex:['.codex/lsp.json'],claude:[project?'.lsp.json':'.claude/lsp.json'],gemini:['.gemini/lsp.json'],
    opencode:openCode,antigravity:[project?'.agents/lsp_config.json':'.gemini/config/lsp_config.json'],
    cursor:['.cursor/lsp.json'],pi:[project?'.pi/lsp.json':'.pi/agent/lsp.json'],
    goose:[project?'.goose/lsp.json':'.config/goose/lsp.json'],freebuff:[]
  };
  return (kind==='hook'?hook[harness]:kind==='mcp'?mcp[harness]:kind==='lsp'?lsp[harness]:[]).map(path=>path.split(/[\\/]/).join(sep));
}

// A snapshot is data, never authority to read a path. Establish current
// registered package, supported native adapter/scope, exact route and a
// successful publication receipt before returning any destination for IO.
export function readNativeDriftCandidates(transaction:string,home:string,registry:Registry,authority:ResolvedNativeDriftAuthority): DriftSnapshotCandidate[] {
  if (!/^[0-9a-f-]{36}$/.test(transaction)) throw new Error('Invalid native drift transaction.');
  const backup=join(resolve(home),'backups','capability-wire-'+transaction+'.json');
  assertGooseRuleDirectory(dirname(backup),'Native drift backup');
  const bytes=process.platform==='win32'?windowsPrivateRecord(backup,MAX_DRIFT_SNAPSHOT_BYTES).bytes:readBoundedCapabilityFile(backup,true,MAX_DRIFT_SNAPSHOT_BYTES).contents;
  const snapshot=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)) as WiringSnapshot;
  if (snapshot?.version!==1 || typeof snapshot.id!=='string' || typeof snapshot.harness!=='string' ||
      !Object.hasOwn(nativeRoots,snapshot.harness) || typeof snapshot.homeDir!=='string' || typeof snapshot.target!=='string' ||
      !['global','project'].includes(snapshot.scope??'global') || typeof snapshot.createdAt!=='string' || !Number.isFinite(Date.parse(snapshot.createdAt)) || new Date(snapshot.createdAt).toISOString()!==snapshot.createdAt ||
      !Array.isArray(snapshot.files) || snapshot.files.length===0 || snapshot.files.length>512) throw new Error('Native drift backup is malformed.');
  const scope=snapshot.scope??'global';
  const base=resolve(snapshot.homeDir);
  const selected=scope==='global'?authority.globalHome:authority.projectRoot;
  // Compare to caller-selected authority before lstat/realpath of any
  // snapshot-derived owner root or native destination.
  if (base!==snapshot.homeDir || base!==selected) throw new Error('Native drift owner root is outside the independently selected scope.');
  const cap=registry.capabilities.find(row=>row.id===snapshot.id);
  const skill=registry.skills.find(row=>row.id===snapshot.id);
  const registered=cap??(skill?{...skill,kind:'skill' as const}:undefined);
  if (!registered || registered.kind!==snapshot.kind) throw new Error('Native drift package is no longer registered or owner kind changed.');
  if (snapshot.operation==='plugin-state') {
    const config=snapshot.harness==='codex'?['.codex','config.toml']:snapshot.harness==='opencode'?['.config/opencode','opencode.json']:snapshot.harness==='antigravity'?['.gemini/config','config.json']:undefined;
    if (registered.kind!=='plugin' || !config || snapshot.target!==resolve(snapshot.homeDir,config[0]!) || snapshot.files.length!==1 || snapshot.files[0]?.path!==config[1]) throw new Error('Native plugin-state receipt is malformed.');
    return []; // valid distinct enable/disable state; no native file IO
  }
  if (snapshot.operation!==undefined) throw new Error('Unknown native drift operation.');
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(registered.name) || registered.name.length>64) throw new Error('Native drift package name is malformed.');
  if (!harnessAdapterEnabled(snapshot.harness) || capabilitySupport(registered.kind,snapshot.harness,scope,true)!=='native') throw new Error('Native drift adapter is disabled or unsupported for its recorded scope.');
  if (!lstatSync(base).isDirectory() || realpathSync(base)!==base) throw new Error('Native drift owner root is unavailable or aliased.');
  assertGooseRuleDirectory(base,'Native drift owner');
  const target=nativeCapabilityTarget(registered.kind,snapshot.harness,base,scope);
  if (!target || target!==snapshot.target) throw new Error('Native drift target is not the current adapter authority.');
  assertGooseRuleDirectory(target,'Native drift target');
  let identity:NamedFileIdentity|undefined;
  if (isCheckedSingleFile(snapshot.kind,snapshot.harness,scope)) {
    if (snapshot.files.length!==1) throw new Error('Checked native drift snapshot must contain exactly one file.');
    identity=checkedPublicationConfirmation(backup,snapshot,bytes);
  } else {
    if(process.platform==='win32')windowsConfirmation(backup,snapshot,bytes);
    else {const marker=readGooseHints(backup+'.confirmed','Native publication confirmation');
    if (!marker || marker.length!==64 || marker.toString('ascii')!==createHash('sha256').update(bytes).digest('hex')) throw new Error('Native publication was not confirmed; review its legacy or interrupted receipt before inspection.');}
  }
  const allowed=new Set(nativeDriftAllowedPaths(registered,snapshot.harness,scope,base).map(path=>path.split(/[\\/]/).join(sep)));
  const seen=new Set<string>();
  return snapshot.files.map(file=>{
    if (!file || typeof file.path!=='string' || !file.path || isAbsolute(file.path) || /[\0:]/.test(file.path) ||
        file.path.split(/[\\/]/).some(part=>!part||part==='.'||part==='..') || !allowed.has(file.path.split(/[\\/]/).join(sep)) || seen.has(file.path.split(/[\\/]/).join(sep)) ||
        !/^[a-f0-9]{64}$/.test(file.afterSha256) || (file.afterExists!==undefined && typeof file.afterExists!=='boolean')) throw new Error('Native drift file is not an exact registered adapter destination.');
    seen.add(file.path.split(/[\\/]/).join(sep));
    const destination=resolve(target,file.path);
    if (!destination.startsWith(target+sep)) throw new Error('Native drift destination escaped the recorded target.');
    const rel=relative(base,destination).split(sep).join('/');
    return { transaction,createdAt:snapshot.createdAt,harness:snapshot.harness,scope,capabilityId:snapshot.id,kind:snapshot.kind,
      destination,relativePath:rel.startsWith('..')?basename(destination):rel,expectedSha256:file.afterSha256,expectedAbsent:file.afterExists===false,originallyCreated:file.existed===false,receiptSha256:createHash('sha256').update(bytes).digest('hex'),baseDir:base,filePath:file.path,...(identity?{identity}:{}) };
  });
}


type DriftInventory = { latest:DriftSnapshotCandidate[]; conflicts:{transaction:string;detail:string}[]; ambiguous:Set<string>; complete:boolean; sha256:string };
/** Collect current receipt authority without reading a native target file.
 * Any unverified receipt could be newer for an unresolved physical slot. Do
 * not allow a valid older receipt to stand in for unknown latest ownership. */
export function readNativeDriftInventory(home:string,authority:NativeDriftAuthority={}):DriftInventory {
  const selected=resolveNativeDriftAuthority(authority);
  const backupDir=join(resolve(home),'backups');
  const conflicts:DriftInventory['conflicts']=[];
  const candidates:DriftSnapshotCandidate[]=[];
  const conflict=(transaction:string,detail:string)=>conflicts.push({transaction,detail});
  try {
    let directory;
    try { directory=lstatSync(backupDir); }
    catch(error) {
      if ((error as NodeJS.ErrnoException).code==='ENOENT') return {latest:[],conflicts,ambiguous:new Set(),complete:true,sha256:createHash('sha256').update('[]').digest('hex')};
      throw error;
    }
    if (!directory.isDirectory() || directory.isSymbolicLink() || realpathSync(backupDir)!==backupDir) throw new Error('Native backup directory is not canonical.');
    const registry=readRegistry(home,true);
    const handle=opendirSync(backupDir);
    let entries=0,aggregate=0;
    try {
      for(let entry=handle.readSync();entry;entry=handle.readSync()){
        if (++entries>20000) throw new Error('Native drift backup inventory exceeds its review limit.');
        const match=/^capability-wire-([0-9a-f-]{36})\.json$/.exec(entry.name);
        if (!match) { if (entry.name.startsWith('capability-wire-') && entry.name.endsWith('.json')) conflict('unverified','Native publication receipt has an invalid transaction identity.'); continue; }
        const transaction=match[1]!;
        try {
          const row=lstatSync(join(backupDir,entry.name));
          if (!row.isFile() || row.isSymbolicLink() || row.nlink!==1 || row.size>MAX_DRIFT_SNAPSHOT_BYTES) throw new Error('Unverified backup.');
          aggregate+=row.size;
          if (aggregate>128*1024*1024) throw new Error('Native backup inventory exceeds its review limit.');
          candidates.push(...readNativeDriftCandidates(transaction,home,registry,selected));
        } catch(error) {
          const detail=error instanceof Error && /not confirmed/i.test(error.message)
            ? 'Native publication was not confirmed; review its receipt.'
            : 'Native publication receipt, registry owner, adapter, or destination is invalid or unavailable; inspection refused.';
          conflict(transaction,detail);
          if (aggregate>128*1024*1024) break;
        }
      }
    } finally { handle.closeSync(); }
  } catch { conflict('unverified','Native drift inventory is unavailable, aliased or exceeds its review limit.'); }
  candidates.sort((a,b)=>Date.parse(a.createdAt)-Date.parse(b.createdAt));
  const latest=new Map<string,DriftSnapshotCandidate>();
  const ambiguous=new Set<string>();
  for (const candidate of candidates) {
    const prior=latest.get(candidate.destination);
    if (prior?.createdAt===candidate.createdAt &&
        (prior.receiptSha256!==candidate.receiptSha256 || prior.originallyCreated!==candidate.originallyCreated || prior.transaction!==candidate.transaction ||
         prior.capabilityId!==candidate.capabilityId || prior.expectedSha256!==candidate.expectedSha256 || prior.expectedAbsent!==candidate.expectedAbsent || JSON.stringify(prior.identity)!==JSON.stringify(candidate.identity))) ambiguous.add(candidate.destination);
    else if (prior && prior.createdAt!==candidate.createdAt) ambiguous.delete(candidate.destination);
    latest.set(candidate.destination,candidate);
  }
  // Digest covers every verified receipt occurrence, including superseded
  // entries, so a change between repair revalidation and write is refused.
  // Never expose the private paths included in these internal hash inputs.
  const receipts=candidates.map(row=>[row.transaction,row.receiptSha256,row.destination,row.createdAt]).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return {latest:[...latest.values()],conflicts,ambiguous,complete:conflicts.length===0&&ambiguous.size===0,sha256:createHash('sha256').update(JSON.stringify(receipts)).digest('hex')};
}

function assertNativeRepairInventoryCurrent(repair:NativeMissingRepair,home:string,id:string,harness:NativeHarness,scope:WiringScope,baseDir:string):void {
  const inventory=readNativeDriftInventory(home,repair.authority);
  const current=inventory.latest.find(row=>row.destination===repair.path);
  if (!inventory.complete || inventory.sha256!==repair.inventorySha256 || !current ||
      current.transaction!==repair.transaction || current.receiptSha256!==repair.receiptSha256 || current.capabilityId!==id ||
      current.harness!==harness || current.scope!==scope || current.baseDir!==resolve(baseDir) ||
      current.expectedSha256!==repair.sha256 || !current.originallyCreated || current.expectedAbsent) throw new Error('Native repair latest receipt inventory changed or ownership is unresolved.');
}

// Read only a validated exact destination, and for named definitions compare
// descriptor identity *before* opening any file to hash it.
export function observeNativeDriftCandidate(candidate:DriftSnapshotCandidate): {status:'clean'|'missing'|'drifted'|'conflict';actualSha256:string|null;detail?:string} {
  const path=candidate.destination;
  try {
    assertGooseRuleDirectory(dirname(path),'Native drift destination');
    let row:BigIntStats;
    try { row=lstatSync(path,{bigint:true}); }
    catch(error) {
      if ((error as NodeJS.ErrnoException).code==='ENOENT') return {status:candidate.expectedAbsent?'clean':'missing',actualSha256:null};
      throw error;
    }
    if (candidate.expectedAbsent) return {status:'conflict',actualSha256:null,detail:'A removed native destination reappeared; doctor will not overwrite owner bytes.'};
    if (!row.isFile() || row.nlink!==1n || row.isSymbolicLink() || realpathSync(path)!==path || row.size>BigInt(MAX_CAPABILITY_FILE_BYTES)) return {status:'conflict',actualSha256:null,detail:'Native destination is linked, non-regular or exceeds its inspection limit; doctor will not overwrite it.'};
    if (candidate.identity && JSON.stringify(namedIdentity(row))!==JSON.stringify(candidate.identity)) return {status:'conflict',actualSha256:null,detail:'Native definition physical identity changed; doctor will not overwrite owner bytes.'};
    const bytes=readBoundedCapabilityFile(path,true,MAX_CAPABILITY_FILE_BYTES,candidate.identity).contents;
    if (candidate.identity && JSON.stringify(namedIdentity(lstatSync(path,{bigint:true})))!==JSON.stringify(candidate.identity)) return {status:'conflict',actualSha256:null,detail:'Native definition identity changed during inspection; doctor will not overwrite it.'};
    const actualSha256=createHash('sha256').update(bytes).digest('hex');
    return {status:actualSha256===candidate.expectedSha256?'clean':'drifted',actualSha256};
  } catch { return {status:'conflict',actualSha256:null,detail:'Native destination authority or bounded file inspection failed; doctor will not overwrite it.'}; }
}

/** Doctor does not gain overwrite authority from a drift hash or a previous
 * backup. A checked single-file definition can only be recreated when its
 * confirmed transaction originally created it, it is still absent, and the
 * exact currently approved source renders the same bytes. */
export function assertNativeDriftRepair(item: { transaction: string; capabilityId: string; harness: string; scope: string; relativePath: string; status: string; expectedSha256: string; receiptSha256?:string }, authority:NativeDriftAuthority, home = dataHome()): {baseDir:string;scope:WiringScope;missing:NativeMissingRepair} {
  const registry=readRegistry(home,true);
  const registered=registry.capabilities.find(row=>row.id===item.capabilityId);
  const kind=registered?.kind??(registry.skills.some(row=>row.id===item.capabilityId)?'skill':undefined);
  const harness=item.harness as NativeHarness;
  const scope=item.scope==='project'?'project':'global';
  if (!kind || !['global','project'].includes(item.scope)) throw new Error('Native drift package is no longer registered or its scope is invalid.');
  if (!harnessAdapterEnabled(harness) || capabilitySupport(kind,harness,scope,false)!=='native') throw new Error('Native drift adapter is disabled, unsupported, or needs explicit declarative-agent activation.');
  if (item.status!=='missing') throw new Error('Changed native definition belongs to the current file owner; doctor will not overwrite it.');
  if (!registered || !isDoctorRepairableSingleFile(kind,harness)) throw new Error('This native configuration requires explicit reviewed re-wiring; doctor cannot establish safe whole-operation repair.');
  const selected=resolveNativeDriftAuthority(authority);
  const inventory=readNativeDriftInventory(home,selected);
  if (!inventory.complete) throw new Error('Native repair latest receipt inventory is unresolved; explicit review required.');
  const candidates=inventory.latest.filter(row=>row.transaction===item.transaction && row.relativePath===item.relativePath);
  const candidate=candidates.length===1?candidates[0]:undefined;
  if (!candidate || candidate.capabilityId!==item.capabilityId || candidate.harness!==harness || candidate.scope!==scope ||
      candidate.relativePath!==item.relativePath || candidate.expectedSha256!==item.expectedSha256 || candidate.receiptSha256!==item.receiptSha256 ||
      !candidate.originallyCreated || candidate.expectedAbsent) throw new Error('Native drift latest receipt changed or does not establish a manager-created definition.');
  // A dangling symlink or any existing file is a conflict, regardless of
  // bytes. Do not open it to decide whether prior publication is still ours.
  assertNativeDestinationAbsent(candidate.destination,'Native drift destination');
  const {capability,path:packageRoot}=inspectCapability(item.capabilityId,home,true);
  if (capability.runtimeTrust!=='trusted' || capability.trustHash!==capability.sha256 || !capabilityActivationCurrent(capability,harness)) throw new Error('Native drift repair needs current exact-hash trust and activation approval.');
  const payloads=capabilityPayloads(capability,harness,candidate.baseDir,packageRoot,scope,undefined,true);
  if (payloads.length!==1 || payloads[0]!.path!==candidate.filePath || createHash('sha256').update(payloads[0]!.content).digest('hex')!==candidate.expectedSha256 || !verifyNativeConfigHealth(harness,capability.kind,payloads).ok) throw new Error('Current native definition no longer matches the original confirmed publication.');
  assertNativeDestinationAbsent(candidate.destination,'Native drift destination');
  return {baseDir:candidate.baseDir,scope,missing:{path:candidate.destination,sha256:candidate.expectedSha256,transaction:candidate.transaction,receiptSha256:candidate.receiptSha256,inventorySha256:inventory.sha256,authority:selected}};
}

export function restoreWiring(transaction: string, home = dataHome(), homeDir = process.env.HOME ?? process.env.USERPROFILE ?? homedir(), writer?: NativeWriterToken): { transaction: string; restored: number } {
  if (!/^[0-9a-f-]{36}$/.test(transaction)) throw new Error('Invalid wiring transaction identifier.');
  const backup = join(home, 'backups', `capability-wire-${transaction}.json`);
  if (!existsSync(backup)) throw new Error('No matching capability wiring backup exists.');
  const winBackup=process.platform==='win32'?windowsPrivateRecord(backup,WINDOWS_WIRE_BACKUP_MAX):undefined;
  const snapshotBytes = winBackup?.bytes??readFileSync(backup);
  const snapshot = JSON.parse(snapshotBytes.toString('utf8')) as WiringSnapshot;
  const winPost=winBackup?windowsConfirmation(backup,snapshot,snapshotBytes):undefined;
  const confirmedNamedIdentity = checkedPublicationConfirmation(backup,snapshot,snapshotBytes);
  const snapshotScope: WiringScope = snapshot.scope === 'project' ? 'project' : 'global';
  const expectedRoot = rootsForScope(snapshotScope)[snapshot.harness]?.[snapshot.kind];
  const expectedTarget = snapshot.operation === 'plugin-state' && snapshot.harness === 'opencode' && snapshot.kind === 'plugin'
    ? resolve(snapshot.homeDir, '.config/opencode')
    : snapshot.operation === 'plugin-state' && snapshot.harness === 'antigravity' && snapshot.kind === 'plugin'
      ? resolve(snapshot.homeDir, '.gemini/config')
      : snapshot.operation === 'plugin-state' && snapshot.harness === 'codex' && snapshot.kind === 'plugin'
        ? resolve(snapshot.homeDir, '.codex')
        : expectedRoot ? (isPiPrompt(snapshot.kind, snapshot.harness) || isPiRule(snapshot.kind,snapshot.harness) || isGooseRule(snapshot.kind, snapshot.harness) || isNativeWorkflow(snapshot.kind,snapshot.harness) || isOpenCodeNamed(snapshot.kind,snapshot.harness) || usesClaudeGlobalConfigDir(snapshot.kind,snapshot.harness,snapshotScope) || usesGeminiGlobalHome(snapshot.kind,snapshot.harness,snapshotScope) ? nativeCapabilityTarget(snapshot.kind, snapshot.harness, snapshot.homeDir, snapshotScope) : resolve(snapshot.homeDir, expectedRoot)) : undefined;
  const legacyGeminiSkillTarget = snapshot.harness === 'gemini' && snapshot.kind === 'skill' && snapshotScope==='global' ? join(geminiGlobalConfigDirectory(snapshot.homeDir), 'skills') : undefined;
  const expectedPluginStateFile = snapshot.harness === 'antigravity' ? 'config.json' : snapshot.harness === 'codex' ? 'config.toml' : 'opencode.json';
  if (snapshot.version !== 1 || typeof snapshot.target !== 'string' || typeof snapshot.homeDir !== 'string' || resolve(snapshot.homeDir) !== resolve(homeDir) || !expectedTarget || resolve(snapshot.target) !== expectedTarget && resolve(snapshot.target) !== legacyGeminiSkillTarget || !Array.isArray(snapshot.files) || snapshot.operation === 'plugin-state' && (snapshot.files.length !== 1 || snapshot.files[0]?.path !== expectedPluginStateFile)) throw new Error('Invalid wiring backup.');
  const openCodePluginState=snapshot.kind==='plugin'&&snapshot.harness==='opencode'&&snapshot.operation==='plugin-state';
  const openCodeStagedPlugin=snapshot.kind==='plugin'&&snapshot.harness==='opencode'&&snapshot.operation===undefined;
  const sharedInstruction=isSharedInstructionWriter(snapshot.kind,snapshot.harness,snapshotScope);
  if(sharedInstruction&&(!/^rule--[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(snapshot.id)||snapshot.files.length!==1||snapshot.files[0]?.path!==managedRuleRelativePath(snapshot.harness,snapshot.homeDir,snapshotScope)))throw new Error('Invalid or changed managed instruction rollback target.');
  const openCodeNamed=isOpenCodeNamed(snapshot.kind,snapshot.harness);
  const cursorRule=isCursorRule(snapshot.kind,snapshot.harness);
  if(cursorRule){
    const name=/^rule--([a-z0-9]+(?:-[a-z0-9]+)*)--[a-f0-9]{16}$/.exec(snapshot.id)?.[1];
    if(snapshotScope!=='project'||!name||!confirmedNamedIdentity||snapshot.files.length!==1||snapshot.files[0]?.path!==name+'.mdc'||snapshot.files[0]?.existed!==false)throw new Error('Legacy or invalid Cursor project rule rollback; physical owner is unverified.');
    assertGooseRuleDirectory(snapshot.target,'Cursor project rule');
  }
  if(openCodeNamed){
    const name= new RegExp('^'+snapshot.kind+'--([a-z0-9]+(?:-[a-z0-9]+)*)--[a-f0-9]{16}$').exec(snapshot.id)?.[1];
    const paths=name?(snapshot.kind==='tool'?[name+'.ts',name+'.js']:[name+'.md']):[];
    if(!confirmedNamedIdentity||snapshot.files.length!==1||!paths.includes(snapshot.files[0]?.path??''))throw new Error('Invalid OpenCode native definition rollback record.');
    assertOpenCodeNamedDestination(snapshot.kind,snapshot.homeDir,snapshotScope,snapshot.target,snapshot.files[0]!.path);
  }
  const restoreLeaseTarget=openCodeStagedPlugin||openCodePluginState?openCodePluginLeaseTarget(snapshot.homeDir,snapshotScope):openCodeNamed?openCodeDefinitionAuthority(snapshot.homeDir,snapshotScope):sharedInstruction?managedRuleLeaseTarget(snapshot.harness,snapshot.homeDir,snapshotScope,snapshot.target):resolve(snapshot.target);
  const windowsLegacyPlugin=Boolean(winPost)&&snapshot.operation==='plugin-state'&&(snapshot.harness==='codex'||snapshot.harness==='antigravity');
  if (snapshot.kind === 'skill'||openCodePluginState||openCodeStagedPlugin||openCodeNamed||cursorRule||sharedInstruction||windowsLegacyPlugin) {
    const target = restoreLeaseTarget;
    if (!writer) return withNativeWriter(home,target,openCodePluginState?'restore-opencode-plugin-state':openCodeStagedPlugin?'restore-opencode-staged-plugin':openCodeNamed?'restore-opencode-named-definition':cursorRule?'restore-cursor-project-rule':sharedInstruction?'restore-shared-instruction-rule':windowsLegacyPlugin?'restore-windows-plugin-state':'restore-skill',lease=>restoreWiring(transaction,home,homeDir,lease));
    assertNativeWriter(writer,home,target);
  }
  if (openCodePluginState) assertOpenCodePluginStateRollback(snapshot,home);
  if (openCodeStagedPlugin) assertOpenCodeStagedPluginUnregistered(snapshot);
  if (isPiPrompt(snapshot.kind, snapshot.harness)) {
    const name = /^(?:prompt-command|workflow)--([a-z0-9]+(?:-[a-z0-9]+)*)--[a-f0-9]{16}$/.exec(snapshot.id)?.[1];
    if (!name || snapshot.files.length !== 1 || snapshot.files[0]?.path !== name + '.md') throw new Error('Invalid Pi prompt rollback record.');
    assertPiPromptDirectory(snapshot.target);
  } else if (isNativeWorkflow(snapshot.kind,snapshot.harness)) {
    const name = /^(?:workflow|prompt-command)--([a-z0-9]+(?:-[a-z0-9]+)*)--[a-f0-9]{16}$/.exec(snapshot.id)?.[1];
    const extension = snapshot.harness === 'claude' ? '.js' : '.yaml';
    if (!name || snapshot.files.length !== 1 || snapshot.files[0]?.path !== name + extension) throw new Error('Invalid native workflow rollback record.');
    assertGooseRuleDirectory(snapshot.target,namedLabel(snapshot.harness));
  } else if (isPiRule(snapshot.kind,snapshot.harness)) {
    if(!/^rule--[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(snapshot.id)||snapshot.files.length!==1||snapshot.files[0]?.path!==piRuleDestination(snapshot.homeDir,snapshotScope)||piRuleAuthority(snapshot.homeDir,snapshotScope)!==snapshot.target)throw new Error('Invalid or changed Pi context rollback target.');
    assertGooseRuleDirectory(snapshot.target,'Pi context rule');
  } else if(isSharedProjectInstructions(snapshot.kind,snapshot.harness,snapshotScope)){
    if(!/^rule--[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(snapshot.id)||snapshot.files.length!==1||snapshot.files[0]?.path!=='AGENTS.md'||snapshot.target!==resolve(snapshot.homeDir))throw new Error('Invalid shared project instructions rollback record.');
    assertGooseRuleDirectory(snapshot.target,managedRuleLabel(snapshot.harness));
  } else if(isOpenCodeNamed(snapshot.kind,snapshot.harness)){
    const name=new RegExp('^'+snapshot.kind+'--([a-z0-9]+(?:-[a-z0-9]+)*)--[a-f0-9]{16}$').exec(snapshot.id)?.[1];
    const paths=name?(snapshot.kind==='tool'?[name+'.ts',name+'.js']:[name+'.md']):[];
    if(snapshot.files.length!==1||!paths.includes(snapshot.files[0]?.path??''))throw new Error('Invalid OpenCode native definition rollback record.');
    assertOpenCodeNamedDestination(snapshot.kind,snapshot.homeDir,snapshotScope,snapshot.target,snapshot.files[0]!.path);
  } else if (isGooseRule(snapshot.kind, snapshot.harness)) {
    if (!/^rule--[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(snapshot.id) || snapshot.files.length !== 1 || snapshot.files[0]?.path !== '.goosehints') throw new Error('Invalid Goose hints rollback record.');
    assertGooseRuleDirectory(snapshot.target);
  } else if(usesClaudeGlobalConfigDir(snapshot.kind,snapshot.harness,snapshotScope))assertGooseRuleDirectory(snapshot.target,'Claude native definition rollback');
  else if(usesGeminiGlobalHome(snapshot.kind,snapshot.harness,snapshotScope))assertGooseRuleDirectory(snapshot.target,'Gemini CLI native definition rollback');
  else assertNoSymlinkPath(resolve(snapshot.homeDir), resolve(snapshot.target));
  const publicationChange = snapshot.publicationManifest;
  let windowsPrevious:ManagedSkillPublication|undefined;
  let windowsPreviousReceipt:ReturnType<typeof assertWindowsPriorSkillAux>|undefined;
  if (publicationChange) {
    const backupRoot = resolve(home, 'backups');
    if (snapshot.kind !== 'skill' || !resolve(publicationChange.path).startsWith(`${backupRoot}${sep}`) || publicationChange.path.includes('..') || publicationChange.legacyPath && (!resolve(publicationChange.legacyPath).startsWith(`${backupRoot}${sep}`) || publicationChange.legacyPath.includes('..'))) throw new Error('Invalid managed publication rollback record.');
    if(winPost&&publicationChange.legacyPath)throw new Error('Legacy Windows prior manifest rollback requires explicit owner review.');
    if(winPost&&publicationChange.previous!==undefined){
      const prior=publicationChange.windowsPrior;
      if(!prior||shaBytes(publicationChange.previous)!==publicationChange.previousSha256||prior.manifest.sha256!==publicationChange.previousSha256)throw new Error('Windows prior manifest rollback lacks exact previous receipt.');
      windowsPrevious=JSON.parse(publicationChange.previous) as ManagedSkillPublication;
      if(windowsPrevious.version!==2||windowsPrevious.id!==snapshot.id||windowsPrevious.target!==snapshot.target||windowsPrevious.homeDir!==snapshot.homeDir||!Array.isArray(windowsPrevious.files))throw new Error('Windows prior manifest rollback owner is invalid.');
      const historicalSkill=getSkill(snapshot.id,home);
      assertHistoricalPublicationInventory(windowsPrevious,historicalSkill);
      const skillRoot=resolve(snapshot.target,historicalSkill.skill.name);
      windowsPreviousReceipt=assertWindowsPriorSkillAux(publicationChange.path,prior,windowsPrevious);
      for(const row of windowsPreviousReceipt.confirmation.files){
        if(typeof row.path!=='string'||!row.path||isAbsolute(row.path)||/[\0:\\]/.test(row.path)||row.path.split('/').some(part=>!part||part==='.'||part==='..'))throw new Error('Unsafe Windows prior skill receipt destination.');
        const native=resolve(snapshot.target,row.path);
        if(!native.startsWith(skillRoot+sep))throw new Error('Unsafe Windows prior skill receipt destination.');
        const changed=snapshot.files.find(file=>file.path===row.path);
        if(changed?.existed){
          if(!('authority' in row)||shaBytes(Buffer.from(changed.content??'','base64'))!==row.authority.sha256||typeof changed.windowsAcl!=='string'||shaBytes(changed.windowsAcl)!==row.authority.aclSha256)throw new Error('Windows prior skill payload does not match the recorded owner.');
        }else if(!changed&&publicationRecordPresent(native))throw new Error('Windows prior skill receipt contains an unowned destination.');
      }
    }
    const currentRaw = (winPost?publicationRecordPresent(publicationChange.path):existsSync(publicationChange.path)) ? (winPost?requireWindowsPost(publicationChange.path,winPost.value.publication!.authority,128*1024).toString('utf8'):readFileSync(publicationChange.path,'utf8')) : undefined;
    const currentHash = currentRaw === undefined ? undefined : createHash('sha256').update(currentRaw).digest('hex');
    const alreadyPrevious = publicationChange.previous === undefined ? currentRaw === undefined : currentHash === publicationChange.previousSha256;
    if (currentHash !== publicationChange.afterSha256 && !alreadyPrevious) throw new Error('Managed publication changed after activation; rollback stopped.');
    if (publicationChange.legacyPath) {
      const legacyRaw = existsSync(publicationChange.legacyPath) ? readFileSync(publicationChange.legacyPath, 'utf8') : undefined;
      const legacyHash = legacyRaw === undefined ? undefined : createHash('sha256').update(legacyRaw).digest('hex');
      const legacyPrevious = publicationChange.legacyPrevious === undefined ? legacyRaw === undefined : legacyHash === publicationChange.legacyPreviousSha256;
      if (!legacyPrevious) throw new Error('Legacy managed publication changed after activation; rollback stopped.');
    }
  }
  const restoreFiles: typeof snapshot.files = [];
  const unchangedManagedRules: typeof snapshot.files = [];
  const unchangedWindowsNamed: typeof snapshot.files = [];
  const unchangedWindowsChecked: typeof snapshot.files = [];
  for (const file of snapshot.files) {
    const target = resolve(snapshot.target, file.path);
    if (!target.startsWith(`${resolve(snapshot.target)}${sep}`)) throw new Error('Unsafe path in wiring backup.');
    if (isGeminiNamed(snapshot.kind, snapshot.harness)) {
      const name = /^(?:workflow|prompt-command|subagent)--([a-z0-9]+(?:-[a-z0-9]+)*)--[a-f0-9]{16}$/.exec(snapshot.id)?.[1];
      const extension = snapshot.kind === 'subagent' ? '.md' : '.toml';
      if (!name || snapshot.files.length !== 1 || file.path !== name + extension) throw new Error('Invalid Gemini named definition rollback record.');
      assertAntigravityRulePath(target, undefined, 'Gemini named definition', MAX_CAPABILITY_FILE_BYTES);
    }
    if (isOpenCodeRule(snapshot.kind, snapshot.harness)) {
      if (!/^rule--[a-z0-9]+(?:-[a-z0-9]+)*--[a-f0-9]{16}$/.test(snapshot.id) || snapshot.files.length !== 1 || file.path !== openCodeRuleDestination(resolve(snapshot.homeDir), snapshotScope)) throw new Error('Invalid or changed OpenCode rule rollback target.');
      readGooseHints(target, 'OpenCode instructions');
    }
    if (snapshot.harness === 'antigravity' && snapshot.kind === 'rule') {
      const name = /^rule--([a-z0-9]+(?:-[a-z0-9]+)*)--[a-f0-9]{16}$/.exec(snapshot.id)?.[1];
      if (!name || snapshot.files.length !== 1 || file.path !== name + '.md') throw new Error('Invalid Antigravity rule rollback record.');
      assertAntigravityRulePath(target);
    }
    if (confirmedNamedIdentity&&!winPost) assertNamedIdentity(target,file.afterSha256,confirmedNamedIdentity);
    const windowsPostRow=winPost?.value.files.find(item=>item.path===file.path);
    if(winPost&&publicationRecordPresent(target)){
      if(!windowsPostRow||!('authority' in windowsPostRow))throw new Error('Windows native rollback post-write receipt is missing.');
      requireWindowsPost(target,windowsPostRow.authority);
    }
    const aclChecked=Boolean(winPost)||isCheckedSingleFile(snapshot.kind,snapshot.harness,snapshotScope)||openCodePluginState||snapshot.kind==='skill'&&snapshot.harness==='gemini';
    if(aclChecked&&process.platform==='win32'&&file.existed){
      if(typeof file.windowsAcl!=='string'||file.windowsAcl.length>16*1024||!file.windowsAcl.startsWith('O:'))throw new Error('Native Windows rollback has no exact prior owner/DACL receipt; explicit review required.');
      if(existsSync(target))requireWindowsAclReceipt(target,file.windowsAcl);
    }
    const geminiOwned=snapshot.kind==='skill'&&snapshot.harness==='gemini'?readGeminiManagedSkillFile(target):undefined;
    if(snapshot.kind==='skill'&&snapshot.harness==='gemini'&&geminiOwned){
      if(file.existed&&geminiOwned.contents.equals(Buffer.from(file.content??'','base64'))&&geminiOwned.nativeMode===file.mode)continue;
      if(file.afterExists===false){if(file.existed&&geminiOwned.contents.equals(Buffer.from(file.content??'','base64'))&&geminiOwned.nativeMode===file.mode)continue;throw new Error('Gemini removed skill file reappeared with different owner bytes.');}
      if(file.afterMode!==undefined&&geminiOwned.nativeMode!==file.afterMode)throw new Error('Gemini managed skill mode changed after activation.');
    }
    if (!existsSync(target)) {
      if (file.afterExists === false) { if (file.existed) restoreFiles.push(file); continue; }
      if (file.existed) throw new Error(`Harness file changed after activation; rollback stopped: ${target}`);
      continue;
    }
    if (isPiPrompt(snapshot.kind, snapshot.harness) && (lstatSync(target).nlink !== 1 || realpathSync(target) !== target)) throw new Error('Pi prompt identity changed after activation; rollback stopped.');
    if (isGooseRule(snapshot.kind, snapshot.harness)) readGooseHints(target);
    if (lstatSync(target).isSymbolicLink() || !statSync(target).isFile()) throw new Error(`Harness file changed after activation; rollback stopped: ${target}`);
    const currentBytes = snapshot.kind==='skill'&&snapshot.harness==='gemini'?geminiOwned?.contents:isCheckedSingleFile(snapshot.kind,snapshot.harness,snapshotScope)||openCodePluginState ? readGooseHints(target, 'Native managed definition') : winPost&&windowsPostRow&&'authority' in windowsPostRow?requireWindowsPost(target,windowsPostRow.authority):winPost?undefined:readFileSync(target);
    if (!currentBytes) throw new Error('Native definition disappeared before rollback.');
    const actual = createHash('sha256').update(currentBytes).digest('hex');
    if (actual !== file.afterSha256) {
      const original = file.existed ? createHash('sha256').update(Buffer.from(file.content ?? '', 'base64')).digest('hex') : undefined;
      if (actual !== original) throw new Error(`Harness file changed after activation; rollback stopped: ${target}`);
      continue;
    }
    if(isCheckedManagedRule(snapshot.kind,snapshot.harness,snapshotScope)&&file.existed&&Buffer.from(file.content??'','base64').equals(currentBytes)){
      // This transaction never changed the managed owner bytes. The exact
      // post-write identity and prior ACL were already required above; do
      // not replace that file merely to consume an idempotent receipt.
      if((statSync(target).mode&0o777)!==file.mode)throw new Error('Native managed rule mode changed after activation; rollback stopped.');
      unchangedManagedRules.push(file);
      continue;
    }
    if (isNamedExclusive(snapshot.kind, snapshot.harness) && file.existed) {
      // Identical-byte idempotent publication never rewrites an existing file.
      if (createHash('sha256').update(Buffer.from(file.content ?? '', 'base64')).digest('hex') !== actual) throw new Error('Invalid named-definition rollback record.');
      if(winPost){
        if(!windowsPostRow||!('authority' in windowsPostRow))throw new Error('Windows named rollback owner receipt is missing.');
        requireWindowsPost(target,windowsPostRow.authority);
        unchangedWindowsNamed.push(file);
      }
      continue;
    }
    if(winPost&&file.existed&&Buffer.from(file.content??'','base64').equals(currentBytes)){
      if((statSync(target).mode&0o777)!==file.mode)throw new Error('Native Windows unchanged definition mode changed before rollback.');
      unchangedWindowsChecked.push(file);
      continue;
    }
    restoreFiles.push(file);
  }
  if (snapshot.kind === 'skill'||openCodePluginState||openCodeStagedPlugin||openCodeNamed||cursorRule||isSharedInstructionWriter(snapshot.kind,snapshot.harness,snapshotScope)||windowsLegacyPlugin) { assertNativeWriter(writer,home,restoreLeaseTarget); if(sharedInstruction&&(managedRuleLeaseTarget(snapshot.harness,snapshot.homeDir,snapshotScope,snapshot.target)!==restoreLeaseTarget||managedRuleRelativePath(snapshot.harness,snapshot.homeDir,snapshotScope)!==snapshot.files[0]?.path))throw new Error('Managed instruction rollback destination changed.'); if(isSharedProjectInstructions(snapshot.kind,snapshot.harness,snapshotScope)&&(snapshot.target!==resolve(snapshot.homeDir)||snapshot.files[0]?.path!=='AGENTS.md'))throw new Error('Shared project instruction rollback target changed.'); if(isPiRule(snapshot.kind,snapshot.harness)&&(piRuleAuthority(snapshot.homeDir,snapshotScope)!==snapshot.target||piRuleDestination(snapshot.homeDir,snapshotScope)!==snapshot.files[0]?.path))throw new Error('Pi context rule rollback target changed.'); if(openCodeStagedPlugin) assertOpenCodeStagedPluginUnregistered(snapshot); if(openCodePluginState) assertOpenCodePluginStateRollback(snapshot,home); markNativeWriterMutation(writer); }
  const restoredWindows=new Map<string,WindowsPostAuthority>();
  for (const file of restoreFiles) {
    const target = resolve(snapshot.target, file.path);
    const capture=winPost?(owner:WindowsPostAuthority)=>{restoredWindows.set(target,owner);}:undefined;
    const windowsPostRow=winPost?.value.files.find(item=>item.path===file.path);
    const windowsExpected=windowsPostRow&&'authority' in windowsPostRow?windowsPostRow.authority:undefined;
    if(winPost&&publicationRecordPresent(target)){if(!windowsExpected)throw new Error('Windows native rollback post-write receipt missing.');requireWindowsPost(target,windowsExpected);}
    if(snapshot.kind==='skill'&&snapshot.harness==='gemini'){
      assertNativeWriter(writer,home,restoreLeaseTarget);
      const current=readGeminiManagedSkillFile(target);
      if(file.afterExists===false){if(current)throw new Error('Gemini removed skill file reappeared before rollback.');if(file.existed)writeGooseHints(target,undefined,Buffer.from(file.content??'','base64'),file.mode??0o600,'Gemini managed skill',false,false,file.windowsAcl,capture);}
      else{
        if(!current||createHash('sha256').update(current.contents).digest('hex')!==file.afterSha256||file.afterMode!==undefined&&current.nativeMode!==file.afterMode)throw new Error('Gemini skill owner bytes or mode changed before rollback.');
        if(file.existed)writeGooseHints(target,current.contents,Buffer.from(file.content??'','base64'),file.mode??0o600,'Gemini managed skill',false,false,file.windowsAcl,capture,windowsExpected);else{assertGeminiManagedSkillBytes(target,current.contents,current.nativeMode);if(windowsExpected)requireWindowsPost(target,windowsExpected);unlinkSync(target);}
      }
    }else if (openCodePluginState) {
      const current=windowsExpected?requireWindowsPost(target,windowsExpected):readGooseHints(target,'OpenCode plugin configuration');
      if(!current||createHash('sha256').update(current).digest('hex')!==file.afterSha256) throw new Error('OpenCode plugin configuration changed; rollback refused.');
      if(file.existed) writeGooseHints(target,current,Buffer.from(file.content??'','base64'),file.mode??0o600,'OpenCode plugin configuration',false,false,file.windowsAcl,capture,windowsExpected);
      else { verifyGooseHints(target,current,'OpenCode plugin configuration'); if(windowsExpected)requireWindowsPost(target,windowsExpected);unlinkSync(target); }
    } else if (isCheckedManagedRule(snapshot.kind,snapshot.harness,snapshotScope)) {
      const label = managedRuleLabel(snapshot.harness);
      if(isSharedProjectInstructions(snapshot.kind,snapshot.harness,snapshotScope)&&(snapshot.target!==resolve(snapshot.homeDir)||file.path!=='AGENTS.md'))throw new Error('Shared project instruction rollback target changed.');
      if(snapshot.harness==='pi'&&(piRuleAuthority(snapshot.homeDir,snapshotScope)!==snapshot.target||piRuleDestination(snapshot.homeDir,snapshotScope)!==file.path))throw new Error('Pi context rule rollback target changed.');
      if (snapshot.harness === 'codex' && file.path !== codexRuleDestination(snapshot.homeDir, snapshotScope)) throw new Error('Codex rule rollback target changed.');
      if (snapshot.harness === 'opencode' && file.path !== openCodeRuleDestination(resolve(snapshot.homeDir), snapshotScope)) throw new Error('OpenCode rule rollback target changed.');
      const current = windowsExpected?requireWindowsPost(target,windowsExpected):readGooseHints(target, label);
      if (!current || createHash('sha256').update(current).digest('hex') !== file.afterSha256) throw new Error(label + ' changed after activation; rollback stopped.');
      if (file.existed) writeGooseHints(target, current, Buffer.from(file.content ?? '', 'base64'), file.mode ?? 0o600, label,false,false,file.windowsAcl,capture,windowsExpected);
      else { verifyGooseHints(target, current, label); if(windowsExpected)requireWindowsPost(target,windowsExpected);unlinkSync(target); }
    } else if (isNamedExclusive(snapshot.kind, snapshot.harness)) {
      const label = namedLabel(snapshot.harness);
      if(cursorRule){assertNativeWriter(writer,home,restoreLeaseTarget);assertGooseRuleDirectory(snapshot.target,'Cursor project rule');}
      if(isOpenCodeNamed(snapshot.kind,snapshot.harness)){assertNativeWriter(writer,home,restoreLeaseTarget);assertOpenCodeNamedDestination(snapshot.kind,snapshot.homeDir,snapshotScope,snapshot.target,file.path);}
      if (isNativeWorkflow(snapshot.kind,snapshot.harness) && nativeCapabilityTarget(snapshot.kind,snapshot.harness,resolve(snapshot.homeDir),snapshotScope) !== snapshot.target) throw new Error(label + ' rollback target changed.');
      if (snapshot.harness === 'pi') {
        if (nativeCapabilityTarget(snapshot.kind,snapshot.harness,resolve(snapshot.homeDir),snapshotScope) !== snapshot.target) throw new Error('Pi prompt rollback target changed.');
        assertPiPromptDirectory(dirname(target));
      } else assertAntigravityRulePath(target, undefined, label, snapshot.harness === 'antigravity' ? 24000 : MAX_CAPABILITY_FILE_BYTES);
      const current = readGooseHints(target, label);
      if (!current || createHash('sha256').update(current).digest('hex') !== file.afterSha256) throw new Error(label + ' changed after activation; rollback stopped.');
      verifyGooseHints(target,current,label);
      if (!confirmedNamedIdentity) throw new Error('Named native definition physical identity is unavailable; rollback stopped.');
      if(winPost){if(!windowsExpected)throw new Error('Windows named rollback owner receipt is missing.');requireWindowsPost(target,windowsExpected);}
      else assertNamedIdentity(target,file.afterSha256,confirmedNamedIdentity);
      unlinkSync(target);
    } else if(winPost){
      const current=publicationRecordPresent(target)?windowsExpected?requireWindowsPost(target,windowsExpected):undefined:undefined;
      if(file.existed)writeGooseHints(target,current,Buffer.from(file.content??'','base64'),file.mode??0o600,'Native Windows definition',false,false,file.windowsAcl,capture,windowsExpected);
      else if(current){if(!windowsExpected)throw new Error('Windows native removal owner receipt missing.');requireWindowsPost(target,windowsExpected);unlinkSync(target);}
    } else if (file.existed) {
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, Buffer.from(file.content ?? '', 'base64'), { mode: file.mode ?? 0o600 });
    } else rmSync(target, { force: true });
  }
  for (const file of snapshot.files.filter(item => !item.existed)) {
    let current = dirname(resolve(snapshot.target, file.path));
    while (current.startsWith(`${resolve(snapshot.target)}${sep}`)) {
      try { rmdirSync(current); } catch { break; }
      current = dirname(current);
    }
  }
  if (publicationChange) {
    if (publicationChange.previous === undefined){if(winPost&&publicationRecordPresent(publicationChange.path))requireWindowsPost(publicationChange.path,winPost.value.publication!.authority,128*1024);rmSync(publicationChange.path,{force:true});}
    else if(winPost){
      const prior=publicationChange.windowsPrior;
      if(!prior||!windowsPrevious||!windowsPreviousReceipt||!winPost.value.publication)throw new Error('Windows prior manifest rollback owner receipt is missing.');
      const previousReceipt=assertWindowsPriorSkillAux(publicationChange.path,prior,windowsPrevious);
      const oldConfirmBytes=requireWindowsPost(previousReceipt.backup+'.confirmed',prior.confirmation,WINDOWS_WIRE_CONFIRM_MAX);
      const currentManifest=requireWindowsPost(publicationChange.path,winPost.value.publication.authority,128*1024);
      const restoredFiles=previousReceipt.confirmation.files.map(row=>{
        const native=resolve(snapshot.target,row.path);
        if(!publicationRecordPresent(native))return row;
        if(!('authority' in row))throw new Error('Windows previously absent owner file reappeared during rollback.');
        const restored=restoredWindows.get(native)??(()=>{const unchanged=winPost.value.files.find(file=>file.path===row.path);return unchanged&&'authority' in unchanged?unchanged.authority:undefined;})();
        if(!restored||restored.sha256!==row.authority.sha256||restored.aclSha256!==row.authority.aclSha256)throw new Error('Windows restored skill payload does not match previous actual write bytes/DACL.');
        requireWindowsPost(native,restored);
        return {path:row.path,authority:restored};
      });
      let restoredManifest:WindowsPostAuthority|undefined;
      writeGooseHints(publicationChange.path,currentManifest,Buffer.from(publicationChange.previous),0o600,'Managed Windows prior skill publication',false,false,prior.manifestAcl,owner=>{restoredManifest=owner;},winPost.value.publication.authority);
      if(!restoredManifest||restoredManifest.sha256!==prior.manifest.sha256||restoredManifest.aclSha256!==prior.manifest.aclSha256)throw new Error('Windows prior skill manifest restore readback failed.');
      requireWindowsPost(publicationChange.path,restoredManifest,128*1024);
      const refreshed:WindowsWireConfirmation={...previousReceipt.confirmation,files:restoredFiles,publication:{path:publicationChange.path,authority:restoredManifest}};
      requireWindowsPost(previousReceipt.backup,prior.backup,WINDOWS_WIRE_BACKUP_MAX);
      requireWindowsPost(previousReceipt.backup+'.confirmed',prior.confirmation,WINDOWS_WIRE_CONFIRM_MAX);
      writeGooseHints(previousReceipt.backup+'.confirmed',oldConfirmBytes,Buffer.from(JSON.stringify(refreshed)),0o600,'Windows prior skill owner confirmation',false,false,prior.confirmationAcl,undefined,prior.confirmation);
      windowsManifestConfirmation(publicationChange.path,windowsPrevious,publicationChange.previous);
    }else {
      const temporary = `${publicationChange.path}.${randomUUID()}.tmp`;
      writeFileSync(temporary, publicationChange.previous, { mode: 0o600, flag: 'wx' });
      renameSync(temporary, publicationChange.path);
    }
    if (publicationChange.legacyPath) {
      if (publicationChange.legacyPrevious === undefined) rmSync(publicationChange.legacyPath, { force: true });
      else {
        const temporary = `${publicationChange.legacyPath}.${randomUUID()}.tmp`;
        writeFileSync(temporary, publicationChange.legacyPrevious, { mode: 0o600, flag: 'wx' });
        renameSync(temporary, publicationChange.legacyPath);
      }
    }
  }
  for(const file of unchangedManagedRules){
    const target=resolve(snapshot.target,file.path);
    const expected=Buffer.from(file.content??'','base64');
    verifyGooseHints(target,expected,managedRuleLabel(snapshot.harness));
    requireWindowsAclReceipt(target,file.windowsAcl);
    if((statSync(target).mode&0o777)!==file.mode)throw new Error('Native managed rule mode changed before receipt retirement.');
    if(winPost){const row=winPost.value.files.find(item=>item.path===file.path);if(!row||!('authority' in row))throw new Error('Windows native rollback post-write receipt missing.');requireWindowsPost(target,row.authority);}
  }
  for(const file of unchangedWindowsNamed){
    const target=resolve(snapshot.target,file.path);
    const row=winPost?.value.files.find(item=>item.path===file.path);
    if(!row||!('authority' in row))throw new Error('Windows named rollback owner receipt is missing.');
    requireWindowsPost(target,row.authority);
  }
  for(const file of unchangedWindowsChecked){
    const target=resolve(snapshot.target,file.path);
    const row=winPost?.value.files.find(item=>item.path===file.path);
    if(!row||!('authority' in row))throw new Error('Windows native rollback post-write receipt missing.');
    requireWindowsAclReceipt(target,file.windowsAcl);
    if((statSync(target).mode&0o777)!==file.mode)throw new Error('Native Windows checked definition mode changed before receipt retirement.');
    requireWindowsPost(target,row.authority);
  }
  if(winBackup&&winPost){
    requireWindowsPost(backup,winBackup.authority,WINDOWS_WIRE_BACKUP_MAX);
    requireWindowsPost(backup+'.confirmed',winPost.authority,WINDOWS_WIRE_CONFIRM_MAX);
    unlinkSync(backup+'.confirmed');
    requireWindowsPost(backup,winBackup.authority,WINDOWS_WIRE_BACKUP_MAX);
    unlinkSync(backup);
  }else{rmSync(backup,{force:true});rmSync(backup+'.confirmed',{force:true});}
  return { transaction, restored: snapshot.files.length };
}

export function capabilityStatus(registry: Registry = readRegistry()): { id: string; kind: CapabilityKind; name: string; trusted: boolean; activationApproved: boolean; referenceOnly:boolean; targets: Record<NativeHarness, string> }[] {
  const rows = registry.capabilities.map(item => ({ id: item.id, kind: item.kind, name: item.name,referenceOnly:isReviewedRuleReference(item), trusted: !isReviewedRuleReference(item)&&item.packageFormatVersion===2 && item.runtimeTrust === 'trusted' && item.trustHash === item.sha256, activationApproved: !isReviewedRuleReference(item)&&item.packageFormatVersion===2 && capabilityActivationCurrent(item) }));
  rows.push(...registry.skills.map(item => ({ id: item.id, kind: 'skill' as const, name: item.name, referenceOnly:false, trusted: runtimeEligibility(registry, item).eligible, activationApproved: runtimeEligibility(registry, item).eligible })));
  return rows.map(item => ({ ...item, targets: Object.fromEntries((Object.keys(nativeRoots) as NativeHarness[]).map(harness => [harness, item.referenceOnly?'reference-only':capabilitySupport(item.kind, harness)])) as Record<NativeHarness, string> }));
}

export function searchCapabilities(query: string, registry: Registry = readRegistry()): ReturnType<typeof capabilityStatus> {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return capabilityStatus(registry).filter(item => {
    const source = `${item.kind} ${item.name} ${registry.capabilities.find(capability => capability.id === item.id)?.description ?? registry.skills.find(skill => skill.id === item.id)?.description ?? ''}`.toLowerCase();
    return terms.every(term => source.includes(term));
  });
}

type PluginPackageIntegrity = 'valid' | 'changed' | 'not-installed';
type PluginRegistration = 'configured' | 'not-configured' | 'not-qualified';
function pluginPackageIntegrity(item: CapabilityRecord, harness: NativeHarness, homeDir: string): PluginPackageIntegrity {
  const relativeRoot = nativeRoots[harness].plugin;
  if (!relativeRoot) return 'not-installed';
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.name)) return 'changed';
  const root = join(resolve(homeDir),relativeRoot,item.name);
  try {
    const stat=lstatSync(root);
    if (!stat.isDirectory()||stat.isSymbolicLink()||realpathSync(root)!==root) return 'changed';
    return item.packageFormatVersion===2&&packageFiles(root,2).sha256===item.sha256?'valid':'changed';
  } catch(error) { return (error as NodeJS.ErrnoException).code==='ENOENT'?'not-installed':'changed'; }
}

// V1 local plugins use the singular plugin array. A nested staged module is
// not auto-discovered by the host's immediate-file glob.
function openCodePluginLeaseTarget(homeDir:string,scope:WiringScope='global'):string {
  return resolve(homeDir,scope==='project'?'.opencode':'.config/opencode');
}
function assertStaticOpenCodePluginConfig(source:string):void {
  // Native V1 substitutes over the full raw config before JSON parsing,
  // including unescaped environment expansion in unrelated fields or keys.
  // Do not query environment values or open referenced files.
  if(source.includes('{env:')||source.includes('{file:')) throw new Error('OpenCode dynamic configuration cannot be safely qualified for local plugin changes; explicit owner review is required.');
}
function checkedOpenCodePluginReference(spec:unknown,configDirectory:string):{name:string;path?:string} {
  const name=typeof spec==='string'?spec:Array.isArray(spec)&&spec.length===2&&typeof spec[0]==='string'&&spec[1]&&typeof spec[1]==='object'&&!Array.isArray(spec[1])?spec[0]:undefined;
  if(name===undefined||!name.trim()) throw new Error('OpenCode plugin reference is malformed.');
  // The host substitutes native tokens before parsing. Do not query their
  // environment values or open their file targets, even in unrelated options.
  const text=JSON.stringify(spec);
  if(text.includes('{env:')||text.includes('{file:')||text.includes('${')) throw new Error('OpenCode dynamic plugin reference cannot be safely resolved; explicit owner review is required.');
  if(!(name.startsWith('file://')||name.startsWith('.')||isAbsolute(name)||/^[A-Za-z]:[\\/]/.test(name))) return {name};
  let path:string;
  try {
    if(/^[A-Za-z]:[\\/]/.test(name)&&!isAbsolute(name)) throw new Error('foreign absolute path');
    path=name.startsWith('file://')?resolve(fileURLToPath(name)):resolve(configDirectory,name);
  } catch { throw new Error('OpenCode local plugin reference is malformed or unresolved.'); }
  try {
    assertGooseRuleDirectory(dirname(path),'OpenCode local plugin reference');
    const row=lstatSync(path);
    if(!row.isFile()||row.isSymbolicLink()||row.nlink!==1||realpathSync(path)!==path) throw new Error('linked or unresolved');
  } catch { throw new Error('OpenCode local plugin reference is linked, ambiguous or unresolved; explicit owner review is required.'); }
  return {name,path};
}
function openCodeV1PluginAuthority(item:CapabilityRecord,homeDir:string,env:NodeJS.ProcessEnv) {
  if(env.HARNESS_BUDDY_OPENCODE_SCHEMA!=='v1') throw new Error('OpenCode plugin registration requires explicit V1 schema selection.');
  if(env.OPENCODE_CONFIG||env.OPENCODE_CONFIG_DIR||env.OPENCODE_CONFIG_CONTENT!==undefined||
    (env.XDG_CONFIG_HOME&&resolve(env.XDG_CONFIG_HOME)!==resolve(homeDir,'.config'))) throw new Error('OpenCode custom configuration is not supported by this local plugin registration.');
  const target=openCodePluginLeaseTarget(homeDir);
  assertGooseRuleDirectory(target,'OpenCode plugin configuration');
  const root=join(target,'plugins',item.name);
  assertGooseRuleDirectory(root,'OpenCode plugin package');
  const file=item.files.length===1?item.files[0]:undefined;
  if(!file||!/^index\.(?:js|ts)$/.test(file.path)||readdirSync(root).length!==1||pluginPackageIntegrity(item,'opencode',homeDir)!=='valid') throw new Error('OpenCode local plugin requires one exact approved index.js or index.ts module.');
  const modulePath=join(root,file.path);
  if(createHash('sha256').update(readBoundedCapabilityFile(modulePath,true).contents).digest('hex')!==file.sha256) throw new Error('OpenCode local plugin module changed.');
  for(const alternate of ['opencode.jsonc','config.json']) {
    try { lstatSync(join(target,alternate)); } catch(error) { if((error as NodeJS.ErrnoException).code==='ENOENT') continue; throw error; }
    throw new Error('OpenCode alternative configuration exists; local plugin registration requires explicit review.');
  }
  const configPath=join(target,'opencode.json');
  const previous=readGooseHints(configPath,'OpenCode plugin configuration');
  const source=previous===undefined?'{}':new TextDecoder('utf-8',{fatal:true}).decode(previous);
  assertStaticOpenCodePluginConfig(source);
  let data:Record<string,unknown>;
  try { JSON.parse(source); data=parseJsoncObject(source,'OpenCode V1 plugin'); } catch { throw new Error('OpenCode plugin configuration is malformed.'); }
  if(data.mcp&&typeof data.mcp==='object'&&Object.hasOwn(data.mcp,'servers')) throw new Error('OpenCode V2 nested configuration cannot be edited by the V1 plugin adapter.');
  if(Object.hasOwn(data,'plugins')) throw new Error('OpenCode legacy plural plugin configuration is unsupported; no automatic migration was performed.');
  const specs=Object.hasOwn(data,'plugin')?data.plugin:[];
  if(!Array.isArray(specs)||specs.some(spec=>!(typeof spec==='string'||(Array.isArray(spec)&&spec.length===2&&typeof spec[0]==='string'&&spec[1]&&typeof spec[1]==='object'&&!Array.isArray(spec[1]))))) throw new Error('OpenCode V1 plugin list is malformed.');
  const entry=pathToFileURL(modulePath).href;
  let configured=false;
  for(const spec of specs) {
    const reference=checkedOpenCodePluginReference(spec,target);
    const name=reference.name;
    const alias=reference.path===modulePath;
    if(name===entry&&typeof spec==='string') {
      if(configured) throw new Error('OpenCode local plugin reference is duplicated.');
      configured=true;
    } else if(alias) throw new Error('OpenCode plugin uses another reference or options for the exact module; explicit owner review is required.');
  }
  return {target,configPath,entry,previous,specs:specs as unknown[],configured,mode:previous===undefined?0o600:lstatSync(configPath).mode&0o777};
}
// Check the known selected config only, never infer effective host runtime
// from it. Custom config/alternative authority requires explicit review.
function assertOpenCodeStagedPluginUnregistered(snapshot:Pick<WiringSnapshot,'id'|'target'|'homeDir'|'scope'>):void {
  const match=/^plugin--([a-z0-9]+(?:-[a-z0-9]+)*)--[a-f0-9]{16}$/.exec(snapshot.id);
  if(!match) throw new Error('OpenCode plugin rollback owner is malformed.');
  const scope=snapshot.scope==='project'?'project':'global';
  const base=resolve(snapshot.homeDir);
  const env=selectedHostEnvironment(base);
  if(env.OPENCODE_CONFIG||env.OPENCODE_CONFIG_DIR||env.OPENCODE_CONFIG_CONTENT!==undefined||
    (env.XDG_CONFIG_HOME&&resolve(env.XDG_CONFIG_HOME)!==resolve(base,'.config'))) throw new Error('OpenCode custom configuration needs explicit review before staged plugin rollback.');
  const root=join(snapshot.target,match[1]!);
  const configRoot=scope==='project'?resolve(base,'.opencode'):resolve(base,'.config/opencode');
  const configPaths=scope==='project'?[join(base,'opencode.json'),join(base,'opencode.jsonc'),join(configRoot,'opencode.json'),join(configRoot,'opencode.jsonc')]:[join(configRoot,'opencode.json'),join(configRoot,'opencode.jsonc'),join(configRoot,'config.json')];
  for(const path of configPaths) {
    const bytes=readGooseHints(path,'OpenCode plugin configuration');
    if(!bytes) continue;
    const source=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    assertStaticOpenCodePluginConfig(source);
    let config:Record<string,unknown>;
    try { if(path.endsWith('.json')) JSON.parse(source); config=parseJsoncObject(source,'OpenCode plugin'); } catch { throw new Error('OpenCode plugin configuration is malformed; staged rollback refused.'); }
    if(Object.hasOwn(config,'plugins')) throw new Error('OpenCode alternate plugin configuration must be reviewed before staged rollback.');
    const specs=Object.hasOwn(config,'plugin')?config.plugin:[];
    if(!Array.isArray(specs)) throw new Error('OpenCode plugin list is malformed; staged rollback refused.');
    for(const spec of specs) {
      const candidate=checkedOpenCodePluginReference(spec,dirname(path)).path;
      if(candidate===root||candidate?.startsWith(root+sep)) throw new Error('OpenCode plugin is still configured; remove the exact registration before rolling back its staged package.');
    }
  }
}

function assertOpenCodePluginStateRollback(snapshot:WiringSnapshot,home:string):void {
  const registration=snapshot.pluginRegistration;
  const file=snapshot.files[0];
  const item=readRegistry(home,true).capabilities.find(row=>row.id===snapshot.id);
  if(!registration||!file||!item||item.kind!=='plugin'||item.sha256!==registration.packageSha256||typeof registration.configured!=='boolean'||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.name)||item.files.length!==1||!/^index\.(?:js|ts)$/.test(item.files[0]!.path)) throw new Error('OpenCode legacy or changed plugin rollback authority needs explicit review.');
  const expected=pathToFileURL(join(snapshot.target,'plugins',item.name,item.files[0]!.path)).href;
  if(registration.entry!==expected) throw new Error('OpenCode plugin rollback entry is not the exact staged module.');
  const priorSource=file.existed?new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(file.content??'','base64')):'{}';
  assertStaticOpenCodePluginConfig(priorSource);
  const prior=parseJsoncObject(priorSource,'OpenCode plugin rollback');
  const specs=prior.plugin??[];
  if(!Array.isArray(specs)||Object.hasOwn(prior,'plugins')||specs.filter(spec=>spec===expected).length!==(registration.configured?0:1)) throw new Error('OpenCode plugin rollback prior declaration is not the recorded opposite state.');
  // A rollback of disable would activate executable code again. Recheck
  // exact current trust, permission contract and native staged bytes.
  if(!registration.configured) {
    const verified=inspectCapability(item.id,home,true).capability;
    if(verified.runtimeTrust!=='trusted'||verified.trustHash!==verified.sha256||!capabilityActivationCurrent(verified,'opencode')||pluginPackageIntegrity(verified,'opencode',snapshot.homeDir)!=='valid') throw new Error('OpenCode plugin reactivation rollback needs current exact trust, permission approval and staged bytes.');
    // Check linked/extra staged files, explicit alternate config and native
    // declaration again. The saved V1 receipt identifies this config schema,
    // not the installed host version or execution.
    const env=selectedHostEnvironment(snapshot.homeDir);
    if(env.HARNESS_BUDDY_OPENCODE_SCHEMA!==undefined&&env.HARNESS_BUDDY_OPENCODE_SCHEMA!=='v1') throw new Error('OpenCode current explicit schema conflicts with the V1 rollback receipt.');
    openCodeV1PluginAuthority(verified,snapshot.homeDir,{...env,HARNESS_BUDDY_OPENCODE_SCHEMA:'v1'});
  }
}

type PluginHostState={packageIntegrity:PluginPackageIntegrity; registration:PluginRegistration; activationApproved:boolean; runtimeObserved:false};
export type OpenCodePluginScopedStatus=Readonly<{id:string;name:string;scope:OpenCodePluginScope;targetPath:string;evidence:OpenCodePluginLifecycleEvidence;trusted:boolean;activationApproved:boolean}>;

/** Report local OpenCode package evidence for exactly one selected scope.
 * Config and host state remain unobserved: this adapter has no authenticated
 * OpenCode server-plugin ID readback. No config is parsed or modified here. */
export function openCodePluginScopedStatus(scope:OpenCodePluginScope,baseDir:string,home=dataHome(),env:NodeJS.ProcessEnv=selectedHostEnvironment(baseDir)):OpenCodePluginScopedStatus[]{
  if(scope!=='global'&&scope!=='project')throw new Error('OpenCode plugin status requires explicit global or project scope.');
  if(env.OPENCODE_CONFIG||env.OPENCODE_CONFIG_DIR||env.OPENCODE_CONFIG_CONTENT!==undefined)throw new Error('OpenCode custom or inline configuration has no qualified scoped plugin target; status is unavailable.');
  const base=resolve(baseDir);
  const baseStat=lstatSync(base);
  if(!baseStat.isDirectory()||baseStat.isSymbolicLink()||realpathSync(base)!==base)throw new Error('OpenCode status base must be an existing canonical directory.');
  const configRoot=scope==='global'?openCodeGlobalConfigRoot(base,env):resolve(base,'.opencode');
  const rows=readRegistry(home).capabilities.filter(item=>item.kind==='plugin');
  return rows.map(item=>{
    if(!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.name))throw new Error('OpenCode plugin name is not a safe native path segment.');
    const installRoot=resolve(configRoot,'plugins',item.name);
    const resolution=resolveOpenCodePluginTarget([{scope,path:installRoot}],scope);
    if(resolution.status!=='resolved')throw new Error(`OpenCode plugin scope could not be resolved: ${resolution.reason}.`);
    assertNoSymlinkPath(parse(configRoot).root,installRoot);
    let installed: {targetPath:string;packageName:string;packageSha256:string}|null=null;
    try{
      const stat=lstatSync(installRoot);
      if(!stat.isDirectory()||stat.isSymbolicLink()||realpathSync(installRoot)!==installRoot)throw new Error('OpenCode installed plugin path is linked or non-regular.');
      installed={targetPath:installRoot,packageName:item.name,packageSha256:packageFiles(installRoot,2).sha256};
    }catch(error){
      if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
    }
    const evidence=classifyOpenCodePluginEvidence({
      target:resolution.target,
      packageName:item.name,
      packageSha256:item.sha256,
      registration:{packageName:item.name,packageSha256:item.sha256},
      installed,
    });
    return Object.freeze({id:item.id,name:item.name,scope,targetPath:installRoot,evidence,
      trusted:item.packageFormatVersion===2&&item.runtimeTrust==='trusted'&&item.trustHash===item.sha256,
      activationApproved:item.packageFormatVersion===2&&capabilityActivationCurrent(item,'opencode')});
  });
}

export function pluginStatus(home=dataHome(),homeDir=process.env.HOME??process.env.USERPROFILE??homedir(),env:NodeJS.ProcessEnv=selectedHostEnvironment(homeDir)): {id:string;name:string;trusted:boolean;activationApproved:boolean;installed:boolean;integrity:PluginPackageIntegrity;targets:Record<NativeHarness,string>;hostStates:Record<NativeHarness,PluginHostState>}[] {
  return readRegistry(home).capabilities.filter(item=>item.kind==='plugin').map(item=>{
    const hostStates=Object.fromEntries((Object.keys(nativeRoots) as NativeHarness[]).map(harness=>{
      const packageIntegrity=pluginPackageIntegrity(item,harness,homeDir);
      let registration:PluginRegistration='not-qualified';
      if(harness==='opencode'&&packageIntegrity==='valid') {
        try { registration=openCodeV1PluginAuthority(item,homeDir,env).configured?'configured':'not-configured'; } catch { /* No inferred registration or runtime. */ }
      }
      return [harness,{packageIntegrity,registration,activationApproved:capabilityActivationCurrent(item,harness),runtimeObserved:false}];
    })) as Record<NativeHarness,PluginHostState>;
    const installed=Object.values(hostStates).some(state=>state.packageIntegrity==='valid');
    const integrity:PluginPackageIntegrity=installed?'valid':Object.values(hostStates).some(state=>state.packageIntegrity==='changed')?'changed':'not-installed';
    return {id:item.id,name:item.name,trusted:item.packageFormatVersion===2&&item.runtimeTrust==='trusted'&&item.trustHash===item.sha256,activationApproved:item.packageFormatVersion===2&&capabilityActivationCurrent(item),installed,integrity,hostStates,targets:Object.fromEntries((Object.keys(nativeRoots) as NativeHarness[]).map(harness=>[harness,capabilitySupport('plugin',harness)])) as Record<NativeHarness,string>};
  });
}

export function discoverPlugins(home = dataHome(), homeDir = process.env.HOME ?? process.env.USERPROFILE ?? homedir()): { harness: NativeHarness; name: string; path: string; registered: boolean }[] {
  const registry = readRegistry(home);
  const result: { harness: NativeHarness; name: string; path: string; registered: boolean }[] = [];
  for (const harness of ['claude', 'gemini', 'opencode', 'antigravity', 'codex', 'cursor', 'pi', 'goose'] as const) {
    const root = join(resolve(homeDir), nativeRoots[harness].plugin!);
    if (!existsSync(root) || lstatSync(root).isSymbolicLink() || !lstatSync(root).isDirectory()) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const dir = join(root, entry.name);
      if (harness === 'claude' && !existsSync(join(dir, '.claude-plugin', 'plugin.json'))) continue;
      if (harness === 'gemini' && !existsSync(join(dir, 'gemini-extension.json'))) continue;
      if (harness === 'antigravity' && !existsSync(join(dir, 'plugin.json')) && !existsSync(join(dir, '.antigravity-plugin', 'plugin.json'))) continue;
      if (harness === 'codex' && !existsSync(join(dir, 'plugin.json')) && !existsSync(join(dir, '.codex-plugin', 'plugin.json'))) continue;
      if (harness === 'cursor' && !existsSync(join(dir, 'plugin.json')) && !existsSync(join(dir, '.cursor-plugin', 'plugin.json'))) continue;
      result.push({ harness, name: entry.name, path: dir, registered: registry.capabilities.some(item => item.kind === 'plugin' && item.name === entry.name) });
    }
  }
  return result;
}

export function setPluginEnabled(id: string, harness: NativeHarness, enabled: boolean, home = dataHome(), homeDir = process.env.HOME ?? process.env.USERPROFILE ?? homedir(), env: NodeJS.ProcessEnv = process.env, cliPath: string = harness): { id: string; harness: NativeHarness; enabled: boolean; output: string; transaction?: string; configurationStatus?: 'configured'|'not-configured'; runtimeObserved?: false } {
  const { capability } = inspectCapability(id, home);
  if (capability.kind !== 'plugin') throw new Error('Plugin lifecycle actions require a plugin capability.');
  if (!harnessAdapterEnabled(harness) || pluginPackageIntegrity(capability,harness,homeDir)!=='valid') throw new Error('Plugin must be wired with matching content for this exact host before changing its enabled state.');
  if (enabled && (capability.runtimeTrust !== 'trusted' || capability.trustHash !== capability.sha256 || !capabilityActivationCurrent(capability,harness))) throw new Error('Enabling a plugin requires exact-hash trust and activation approval.');
  const action = enabled ? 'enable' : 'disable';
  if (harness === 'opencode') {
    const target=openCodePluginLeaseTarget(homeDir);
    // Validate before taking an absolute-path lease or creating any parent.
    openCodeV1PluginAuthority(capability,homeDir,env);
    return withNativeWriter(home,target,'opencode-v1-plugin-state',writer=>{
      const current=inspectCapability(id,home,true).capability;
      if(enabled&&(current.runtimeTrust!=='trusted'||current.trustHash!==current.sha256||!capabilityActivationCurrent(current,harness))) throw new Error('Enabling a plugin requires exact-hash trust and activation approval.');
      const authority=openCodeV1PluginAuthority(current,homeDir,env);
      const result={id,harness:'opencode' as const,enabled,configurationStatus:enabled?'configured' as const:'not-configured' as const,runtimeObserved:false as const};
      if(authority.configured===enabled) return {...result,output:'Exact local OpenCode V1 registration unchanged; runtime not observed.'};
      const next=enabled?[...authority.specs,authority.entry]:authority.specs.filter(spec=>spec!==authority.entry);
      const text=patchJsoncTopLevelKey(authority.previous?.toString('utf8')??'{}','plugin',next);
      JSON.parse(text);
      const content=Buffer.from(text.endsWith('\n')?text:text+'\n');
      const transaction=randomUUID();
      const backupDir=join(home,'backups');
      assertGooseRuleDirectory(backupDir,'OpenCode plugin backup');
      ensureWindowsPrivateDirectory(backupDir);
      mkdirSync(backupDir,{recursive:true,mode:0o700});
      const snapshot:WiringSnapshot={version:1,id,kind:'plugin',harness,homeDir:resolve(homeDir),target,createdAt:new Date().toISOString(),operation:'plugin-state',pluginRegistration:{entry:authority.entry,configured:enabled,packageSha256:current.sha256},
        files:[{path:'opencode.json',existed:authority.previous!==undefined,...(authority.previous===undefined?{}:{content:authority.previous.toString('base64'),mode:authority.mode,...windowsAclReceipt(authority.configPath)}),afterSha256:createHash('sha256').update(content).digest('hex')}]};
      writePrivateNewFile(join(backupDir,'capability-wire-'+transaction+'.json'),JSON.stringify(snapshot,null,2)+'\n');
      const fresh=openCodeV1PluginAuthority(current,homeDir,env);
      const sameBytes=authority.previous===undefined?fresh.previous===undefined:fresh.previous?.equals(authority.previous);
      if(fresh.entry!==authority.entry||fresh.configured!==authority.configured||!sameBytes) throw new Error('OpenCode plugin configuration changed after preview.');
      markNativeWriterMutation(writer);
      const written=new Map<string,WindowsPostAuthority>();
      writeGooseHints(authority.configPath,authority.previous,content,authority.mode,'OpenCode plugin configuration',false,false,snapshot.files[0]?.windowsAcl,process.platform==='win32'?owner=>{written.set(authority.configPath,owner);}:undefined);
      const verified=openCodeV1PluginAuthority(current,homeDir,env);
      if(verified.configured!==enabled||!verified.previous?.equals(content)) throw new Error('OpenCode native registration readback failed.');
      if(process.platform==='win32')writeWindowsConfirmation(join(backupDir,'capability-wire-'+transaction+'.json'),snapshot,written);
      return {...result,output:'Exact local OpenCode V1 registration updated; runtime not observed.',transaction};
    });
  }
  if(process.platform==='win32'&&(harness==='codex'||harness==='antigravity')){
    const target=resolve(homeDir,harness==='codex'?'.codex':'.gemini/config');
    const name=harness==='codex'?'config.toml':'config.json',configPath=join(target,name);
    assertNoSymlinkPath(resolve(homeDir),target);
    return withNativeWriter(home,target,'windows-plugin-state',writer=>{
      const fresh=inspectCapability(id,home,true).capability;
      if(!harnessAdapterEnabled(harness)||pluginPackageIntegrity(fresh,harness,homeDir)!=='valid'||enabled&&(fresh.runtimeTrust!=='trusted'||fresh.trustHash!==fresh.sha256||!capabilityActivationCurrent(fresh,harness)))throw new Error('Windows plugin approval or exact native package changed.');
      const prior=readGooseHints(configPath,'Windows native plugin configuration');
      const mode=prior?statSync(configPath).mode&0o777:0o600;
      let content:Buffer;
      if(harness==='codex')content=Buffer.from(toggleCodexTomlPlugin(prior?new TextDecoder('utf-8',{fatal:true}).decode(prior):'',fresh.name,enabled));
      else{
        const current=prior?record(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(prior)) as unknown,'Antigravity configuration'):{};
        const plugins=record(current.plugins??{},'Antigravity plugin configuration'),existing=plugins[fresh.name];
        const nextEntry=existing&&typeof existing==='object'&&!Array.isArray(existing)?{...(existing as Record<string,unknown>),enabled}:{enabled};
        current.plugins={...plugins,[fresh.name]:nextEntry};content=Buffer.from(JSON.stringify(current,null,2)+'\n');
      }
      const transaction=randomUUID(),backupDir=join(home,'backups'),backup=join(backupDir,'capability-wire-'+transaction+'.json');
      ensureWindowsPrivateDirectory(backupDir);
      const snapshot:WiringSnapshot={version:1,id,kind:'plugin',harness,homeDir:resolve(homeDir),target,createdAt:new Date().toISOString(),operation:'plugin-state',files:[{path:name,existed:prior!==undefined,...(prior?{content:prior.toString('base64'),mode,...windowsAclReceipt(configPath)}:{}),afterSha256:shaBytes(content)}]};
      writePrivateNewFile(backup,JSON.stringify(snapshot,null,2)+'\n');
      assertNativeWriter(writer,home,target);markNativeWriterMutation(writer);
      const written=new Map<string,WindowsPostAuthority>();
      writeGooseHints(configPath,prior,content,mode,'Windows native plugin configuration',false,false,snapshot.files[0]?.windowsAcl,owner=>{written.set(configPath,owner);});
      writeWindowsConfirmation(backup,snapshot,written);
      return {id,harness,enabled,output:'Exact local Windows plugin configuration updated; runtime not observed.',transaction,runtimeObserved:false as const};
    });
  }
  if (harness === 'antigravity') {
    const target = resolve(homeDir, '.gemini/config');
    assertNoSymlinkPath(resolve(homeDir), target);
    const configPath = join(target, 'config.json');
    const current = readJsonObject(configPath);
    const pluginsMap = record(current.plugins ?? {}, 'Antigravity plugin configuration');
    const existingPlugin = pluginsMap[capability.name];
    const nextEntry = existingPlugin && typeof existingPlugin === 'object' && !Array.isArray(existingPlugin)
      ? { ...(existingPlugin as Record<string, unknown>), enabled }
      : { enabled };
    current.plugins = { ...pluginsMap, [capability.name]: nextEntry };
    const content = `${JSON.stringify(current, null, 2)}\n`;
    const transaction = randomUUID();
    const backupDir = join(home, 'backups');
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const snapshot: WiringSnapshot = {
      version: 1, id, kind: 'plugin', harness, homeDir: resolve(homeDir), target, createdAt: new Date().toISOString(), operation: 'plugin-state',
      files: [{ path: 'config.json', existed: existsSync(configPath), ...(existsSync(configPath) ? { content: readFileSync(configPath).toString('base64'), mode: statSync(configPath).mode & 0o777 } : {}), afterSha256: createHash('sha256').update(content).digest('hex') }]
    };
    writeFileSync(join(backupDir, `capability-wire-${transaction}.json`), `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    try {
      mkdirSync(target, { recursive: true, mode: 0o700 });
      writeFileSync(configPath, content, { mode: 0o600 });
    } catch (error) {
      restoreWiring(transaction, home, resolve(homeDir));
      throw error;
    }
    return { id, harness, enabled, output: `Updated ${configPath}`, transaction };
  }
  if (harness === 'codex') {
    const target = resolve(homeDir, '.codex');
    assertNoSymlinkPath(resolve(homeDir), target);
    const configPath = join(target, 'config.toml');
    const existed = existsSync(configPath);
    if (existed && lstatSync(configPath).isSymbolicLink()) throw new Error(`Refusing to modify symlinked Codex config: ${configPath}`);
    const existingText = existed ? readFileSync(configPath, 'utf8') : '';
    const nextText = toggleCodexTomlPlugin(existingText, capability.name, enabled);
    const transaction = randomUUID();
    const backupDir = join(home, 'backups');
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const snapshot: WiringSnapshot = {
      version: 1, id, kind: 'plugin', harness, homeDir: resolve(homeDir), target, createdAt: new Date().toISOString(), operation: 'plugin-state',
      files: [{ path: 'config.toml', existed, ...(existed ? { content: readFileSync(configPath).toString('base64'), mode: statSync(configPath).mode & 0o777 } : {}), afterSha256: createHash('sha256').update(nextText).digest('hex') }]
    };
    writeFileSync(join(backupDir, `capability-wire-${transaction}.json`), `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    try {
      mkdirSync(target, { recursive: true, mode: 0o700 });
      writeFileSync(configPath, nextText, { mode: 0o600 });
    } catch (error) {
      restoreWiring(transaction, home, resolve(homeDir));
      throw error;
    }
    return { id, harness, enabled, output: `Updated ${configPath}`, transaction };
  }
  const args = harness === 'claude'
    ? ['plugin', action, `${capability.name}@skills-dir`, '--scope', 'user']
    : harness === 'gemini'
      ? ['extensions', action, capability.name, '--scope', 'user']
      : undefined;
  if (!args) throw new Error(`Native plugin ${action} is not implemented for ${harness}.`);
  runNativeHostMutation(cliPath,args,env);
  return {id,harness,enabled,output:'Native plugin '+action+' command completed; host runtime observation not established.',runtimeObserved:false};
}
