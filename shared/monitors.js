// Monitor discovery + selection helpers shared by the agent, the hub and the console.
// Pure functions only (no Node imports): the browser bundle imports this file too.

export const MAX_SCREENS = 6;

export function defaultMonitors(width = 1920, height = 1080) {
  return [{ index: 0, label: 'Screen 1', x: 0, y: 0, width: 1920, height: 1080, primary: true, ...(width && height ? { width, height } : {}) }];
}

// Windows: our PowerShell snippet prints one line per screen:  NAME|X|Y|W|H|PRIMARY
export function parseWinMonitors(stdout = '') {
  const out = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    const parts = line.trim().split('|');
    if (parts.length < 6) continue;
    const [name, x, y, w, h, primary] = parts;
    const width = parseInt(w, 10), height = parseInt(h, 10);
    if (!(width > 0 && height > 0)) continue;
    const label = String(name).trim().split(/\\/).pop() || ('Screen ' + (out.length + 1));
    out.push({
      label, x: parseInt(x, 10) || 0, y: parseInt(y, 10) || 0, width, height,
      primary: String(primary).trim() === '1',
    });
  }
  return out;
}

// Linux: xrandr --listmonitors lines like:
//   0: +*HDMI-1 1920/509x1080/286+0+0  HDMI-1
//   1: +DP-1 2560/597x1440/336+1920+0  DP-1
export function parseXrandrMonitors(stdout = '') {
  const out = [];
  const re = /^\s*(\d+):\s+\+?(\*?)(\S+)\s+(\d+)\/\d+x(\d+)\/\d+\+(\d+)\+(\d+)/;
  for (const line of String(stdout).split(/\r?\n/)) {
    const m = re.exec(line);
    if (!m) continue;
    out.push({
      label: m[3], x: parseInt(m[6], 10), y: parseInt(m[7], 10),
      width: parseInt(m[4], 10), height: parseInt(m[5], 10), primary: m[2] === '*',
    });
  }
  return out;
}

// Linux fallback: plain `xrandr` connected lines like:
//   HDMI-1 connected primary 1920x1080+0+0 (normal ...) 509mm x 286mm
export function parseXrandrConnected(stdout = '') {
  const out = [];
  const re = /^(\S+)\s+connected\s+(primary\s+)?(\d+)x(\d+)\+(\d+)\+(\d+)/;
  for (const line of String(stdout).split(/\r?\n/)) {
    const m = re.exec(line);
    if (!m) continue;
    out.push({
      label: m[1], x: parseInt(m[5], 10), y: parseInt(m[6], 10),
      width: parseInt(m[3], 10), height: parseInt(m[4], 10), primary: Boolean(m[2]),
    });
  }
  return out;
}

// Clean a monitor list (from a hello message, stats or disk) into the canonical shape.
export function normalizeMonitors(raw) {
  const out = [];
  const seen = new Set();
  const list = Array.isArray(raw) ? raw : [];
  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    const index = Number.isInteger(m.index) ? m.index : out.length;
    if (index < 0 || index > 15 || seen.has(index)) continue;
    const width = Math.min(16384, Math.round(Number(m.width) || 0));
    const height = Math.min(16384, Math.round(Number(m.height) || 0));
    if (!(width > 0 && height > 0)) continue;
    const x = Math.round(Number(m.x) || 0);
    const y = Math.round(Number(m.y) || 0);
    seen.add(index);
    out.push({
      index, label: String(m.label || ('Screen ' + (index + 1))).slice(0, 48),
      x, y, width, height, primary: Boolean(m.primary),
    });
    if (out.length >= 8) break;
  }
  if (!out.length) return defaultMonitors();
  out.sort((a, b) => a.index - b.index);
  // Keep indexes dense (0..n-1) so the console and agent always agree on what "screen 2" is.
  return out.map((m, i) => ({ ...m, index: i, label: m.label || ('Screen ' + (i + 1)) }));
}

// Which screen indexes a console asked for: undefined / 'all' / a number / an array of numbers.
export function selectScreens(selection, monitors) {
  const list = normalizeMonitors(monitors);
  const valid = new Set(list.map((m) => m.index));
  let picked;
  if (selection === undefined || selection === null || selection === 'all') picked = [...valid];
  else if (typeof selection === 'number') picked = [selection];
  else if (Array.isArray(selection)) picked = selection;
  else picked = [0];
  const out = [];
  for (const raw of picked) {
    const n = Number(raw);
    if (!Number.isInteger(n) || !valid.has(n) || out.includes(n)) continue;
    out.push(n);
    if (out.length >= MAX_SCREENS) break;
  }
  out.sort((a, b) => a - b);
  return out.length ? out : [list[0].index];
}

// 'all' or a subset → the screen indexes to show/request for a node.
export function resolveScreens(selection, monitors) {
  const list = normalizeMonitors(monitors);
  if (selection === 'all' || selection === undefined || selection === null) return list.map((m) => m.index).slice(0, MAX_SCREENS);
  return selectScreens(selection, list);
}
