// Imported first: capture failures before Electron or native state exists.
import { attachDiagnostics } from './services/diagnostic-guard.js'
import { app, protocol } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { profileRoot } from './profile.js'
import { formatWindowTitle } from './sessions/presentation.js'
import { prepareManagementRoot } from './sessions/context.js'
import { privateDirectory } from './sessions/files.js'
import { FORWARDED_MARKER, launchFromProcess, validateLaunch, type ForwardedLaunch, type WindowLaunch } from './windows/launch.js'
import { WindowManager, type ProcessConfiguration } from './windows/manager.js'
import type { WindowInstance } from './windows/instance.js'

// One Electron process owns every window of a personal data root. Each window
// is a WindowInstance with its own data context, native host, plugins and
// services; this module only selects the data root, claims the process for it
// and opens the window this launch asked for.

// Compiled entry lives in dist/ in both checkout and copied distribution.
const appRoot = fileURLToPath(new URL('../', import.meta.url))

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'ares-plugin',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
])

function selectPersonalRoot(): string {
  const inferredProfile = path.join(app.getPath('appData'), app.getName())
  const suppliedProfile = app.getPath('userData')
  const selected = process.env.ARES_PROFILE_DIR ||
    (app.commandLine.hasSwitch('user-data-dir') || suppliedProfile !== inferredProfile
      ? suppliedProfile
      : profileRoot(app.getPath('appData'), process.env.ARES_PROFILE))
  fs.mkdirSync(selected, { recursive: true, mode: 0o700 })
  return fs.realpathSync(selected)
}

const development = !app.isPackaged && process.env.ARES_DEV_RELOAD === '1'
/** This process's own launch, or every window a development restart replays. */
function initialLaunches(): WindowLaunch[] {
  if (development && process.env.ARES_DEV_WINDOWS) {
    const replay: unknown = JSON.parse(process.env.ARES_DEV_WINDOWS)
    if (!Array.isArray(replay) || !replay.length || replay.length > 64) throw new Error('invalid_development_replay')
    return replay.map(validateLaunch)
  }
  return [launchFromProcess(process.argv, process.env, process.cwd())]
}

function processConfiguration(personalRoot: string): ProcessConfiguration {
  const installedHost = path.join(process.resourcesPath, 'native/bin/ares-electron-host')
  const installedLayout = app.isPackaged || fs.existsSync(installedHost)
  const hostPath = process.env.ARES_HOST ||
    (installedLayout ? installedHost : path.resolve(appRoot, '../build-electron-make/bin/ares-electron-host'))
  return {
    appRoot,
    personalRoot,
    hostPath,
    resourceDirectory: process.env.ARES_RESOURCE_DIR || path.dirname(hostPath),
    pluginDirectories: (process.env.ARES_PLUGIN_DIRS || '').split(path.delimiter).filter(Boolean),
    defaultPlugins: process.env.ARES_DEFAULT_PLUGINS === '0' ? [] : [
      'ares.examples.memory',
      'ares.tools.debugger',
      'ares.tools.settings',
      'ares.library',
      'ares.tools.controls',
      'ares.examples.kirby',
    ],
    showWindows: process.env.ARES_BACKGROUND_TEST !== '1',
    development,
  }
}

async function bootstrap(): Promise<{ manager: WindowManager; initial: WindowInstance } | undefined> {
  let launches: WindowLaunch[], personalRoot: string, processRoot: string
  try {
    launches = initialLaunches()
    personalRoot = selectPersonalRoot()
    processRoot = privateDirectory(path.join(prepareManagementRoot(personalRoot), 'process'))
  } catch (error) {
    console.error(`invalid_launch: ${String(error)}`)
    app.exit(1)
    return
  }
  // Process-wide Electron state is per personal data root; each window keeps a
  // private runtime directory and browser storage under its own instance.
  app.setName(formatWindowTitle())
  app.setPath('userData', processRoot)
  app.setPath('sessionData', privateDirectory(path.join(processRoot, 'browser')))
  app.setAppLogsPath(path.join(processRoot, 'logs'))
  // The lock lives in userData, so it is keyed by the personal data root. A
  // later launch for the same root hands its window to this process and exits.
  if (!app.requestSingleInstanceLock({ version: 1, launch: launches[0] } satisfies ForwardedLaunch)) {
    console.error(FORWARDED_MARKER)
    app.exit(0)
    return
  }
  const manager = new WindowManager(processConfiguration(personalRoot), launches[0])
  attachDiagnostics((source, error, fatal) => manager.diagnose(source, error, fatal))
  app.on('second-instance', (_event, _argv, _directory, data) => manager.forwarded(data))
  app.on('before-quit', event => manager.beforeQuit(event))
  app.on('window-all-closed', () => manager.windowAllClosed())
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => app.quit())
  if (development) process.on('message', message => manager.developmentMessage(message))
  let initial: WindowInstance
  try {
    initial = await manager.open(launches[0], { autotest: { mode: process.env.ARES_AUTOTEST || '', seconds: process.env.ARES_TEST_SECONDS || '12' } })
  } catch (error) {
    const existing = (error as Error & { existing?: unknown }).existing
    if (launches[0].sessionName && existing !== undefined) {
      console.error(`session_existing: ${JSON.stringify(existing)}`)
      app.exit(0)
    } else {
      console.error(`${launches[0].sessionName ? 'session_busy_or_unavailable' : 'profile_in_use'}: ${personalRoot}: ${String(error)}`)
      app.exit(1)
    }
    return
  }
  for (const launch of launches.slice(1)) void manager.open(launch).catch(error => manager.report(error))
  // Never awaited here: Electron emits ready only after this module evaluates.
  app.whenReady().then(() => manager.whenReady()).catch(error => {
    console.error(error)
    app.quit()
  })
  return { manager, initial }
}

const started = await bootstrap()

/** Every window of this process. Undefined only in a process that handed its
 * launch to the primary process (or failed to start) and is exiting. */
export const windows = started?.manager
/** The window opened by this process's own launch. Its services remain
 * exported for tests and diagnostics; other windows are reached via `windows`. */
export const initialWindow = started?.initial
export const appContext = initialWindow?.context
export const sessions = initialWindow?.sessions
export const plugins = initialWindow?.plugins
export const pairedRecovery = initialWindow?.pairedRecovery
export const externalAccess = initialWindow?.externalAccess
export const serviceHost = initialWindow?.serviceHost
export const workspace = initialWindow?.workspace
export const preferences = initialWindow?.preferences
export const revokeExternalAccess = () => initialWindow!.revokeExternalAccess()
export const stopNative = () => initialWindow!.stopNative()
