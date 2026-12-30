// Capture argv builder + Windows DPI-aware screen script.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ffmpegArgs, jpegQscale, hasVideoSize, WIN_SCREEN_PS, parseDshowDevices, autoCamDevice, listMonitors, monitorRegion, WIN_MONITORS_PS } from '../agent/capture.js';

test('hasVideoSize accepts WxH sizes and rejects native/empty/garbage', () => {
  assert.equal(hasVideoSize('1280x720'), true);
  assert.equal(hasVideoSize(' 1920x1080 '), true);
  assert.equal(hasVideoSize('native'), false);
  assert.equal(hasVideoSize(''), false);
  assert.equal(hasVideoSize(undefined), false);
  assert.equal(hasVideoSize('big'), false);
  assert.equal(hasVideoSize('1280x720; rm'), false);
});

test('ffmpegArgs requests the camera size before -i on every platform', () => {
  const win = ffmpegArgs({ source: 'cam', device: '0', rate: 15, quality: 85, size: '1280x720', platform: 'win32' });
  assert.deepEqual(win.slice(0, 15), ['-hide_banner', '-loglevel', 'error', '-fflags', 'nobuffer', '-f', 'dshow', '-rtbufsize', '32M', '-framerate', '15', '-video_size', '1280x720', '-i', 'video=0']);
  assert.ok(win.join(' ').includes('-vf fps=15'));
  assert.ok(win.join(' ').includes('-f mjpeg -q:v 6'));
  assert.equal(win[win.length - 1], 'pipe:1');

  const mac = ffmpegArgs({ source: 'cam', rate: 15, quality: 85, size: '1280x720', platform: 'darwin' });
  assert.ok(mac.join(' ').includes('-f avfoundation -video_size 1280x720 -i 0:none'));

  const linux = ffmpegArgs({ source: 'cam', rate: 15, quality: 85, size: '1280x720', platform: 'linux' });
  assert.ok(linux.join(' ').includes('-f v4l2 -video_size 1280x720 -i /dev/video0'));
});

test('ffmpegArgs runs low-latency (no buffered input, flushed packets) without the mjpeg-invalid low_delay flag', () => {
  for (const platform of ['win32', 'linux', 'darwin']) {
    const args = ffmpegArgs({ source: 'cam', rate: 20, quality: 85, size: '1280x720', platform });
    const i = args.indexOf('-i');
    assert.ok(args.slice(0, i).includes('-fflags'), platform + ': -fflags must be an input option');
    assert.ok(args.slice(0, i).includes('nobuffer'), platform);
    // ffmpeg 8/9 rejects '-flags low_delay' for mjpeg (encoder init fails → 0 fps). Keep it out.
    assert.equal(args.includes('-flags'), false, platform + ': -flags low_delay breaks the mjpeg encoder');
    assert.ok(args.join(' ').includes('-flush_packets 1'));
  }
  for (const platform of ['win32', 'linux']) {
    const screen = ffmpegArgs({ source: 'screen', rate: 10, quality: 85, platform });
    assert.equal(screen.includes('-flags'), false, platform + ' screen: no -flags low_delay');
    assert.ok(screen.join(' ').includes('-fflags nobuffer'));
  }
});

test('ffmpegArgs can drop the input -framerate for cameras that reject it (retry ladder)', () => {
  const noRate = ffmpegArgs({ source: 'cam', device: 'Integrated Camera', rate: 20, quality: 85, size: '1280x720', platform: 'win32', inputRate: false });
  assert.equal(noRate.includes('-framerate'), false);
  assert.ok(noRate.join(' ').includes('-vf fps=20'));
  assert.equal(noRate[noRate.indexOf('-i') + 1], 'video=Integrated Camera');
});

