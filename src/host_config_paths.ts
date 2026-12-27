import { isAbsolute, join, resolve, posix, win32 } from 'node:path';
import { homedir } from 'node:os';

type Locations = { piAgentDir?: string; goosePathRoot?: string; xdgConfigHome?: string; appData?: string };
// An explicitly different home selects a different authority. Inherited
// process host overrides cannot redirect that isolated home to the real user.
export function selectedHostEnvironment(home: string): NodeJS.ProcessEnv {
  return resolve(home) === resolve(process.env.HOME ?? homedir()) ? process.env : {};
}
export function piAgentDirectory(home: string, override = selectedHostEnvironment(home).PI_CODING_AGENT_DIR): string {
  return resolve(override || join(home, '.pi/agent'));
}
export function gooseConfigDirectory(home: string, locations: Locations = {}, platform = process.platform): string {
  // Goose's Paths::validated_path_root accepts absolute roots only.
  if (locations.goosePathRoot && isAbsolute(locations.goosePathRoot)) return join(locations.goosePathRoot, 'config');
  if (platform === 'win32') {
    const roaming = locations.appData && isAbsolute(locations.appData) ? locations.appData : join(home, 'AppData/Roaming');
    return join(roaming, 'Block/goose/config');
  }
  // etcetera::choose_app_strategy is XDG on Linux and macOS.
  const config = locations.xdgConfigHome && isAbsolute(locations.xdgConfigHome) ? locations.xdgConfigHome : join(home, '.config');
  return join(config, 'goose');
}
export function activeGooseConfigDirectory(home: string): string {
  const env = selectedHostEnvironment(home);
  return gooseConfigDirectory(home, {
    ...(env.GOOSE_PATH_ROOT ? { goosePathRoot: env.GOOSE_PATH_ROOT } : {}),
    ...(env.XDG_CONFIG_HOME ? { xdgConfigHome: env.XDG_CONFIG_HOME } : {}),
    ...(env.APPDATA ? { appData: env.APPDATA } : {}),
  });
}

/** A Zed user file belongs to the selected home or one explicitly admitted
 * absolute local config root. Empty, relative and drive-relative overrides
 * are unresolved, not permission to inspect a different default root. */
export function zedConfigLocation(home: string, override: string | undefined, platform = process.platform): { root: string; file: string; source: string } | null {
  const windows = platform === 'win32', paths = windows ? win32 : posix;
  const file = windows ? 'Zed/settings.json' : 'zed/settings.json';
  const source = (windows ? 'APPDATA/' : 'XDG_CONFIG_HOME/') + file;
  if (override !== undefined && (!override.trim() || override.includes('\0') || !paths.isAbsolute(override) ||
    (windows && !/^[A-Za-z]:[\\/]/.test(override)))) return null;
  return { root: override ?? paths.join(home, windows ? 'AppData/Roaming' : '.config'), file, source };
}
export function activeZedConfigLocation(home: string): ReturnType<typeof zedConfigLocation> {
  const env = selectedHostEnvironment(home);
  return zedConfigLocation(home, process.platform === 'win32' ? env.APPDATA : env.XDG_CONFIG_HOME);
}
