import path from 'node:path';
import {sessionName} from '../sessions/context.js';
import {defaultServiceDirectory} from '../services/local-endpoint.js';
import type {StartOptions} from '../bridge.js';

/** Everything that selects and configures one window. All windows of a personal
 * data root share one Electron process, so a launch is plain data: it is derived
 * from a process's argv/environment, forwarded across the single-instance
 * boundary, or inherited by File → New Window. Receipt always revalidates it. */
export interface WindowLaunch {
  version: 1;
  /** `--session-name`: open (or focus) a named session; otherwise a personal window. */
  sessionName?: string;
  /** `--instance-name`: legacy named service endpoint label. */
  instanceName?: string;
  /** Last of `--services` / `--no-services`, when given. */
  services?: boolean;
  /** `ARES_ENABLE_SERVICES=1`: enable services when no explicit switch decides. */
  enableServices: boolean;
  /** `ARES_SERVICE_DIR`, or the per-user default. Always absolute. */
  serviceDirectory: string;
  /** `--disable-plugins` / `ARES_DISABLE_PLUGINS=1`. */
  disablePlugins: boolean;
  /** `ARES_SAVE_DIR`: personal save subtree (personal windows only). */
  saveDirectory?: string;
  /** `ARES_SETTINGS`: imported ares BML for a personal window. */
  importSettings?: string;
  /** The first game: `ARES_ROM`/`ARES_SYSTEM`/`ARES_HD`, or a development replay. */
  startup?: StartOptions;
}

/** Data sent across the single-instance boundary by a launch that found a
 * primary process for its personal data root. */
export type ForwardedLaunch = {version: 1; launch: WindowLaunch};
/** Printed by a launch that handed its window to the primary process. */
export const FORWARDED_MARKER = 'ares_launch_forwarded_to_primary';

const instanceName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;

function value(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const found = argv[index + 1];
  if (!found || found.startsWith('--')) throw new Error(`invalid_${name.slice(2).replace('-', '_')}`);
  return found;
}

/** Derive a launch from one process. Relative paths resolve against that
 * process's working directory before the launch can be forwarded elsewhere. */
export function launchFromProcess(argv: readonly string[], env: NodeJS.ProcessEnv, cwd: string): WindowLaunch {
  const resolved = (file: string | undefined) => file ? path.resolve(cwd, file) : undefined;
  const switches = argv.filter(arg => arg === '--services' || arg === '--no-services');
  const name = value(argv, '--session-name'), instance = value(argv, '--instance-name');
  const startup: StartOptions | undefined = env.ARES_ROM ? {rom: resolved(env.ARES_ROM), ...(env.ARES_SYSTEM ? {system: env.ARES_SYSTEM} : {})}
    : env.ARES_HD === '1' ? {hd: true} : undefined;
  return validateLaunch({
    version: 1,
    ...(name ? {sessionName: name} : {}),
    ...(instance ? {instanceName: instance} : {}),
    ...(switches.length ? {services: switches.at(-1) === '--services'} : {}),
    enableServices: env.ARES_ENABLE_SERVICES === '1',
    serviceDirectory: resolved(env.ARES_SERVICE_DIR) ?? defaultServiceDirectory(),
    disablePlugins: argv.includes('--disable-plugins') || env.ARES_DISABLE_PLUGINS === '1',
    ...(env.ARES_SAVE_DIR ? {saveDirectory: resolved(env.ARES_SAVE_DIR)} : {}),
    ...(env.ARES_SETTINGS ? {importSettings: resolved(env.ARES_SETTINGS)} : {}),
    ...(startup ? {startup} : {}),
  });
}

/** File → New Window: a personal window that keeps the source window's service
 * namespace and safety switches, but never its session, endpoint label, game
 * or private personal-storage overrides. */
export function newWindowLaunch(source: WindowLaunch): WindowLaunch {
  return {version: 1, enableServices: source.enableServices, serviceDirectory: source.serviceDirectory, disablePlugins: source.disablePlugins};
}

/** Whether services were decided by the launch rather than the agent preference. */
export function serviceOverride(launch: WindowLaunch): boolean | undefined {
  if (launch.services !== undefined) return launch.services;
  if (launch.sessionName !== undefined) return true;
  if (launch.enableServices || launch.instanceName !== undefined) return true;
  return undefined;
}

function absolute(file: unknown, label: string): string {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0') || file.length > 4096) throw new Error(`invalid_launch_${label}`);
  return path.normalize(file);
}

function startupOptions(value: unknown): StartOptions {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_launch_startup');
  const options = value as Record<string, unknown>;
  if (Object.keys(options).some(key => !['rom', 'system', 'media', 'hd', 'silent'].includes(key))) throw new Error('invalid_launch_startup');
  const result: StartOptions = {};
  if (options.rom !== undefined) result.rom = absolute(options.rom, 'rom');
  if (options.system !== undefined) {
    if (typeof options.system !== 'string' || options.system.length > 128) throw new Error('invalid_launch_startup');
    result.system = options.system;
  }
  if (options.media !== undefined) {
    if (!Array.isArray(options.media) || options.media.length > 16) throw new Error('invalid_launch_startup');
    result.media = options.media.map(file => absolute(file, 'media'));
  }
  for (const key of ['hd', 'silent'] as const) {
    if (options[key] === undefined) continue;
    if (typeof options[key] !== 'boolean') throw new Error('invalid_launch_startup');
    result[key] = options[key] as boolean;
  }
  if (result.media?.length && !result.rom) throw new Error('invalid_launch_startup');
  return result;
}

/** Strictly validate a launch received from another process or a replay. */
export function validateLaunch(value: unknown): WindowLaunch {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_launch');
  const launch = value as Record<string, unknown>;
  const keys = ['version', 'sessionName', 'instanceName', 'services', 'enableServices', 'serviceDirectory', 'disablePlugins', 'saveDirectory', 'importSettings', 'startup'];
  if (launch.version !== 1 || Object.keys(launch).some(key => !keys.includes(key))) throw new Error('invalid_launch');
  if (typeof launch.enableServices !== 'boolean' || typeof launch.disablePlugins !== 'boolean' ||
    (launch.services !== undefined && typeof launch.services !== 'boolean')) throw new Error('invalid_launch');
  const result: WindowLaunch = {version: 1, enableServices: launch.enableServices, serviceDirectory: absolute(launch.serviceDirectory, 'service_directory'), disablePlugins: launch.disablePlugins};
  if (launch.sessionName !== undefined) {
    if (typeof launch.sessionName !== 'string') throw new Error('invalid_session_name');
    result.sessionName = sessionName(launch.sessionName);
  }
  if (launch.instanceName !== undefined) {
    if (typeof launch.instanceName !== 'string' || !instanceName.test(launch.instanceName)) throw new Error('invalid_instance_name');
    result.instanceName = launch.instanceName;
  }
  if (result.sessionName && result.instanceName && result.sessionName !== result.instanceName) throw new Error('conflicting_session_and_instance_name');
  if (launch.services !== undefined) result.services = launch.services as boolean;
  if (launch.saveDirectory !== undefined) result.saveDirectory = absolute(launch.saveDirectory, 'save_directory');
  if (launch.importSettings !== undefined) result.importSettings = absolute(launch.importSettings, 'settings');
  if (launch.startup !== undefined) result.startup = startupOptions(launch.startup);
  return result;
}