test('ffmpegArgs omits -video_size for native cameras and for screen capture', () => {
  const native = ffmpegArgs({ source: 'cam', rate: 15, quality: 85, size: 'native', platform: 'win32' });
  assert.equal(native.includes('-video_size'), false);
  assert.ok(native.join(' ').includes('-f dshow -rtbufsize 32M -framerate 15 -i video=0'));

  const screen = ffmpegArgs({ source: 'screen', rate: 15, quality: 85, size: '1280x720', platform: 'linux', display: ':1' });
  assert.equal(screen.includes('-video_size'), false);
  assert.ok(screen.join(' ').includes('-f x11grab -framerate 15 -draw_mouse 1 -i :1'));
  assert.ok(screen.join(' ').includes('-vf fps=15'));
});

test('jpegQscale maps high quality to a low qscale and clamps both ends', () => {
  assert.equal(jpegQscale(95), 3);
  assert.equal(jpegQscale(85), 6);
  assert.equal(jpegQscale(55), 15);
  assert.equal(jpegQscale(35), 21);
  assert.equal(jpegQscale(200), 3);
  assert.equal(jpegQscale(5), 25);
});

test('Windows screen capture is DPI-aware and still takes quality + interval placeholders', () => {
  assert.match(WIN_SCREEN_PS, /SetProcessDPIAware\(\)/);
  assert.ok(WIN_SCREEN_PS.includes('__QUALITY__'));
  assert.ok(WIN_SCREEN_PS.includes('__INTERVAL__'));
  assert.ok(WIN_SCREEN_PS.indexOf('SetProcessDPIAware') < WIN_SCREEN_PS.indexOf('PrimaryScreen.Bounds'));
});

test('parseDshowDevices reads friendly names and skips alternative names', () => {
  const sample = [
    '[dshow @ 000001] "Integrated Camera" (video)',
    '[dshow @ 000001]   Alternative name "@device_pnp_\\\\?\\usb#vid_04f2#pid_b6d9"',
    '[dshow @ 000001] "OBS Virtual Camera" (video)',
    '[dshow @ 000001] "Microphone (Realtek Audio)" (audio)',
    '[dshow @ 000001]   Alternative name "@device_cm_{33D9A762}"',
  ].join('\n');
  assert.deepEqual(parseDshowDevices(sample), {
    video: ['Integrated Camera', 'OBS Virtual Camera'],
    audio: ['Microphone (Realtek Audio)'],
  });
  assert.deepEqual(parseDshowDevices(''), { video: [], audio: [] });
});

test('autoCamDevice picks the first Windows camera name, null when none, default elsewhere', () => {
  const win = autoCamDevice({ platform: 'win32', list: () => ({ video: ['Integrated Camera', 'OBS Virtual Camera'], audio: [] }) });
  assert.equal(win, 'Integrated Camera');
  assert.equal(autoCamDevice({ platform: 'win32', list: () => ({ video: [], audio: [] }) }), null);
  assert.equal(autoCamDevice({ platform: 'linux', list: () => { throw new Error('should not be called'); } }), undefined);
  assert.equal(autoCamDevice({ platform: 'darwin', list: () => { throw new Error('should not be called'); } }), undefined);
});

test('ffmpegArgs captures a Windows screen with gdigrab (no PowerShell, AV cannot block it)', () => {
  const win = ffmpegArgs({ source: 'screen', rate: 10, quality: 85, platform: 'win32' });
  assert.ok(win.join(' ').includes('-f gdigrab -framerate 10 -draw_mouse 1 -i desktop'));
  assert.ok(win.join(' ').includes('-vf fps=10'));
  assert.ok(win.join(' ').includes('-f mjpeg'));
});

test('ffmpegArgs passes a dshow friendly name unchanged (spaces allowed, no shell quoting)', () => {
  const win = ffmpegArgs({ source: 'cam', device: 'Integrated Camera', rate: 8, quality: 70, size: '1280x720', platform: 'win32' });
  const idx = win.indexOf('-i');
  assert.equal(win[idx + 1], 'video=Integrated Camera');
});

