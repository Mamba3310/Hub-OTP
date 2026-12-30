// LiveFace swap engine: Delaunay mesh warp + LAB colour match + texture transfer.
// Pure math is exported for node tests; canvas helpers run in the browser.

// Face oval ring from the MediaPipe 468 mesh (used for the blend mask).
export const OVAL = [10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109];

export const DEFAULT_SWAP = { strength: 0.92, feather: 14, colorMatch: 0.85, texture: 0.4, smoothing: 0.55, expand: 1.035 };

export function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

export function dist2(a, b) { const dx = a.x - b.x, dy = a.y - b.y; return dx * dx + dy * dy; }

// ---------- geometry ----------
export function signedArea(a, b, c) { return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x); }

function circumcircleContains(a, b, c, p) {
  const ax = a.x - p.x, ay = a.y - p.y, bx = b.x - p.x, by = b.y - p.y, cx = c.x - p.x, cy = c.y - p.y;
  const al = ax * ax + ay * ay, bl = bx * bx + by * by, cl = cx * cx + cy * cy;
  const e1 = bx * cy - by * cx, e2 = ax * cy - ay * cx, e3 = ax * by - ay * bx;
  const det = al * e1 - bl * e2 + cl * e3;
  const scale = Math.abs(al * e1) + Math.abs(bl * e2) + Math.abs(cl * e3);
  if (!scale) return false;
  const d = det / scale; // scale-invariant: super-triangle coords are ~1e4 larger
  const orient = signedArea(a, b, c);
  // Treat near-cocircular as inside so the cavity stays watertight; slivers are dropped below.
  return orient > 0 ? d > -1e-7 : d < 1e-7;
}

// Bowyer-Watson Delaunay triangulation. Returns CCW index triples into points.
export function delaunay(points) {
  const n = points.length;
  if (n < 3) return [];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
  }
  // Super-triangle must be far enough that it never flips a real hull edge (30x was not).
  const d = Math.max(maxX - minX, maxY - minY, 1) * 1000;
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  const pts = points.slice();
  const s0 = pts.length; pts.push({ x: cx - d, y: cy - d });
  const s1 = pts.length; pts.push({ x: cx + d, y: cy - d });
  const s2 = pts.length; pts.push({ x: cx, y: cy + d });
  let tris = [[s0, s1, s2]];
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    const bad = [];
    for (const t of tris) if (circumcircleContains(pts[t[0]], pts[t[1]], pts[t[2]], p)) bad.push(t);
    const edges = new Map();
    for (const t of bad) {
      for (const [a, b] of [[t[0], t[1]], [t[1], t[2]], [t[2], t[0]]]) {
        const key = a < b ? a + ':' + b : b + ':' + a;
        const e = edges.get(key);
        if (e) e.count++; else edges.set(key, { a, b, count: 1 });
      }
    }
    const badSet = new Set(bad);
    tris = tris.filter((t) => !badSet.has(t));
    for (const e of edges.values()) {
      if (e.count !== 1) continue;
      if (Math.abs(signedArea(pts[e.a], pts[e.b], p)) < 1e-9) continue; // collinear sliver
      tris.push([e.a, e.b, i]);
    }
  }
  const out = [];
  for (const t of tris) {
    if (t.some((i) => i >= n)) continue;
    out.push(signedArea(pts[t[0]], pts[t[1]], pts[t[2]]) < 0 ? [t[0], t[2], t[1]] : t);
  }
  return out;
}

export function convexHull(points) {
  const pts = points.slice().sort((a, b) => a.x - b.x || a.y - b.y);
  if (pts.length < 3) return pts;
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  upper.pop(); lower.pop();
  return lower.concat(upper);
}

// Point in convex polygon (any winding), including boundary.
export function insideConvex(poly, x, y) {
  let pos = 0, neg = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[j], b = poly[i];
    const c = (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);
    if (c > 0) pos++; else if (c < 0) neg++;
    if (pos && neg) return false;
  }
  return true;
}

