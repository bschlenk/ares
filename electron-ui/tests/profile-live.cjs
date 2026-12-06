const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const temporary = fs.mkdtempSync('/tmp/ares-profile-lock-')
const children = []
function launch(name) {
  const child = spawn(require('electron'), [path.join(__dirname, 'electron-profile.js')], {
    env: { ...process.env, ARES_PROFILE_DIR: path.join(temporary, name), ARES_SERVICE_DIR:path.join(temporary,name+'-ipc'),ARES_ENABLE_SERVICES:'1', ARES_SAVE_DIR: '', ARES_ROM: '', ARES_BACKGROUND_TEST: '1', ARES_DEFAULT_PLUGINS: '0', ARES_SILENT: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { child.output += data })
  child.closed = once(child, 'close')
  children.push(child)
  return child
}
async function ready(child) {
  for (let i = 0; i < 500; i++) {
    if (child.output.includes('PROFILE_READY')) return
    if (child.exitCode !== null) throw new Error(child.output)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`profile startup timeout: ${child.output}`)
}
async function forwarded(child, primary, windows) {
  const [code] = await child.closed
  assert.equal(code, 0, child.output)
  assert(child.output.includes('ares_launch_forwarded_to_primary'), child.output)
  for (let i = 0; i < 500 && !primary.output.includes(`PROFILE_WINDOWS ${windows}`); i++) await new Promise(resolve => setTimeout(resolve, 20))
  assert(primary.output.includes(`PROFILE_WINDOWS ${windows}`), primary.output)
}
async function run() {
  const first = launch('shared')
  await ready(first)
  const {profileHolder}=await import('../dist/services/profile-holder.js');const holder=await profileHolder(path.join(temporary,'shared'));assert.equal(holder.pid,first.pid);assert.equal(holder.process_exists,true);assert.equal(holder.service_directory,path.join(temporary,'shared-ipc'));assert.equal(holder.service_directory_exists,true);assert(!Number.isNaN(Date.parse(holder.started_at)));
  // Another launch for the profile, directly or through an alias, opens its
  // personal window in the process that already owns the profile.
  const duplicate = launch('shared')
  await forwarded(duplicate, first, 2)
  fs.symlinkSync(path.join(temporary, 'shared'), path.join(temporary, 'alias'))
  const alias = launch('alias')
  await forwarded(alias, first, 3)
  const independent = launch('independent')
  await ready(independent)
  assert.equal(first.exitCode, null)
  first.kill('SIGKILL')
  await first.closed
  // A killed owner leaves a stale single-instance lock; the next launch owns it.
  const recovered = launch('shared')
  await ready(recovered)
  for (const child of [recovered, independent]) child.kill('SIGTERM')
  await Promise.all([recovered.closed, independent.closed])
  console.log('PROFILE_OWNERSHIP_PASS: shared/alias personal windows in one process, independent profile, crash recovery')
}
const deadline = setTimeout(() => { for (const child of children) child.kill('SIGKILL') }, 30000)
run().catch(error => { console.error(error); process.exitCode = 1 }).finally(async () => {
  clearTimeout(deadline)
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  await Promise.all(children.map(child => child.closed))
  fs.rmSync(temporary, { recursive: true, force: true })
})
