// Backdrop library: preset scenes, cover/blur math and custom background photos.
// Pure logic + 2D-canvas painters, no DOM assumptions so node tests can drive it.

export const BACKDROP_GROUPS = [
  { id: 'all', name: 'All' },
  { id: 'indoor', name: 'Indoor' },
  { id: 'office', name: 'Office' },
  { id: 'public', name: 'Public' },
  { id: 'studio', name: 'Studio' },
];

export const BACKDROPS = [
  { id: 'camera', name: 'Real room', kind: 'camera' },
  { id: 'blur', name: 'Blur', kind: 'blur' },
  { id: 'green', name: 'Green screen', kind: 'solid', color: '#00b140' },
  { id: 'dark', name: 'Dark studio', kind: 'scene', group: 'studio' },
  { id: 'sunset', name: 'Sunset', kind: 'scene', group: 'studio' },
  { id: 'loft', name: 'Loft', kind: 'scene', group: 'studio' },
  { id: 'office', name: 'Office', kind: 'scene', group: 'studio' },
  { id: 'night', name: 'Night city', kind: 'scene', group: 'studio' },
  { id: 'in-living', name: 'Living room', kind: 'scene', group: 'indoor' },
  { id: 'in-bedroom', name: 'Bedroom', kind: 'scene', group: 'indoor' },
  { id: 'in-kitchen', name: 'Kitchen', kind: 'scene', group: 'indoor' },
  { id: 'in-dining', name: 'Dining room', kind: 'scene', group: 'indoor' },
  { id: 'in-study', name: 'Home office', kind: 'scene', group: 'indoor' },
  { id: 'in-library', name: 'Home library', kind: 'scene', group: 'indoor' },
  { id: 'in-den', name: 'Cozy den', kind: 'scene', group: 'indoor' },
  { id: 'in-brick', name: 'Brick loft', kind: 'scene', group: 'indoor' },
  { id: 'in-attic', name: 'Skylight attic', kind: 'scene', group: 'indoor' },
  { id: 'in-plants', name: 'Plant room', kind: 'scene', group: 'indoor' },
  { id: 'in-art-studio', name: 'Art studio', kind: 'scene', group: 'indoor' },
  { id: 'in-music', name: 'Music room', kind: 'scene', group: 'indoor' },
  { id: 'in-gym', name: 'Home gym', kind: 'scene', group: 'indoor' },
  { id: 'in-game', name: 'Game room', kind: 'scene', group: 'indoor' },
  { id: 'in-cabin', name: 'Wood cabin', kind: 'scene', group: 'indoor' },
  { id: 'in-penthouse', name: 'Penthouse', kind: 'scene', group: 'indoor' },
  { id: 'in-white', name: 'Minimal white', kind: 'scene', group: 'indoor' },
  { id: 'of-startup', name: 'Startup office', kind: 'scene', group: 'office' },
  { id: 'of-board', name: 'Boardroom', kind: 'scene', group: 'office' },
  { id: 'of-corner', name: 'Corner office', kind: 'scene', group: 'office' },
  { id: 'of-cubicle', name: 'Cubicles', kind: 'scene', group: 'office' },
  { id: 'of-conference', name: 'Glass conference', kind: 'scene', group: 'office' },
  { id: 'of-trading', name: 'Trading floor', kind: 'scene', group: 'office' },
  { id: 'of-clinic', name: 'Clinic office', kind: 'scene', group: 'office' },
  { id: 'of-law', name: 'Law office', kind: 'scene', group: 'office' },
  { id: 'of-lab', name: 'Tech lab', kind: 'scene', group: 'office' },
  { id: 'of-creator', name: 'Creator desk', kind: 'scene', group: 'office' },
  { id: 'of-reception', name: 'Reception', kind: 'scene', group: 'office' },
  { id: 'of-break', name: 'Break room', kind: 'scene', group: 'office' },
  { id: 'of-class', name: 'Classroom', kind: 'scene', group: 'office' },
  { id: 'of-library', name: 'Reading library', kind: 'scene', group: 'office' },
  { id: 'of-cowork', name: 'Coworking', kind: 'scene', group: 'office' },
  { id: 'of-server', name: 'Server room', kind: 'scene', group: 'office' },
  { id: 'of-news', name: 'Newsroom', kind: 'scene', group: 'office' },
  { id: 'pb-cafe', name: 'Coffee shop', kind: 'scene', group: 'public' },
  { id: 'pb-restaurant', name: 'Restaurant', kind: 'scene', group: 'public' },
  { id: 'pb-bar', name: 'Bar', kind: 'scene', group: 'public' },
  { id: 'pb-diner', name: 'American diner', kind: 'scene', group: 'public' },
  { id: 'pb-lobby', name: 'Hotel lobby', kind: 'scene', group: 'public' },
  { id: 'pb-airport', name: 'Airport gate', kind: 'scene', group: 'public' },
  { id: 'pb-train', name: 'Train station', kind: 'scene', group: 'public' },
  { id: 'pb-subway', name: 'Subway', kind: 'scene', group: 'public' },
  { id: 'pb-bus', name: 'City bus', kind: 'scene', group: 'public' },
  { id: 'pb-taxi', name: 'Night taxi', kind: 'scene', group: 'public' },
  { id: 'pb-mall', name: 'Shopping mall', kind: 'scene', group: 'public' },
  { id: 'pb-gym', name: 'Public gym', kind: 'scene', group: 'public' },
  { id: 'pb-books', name: 'Bookshop', kind: 'scene', group: 'public' },
  { id: 'pb-barber', name: 'Barbershop', kind: 'scene', group: 'public' },
  { id: 'pb-chapel', name: 'Chapel', kind: 'scene', group: 'public' },
  { id: 'pb-stadium', name: 'Stadium', kind: 'scene', group: 'public' },
];

export function backdropsInGroup(group) {
  if (!group || group === 'all') return BACKDROPS.slice();
  return BACKDROPS.filter((b) => b.group === group);
}

export const MAX_CUSTOM_BGS = 6;

export function isImageBg(bg) {
  return typeof bg === 'string' && bg.startsWith('img:');
}

export function imageBgId(id) {
  return 'img:' + id;
}

export function customBgKey(bg) {
  return isImageBg(bg) ? bg.slice(4) : '';
}

export function findBackdrop(id) {
  return BACKDROPS.find((b) => b.id === id) || null;
}

// Accepts legacy / unknown values gracefully: unknown ids fall back to the real camera.
export function normalizeBg(bg, customIds = []) {
  if (typeof bg !== 'string' || !bg) return 'camera';
  if (findBackdrop(bg)) return bg;
  if (isImageBg(bg)) {
    const id = customBgKey(bg);
    return Array.isArray(customIds) && customIds.includes(id) ? bg : 'camera';
  }
  return 'camera';
}

export function bgLabel(bg, customBgs = []) {
  const preset = findBackdrop(bg);
  if (preset) return preset.name;
  if (isImageBg(bg)) {
    const key = customBgKey(bg);
    const entry = (customBgs || []).find((b) => b && b.id === key);
    return entry ? entry.name : 'Photo';
  }
  return 'Real room';
}

// Centered "cover" fit: same geometry drawCover uses on the stage.
export function coverRect(sw, sh, dw, dh) {
  if (!(sw > 0) || !(sh > 0) || !(dw > 0) || !(dh > 0)) return { x: 0, y: 0, w: Math.max(0, dw), h: Math.max(0, dh) };
  const scale = Math.max(dw / sw, dh / sh);
  const w = sw * scale, h = sh * scale;
  return { x: (dw - w) / 2, y: (dh - h) / 2, w, h };
}

// Small proxy canvas size used to blur the room cheaply: 2x..24x downscale.
export function blurDims(w, h, level) {
  const l = Math.max(0, Math.min(1, Number(level) || 0));
  const div = 2 + l * 22;
  return {
    w: Math.max(24, Math.round(w / div)),
    h: Math.max(14, Math.round(h / div)),
  };
}

export function sanitizeCustomBg(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const id = String(entry.id || '').replace(/[^a-z0-9_-]/gi, '').slice(0, 24);
  if (!id) return null;
  const dataUrl = typeof entry.dataUrl === 'string' ? entry.dataUrl : '';
  if (!/^data:image\/(png|jpe?g|webp);base64,/i.test(dataUrl)) return null;
  const name = String(entry.name || 'Photo').replace(/\s+/g, ' ').trim().slice(0, 24) || 'Photo';
  return { id, name, dataUrl };
}

export function addCustomBg(list, entry, max = MAX_CUSTOM_BGS) {
  const base = Array.isArray(list) ? list.filter((b) => b && typeof b === 'object') : [];
  const clean = sanitizeCustomBg(entry);
  if (!clean) return base;
  return [clean, ...base.filter((b) => b.id !== clean.id)].slice(0, max);
}

function linear(ctx, x0, y0, x1, y1, stops) {
  const g = ctx.createLinearGradient(x0, y0, x1, y1);
  for (const [o, c] of stops) g.addColorStop(o, c);
  return g;
}

function radial(ctx, x0, y0, r0, x1, y1, r1, stops) {
  const g = ctx.createRadialGradient(x0, y0, r0, x1, y1, r1);
  for (const [o, c] of stops) g.addColorStop(o, c);
  return g;
}


