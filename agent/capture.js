// Capture backends: produce JPEG frames from a screen or camera source with zero npm deps.
// Strategy per source:
//   screen/windows -> resident PowerShell CopyFromScreen loop (built in to Windows)
//   screen/mac     -> ffmpeg avfoundation if present, else resident screencapture loop
//   screen/linux   -> ffmpeg x11grab
//   cam/*          -> ffmpeg avfoundation/dshow/v4l2
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createJpegSplitter } from './mjpeg.js';
import { parseWinMonitors, parseXrandrMonitors, parseXrandrConnected, normalizeMonitors, defaultMonitors } from '../shared/monitors.js';
import { hiddenPowerShellArgs, hiddenSpawnOptions } from './silent.js';

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

export function hasTool(name) {
  const probe = IS_WIN ? spawnSync('where', [name], hiddenSpawnOptions({ stdio: 'ignore' })) : spawnSync('which', [name], { stdio: 'ignore' });
  return probe.status === 0;
}

export const WIN_SCREEN_PS = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
# DPI-aware: without this a scaled display (125%/150%) reports a shrunken size and looks blurry.
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class SwiftDpi {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
[void][SwiftDpi]::SetProcessDPIAware()
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$enc = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$params = New-Object System.Drawing.Imaging.EncoderParameters 1
$params.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]__QUALITY__)
$out = [Console]::OpenStandardOutput()
$interval = __INTERVAL__
while ($true) {
  try {
    $g.CopyFromScreen($b.X, $b.Y, 0, 0, $bmp.Size)
    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, $enc, $params)
    $bytes = $ms.ToArray()
    $out.Write([BitConverter]::GetBytes([int]$bytes.Length), 0, 4)
    $out.Write($bytes, 0, $bytes.Length)
    $out.Flush()
  } catch { }
  Start-Sleep -Milliseconds $interval
}
`;

function runPowerShell(script) {
  return spawn('powershell.exe', hiddenPowerShellArgs(script, { sta: true }), hiddenSpawnOptions());
}

// One-shot Windows monitor list: NAME|X|Y|W|H|PRIMARY per screen (DPI-aware physical pixels).
export const WIN_MONITORS_PS = 'Add-Type @\" using System; using System.Runtime.InteropServices; public class SwiftMonDpi { [DllImport(\"user32.dll\")] public static extern bool SetProcessDPIAware(); } \"@; [void][SwiftMonDpi]::SetProcessDPIAware(); Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::AllScreens | ForEach-Object { \"$($_.DeviceName)|$($_.Bounds.X)|$($_.Bounds.Y)|$($_.Bounds.Width)|$($_.Bounds.Height)|$([int]$_.Primary)\" }';

// Every monitor attached to this PC, in the shared shape {index,label,x,y,width,height,primary}.
// Never throws: falls back to one full-screen monitor so capture always works.
export function listMonitors({ platform = process.platform, run = null } = {}) {
  try {
    let list = [];
    if (platform === 'win32') {
      const r = spawnSync('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', WIN_MONITORS_PS], hiddenSpawnOptions({ encoding: 'utf8' }));
      list = parseWinMonitors(r && r.stdout || '');
    } else if (platform === 'linux') {
      const r = run ? { stdout: run('xrandr', ['--listmonitors']) } : spawnSync('xrandr', ['--listmonitors'], { encoding: 'utf8' });
      list = parseXrandrMonitors(r && r.stdout || '');
      if (!list.length) {
        const r2 = run ? { stdout: run('xrandr', []) } : spawnSync('xrandr', [], { encoding: 'utf8' });
        list = parseXrandrConnected(r2 && r2.stdout || '');
      }
    }
    if (!list.length) return defaultMonitors();
    return normalizeMonitors(list);
  } catch {
    return defaultMonitors();
  }
}

// Windows dshow lists devices as: [dshow @ ..] "Integrated Camera" (video)
// (plus an "Alternative name ..." line per device that we skip). dshow needs the friendly name,
// NOT an index — "video=0" makes ffmpeg fail with "Could not find video device with name [0]".
export function parseDshowDevices(stderr = '') {
  const video = [], audio = [];
  for (const line of String(stderr).split(/\r?\n/)) {
    if (/Alternative name/i.test(line)) continue;
    const m = /\]\s+"([^"]+)"\s+\((video|audio)\)/i.exec(line);
    if (m) (m[2].toLowerCase() === 'video' ? video : audio).push(m[1]);
  }
  return { video, audio };
}

export function listDevices({ platform = process.platform, run = null } = {}) {
  const isWin = platform === 'win32';
  const isMac = platform === 'darwin';
  if (run === null && !hasTool('ffmpeg')) return { ffmpeg: false, devices: 'ffmpeg not found on PATH (install ffmpeg for camera/a11y capture)', video: [], audio: [] };
  const args = isWin ? ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy']
    : isMac ? ['-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', 'dummy']
    : ['-hide_banner', '-f', 'v4l2', '-list_devices', 'true', '-i', '/dev/video0'];
  const stderr = run ? run(args) : (spawnSync('ffmpeg', args, hiddenSpawnOptions({ encoding: 'utf8' })).stderr || '');
  const lines = String(stderr).split('\n').filter((l) => l.trim());
  const parsed = isWin ? parseDshowDevices(stderr) : { video: [], audio: [] };
  return { ffmpeg: true, devices: lines.slice(-40).join('\n'), video: parsed.video, audio: parsed.audio };
}

// First camera the OS can actually open. Windows: friendly name from dshow (null = no camera);
// other platforms: undefined = keep the platform default device (0 / /dev/video0).
export function autoCamDevice({ platform = process.platform, list = listDevices } = {}) {
  if (platform !== 'win32') return undefined;
  const r = list({ platform });
  const video = Array.isArray(r && r.video) ? r.video : [];
  return video.length ? video[0] : null;
}

const VIDEO_SIZE_RE = /^\d{2,5}x\d{2,5}$/;

export function hasVideoSize(size) {
  return VIDEO_SIZE_RE.test(String(size || '').trim());
}

// JPEG quality 20..96 -> ffmpeg -q:v scale 31..2 (2 is near-lossless).
export function jpegQscale(quality) {
  const q = Math.max(20, Math.min(96, Number(quality) || 70));
  return Math.max(2, Math.min(31, Math.round(31 - (q / 100) * 29)));
}

// Pure ffmpeg argv builder (exported for tests). `size` is a camera request like '1280x720';
// 'native' / empty captures at the device default. Screen capture is always native resolution.
export function ffmpegArgs({ source = 'cam', device, rate = 8, quality = 70, size = '', display = '', platform = process.platform, inputRate = true, monitor = null } = {}) {
  const isWin = platform === 'win32';
  const isMac = platform === 'darwin';
  // -fflags nobuffer: never sit on input frames waiting to fill a buffer (that is pure live-view lag).
  const inputArgs = ['-fflags', 'nobuffer'];
  if (source === 'screen') {
    // Per-monitor capture: one ffmpeg process per display, cropped to that monitor's bounds.
    const region = monitorRegion(monitor);
    if (isWin) {
      // -draw_mouse 1 (the default, stated explicitly): gdigrab paints the pointer into the frame,
      // so the operator sees the remote cursor move even before the console's own pointer overlay.
      inputArgs.push('-f', 'gdigrab', '-framerate', String(rate), '-draw_mouse', '1');
      if (region) inputArgs.push('-offset_x', String(region.x), '-offset_y', String(region.y), '-video_size', region.width + 'x' + region.height);
      inputArgs.push('-i', device || 'desktop');
    } else if (isMac) {
      // avfoundation records the whole display; crop to the monitor when we know its bounds.
      inputArgs.push('-f', 'avfoundation', '-capture_cursor', '1', '-i', (device || '1') + ':none');
    } else {
      if (region) {
        inputArgs.push('-f', 'x11grab', '-framerate', String(rate), '-draw_mouse', '1', '-video_size', region.width + 'x' + region.height,
          '-i', (display || ':0.0') + '+' + region.x + ',' + region.y);
      } else {
        inputArgs.push('-f', 'x11grab', '-framerate', String(rate), '-draw_mouse', '1', '-i', device || display || ':0.0');
      }
    }
  } else {
    const sizeArgs = hasVideoSize(size) ? ['-video_size', String(size).trim()] : [];
    if (isWin) {
      // dshow: small capture buffer + ask the camera for the exact fps we stream, so the fps filter
      // is not duplicating a slower/queued source (textbook cause of a sluggish webcam view).
      const rateArgs = inputRate ? ['-framerate', String(rate)] : [];
      inputArgs.push('-f', 'dshow', '-rtbufsize', '32M', ...rateArgs, ...sizeArgs, '-i', 'video=' + (device || '0'));
    } else if (isMac) inputArgs.push('-f', 'avfoundation', ...sizeArgs, '-i', device || '0:none');
    else inputArgs.push('-f', 'v4l2', ...sizeArgs, '-i', device || '/dev/video0');
  }
  const mono = monitorRegion(monitor);
  const vf = source === 'screen' && isMac && mono
    ? 'crop=' + mono.width + ':' + mono.height + ':' + mono.x + ':' + mono.y + ',fps=' + rate
    : 'fps=' + rate;
  // Note: do NOT add '-flags low_delay' here — ffmpeg 8/9 rejects it for mjpeg output
  // ("low delay forcing is only available for mpeg2 … ff_frame_thread_encoder_init failed"),
  // which kills the encoder and produces zero frames. -fflags nobuffer is the input-side fix.
  return [
    '-hide_banner', '-loglevel', 'error', ...inputArgs,
    '-vf', vf,
    '-f', 'mjpeg', '-q:v', String(jpegQscale(quality)), '-flush_packets', '1',
    'pipe:1',
  ];
}

// A monitor descriptor with a usable pixel region, or null for "whole desktop".
export function monitorRegion(monitor) {
  if (!monitor || typeof monitor !== 'object') return null;
  const width = Math.round(Number(monitor.width) || 0);
  const height = Math.round(Number(monitor.height) || 0);
  if (!(width > 0 && height > 0)) return null;
  return { x: Math.round(Number(monitor.x) || 0), y: Math.round(Number(monitor.y) || 0), width, height };
}

// Length-prefixed JPEG stream from the resident PowerShell screen grabber (Windows fallback).
function startWinPsScreen({ rate, q, onFrame, onError }) {
  const script = WIN_SCREEN_PS.replace('__QUALITY__', String(q)).replace('__INTERVAL__', String(Math.round(1000 / rate)));
  const proc = runPowerShell(script);
  let buf = Buffer.alloc(0);
  proc.stdout.on('data', (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 4) {
      const len = buf.readInt32LE(0);
      if (len <= 0 || len > 16 * 1024 * 1024) { buf = Buffer.alloc(0); break; }
      if (buf.length < 4 + len) break;
      const frame = Buffer.from(buf.subarray(4, 4 + len));
      buf = buf.subarray(4 + len);
      onFrame(frame);
    }
  });
  proc.stderr.on('data', (d) => onError && onError(String(d).trim()));
  return { proc, stop: () => { try { proc.kill(); } catch { /* ignore */ } } };
}

// Returns { proc, stop, kind } where kind is 'mjpeg' or 'pty' (length-prefixed).
export function startCapture({ source, device, fps, quality, size, monitor = null, onFrame, onError }) {
  const q = Math.max(20, Math.min(96, quality || 70));
  const rate = Math.max(1, Math.min(30, fps || 8));
  // Windows screen: ffmpeg gdigrab first — it never touches PowerShell, so antivirus/AMSI cannot
  // block it (Defender flags the inline CopyFromScreen script as "malicious content"). The
  // PowerShell grabber is kept only as the no-ffmpeg fallback.
  if (IS_WIN && source === 'screen' && !hasTool('ffmpeg')) {
    const region = monitorRegion(monitor);
    if (region && (region.x !== 0 || region.y !== 0)) {
      onError && onError('monitor "' + (monitor.label || 'Screen') + '" needs ffmpeg on Windows (gdigrab) — capturing the primary screen only');
      if (monitor && (monitor.index || 0) !== 0) return null;
      return startWinPsScreen({ rate, q, onFrame, onError });
    }
    return startWinPsScreen({ rate, q, onFrame, onError });
  }

  if (IS_MAC && source === 'screen' && !hasTool('ffmpeg')) {
    // Built-in fallback: periodic screencapture to a temp file.
    let stopped = false;
    let timer = null;
    const file = path.join(os.tmpdir(), 'swift-rmm-frame-' + process.pid + '.jpg');
    const tick = () => {
      if (stopped) return;
      const r = spawnSync('screencapture', ['-x', '-t', 'jpg', file]);
      if (r.status === 0) {
        import('node:fs').then((fs) => fs.readFile(file, (err, data) => { if (!err && data && data.length) onFrame(data); }));
      }
      timer = setTimeout(tick, Math.round(1000 / rate));
    };
    timer = setTimeout(tick, 0);
    return { proc: null, stop: () => { stopped = true; clearTimeout(timer); } };
  }

  // ffmpeg path (screen on linux/mac/win, camera everywhere).
  if (!hasTool('ffmpeg')) {
    onError && onError('ffmpeg not found on PATH: required for camera capture and Linux/macOS screen capture');
    return null;
  }
  if (source === 'cam' && !device) {
    device = autoCamDevice();
    if (device === null) {
      onError && onError('no camera found (ffmpeg dshow listed no video device) — run: node agent/agent.js --devices');
      return null;
    }
  }
  const base = { source, device, rate, quality: q, size: source === 'cam' ? size : 'native', display: process.env.DISPLAY, platform: process.platform, monitor: source === 'screen' ? monitor : null };
  let stopped = false;
  let useSize = source === 'cam' && hasVideoSize(size);
  let useRate = IS_WIN && source === 'cam';
  let tries = 0;
  let ps = null;
  const handle = {
    proc: null,
    stop() {
      stopped = true;
      try { ps && ps.stop(); } catch { /* ignore */ }
      try { handle.proc && handle.proc.kill(); } catch { /* ignore */ }
    },
  };
  const launch = () => {
    tries++;
    let frames = 0;
    const proc = spawn('ffmpeg', ffmpegArgs({ ...base, size: useSize ? base.size : 'native', inputRate: useRate }), hiddenSpawnOptions());
    handle.proc = proc;
    const splitter = createJpegSplitter((frame) => { frames++; onFrame(frame); });
    proc.stdout.on('data', (chunk) => splitter.push(chunk));
    proc.stderr.on('data', (d) => onError && onError(String(d).trim()));
    proc.on('error', (e) => onError && onError(e.message));
    proc.on('exit', (code) => {
      if (stopped) return;
      // Some cameras reject the requested -video_size or -framerate: step down to the device defaults.
      if (frames === 0 && tries < 3) {
        // Drop the input -framerate first: many webcams (e.g. HP HD Camera) reject a fixed
        // capture rate with "Could not set video options", but still accept the 720p size.
        // The -vf fps=N filter keeps the stream rate right either way.
        if (useRate) {
          useRate = false;
          onError && onError('camera rejected ' + base.rate + ' fps — letting the camera pick its own frame rate');
          launch();
          return;
        }
        if (useSize) {
          useSize = false;
          onError && onError('camera rejected ' + base.size + ' — retrying at the device default resolution');
          launch();
          return;
        }
      }
      // Windows screen: gdigrab produced nothing — fall back to the PowerShell grabber.
      if (frames === 0 && IS_WIN && source === 'screen' && !ps && (!monitor || (monitor.index || 0) === 0)) {
        onError && onError('ffmpeg gdigrab gave no frames — switching to PowerShell screen capture');
        handle.proc = null;
        ps = startWinPsScreen({ rate, q, onFrame, onError });
        return;
      }
      onError && onError('ffmpeg exited (' + code + ')');
    });
  };
  launch();
  return handle;
}
