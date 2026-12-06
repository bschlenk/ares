import {test} from 'node:test';
import assert from 'node:assert/strict';
import {launchFromProcess, newWindowLaunch, serviceOverride, validateLaunch} from '../dist/windows/launch.js';
import {IpcDispatcher} from '../dist/windows/ipc.js';

const base = {ARES_SERVICE_DIR: '/isolated/ipc'};

test('a process launch captures its window selection and resolves paths against its own directory', () => {
  const launch = launchFromProcess(['/electron', '/app', '--session-name', 'work', '--no-services', '--services', '--disable-plugins'],
    {...base, ARES_ROM: 'games/a.gb', ARES_SYSTEM: 'Game Boy', ARES_SAVE_DIR: 'saves', ARES_SETTINGS: 'ares.bml', ARES_ENABLE_SERVICES: '1'}, '/launch/cwd');
  assert.deepEqual(launch, {version: 1, sessionName: 'work', services: true, enableServices: true, serviceDirectory: '/isolated/ipc', disablePlugins: true,
    saveDirectory: '/launch/cwd/saves', importSettings: '/launch/cwd/ares.bml', startup: {rom: '/launch/cwd/games/a.gb', system: 'Game Boy'}});
  assert.deepEqual(launchFromProcess(['/electron'], {...base, ARES_HD: '1'}, '/').startup, {hd: true});
  assert.equal(launchFromProcess(['/electron'], {}, '/').serviceDirectory.startsWith('/'), true, 'default service directory is absolute');
  // Chromium appends its own switches; they never select a window.
  assert.equal(launchFromProcess(['/electron', '--original-process-start-time=1'], base, '/').sessionName, undefined);
});

test('invalid selections are rejected before any state is touched', () => {
  assert.throws(() => launchFromProcess(['/e', '--session-name'], base, '/'), /invalid_session_name/);
  assert.throws(() => launchFromProcess(['/e', '--session-name', '--services'], base, '/'), /invalid_session_name/);
  assert.throws(() => launchFromProcess(['/e', '--session-name', '../escape'], base, '/'), /invalid_session_name/);
  assert.throws(() => launchFromProcess(['/e', '--instance-name', 'bad name'], base, '/'), /invalid_instance_name/);
  assert.throws(() => launchFromProcess(['/e', '--session-name', 'a', '--instance-name', 'b'], base, '/'), /conflicting_session_and_instance_name/);
});

test('forwarded launches are strictly validated', () => {
  const valid = {version: 1, enableServices: false, serviceDirectory: '/ipc', disablePlugins: false};
  assert.deepEqual(validateLaunch(valid), valid);
  assert.deepEqual(validateLaunch(JSON.parse(JSON.stringify({...valid, startup: {rom: '/a.gb', media: ['/b.bin'], silent: true}}))).startup, {rom: '/a.gb', media: ['/b.bin'], silent: true});
  for (const invalid of [null, [], {...valid, version: 2}, {...valid, extra: true}, {...valid, serviceDirectory: 'relative'},
    {...valid, serviceDirectory: '/a\0b'}, {...valid, enableServices: 'yes'}, {...valid, services: 1}, {...valid, sessionName: 'a b'},
    {...valid, saveDirectory: 'saves'}, {...valid, startup: {rom: 'a.gb'}}, {...valid, startup: {media: ['/b']}}, {...valid, startup: {hd: 'true'}},
    {...valid, startup: {command: 'rm'}}])
    assert.throws(() => validateLaunch(invalid), /invalid_/, JSON.stringify(invalid));
});

test('New Window keeps the service namespace and safety switches, never the session, label, game or private overrides', () => {
  const source = launchFromProcess(['/e', '--session-name', 'work', '--disable-plugins'], {...base, ARES_ROM: '/a.gb', ARES_SAVE_DIR: '/s', ARES_ENABLE_SERVICES: '1'}, '/');
  assert.deepEqual(newWindowLaunch(source), {version: 1, enableServices: true, serviceDirectory: '/isolated/ipc', disablePlugins: true});
});

test('service enablement follows explicit switches, then named sessions and endpoint labels, then the preference', () => {
  const launch = extra => validateLaunch({version: 1, enableServices: false, serviceDirectory: '/ipc', disablePlugins: false, ...extra});
  assert.equal(serviceOverride(launch({})), undefined);
  assert.equal(serviceOverride(launch({enableServices: true})), true);
  assert.equal(serviceOverride(launch({instanceName: 'kirby'})), true);
  assert.equal(serviceOverride(launch({sessionName: 'work'})), true);
  assert.equal(serviceOverride(launch({sessionName: 'work', services: false})), false);
});

test('IPC is registered once per channel and reaches only the bound sender', async () => {
  const handlers = new Map(), listeners = new Map();
  const dispatcher = new IpcDispatcher({handle: (channel, fn) => { assert(!handlers.has(channel)); handlers.set(channel, fn); }, on: (channel, fn) => { assert(!listeners.has(channel)); listeners.set(channel, fn); }});
  const a = {id: 1}, b = {id: 2}, stranger = {id: 3}, seen = [];
  const left = dispatcher.channels(), right = dispatcher.channels();
  left.handle('status', (_event, value) => `left:${value}`); right.handle('status', (_event, value) => `right:${value}`);
  left.on('ready', event => seen.push(['left', event.sender.id])); right.on('ready', event => seen.push(['right', event.sender.id]));
  assert.throws(() => left.handle('status', () => {}), /duplicate_ipc_handler/);
  dispatcher.bind(a, left); dispatcher.bind(b, right);
  assert.throws(() => dispatcher.bind(a, right), /webcontents_already_bound/);
  assert.equal(handlers.size, 1); assert.equal(listeners.size, 1);
  assert.equal(await handlers.get('status')({sender: a}, 1), 'left:1');
  assert.equal(await handlers.get('status')({sender: b}, 2), 'right:2');
  assert.throws(() => handlers.get('status')({sender: stranger}, 3), /invalid_sender/);
  for (const sender of [a, b, stranger]) listeners.get('ready')({sender});
  assert.deepEqual(seen, [['left', 1], ['right', 2]]);
  dispatcher.unbind(a);
  assert.throws(() => handlers.get('status')({sender: a}, 4), /invalid_sender/);
});
