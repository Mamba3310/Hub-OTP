// Landing page: front door with workspace choice (RMM or Check builder), live dashboard and cursor fix.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (rel) => fs.readFileSync(new URL(rel, root), 'utf8');

test('landing page links its own stylesheet/script and offers both workspaces', () => {
  const html = read('public/landing.html');
  assert.match(html, /href="\/styles\.css"/);
  assert.match(html, /href="\/landing\.css"/);
  assert.match(html, /<script type="module" src="\/landing\.js"><\/script>/);
  assert.match(html, /id="go-rmm"[^>]*href="\/console"/);
  assert.match(html, /id="go-checks"[^>]*href="\/console\?open=checks"/);
  assert.match(html, /Open Check Software/);
  assert.match(html, /id="land-check-preview"/);
});

test('landing page carries the fleet dashboard (health, KPIs, tabs, table)', () => {
  const html = read('public/landing.html');
  for (const id of ['land-health-pct', 'land-health-bar', 'land-health-sub', 'lk-online', 'lk-cam', 'lk-screens', 'lk-fps', 'lk-cpu', 'lk-mem', 'land-tabs', 'land-search', 'land-csv', 'land-hosts']) {
    assert.ok(html.includes('id="' + id + '"'), 'missing #' + id);
  }
  assert.match(html, /Fleet wall/);
  for (const tab of ['all', 'online', 'reconnecting', 'offline', 'pending']) {
    assert.match(html, new RegExp('data-tab="' + tab + '"'));
  }
});

test('landing.js uses shared fleet + check modules and the console WebSocket', () => {
  const js = read('public/landing.js');
  assert.match(js, /from '\/shared\/fleet\.js'/);
  assert.match(js, /from '\/shared\/checks\.js'/);
  assert.match(js, /renderCheckSvg\(/);
  assert.match(js, /open: 'checks'/);
  assert.match(js, /name: 'landing'/);
  assert.match(js, /t: 'claim'/);
  // Token from an operator link is remembered and stripped from the address bar.
  assert.match(js, /searchParams\.delete\('token'\)/);
});

test('console deep links open the check builder or dashboard from the landing page', () => {
  const app = read('public/app.js');
  assert.match(app, /open === 'checks'/);
  assert.match(app, /toggleChecks\(true\)/);
  assert.match(app, /toggleDash\(true\)/);
  assert.match(app, /u\.searchParams\.get\('node'\)/);
});

test('landing hub remembers the chosen workspace and flags the last-used card', () => {
  const html = read('public/landing.html');
  assert.match(html, /id="choice-rmm" data-ws="rmm"/);
  assert.match(html, /id="check-builder" data-ws="checks"/);
  assert.match(html, /id="last-rmm" hidden/);
  assert.match(html, /id="last-checks" hidden/);
  const js = read('public/landing.js');
  assert.match(js, /WORKSPACE_KEY = 'swiftrmm\.workspace'/);
  assert.match(js, /function rememberWorkspace/);
  assert.match(js, /function applyLastWorkspace/);
  assert.match(js, /Continue: Check builder/);
  assert.match(js, /Continue: RMM/);
  const css = read('public/landing.css');
  assert.match(css, /\.land-choice\.is-last/);
});

test('console switches between RMM and Check builder and back to the hub', () => {
  const html = read('public/index.html');
  for (const id of ['ws-switch', 'ws-hub', 'ws-rmm', 'ws-checks', 'check-hub', 'check-to-rmm']) {
    assert.ok(html.includes('id="' + id + '"'), 'missing #' + id);
  }
  assert.match(html, /id="ws-checks"[^>]*>Check builder</);
  const app = read('public/app.js');
  assert.match(app, /WORKSPACE_KEY = 'swiftrmm\.workspace'/);
  assert.match(app, /function setWorkspace/);
  assert.match(app, /function renderWorkspace/);
  assert.match(app, /setWorkspace\(el\.hidden \? 'rmm' : 'checks'\)/);
  assert.match(app, /\$\('ws-rmm'\)[^\n]*toggleChecks\(false\)/);
  assert.match(app, /\$\('ws-checks'\)[^\n]*toggleChecks\(true\)/);
  assert.match(app, /\$\('check-to-rmm'\)[^\n]*toggleChecks\(false\)/);
  assert.match(app, /for \(const id of \[[^\]]*'ws-hub'[^\]]*'check-hub'[^\]]*\]\)/);
  const css = read('public/styles.css');
  assert.match(css, /\.ws-switch \{/);
  assert.match(css, /\.ws-btn\.on \{ background: var\(--cyan\)/);
});

test('landing page carries the futuristic HUD layer (field canvas, ring, sparkline, ticker)', () => {
  const html = read('public/landing.html');
  for (const id of ['land-field', 'land-hud-pct', 'land-hud-sub', 'land-hud-ring', 'land-hud-ticks', 'hud-online', 'hud-cam', 'hud-fps', 'land-spark', 'land-clock', 'land-ticker', 'land-check-stage']) {
    assert.ok(html.includes('id="' + id + '"'), 'missing #' + id);
  }
  assert.match(html, /class="land-hud"/);
  assert.match(html, /class="land-scanlines"/);
  assert.match(html, /class="hud-sweep"/);
  const css = read('public/landing.css');
  assert.match(css, /#land-field \{/);
  assert.match(css, /\.hud-ring-live \{/);
  assert.match(css, /\.land-scanlines \{/);
  assert.match(css, /@keyframes landTicker/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /\.land-choice \{[\s\S]*clip-path: polygon/);
  const js = read('public/landing.js');
  assert.match(js, /function initLandingFx\(\)/);
  assert.match(js, /function initField\(\)/);
  assert.match(js, /function buildHudTicks\(\)/);
  assert.match(js, /function drawSpark\(\)/);
  assert.match(js, /prefers-reduced-motion: reduce/);
  assert.match(js, /land-hud-ring/);
  assert.match(js, /healthHistory/);
});

test('armed remote screen shows the real arrow cursor instead of a crosshair', () => {
  const css = read('public/styles.css');
  assert.match(css, /\.control-arm\.armed \{ cursor: default; \}/);
  assert.doesNotMatch(css, /\.control-arm\.armed \{ cursor: crosshair; \}/);
});
