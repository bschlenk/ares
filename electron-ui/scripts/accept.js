import electron from 'electron';
import electronManifest from 'electron/package.json' with {type: 'json'};
// The same fixture-only lane runs locally and in CI. No private media is read.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
const root = path.resolve(import.meta.dirname, '..'), repository = path.dirname(root)
const output = path.join(root, 'artifacts', 'acceptance')
fs.mkdirSync(output, { recursive: true })
const runDirectory = fs.mkdtempSync(path.join(output, 'run-'))
const summary = { result: 'running', started: new Date().toISOString(), platform: process.platform, arch: process.arch, node: process.version, runDirectory, gates: [], excluded: ['private-ROM identity/Kirby checks', 'cross-binary reference checks', 'physical input and audible output', 'serializer rollback-failure fault injection', 'soak/latency and other platforms'] }
const summaryFile = path.join(output, 'latest.json')
const record = () => {
  fs.writeFileSync(path.join(runDirectory, 'summary.json'), JSON.stringify(summary, null, 2) + '\n')
  fs.writeFileSync(summaryFile, JSON.stringify(summary, null, 2) + '\n')
}
const env = { ...process.env }
// Do not inherit a caller's live profile, connection, media or instrumentation.
for (const key of Object.keys(env)) if (key.startsWith('ARES_')) delete env[key]
env.ARES_BACKGROUND_TEST = '1'
env.ARES_SILENT = '1'
if (process.env.ARES_SMOKE_PERFORMANCE === '1') env.ARES_SMOKE_PERFORMANCE = '1'
env.NODE_OPTIONS = ''
env.NODE_PATH = ''
delete env.ELECTRON_RUN_AS_NODE
let active, interrupted = false
function stopGroup(child, signal) {
  if (!child?.pid) return
  try { process.kill(-child.pid, signal) } catch (error) { if (error.code !== 'ESRCH') throw error }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  interrupted = true
  stopGroup(active, signal)
  process.exitCode = 1
})
async function gate(name, command, args, cwd = root, timeoutMs = 180000) {
  if (interrupted) throw new Error('Acceptance interrupted')
  console.log(`ACCEPTANCE: ${name}`)
  const log = path.join(runDirectory, `${name}.log`), fd = fs.openSync(log, 'w')
  const result = { name, status: 'running', timeoutMs, log, started: new Date().toISOString() }
  summary.gates.push(result); record()
  try {
    await new Promise((resolve, reject) => {
      const child = active = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', fd, fd] })
      let timedOut = false
      const timer = setTimeout(() => { timedOut = true; stopGroup(child, 'SIGTERM') }, timeoutMs)
      const force = setTimeout(() => stopGroup(child, 'SIGKILL'), timeoutMs + 5000)
      child.once('error', reject)
      child.once('close', (code, signal) => {
        clearTimeout(timer); clearTimeout(force); active = undefined
        if (code === 0 && !timedOut) resolve()
        else reject(new Error(`${name}: ${timedOut ? `timed out after ${timeoutMs} ms` : `exit ${code ?? signal}`}; see ${log}`))
      })
    })
    result.status = 'passed'
  } catch (error) {
    result.status = 'failed'
    throw error
  } finally {
    fs.closeSync(fd); result.finished = new Date().toISOString(); record()
  }
  return log
}
function executable(command) {
  const found = spawnSync('/usr/bin/which', [command], { encoding: 'utf8' })
  if (found.status !== 0) throw new Error(`Missing ${command}; see README prerequisites`)
  return found.stdout.trim()
}
async function main() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('Acceptance is currently supported on macOS arm64')
  const pinnedNode = fs.readFileSync(path.join(root, '.node-version'), 'utf8').trim()
  if (process.versions.node !== pinnedNode) throw new Error(`Use Node ${pinnedNode} LTS (mise exec -- npm run accept); current runtime is ${process.version}`)
  const cmake = executable('cmake')
  const version = spawnSync(cmake, ['--version'], { encoding: 'utf8' }).stdout.match(/version (\d+)\.(\d+)/)
  if (!version || Number(version[1]) < 3 || (Number(version[1]) === 3 && Number(version[2]) < 28)) throw new Error('CMake 3.28 or newer is required')
  env.ARES_FFPROBE = process.env.ARES_FFPROBE ? path.resolve(process.env.ARES_FFPROBE) : executable('ffprobe')
  fs.accessSync(env.ARES_FFPROBE, fs.constants.X_OK)
  fs.accessSync(path.join(path.dirname(env.ARES_FFPROBE), 'ffmpeg'), fs.constants.X_OK)
  
  fs.accessSync(electron, fs.constants.X_OK)
  const build = path.resolve(repository, process.env.ARES_ACCEPT_BUILD_DIR || 'build-electron-acceptance')
  const jobs = Number(process.env.ARES_ACCEPT_JOBS || Math.min(8, os.availableParallelism()))
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 16) throw new Error('ARES_ACCEPT_JOBS must be 1–16')
  env.ARES_HOST = path.join(build, 'bin', 'ares-electron-host')
  env.ARES_CPU_FIXTURE = path.join(build, 'bin', 'ares-electron-cpu-fixture')
  env.ARES_TASK_FIXTURE = path.join(build, 'bin', 'ares-electron-task-fixture')
  env.ARES_MATRIX_FIXTURE = path.join(build, 'bin', 'ares-electron-matrix-fixture')
  summary.nativeBuild = build
  summary.revision = {
    commit: spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).stdout.trim(),
    dirty: !!spawnSync('git', ['status', '--porcelain'], { cwd: repository, encoding: 'utf8' }).stdout.trim(),
  }
  summary.tools = { cmake: version[0], electron: electronManifest.version, ffprobe: env.ARES_FFPROBE }
  await gate('configure', cmake, ['-S', repository, '-B', build, '-G', 'Unix Makefiles', '-UARES_CORES', '-DARES_BUILD_ELECTRON_UI=ON', '-DARES_BUILD_OPTIONAL_TARGETS=OFF', '-DENABLE_CCACHE=OFF', '-DENABLE_IPO=OFF', '-DCMAKE_BUILD_TYPE=RelWithDebInfo'], repository, 300000)
  await gate('native-build', cmake, ['--build', build, '--target', 'ares-electron-host', 'ares-electron-cpu-fixture', 'ares-electron-task-fixture', 'ares-electron-matrix-fixture', '-j', String(jobs)], repository, 1800000)
  await gate('typescript', process.execPath, ['scripts/build.js'])
  const tests = fs.readdirSync(path.join(root, 'tests')).filter(name => /\.test\.(?:cjs|js)$/.test(name) && name !== 'plugins-game-live.test.cjs').sort().map(name => `tests/${name}`)
  // The full sequential suite can exceed three minutes on shared runners.
  // Individual tests retain their own tighter timeouts.
  const unitLog = await gate('fixture-regressions', process.execPath, ['--test', '--test-concurrency=1', '--test-reporter=tap', 'protocol.test.cjs', ...tests], root, 600000)
  const tap = fs.readFileSync(unitLog, 'utf8')
  if (!/^# fail 0$/m.test(tap) || !/^# skipped 0$/m.test(tap)) throw new Error('Fixture lane must report zero failed and skipped tests')
  summary.fixtureTests = Number(tap.match(/^# tests (\d+)$/m)?.[1])
  if (!Number.isInteger(summary.fixtureTests) || summary.fixtureTests < 1) throw new Error('Missing fixture test count')
  await gate('native-smoke', process.execPath, ['smoke.cjs'])
  for (const [name, file, args] of [
    ['electron-local-ai', 'electron-local-ai.js', []],
    ['electron-session', 'electron-session.js', []],
    ['electron-windows', 'electron-windows.js', []],
    ['electron-shutdown', 'electron-shutdown.js', []],
    ['electron-mcp', 'electron-mcp.js', []],
    ['electron-journal', 'electron-journal.js', []],
    ['electron-plugins', 'electron-plugins.js', []],
    ['electron-reload', 'electron-reload.js', []],
    ['electron-plugin-tools', 'electron-plugin-tools.js', []],
    ['electron-plugin-settings', 'electron-plugin-settings.js', []],
    ['electron-workspace', 'electron-workspace.js', []],
    ['electron-settings', 'electron-settings.js', []],
    ['electron-save-states', 'electron-checkpoints.js', []],
    ['electron-session-presentation', 'electron-session-presentation.js', []],
    ['electron-personal-presentation', 'electron-session-presentation.js', ['--personal-test']],
    ['electron-external-access', 'electron-external-access.js', []],
    ['electron-session-selection', 'electron-session-selection.js', []],
    ['electron-session-selection-disabled-named', 'electron-session-selection.js', ['--disabled-named-test']],
    ['electron-session-selection-personal', 'electron-session-selection.js', ['--personal-test']],
    ['electron-session-recovery', 'electron-session-recovery.js', []],
    ['electron-session-recovery-no-services', 'electron-session-recovery.js', ['--no-services-test']],
    ['electron-agent', 'electron-agent-integration.js', []],
    ['electron-agent-forced-on', 'electron-agent-integration.js', ['--services']],
    ['electron-agent-forced-off', 'electron-agent-integration.js', ['--no-services']],
    ['electron-recovery', 'electron-recovery.js', ['--disable-plugins']],
  ]) await gate(name, electron, [`tests/${file}`, ...args])
  await gate('session-selection-live', process.execPath, ['tests/session-selection-live.js']);
  await gate('personal-windows', process.execPath, ['tests/personal-windows-live.js']);
  await gate('profile-ownership', process.execPath, ['tests/profile-live.cjs'])
  await gate('session-context', process.execPath, ['tests/session-context-live.js'])
  await gate('session-storage', process.execPath, ['tests/session-storage-live.js'])
  await gate('launch-isolation', process.execPath, ['tests/launch-live.cjs'])
  const bundle = path.join(runDirectory, 'Ares.app')
  try {
    await gate('package', process.execPath, ['scripts/package-macos.js', bundle])
    const packageStarted = Date.now()
    await gate('copied-package', process.execPath, ['tests/package-live.cjs', bundle])
    if (fs.statSync(path.join(root, 'artifacts/package-mcp.json')).mtimeMs < packageStarted) throw new Error('Copied-package evidence was not refreshed')
    summary.package = JSON.parse(fs.readFileSync(path.join(root, 'artifacts/package-mcp.json'), 'utf8'))
    if (summary.package.result !== 'PACKAGE_MCP_PASS') throw new Error('Missing copied-package acceptance evidence')
    await gate('packaged-agent-ui', process.execPath, ['tests/packaged-agent-ui.cjs', bundle])
  } finally { fs.rmSync(bundle, { recursive: true, force: true }) }
  summary.result = 'passed'
  console.log(`ACCEPTANCE_PASS: ${summary.gates.length} gates; ${summary.fixtureTests} fixture tests; ${summaryFile}`)
}
record()
main().catch(error => { summary.result = 'failed'; summary.error = String(error); console.error(error); process.exitCode = 1 }).finally(() => { summary.finished = new Date().toISOString(); record() })