// Affine [a,b,c,d,e,f] mapping source triangle onto destination triangle.
export function affineFromTriangle(src, dst) {
  const [p0, p1, p2] = src, [q0, q1, q2] = dst;
  const dx1 = p1.x - p0.x, dy1 = p1.y - p0.y, dx2 = p2.x - p0.x, dy2 = p2.y - p0.y;
  const det = dx1 * dy2 - dy1 * dx2;
  if (Math.abs(det) < 1e-9) return null;
  const ex1 = q1.x - q0.x, ey1 = q1.y - q0.y, ex2 = q2.x - q0.x, ey2 = q2.y - q0.y;
  const a = (ex1 * dy2 - ex2 * dy1) / det;
  const c = (ex2 * dx1 - ex1 * dx2) / det;
  const b = (ey1 * dy2 - ey2 * dy1) / det;
  const d = (ey2 * dx1 - ey1 * dx2) / det;
  return [a, b, c, d, q0.x - a * p0.x - c * p0.y, q0.y - b * p0.x - d * p0.y];
}

export function expandTriangle(a, b, c, factor) {
  const gx = (a.x + b.x + c.x) / 3, gy = (a.y + b.y + c.y) / 3;
  return [a, b, c].map((p) => ({ x: gx + (p.x - gx) * factor, y: gy + (p.y - gy) * factor }));
}

// ---------- coordinates ----------
// Cover-fit transform mapping a video frame onto the stage canvas.
export function coverTransform(vw, vh, cw, ch) {
  const scale = Math.max(cw / vw, ch / vh);
  return { scale, dx: (cw - vw * scale) / 2, dy: (ch - vh * scale) / 2 };
}

// Normalized [0..1] landmark points -> canvas pixels (mirrored + cover-fitted).
export function mapLandmarks(norm, { vw, vh, cw, ch, mirror = false }) {
  const { scale, dx, dy } = coverTransform(vw, vh, cw, ch);
  return norm.map((p) => {
    const x = mirror ? 1 - p.x : p.x;
    return { x: dx + x * vw * scale, y: dy + p.y * vh * scale };
  });
}