// ---------- library scenes: shared painter kit ----------
function rng(seed) {
  let s = (Math.abs(Math.floor(seed)) % 2147483646) + 1;
  return () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; };
}
function box(ctx, x, y, w, h, c) { ctx.fillStyle = c; ctx.fillRect(x, y, w, h); }
function gbox(ctx, x, y, w, h, stops) {
  ctx.fillStyle = linear(ctx, 0, y, 0, y + h, stops);
  ctx.fillRect(x, y, w, h);
}
function glow(ctx, x, y, r, c) {
  ctx.fillStyle = radial(ctx, x, y, 0, x, y, r, [[0, c], [1, 'rgba(0,0,0,0)']]);
  ctx.fillRect(x - r, y - r, r * 2, r * 2);
}
function disc(ctx, x, y, r, c) { ctx.fillStyle = c; ctx.beginPath(); ctx.arc(x, y, Math.max(0.5, r), 0, Math.PI * 6.2832); ctx.fill(); }
function leaf(ctx, x, y, rx, ry, rot, c) { ctx.fillStyle = c; ctx.beginPath(); ctx.ellipse(x, y, rx, ry, rot, 0, Math.PI * 6.2832); ctx.fill(); }
function ln(ctx, x1, y1, x2, y2, c, lw) {
  ctx.strokeStyle = c; ctx.lineWidth = lw; ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
}
function outline(ctx, x, y, w, h, c, lw) { ctx.strokeStyle = c; ctx.lineWidth = lw; ctx.strokeRect(x, y, w, h); }
function windowView(ctx, x, y, w, h, skyA, skyB, o) {
  o = o || {};
  gbox(ctx, x, y, w, h, [[0, skyA], [1, skyB]]);
  if (o.city) {
    const r = rng(o.seed || 11), bars = o.bars || 9;
    for (let i = 0; i < bars; i++) {
      const bw = w / bars, bh = h * (0.18 + r() * 0.48);
      box(ctx, x + i * bw, y + h - bh, bw * 0.88, bh, o.bld || 'rgba(22,32,48,0.85)');
      if (o.lit) for (let k = 0; k < 3; k++) if (r() < 0.6) box(ctx, x + i * bw + bw * 0.22, y + h - bh + bh * (0.14 + k * 0.26), Math.max(1.5, w * 0.006), Math.max(1.5, h * 0.025), o.lit);
    }
  }
  if (o.pines) {
    const r = rng(o.seed || 7);
    for (let i = 0; i < 7; i++) {
      const px = x + (i + 0.5) * w / 7, ph = h * (0.3 + r() * 0.3);
      ctx.fillStyle = 'rgba(18,42,30,0.85)';
      ctx.beginPath(); ctx.moveTo(px, y + h - ph); ctx.lineTo(px + w * 0.07, y + h); ctx.lineTo(px - w * 0.07, y + h); ctx.closePath(); ctx.fill();
    }
  }
  if (o.sun) { glow(ctx, x + w * 0.7, y + h * 0.32, w * 0.35, o.sun); }
  if (o.blinds) for (let i = 0; i < 9; i++) box(ctx, x, y + (i + 0.22) * h / 9, w, h / 17, o.blinds);
  if (o.curtain) { box(ctx, x - w * 0.08, y, w * 0.13, h * 1.05, o.curtain); box(ctx, x + w * 0.95, y, w * 0.13, h * 1.05, o.curtain); }
  const fr = o.frame || '#2c2723', lw = Math.max(2, w * 0.012);
  box(ctx, x + w / 2 - lw / 2, y, lw, h, fr);
  if (o.cross) box(ctx, x, y + h / 2 - lw / 2, w, lw, fr);
  outline(ctx, x, y, w, h, fr, lw);
}
function books(ctx, x, y, w, h, seed, cols, rows) {
  rows = rows || 3;
  const r = rng(seed), rh = h / rows;
  for (let row = 0; row < rows; row++) {
    const by = y + (row + 1) * rh;
    box(ctx, x, by - h * 0.018, w, Math.max(2, h * 0.018), '#221a14');
    let cx = x + w * 0.02;
    while (cx < x + w * 0.95) {
      const bw = w * (0.022 + r() * 0.03), bh = rh * (0.5 + r() * 0.32);
      box(ctx, cx, by - bh, bw, bh, cols[Math.floor(r() * cols.length) % cols.length]);
      cx += bw + w * 0.005;
    }
  }
}
function plant(ctx, cx, baseY, s, c1, c2) {
  box(ctx, cx - s * 0.32, baseY - s * 0.55, s * 0.64, s * 0.55, c1);
  box(ctx, cx - s * 0.38, baseY - s * 0.62, s * 0.76, s * 0.1, c2);
  for (let i = 0; i < 7; i++) {
    const a = -2.2 + i * 0.72;
    leaf(ctx, cx + Math.cos(a) * s * 0.5, baseY - s * 0.78 + Math.sin(a) * s * 0.42, s * 0.36, s * 0.14, a * 0.7, i % 2 ? c2 : '#3f7a45');
  }
  ln(ctx, cx, baseY - s * 0.58, cx, baseY - s * 0.95, '#2c5a33', Math.max(2, s * 0.05));
}
function pendant(ctx, x, dropY, r, c) {
  ln(ctx, x, 0, x, dropY, 'rgba(22,19,16,0.8)', Math.max(1.5, r * 0.12));
  ctx.fillStyle = c; ctx.beginPath(); ctx.moveTo(x - r, dropY); ctx.lineTo(x + r, dropY);
  ctx.lineTo(x + r * 0.45, dropY + r * 1.05); ctx.lineTo(x - r * 0.45, dropY + r * 1.05); ctx.closePath(); ctx.fill();
  disc(ctx, x, dropY + r * 1.12, r * 0.22, '#fff2c8');
  glow(ctx, x, dropY + r * 1.5, r * 4.5, 'rgba(255,220,150,0.18)');
}
function screenOn(ctx, x, y, w, h, c1, c2, seed) {
  box(ctx, x - w * 0.03, y - h * 0.04, w * 1.06, h * 1.08, '#0d1015');
  gbox(ctx, x, y, w, h, [[0, c1], [1, c2]]);
  const r = rng(seed || 3);
  for (let i = 0; i < 4; i++) box(ctx, x + w * 0.08, y + h * (0.14 + i * 0.2), w * (0.25 + r() * 0.55), Math.max(2, h * 0.08), 'rgba(255,255,255,0.25)');
}
function sofaShape(ctx, x, y, w, h, c1, c2) {
  box(ctx, x, y, w, h * 0.72, c1);
  box(ctx, x - w * 0.05, y + h * 0.28, w * 1.1, h * 0.52, c1);
  box(ctx, x + w * 0.06, y + h * 0.16, w * 0.42, h * 0.5, c2);
  box(ctx, x + w * 0.52, y + h * 0.16, w * 0.42, h * 0.5, c2);
  box(ctx, x - w * 0.09, y + h * 0.1, w * 0.1, h * 0.72, c1);
  box(ctx, x + w * 0.99, y + h * 0.1, w * 0.1, h * 0.72, c1);
}
function deskShape(ctx, x, y, w, h, c) {
  box(ctx, x, y, w, h * 0.14, c);
  box(ctx, x + w * 0.05, y + h * 0.14, w * 0.05, h * 0.86, c);
  box(ctx, x + w * 0.9, y + h * 0.14, w * 0.05, h * 0.86, c);
}
function chairShape(ctx, x, y, w, h, c) {
  box(ctx, x, y, w, h * 0.55, c);
  ctx.fillStyle = c; ctx.beginPath(); ctx.ellipse(x + w / 2, y + h * 0.08, w / 2, h * 0.12, 0, 0, Math.PI * 6.2832); ctx.fill();
  box(ctx, x + w * 0.12, y + h * 0.62, w * 0.76, h * 0.3, c);
  box(ctx, x + w * 0.44, y + h * 0.9, w * 0.12, h * 0.22, c);
}
function beam(ctx, x0, x1, y0, y1, c) {
  ctx.fillStyle = c; ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y0); ctx.lineTo(x1 + (x1 - x0) * 0.4, y1); ctx.lineTo(x0 - (x1 - x0) * 0.2, y1); ctx.closePath(); ctx.fill();
}
function bricks(ctx, x, y, w, h, c1, c2) {
  box(ctx, x, y, w, h, c1);
  for (let row = 0; row < Math.floor(h / 22); row++) {
    const off = row % 2 ? 28 : 0;
    for (let bx = x - off; bx < x + w; bx += 64) box(ctx, Math.max(x, bx), y + row * 22, Math.min(60, x + w - Math.max(x, bx)), 20, c2);
  }
}
function sc(top, wall, floorTop, floorBot, floorH, draw) {
  return (ctx, w, h) => {
    ctx.fillStyle = linear(ctx, 0, 0, w, h, [[0, top], [0.55, wall], [1, floorBot]]);
    ctx.fillRect(0, 0, w, h);
    const fy = h * floorH;
    ctx.fillStyle = linear(ctx, 0, fy, 0, h, [[0, floorTop], [1, floorBot]]);
    ctx.fillRect(0, fy, w, h - fy);
    ctx.save();
    try { draw(ctx, w, h, fy); } finally { ctx.restore(); }
  };
}

