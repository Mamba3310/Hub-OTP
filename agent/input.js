// Remote input injection: mouse move/button/wheel + keyboard, per OS, zero npm deps.
// Windows: one resident PowerShell process reading commands on stdin (low latency).
// Linux: xdotool per event. macOS: cliclick for mouse, osascript for keys.
import { spawn, spawnSync } from 'node:child_process';
import { hiddenPowerShellArgs, hiddenSpawnOptions } from './silent.js';

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

export const WIN_PS = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class RmmInput {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
}
"@
# DPI-aware: on a scaled display (125%/150%) a DPI-unaware process gets virtualized coordinates,
# so clicks land offset from the captured screen pixels.
[void][RmmInput]::SetProcessDPIAware()
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $p = $line.Split(' ')
  try {
    switch ($p[0]) {
      'm' { [void][RmmInput]::SetCursorPos([int]$p[1], [int]$p[2]) }
      'd' { $f = (@{0=2;1=8;2=32})[[int]$p[1]]; [RmmInput]::mouse_event($f, 0, 0, 0, [UIntPtr]::Zero) }
      'u' { $f = (@{0=4;1=16;2=64})[[int]$p[1]]; [RmmInput]::mouse_event($f, 0, 0, 0, [UIntPtr]::Zero) }
      'w' { [RmmInput]::mouse_event(0x800, 0, 0, [int]$p[1], [UIntPtr]::Zero) }
      'k' { [RmmInput]::keybd_event([byte]$p[1], 0, $(if ($p[2] -eq 'up') { 2 } else { 0 }), [UIntPtr]::Zero) }
      't' {
        $s = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($p[1]))
        foreach ($ch in $s.ToCharArray()) {
          $code = [BitConverter]::ToUInt16([Text.Encoding]::Unicode.GetBytes([string]$ch), 0)
          [RmmInput]::keybd_event(0, [byte]$code, 4, [UIntPtr]::Zero)
          [RmmInput]::keybd_event(0, [byte]$code, 6, [UIntPtr]::Zero)
        }
      }
    }
  } catch { }
}
`;

const VK = {
  Enter: 13, Backspace: 8, Tab: 9, Escape: 27, Space: 32, Delete: 46, Insert: 45,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  Home: 36, End: 35, PageUp: 33, PageDown: 34,
  Shift: 16, Control: 17, Alt: 18, Meta: 91, CapsLock: 20,
  F1: 112, F2: 113, F3: 114, F4: 115, F5: 116, F6: 117, F7: 118, F8: 119, F9: 120, F10: 121, F11: 122, F12: 123,
  Minus: 189, Equal: 187, BracketLeft: 219, BracketRight: 221, Backslash: 220, Semicolon: 186, Quote: 222, Comma: 188, Period: 190, Slash: 191, Backquote: 192,
};

function vkFor(ev) {
  if (VK[ev.key]) return VK[ev.key];
  if (ev.code && VK[ev.code]) return VK[ev.code];
  if (ev.code && /^Key[A-Z]$/.test(ev.code)) return ev.code.charCodeAt(3);
  if (ev.code && /^Digit[0-9]$/.test(ev.code)) return ev.code.charCodeAt(5);
  if (ev.key && ev.key.length === 1) return ev.key.toUpperCase().charCodeAt(0);
  return 0;
}

const MAC_KEYCODES = {
  Enter: 36, Backspace: 51, Tab: 48, Escape: 53, Space: 49, Delete: 117,
  ArrowLeft: 123, ArrowUp: 126, ArrowRight: 124, ArrowDown: 125,
  Home: 115, End: 119, PageUp: 116, PageDown: 121,
  Shift: 56, Control: 59, Alt: 58, Meta: 55, CapsLock: 57,
  F1: 122, F2: 120, F3: 99, F4: 118, F5: 96, F6: 97, F7: 98, F8: 100, F9: 101, F10: 109, F11: 103, F12: 111,
};

const XKEYS = {
  Enter: 'Return', Backspace: 'BackSpace', Tab: 'Tab', Escape: 'Escape', Space: 'space', Delete: 'Delete',
  ArrowLeft: 'Left', ArrowUp: 'Up', ArrowRight: 'Right', ArrowDown: 'Down',
  Home: 'Home', End: 'End', PageUp: 'Prior', PageDown: 'Next',
  Shift: 'Shift_L', Control: 'Control_L', Alt: 'Alt_L', Meta: 'Super_L', CapsLock: 'Caps_Lock',
  Minus: 'minus', Equal: 'equal', BracketLeft: 'bracketleft', BracketRight: 'bracketright',
  Backslash: 'backslash', Semicolon: 'semicolon', Quote: 'apostrophe', Comma: 'comma', Period: 'period', Slash: 'slash', Backquote: 'grave',
};

function xkeyFor(ev) {
  if (XKEYS[ev.key]) return XKEYS[ev.key];
  if (ev.key && ev.key.length === 1) return ev.key;
  return ev.key || '';
}

// DPI-aware screen size query (a DPI-unaware PowerShell reports the shrunken 125%/150% logical size).
export const WIN_SCREEN_SIZE_PS = 'Add-Type @" using System; using System.Runtime.InteropServices; public class SwiftScreenSize { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); } "@; [void][SwiftScreenSize]::SetProcessDPIAware(); Add-Type -AssemblyName System.Windows.Forms; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; Write-Output "$($b.Width)x$($b.Height)"';

// Normalized 0..1 console coords -> remote pixel coords (inclusive of the last pixel).
export function mapPoint(ev, size) {
  const w = Math.max(1, Number(size && size.width) || 1);
  const h = Math.max(1, Number(size && size.height) || 1);
  const x = Math.min(1, Math.max(0, Number(ev && ev.x) || 0));
  const y = Math.min(1, Math.max(0, Number(ev && ev.y) || 0));
  return { x: Math.round(x * (w - 1)), y: Math.round(y * (h - 1)) };
}

export function getScreenSize() {
  const screenEnv = process.env.SWIFT_RMM_SCREEN || process.env.RMM_SCREEN;
  if (screenEnv && /^\d+x\d+$/.test(screenEnv)) {
    const [w, h] = screenEnv.split('x').map(Number);
    return { width: w, height: h };
  }
  if (IS_WIN) {
    const r = spawnSync('powershell.exe', hiddenPowerShellArgs(WIN_SCREEN_SIZE_PS),
      hiddenSpawnOptions({ encoding: 'utf8' }));
    const m = /(\d+)x(\d+)/.exec(r.stdout || '');
    if (m) return { width: Number(m[1]), height: Number(m[2]) };
  } else if (IS_MAC) {
    const r = spawnSync('system_profiler', ['SPDisplaysDataType'], { encoding: 'utf8' });
    const m = /Resolution:\s*(\d+)\s*x\s*(\d+)/.exec(r.stdout || '');
    if (m) return { width: Number(m[1]), height: Number(m[2]) };
  } else {
    const r = spawnSync('xdotool', ['getdisplaygeometry'], { encoding: 'utf8' });
    const m = /(\d+)\s+(\d+)/.exec(r.stdout || '');
    if (m) return { width: Number(m[1]), height: Number(m[2]) };
  }
  return { width: 1920, height: 1080 };
}

export class InputInjector {
  constructor({ onError } = {}) {
    this.onError = onError || (() => {});
    this.proc = null;
    this.ready = false;
    this.lastMove = 0;
    this.pendingMove = null;
    this.moveTimer = null;
  }

  // Throttle move flood to ~60/s, but always flush the LAST position (a plain drop left the
  // cursor stopping short of where the pointer actually rested).
  _move(px, py) {
    const wait = 12;
    const now = Date.now();
    if (now - this.lastMove >= wait) {
      this.lastMove = now;
      this._line('m ' + px + ' ' + py);
      return;
    }
    this.pendingMove = [px, py];
    if (this.moveTimer) return;
    this.moveTimer = setTimeout(() => {
      this.moveTimer = null;
      const p = this.pendingMove;
      this.pendingMove = null;
      if (!p) return;
      this.lastMove = Date.now();
      this._line('m ' + p[0] + ' ' + p[1]);
    }, wait);
    if (this.moveTimer.unref) this.moveTimer.unref();
  }

  start() {
    if (IS_WIN) {
      this.proc = spawn('powershell.exe', hiddenPowerShellArgs(WIN_PS), hiddenSpawnOptions());
      this.proc.stdin.setDefaultEncoding('utf8');
      this.proc.on('error', (e) => this.onError('input: ' + e.message));
      this.proc.on('exit', () => { this.ready = false; });
      this.ready = true;
    } else if (!IS_WIN && !IS_MAC) {
      const probe = spawnSync('which', ['xdotool'], { stdio: 'ignore' });
      if (probe.status !== 0) this.onError('input injection needs xdotool on Linux (apt install xdotool)');
    } else if (IS_MAC) {
      const probe = spawnSync('which', ['cliclick'], { stdio: 'ignore' });
      if (probe.status !== 0) this.onError('mouse injection on macOS needs cliclick (brew install cliclick); keys use osascript');
    }
  }

  _line(line) {
    if (IS_WIN && this.proc && this.proc.stdin.writable) { this.proc.stdin.write(line + '\n'); return; }
    if (IS_MAC) { this._mac(line); return; }
    this._linux(line);
  }

  _linux(line) {
    const [cmd, ...rest] = line.split(' ');
    if (cmd === 'm') spawn('xdotool', ['mousemove', rest[0], rest[1]], { stdio: 'ignore' });
    else if (cmd === 'd') spawn('xdotool', ['mousedown', String(Number(rest[0]) + 1)], { stdio: 'ignore' });
    else if (cmd === 'u') spawn('xdotool', ['mouseup', String(Number(rest[0]) + 1)], { stdio: 'ignore' });
    else if (cmd === 'w') spawn('xdotool', ['click', Number(rest[0]) < 0 ? '4' : '5'], { stdio: 'ignore' });
    else if (cmd === 'k') spawn('xdotool', [rest[1] === 'down' ? 'keydown' : 'keyup', rest[0]], { stdio: 'ignore' });
    else if (cmd === 't') {
      const text = Buffer.from(rest[0], 'base64').toString('utf8');
      spawn('xdotool', ['type', '--delay', '0', '--', text], { stdio: 'ignore' });
    }
  }

  _mac(line) {
    const [cmd, ...rest] = line.split(' ');
    if (cmd === 'm') spawn('cliclick', ['m:' + rest[0] + ',' + rest[1]], { stdio: 'ignore' });
    else if (cmd === 'd') spawn('cliclick', [rest[0] === '0' ? 'dd:.' : rest[0] === '1' ? 'rd:.' : 'md:.'], { stdio: 'ignore' });
    else if (cmd === 'u') spawn('cliclick', [rest[0] === '0' ? 'du:.' : rest[0] === '1' ? 'ru:.' : 'mu:.'], { stdio: 'ignore' });
    else if (cmd === 'w') spawn('cliclick', [Number(rest[0]) < 0 ? 'wu:.' : 'wd:.'], { stdio: 'ignore' });
    else if (cmd === 'k') {
      const key = rest[1] === 'up' ? 'key up ' : 'key down ';
      const code = MAC_KEYCODES[Buffer.from(rest[0], 'base64').toString('utf8')] || 0;
      spawn('osascript', ['-e', 'tell application "System Events" to ' + key + code], { stdio: 'ignore' });
    } else if (cmd === 't') {
      const text = Buffer.from(rest[0], 'base64').toString('utf8');
      const escaped = text.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      spawn('osascript', ['-e', 'tell application "System Events" to keystroke "' + escaped + '"'], { stdio: 'ignore' });
    }
  }

  // ev: { kind:'move'|'down'|'up'|'wheel'|'key', x, y (0..1), button, delta, key, code, phase, text }
  // offset: monitor origin in desktop pixels, so a second screen's 0..1 maps onto its own bounds.
  send(ev, size, offset = null) {
    if (!ev || typeof ev !== 'object') return;
    const pt = mapPoint(ev, size);
    const px = pt.x + (Number(offset && offset.x) || 0);
    const py = pt.y + (Number(offset && offset.y) || 0);
    if (ev.kind === 'move') {
      this._move(px, py);
    } else if (ev.kind === 'down' || ev.kind === 'up') {
      this._line('m ' + px + ' ' + py);
      this._line((ev.kind === 'down' ? 'd ' : 'u ') + (ev.button || 0));
    } else if (ev.kind === 'wheel') {
      const steps = Math.max(-10, Math.min(10, Math.round((Number(ev.delta) || 0) / 100)));
      if (steps) this._line('w ' + (-steps * 120));
    } else if (ev.kind === 'key') {
      const phase = ev.phase === 'up' ? 'up' : 'down';
      if (IS_WIN) {
        const vk = vkFor(ev);
        if (vk) this._line('k ' + vk + ' ' + phase);
        if (phase === 'down' && ev.text && !ev.mods?.ctrl && !ev.mods?.alt && !ev.mods?.meta) {
          this._line('t ' + Buffer.from(String(ev.text), 'utf8').toString('base64'));
        }
      } else if (IS_MAC) {
        const name = ev.key || ev.code || '';
        this._line('k ' + Buffer.from(name, 'utf8').toString('base64') + ' ' + phase);
      } else {
        const key = xkeyFor(ev);
        if (key) this._line('k ' + key + ' ' + phase);
        if (phase === 'down' && ev.text && !ev.mods?.ctrl && !ev.mods?.alt && !ev.mods?.meta && !IS_MAC) {
          this._line('t ' + Buffer.from(String(ev.text), 'utf8').toString('base64'));
        }
      }
    }
  }

  dispose() {
    if (this.moveTimer) { clearTimeout(this.moveTimer); this.moveTimer = null; }
    if (this.proc) { try { this.proc.stdin.end(); this.proc.kill(); } catch { /* ignore */ } }
  }
}
