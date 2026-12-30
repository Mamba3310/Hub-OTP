import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OVAL, DEFAULT_SWAP, clamp, signedArea, delaunay, convexHull, insideConvex, affineFromTriangle,
  expandTriangle, coverTransform, mapLandmarks, smoothPoints, rgbToLab, labToRgb, polyBBox,
  regionStats, makeColorMap, composeLayer, indexTriangles, paintMask, rowSpans,
  LOCK_DEFAULTS, LOCK_LIMITS, normalizeLock, faceFrame, applyFaceLock, faceLockGuide, isLockCustomized,
} from '../public/faceswap.js';

function rng(seed = 1) {
  let s = seed;
  return () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
}

function polyArea(p) {
  let a = 0;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) a += p[j].x * p[i].y - p[i].x * p[j].y;
  return Math.abs(a) / 2;
}

// Solid-colour RGBA view helper for pixel-level tests.
function solidView(w, h, rgba, ox = 0, oy = 0) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { data[i * 4] = rgba[0]; data[i * 4 + 1] = rgba[1]; data[i * 4 + 2] = rgba[2]; data[i * 4 + 3] = rgba[3] ?? 255; }
  return { data, w, h, ox, oy };
}

test('delaunay triangulates a random 478-point cloud with the Euler count and full area', () => {
  const rnd = rng(7);
  const pts = [];
  for (let i = 0; i < 478; i++) pts.push({ x: rnd() * 500, y: rnd() * 400 });
  const tris = delaunay(pts);
  const hull = convexHull(pts);
  assert.equal(tris.length, 2 * pts.length - 2 - hull.length);
  let area = 0;
  for (const [a, b, c] of tris) {
    assert.ok(signedArea(pts[a], pts[b], pts[c]) > 0, 'every triangle is CCW');
    area += signedArea(pts[a], pts[b], pts[c]) / 2;
  }
  assert.ok(Math.abs(polyArea(hull) - area) < 0.01, 'triangles cover the convex hull without gaps');
});

test('delaunay keeps hull edges on a near-grid point set', () => {
  const pts = [];
  for (let i = 0; i < 20; i++) for (let j = 0; j < 20; j++) pts.push({ x: i * 10 + (j % 2) * 0.01, y: j * 10 });
  const tris = delaunay(pts);
  const hull = convexHull(pts);
  let area = 0;
  for (const [a, b, c] of tris) area += Math.abs(signedArea(pts[a], pts[b], pts[c])) / 2;
  assert.ok(Math.abs(polyArea(hull) - area) < 0.5);
  assert.ok(tris.length >= 700);
});

test('convexHull + insideConvex reject points outside a quad', () => {
  const pts = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }, { x: 5, y: 5 }];
  const hull = convexHull(pts);
  assert.equal(hull.length, 4);
  assert.equal(insideConvex(hull, 5, 5), true);
  assert.equal(insideConvex(hull, 15, 5), false);
  assert.equal(insideConvex(hull, 5, -1), false);
});

test('affineFromTriangle maps all three source corners onto destination corners', () => {
  const src = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 0, y: 100 }];
  const dst = [{ x: 10, y: 20 }, { x: 110, y: 30 }, { x: 20, y: 130 }];
  const [a, b, c, d, e, f] = affineFromTriangle(src, dst);
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(a * src[i].x + c * src[i].y + e - dst[i].x) < 1e-9);
    assert.ok(Math.abs(b * src[i].x + d * src[i].y + f - dst[i].y) < 1e-9);
  }
  assert.equal(affineFromTriangle([{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 2 }], dst), null);
});

test('expandTriangle grows around the centroid and keeps the shape', () => {
  const t = expandTriangle({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 10 }, 1.1);
  assert.equal(t.length, 3);
  assert.ok(signedArea(t[0], t[1], t[2]) > signedArea({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 10 }));
  assert.ok(Math.abs((t[0].x + t[1].x + t[2].x) / 3 - 10 / 3) < 1e-9, 'centroid stays put');
});

