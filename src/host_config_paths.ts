import { isAbsolute, join, resolve } from 'node:path';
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
