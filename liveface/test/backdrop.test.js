import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BACKDROPS, BACKDROP_GROUPS, MAX_CUSTOM_BGS, isImageBg, imageBgId, customBgKey, findBackdrop, normalizeBg, bgLabel,
  coverRect, blurDims, sanitizeCustomBg, addCustomBg, sceneIds, paintScene, backdropsInGroup,
} from '../public/backdrop.js';

function makeCtx() {
  const calls = [];
  let depth = 0, fillStyle, strokeStyle, lineWidth, globalAlpha;
  const grad = (kind, args) => {
    const g = { kind, args, stops: [], addColorStop(o, c) { this.stops.push([o, c]); } };
    calls.push([kind, args, g]);
    return g;
  };
  const ctx = {
    calls,
    get depth() { return depth; },
    save() { depth++; calls.push(['save']); },
    restore() { depth--; calls.push(['restore']); },
    createLinearGradient(...a) { return grad('linear', a); },
    createRadialGradient(...a) { return grad('radial', a); },
  };
  for (const name of ['fillRect', 'strokeRect', 'beginPath', 'arc', 'ellipse', 'fill', 'stroke', 'moveTo', 'lineTo', 'quadraticCurveTo', 'closePath']) {
    ctx[name] = (...args) => { calls.push([name, ...args]); };
  }
  Object.defineProperties(ctx, {
    fillStyle: { get: () => fillStyle, set: (v) => { fillStyle = v; calls.push(['setFill', v]); } },
    strokeStyle: { get: () => strokeStyle, set: (v) => { strokeStyle = v; } },
    lineWidth: { get: () => lineWidth, set: (v) => { lineWidth = v; } },
    globalAlpha: { get: () => globalAlpha, set: (v) => { globalAlpha = v; calls.push(['setAlpha', v]); } },
  });
  return ctx;
}

test('backdrop presets include room, blur, green screen and the scene library', () => {
  const ids = BACKDROPS.map((b) => b.id);
  assert.deepEqual(ids.slice(0, 8), ['camera', 'blur', 'green', 'dark', 'sunset', 'loft', 'office', 'night']);
  assert.equal(new Set(ids).size, ids.length, 'ids are unique');
  assert.equal(findBackdrop('green').color, '#00b140');
  assert.equal(findBackdrop('blur').kind, 'blur');
  const scenes = BACKDROPS.filter((b) => b.kind === 'scene').map((b) => b.id).sort();
  assert.deepEqual(sceneIds().sort(), scenes);
});

test('scene library adds 50 indoor, office and public places with unique names and groups', () => {
  const added = BACKDROPS.filter((b) => /^(in|of|pb)-/.test(b.id));
  assert.equal(added.length, 50);
  assert.equal(added.filter((b) => b.group === 'indoor').length, 17);
  assert.equal(added.filter((b) => b.group === 'office').length, 17);
  assert.equal(added.filter((b) => b.group === 'public').length, 16);
  assert.equal(new Set(BACKDROPS.map((b) => b.name)).size, BACKDROPS.length, 'names are unique');
  for (const b of added) {
    assert.equal(b.kind, 'scene');
    assert.ok(sceneIds().includes(b.id), b.id + ' has a painter');
    assert.ok(['indoor', 'office', 'public'].includes(b.group), b.id + ' has a group');
    assert.ok(b.name.length >= 3 && b.name.length <= 20, b.name + ' is a tidy label');
  }
  assert.equal(backdropsInGroup('all').length, BACKDROPS.length);
  assert.equal(backdropsInGroup('indoor').every((b) => b.group === 'indoor'), true);
  assert.equal(backdropsInGroup('office').length, 17);
  assert.equal(backdropsInGroup('public').length, 16);
  assert.equal(backdropsInGroup('studio').length, 5);
  assert.equal(normalizeBg('pb-cafe'), 'pb-cafe');
  assert.equal(bgLabel('in-living'), 'Living room');
  assert.equal(bgLabel('of-server'), 'Server room');
  assert.equal(bgLabel('pb-cafe'), 'Coffee shop');
});