test('coverTransform and mapLandmarks agree for mirrored 16:9 fit', () => {
  assert.deepEqual(coverTransform(1280, 720, 1280, 720), { scale: 1, dx: 0, dy: 0 });
  const c = coverTransform(640, 480, 1280, 720);
  assert.equal(c.scale, 2);
  assert.equal(c.dx, 0);
  assert.equal(c.dy, -120);
  const mapped = mapLandmarks([{ x: 0.25, y: 0.5 }], { vw: 640, vh: 480, cw: 1280, ch: 720, mirror: true });
  assert.deepEqual(mapped, [{ x: 960, y: 360 }]);
  const direct = mapLandmarks([{ x: 0.25, y: 0.5 }], { vw: 640, vh: 480, cw: 1280, ch: 720, mirror: false });
  assert.deepEqual(direct, [{ x: 320, y: 360 }]);
});

test('smoothPoints damps small jitter harder than fast motion', () => {
  const prev = [{ x: 0, y: 0 }, { x: 100, y: 100 }];
  const slow = smoothPoints(prev, [{ x: 0, y: 1 }, { x: 100, y: 100 }], 0.6);
  const fast = smoothPoints(prev, [{ x: 0, y: 40 }, { x: 100, y: 100 }], 0.6);
  assert.ok(slow[0].y < 0.5, 'small motion mostly ignored');
  assert.ok(fast[0].y > slow[0].y * 8, 'large motion follows much faster');
  assert.ok(Math.abs(fast[0].y - 40) < 12, 'large motion stays close to target');
  assert.deepEqual(smoothPoints(null, prev, 0.6), prev);
});

test('LAB round-trips skin tones within rounding error', () => {
  for (const rgb of [[200, 150, 120], [240, 200, 180], [60, 40, 35], [128, 128, 128]]) {
    const back = labToRgb(...rgbToLab(...rgb)).map(Math.round);
    for (let i = 0; i < 3; i++) assert.ok(Math.abs(back[i] - rgb[i]) <= 2, rgb + ' -> ' + back);
  }
});

test('regionStats + makeColorMap move a dark layer towards bright base statistics', () => {
  const hull = [{ x: 2, y: 2 }, { x: 30, y: 2 }, { x: 30, y: 30 }, { x: 2, y: 30 }];
  const dark = solidView(32, 32, [90, 70, 60]);
  const bright = solidView(32, 32, [210, 180, 160]);
  const sStats = regionStats(dark, hull, 1);
  const dStats = regionStats(bright, hull, 1);
  assert.ok(sStats && dStats && sStats.count > 0);
  const layer = solidView(32, 32, [90, 70, 60]);
  const base = solidView(32, 32, [210, 180, 160]);
  const map = makeColorMap(sStats, dStats, 1);
  composeLayer(layer, base, hull, map, { colorMatch: 1, texture: 0 });
  const i = (10 * 32 + 10) * 4;
  const px = [layer.data[i], layer.data[i + 1], layer.data[i + 2]];
  assert.ok(Math.abs(px[0] - 210) < 6 && Math.abs(px[1] - 180) < 6 && Math.abs(px[2] - 160) < 6, 'matched to base tone: ' + px);
});

test('composeLayer only touches pixels inside the hull and skips transparent layer pixels', () => {
  const hull = [{ x: 4, y: 4 }, { x: 20, y: 4 }, { x: 20, y: 20 }, { x: 4, y: 20 }];
  const layer = solidView(24, 24, [100, 100, 100]);
  const base = solidView(24, 24, [200, 200, 200]);
  // make the corner at (5,5) transparent so it must be skipped
  layer.data[(5 * 24 + 5) * 4 + 3] = 0;
  const map = makeColorMap(regionStats(solidView(24, 24, [100, 100, 100]), hull, 1), regionStats(base, hull, 1), 1);
  const touched = composeLayer(layer, base, hull, map, { colorMatch: 1, texture: 0 });
  assert.ok(touched > 0 && touched < 17 * 17);
  assert.equal(layer.data[(5 * 24 + 5) * 4], 100, 'transparent pixel untouched');
  assert.equal(layer.data[(2 * 24 + 2) * 4], 100, 'outside hull untouched');
});