const SCENES = {
  dark(ctx, w, h) {
    ctx.fillStyle = radial(ctx, w * 0.5, h * 0.42, 0, w * 0.5, h * 0.5, w * 0.72,
      [[0, '#2a3441'], [0.55, '#151b23'], [1, '#070a0e']]);
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = linear(ctx, 0, h * 0.74, 0, h, [[0, 'rgba(22,28,36,0.92)'], [1, '#05070a']]);
    ctx.fillRect(0, h * 0.74, w, h * 0.26);
    ctx.fillStyle = radial(ctx, w * 0.08, h * 0.45, 0, w * 0.08, h * 0.45, w * 0.26,
      [[0, 'rgba(120,170,255,0.20)'], [1, 'rgba(120,170,255,0)']]);
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = radial(ctx, w * 0.92, h * 0.45, 0, w * 0.92, h * 0.45, w * 0.26,
      [[0, 'rgba(255,170,90,0.14)'], [1, 'rgba(255,170,90,0)']]);
    ctx.fillRect(0, 0, w, h);
  },

  sunset(ctx, w, h) {
    const horizon = h * 0.62;
    ctx.fillStyle = linear(ctx, 0, 0, 0, horizon,
      [[0, '#141b3d'], [0.35, '#4a2c66'], [0.68, '#c94f5a'], [0.88, '#ff8c4a'], [1, '#ffc77d']]);
    ctx.fillRect(0, 0, w, horizon);
    const sx = w * 0.68, sy = horizon - h * 0.07;
    ctx.fillStyle = radial(ctx, sx, sy, 0, sx, sy, h * 0.45,
      [[0, 'rgba(255,220,160,0.95)'], [0.25, 'rgba(255,170,90,0.55)'], [1, 'rgba(255,120,60,0)']]);
    ctx.fillRect(0, 0, w, horizon);
    ctx.beginPath();
    ctx.arc(sx, sy, h * 0.075, 0, Math.PI * 2);
    ctx.fillStyle = '#ffe9b8';
    ctx.fill();
    ctx.fillStyle = '#3a2145';
    ctx.beginPath();
    ctx.moveTo(0, horizon);
    ctx.lineTo(0, horizon - h * 0.09);
    ctx.quadraticCurveTo(w * 0.16, horizon - h * 0.19, w * 0.34, horizon - h * 0.06);
    ctx.quadraticCurveTo(w * 0.5, horizon - h * 0.14, w * 0.66, horizon - h * 0.04);
    ctx.quadraticCurveTo(w * 0.84, horizon - h * 0.15, w, horizon - h * 0.06);
    ctx.lineTo(w, horizon);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = linear(ctx, 0, horizon, 0, h, [[0, '#40284e'], [0.4, '#2a1d44'], [1, '#10132b']]);
    ctx.fillRect(0, horizon, w, h - horizon);
    ctx.save();
    ctx.globalAlpha = 0.55;
    for (let i = 0; i < 9; i++) {
      const t = i / 8;
      const rw = w * (0.16 - t * 0.11);
      const rh = Math.max(2, h * 0.008 * (1 - t * 0.4));
      ctx.fillStyle = 'rgba(255,190,120,' + (0.75 - t * 0.6).toFixed(2) + ')';
      ctx.fillRect(sx - rw / 2 + Math.sin(i * 2.1) * w * 0.008, horizon + h * 0.03 + t * h * 0.32, rw, rh);
    }
    ctx.restore();
  },

  loft(ctx, w, h) {
    ctx.fillStyle = linear(ctx, 0, 0, w, h, [[0, '#4a4038'], [0.55, '#2f2822'], [1, '#1c1815']]);
    ctx.fillRect(0, 0, w, h);
    const wx = w * 0.58, wy = h * 0.08, ww = w * 0.34, wh = h * 0.58;
    ctx.fillStyle = linear(ctx, wx, wy, wx, wy + wh, [[0, '#dff1ff'], [0.6, '#a9cde8'], [1, '#7ea7c4']]);
    ctx.fillRect(wx, wy, ww, wh);
    ctx.strokeStyle = 'rgba(30,26,22,0.9)';
    ctx.lineWidth = Math.max(3, w * 0.006);
    ctx.strokeRect(wx, wy, ww, wh);
    ctx.beginPath();
    ctx.moveTo(wx + ww / 2, wy);
    ctx.lineTo(wx + ww / 2, wy + wh);
    ctx.moveTo(wx, wy + wh / 2);
    ctx.lineTo(wx + ww, wy + wh / 2);
    ctx.stroke();
    ctx.fillStyle = 'rgba(255,240,210,0.08)';
    ctx.beginPath();
    ctx.moveTo(wx, wy + wh);
    ctx.lineTo(w * 0.30, h);
    ctx.lineTo(w, h);
    ctx.lineTo(wx + ww, wy + wh);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = 'rgba(15,12,10,0.55)';
    ctx.fillRect(w * 0.08, h * 0.30, w * 0.30, h * 0.012);
    ctx.fillRect(w * 0.08, h * 0.46, w * 0.30, h * 0.012);
    ctx.fillStyle = 'rgba(200,160,110,0.35)';
    for (let i = 0; i < 5; i++) ctx.fillRect(w * 0.10 + i * w * 0.055, h * 0.245, w * 0.028, h * 0.055);
    ctx.fillStyle = linear(ctx, 0, h * 0.76, 0, h, [[0, '#3a2c20'], [1, '#1a130d']]);
    ctx.fillRect(0, h * 0.76, w, h * 0.24);
  },

  office(ctx, w, h) {
    ctx.fillStyle = linear(ctx, 0, 0, w, h, [[0, '#e8eef4'], [0.55, '#c3d0dc'], [1, '#93a5b5']]);
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = linear(ctx, 0, 0, 0, h * 0.6, [[0, '#f6fbff'], [1, '#d3e6f5']]);
    for (let i = 0; i < 4; i++) ctx.fillRect(w * (0.06 + i * 0.24), h * 0.07, w * 0.19, h * 0.46);
    ctx.strokeStyle = 'rgba(120,140,158,0.65)';
    ctx.lineWidth = Math.max(2, w * 0.003);
    for (let i = 0; i < 4; i++) ctx.strokeRect(w * (0.06 + i * 0.24), h * 0.07, w * 0.19, h * 0.46);
    ctx.fillStyle = '#313a44';
    ctx.fillRect(0, h * 0.74, w, h * 0.26);
    ctx.fillStyle = 'rgba(255,255,255,0.08)';
    ctx.fillRect(0, h * 0.74, w, Math.max(2, h * 0.008));
    ctx.fillStyle = '#4c7a52';
    ctx.beginPath();
    ctx.ellipse(w * 0.09, h * 0.60, w * 0.045, h * 0.10, -0.3, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(w * 0.13, h * 0.64, w * 0.04, h * 0.08, 0.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#c9c2b4';
    ctx.beginPath();
    ctx.moveTo(w * 0.07, h * 0.68);
    ctx.lineTo(w * 0.15, h * 0.68);
    ctx.lineTo(w * 0.14, h * 0.78);
    ctx.lineTo(w * 0.08, h * 0.78);
    ctx.closePath();
    ctx.fill();
  },

  night(ctx, w, h) {
    ctx.fillStyle = linear(ctx, 0, 0, 0, h, [[0, '#04060f'], [0.5, '#0d1730'], [0.8, '#1b2547'], [1, '#10131f']]);
    ctx.fillRect(0, 0, w, h);
    let s = 7;
    const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
    ctx.fillStyle = 'rgba(255,255,255,0.55)';
    for (let i = 0; i < 40; i++) {
      const x = rnd() * w, y = rnd() * h * 0.42, r = Math.max(1, rnd() * 1.8);
      ctx.fillRect(x, y, r, r);
    }
    ctx.fillStyle = radial(ctx, w * 0.2, h * 0.16, 0, w * 0.2, h * 0.16, h * 0.22,
      [[0, 'rgba(220,235,255,0.9)'], [0.25, 'rgba(180,210,255,0.25)'], [1, 'rgba(180,210,255,0)']]);
    ctx.fillRect(0, 0, w, h * 0.55);
    const paintRow = (seed, baseY, maxH, col, lit, dim) => {
      let r2 = seed;
      const rr = () => { r2 = (r2 * 16807) % 2147483647; return r2 / 2147483647; };
      let x = -w * 0.02;
      while (x < w) {
        const bw = w * (0.05 + rr() * 0.07);
        const bh = h * (0.10 + rr() * maxH);
        const y = baseY - bh;
        ctx.fillStyle = col;
        ctx.fillRect(x, y, bw, bh + h * 0.02);
        const cols = Math.max(2, Math.floor(bw / (w * 0.018)));
        const rows = Math.max(2, Math.floor(bh / (h * 0.045)));
        for (let cx = 0; cx < cols; cx++) for (let cy = 0; cy < rows; cy++) {
          if (rr() < 0.42) continue;
          ctx.fillStyle = rr() < 0.75 ? lit : dim;
          ctx.fillRect(x + bw * (0.14 + (cx * 0.72) / cols), y + bh * (0.12 + (cy * 0.8) / rows),
            Math.max(1.5, w * 0.008), Math.max(1.5, h * 0.016));
        }
        x += bw + w * 0.006;
      }
    };
    paintRow(11, h * 0.86, 0.34, '#0a1124', 'rgba(255,205,120,0.85)', 'rgba(130,200,255,0.65)');
    paintRow(29, h, 0.30, '#05080f', 'rgba(255,225,160,0.75)', 'rgba(110,180,240,0.55)');
  },

  // ----- indoor (17) -----
  'in-living': sc('#f2e3cc', '#d8c2a4', '#a37f5c', '#5e4530', 0.74, (ctx, w, h, fy) => {
    windowView(ctx, w * 0.58, h * 0.1, w * 0.3, h * 0.5, '#bfe0ff', '#f7e6c8', { city: true, lit: 'rgba(255,240,190,0.7)', frame: '#efe6d8' });
    box(ctx, w * 0.04, fy - h * 0.34, w * 0.34, h * 0.34, '#b9a58c');
    sofaShape(ctx, w * 0.1, fy - h * 0.32, w * 0.44, h * 0.32, '#7c8b74', '#93a389');
    plant(ctx, w * 0.78, fy, h * 0.34, '#b5673f', '#4d8b52');
    pendant(ctx, w * 0.32, h * 0.16, w * 0.04, '#e8d6b8');
    box(ctx, w * 0.88, h * 0.18, w * 0.08, h * 0.14, '#c9b08f');
  }),
  'in-bedroom': sc('#cfd9e8', '#8a9bb4', '#9a8b7a', '#4b4238', 0.76, (ctx, w, h, fy) => {
    windowView(ctx, w * 0.6, h * 0.1, w * 0.28, h * 0.46, '#dfeeff', '#f6e9dc', { curtain: '#d9c7b6', frame: '#4a4f5c' });
    box(ctx, w * 0.06, fy - h * 0.46, w * 0.44, h * 0.12, '#6b5947');
    box(ctx, w * 0.05, fy - h * 0.34, w * 0.46, h * 0.34, '#e9e2d6');
    box(ctx, w * 0.08, fy - h * 0.38, w * 0.17, h * 0.1, '#f7f3ea');
    box(ctx, w * 0.3, fy - h * 0.38, w * 0.17, h * 0.1, '#f7f3ea');
    box(ctx, w * 0.2, fy - h * 0.26, w * 0.28, h * 0.14, '#8b9a86');
    glow(ctx, w * 0.56, fy - h * 0.24, w * 0.1, 'rgba(255,214,140,0.5)');
    disc(ctx, w * 0.56, fy - h * 0.26, w * 0.018, '#fff0c8');
    box(ctx, w * 0.54, fy - h * 0.26, w * 0.04, h * 0.04, '#5b4636');
  }),
  'in-kitchen': sc('#eef3f4', '#cfdde0', '#c9b9a4', '#6d5c4a', 0.72, (ctx, w, h, fy) => {
    for (let i = 0; i < 6; i++) box(ctx, w * (0.04 + i * 0.155), h * 0.08, w * 0.13, h * 0.22, i % 2 ? '#f6f2e9' : '#e4dccd');
    windowView(ctx, w * 0.44, h * 0.34, w * 0.16, h * 0.26, '#cdeaff', '#f4eedf', { frame: '#f2f2ee' });
    for (let i = 0; i < 6; i++) if (i !== 2) box(ctx, w * (0.04 + i * 0.155), fy - h * 0.14, w * 0.13, h * 0.18, '#b7c3c6');
    box(ctx, w * 0.04, fy - h * 0.16, w * 0.92, h * 0.04, '#8d7a66');
    pendant(ctx, w * 0.3, h * 0.18, w * 0.045, '#e6e0d4');
    pendant(ctx, w * 0.7, h * 0.18, w * 0.045, '#e6e0d4');
    plant(ctx, w * 0.9, fy - h * 0.14, h * 0.16, '#c9c2b4', '#5c8f5e');
  }),
  'in-dining': sc('#d9ddcf', '#41594a', '#8d6f52', '#3f3024', 0.72, (ctx, w, h, fy) => {
    box(ctx, w * 0.08, h * 0.14, w * 0.14, h * 0.22, '#d6b88f');
    box(ctx, w * 0.1, h * 0.17, w * 0.1, h * 0.16, '#a9c2b4');
    box(ctx, w * 0.76, h * 0.14, w * 0.14, h * 0.22, '#d6b88f');
    box(ctx, w * 0.78, h * 0.17, w * 0.1, h * 0.16, '#c98f72');
    box(ctx, w * 0.3, fy - h * 0.1, w * 0.4, h * 0.07, '#6f4f35');
    box(ctx, w * 0.32, fy - h * 0.03, w * 0.03, h * 0.24, '#533a26');
    box(ctx, w * 0.65, fy - h * 0.03, w * 0.03, h * 0.24, '#533a26');
    chairShape(ctx, w * 0.22, fy - h * 0.26, w * 0.09, h * 0.36, '#33463a');
    chairShape(ctx, w * 0.69, fy - h * 0.26, w * 0.09, h * 0.36, '#33463a');
    for (const px of [0.36, 0.5, 0.64]) pendant(ctx, w * px, h * 0.1, w * 0.035, '#c8a26a');
  }),
  'in-study': sc('#e4d5bd', '#6b513c', '#7b5c41', '#352619', 0.74, (ctx, w, h, fy) => {
    books(ctx, w * 0.04, h * 0.1, w * 0.28, h * 0.52, 21, ['#8b3a3a', '#314a63', '#a8844c', '#3d5c45', '#6c4d74'], 4);
    windowView(ctx, w * 0.62, h * 0.1, w * 0.3, h * 0.44, '#bcd8f0', '#e9dcc6', { blinds: 'rgba(245,240,230,0.55)', frame: '#3a2d22' });
    deskShape(ctx, w * 0.36, fy - h * 0.1, w * 0.5, h * 0.42, '#4f3926');
    screenOn(ctx, w * 0.48, fy - h * 0.42, w * 0.18, h * 0.14, '#2a4460', '#152030', 9);
    glow(ctx, w * 0.8, fy - h * 0.42, w * 0.11, 'rgba(255,206,120,0.55)');
    disc(ctx, w * 0.8, fy - h * 0.44, w * 0.022, '#ffe9b0');
    chairShape(ctx, w * 0.54, fy - h * 0.3, w * 0.11, h * 0.34, '#2d2620');
  }),
  'in-library': sc('#4a382a', '#3a2b20', '#5f4430', '#241810', 0.78, (ctx, w, h, fy) => {
    books(ctx, w * 0.02, h * 0.04, w * 0.96, h * 0.66, 33, ['#7c2f2f', '#2c4460', '#9a7a45', '#39573f', '#5e3e66', '#b9a483'], 5);
    box(ctx, w * 0.44, h * 0.04, w * 0.03, h * 0.66, '#2a1d14');
    glow(ctx, w * 0.5, h * 0.36, w * 0.16, 'rgba(255,196,110,0.45)');
    disc(ctx, w * 0.5, h * 0.34, w * 0.02, '#ffe4a8');
    box(ctx, w * 0.1, fy - h * 0.04, w * 0.8, h * 0.04, '#3a2a1d');
  }),
  'in-den': sc('#d9c5a8', '#5e4534', '#7a5538', '#2e1f14', 0.74, (ctx, w, h, fy) => {
    box(ctx, w * 0.28, h * 0.14, w * 0.24, h * 0.4, '#4a3628');
    glow(ctx, w * 0.4, h * 0.44, w * 0.18, 'rgba(255,150,60,0.55)');
    box(ctx, w * 0.34, h * 0.36, w * 0.12, h * 0.16, '#ff9a3c');
    box(ctx, w * 0.38, h * 0.42, w * 0.04, h * 0.08, '#ffd27a');
    box(ctx, w * 0.24, h * 0.16, w * 0.32, h * 0.04, '#3a291d');
    books(ctx, w * 0.6, h * 0.12, w * 0.3, h * 0.42, 14, ['#7a4a35', '#3c5a48', '#a8844c'], 3);
    chairShape(ctx, w * 0.06, fy - h * 0.34, w * 0.2, h * 0.46, '#6e4b36');
    box(ctx, w * 0.44, fy - h * 0.12, w * 0.2, h * 0.06, '#3f2c1e');
  }),
  'in-brick': sc('#8a6a58', '#5a3f34', '#8d755f', '#3a2c22', 0.76, (ctx, w, h, fy) => {
    bricks(ctx, 0, 0, w, h * 0.76, '#7a4f3e', '#935f48');
    windowView(ctx, w * 0.54, h * 0.08, w * 0.38, h * 0.56, '#cfe4f5', '#f0dcc2', { city: true, bars: 6, cross: true, frame: '#1d1f22' });
    sofaShape(ctx, w * 0.08, fy - h * 0.28, w * 0.42, h * 0.3, '#3e4147', '#565b63');
    plant(ctx, w * 0.46, fy, h * 0.3, '#2f3136', '#4b8450');
    pendant(ctx, w * 0.24, h * 0.14, w * 0.035, '#2b2d30');
    box(ctx, w * 0.04, fy, w * 0.92, h * 0.02, '#2a2019');
  }),
  'in-attic': sc('#f0e6d2', '#c8b08e', '#a6825c', '#4f3b28', 0.76, (ctx, w, h, fy) => {
    beam(ctx, w * 0.16, w * 0.5, h * 0.06, h * 0.74, 'rgba(255,236,190,0.28)');
    windowView(ctx, w * 0.34, h * 0.05, w * 0.32, h * 0.3, '#a9d3ff', '#f8ead0', { sun: 'rgba(255,240,190,0.8)', frame: '#5a4632' });
    ln(ctx, w * 0.02, h * 0.06, w * 0.34, h * 0.04, '#6a4f36', Math.max(4, w * 0.012));
    ln(ctx, w * 0.66, h * 0.04, w * 0.98, h * 0.06, '#6a4f36', Math.max(4, w * 0.012));
    box(ctx, w * 0.1, fy - h * 0.2, w * 0.36, h * 0.12, '#8d7f6e');
    box(ctx, w * 0.08, fy - h * 0.08, w * 0.4, h * 0.14, '#e3d7c2');
    box(ctx, w * 0.6, fy - h * 0.16, w * 0.26, h * 0.18, '#7a5c40');
    box(ctx, w * 0.63, fy - h * 0.12, w * 0.08, h * 0.08, '#c9a15f');
  }),
  'in-plants': sc('#eaf2e2', '#c3d6bd', '#b99e7e', '#5c4733', 0.76, (ctx, w, h, fy) => {
    windowView(ctx, w * 0.3, h * 0.08, w * 0.4, h * 0.42, '#d4ecff', '#f3f7e8', { frame: '#f4f1e8' });
    plant(ctx, w * 0.1, fy, h * 0.5, '#b5673f', '#4d8b52');
    plant(ctx, w * 0.28, fy, h * 0.34, '#c9c2b4', '#3f7a45');
    plant(ctx, w * 0.82, fy, h * 0.56, '#8f5d3e', '#4f8e57');
    plant(ctx, w * 0.65, fy, h * 0.3, '#d8cfc0', '#3d7a48');
    for (let i = 0; i < 5; i++) leaf(ctx, w * (0.15 + i * 0.18), h * 0.08, w * 0.05, h * 0.1, 0.4 * i, i % 2 ? '#5d9a61' : '#467d4b');
    box(ctx, w * 0.36, fy - h * 0.12, w * 0.28, h * 0.05, '#b98f62');
  }),
  'in-art-studio': sc('#f2ede4', '#d6cfc2', '#b59a7c', '#5a4633', 0.76, (ctx, w, h, fy) => {
    windowView(ctx, w * 0.06, h * 0.08, w * 0.28, h * 0.5, '#d8ecff', '#f6efe2', { cross: true, frame: '#3d3832' });
    for (let i = 0; i < 3; i++) box(ctx, w * (0.5 + i * 0.16), h * 0.1 + (i % 2) * h * 0.08, w * 0.13, h * 0.18, ['#d97a5a', '#5a88b8', '#e2c05a'][i]);
    box(ctx, w * 0.44, h * 0.42, w * 0.3, h * 0.2, '#f4f1e9');
    box(ctx, w * 0.56, h * 0.4, w * 0.06, h * 0.34, '#7a5a3c');
    box(ctx, w * 0.46, fy - h * 0.06, w * 0.26, h * 0.05, '#6b4f34');
    for (let i = 0; i < 5; i++) disc(ctx, w * (0.1 + i * 0.08), fy + h * 0.1, w * 0.02, ['#c95a4a', '#e2b04a', '#4a8ab0', '#6aa06a', '#8a5a98'][i]);
  }),
  'in-music': sc('#3d3540', '#2b2530', '#4a3c44', '#191419', 0.76, (ctx, w, h, fy) => {
    for (let i = 0; i < 4; i++) box(ctx, w * (0.06 + i * 0.23), h * 0.08, w * 0.19, h * 0.24, '#3a3340');
    box(ctx, w * 0.06, h * 0.08, w * 0.19, h * 0.04, '#5a4e60');
    // guitar silhouette
    disc(ctx, w * 0.2, h * 0.58, w * 0.06, '#c98a45'); disc(ctx, w * 0.14, h * 0.52, w * 0.04, '#c98a45');
    disc(ctx, w * 0.2, h * 0.58, w * 0.018, '#2a1d12');
    box(ctx, w * 0.24, h * 0.26, w * 0.024, h * 0.3, '#8a5a2c');
    screenOn(ctx, w * 0.58, h * 0.34, w * 0.26, h * 0.16, '#3a1f4a', '#1a0d24', 4);
    box(ctx, w * 0.46, fy - h * 0.14, w * 0.4, h * 0.05, '#2a2028');
    disc(ctx, w * 0.52, fy - h * 0.1, w * 0.03, '#8f8fa0');
    glow(ctx, w * 0.68, h * 0.2, w * 0.22, 'rgba(255,80,140,0.3)');
    glow(ctx, w * 0.85, h * 0.2, w * 0.18, 'rgba(80,180,255,0.28)');
  }),
  'in-gym': sc('#e6e9ec', '#b9c2c9', '#5f666d', '#2c3035', 0.76, (ctx, w, h, fy) => {
    box(ctx, w * 0.06, h * 0.12, w * 0.5, h * 0.54, '#cfe0ea');
    outline(ctx, w * 0.06, h * 0.12, w * 0.5, h * 0.54, '#3a4046', Math.max(3, w * 0.01));
    ln(ctx, w * 0.17, h * 0.12, w * 0.17, h * 0.66, 'rgba(60,70,78,0.5)', 2);
    ln(ctx, w * 0.3, h * 0.66, w * 0.95, h * 0.22, '#2c3035', Math.max(4, w * 0.014));
    box(ctx, w * 0.66, h * 0.2, w * 0.1, h * 0.04, '#2c3035');
    box(ctx, w * 0.74, h * 0.3, w * 0.1, h * 0.04, '#2c3035');
    for (let i = 0; i < 3; i++) disc(ctx, w * (0.32 + i * 0.14), fy - h * 0.12, w * 0.045, '#22262a');
    for (let i = 0; i < 2; i++) disc(ctx, w * (0.78 + i * 0.1), fy - h * 0.14, w * 0.05, '#1e2226');
    box(ctx, w * 0.72, fy - h * 0.12, w * 0.2, h * 0.04, '#8b939a');
  }),
  'in-game': sc('#1c1828', '#161222', '#241d2e', '#0b0812', 0.76, (ctx, w, h, fy) => {
    screenOn(ctx, w * 0.32, h * 0.18, w * 0.36, h * 0.32, '#4a2a7a', '#1c0f36', 8);
    glow(ctx, w * 0.2, h * 0.2, w * 0.2, 'rgba(255,60,160,0.35)');
    glow(ctx, w * 0.8, h * 0.26, w * 0.22, 'rgba(60,220,255,0.3)');
    box(ctx, w * 0.08, h * 0.1, w * 0.14, h * 0.06, '#ff3ea0');
    box(ctx, w * 0.78, h * 0.1, w * 0.14, h * 0.06, '#3ed6ff');
    books(ctx, w * 0.06, h * 0.36, w * 0.2, h * 0.34, 17, ['#4a2a7a', '#2a7a8a', '#7a2a5a'], 2);
    box(ctx, w * 0.6, fy - h * 0.16, w * 0.32, h * 0.16, '#2a2238');
    box(ctx, w * 0.64, fy - h * 0.34, w * 0.06, h * 0.22, '#3a3050');
    box(ctx, w * 0.82, fy - h * 0.34, w * 0.06, h * 0.22, '#3a3050');
  }),
  'in-cabin': sc('#c9b08a', '#7a5a3c', '#8a6644', '#33231a', 0.76, (ctx, w, h, fy) => {
    for (let i = 0; i < 7; i++) box(ctx, 0, h * (0.03 + i * 0.1), w, h * 0.085, i % 2 ? '#7d5c3f' : '#6c4e34');
    windowView(ctx, w * 0.62, h * 0.12, w * 0.3, h * 0.44, '#bfd9e8', '#e8e0c8', { pines: true, frame: '#3a281a' });
    box(ctx, w * 0.16, h * 0.3, w * 0.24, h * 0.36, '#4a4038');
    glow(ctx, w * 0.28, h * 0.56, w * 0.16, 'rgba(255,140,50,0.55)');
    box(ctx, w * 0.23, h * 0.5, w * 0.1, h * 0.12, '#ff9a40');
    sofaShape(ctx, w * 0.06, fy - h * 0.22, w * 0.36, h * 0.24, '#8f6a45', '#a88258');
    box(ctx, w * 0.5, fy - h * 0.1, w * 0.44, h * 0.04, '#5a3f28');
  }),
  'in-penthouse': sc('#1d2433', '#3a465c', '#4d4a55', '#16171d', 0.78, (ctx, w, h, fy) => {
    windowView(ctx, w * 0.04, h * 0.06, w * 0.92, h * 0.58, '#101a34', '#f08a5a', { city: true, bars: 14, lit: 'rgba(255,220,150,0.85)', frame: '#14161c', cross: false });
    for (let i = 1; i < 4; i++) box(ctx, w * (0.04 + i * 0.23), h * 0.06, w * 0.008, h * 0.58, '#14161c');
    sofaShape(ctx, w * 0.18, fy - h * 0.22, w * 0.44, h * 0.24, '#d9d4ca', '#ece8df');
    box(ctx, w * 0.76, fy - h * 0.1, w * 0.22, h * 0.05, '#2a2c33');
    plant(ctx, w * 0.86, fy, h * 0.3, '#2a2c33', '#3f7a50');
    box(ctx, w * 0.05, fy - h * 0.14, w * 0.04, h * 0.16, '#1b1d22');
  }),
  'in-white': sc('#f7f6f2', '#e8e5de', '#d2c7b6', '#8e8170', 0.78, (ctx, w, h, fy) => {
    // arch window: rect + semicircle-ish cap
    gbox(ctx, w * 0.34, h * 0.34, w * 0.3, h * 0.34, [[0, '#cfe6ff'], [1, '#f6efe0']]);
    disc(ctx, w * 0.49, h * 0.34, w * 0.15, '#cfe6ff');
    outline(ctx, w * 0.34, h * 0.34, w * 0.3, h * 0.34, '#c9c2b4', Math.max(3, w * 0.008));
    box(ctx, w * 0.485, h * 0.2, w * 0.01, h * 0.48, '#c9c2b4');
    plant(ctx, w * 0.14, fy, h * 0.42, '#d9d0c0', '#63946a');
    box(ctx, w * 0.62, fy - h * 0.08, w * 0.28, h * 0.04, '#b99a72');
    box(ctx, w * 0.66, fy - h * 0.04, w * 0.03, h * 0.16, '#8a7252');
    box(ctx, w * 0.83, fy - h * 0.04, w * 0.03, h * 0.16, '#8a7252');
    glow(ctx, w * 0.82, h * 0.24, w * 0.16, 'rgba(255,232,180,0.4)');
  }),

  // ----- office (17) -----
  'of-startup': sc('#e8edf2', '#cfd8e2', '#9aa5b0', '#4b525a', 0.74, (ctx, w, h, fy) => {
    windowView(ctx, w * 0.04, h * 0.08, w * 0.38, h * 0.46, '#cfe6fb', '#f2eee2', { city: true, bars: 7, frame: '#3c4650' });
    deskShape(ctx, w * 0.2, fy - h * 0.12, w * 0.6, h * 0.4, '#b08a5e');
    screenOn(ctx, w * 0.28, fy - h * 0.4, w * 0.16, h * 0.12, '#2f6f8f', '#152c3c', 2);
    screenOn(ctx, w * 0.5, fy - h * 0.4, w * 0.16, h * 0.12, '#8f5a2f', '#3c2412', 6);
    chairShape(ctx, w * 0.42, fy - h * 0.26, w * 0.1, h * 0.34, '#343a42');
    for (let i = 0; i < 3; i++) pendant(ctx, w * (0.2 + i * 0.3), h * 0.08, w * 0.03, '#3b424a');
    plant(ctx, w * 0.9, fy, h * 0.32, '#6d7278', '#4f8a55');
  }),
  'of-board': sc('#dfe6ec', '#b9c4cf', '#6a5a4a', '#2a231d', 0.76, (ctx, w, h, fy) => {
    windowView(ctx, w * 0.04, h * 0.08, w * 0.24, h * 0.5, '#d2e8fb', '#eef0ef', { blinds: 'rgba(255,255,255,0.45)', frame: '#4a545e' });
    box(ctx, w * 0.32, h * 0.14, w * 0.36, h * 0.26, '#eef3f6');
    outline(ctx, w * 0.32, h * 0.14, w * 0.36, h * 0.26, '#2b323a', Math.max(3, w * 0.008));
    for (let i = 0; i < 3; i++) box(ctx, w * 0.35, h * (0.2 + i * 0.06), w * (0.1 + i * 0.07), h * 0.02, '#8fa8bd');
    box(ctx, w * 0.14, fy - h * 0.16, w * 0.72, h * 0.08, '#5a4632');
    box(ctx, w * 0.2, fy - h * 0.08, w * 0.04, h * 0.24, '#3a2c1e');
    box(ctx, w * 0.76, fy - h * 0.08, w * 0.04, h * 0.24, '#3a2c1e');
    for (let i = 0; i < 5; i++) chairShape(ctx, w * (0.18 + i * 0.14), fy - h * 0.12, w * 0.08, h * 0.22, '#272d34');
    for (let i = 0; i < 3; i++) glow(ctx, w * (0.3 + i * 0.2), h * 0.06, w * 0.12, 'rgba(255,240,210,0.35)');
  }),
  'of-corner': sc('#ece9e2', '#c8c4bb', '#8a7a68', '#3a3128', 0.76, (ctx, w, h, fy) => {
    windowView(ctx, w * 0.28, h * 0.05, w * 0.68, h * 0.62, '#bcd9f2', '#f3e3c8', { city: true, bars: 12, lit: 'rgba(255,235,180,0.6)', frame: '#2b2e33', cross: false });
    for (let i = 1; i < 3; i++) box(ctx, w * (0.28 + i * 0.226), h * 0.05, w * 0.008, h * 0.62, '#2b2e33');
    deskShape(ctx, w * 0.1, fy - h * 0.12, w * 0.46, h * 0.44, '#5f3e28');
    screenOn(ctx, w * 0.2, fy - h * 0.42, w * 0.18, h * 0.14, '#3a6a88', '#162a3a', 5);
    chairShape(ctx, w * 0.3, fy - h * 0.34, w * 0.12, h * 0.4, '#1e2228');
    plant(ctx, w * 0.88, fy, h * 0.34, '#c7b9a3', '#4b8455');
    glow(ctx, w * 0.62, fy - h * 0.28, w * 0.1, 'rgba(255,214,140,0.45)');
  }),
  'of-cubicle': sc('#e4e9ec', '#b8c2c8', '#7d8a94', '#3a4249', 0.74, (ctx, w, h, fy) => {
    for (let i = 0; i < 3; i++) {
      const bx = w * (0.03 + i * 0.33);
      box(ctx, bx, h * 0.14, w * 0.3, h * 0.5, '#9aa8b3');
      box(ctx, bx, h * 0.14, w * 0.3, h * 0.05, '#6f7e8a');
      box(ctx, bx + w * 0.07, h * 0.08, w * 0.16, h * 0.06, i === 1 ? '#d9c26a' : '#7fa8c4');
      screenOn(ctx, bx + w * 0.07, h * 0.46, w * 0.16, h * 0.12, ['#3a6a88', '#4a7a5a', '#7a5a3a'][i], '#162029', i + 9);
      box(ctx, bx + w * 0.04, fy - h * 0.12, w * 0.22, h * 0.04, '#cfd5d9');
    }
    for (let i = 0; i < 4; i++) glow(ctx, w * (0.14 + i * 0.24), h * 0.03, w * 0.11, 'rgba(255,250,230,0.4)');
  }),
  'of-conference': sc('#e8eef1', '#c9d6dd', '#9b9384', '#454039', 0.76, (ctx, w, h, fy) => {
    windowView(ctx, w * 0.05, h * 0.06, w * 0.9, h * 0.42, '#d4e9fa', '#edf2f4', { frame: '#56626b', blinds: 'rgba(255,255,255,0.4)' });
    for (let i = 1; i < 5; i++) box(ctx, w * (0.05 + i * 0.18), h * 0.06, w * 0.006, h * 0.42, '#56626b');
    // long table in perspective: top strip + legs
    ctx.fillStyle = linear(ctx, 0, fy - h * 0.22, 0, fy - h * 0.06, [[0, '#9a6c42'], [1, '#5e3f24']]);
    ctx.beginPath(); ctx.moveTo(w * 0.24, fy - h * 0.22); ctx.lineTo(w * 0.76, fy - h * 0.22); ctx.lineTo(w * 0.94, fy - h * 0.03); ctx.lineTo(w * 0.06, fy - h * 0.03); ctx.closePath(); ctx.fill();
    for (let i = 0; i < 4; i++) chairShape(ctx, w * (0.1 + i * 0.22), fy - h * 0.12, w * 0.08, h * 0.2, '#23282e');
    pendant(ctx, w * 0.5, h * 0.1, w * 0.035, '#dfe3e6');
  }),
  'of-trading': sc('#10151c', '#0c1016', '#1a212b', '#070a0e', 0.78, (ctx, w, h, fy) => {
    for (let i = 0; i < 6; i++) {
      const sx = w * (0.03 + (i % 3) * 0.32), sy = h * (0.08 + Math.floor(i / 3) * 0.32);
      screenOn(ctx, sx, sy, w * 0.28, h * 0.22, i % 2 ? '#123a2a' : '#16243a', '#0a1420', 20 + i);
      const r = rng(50 + i);
      for (let k = 0; k < 5; k++) box(ctx, sx + w * (0.05 + k * 0.04), sy + h * (0.14 - r() * 0.16), w * 0.025, h * (0.03 + r() * 0.12), r() > 0.45 ? '#4ee08a' : '#e05a5a');
    }
    box(ctx, w * 0.03, h * 0.7, w * 0.94, h * 0.05, '#ff9f1c');
    for (let i = 0; i < 12; i++) box(ctx, w * (0.05 + i * 0.075), h * 0.715, w * 0.04, h * 0.02, '#1a1205');
    box(ctx, w * 0.2, fy - h * 0.1, w * 0.6, h * 0.04, '#222a34');
    glow(ctx, w * 0.5, h * 0.34, w * 0.5, 'rgba(60,140,220,0.12)');
  }),
  'of-clinic': sc('#f2f4f2', '#d8e2dd', '#b7c2bd', '#5a6460', 0.76, (ctx, w, h, fy) => {
    for (let i = 0; i < 3; i++) { box(ctx, w * (0.08 + i * 0.13), h * 0.12, w * 0.1, h * 0.14, '#fbfaf5'); outline(ctx, w * (0.08 + i * 0.13), h * 0.12, w * 0.1, h * 0.14, '#8a6f4a', Math.max(2, w * 0.005)); box(ctx, w * (0.1 + i * 0.13), h * 0.18, w * 0.06, h * 0.02, '#c9b78f'); }
    box(ctx, w * 0.56, h * 0.14, w * 0.32, h * 0.34, '#cfe2e0'); outline(ctx, w * 0.56, h * 0.14, w * 0.32, h * 0.34, '#7d8f8c', Math.max(2, w * 0.006));
    box(ctx, w * 0.58, fy - h * 0.16, w * 0.3, h * 0.06, '#7fae9c');
    box(ctx, w * 0.6, fy - h * 0.1, w * 0.04, h * 0.16, '#4a5450');
    box(ctx, w * 0.82, fy - h * 0.1, w * 0.04, h * 0.16, '#4a5450');
    box(ctx, w * 0.72, h * 0.2, w * 0.14, h * 0.16, '#e8f1f8');
    box(ctx, w * 0.08, fy - h * 0.2, w * 0.34, h * 0.05, '#e6e1d6'); box(ctx, w * 0.1, fy - h * 0.16, w * 0.04, h * 0.06, '#8a8375');
    glow(ctx, w * 0.5, h * 0.1, w * 0.14, 'rgba(240,250,255,0.5)');
  }),
  'of-law': sc('#d9cbb4', '#3f2c20', '#4d3524', '#1e140d', 0.78, (ctx, w, h, fy) => {
    for (let i = 0; i < 5; i++) box(ctx, w * (0.02 + i * 0.2), 0, w * 0.18, h * 0.76, '#4a3325');
    books(ctx, w * 0.05, h * 0.14, w * 0.34, h * 0.46, 41, ['#6b2a2a', '#2e3f55', '#8a6a3a', '#3d5a44'], 3);
    screenOn(ctx, w * 0.64, h * 0.26, w * 0.2, h * 0.15, '#243a2a', '#101a14', 7);
    box(ctx, w * 0.5, fy - h * 0.14, w * 0.44, h * 0.06, '#3a2416');
    chairShape(ctx, w * 0.58, fy - h * 0.36, w * 0.16, h * 0.44, '#2a1a10');
    glow(ctx, w * 0.56, fy - h * 0.3, w * 0.12, 'rgba(255,196,110,0.45)');
    disc(ctx, w * 0.56, fy - h * 0.32, w * 0.025, '#ffe2a0');
  }),
  'of-lab': sc('#dfe5e8', '#aebac2', '#7c878f', '#343b41', 0.76, (ctx, w, h, fy) => {
    box(ctx, w * 0.05, h * 0.08, w * 0.26, h * 0.62, '#2b363e');
    for (let i = 0; i < 8; i++) { box(ctx, w * 0.07, h * (0.13 + i * 0.07), w * 0.22, h * 0.05, '#1a2127'); box(ctx, w * 0.08 + (i % 3) * w * 0.03, h * (0.145 + i * 0.07), w * 0.012, h * 0.02, i % 2 ? '#4ee08a' : '#ffb020'); }
    box(ctx, w * 0.38, h * 0.1, w * 0.56, h * 0.3, '#c7d6e0'); outline(ctx, w * 0.38, h * 0.1, w * 0.56, h * 0.3, '#5c6a75', Math.max(2, w * 0.006));
    deskShape(ctx, w * 0.36, fy - h * 0.14, w * 0.58, h * 0.42, '#8b98a1');
    screenOn(ctx, w * 0.42, fy - h * 0.44, w * 0.18, h * 0.13, '#1c3e5a', '#0c1824', 11);
    screenOn(ctx, w * 0.66, fy - h * 0.44, w * 0.18, h * 0.13, '#123a2a', '#08140e', 12);
    box(ctx, w * 0.62, fy - h * 0.2, w * 0.12, h * 0.06, '#3a444c');
    for (let i = 0; i < 3; i++) glow(ctx, w * (0.2 + i * 0.3), h * 0.04, w * 0.12, 'rgba(220,245,255,0.4)');
  }),
  'of-creator': sc('#2a2431', '#1e1a26', '#332c3d', '#120f18', 0.78, (ctx, w, h, fy) => {
    glow(ctx, w * 0.22, h * 0.34, w * 0.22, 'rgba(255,190,110,0.45)');
    ctx.strokeStyle = '#ffd9a0'; ctx.lineWidth = Math.max(5, w * 0.014);
    ctx.beginPath(); ctx.arc(w * 0.22, h * 0.34, w * 0.14, 0, Math.PI * 6.2832); ctx.stroke();
    box(ctx, w * 0.2, h * 0.5, w * 0.04, h * 0.24, '#3a3440');
    box(ctx, w * 0.52, h * 0.12, w * 0.34, h * 0.38, '#1d2a3a'); outline(ctx, w * 0.52, h * 0.12, w * 0.34, h * 0.38, '#4a5160', Math.max(2, w * 0.006));
    box(ctx, w * 0.6, h * 0.18, w * 0.18, h * 0.2, '#2f4a66');
    box(ctx, w * 0.4, fy - h * 0.12, w * 0.5, h * 0.05, '#2d2736');
    box(ctx, w * 0.44, fy - h * 0.32, w * 0.035, h * 0.22, '#8a8f98');
    disc(ctx, w * 0.457, fy - h * 0.36, w * 0.03, '#4c5158');
    glow(ctx, w * 0.46, fy - h * 0.36, w * 0.08, 'rgba(80,190,255,0.3)');
    box(ctx, w * 0.72, fy - h * 0.1, w * 0.16, h * 0.04, '#1a1622');
  }),
  'of-reception': sc('#f0ece4', '#d9d3c6', '#b5a48d', '#5d4f3e', 0.76, (ctx, w, h, fy) => {
    box(ctx, w * 0.06, h * 0.1, w * 0.44, h * 0.42, '#e3ddd0');
    box(ctx, w * 0.12, h * 0.2, w * 0.3, h * 0.05, '#b58e4e');
    box(ctx, w * 0.16, h * 0.3, w * 0.22, h * 0.03, '#c9c1b2');
    box(ctx, w * 0.13, h * 0.42, w * 0.28, h * 0.08, '#efe9dc');
    box(ctx, w * 0.58, h * 0.1, w * 0.36, h * 0.5, '#3e5a52');
    for (let i = 0; i < 4; i++) box(ctx, w * 0.6, h * (0.16 + i * 0.1), w * 0.32, Math.max(2, h * 0.012), '#5c7a70');
    box(ctx, w * 0.14, fy - h * 0.2, w * 0.72, h * 0.08, '#8a6a4a');
    box(ctx, w * 0.18, fy - h * 0.12, w * 0.64, h * 0.22, '#6c5038');
    plant(ctx, w * 0.06, fy, h * 0.34, '#c9c2b4', '#4d8b52');
    plant(ctx, w * 0.94, fy, h * 0.34, '#c9c2b4', '#4d8b52');
    glow(ctx, w * 0.5, h * 0.05, w * 0.28, 'rgba(255,244,214,0.5)');
  }),
  'of-break': sc('#eef1f3', '#cfd9df', '#a8a196', '#4a463e', 0.76, (ctx, w, h, fy) => {
    for (let i = 0; i < 3; i++) { box(ctx, w * (0.05 + i * 0.16), h * 0.12, w * 0.14, h * 0.24, '#e9ecef'); box(ctx, w * (0.13 + i * 0.16), h * 0.22, w * 0.015, h * 0.06, '#8a949c'); }
    box(ctx, w * 0.58, h * 0.1, w * 0.16, h * 0.56, '#c9d2d8'); box(ctx, w * 0.6, h * 0.26, w * 0.12, h * 0.015, '#5a646c'); box(ctx, w * 0.63, h * 0.32, w * 0.015, h * 0.08, '#5a646c');
    box(ctx, w * 0.78, h * 0.34, w * 0.2, h * 0.32, '#3e444a');
    box(ctx, w * 0.8, h * 0.38, w * 0.07, h * 0.12, '#dfe5e8');
    box(ctx, w * 0.05, fy - h * 0.14, w * 0.46, h * 0.04, '#b0a58e');
    for (let i = 0; i < 3; i++) box(ctx, w * (0.1 + i * 0.14), fy - h * 0.08, w * 0.02, h * 0.2, '#5a5f64');
    plant(ctx, w * 0.72, fy, h * 0.22, '#c9c2b4', '#5c8f5e');
    for (let i = 0; i < 3; i++) glow(ctx, w * (0.2 + i * 0.3), h * 0.04, w * 0.12, 'rgba(240,250,255,0.45)');
  }),
  'of-class': sc('#e9e1cf', '#d4c6a8', '#b08e64', '#5a452c', 0.76, (ctx, w, h, fy) => {
    box(ctx, w * 0.26, h * 0.08, w * 0.48, h * 0.34, '#2f4436'); outline(ctx, w * 0.24, h * 0.06, w * 0.52, h * 0.38, '#8a6a42', Math.max(4, w * 0.012));
    for (let i = 0; i < 3; i++) box(ctx, w * (0.31 + i * 0.03), h * (0.16 + i * 0.07), w * (0.28 - i * 0.06), h * 0.012, 'rgba(240,240,225,0.65)');
    box(ctx, w * 0.06, h * 0.1, w * 0.1, h * 0.2, '#f4f1e6'); box(ctx, w * 0.085, h * 0.13, w * 0.05, h * 0.07, '#7fa8c4');
    disc(ctx, w * 0.82, h * 0.16, w * 0.045, '#f4f1e6'); outline(ctx, w * 0.82 - w * 0.045, h * 0.16 - w * 0.045, w * 0.09, w * 0.09, '#4a4a4a', 2);
    ln(ctx, w * 0.82, h * 0.16, w * 0.82, h * 0.13, '#333', 2); ln(ctx, w * 0.82, h * 0.16, w * 0.845, h * 0.165, '#333', 2);
    for (let i = 0; i < 3; i++) { box(ctx, w * (0.08 + i * 0.3), fy - h * 0.08, w * 0.22, h * 0.04, '#8a6a44'); box(ctx, w * (0.1 + i * 0.3), fy - h * 0.04, w * 0.03, h * 0.16, '#5c4428'); }
    box(ctx, w * 0.04, fy + h * 0.04, w * 0.92, h * 0.012, '#8a6a44');
  }),
  'of-library': sc('#d9d0bd', '#8c7b63', '#6e5a44', '#2c2218', 0.78, (ctx, w, h, fy) => {
    windowView(ctx, w * 0.36, h * 0.06, w * 0.28, h * 0.56, '#cfe2f4', '#f1e6cf', { city: true, bars: 5, frame: '#3a2e22', cross: true });
    books(ctx, w * 0.02, h * 0.06, w * 0.3, h * 0.62, 51, ['#7c3a2f', '#2c4460', '#9a7a45', '#3d5a44', '#5a3d62'], 5);
    books(ctx, w * 0.68, h * 0.06, w * 0.3, h * 0.62, 52, ['#7c3a2f', '#2c4460', '#9a7a45', '#3d5a44', '#5a3d62'], 5);
    box(ctx, w * 0.28, fy - h * 0.08, w * 0.44, h * 0.05, '#5e4630');
    box(ctx, w * 0.31, fy - h * 0.03, w * 0.04, h * 0.14, '#3d2c1c'); box(ctx, w * 0.65, fy - h * 0.03, w * 0.04, h * 0.14, '#3d2c1c');
    glow(ctx, w * 0.5, fy - h * 0.24, w * 0.16, 'rgba(255,214,140,0.45)');
    disc(ctx, w * 0.5, fy - h * 0.26, w * 0.025, '#ffe8b0');
  }),
  'of-cowork': sc('#ece7dc', '#c9c2b2', '#9d8669', '#43382a', 0.76, (ctx, w, h, fy) => {
    windowView(ctx, w * 0.06, h * 0.08, w * 0.36, h * 0.44, '#cfe6fa', '#f3ead8', { frame: '#2f3438', city: true, bars: 6 });
    bricks(ctx, w * 0.48, 0, w * 0.52, h * 0.72, '#c9bfb0', '#d6cdbf');
    box(ctx, w * 0.54, h * 0.18, w * 0.1, h * 0.14, '#3a4a5a');
    deskShape(ctx, w * 0.12, fy - h * 0.12, w * 0.52, h * 0.38, '#a88a62');
    screenOn(ctx, w * 0.18, fy - h * 0.38, w * 0.16, h * 0.12, '#2f6f6f', '#122c2c', 13);
    screenOn(ctx, w * 0.42, fy - h * 0.38, w * 0.14, h * 0.12, '#6a3a7a', '#260f2e', 14);
    chairShape(ctx, w * 0.33, fy - h * 0.26, w * 0.1, h * 0.32, '#33383e');
    plant(ctx, w * 0.82, fy, h * 0.4, '#b5673f', '#4d8b52');
    pendant(ctx, w * 0.66, h * 0.12, w * 0.035, '#2c2e31');
    pendant(ctx, w * 0.86, h * 0.12, w * 0.035, '#2c2e31');
  }),
  'of-server': sc('#10161b', '#0b1015', '#1a2229', '#070a0d', 0.8, (ctx, w, h, fy) => {
    for (let i = 0; i < 6; i++) {
      const bx = w * (0.04 + i * 0.16);
      box(ctx, bx, h * 0.06, w * 0.13, h * 0.72, '#1c252d');
      for (let k = 0; k < 9; k++) {
        box(ctx, bx + w * 0.01, h * (0.1 + k * 0.072), w * 0.11, h * 0.05, '#0f151a');
        box(ctx, bx + w * 0.015, h * (0.118 + k * 0.072), w * 0.012, h * 0.014, (i + k) % 3 ? '#4ee08a' : '#ffb020');
        box(ctx, bx + w * 0.035, h * (0.118 + k * 0.072), w * 0.012, h * 0.014, (i + k) % 4 ? '#3ac0ff' : '#ff5a5a');
      }
    }
    box(ctx, 0, h * 0.04, w, h * 0.02, '#2a3540');
    glow(ctx, w * 0.25, h * 0.3, w * 0.24, 'rgba(60,200,255,0.14)');
    glow(ctx, w * 0.75, h * 0.4, w * 0.24, 'rgba(80,255,140,0.12)');
    box(ctx, 0, fy, w, h * 0.02, '#2f3a44');
  }),
  'of-news': sc('#dfe4e8', '#b3bdc6', '#7b848c', '#343a40', 0.76, (ctx, w, h, fy) => {
    for (let i = 0; i < 5; i++) screenOn(ctx, w * (0.04 + (i % 3) * 0.32), h * (0.08 + Math.floor(i / 3) * 0.24), w * 0.27, h * 0.19, i % 2 ? '#7a2a2a' : '#1c3a5a', '#0d1420', 30 + i);
    deskShape(ctx, w * 0.08, fy - h * 0.12, w * 0.84, h * 0.38, '#8a98a3');
    screenOn(ctx, w * 0.16, fy - h * 0.4, w * 0.16, h * 0.11, '#2f6f8f', '#152c3c', 3);
    screenOn(ctx, w * 0.4, fy - h * 0.4, w * 0.16, h * 0.11, '#8f5a2f', '#3c2412', 4);
    chairShape(ctx, w * 0.62, fy - h * 0.28, w * 0.1, h * 0.34, '#2b3037');
    box(ctx, w * 0.04, h * 0.7, w * 0.92, h * 0.035, '#c9302c');
    for (let i = 0; i < 10; i++) box(ctx, w * (0.06 + i * 0.09), h * 0.71, w * 0.05, h * 0.015, '#fff0e0');
  }),

  // ----- public places (16) -----
  'pb-cafe': sc('#3a2a20', '#5a4130', '#6a4b34', '#241810', 0.78, (ctx, w, h, fy) => {
    box(ctx, w * 0.08, h * 0.08, w * 0.38, h * 0.18, '#1f2a26'); outline(ctx, w * 0.08, h * 0.08, w * 0.38, h * 0.18, '#b08a5e', Math.max(3, w * 0.008));
    for (let i = 0; i < 4; i++) box(ctx, w * 0.11, h * (0.12 + i * 0.03), w * (0.3 - (i % 2) * 0.08), h * 0.012, '#e6d9be');
    box(ctx, w * 0.52, h * 0.1, w * 0.4, h * 0.1, '#8a6a48');
    box(ctx, w * 0.54, h * 0.12, w * 0.36, h * 0.06, '#c9b38e');
    box(ctx, w * 0.08, fy - h * 0.16, w * 0.84, h * 0.06, '#8f6a46'); box(ctx, w * 0.1, fy - h * 0.1, w * 0.8, h * 0.2, '#5e4129');
    for (let i = 0; i < 4; i++) { disc(ctx, w * (0.18 + i * 0.2), fy - h * 0.18, w * 0.028, '#e8dcc6'); box(ctx, w * (0.165 + i * 0.2), fy - h * 0.165, w * 0.03, h * 0.02, '#5a3a22'); }
    for (const px of [0.14, 0.34, 0.76]) pendant(ctx, w * px, h * 0.06, w * 0.035, '#2e2620');
    for (let i = 0; i < 8; i++) glow(ctx, w * (0.1 + i * 0.11), h * (0.36 + (i % 3) * 0.06), w * 0.05, 'rgba(255,210,140,0.2)');
  }),
  'pb-restaurant': sc('#3a1f22', '#5a2f30', '#4a3324', '#1a100c', 0.78, (ctx, w, h, fy) => {
    for (let i = 0; i < 4; i++) glow(ctx, w * (0.14 + i * 0.24), h * 0.28, w * 0.09, 'rgba(255,160,80,0.35)');
    for (let i = 0; i < 4; i++) { disc(ctx, w * (0.14 + i * 0.24), h * 0.3, w * 0.018, '#ffd9a0'); box(ctx, w * (0.135 + i * 0.24), h * 0.3, w * 0.012, h * 0.03, '#e8dcc6'); }
    for (let i = 0; i < 3; i++) { const tx = w * (0.16 + i * 0.3); disc(ctx, tx, fy - h * 0.08, w * 0.085, '#e9e2d4'); box(ctx, tx - w * 0.015, fy - h * 0.06, w * 0.03, h * 0.2, '#2a1a10'); box(ctx, tx - w * 0.05, fy - h * 0.22, w * 0.04, h * 0.16, '#6e2a2a'); }
    box(ctx, w * 0.04, h * 0.1, w * 0.24, h * 0.34, '#2a1618');
    books(ctx, w * 0.05, h * 0.14, w * 0.22, h * 0.26, 61, ['#6e2a2a', '#a8844c', '#3d5a44', '#2c4460'], 2);
    box(ctx, w * 0.74, h * 0.1, w * 0.22, h * 0.26, '#d9c7a6'); box(ctx, w * 0.77, h * 0.16, w * 0.16, h * 0.14, '#a9825c');
    for (let i = 0; i < 5; i++) box(ctx, w * (0.08 + i * 0.17), fy + h * 0.08, w * 0.1, h * 0.012, 'rgba(255,220,170,0.08)');
  }),
  'pb-bar': sc('#14121a', '#1f1a28', '#2c1f24', '#0c090d', 0.78, (ctx, w, h, fy) => {
    box(ctx, w * 0.1, h * 0.06, w * 0.8, h * 0.4, '#2a1c18');
    for (let row = 0; row < 3; row++) {
      box(ctx, w * 0.12, h * (0.16 + row * 0.11), w * 0.76, Math.max(2, h * 0.012), '#5a4030');
      for (let i = 0; i < 16; i++) box(ctx, w * (0.14 + i * 0.047), h * (0.085 + row * 0.11), w * 0.02, h * 0.07, ['#6a9a5a', '#c98a3a', '#7a3a4a', '#3a6a9a', '#d9c9a0'][(i + row) % 5]);
    }
    box(ctx, w * 0.26, h * 0.06, w * 0.48, h * 0.08, '#ff3e8a'); glow(ctx, w * 0.5, h * 0.1, w * 0.3, 'rgba(255,60,160,0.35)');
    box(ctx, w * 0.04, fy - h * 0.14, w * 0.92, h * 0.06, '#3a2620'); box(ctx, w * 0.06, fy - h * 0.08, w * 0.88, h * 0.18, '#1d1418');
    for (let i = 0; i < 4; i++) { disc(ctx, w * (0.16 + i * 0.22), fy - h * 0.16, w * 0.035, '#7a2f32'); box(ctx, w * (0.152 + i * 0.22), fy - h * 0.12, w * 0.016, h * 0.16, '#4a4e56'); }
    glow(ctx, w * 0.14, h * 0.24, w * 0.14, 'rgba(60,180,255,0.25)');
  }),
  'pb-diner': sc('#f2ead8', '#d9c7a3', '#e9e2d2', '#6a5f52', 0.72, (ctx, w, h, fy) => {
    for (let y = 0; y < 6; y++) for (let x = 0; x < 14; x++) if ((x + y) % 2) box(ctx, x * w / 14, fy + y * (h - fy) / 6, w / 14, (h - fy) / 6, '#b9b0a2');
    for (let i = 0; i < 3; i++) { box(ctx, w * (0.05 + i * 0.32), h * 0.16, w * 0.26, h * 0.26, '#c93a3a'); outline(ctx, w * (0.05 + i * 0.32), h * 0.16, w * 0.26, h * 0.26, '#f4e8d0', Math.max(3, w * 0.008)); for (let k = 0; k < 3; k++) box(ctx, w * (0.08 + i * 0.32), h * (0.21 + k * 0.055), w * (0.2 - (k % 2) * 0.06), h * 0.014, '#f4e8d0'); }
    box(ctx, w * 0.04, fy - h * 0.14, w * 0.92, h * 0.085, '#c9ccd0'); box(ctx, w * 0.06, fy - h * 0.06, w * 0.88, h * 0.16, '#a83232');
    for (let i = 0; i < 4; i++) { box(ctx, w * (0.14 + i * 0.2), fy - h * 0.3, w * 0.11, h * 0.2, '#3a7a6a'); box(ctx, w * (0.12 + i * 0.2), fy - h * 0.12, w * 0.15, h * 0.08, '#2c5e52'); }
    for (let i = 0; i < 3; i++) glow(ctx, w * (0.2 + i * 0.3), h * 0.06, w * 0.14, 'rgba(255,244,210,0.5)');
  }),
  'pb-lobby': sc('#e9e2d4', '#c9bda8', '#b5a385', '#5c503c', 0.78, (ctx, w, h, fy) => {
    for (let i = 0; i < 4; i++) box(ctx, w * (0.04 + i * 0.24), h * 0.04, w * 0.07, h * 0.72, '#d9d0bc');
    glow(ctx, w * 0.5, h * 0.14, w * 0.3, 'rgba(255,232,170,0.5)');
    for (let i = 0; i < 9; i++) disc(ctx, w * (0.34 + (i % 5) * 0.08), h * (0.12 + Math.floor(i / 5) * 0.05), w * 0.012, '#fff2cc');
    box(ctx, w * 0.1, h * 0.1, w * 0.3, h * 0.04, '#b08a5a'); box(ctx, w * 0.6, h * 0.1, w * 0.3, h * 0.04, '#b08a5a');
    sofaShape(ctx, w * 0.16, fy - h * 0.2, w * 0.3, h * 0.22, '#5e6e72', '#738589');
    sofaShape(ctx, w * 0.56, fy - h * 0.2, w * 0.3, h * 0.22, '#8a6e54', '#a28569');
    box(ctx, w * 0.44, fy - h * 0.1, w * 0.12, h * 0.11, '#3a2f28'); disc(ctx, w * 0.5, fy - h * 0.12, w * 0.035, '#4a8a55');
    box(ctx, w * 0.04, fy - h * 0.05, w * 0.92, h * 0.02, '#8f6e4a');
  }),
  'pb-airport': sc('#dbe4ea', '#aebcc8', '#7d8b96', '#2f373e', 0.78, (ctx, w, h, fy) => {
    windowView(ctx, w * 0.04, h * 0.06, w * 0.92, h * 0.52, '#a9d0ee', '#e8eef0', { frame: '#2c343b', cross: false });
    for (let i = 1; i < 5; i++) box(ctx, w * (0.04 + i * 0.184), h * 0.06, w * 0.008, h * 0.52, '#2c343b');
    box(ctx, w * 0.56, h * 0.36, w * 0.34, h * 0.05, '#eef2f4'); box(ctx, w * 0.58, h * 0.42, w * 0.3, h * 0.09, '#dfe6ea');
    box(ctx, w * 0.82, h * 0.24, w * 0.03, h * 0.12, '#d24a3a');
    box(ctx, w * 0.08, h * 0.62, w * 0.36, h * 0.04, '#dfe6ea');
    for (let i = 0; i < 6; i++) {
      const sx = w * (0.08 + i * 0.15);
      chairShape(ctx, sx, fy - h * 0.16, w * 0.07, h * 0.26, '#3a5a7a');
    }
    box(ctx, w * 0.68, h * 0.16, w * 0.2, h * 0.07, '#22303c');
    for (let i = 0; i < 3; i++) box(ctx, w * 0.7, h * (0.18 + i * 0.018), w * 0.14, h * 0.008, '#ffb020');
  }),
  'pb-train': sc('#d9d2c4', '#8f8a80', '#7a746a', '#2f2c28', 0.78, (ctx, w, h, fy) => {
    for (let i = 0; i < 3; i++) {
      const ax = w * (0.15 + i * 0.35);
      gbox(ctx, ax - w * 0.09, h * 0.18, w * 0.18, h * 0.5, [[0, '#cfe2ee'], [1, '#f0e8d6']]);
      disc(ctx, ax, h * 0.18, w * 0.09, '#cfe2ee');
      outline(ctx, ax - w * 0.09, h * 0.18, w * 0.18, h * 0.5, '#4a4640', Math.max(3, w * 0.008));
      box(ctx, ax - w * 0.008, h * 0.1, w * 0.016, h * 0.58, '#4a4640');
    }
    box(ctx, w * 0.3, h * 0.1, w * 0.4, h * 0.12, '#14191f'); outline(ctx, w * 0.3, h * 0.1, w * 0.4, h * 0.12, '#6a6f75', Math.max(2, w * 0.006));
    for (let r = 0; r < 3; r++) for (let c = 0; c < 4; c++) box(ctx, w * (0.33 + c * 0.09), h * (0.125 + r * 0.03), w * 0.06, h * 0.012, (r + c) % 3 ? '#ffb020' : '#e8e8e8');
    box(ctx, w * 0.02, fy - h * 0.05, w * 0.96, h * 0.05, '#5a564e');
    box(ctx, w * 0.04, fy - h * 0.08, w * 0.92, h * 0.05, '#3a3630');
    for (let i = 0; i < 3; i++) chairShape(ctx, w * (0.16 + i * 0.3), fy - h * 0.24, w * 0.1, h * 0.24, '#6a4a2a');
  }),
  'pb-subway': sc('#e4e2da', '#9aa8a0', '#6a6a62', '#22221e', 0.8, (ctx, w, h, fy) => {
    for (let y = 0; y < 6; y++) for (let x = 0; x < 12; x++) if ((x + y) % 2 === 0) box(ctx, x * w / 12, h * 0.1 + y * h * 0.1, w / 12, h * 0.1, '#cfd8d2');
    box(ctx, 0, h * 0.08, w, h * 0.14, '#2c4a6a');
    box(ctx, w * 0.34, h * 0.13, w * 0.32, h * 0.07, '#f0f0ec');
    for (let i = 0; i < 4; i++) disc(ctx, w * (0.38 + i * 0.08), h * 0.165, w * 0.022, ['#e23a2a', '#2a8a4a', '#e2b02a', '#3a6ae2'][i]);
    box(ctx, w * 0.1, h * 0.32, w * 0.18, h * 0.2, '#1a1a18'); outline(ctx, w * 0.1, h * 0.32, w * 0.18, h * 0.2, '#8a8a84', Math.max(2, w * 0.006));
    for (let i = 0; i < 4; i++) box(ctx, w * 0.13, h * (0.35 + i * 0.04), w * 0.12, h * 0.012, '#e8d46a');
    box(ctx, w * 0.56, h * 0.3, w * 0.4, h * 0.5, '#151513');
    box(ctx, w * 0.58, h * 0.36, w * 0.36, h * 0.12, '#252522');
    box(ctx, w * 0.02, fy - h * 0.16, w * 0.96, h * 0.025, '#ffb020');
    for (let i = 0; i < 5; i++) disc(ctx, w * (0.14 + i * 0.18), h * 0.06, w * 0.022, '#fff4cc');
    for (let i = 0; i < 5; i++) glow(ctx, w * (0.14 + i * 0.18), h * 0.06, w * 0.12, 'rgba(255,240,200,0.28)');
    for (let i = 0; i < 3; i++) chairShape(ctx, w * (0.08 + i * 0.14), fy - h * 0.2, w * 0.08, h * 0.22, '#3a6a9a');
  }),
  'pb-bus': sc('#d9dde0', '#8a9298', '#4a4e52', '#1c1e20', 0.78, (ctx, w, h, fy) => {
    for (let i = 0; i < 3; i++) {
      const wx = w * (0.04 + i * 0.32);
      windowView(ctx, wx, h * 0.1, w * 0.27, h * 0.34, '#bcd9ee', '#e9e2ce', { city: true, bars: 5, frame: '#33383c' });
    }
    ln(ctx, w * 0.02, h * 0.5, w * 0.98, h * 0.46, '#a8b0b6', Math.max(4, w * 0.012));
    for (let i = 0; i < 3; i++) {
      const sx = w * (0.06 + i * 0.32);
      box(ctx, sx, fy - h * 0.26, w * 0.24, h * 0.14, '#3a5a7a');
      box(ctx, sx, fy - h * 0.38, w * 0.24, h * 0.14, '#2f4a66');
      box(ctx, sx + w * 0.02, fy - h * 0.42, w * 0.04, h * 0.08, '#8a949c');
    }
    box(ctx, w * 0.04, fy - h * 0.1, w * 0.92, h * 0.03, '#22262a');
    box(ctx, w * 0.44, h * 0.56, w * 0.12, h * 0.06, '#e2b02a');
  }),
  'pb-taxi': sc('#1a1a22', '#22222c', '#2c2c34', '#0c0c10', 0.8, (ctx, w, h, fy) => {
    windowView(ctx, w * 0.08, h * 0.08, w * 0.84, h * 0.5, '#0e1630', '#c05a4a', { city: true, bars: 13, lit: 'rgba(255,220,150,0.85)', frame: '#111116' });
    glow(ctx, w * 0.3, h * 0.34, w * 0.22, 'rgba(255,170,80,0.25)');
    glow(ctx, w * 0.7, h * 0.4, w * 0.2, 'rgba(255,70,70,0.22)');
    sofaShape(ctx, w * 0.04, fy - h * 0.26, w * 0.92, h * 0.28, '#3a3a42', '#4a4a54');
    box(ctx, w * 0.32, h * 0.12, w * 0.36, h * 0.06, '#e2b02a'); box(ctx, w * 0.36, h * 0.135, w * 0.28, h * 0.025, '#1a1a18');
    for (let i = 0; i < 3; i++) box(ctx, w * (0.16 + i * 0.26), fy + h * 0.08, w * 0.12, h * 0.012, 'rgba(255,255,255,0.06)');
  }),
  'pb-mall': sc('#eae4da', '#d4cbbd', '#c9b8a0', '#6a5c48', 0.82, (ctx, w, h, fy) => {
    gbox(ctx, w * 0.3, h * 0.02, w * 0.4, h * 0.14, [[0, '#e8f4ff'], [1, '#cfe2f2']]);
    for (let i = 0; i < 5; i++) box(ctx, w * (0.36 + i * 0.07), h * 0.02, w * 0.012, h * 0.14, '#8a857c');
    for (let i = 0; i < 2; i++) {
      const by = h * (0.22 + i * 0.24);
      box(ctx, 0, by, w, h * 0.035, '#8a6a4a');
      for (let k = 0; k < 5; k++) box(ctx, w * (0.04 + k * 0.19), by - h * 0.12, w * 0.16, h * 0.12, ['#c96a5a', '#5a8ab8', '#e2c05a', '#6aa07a', '#9a6ab0'][k]);
      for (let k = 0; k < 5; k++) box(ctx, w * (0.06 + k * 0.19), by - h * 0.06, w * 0.12, h * 0.035, 'rgba(30,30,30,0.45)');
    }
    for (let i = 0; i < 4; i++) box(ctx, w * (0.14 + i * 0.22), h * 0.12, w * 0.16, h * 0.08, '#f7f3ea');
    box(ctx, w * 0.34, fy - h * 0.12, w * 0.32, h * 0.12, '#8f7a5e'); box(ctx, w * 0.4, fy - h * 0.22, w * 0.12, h * 0.1, '#4a8a55');
    for (let i = 0; i < 3; i++) glow(ctx, w * (0.2 + i * 0.3), h * 0.04, w * 0.16, 'rgba(255,250,235,0.4)');
  }),
  'pb-gym': sc('#dfe4e8', '#aab6be', '#5c646c', '#282d32', 0.78, (ctx, w, h, fy) => {
    for (let i = 0; i < 4; i++) { box(ctx, w * (0.04 + i * 0.24), h * 0.1, w * 0.2, h * 0.54, '#c4d6e2'); outline(ctx, w * (0.04 + i * 0.24), h * 0.1, w * 0.2, h * 0.54, '#3a4248', Math.max(3, w * 0.008)); }
    for (let i = 0; i < 3; i++) {
      const mx = w * (0.08 + i * 0.3);
      box(ctx, mx, fy - h * 0.2, w * 0.2, h * 0.08, '#2c3238');
      box(ctx, mx + w * 0.04, fy - h * 0.34, w * 0.04, h * 0.16, '#3a4248');
      box(ctx, mx + w * 0.13, fy - h * 0.34, w * 0.04, h * 0.16, '#3a4248');
      ln(ctx, mx + w * 0.08, fy - h * 0.3, mx + w * 0.13, fy - h * 0.3, '#555e66', 4);
      disc(ctx, mx + w * 0.06, fy - h * 0.12, w * 0.035, '#1e2226'); disc(ctx, mx + w * 0.15, fy - h * 0.12, w * 0.035, '#1e2226');
    }
    for (let i = 0; i < 4; i++) glow(ctx, w * (0.14 + i * 0.24), h * 0.05, w * 0.13, 'rgba(240,250,255,0.5)');
  }),
  'pb-books': sc('#efe6d6', '#6a4f3a', '#b59a78', '#4a3a28', 0.78, (ctx, w, h, fy) => {
    books(ctx, w * 0.02, h * 0.06, w * 0.46, h * 0.6, 71, ['#7c3a2f', '#2c4460', '#9a7a45', '#3d5a44', '#5a3d62', '#b58a5a'], 5);
    windowView(ctx, w * 0.54, h * 0.08, w * 0.4, h * 0.46, '#cfe6fa', '#f2e8d2', { city: true, bars: 6, frame: '#3a2a1a' });
    box(ctx, w * 0.56, fy - h * 0.14, w * 0.34, h * 0.06, '#7a5a3a'); box(ctx, w * 0.6, fy - h * 0.06, w * 0.04, h * 0.14, '#4a3420'); box(ctx, w * 0.82, fy - h * 0.06, w * 0.04, h * 0.14, '#4a3420');
    for (let i = 0; i < 4; i++) box(ctx, w * (0.59 + i * 0.07), fy - h * 0.2, w * 0.05, h * 0.06, ['#c96a5a', '#5a8ab8', '#e2c05a', '#6aa07a'][i]);
    pendant(ctx, w * 0.3, h * 0.12, w * 0.035, '#2f2a24');
    pendant(ctx, w * 0.68, h * 0.12, w * 0.035, '#2f2a24');
  }),
  'pb-barber': sc('#e8ecec', '#c9d6d8', '#d9d4c8', '#7a766a', 0.78, (ctx, w, h, fy) => {
    for (let i = 0; i < 4; i++) { box(ctx, w * (0.1 + i * 0.21), h * 0.12, w * 0.15, h * 0.34, '#d8e6ee'); outline(ctx, w * (0.1 + i * 0.21), h * 0.12, w * 0.15, h * 0.34, '#6a4f38', Math.max(3, w * 0.008)); }
    for (let i = 0; i < 2; i++) {
      const px = w * (0.24 + i * 0.52);
      box(ctx, px - w * 0.025, h * 0.06, w * 0.05, h * 0.08, '#c9302c');
      box(ctx, px - w * 0.025, h * 0.11, w * 0.05, h * 0.02, '#f4f4f4');
      box(ctx, px - w * 0.025, h * 0.13, w * 0.05, h * 0.02, '#2c4a8a');
    }
    for (let i = 0; i < 3; i++) { const cx = w * (0.16 + i * 0.28); box(ctx, cx, fy - h * 0.22, w * 0.12, h * 0.2, '#2a2c30'); box(ctx, cx + w * 0.02, fy - h * 0.36, w * 0.08, h * 0.14, '#3a3d42'); disc(ctx, cx + w * 0.06, fy - h * 0.08, w * 0.018, '#9a9fa4'); }
    box(ctx, w * 0.04, fy - h * 0.1, w * 0.92, h * 0.04, '#8a6a4a');
    for (let i = 0; i < 4; i++) glow(ctx, w * (0.14 + i * 0.24), h * 0.06, w * 0.12, 'rgba(255,250,235,0.5)');
  }),
  'pb-chapel': sc('#3a2e2a', '#6a5444', '#5a4a3c', '#1c1512', 0.82, (ctx, w, h, fy) => {
    for (let i = 0; i < 3; i++) {
      const ax = w * (0.12 + i * 0.31);
      gbox(ctx, ax, h * 0.16, w * 0.14, h * 0.4, [[0, '#e8b45a'], [0.35, '#c95a4a'], [0.7, '#4a6aaa'], [1, '#3a7a5a']]);
      disc(ctx, ax + w * 0.07, h * 0.16, w * 0.07, '#e8b45a');
      outline(ctx, ax, h * 0.16, w * 0.14, h * 0.4, '#2a1f18', Math.max(4, w * 0.012));
      box(ctx, ax + w * 0.066, h * 0.1, w * 0.008, h * 0.46, '#2a1f18');
      glow(ctx, ax + w * 0.07, h * 0.4, w * 0.22, 'rgba(255,200,130,0.22)');
    }
    for (let i = 0; i < 4; i++) { box(ctx, w * (0.06 + i * 0.23), fy - h * 0.14, w * 0.18, h * 0.05, '#5a3a24'); box(ctx, w * (0.06 + i * 0.23), fy - h * 0.09, w * 0.18, h * 0.14, '#3e2818'); }
    box(ctx, w * 0.44, h * 0.6, w * 0.12, h * 0.24, '#8a6a44');
    box(ctx, w * 0.48, h * 0.56, w * 0.04, h * 0.08, '#f2e6c8');
  }),
  'pb-stadium': sc('#1c2a38', '#2c3e4e', '#3a6a3a', '#183018', 0.7, (ctx, w, h, fy) => {
    gbox(ctx, 0, fy, w, h - fy, [[0, '#4a8a3a'], [1, '#2f5a26']]);
    for (let i = 0; i < 8; i++) box(ctx, i * w / 8, fy, w * 0.006, h - fy, 'rgba(255,255,255,0.4)');
    box(ctx, 0, h * 0.44, w, h * 0.06, '#22384a');
    const r = rng(88);
    for (let i = 0; i < 80; i++) disc(ctx, r() * w, h * (0.28 + r() * 0.2), w * 0.012, ['#d95a4a', '#4a7ad9', '#e2c05a', '#e8e8e8', '#5ac97a'][i % 5]);
    for (let i = 0; i < 6; i++) { box(ctx, w * (0.06 + i * 0.16), h * 0.12, w * 0.04, h * 0.03, '#30363c'); glow(ctx, w * (0.08 + i * 0.16), h * 0.14, w * 0.16, 'rgba(240,250,255,0.35)'); }
    for (let i = 0; i < 3; i++) box(ctx, w * (0.24 + i * 0.18), fy + h * 0.08, w * 0.05, h * 0.012, 'rgba(255,255,255,0.5)');
  }),
};

export function sceneIds() {
  return Object.keys(SCENES);
}

// Paints a procedural scene filling w x h; returns true when the id is a known scene.
export function paintScene(ctx, id, w, h) {
  const fn = SCENES[id];
  if (!fn) return false;
  ctx.save();
  try { fn(ctx, w, h); } finally { ctx.restore(); }
  return true;
}