test('normalizeBg keeps presets, accepts saved custom photos and falls back to the camera', () => {
  assert.equal(normalizeBg('sunset'), 'sunset');
  assert.equal(normalizeBg('video'), 'camera');
  assert.equal(normalizeBg('', ['a1']), 'camera');
  assert.equal(normalizeBg(undefined, ['a1']), 'camera');
  assert.equal(normalizeBg('img:b1', ['b1']), 'img:b1');
  assert.equal(normalizeBg('img:gone', ['b1']), 'camera');
  assert.equal(normalizeBg(42, ['b1']), 'camera');
  assert.equal(isImageBg('img:b1'), true);
  assert.equal(isImageBg('sunset'), false);
  assert.equal(customBgKey('img:b1'), 'b1');
  assert.equal(customBgKey('sunset'), '');
  assert.equal(imageBgId('b1'), 'img:b1');
});

test('bgLabel names presets and custom photos', () => {
  assert.equal(bgLabel('green'), 'Green screen');
  assert.equal(bgLabel('night'), 'Night city');
  assert.equal(bgLabel('img:b1', [{ id: 'b1', name: 'Beach', dataUrl: 'data:image/jpeg;base64,AA' }]), 'Beach');
  assert.equal(bgLabel('img:nope', []), 'Photo');
  assert.equal(bgLabel('weird'), 'Real room');
});

test('coverRect matches the centered cover geometry and handles degenerate input', () => {
  assert.deepEqual(coverRect(1280, 720, 1280, 720), { x: 0, y: 0, w: 1280, h: 720 });
  // 4:3 camera on a 16:9 stage: fills height, crops top/bottom
  assert.deepEqual(coverRect(640, 480, 1280, 720), { x: 0, y: -120, w: 1280, h: 960 });
  // portrait photo on a landscape stage: fills width, crops vertically
  const tall = coverRect(400, 900, 1280, 720);
  assert.equal(tall.w, 1280);
  assert.ok(Math.abs(tall.h - 2880) < 1e-6);
  assert.equal(tall.x, 0);
  const wide = coverRect(1920, 400, 1280, 720);
  assert.ok(Math.abs(wide.w - 3456) < 1e-6);
  assert.equal(wide.y, 0);
  assert.deepEqual(coverRect(0, 0, 1280, 720), { x: 0, y: 0, w: 1280, h: 720 });
});

test('blurDims shrinks the proxy canvas as the blur level rises and never drops below the floor', () => {
  assert.deepEqual(blurDims(1280, 720, 0), { w: 640, h: 360 });
  assert.deepEqual(blurDims(1280, 720, 1), { w: 53, h: 30 });
  const mid = blurDims(1280, 720, 0.5);
  assert.ok(mid.w < 640 && mid.w > 53);
  assert.deepEqual(blurDims(1280, 720, -2), blurDims(1280, 720, 0));
  assert.deepEqual(blurDims(1280, 720, 9), blurDims(1280, 720, 1));
  const tiny = blurDims(80, 40, 1);
  assert.equal(tiny.w, 24);
  assert.equal(tiny.h, 14);
});

test('sanitizeCustomBg accepts local image data URLs only and tidies names', () => {
  const ok = sanitizeCustomBg({ id: 'bg_1', name: '  My   Wallpaper ', dataUrl: 'data:image/jpeg;base64,/9j/AA' });
  assert.deepEqual(ok, { id: 'bg_1', name: 'My Wallpaper', dataUrl: 'data:image/jpeg;base64,/9j/AA' });
  assert.ok(sanitizeCustomBg({ id: 'p', dataUrl: 'data:image/png;base64,AA' }));
  assert.ok(sanitizeCustomBg({ id: 'w', dataUrl: 'data:image/webp;base64,AA' }));
  assert.equal(sanitizeCustomBg({ id: 'x', dataUrl: 'https://example.com/a.jpg' }), null);
  assert.equal(sanitizeCustomBg({ id: 'x', dataUrl: 'data:text/html;base64,AA' }), null);
  assert.equal(sanitizeCustomBg({ id: '', dataUrl: 'data:image/png;base64,AA' }), null);
  assert.equal(sanitizeCustomBg(null), null);
  const wild = sanitizeCustomBg({ id: 'a b!<c>', name: 'x'.repeat(60), dataUrl: 'data:image/png;base64,AA' });
  assert.equal(wild.id, 'abc');
  assert.equal(wild.name.length, 24);
});

