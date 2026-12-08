import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {build, transform, setEsbuildIdleMs} from '../dist/services/esbuild.js';

const services = () => execFileSync('pgrep', ['-P', String(process.pid), '-f', 'esbuild'], {encoding: 'utf8'}).split('\n').filter(Boolean).length;
const pgrepNone = () => { try { return services(); } catch (error) { if (error.status === 1) return 0; throw error; } };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('the esbuild service stops once builds go idle and restarts on demand', async () => {
  setEsbuildIdleMs(150);
  assert.equal((await transform('let a: number = 1', {loader: 'ts'})).code.trim(), 'let a = 1;');
  assert.equal(pgrepNone(), 1, 'a build starts the service');
  // Overlapping work keeps it alive until the last call settles.
  const slow = build({stdin: {contents: 'export const b: number = 2', loader: 'ts'}, write: false, format: 'esm'});
  await sleep(50);
  await slow;
  assert.equal(pgrepNone(), 1);
  await sleep(400);
  assert.equal(pgrepNone(), 0, 'idle service is stopped');
  const again = await build({stdin: {contents: 'export const c: number = 3', loader: 'ts'}, write: false, format: 'esm'});
  assert.match(again.outputFiles[0].text, /c = 3/);
  assert.equal(pgrepNone(), 1, 'the next build restarts it');
  await sleep(400);
  assert.equal(pgrepNone(), 0);
});