test('composeLayer texture adds live high-frequency L detail to a flat swapped patch', () => {
  const hull = [{ x: 2, y: 2 }, { x: 22, y: 2 }, { x: 22, y: 22 }, { x: 2, y: 22 }];
  const layer = solidView(24, 24, [128, 128, 128]);
  const base = solidView(24, 24, [128, 128, 128]);
  // one bright speck in the base frame should lift the same layer pixel when texture > 0
  base.data[(10 * 24 + 10) * 4] = base.data[(10 * 24 + 10) * 4 + 1] = base.data[(10 * 24 + 10) * 4 + 2] = 255;
  const map = makeColorMap(regionStats(layer, hull, 1), regionStats(solidView(24, 24, [128, 128, 128]), hull, 1), 1);
  composeLayer(layer, base, hull, map, { colorMatch: 0, texture: 0.8 });
  const flat = solidView(24, 24, [128, 128, 128]);
  composeLayer(flat, solidView(24, 24, [128, 128, 128]), hull, makeColorMap(regionStats(layer, hull, 1), regionStats(base, hull, 1), 1), { colorMatch: 0, texture: 0 });
  assert.ok(layer.data[(10 * 24 + 10) * 4] > flat.data[(10 * 24 + 10) * 4], 'speck detail transferred');
});

test('polyBBox clips a hull to canvas bounds', () => {
  const bb = polyBBox([{ x: -5, y: 10 }, { x: 40, y: 200 }, { x: 10, y: 30 }], 64, 64);
  assert.deepEqual(bb, { x0: 0, x1: 40, y0: 10, y1: 64 });
});

test('indexTriangles keeps source-point references per triangle', () => {
  const pts = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }, { x: 1, y: 1 }];
  const indexed = indexTriangles([[0, 1, 2]], pts);
  assert.equal(indexed[0].i0, 0);
  assert.equal(indexed[0].src[2], pts[2]);
});

test('paintMask draws a white feathered polygon into the mask context', () => {
  const calls = [];
  const fakeCtx = {
    save() {}, restore() {}, clearRect() { calls.push('clear'); }, beginPath() { calls.push('begin'); },
    moveTo() { calls.push('move'); }, lineTo() { calls.push('line'); }, closePath() { calls.push('close'); },
    fill() { calls.push('fill'); }, filter: 'none', fillStyle: '',
  };
  paintMask(fakeCtx, [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }], 100, 100, 9);
  assert.ok(calls.includes('clear') && calls.includes('fill') && calls.filter((c) => c === 'line').length === 2);
  assert.equal(fakeCtx.filter, 'none');
});

test('rowSpans fills a convex polygon row by row and clips to the rect', () => {
  const poly = [{ x: 10, y: 10 }, { x: 30, y: 10 }, { x: 30, y: 30 }, { x: 10, y: 30 }];
  const spans = rowSpans(poly, 0, 0, 64, 64);
  assert.equal(spans.length, 20);
  assert.deepEqual(spans[0], { y: 10, a: 10, b: 30 });
  assert.ok(spans.every((s) => s.b === 30 && s.a === 10));
  assert.equal(rowSpans(poly, 0, 0, 15, 15).length, 5, 'clipped to x<15, y<15');
  assert.deepEqual(rowSpans([{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 5, y: 5 }], 50, 50, 60, 60), []);
});

test('OVAL landmark ring and defaults are valid', () => {
  assert.equal(OVAL.length, 36);
  assert.ok(Math.max(...OVAL) < 468);
  assert.equal(new Set(OVAL).size, OVAL.length);
  assert.ok(DEFAULT_SWAP.strength > 0.5 && DEFAULT_SWAP.feather > 0);
  assert.equal(clamp(5, 0, 1), 1);
});


// 478-point face: OVAL ring is a regular 36-gon around (200,200), radius 50; 454 sits at 0deg, 234 at 180deg.
function ringPoints() {
  const pts = Array.from({ length: 478 }, () => ({ x: 200, y: 200 }));
  const angles = [];
  for (let k = 1; k < OVAL.length; k++) if (k !== OVAL.length / 2) angles.push((k / OVAL.length) * Math.PI * 2);
  let ai = 0;
  for (const idx of OVAL) {
    const a = idx === 454 ? 0 : idx === 234 ? Math.PI : angles[ai++];
    pts[idx] = { x: 200 + Math.cos(a) * 50, y: 200 + Math.sin(a) * 50 };
  }
  return pts;
}
const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

