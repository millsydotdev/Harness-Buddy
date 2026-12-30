import { isAbsolute } from 'node:path';

export type OpenCodePluginScope = 'global' | 'project';
export type OpenCodePluginTarget = Readonly<{ scope: OpenCodePluginScope; path: string }>;
export type OpenCodePluginTargetResolution =
  | Readonly<{ status: 'resolved'; target: OpenCodePluginTarget }>
  | Readonly<{ status: 'refused'; reason: 'scope-required' | 'no-target' | 'ambiguous-target' | 'invalid-target' }>;

/** Resolve only among targets supplied by the existing native path resolver.
 * This helper performs no path discovery, filesystem access, or mutation. */
export function resolveOpenCodePluginTarget(
  targets: readonly OpenCodePluginTarget[],
  requestedScope?: OpenCodePluginScope,
): OpenCodePluginTargetResolution {
  if (!Array.isArray(targets)) return { status: 'refused', reason: 'invalid-target' };
  if (requestedScope === undefined) return { status: 'refused', reason: 'scope-required' };
  if (requestedScope !== 'global' && requestedScope !== 'project') return { status: 'refused', reason: 'invalid-target' };
  if (targets.some(target => !target || (target.scope !== 'global' && target.scope !== 'project') ||
      typeof target.path !== 'string' || !isAbsolute(target.path))) {
    return { status: 'refused', reason: 'invalid-target' };
  }
  const candidates = targets.filter(target => target.scope === requestedScope);
  if (candidates.length === 0) return { status: 'refused', reason: 'no-target' };
  if (candidates.length !== 1) return { status: 'refused', reason: 'ambiguous-target' };
  return { status: 'resolved', target: Object.freeze({ ...candidates[0]! }) };
}

export type OpenCodePluginAssociationEvidence = Readonly<{
  packageName: string;
  packageSha256: string;
  serverPluginId: string;
  source: 'host-readback';
}>;
export type OpenCodePluginRegistration = Readonly<{ packageName: string; packageSha256: string }>;
export type OpenCodePluginInstalledEvidence = Readonly<{ targetPath: string; packageName: string; packageSha256: string }>;
export type OpenCodePluginConfigEvidence = Readonly<{
  targetPath: string;
  packageName: string;
  serverPluginId: string;
  enabled: boolean;
}>;
export type OpenCodePluginHostEvidence = Readonly<{
  targetPath: string;
  packageName: string;
  packageSha256: string;
  serverPluginId: string;
  state: 'loaded' | 'not-loaded';
}>;
export type PluginEvidenceState = 'confirmed' | 'absent' | 'mismatch' | 'unobserved';
export type PluginConfigEvidenceState = 'enabled' | 'disabled' | 'mismatch' | 'unverified' | 'unobserved';
export type PluginHostEvidenceState = 'loaded' | 'not-loaded' | 'mismatch' | 'unverified' | 'unobserved';
export type OpenCodePluginLifecycleEvidence = Readonly<{
  target: OpenCodePluginTarget;
  registered: PluginEvidenceState;
  identityAssociation: 'matched-evidence' | 'unverified' | 'mismatch';
  installed: PluginEvidenceState;
  configEnabled: PluginConfigEvidenceState;
  hostLoaded: PluginHostEvidenceState;
}>;

const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const safeName = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\r\n\0]/.test(value);
const safePluginId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const sameTarget = (observed: string, selected: string): boolean => observed === selected;

/** Classify separately supplied read-only observations for one already-resolved target.
 * Runtime-loaded is unobserved unless matching host evidence is explicitly supplied.
 * This does not verify files, parse config, or authenticate evidence provenance. The
 * association input must come from an independent bounded package/host verifier;
 * `matched-evidence` means correlation only and grants no activation authority. */
export function classifyOpenCodePluginEvidence(input: Readonly<{
  target: OpenCodePluginTarget;
  packageName: string;
  packageSha256: string;
  registration?: OpenCodePluginRegistration | null;
  associationEvidence?: OpenCodePluginAssociationEvidence;
  installed?: OpenCodePluginInstalledEvidence | null;
  config?: OpenCodePluginConfigEvidence;
  host?: OpenCodePluginHostEvidence;
}>): OpenCodePluginLifecycleEvidence {
  const { target, packageName, packageSha256, registration, associationEvidence, installed, config, host } = input;
  if (!target || (target.scope !== 'global' && target.scope !== 'project') || typeof target.path !== 'string' || !isAbsolute(target.path) ||
      !safeName(packageName) || !digest(packageSha256)) throw new Error('Invalid OpenCode plugin evidence identity.');

  const registered: PluginEvidenceState = registration === undefined ? 'unobserved' : registration === null ? 'absent'
    : typeof registration === 'object' && safeName(registration.packageName) && registration.packageName === packageName && registration.packageSha256 === packageSha256 && digest(registration.packageSha256)
      ? 'confirmed' : 'mismatch';
  const associationMatches = associationEvidence !== undefined && associationEvidence !== null && typeof associationEvidence === 'object' &&
    associationEvidence.packageName === packageName && associationEvidence.packageSha256 === packageSha256 && digest(associationEvidence.packageSha256) &&
    safePluginId(associationEvidence.serverPluginId) &&
    associationEvidence.source === 'host-readback';
  const identityAssociation: OpenCodePluginLifecycleEvidence['identityAssociation'] = associationEvidence === undefined
    ? 'unverified' : associationMatches ? 'matched-evidence' : 'mismatch';

  let installedState: PluginEvidenceState = installed === null ? 'absent' : 'unobserved';
  if (installed) installedState = sameTarget(installed.targetPath, target.path) &&
    installed.packageName === packageName && installed.packageSha256 === packageSha256 && digest(installed.packageSha256)
    ? 'confirmed' : 'mismatch';

  let configEnabled: PluginConfigEvidenceState = 'unobserved';
  if (config) {
    const configMatches = associationMatches && typeof config.enabled === 'boolean' && typeof config.targetPath === 'string' && sameTarget(config.targetPath, target.path) &&
      config.packageName === packageName && config.serverPluginId === associationEvidence!.serverPluginId;
    configEnabled = configMatches ? config.enabled ? 'enabled' : 'disabled' : associationEvidence === undefined ? 'unverified' : 'mismatch';
  }

  let hostLoaded: PluginHostEvidenceState = 'unobserved';
  if (host) {
    const hostMatches = associationMatches && typeof host.targetPath === 'string' && (host.state === 'loaded' || host.state === 'not-loaded') && sameTarget(host.targetPath, target.path) &&
      host.packageName === packageName && host.packageSha256 === packageSha256 && digest(host.packageSha256) &&
      host.serverPluginId === associationEvidence!.serverPluginId;
    hostLoaded = hostMatches ? host.state : associationEvidence === undefined ? 'unverified' : 'mismatch';
  }

  return Object.freeze({ target: Object.freeze({ ...target }), registered, identityAssociation, installed: installedState, configEnabled, hostLoaded });
}
