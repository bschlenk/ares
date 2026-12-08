// One process, many windows: every window of a personal data root shares the
// Electron process (so macOS window cycling and the Window menu reach all of
// them) while keeping its own data context, native host, IPC and storage.
import {app, BrowserWindow, Menu} from 'electron';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {makeFixture} from '../fixture.cjs';
import {LocalServiceClient} from '../dist/services/local-endpoint.js';
import {SessionRepository} from '../dist/sessions/repository.js';
import {managementRoot} from '../dist/sessions/context.js';
import {FORWARDED_MARKER, launchFromProcess} from '../dist/windows/launch.js';
import {healthPath, readWatchdog} from '../dist/services/watchdog.js';

const root = fs.realpathSync(fs.mkdtempSync('/tmp/ares-windows-'));
const personal = path.join(root, 'personal'), ipc = path.join(root, 'ipc'), forwardedIpc = path.join(root, 'forwarded-ipc'), rom = path.join(root, 'fixture.gb');
fs.mkdirSync(personal); fs.writeFileSync(rom, makeFixture());
Object.assign(process.env, {ARES_PROFILE_DIR: personal, ARES_SERVICE_DIR: ipc, ARES_ENABLE_SERVICES: '1', ARES_DEFAULT_PLUGINS: '0', ARES_SILENT: '1', ARES_BACKGROUND_TEST: '1'});
for (const key of ['ARES_ROM', 'ARES_SYSTEM', 'ARES_SAVE_DIR', 'ARES_SETTINGS', 'ARES_AUTOTEST', 'ARES_DEV_RELOAD']) delete process.env[key];
const {windows, initialWindow} = await import('../dist/main.js');
const appDirectory = path.resolve(import.meta.dirname, '..');
const children = [];
const timer = setTimeout(() => { console.error('windows deadline'); for (const child of children) child.kill('SIGKILL'); app.exit(1); }, 90000);
let passed = false;
app.on('will-quit', () => {
  clearTimeout(timer);
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  if (passed) {
    assert.equal(windows.instances.length, 0, 'quit closes every window before exit');
    console.log('WINDOWS_PASS: one process, private contexts/sessions/IPC/native hosts, named focus, forwarded launches, New Window, contained lease loss, independent close, quit');
  }
  fs.rmSync(root, {recursive: true, force: true});
});

const until = async (check, label) => {
  for (let attempt = 0; attempt < 1000; attempt++) { try { const value = await check(); if (value) return value; } catch {} await new Promise(resolve => setTimeout(resolve, 20)); }
  throw new Error(`timeout: ${label}`);
};
const js = (instance, code) => instance.window.webContents.executeJavaScript(code);
const ready = instance => until(async () => instance.window && await js(instance, "typeof window.ares !== 'undefined'") && (await instance.sessions.request('session.status')).ok && instance, `window ready ${instance.context.sessionName ?? 'personal'}`);
const named = name => launchFromProcess(['--session-name', name], process.env, root);
const status = async instance => {
  const client = new LocalServiceClient(instance.serviceHost.metadataFile, instance.serviceHost.instance, 2000);
  try { return await client.manage({operation: 'app_status'}); } finally { client.close(); }
};
const health = async instance => {
  const client = new LocalServiceClient(instance.serviceHost.metadataFile, instance.serviceHost.instance, 2000);
  try { return await client.manage({operation: 'app_health'}); } finally { client.close(); }
};
/** A second app launch for the same personal root, as the CLI or Finder would start one. */
async function secondLaunch(args, env = {}) {
  const child = spawn(process.execPath, [appDirectory, ...args], {env: {...process.env, ...env}, stdio: ['ignore', 'pipe', 'pipe']});
  children.push(child);
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data; });
  const [code] = await once(child, 'close');
  return {code, output};
}