test('normalizeLock defaults, mode pick and clamps', () => {
  assert.deepEqual(normalizeLock(null), LOCK_DEFAULTS);
  assert.deepEqual(normalizeLock(undefined), { mode: 'auto', dx: 0, dy: 0, scale: 1, stretch: 1, rot: 0, flip: false });
  assert.equal(normalizeLock({ mode: 'edit' }).mode, 'edit');
  assert.equal(normalizeLock({ mode: 'weird' }).mode, 'auto');
  assert.equal(normalizeLock({ dx: 5, dy: -5 }).dx, LOCK_LIMITS.move);
  assert.equal(normalizeLock({ dx: 5, dy: -5 }).dy, -LOCK_LIMITS.move);
  assert.equal(normalizeLock({ scale: 99 }).scale, LOCK_LIMITS.scaleMax);
  assert.equal(normalizeLock({ scale: 0.01 }).scale, LOCK_LIMITS.scaleMin);
  assert.equal(normalizeLock({ stretch: 99 }).stretch, LOCK_LIMITS.stretchMax);
  assert.equal(normalizeLock({ stretch: 0.01 }).stretch, LOCK_LIMITS.stretchMin);
  assert.equal(normalizeLock({ flip: true }).flip, true);
  assert.equal(normalizeLock({ flip: 'yes' }).flip, false, 'only explicit truthy flags flip');
  assert.equal(normalizeLock({ rot: 180 }).rot, LOCK_LIMITS.rot);
  assert.equal(normalizeLock({ rot: -180 }).rot, -LOCK_LIMITS.rot);
  assert.equal(normalizeLock({ scale: 'big', dx: NaN, rot: Infinity }).scale, 1);
  assert.equal(normalizeLock({ dx: NaN }).dx, 0);
  assert.equal(normalizeLock({ rot: Infinity }).rot, 0);
  assert.equal(normalizeLock({ stretch: NaN }).stretch, 1);
});

test('faceFrame measures ring centroid and cheek width, with a bbox fallback', () => {
  const pts = ringPoints();
  const f = faceFrame(pts);
  assert.ok(near(f.cx, 200, 1e-6));
  assert.ok(near(f.cy, 200, 1e-6));
  assert.ok(near(f.width, 100, 1e-6));
  const noCheeks = pts.slice();
  noCheeks[234] = { x: 200, y: 200 }; noCheeks[454] = { x: 200, y: 200 };
  assert.ok(near(faceFrame(noCheeks).width, 100 * Math.cos(Math.PI / 18), 1e-6), 'falls back to the ring bbox width');
  const empty = faceFrame([]);
  assert.deepEqual(empty, { cx: 0, cy: 0, width: 1 });
});

test('auto lock leaves the swap untouched; neutral edit is identity and does not mutate input', () => {
  const pts = ringPoints();
  assert.equal(applyFaceLock(pts, LOCK_DEFAULTS), pts);
  assert.equal(applyFaceLock(pts, { mode: 'auto', dx: 0.2, dy: 0.2, scale: 1.2, rot: 10 }), pts, 'auto ignores saved edit offsets');
  assert.equal(applyFaceLock(pts, { mode: 'edit' }), pts, 'zero edit is a no-op');
  assert.equal(applyFaceLock(null, { mode: 'edit', dx: 0.1 }), null);
  const out = applyFaceLock(pts, { mode: 'edit', dx: 0.1, dy: -0.05, scale: 1.5, rot: 12 });
  assert.equal(pts[454].x, 250, 'input untouched');
  assert.equal(out.length, pts.length);
});

test('edit lock moves by face widths, scales and tilts about the face centre', () => {
  const pts = ringPoints();
  const moved = applyFaceLock(pts, { mode: 'edit', dx: 0.1, dy: -0.05 });
  assert.ok(near(moved[454].x, 260) && near(moved[454].y, 195));
  assert.ok(near(moved[10].x, pts[10].x + 10) && near(moved[10].y, pts[10].y - 5), 'every point moves together');
  const scaled = applyFaceLock(pts, { mode: 'edit', scale: 1.4 });
  assert.ok(near(scaled[454].x, 270) && near(scaled[454].y, 200));
  assert.ok(near(scaled[234].x, 130));
  const f = faceFrame(scaled);
  assert.ok(near(f.cx, 200) && near(f.cy, 200) && near(f.width, 140));
  const tilted = applyFaceLock(pts, { mode: 'edit', rot: 25 });
  // 454 starts 50px right of centre; +25deg swings it down-right around the face centre.
  const rad = (25 * Math.PI) / 180;
  assert.ok(near(tilted[454].x, 200 + 50 * Math.cos(rad), 1e-6) && near(tilted[454].y, 200 + 50 * Math.sin(rad), 1e-6));
  assert.deepEqual(applyFaceLock(pts, { mode: 'edit', rot: 90 }), tilted, 'tilt clamps at 25deg');
  const combo = applyFaceLock(pts, { mode: 'edit', dx: 0.1, scale: 1.4, rot: 0 });
  assert.ok(near(combo[454].x, 280) && near(combo[454].y, 200));
});

