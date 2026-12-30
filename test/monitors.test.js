// Monitor discovery + selection helpers: parsing OS output, normalization, screen picking.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultMonitors, parseWinMonitors, parseXrandrMonitors, parseXrandrConnected,
  normalizeMonitors, selectScreens, resolveScreens, MAX_SCREENS,
} from '../shared/monitors.js';

test('parseWinMonitors reads DPI-aware Screen.AllScreens lines', () => {
  const out = parseWinMonitors([
    '\\\\.\\DISPLAY1|0|0|1920|1080|1',
    '\\\\.\\DISPLAY2|1920|0|2560|1440|0',
    'garbage line',
    '\\\\.\\DISPLAY3|0|0|0|0|0',
  ].join('\r\n'));
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { label: 'DISPLAY1', x: 0, y: 0, width: 1920, height: 1080, primary: true });
  assert.deepEqual(out[1], { label: 'DISPLAY2', x: 1920, y: 0, width: 2560, height: 1440, primary: false });
});

test('parseXrandrMonitors and parseXrandrConnected read Linux multi-monitor output', () => {
  const list = [
    'Monitors: 2',
    ' 0: +*HDMI-1 1920/509x1080/286+0+0  HDMI-1',
    ' 1: +DP-1 2560/597x1440/336+1920+0  DP-1',
  ].join('\n');
  const parsed = parseXrandrMonitors(list);
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[0], { label: 'HDMI-1', x: 0, y: 0, width: 1920, height: 1080, primary: true });
  assert.deepEqual(parsed[1], { label: 'DP-1', x: 1920, y: 0, width: 2560, height: 1440, primary: false });

  const connected = parseXrandrConnected([
    'Screen 0: minimum 8 x 8, current 4480 x 1440, maximum 32767 x 32767',
    'HDMI-1 connected primary 1920x1080+0+0 (normal left inverted right x axis y axis) 509mm x 286mm',
    'DP-1 connected 2560x1440+1920+0 (normal) 597mm x 336mm',
    'eDP-1 disconnected (normal)',
  ].join('\n'));
  assert.equal(connected.length, 2);
  assert.equal(connected[0].primary, true);
  assert.equal(connected[1].x, 1920);
  assert.equal(connected[1].width, 2560);
  assert.deepEqual(parseXrandrMonitors(''), []);
});

test('normalizeMonitors builds dense indexes, drops junk and always returns at least one monitor', () => {
  assert.deepEqual(normalizeMonitors(null), defaultMonitors());
  assert.deepEqual(normalizeMonitors([]), defaultMonitors());
  const cleaned = normalizeMonitors([
    { index: 1, label: 'Right', x: 1920, y: 0, width: 2560, height: 1440, primary: false },
    { index: 0, label: 'Left', x: 0, y: 0, width: 1920, height: 1080, primary: true },
    { index: 0, label: 'dupe', width: 100, height: 100 },
    null, { label: 'bad', width: 0, height: 0 },
  ]);
  assert.deepEqual(cleaned.map((m) => m.index), [0, 1]);
  assert.equal(cleaned[0].label, 'Left');
  assert.equal(cleaned[1].label, 'Right');
  // Gaps in indexes are closed so screen N always means the Nth monitor.
  const gap = normalizeMonitors([{ index: 3, label: 'Third', width: 800, height: 600 }]);
  assert.equal(gap[0].index, 0);
  assert.equal(gap.length, 1);
});

test('selectScreens handles all, one number, a subset, and out-of-range picks', () => {
  const mons = normalizeMonitors([
    { index: 0, width: 1920, height: 1080, primary: true },
    { index: 1, width: 2560, height: 1440 },
    { index: 2, width: 1280, height: 720 },
  ]);
  assert.deepEqual(selectScreens(undefined, mons), [0, 1, 2]);
  assert.deepEqual(selectScreens('all', mons), [0, 1, 2]);
  assert.deepEqual(selectScreens(1, mons), [1]);
  assert.deepEqual(selectScreens([2, 0, 2, 9, -1, 'x'], mons), [0, 2]);
  assert.deepEqual(selectScreens([9], mons), [0]); // nothing valid → primary screen
  assert.deepEqual(selectScreens([], mons), [0]);
  assert.deepEqual(resolveScreens('all', mons), [0, 1, 2]);
  assert.deepEqual(resolveScreens([1], mons), [1]);
  const many = normalizeMonitors(Array.from({ length: 8 }, (_, i) => ({ index: i, width: 800, height: 600 })));
  assert.equal(selectScreens('all', many).length, MAX_SCREENS);
});

