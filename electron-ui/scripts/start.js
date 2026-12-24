import {watchUI} from './watch-ui.js';
import {copyDevSources} from './dev-sources.js';
import electron from 'electron';
// Each launch owns its compiled JS and native executable.
// Bundled plugin sources stay live so their existing watchers support authoring.
// Tests/package builds can clean dist and rebuild C++ while this app is running.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
const root = path.resolve(import.meta.dirname, '..')
const launches = path.join(root, 'artifacts', 'runs')
fs.mkdirSync(launches, { recursive: true })
const snapshot = fs.mkdtempSync(path.join(launches, 'launch-'))
const copy = (from, to) => fs.cpSync(from, to, { recursive: true, mode: fs.constants.COPYFILE_FICLONE })
let child
let stopWatching
let restarting = false, stopping = false, currentWindows
const watch = process.argv.includes('--watch')
try {
  copyDevSources(root, snapshot)
  fs.symlinkSync(path.join(root, 'bundled-plugins'), path.join(snapshot, 'bundled-plugins'), 'dir')
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(snapshot, 'node_modules'), 'dir')
  execFileSync(process.execPath, ['scripts/build.js'], { cwd: snapshot, stdio: 'inherit', env: process.env })
  const nativeBuild = process.env.ARES_NATIVE_BUILD_DIR || 'build_macos/workbench'
  const workbenchHost = path.resolve(root, '..', nativeBuild, 'bin/ares-electron-host')
  const sourceHost = path.resolve(process.env.ARES_HOST || (fs.existsSync(workbenchHost) ? workbenchHost : path.join(root, '../build-electron-make/bin/ares-electron-host')))
  if (!fs.existsSync(sourceHost)) throw new Error('Native host not found. Run npm run build:mac first, or set ARES_HOST.')
  const native = path.join(snapshot, 'native')
  fs.mkdirSync(path.join(native, 'bin'), { recursive: true })
  const host = path.join(native, 'bin', 'ares-electron-host')
  // Kernel locks and controller Home/Guide buttons are served by small helpers built beside the host.
  const sourceLockHelper = path.join(path.dirname(sourceHost), 'ares-lock-helper'), lockHelper = path.join(native, 'bin', 'ares-lock-helper')
  const gamepadHelperName = process.platform === 'win32' ? 'ares-gamepad-helper.exe' : 'ares-gamepad-helper'
  const sourceGamepadHelper = path.join(path.dirname(sourceHost), gamepadHelperName), gamepadHelper = path.join(native, 'bin', gamepadHelperName)
  const copyNative = () => {
    copy(sourceHost, host)
    if (fs.existsSync(sourceLockHelper)) copy(sourceLockHelper, lockHelper)
    if (fs.existsSync(sourceGamepadHelper)) copy(sourceGamepadHelper, gamepadHelper)
  }
  copyNative()
  // Match both nall CLI resource lookup and executable-adjacent lookup.
  for (const destination of [path.join(native, 'Database'), path.join(native, 'bin', 'Database')])
    copy(path.join(process.env.ARES_RESOURCE_DIR || path.join(root, '../mia'), 'Database'), destination)
  const env = { ...process.env, ARES_HOST: host, ARES_PROFILE: process.env.ARES_PROFILE || 'development', ARES_RESOURCE_DIR: path.join(native, 'bin') }
  if (watch) env.ARES_DEV_RELOAD = '1'
  for (const key of ['ARES_ROM', 'ARES_SETTINGS', 'ARES_SAVE_DIR', 'ARES_REPORT', 'ARES_SERVICE_DIR', 'ARES_PROFILE_DIR'])
    if (env[key]) env[key] = path.resolve(env[key])
  if (env.ARES_PLUGIN_DIRS)
    env.ARES_PLUGIN_DIRS = env.ARES_PLUGIN_DIRS.split(path.delimiter).map(directory => path.resolve(directory)).join(path.delimiter)
  console.error(`Development runtime: ${snapshot}`)
  const finish = (code, signal) => {
    stopWatching?.()
    fs.rmSync(snapshot, { recursive: true, force: true })
    process.exitCode = code ?? (signal ? 1 : 0)
  }
  const launch = () => {
    // A restart reopens every window with its current game; all windows share one process.
    child = spawn(electron, [snapshot, ...process.argv.slice(2).filter(arg => arg !== '--watch')], { cwd: root, env: {...env, ...(currentWindows?.length ? {ARES_DEV_WINDOWS: JSON.stringify(currentWindows)} : {})}, stdio: ['inherit', 'inherit', 'inherit', 'ipc'] })
    child.on('message', message => { if (message?.type === 'ares-dev-windows' && Array.isArray(message.windows)) currentWindows = message.windows })
    child.on('error', error => { console.error(error); process.exitCode = 1 })
    child.on('close', (code, signal) => { if (!restarting) finish(code, signal) })
  }
  const quitChild = () => new Promise(resolve => {
    const old = child
    if (!old || old.exitCode !== null || old.signalCode !== null) { resolve(); return }
    const terminate = setTimeout(() => old.kill('SIGTERM'), 5000)
    const kill = setTimeout(() => old.kill('SIGKILL'), 7000)
    old.once('close', () => { clearTimeout(terminate); clearTimeout(kill); resolve() })
    if (old.connected) old.send({type:'ares-dev-quit'}, error => { if (error) old.kill('SIGTERM') })
    else old.kill('SIGTERM')
  })
  launch()
  if (watch) stopWatching = watchUI(root, snapshot, () => {
    if (child.connected) child.send({ type: 'ares-dev-reload' })
  }, {restart: async publish => {
    if (stopping) return
    restarting = true
    try { await quitChild(); if (!stopping) { publish(); copyNative(); launch() } }
    finally { restarting = false; if (stopping) finish(0) }
  }})
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stopping = true; stopWatching?.(); void quitChild() })
} catch (error) {
  stopWatching?.()
  child?.kill()
  fs.rmSync(snapshot, { recursive: true, force: true })
  console.error(error)
  process.exitCode = 1
}
