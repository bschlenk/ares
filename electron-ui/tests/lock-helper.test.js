import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync, execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {hostExecutable, lockExecutable, KernelLock} from '../dist/sessions/locks.js';

const host = hostExecutable(), helper = lockExecutable();
function fixture(t) { const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ares-lock-helper-'))); fs.chmodSync(root, 0o700); t.after(() => fs.rmSync(root, {recursive: true, force: true})); return root; }
/** Start a holder; resolves with its first protocol line. */
async function hold(binary, args, descriptor) {
  const child = spawn(binary, args, {stdio: ['pipe', 'pipe', 'pipe', 'ignore', ...(descriptor === undefined ? [] : [descriptor])]});
  let output = ''; child.stdout.on('data', data => { output += data; });
  const closed = once(child, 'close');
  await Promise.race([new Promise(resolve => child.stdout.once('data', resolve)), closed]);
  return {child, closed, output: () => output};
}
const open = file => fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);

test('the app holds locks in the small helper beside its host', () => {
  assert.equal(path.basename(helper), 'ares-lock-helper', 'build ares-electron-host, which also builds ares-lock-helper');
  assert.equal(path.dirname(helper), path.resolve(path.dirname(host)));
  assert(fs.statSync(helper).size < fs.statSync(host).size / 50);
  assert.doesNotMatch(execFileSync('otool', ['-L', helper], {encoding: 'utf8'}), /SDL|MoltenVK|Cocoa/, 'the helper links no emulator runtime');
});

for (const [label, binary] of [['helper', helper], ['host', host]]) {
  test(`${label}: exclusive, shared and service locks keep the host protocol`, async t => {
    const root = fixture(t), file = path.join(root, 'a.lock');
    // The lock belongs to the open file, which the owner (and later the native
    // writer) shares with its holder. Like KernelLock, close it on release.
    const acquire = async (mode) => { const fd = open(file); const holder = await hold(binary, [mode, '4'], fd); return {...holder, fd}; };
    const release = async holder => { holder.child.stdin.end(); const result = await holder.closed; fs.closeSync(holder.fd); return result; };
    const first = await acquire('--storage-lock-fd');
    assert.equal(first.output(), 'locked\n');
    const busy = await acquire('--storage-shared-fd');
    assert.deepEqual(await busy.closed, [3, null]); assert.equal(busy.output(), 'busy\n'); fs.closeSync(busy.fd);
    assert.deepEqual(await release(first), [0, null]); assert.equal(first.output(), 'locked\nreleased\n');
    const shared = [await acquire('--storage-shared-fd'), await acquire('--storage-shared-fd')];
    for (const holder of shared) assert.equal(holder.output(), 'locked\n');
    const exclusive = await acquire('--storage-lock-fd');
    assert.deepEqual(await exclusive.closed, [3, null]); fs.closeSync(exclusive.fd);
    for (const holder of shared) await release(holder);
    // The owner's retained descriptor keeps the lock after its holder exits.
    const retained = await acquire('--storage-lock-fd');
    retained.child.kill('SIGKILL'); await retained.closed;
    const blocked = await acquire('--storage-lock-fd');
    assert.deepEqual(await blocked.closed, [3, null]); fs.closeSync(blocked.fd);
    fs.closeSync(retained.fd);
    assert.deepEqual(await release(await acquire('--storage-lock-fd')), [0, null]);
    // A killed holder releases its claim; the service lock reports nothing when busy.
    const service = path.join(root, 'named.lock');
    const owner = await hold(binary, ['--service-lock', service]);
    assert.equal(owner.output(), 'locked\n');
    const rival = await hold(binary, ['--service-lock', service]);
    assert.deepEqual(await rival.closed, [3, null]); assert.equal(rival.output(), '');
    owner.child.kill('SIGKILL'); await owner.closed;
    const next = await hold(binary, ['--service-lock', service]);
    assert.equal(next.output(), 'locked\n'); next.child.stdin.end(); assert.deepEqual(await next.closed, [0, null]);
    // Insecure lock files are refused.
    fs.writeFileSync(path.join(root, 'open.lock'), ''); fs.chmodSync(path.join(root, 'open.lock'), 0o644);
    const insecure = await hold(binary, ['--storage-lock', path.join(root, 'open.lock')]);
    assert.deepEqual(await insecure.closed, [3, null]);
  });
}

test('volume case probe and argument errors', t => {
  const root = fixture(t);
  for (const binary of [helper, host]) {
    const probe = spawnSync(binary, ['--storage-case-sensitive', root], {encoding: 'utf8'});
    assert.equal(probe.status, 0, probe.stderr); assert.match(probe.stdout, /^[01]\n$/);
  }
  assert.equal(spawnSync(helper, ['--rom', 'x'], {encoding: 'utf8'}).status, 64);
});

test('KernelLock acquires through the helper in both modes', async t => {
  const root = fixture(t), file = path.join(root, 'kernel.lock');
  const asyncLock = await KernelLock.acquire(file);
  await assert.rejects(KernelLock.acquire(file, {timeoutMs: 0}), /storage_busy/);
  await asyncLock.release();
  const syncLock = KernelLock.acquireSync(file, {timeoutMs: 0});
  assert.throws(() => KernelLock.acquireSync(file, {timeoutMs: 0}), /storage_busy/);
  syncLock.releaseSync();
  await (await KernelLock.acquire(file, {timeoutMs: 0})).release();
});