test('ffmpegArgs crops a Windows monitor with gdigrab offsets before -i', () => {
  const mon = { index: 1, label: 'Screen 2', x: 1920, y: 0, width: 2560, height: 1440, primary: false };
  const args = ffmpegArgs({ source: 'screen', rate: 15, quality: 85, platform: 'win32', monitor: mon });
  const i = args.indexOf('-i');
  assert.ok(args.slice(0, i).join(' ').includes('-f gdigrab -framerate 15 -draw_mouse 1 -offset_x 1920 -offset_y 0 -video_size 2560x1440'));
  assert.equal(args[i + 1], 'desktop');
  // Without a monitor the whole desktop is still grabbed the old way (single-screen PCs unchanged).
  const full = ffmpegArgs({ source: 'screen', rate: 15, quality: 85, platform: 'win32' });
  assert.ok(full.join(' ').includes('-f gdigrab -framerate 15 -draw_mouse 1 -i desktop'));
  assert.equal(full.includes('-offset_x'), false);
});

test('ffmpegArgs asks the grabber to paint the remote cursor into the frame (gdigrab + x11grab)', () => {
  // The pointer must be visible on every monitor, cropped or full, before the input is opened.
  for (const monitor of [null, { index: 1, x: 1920, y: 0, width: 2560, height: 1440 }]) {
    const win = ffmpegArgs({ source: 'screen', rate: 15, quality: 85, platform: 'win32', monitor });
    const iWin = win.indexOf('-i');
    assert.ok(win.slice(0, iWin).join(' ').includes('-draw_mouse 1'), 'windows gdigrab draw_mouse before -i');
    const linux = ffmpegArgs({ source: 'screen', rate: 15, quality: 85, platform: 'linux', display: ':1', monitor });
    const iLinux = linux.indexOf('-i');
    assert.ok(linux.slice(0, iLinux).join(' ').includes('-draw_mouse 1'), 'x11grab draw_mouse before -i');
  }
  // Camera capture never gets a draw_mouse flag (it is a screen-grabber option).
  const cam = ffmpegArgs({ source: 'cam', device: '0', rate: 20, quality: 68, platform: 'win32' });
  assert.equal(cam.includes('-draw_mouse'), false);
});

test('ffmpegArgs crops Linux monitors with the X11 display offset', () => {
  const mon = { index: 1, x: 1920, y: 0, width: 2560, height: 1440 };
  const args = ffmpegArgs({ source: 'screen', rate: 8, quality: 70, platform: 'linux', display: ':1', monitor: mon });
  assert.ok(args.join(" ").includes("-f x11grab -framerate 8 -draw_mouse 1 -video_size 2560x1440 -i :1+1920,0"));
  // macOS crops the captured display with a filter when a monitor region is known.
  const mac = ffmpegArgs({ source: 'screen', rate: 8, quality: 70, platform: 'darwin', monitor: mon });
  assert.ok(mac.join(' ').includes('-vf crop=2560:1440:1920:0,fps=8'));
});

test('monitorRegion rejects empty/garbage regions and listMonitors never throws', () => {
  assert.deepEqual(monitorRegion({ x: 0, y: 0, width: 1920, height: 1080 }), { x: 0, y: 0, width: 1920, height: 1080 });
  assert.equal(monitorRegion(null), null);
  assert.equal(monitorRegion({ width: 0, height: 100 }), null);
  assert.equal(monitorRegion({ width: 'x', height: 100 }), null);
  // Linux via injected xrandr output → two monitors, normalised.
  const two = listMonitors({
    platform: 'linux',
    run: () => 'Monitors: 2\n 0: +*DP-1 1920/509x1080/286+0+0  DP-1\n 1: +HDMI-1 1280/339x720/191+1920+0  HDMI-1\n',
  });
  assert.equal(two.length, 2);
  assert.equal(two[1].x, 1920);
  // No xrandr output at all → single full-screen fallback, never an exception.
  const fallback = listMonitors({ platform: 'linux', run: () => '' });
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].index, 0);
  assert.match(WIN_MONITORS_PS, /AllScreens/);
});