test('addCustomBg prepends, dedupes by id and caps the shelf', () => {
  const a = { id: 'a', name: 'A', dataUrl: 'data:image/png;base64,AA' };
  const b = { id: 'b', name: 'B', dataUrl: 'data:image/png;base64,AA' };
  const c = { id: 'c', name: 'C', dataUrl: 'data:image/png;base64,AA' };
  let list = addCustomBg([], a);
  list = addCustomBg(list, b);
  assert.deepEqual(list.map((x) => x.id), ['b', 'a']);
  list = addCustomBg(list, { ...a, name: 'A2' });
  assert.deepEqual(list.map((x) => x.id), ['a', 'b']);
  assert.equal(list[0].name, 'A2');
  assert.deepEqual(addCustomBg(list, { id: 'bad', dataUrl: 'not-an-image' }).map((x) => x.id), ['a', 'b']);
  let many = [];
  for (let i = 0; i < MAX_CUSTOM_BGS + 3; i++) many = addCustomBg(many, { id: 'k' + i, name: 'K', dataUrl: 'data:image/png;base64,AA' });
  assert.equal(many.length, MAX_CUSTOM_BGS);
  assert.equal(many[0].id, 'k' + (MAX_CUSTOM_BGS + 2));
});

test('every scene paints a full-frame base with valid gradients and balanced save/restore', () => {
  const W = 1280, H = 720;
  for (const id of sceneIds()) {
    const ctx = makeCtx();
    assert.equal(paintScene(ctx, id, W, H), true, id + ' paints');
    assert.equal(ctx.depth, 0, id + ' leaves save/restore balanced');
    const rects = ctx.calls.filter((c) => c[0] === 'fillRect').map((c) => c.slice(1));
    assert.ok(rects.length >= 3, id + ' has depth layers');
    for (let i = 0; i < 20; i++) {
      const y = ((i + 0.5) / 20) * H;
      const covered = rects.some(([x, ry, rw, rh]) => x <= 0 && x + rw >= W && ry <= y && ry + rh >= y);
      assert.ok(covered, id + ' fills row y=' + Math.round(y));
    }
    const grads = ctx.calls.filter((c) => c[0] === 'linear' || c[0] === 'radial');
    assert.ok(grads.length >= 1, id + ' uses gradients');
    for (const [, , g] of grads) {
      assert.ok(g.stops.length >= 2, id + ' gradient has stops');
      let last = -1;
      for (const [o, c] of g.stops) {
        assert.ok(o >= 0 && o <= 1, id + ' stop offset in range: ' + o);
        assert.ok(o >= last, id + ' stops ascend');
        assert.match(String(c), /^(#|rgba?\()/, id + ' stop colour: ' + c);
        last = o;
      }
    }
  }
});

test('paintScene is deterministic and rejects unknown ids without touching the context', () => {
  for (const id of sceneIds()) {
    const x = makeCtx(), y = makeCtx();
    assert.equal(paintScene(x, id, 640, 360), true, id);
    assert.equal(paintScene(y, id, 640, 360), true, id);
    assert.equal(JSON.stringify(x.calls), JSON.stringify(y.calls), id + ' is deterministic');
  }
  const a = makeCtx(), b = makeCtx();
  assert.equal(paintScene(a, 'night', 640, 360), true);
  assert.equal(paintScene(b, 'night', 640, 360), true);
  assert.equal(JSON.stringify(a.calls), JSON.stringify(b.calls), 'night skyline is seeded, not random');
  const empty = makeCtx();
  assert.equal(paintScene(empty, 'camera', 640, 360), false);
  assert.equal(paintScene(empty, 'img:x', 640, 360), false);
  assert.equal(empty.calls.length, 0);
});