// Adaptively smoothed landmark track: low motion = heavy smoothing, fast motion = follows.
export function smoothPoints(prev, next, base = 0.55) {
  if (!prev || prev.length !== next.length) return next.map((p) => ({ x: p.x, y: p.y }));
  const out = new Array(next.length);
  for (let i = 0; i < next.length; i++) {
    const a = prev[i], b = next[i];
    const speed = Math.hypot(b.x - a.x, b.y - a.y);
    // 0 movement -> keep base smoothing; >24px/frame -> almost direct follow
    const k = clamp(1 - base * (1 - clamp(speed / 24, 0, 1)), 0.08, 1);
    out[i] = { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
  }
  return out;
}

// ---------- face lock ----------
// Auto = neutral landmark lock (the swap follows your mesh 1:1).
// Edit = hand-tuned fit around the face centre: size, height, move, tilt and mirror.
export const LOCK_DEFAULTS = { mode: 'auto', dx: 0, dy: 0, scale: 1, stretch: 1, rot: 0, flip: false };
export const LOCK_LIMITS = { move: 0.5, scaleMin: 0.6, scaleMax: 1.6, stretchMin: 0.7, stretchMax: 1.4, rot: 25 };

export function normalizeLock(input) {
  const out = { ...LOCK_DEFAULTS };
  if (!input || typeof input !== 'object') return out;
  out.mode = input.mode === 'edit' ? 'edit' : 'auto';
  const num = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  out.dx = clamp(num(input.dx, 0), -LOCK_LIMITS.move, LOCK_LIMITS.move);
  out.dy = clamp(num(input.dy, 0), -LOCK_LIMITS.move, LOCK_LIMITS.move);
  out.scale = clamp(num(input.scale, 1), LOCK_LIMITS.scaleMin, LOCK_LIMITS.scaleMax);
  out.stretch = clamp(num(input.stretch, 1), LOCK_LIMITS.stretchMin, LOCK_LIMITS.stretchMax);
  out.rot = clamp(num(input.rot, 0), -LOCK_LIMITS.rot, LOCK_LIMITS.rot);
  out.flip = input.flip === true || input.flip === 1 || input.flip === 'true';
  return out;
}

// Face frame from the 468 mesh: ring centroid + cheek-to-cheek width (points 234 <-> 454).
export function faceFrame(pts) {
  let cx = 0, cy = 0, n = 0;
  for (const i of OVAL) {
    const p = pts[i];
    if (!p) continue;
    cx += p.x; cy += p.y; n++;
  }
  if (!n) return { cx: 0, cy: 0, width: 1 };
  cx /= n; cy /= n;
  const a = pts[234], b = pts[454];
  let width = a && b ? Math.hypot(b.x - a.x, b.y - a.y) : 0;
  if (!(width > 0.5)) {
    let minX = Infinity, maxX = -Infinity;
    for (const i of OVAL) { const p = pts[i]; if (p) { if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x; } }
    width = Math.max(1, maxX - minX);
  }
  return { cx, cy, width };
}

function lockIsNeutral(l) {
  return l.dx === 0 && l.dy === 0 && l.scale === 1 && l.stretch === 1 && l.rot === 0 && !l.flip;
}

// Apply the lock to destination landmarks: mirror + scale (X by scale, Y by scale*stretch),
// rotate about the face centre, then move by dx/dy face widths.
export function applyFaceLock(pts, lock) {
  const l = normalizeLock(lock);
  if (!pts || l.mode !== 'edit') return pts;
  if (lockIsNeutral(l)) return pts;
  const { cx, cy, width } = faceFrame(pts);
  const rad = (l.rot * Math.PI) / 180;
  const cos = Math.cos(rad), sin = Math.sin(rad);
  const tx = l.dx * width, ty = l.dy * width;
  const sx = l.flip ? -l.scale : l.scale;
  const sy = l.scale * l.stretch;
  return pts.map((p) => {
    const x = (p.x - cx) * sx, y = (p.y - cy) * sy;
    return { x: cx + x * cos - y * sin + tx, y: cy + x * sin + y * cos + ty };
  });
}

// On-stage fit outline for Edit mode: centre, width/height and tilt in the same units as pts.
export function faceLockGuide(pts, lock) {
  const l = normalizeLock(lock);
  const { cx, cy, width } = faceFrame(pts || []);
  let minY = Infinity, maxY = -Infinity;
  for (const i of OVAL) {
    const p = pts && pts[i];
    if (p) { if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y; }
  }
  const baseH = Number.isFinite(minY) ? Math.max(1, maxY - minY) : width * 1.25;
  const active = l.mode === 'edit';
  const s = active ? l.scale : 1;
  return {
    cx: cx + (active ? l.dx * width : 0),
    cy: cy + (active ? l.dy * width : 0),
    w: width * s,
    h: baseH * s * (active ? l.stretch : 1),
    rot: active ? l.rot : 0,
  };
}

export function isLockCustomized(lock) {
  const l = normalizeLock(lock);
  return l.mode === 'edit' && !lockIsNeutral(l);
}

// ---------- LAB colour ----------
// 8-bit sRGB -> linear table and a cube-root table: per-pixel colour matching stays fast enough for 30 fps.
const SRGB_TO_LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_TO_LIN[i] = c > 0.04045 ? Math.pow((c + 0.055) / 1.055, 2.4) : c / 12.92;
}
const CBRT_LUT_N = 2048, CBRT_LUT_MAX = 1.25;
const CBRT_LUT = new Float32Array(CBRT_LUT_N + 1);
for (let i = 0; i <= CBRT_LUT_N; i++) {
  const t = (i / CBRT_LUT_N) * CBRT_LUT_MAX;
  CBRT_LUT[i] = t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
}
function labF(t) {
  if (t <= 0) return CBRT_LUT[0];
  if (t >= CBRT_LUT_MAX) return CBRT_LUT[CBRT_LUT_N];
  return CBRT_LUT[Math.round((t / CBRT_LUT_MAX) * CBRT_LUT_N)];
}
export function rgbToLab(r, g, b) {
  const R = SRGB_TO_LIN[r | 0], G = SRGB_TO_LIN[g | 0], B = SRGB_TO_LIN[b | 0];
  const x = labF((R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047);
  const y = labF(R * 0.2126 + G * 0.7152 + B * 0.0722);
  const z = labF((R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

// 12-bit linear -> 8-bit sRGB table: avoids a Math.pow per channel per pixel.
const LIN_LUT_N = 4096;
const LIN_TO_SRGB = new Uint8ClampedArray(LIN_LUT_N + 1);
for (let i = 0; i <= LIN_LUT_N; i++) {
  const c = i / LIN_LUT_N;
  LIN_TO_SRGB[i] = (c > 0.0031308 ? 1.055 * Math.pow(c, 1 / 2.4) - 0.055 : 12.92 * c) * 255;
}
export function labToRgb(L, a, b) {
  const fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
  const inv = (t) => (t * t * t > 0.008856 ? t * t * t : (t - 16 / 116) / 7.787);
  const x = inv(fx) * 0.95047, y = inv(fy), z = inv(fz) * 1.08883;
  const R = x * 3.2406 - y * 1.5372 - z * 0.4986;
  const G = -x * 0.9689 + y * 1.8758 + z * 0.0415;
  const B = x * 0.0557 - y * 0.204 + z * 1.057;
  const g = (c) => LIN_TO_SRGB[Math.round(clamp(c, 0, 1) * LIN_LUT_N)];
  return [g(R), g(G), g(B)];
}

// Bounding box of a polygon clipped to a canvas.
export function polyBBox(poly, w, h) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of poly) { if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x; if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y; }
  return {
    x0: clamp(Math.floor(minX), 0, w - 1), x1: clamp(Math.ceil(maxX), 0, w),
    y0: clamp(Math.floor(minY), 0, h - 1), y1: clamp(Math.ceil(maxY), 0, h),
  };
}

// A view is { data, w, h, ox, oy }: RGBA pixels of a sub-rectangle at canvas offset (ox, oy).

// Horizontal scanline spans (minX..maxX) of a convex polygon per integer row inside a rect.
export function rowSpans(poly, x0, y0, x1, y1) {
  const spans = [];
  let minY = Infinity, maxY = -Infinity;
  for (const p of poly) { if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y; }
  const ya = Math.max(y0, Math.floor(minY)), yb = Math.min(y1 - 1, Math.ceil(maxY));
  for (let y = ya; y <= yb; y++) {
    const cy = y + 0.5;
    let lo = Infinity, hi = -Infinity;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[j], b = poly[i];
      if ((a.y <= cy && b.y > cy) || (b.y <= cy && a.y > cy)) {
        const x = a.x + ((cy - a.y) * (b.x - a.x)) / (b.y - a.y);
        if (x < lo) lo = x;
        if (x > hi) hi = x;
      }
    }
    if (lo > hi) continue;
    const a = Math.max(x0, Math.round(lo)), b = Math.min(x1, Math.round(hi));
    if (b > a) spans.push({ y, a, b });
  }
  return spans;
}

export function regionStats(view, poly, step = 2) {
  const { data, w, h, ox = 0, oy = 0 } = view;
  let n = 0, sL = 0, sA = 0, sB = 0, qL = 0, qA = 0, qB = 0;
  for (const span of rowSpans(poly, ox, oy, ox + w, oy + h)) {
    if ((span.y - oy) % step) continue;
    for (let x = span.a + ((span.a - ox) % step); x < span.b; x += step) {
      const i = ((span.y - oy) * w + (x - ox)) * 4;
      if (data[i + 3] < 8) continue;
      const [L, a, b] = rgbToLab(data[i], data[i + 1], data[i + 2]);
      n++; sL += L; sA += a; sB += b; qL += L * L; qA += a * a; qB += b * b;
    }
  }
  if (!n) return null;
  const mk = (s, q) => { const m = s / n; return { mean: m, std: Math.sqrt(Math.max(0, q / n - m * m)) || 1 }; };
  return { L: mk(sL, qL), a: mk(sA, qA), b: mk(sB, qB), count: n };
}

export function makeColorMap(srcStats, dstStats, strength = 1) {
  if (!srcStats || !dstStats) return null;
  const ch = {};
  const ratio = (s, d) => clamp(s.std > 0.01 ? d.std / s.std : 1, 0.55, 1.7);
  for (const k of ['L', 'a', 'b']) {
    ch[k] = { rs: 1 + (ratio(srcStats[k], dstStats[k]) - 1) * strength, srcMean: srcStats[k].mean, dstMean: dstStats[k].mean };
  }
  return ch;
}

// Blend a warped layer over the live face: LAB stats match + live high-frequency detail.
// layer and base are views over the same pixel rectangle; poly is the destination hull.
export function composeLayer(layerView, baseView, poly, map, opts = {}) {
  const { texture = 0.4, colorMatch = 0.85 } = opts;
  const { data: layer, w, h, ox = 0, oy = 0 } = layerView;
  const { data: base } = baseView;
  const bw = w, bh = h;
  if (bw <= 0 || bh <= 0) return 0;
  const kL = map ? 1 + (map.L.rs - 1) * colorMatch : 1;
  const ka = map ? 1 + (map.a.rs - 1) * colorMatch : 1;
  const kb = map ? 1 + (map.b.rs - 1) * colorMatch : 1;
  const spans = rowSpans(poly, ox, oy, ox + bw, oy + bh);
  const mL = map ? map.L : null, mA = map ? map.a : null, mB = map ? map.b : null;
  const sL = mL ? mL.srcMean : 0, sA = mA ? mA.srcMean : 0, sB = mB ? mB.srcMean : 0;
  const dL = mL ? mL.dstMean : 0, dA = mA ? mA.dstMean : 0, dB = mB ? mB.dstMean : 0;
  const lut = LIN_TO_SRGB, lutN = LIN_LUT_N, cbrt = CBRT_LUT, cN = CBRT_LUT_N, cMax = CBRT_LUT_MAX, s2l = SRGB_TO_LIN;
  let touched = 0;
  for (const span of spans) {
    const ly = span.y - oy;
    for (let x = span.a; x < span.b; x++) {
      const lx = x - ox;
      const i = (ly * bw + lx) * 4;
      if (layer[i + 3] < 4) continue;
      // rgb -> lab (inlined, allocation-free)
      const R = s2l[layer[i]], G = s2l[layer[i + 1]], B = s2l[layer[i + 2]];
      let tx = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047;
      let ty = R * 0.2126 + G * 0.7152 + B * 0.0722;
      let tz = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
      const fx = tx <= 0 ? cbrt[0] : tx >= cMax ? cbrt[cN] : cbrt[Math.round((tx / cMax) * cN)];
      const fy = ty <= 0 ? cbrt[0] : ty >= cMax ? cbrt[cN] : cbrt[Math.round((ty / cMax) * cN)];
      const fz = tz <= 0 ? cbrt[0] : tz >= cMax ? cbrt[cN] : cbrt[Math.round((tz / cMax) * cN)];
      let L = 116 * fy - 16, a = 500 * (fx - fy), b = 200 * (fy - fz);
      if (map) {
        L = dL + (L - sL) * kL;
        a = dA + (a - sA) * ka;
        b = dB + (b - sB) * kb;
      }
      if (texture > 0) {
        // cheap high-pass of the live frame: pixel luma minus its 4-neighbour average
        const xa = lx > 1 ? lx - 2 : 0, xb = lx + 2 < bw ? lx + 2 : bw - 1;
        const ya = ly > 1 ? ly - 2 : 0, yb = ly + 2 < bh ? ly + 2 : bh - 1;
        const ia = (ly * bw + lx) * 4, ib = (ly * bw + xa) * 4, ic = (ly * bw + xb) * 4, id = (ya * bw + lx) * 4, ie = (yb * bw + lx) * 4;
        const lc = 0.2126 * base[ia] + 0.7152 * base[ia + 1] + 0.0722 * base[ia + 2];
        const avg = 0.25 * (
          (0.2126 * base[ib] + 0.7152 * base[ib + 1] + 0.0722 * base[ib + 2]) +
          (0.2126 * base[ic] + 0.7152 * base[ic + 1] + 0.0722 * base[ic + 2]) +
          (0.2126 * base[id] + 0.7152 * base[id + 1] + 0.0722 * base[id + 2]) +
          (0.2126 * base[ie] + 0.7152 * base[ie + 1] + 0.0722 * base[ie + 2]));
        L += (lc - avg) * texture;
      }
      // lab -> rgb (inlined)
      if (L < 0) L = 0; else if (L > 100) L = 100;
      const fy2 = (L + 16) / 116, fx2 = fy2 + a / 500, fz2 = fy2 - b / 200;
      const ix = fx2 * fx2 * fx2 > 0.008856 ? fx2 * fx2 * fx2 : (fx2 - 16 / 116) / 7.787;
      const iy = fy2 * fy2 * fy2 > 0.008856 ? fy2 * fy2 * fy2 : (fy2 - 16 / 116) / 7.787;
      const iz = fz2 * fz2 * fz2 > 0.008856 ? fz2 * fz2 * fz2 : (fz2 - 16 / 116) / 7.787;
      const X = ix * 0.95047, Y = iy, Z = iz * 1.08883;
      const rl = X * 3.2406 - Y * 1.5372 - Z * 0.4986;
      const gl = -X * 0.9689 + Y * 1.8758 + Z * 0.0415;
      const bl2 = X * 0.0557 - Y * 0.204 + Z * 1.057;
      layer[i] = lut[rl <= 0 ? 0 : rl >= 1 ? lutN : (rl * lutN) | 0];
      layer[i + 1] = lut[gl <= 0 ? 0 : gl >= 1 ? lutN : (gl * lutN) | 0];
      layer[i + 2] = lut[bl2 <= 0 ? 0 : bl2 >= 1 ? lutN : (bl2 * lutN) | 0];
      touched++;
    }
  }
  return touched;
}

// ---------- canvas helpers ----------
export function trianglesFor(srcPts, tris) {
  // Precompute per-triangle source point sets for the render loop.
  return tris.map(([i, j, k]) => [srcPts[i], srcPts[j], srcPts[k]]);
}

// Draw the source face warped onto destination landmarks (seam-safe clipped triangles).
export function warpFace(ctx, srcImg, srcTris, dstPts, expand = 1.035) {
  ctx.save();
  for (const tri of srcTris) {
    const d0 = dstPts[tri.i0], d1 = dstPts[tri.i1], d2 = dstPts[tri.i2];
    const ex = expandTriangle(d0, d1, d2, expand);
    const aff = affineFromTriangle(tri.src, ex); // source coords -> expanded destination triangle
    if (!aff) continue;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(ex[0].x, ex[0].y); ctx.lineTo(ex[1].x, ex[1].y); ctx.lineTo(ex[2].x, ex[2].y);
    ctx.closePath(); ctx.clip();
    ctx.transform(aff[0], aff[1], aff[2], aff[3], aff[4], aff[5]);
    ctx.drawImage(srcImg, 0, 0);
    ctx.restore();
  }
  ctx.restore();
}

export function indexTriangles(tris, srcPts) {
  return tris.map(([i0, i1, i2]) => ({ i0, i1, i2, src: [srcPts[i0], srcPts[i1], srcPts[i2]] }));
}

// Draw a feathered white mask of the hull polygon into a mask canvas.
export function paintMask(maskCtx, hull, w, h, feather = 14) {
  maskCtx.save();
  maskCtx.clearRect(0, 0, w, h);
  maskCtx.fillStyle = '#fff';
  if ('filter' in maskCtx) maskCtx.filter = 'blur(' + Math.max(0.1, feather) + 'px)';
  maskCtx.beginPath();
  hull.forEach((p, i) => (i ? maskCtx.lineTo(p.x, p.y) : maskCtx.moveTo(p.x, p.y)));
  maskCtx.closePath();
  maskCtx.fill();
  if ('filter' in maskCtx) maskCtx.filter = 'none';
  maskCtx.restore();
}
