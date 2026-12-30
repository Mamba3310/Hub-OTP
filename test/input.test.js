// Remote input: coordinate mapping, trailing move flush and Windows DPI-awareness.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mapPoint, InputInjector, WIN_PS, WIN_SCREEN_SIZE_PS } from '../agent/input.js';

test('mapPoint maps normalized console coords to inclusive remote pixels', () => {
  const size = { width: 1920, height: 1080 };
  assert.deepEqual(mapPoint({ x: 0, y: 0 }, size), { x: 0, y: 0 });
  assert.deepEqual(mapPoint({ x: 1, y: 1 }, size), { x: 1919, y: 1079 });
  assert.deepEqual(mapPoint({ x: 0.5, y: 0.5 }, size), { x: 960, y: 540 });
  assert.deepEqual(mapPoint({ x: 0.25, y: 0.75 }, { width: 1280, height: 720 }), { x: 320, y: 539 });
});

test('mapPoint clamps out-of-range and missing coordinates instead of clicking off-screen', () => {
  const size = { width: 1000, height: 500 };
  assert.deepEqual(mapPoint({ x: 1.4, y: -0.2 }, size), { x: 999, y: 0 });
  assert.deepEqual(mapPoint({}, size), { x: 0, y: 0 });
  assert.deepEqual(mapPoint({ x: NaN, y: undefined }, size), { x: 0, y: 0 });
  assert.deepEqual(mapPoint({ x: 0.5, y: 0.5 }, { width: 1, height: 1 }), { x: 0, y: 0 });
});

test('Windows input script is DPI-aware before it moves a cursor (scaled displays land on target)', () => {
  assert.match(WIN_PS, /SetProcessDPIAware\(\)/);
  assert.ok(WIN_PS.indexOf('SetProcessDPIAware') < WIN_PS.indexOf('while ($true)'));
  assert.match(WIN_SCREEN_SIZE_PS, /SetProcessDPIAware\(\)/);
  assert.ok(WIN_SCREEN_SIZE_PS.indexOf('SetProcessDPIAware') < WIN_SCREEN_SIZE_PS.indexOf('PrimaryScreen.Bounds'));
});

test('rapid moves are throttled and the final position is still delivered', async () => {
  const inj = new InputInjector();
  const lines = [];
  inj._line = (l) => lines.push(l);
  const size = { width: 1920, height: 1080 };
  for (let i = 1; i <= 10; i++) inj.send({ kind: 'move', x: i / 10, y: i / 10 }, size);
  assert.ok(lines.length >= 1, 'first move goes out immediately');
  assert.ok(lines.length < 10, 'the burst is throttled');
  await new Promise((r) => setTimeout(r, 40));
  const last = lines[lines.length - 1];
  assert.equal(last, 'm 1919 1079'); // resting at x=1,y=1: the final position is flushed, not dropped
  inj.dispose();
});

test('a click sends its own exact position as the move right before the button event', () => {
  const inj = new InputInjector();
  const lines = [];
  inj._line = (l) => lines.push(l);
  inj.send({ kind: 'down', x: 0.5, y: 0.5, button: 0 }, { width: 1001, height: 501 });
  assert.deepEqual(lines, ['m 500 250', 'd 0']);
  inj.dispose();
});

test('input events carry a monitor offset so screen 2 coordinates land on screen 2', () => {
  const inj = new InputInjector();
  const lines = [];
  inj._line = (l) => lines.push(l);
  // Middle of a 2560x1440 second monitor that starts at x=1920.
  inj.send({ kind: 'down', x: 0.5, y: 0.5, button: 0 }, { width: 2560, height: 1440 }, { x: 1920, y: 0 });
  assert.deepEqual(lines, ['m ' + (1920 + 1280) + ' ' + 720, 'd 0']);
  inj.dispose();
});
