import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {nearestInDirection, directionalScore} from '../dist/browser/ui/gamepad/spatial.js';
import {PadReader, REPEAT_DELAY_MS, REPEAT_INTERVAL_MS} from '../dist/browser/ui/gamepad/reader.js';
import {GamepadHelper, gamepadHelperFor} from '../dist/windows/gamepad-helper.js';

const box = (left, top, width = 100, height = 30) => ({left, top, right: left + width, bottom: top + height});

test('prefers the aligned control over a closer diagonal one', () => {
  const from = box(0, 0);
  const aligned = box(0, 100), diagonal = box(150, 40);
  assert.equal(nearestInDirection(from, [diagonal, aligned], 'down'), 1);
});

test('only considers candidates in the requested direction', () => {
  const from = box(100, 100);
  const candidates = [box(100, 0), box(100, 200), box(0, 100), box(250, 100)];
  assert.equal(nearestInDirection(from, candidates, 'up'), 0);
  assert.equal(nearestInDirection(from, candidates, 'down'), 1);
  assert.equal(nearestInDirection(from, candidates, 'left'), 2);
  assert.equal(nearestInDirection(from, candidates, 'right'), 3);
  assert.equal(nearestInDirection(from, [box(100, 100)], 'down'), -1, 'an identical box lies in no direction');
});

test('a nested box is not reachable in both directions', () => {
  const outer = box(0, 0, 300, 300), inner = box(50, 50, 50, 50);
  assert.equal(directionalScore(outer, inner, 'down'), undefined);
  assert.equal(directionalScore(outer, inner, 'up'), undefined);
});

test('moves across a row of buttons in order', () => {
  const row = [box(0, 0, 60), box(70, 0, 60), box(140, 0, 60)];
  assert.equal(nearestInDirection(row[0], row.slice(1), 'right'), 0);
  assert.equal(nearestInDirection(row[2], row.slice(0, 2), 'left'), 1);
});

const pad = (pressed = [], axes = [0, 0, 0, 0]) => ({mapping: 'standard', connected: true, axes,
  buttons: Array.from({length: 17}, (_, i) => ({pressed: pressed.includes(i)}))});

test('reports presses on the edge and repeats only directions', () => {
  const reader = new PadReader();
  assert.deepEqual(reader.read([pad([0, 13])], 0).presses, [{button: 'a', repeat: false}, {button: 'down', repeat: false}]);
  assert.deepEqual(reader.read([pad([0, 13])], REPEAT_DELAY_MS - 1).presses, []);
  assert.deepEqual(reader.read([pad([0, 13])], REPEAT_DELAY_MS).presses, [{button: 'down', repeat: true}]);
  assert.deepEqual(reader.read([pad([0, 13])], REPEAT_DELAY_MS + REPEAT_INTERVAL_MS).presses, [{button: 'down', repeat: true}]);
  assert.deepEqual(reader.read([pad()], 1000).presses, []);
  assert.deepEqual(reader.read([pad([0])], 1001).presses, [{button: 'a', repeat: false}]);
});

test('a button held before reading began is not a new press later', () => {
  const reader = new PadReader();
  reader.read([pad([0])], 0);
  assert.deepEqual(reader.read([pad([0])], 5000).presses, []);
});

test('maps the menu button, the left stick and merges pads', () => {
  const reader = new PadReader();
  assert.deepEqual(reader.read([pad([16])], 0).presses, [{button: 'menu', repeat: false}]);
  assert.deepEqual(reader.read([pad([], [0.9, 0.2])], 1).presses, [{button: 'right', repeat: false}]);
  const frame = reader.read([null, pad([], [0, -0.9, 0, 0.5]), {...pad([1]), mapping: ''}, pad([2])], 2);
  assert.deepEqual(frame.presses, [{button: 'up', repeat: false}, {button: 'x', repeat: false}], 'non-standard pads are ignored');
  assert.equal(frame.scroll.y, 0.5);
  assert.deepEqual([...reader.rawHeld], [2]);
  assert.deepEqual(new PadReader().read([pad([16])], 0, -1).presses, [], 'a disabled menu button is not reported');
});

test('GamepadHelper forwards guide and misc1 events and stops cleanly', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ares-gamepad-helper-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const script = path.join(dir, 'mock-helper.sh');
  fs.writeFileSync(script, [
    '#!/bin/sh',
    'echo \'{"type":"ready"}\'',
    'echo \'not-json\'',
    'echo \'{"type":"button","button":"guide"}\'',
    'echo \'{"type":"button","button":"misc1"}\'',
    'cat > /dev/null',
  ].join('\n'), {mode: 0o755});
  const seen = [];
  const errors = [];
  const helper = new GamepadHelper({
    executable: script,
    onButton: button => seen.push(button),
    onError: error => errors.push(error),
  });
  t.after(() => helper.stop());
  helper.start();
  for (let i = 0; i < 100 && seen.length < 2; ++i) await new Promise(resolve => setTimeout(resolve, 10));
  helper.stop();
  assert.deepEqual(seen, ['guide', 'misc1']);
  assert.deepEqual(errors, []);
});

test('gamepadHelperFor resolves beside the host and real helper starts cleanly', async t => {
  const host = path.resolve(import.meta.dirname, '../../build_macos/workbench/bin/ares-electron-host');
  const helperPath = gamepadHelperFor(host);
  if (!helperPath) { t.skip('ares-gamepad-helper not built in build_macos/workbench'); return; }
  const errors = [];
  const helper = new GamepadHelper({executable: helperPath, onButton: () => {}, onError: error => errors.push(error)});
  helper.start();
  await new Promise(resolve => setTimeout(resolve, 150));
  helper.stop();
  assert.deepEqual(errors, []);
});