app.whenReady().then(async () => {
  let holder;
  try {
    const first = await ready(initialWindow);
    console.log('WINDOWS_STAGE: first ready');
    assert.equal(first.context.kind, 'personal');

    // A named window opens in this process with its own context and lock.
    console.log('WINDOWS_STAGE: alpha ready');
    const alpha = await ready(await windows.open(named('alpha')));
    assert.equal(windows.instances.length, 2);
    assert.equal(BrowserWindow.getAllWindows().length, 2, 'both windows belong to this process');
    assert.equal(alpha.context.kind, 'named'); assert.equal(alpha.context.sessionName, 'alpha');
    assert.notEqual(alpha.context.instanceId, first.context.instanceId);
    assert.notEqual(alpha.context.runtimeRoot, first.context.runtimeRoot);
    assert.match(alpha.window.getTitle(), /^alpha — /);
    for (const instance of [first, alpha]) {
      assert.equal(instance.window.webContents.session.storagePath, path.join(instance.context.runtimeRoot, 'browser'), 'private browser storage');
      // Renderer IPC reaches only the window that sent it.
      const presentation = await js(instance, 'window.ares.windowPresentation()');
      assert.equal(presentation.instance, instance.context.instanceId);
      assert.equal(presentation.sessionName, instance.context.sessionName);
      const app_status = await status(instance);
      assert.equal(app_status.pid, process.pid);
      assert.equal(app_status.instance, instance.context.instanceId);
    }
    assert.notEqual(first.window.webContents.session, alpha.window.webContents.session);
    const [firstGame, alphaGame] = await Promise.all([first, alpha].map(instance => instance.sessions.request('session.status')));
    assert.notEqual(firstGame.session, alphaGame.session, 'each window runs its own native host');

    console.log('WINDOWS_STAGE: isolation checked');
    // Audio follows focus between windows; leaving Ares (blur) keeps it.
    const audible = () => windows.instances.filter(instance => instance.audible);
    assert.deepEqual(audible(), [first], 'the first window plays audio; later windows open silent');
    alpha.window.emit('focus');
    assert.deepEqual(audible(), [alpha]); assert.equal(windows.audible, alpha);
    alpha.window.emit('blur');
    assert.deepEqual(audible(), [alpha], 'switching to another app keeps the last window audible');
    first.window.emit('focus'); alpha.window.emit('focus');
    console.log('WINDOWS_STAGE: audio roves with focus');

    // A minimized window draws nothing but keeps emulating; a capture still gets a fresh frame.
    const drawn = async (instance, ms) => { const a = await js(instance, 'stats().frames'); await new Promise(r => setTimeout(r, ms)); return (await js(instance, 'stats().frames')) - a; };
    const emulated = async instance => (await instance.sessions.request('session.status')).result.frame;
    assert((await drawn(alpha, 400)) > 5, 'visible windows draw frames');
    alpha.window.emit('minimize');
    await new Promise(r => setTimeout(r, 200));
    const emulatedBefore = await emulated(alpha);
    assert.equal(await drawn(alpha, 600), 0, 'a minimized window draws nothing');
    assert((await emulated(alpha)) > emulatedBefore + 20, 'a minimized window keeps emulating');
    assert(!(await js(alpha, 'window.videoSnapshot?.() ?? []')).some(surface => surface.reason === 'frame_stalled'), 'suspension is not a stall');
    const client = new LocalServiceClient(alpha.serviceHost.metadataFile, alpha.serviceHost.instance, 5000);
    try {
      const frameBefore = await emulated(alpha);
      const shot = await client.manage({operation: 'screenshot', path: path.join(root, 'minimized.png')});
      assert.equal(shot.frame_match, 'renderer_submit'); assert(shot.frame_reference.frame >= frameBefore, 'a capture of a minimized window shows the current game');
    } finally { client.close(); }
    await new Promise(r => setTimeout(r, 150)); // at most one frame was already in flight
    assert.equal(await drawn(alpha, 400), 0, 'the window suspends again after the capture');
    alpha.window.emit('restore');
    assert((await drawn(alpha, 400)) > 5, 'restoring resumes video');
    console.log('WINDOWS_STAGE: minimized windows suspend video');

    // A named session already shown is focused, never opened twice.
    assert.equal(await windows.open(named('alpha')), alpha);
    assert.equal(windows.instances.length, 2);

    // Another process for this personal root hands its launch over and exits.
    const forwarded = await secondLaunch(['--session-name', 'beta'], {ARES_SERVICE_DIR: forwardedIpc});
    assert.equal(forwarded.code, 0, forwarded.output); assert(forwarded.output.includes(FORWARDED_MARKER), forwarded.output);
    console.log('WINDOWS_STAGE: forwarded launch exited');
    const beta = await ready(await until(() => windows.instances.find(instance => instance.context.sessionName === 'beta'), 'forwarded window'));
    assert.equal(beta.launch.serviceDirectory, forwardedIpc, 'the forwarded launch keeps its own service namespace');
    assert.equal(path.dirname(beta.serviceHost.metadataFile), forwardedIpc);
    console.log('WINDOWS_STAGE: beta ready');
    const duplicate = await secondLaunch(['--session-name', 'alpha']);
    assert.equal(duplicate.code, 0, duplicate.output); assert(duplicate.output.includes(FORWARDED_MARKER), duplicate.output);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(windows.instances.length, 3, 'a forwarded duplicate focuses the existing window');

    console.log('WINDOWS_STAGE: duplicate forwarded');
    // A session owned by another process is refused without disturbing anyone.
    holder = spawn(process.execPath, ['--input-type=module', '-e', `import {SessionRepository} from ${JSON.stringify(new URL('../dist/sessions/repository.js', import.meta.url).href)};const held=await new SessionRepository(process.argv[1]).open('gamma');console.log('HELD');process.stdin.on('end',async()=>{await held.lock.release();process.exit(0);}).resume();`, personal], {env: {...process.env, ELECTRON_RUN_AS_NODE: '1'}, stdio: ['pipe', 'pipe', 'inherit']});
    children.push(holder);
    await new Promise(resolve => { let text = ''; holder.stdout.on('data', data => { text += data; if (text.includes('HELD')) resolve(); }); });
    await assert.rejects(windows.open(named('gamma')), error => error.message === 'storage_busy' && 'existing' in error);
    assert.equal(windows.instances.length, 3);
    holder.stdin.end(); await once(holder, 'close');

    console.log('WINDOWS_STAGE: external owner refused');
    // File → New Window opens a personal window that keeps the source's services.
    const menu = Menu.getApplicationMenu();
    assert(menu.items.some(item => item.role === 'windowmenu'), 'the Window menu lists every window');
    menu.items.find(item => item.label === 'File').submenu.items.find(item => item.label === 'New Window').click(undefined, beta.window);
    const fresh = await ready(await until(() => windows.instances.length === 4 && windows.instances.at(-1), 'New Window'));
    assert.equal(fresh.context.kind, 'personal'); assert.equal(fresh.launch.serviceDirectory, forwardedIpc); assert(fresh.serviceHost.info);
    assert.notEqual(fresh.context.instanceId, first.context.instanceId);

    console.log('WINDOWS_STAGE: new window ready');

    // One watchdog process observes the shared main process for every window.
    const workers = () => execFileSync('pgrep', ['-P', String(process.pid), '-f', 'watchdog-worker'], {encoding: 'utf8'}).split('\n').filter(Boolean);
    assert.equal(workers().length, 1, 'one watchdog per main process');
    for (const instance of windows.instances) await until(async () => (await readWatchdog(instance.serviceHost.info))?.watchdog.main === 'responsive', 'window health observed');

    // Losing one window's kernel lease stops only that window (it used to exit the process).
    const delta = await ready(await windows.open(named('delta')));
    const lease = path.join(managementRoot(personal), 'locks', `session-${delta.context.sessionId}.lock`);
    const helper = execFileSync('pgrep', ['-P', String(process.pid)], {encoding: 'utf8'}).split('\n').filter(Boolean)
      .find(pid => { try { return execFileSync('lsof', ['-p', pid, '-Fn'], {encoding: 'utf8'}).split('\n').includes('n' + lease); } catch { return false; } });
    assert(helper, 'the session lease helper is a child of this process');
    const native = await health(delta);assert(native.native.pid,'the window runs a native host');
    process.kill(Number(helper), 'SIGKILL');
    await until(() => delta.released, 'ownership loss closes the window');
    assert(!windows.instances.includes(delta)); assert.equal(windows.instances.length, 4);
    assert.throws(() => process.kill(native.native.pid, 0), {code: 'ESRCH'}, 'the window stops writing immediately');
    for (const instance of windows.instances) assert((await instance.sessions.request('session.status')).ok, 'other windows keep running');
    console.log('WINDOWS_STAGE: lease loss contained');
    // Closing one window releases only that window's game, endpoint and lock.
    const alphaEndpoint = alpha.serviceHost.metadataFile, alphaHealth = healthPath(alpha.serviceHost.info);
    first.window.emit('focus'); alpha.window.emit('focus');
    assert.deepEqual(audible(), [alpha]);
    alpha.window.close();
    await until(() => alpha.released, 'alpha closed');
    assert.deepEqual(audible(), [first], 'closing the audio window hands audio to the previously focused one');
    assert.equal(windows.instances.length, 3); assert.equal(alpha.window, undefined);
    assert.equal(fs.existsSync(alphaEndpoint), false, 'closed window removes its endpoint');
    assert.equal(fs.existsSync(alphaHealth), false, 'closed window removes its health observation');
    assert.equal(workers().length, 1, 'the shared watchdog keeps observing the other windows');
    for (const instance of windows.instances) assert.equal((await readWatchdog(instance.serviceHost.info))?.watchdog.main, 'responsive');
    const reopened = await new SessionRepository(personal).open('alpha'); await reopened.lock.release();
    for (const instance of windows.instances) assert((await instance.sessions.request('session.status')).ok, 'other windows keep running');
    console.log('WINDOWS_STAGE: alpha closed');
    first.window.close();
    await until(() => first.released, 'first window closed');
    assert.equal(BrowserWindow.getAllWindows().length, 2);
    assert.deepEqual(windows.instances, [beta, fresh]);
    assert.equal(audible().length, 1, 'exactly one window stays audible');
    console.log('WINDOWS_STAGE: first closed');
    passed = true;
    app.quit();
  } catch (error) {
    console.error(error);
    holder?.kill('SIGKILL');
    app.exit(1);
  }
});