test('stretch scales height only, flip mirrors X about the face centre before scale and tilt', () => {
  const pts = ringPoints();
  const top = pts[OVAL[9]]; // ring point at 90deg: x=200, y=250
  const stretched = applyFaceLock(pts, { mode: 'edit', stretch: 1.3 });
  assert.ok(near(stretched[454].x, 250) && near(stretched[454].y, 200), 'width stays put');
  assert.ok(near(stretched[OVAL[9]].x, 200) && near(stretched[OVAL[9]].y, 200 + 50 * 1.3), 'height grows from centre');
  assert.ok(top);
  const flipped = applyFaceLock(pts, { mode: 'edit', flip: true });
  assert.ok(near(flipped[454].x, 150) && near(flipped[454].y, 200), '454 mirrors to the left');
  assert.ok(near(flipped[234].x, 250) && near(flipped[234].y, 200));
  const combo = applyFaceLock(pts, { mode: 'edit', flip: true, scale: 1.2, dx: 0.1, dy: -0.05 });
  // 454: (50,0) -> flip (-50,0) -> scale (-60,0) -> move (+10,-5) => (150,195)
  assert.ok(near(combo[454].x, 150) && near(combo[454].y, 195));
  const turned = applyFaceLock(pts, { mode: 'edit', flip: true, rot: 25 });
  const r25 = (25 * Math.PI) / 180;
  assert.ok(near(turned[454].x, 200 - 50 * Math.cos(r25), 1e-6) && near(turned[454].y, 200 - 50 * Math.sin(r25), 1e-6), 'flip happens before rotation');
  const both = applyFaceLock(pts, { mode: 'edit', scale: 1.2, stretch: 1.3, flip: true });
  assert.ok(near(both[454].x, 140) && near(both[OVAL[9]].y, 200 + 50 * 1.2 * 1.3));
});

test('face lock guide reports locked centre, size, height and tilt; auto stays neutral', () => {
  const pts = ringPoints();
  const auto = faceLockGuide(pts, { mode: 'auto', dx: 0.2, scale: 1.4, rot: 10 });
  assert.ok(near(auto.cx, 200) && near(auto.cy, 200) && near(auto.w, 100) && near(auto.h, 100) && near(auto.rot, 0));
  const edit = faceLockGuide(pts, { mode: 'edit', dx: 0.1, dy: -0.2, scale: 1.5, stretch: 1.2, rot: 10 });
  assert.ok(near(edit.cx, 210) && near(edit.cy, 180));
  assert.ok(near(edit.w, 150) && near(edit.h, 180) && near(edit.rot, 10));
  const empty = faceLockGuide(null, { mode: 'edit', scale: 2 });
  assert.ok(Number.isFinite(empty.w) && Number.isFinite(empty.h) && Number.isFinite(empty.cx));
});

test('isLockCustomized flags only an active edit fit', () => {
  assert.equal(isLockCustomized(undefined), false);
  assert.equal(isLockCustomized(LOCK_DEFAULTS), false);
  assert.equal(isLockCustomized({ mode: 'auto', scale: 1.2, flip: true }), false, 'inactive auto offsets do not count');
  assert.equal(isLockCustomized({ mode: 'edit' }), false, 'neutral edit is not a custom fit');
  assert.equal(isLockCustomized({ mode: 'edit', scale: 1.1 }), true);
  assert.equal(isLockCustomized({ mode: 'edit', stretch: 1.1 }), true);
  assert.equal(isLockCustomized({ mode: 'edit', flip: true }), true);
});

test('edit lock clamps extreme values and tiny meshes still yield finite points', () => {
  const pts = ringPoints();
  const huge = applyFaceLock(pts, { mode: 'edit', dx: 9, scale: 99, rot: 999 });
  const ok = applyFaceLock(pts, normalizeLock({ mode: 'edit', dx: 9, scale: 99, rot: 999 }));
  assert.deepEqual(huge, ok);
  assert.ok(huge.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)));
  const tiny = Array.from({ length: 478 }, (_, i) => ({ x: 10 + (i === 454 ? 0.001 : 0), y: 10 }));
  const out = applyFaceLock(tiny, { mode: 'edit', dx: 0.1, rot: 5 });
  assert.ok(out.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)));
});
