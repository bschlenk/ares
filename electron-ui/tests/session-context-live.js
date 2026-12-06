import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import electron from 'electron';
import {FORWARDED_MARKER} from '../dist/windows/launch.js';

// The first launch owns the personal root's process; later launches (each with
// its own service directory) hand their window to it and exit.
const temporary = fs.mkdtempSync('/tmp/ares-context-'), children = [];
const profile = path.join(temporary, 'personal'); fs.mkdirSync(profile);
const preferencesFile = path.join(profile, 'preferences.json');
fs.writeFileSync(preferencesFile, JSON.stringify({version: 1, values: {'presentation.theme': 'green', 'agent.enabled': false, 'future.value': 7}}));
let sequence = 0, request = 0;
function launch(name) {
  const env = {...process.env};
  for (const key of Object.keys(env)) if (key.startsWith('ARES_') && key !== 'ARES_HOST') delete env[key];
  Object.assign(env, {ARES_PROFILE_DIR: profile, ARES_SERVICE_DIR: path.join(temporary, 'ipc-' + sequence++), ARES_ENABLE_SERVICES: '1', ARES_BACKGROUND_TEST: '1', ARES_DEFAULT_PLUGINS: '0', ARES_SILENT: '1'});
  const child = spawn(electron, [new URL('./electron-session-context.js', import.meta.url).pathname, ...(name ? ['--session-name', name] : [])], {env, stdio: ['ignore', 'pipe', 'pipe', 'ipc']});
  const result = {child, output: '', closed: once(child, 'close'), serviceDirectory: env.ARES_SERVICE_DIR};
  for (const stream of [child.stdout, child.stderr]) stream.on('data', value => result.output += value);
  children.push(result); return result;
}
function contexts(result) { return [...result.output.matchAll(/CONTEXT_READY (.+)\n/g)].map(match => JSON.parse(match[1])); }
async function next(result, predicate, after = 0) {
  for (let attempt = 0; attempt < 600; attempt++) {
    const found = contexts(result).slice(after).find(predicate);
    if (found) return found;
    if (result.child.exitCode !== null) throw new Error(result.output);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('session context startup timeout: ' + result.output);
}
function call(result, message) {
  return new Promise((resolve, reject) => {
    const id = ++request, timer = setTimeout(() => reject(new Error('harness timeout')), 20000);
    const listener = value => { if (value.id !== id) return; clearTimeout(timer); result.child.off('message', listener); value.error ? reject(new Error(value.error)) : resolve(value); };
    result.child.on('message', listener); result.child.send({id, ...message});
  });
}
async function forwarded(result) {
  const [code] = await result.closed;
  assert.equal(code, 0, result.output); assert(result.output.includes(FORWARDED_MARKER), result.output);
}
const timer = setTimeout(() => { for (const result of children) result.child.kill('SIGKILL'); }, 45000);
try {
  const primary = launch(); const first = await next(primary, value => value.context.kind === 'personal');
  assert.equal(first.context.dataRoot, fs.realpathSync(profile));
  assert.equal(first.storagePath, path.join(first.context.runtimeRoot, 'browser'));
  const named = launch('work'); await forwarded(named);
  const context = await next(primary, value => value.context.sessionName === 'work');
  assert.equal(context.context.kind, 'named'); assert.equal(context.initialTheme, 'green');
  assert.equal(context.pid, first.pid, 'one process owns every window of the personal root');
  assert.equal(context.serviceDirectory, named.serviceDirectory, 'a forwarded window keeps its launch service directory');
  assert.notEqual(context.context.dataRoot, profile);
  assert.notEqual(context.context.runtimeRoot, first.context.runtimeRoot);
  assert.notEqual(context.storagePath, first.storagePath);
  await call(primary, {operation: 'theme', instance: context.context.instanceId, theme: 'paper'});
  assert.equal(JSON.parse(fs.readFileSync(preferencesFile)).values['presentation.theme'], 'green');
  // A duplicate named launch from another service directory focuses the owner.
  const duplicate = launch('work'); await forwarded(duplicate);
  await new Promise(resolve => setTimeout(resolve, 300));
  const listed = (await call(primary, {operation: 'windows'})).windows;
  assert.deepEqual(listed.filter(window => window.sessionName === 'work').map(window => window.instance), [context.context.instanceId]);
  assert.equal(contexts(primary).filter(value => value.context.sessionName === 'work').length, 1);
  const other = launch('other'); await forwarded(other);
  const second = await next(primary, value => value.context.sessionName === 'other');
  assert.notEqual(second.context.sessionId, context.context.sessionId);
  await call(primary, {operation: 'close', instance: context.context.instanceId});
  const reported = contexts(primary).length;
  const reopened = launch('work'); await forwarded(reopened);
  const again = await next(primary, value => value.context.sessionName === 'work', reported);
  assert.equal(again.context.sessionId, context.context.sessionId);
  assert.equal(again.context.dataRoot, context.context.dataRoot);
  assert.notEqual(again.context.instanceId, context.context.instanceId);
  assert.equal(again.initialTheme, 'paper');
  assert.equal(JSON.parse(fs.readFileSync(preferencesFile)).values['future.value'], 7);
  primary.child.kill('SIGTERM'); assert.equal((await primary.closed)[0], 0, primary.output);
  console.log('SESSION_CONTEXT_PASS: personal paths, named creation/reopen, private runtime and browser storage, one process per personal root, cross-service duplicate resolution');
} catch (error) { console.error(error); process.exitCode = 1; }
finally {
  clearTimeout(timer);
  for (const result of children) if (result.child.exitCode === null && result.child.signalCode === null) result.child.kill('SIGTERM');
  await Promise.all(children.map(result => result.closed));
  fs.rmSync(temporary, {recursive: true, force: true});
}
