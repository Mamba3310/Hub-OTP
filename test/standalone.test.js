// Standalone bundle: one inline page (no external CSS/JS), valid script, under the embed cap.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { buildStandalone, flattenModule } from '../scripts/build-page.js';

const html = buildStandalone();

function inlineScript() {
  const m = html.match(/<script>\n([\s\S]*?)<\/script>/);
  assert.ok(m, 'inline script block present');
  return m[1];
}

test('standalone page has no external references', () => {
  assert.doesNotMatch(html, /<link\b/i);
  assert.doesNotMatch(html, /<script[^>]+\bsrc=/i);
  assert.doesNotMatch(html, /from\s+['"]\/shared\//);
  assert.ok(html.includes('<style>\n'));
  assert.ok(html.includes('id="app"'));
  assert.ok(html.includes('Swift RMM'), 'branded Swift RMM');
});

test('standalone page stays under the 320 KiB inline-embed cap', () => {
  assert.ok(Buffer.byteLength(html) < 320 * 1024, 'size ' + Buffer.byteLength(html));
});

test('inlined script parses as a classic script', () => {
  assert.doesNotThrow(() => new vm.Script(inlineScript()));
});

test('flattenModule strips import/export syntax but keeps declarations', () => {
  const out = flattenModule("import { a } from './x.js';\nexport const b = 1;\nexport function c() { return b; }\n");
  assert.equal(out.trim(), 'const b = 1;\nfunction c() { return b; }');
});

test('standalone bundle carries the preview-mode and inline-dialog pieces', () => {
  const js = inlineScript();
  assert.match(js, /function startPreview\(/);
  assert.match(js, /function askDialog\(/);
  assert.match(js, /probeServer\(\)/);
});

test('dock has a Stop all button wired to the stop/resume action', () => {
  assert.match(html, /id="btn-stop"/);
  const js = inlineScript();
  assert.match(js, /function stopAllStreams\(/);
  assert.match(js, /type: 'wantAll'/);
});

test('screen panes carry the console-drawn pointer overlay (visible + instant while the remote lags)', () => {
  const js = inlineScript();
  assert.match(js, /cursor\.className\s*=\s*'rcursor'/);
  assert.match(js, /placeGhost\(e,\s*true\)/, 'pointerdown pulses the overlay');
  assert.match(js, /now\s*=\s*performance\.now\(\)[^}]*now\s*-\s*lastMoveAt\s*>=\s*14/, 'leading-edge move send');
  assert.match(html, /\.rcursor\s*\{/);
  assert.match(html, /\.rcursor\.idle\s*\{[^}]*opacity\s*:\s*0/);
  assert.match(html, /\.rcursor\s*\.down|\.[a-z]*rcursor[^{]*\.down|rcursor\.down/, 'pressed state styled');
});

test('generated public/standalone.html matches the current sources', async () => {
  const fs = await import('node:fs');
  const disk = fs.readFileSync(new URL('../public/standalone.html', import.meta.url), 'utf8');
  assert.equal(disk, html, 'run: node scripts/build-page.js');
});

test('public/app.js carries no HTML-entity code corruption', async () => {
  const fs = await import('node:fs');
  const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const m = app.match(/&(?:gt|lt|amp|quot|#39);/g);
  assert.equal(m, null, 'escaped entities leaked into JS: ' + (m || []).join(', '));
});
