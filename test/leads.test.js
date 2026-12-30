// Lead Gen: brief validation, CSV parsing, engine run/readFile and the /leads routes + UI wiring.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeLeadBrief, parseLeadsCsv, createLeadEngine } from '../server/leads.js';
import { createServer } from '../server.js';

const FAKE_GEN = [
  'import sys, json, os',
  'brief = json.loads(sys.stdin.read())',
  'out = brief.get("out") or "out"',
  'os.makedirs(out, exist_ok=True)',
  'fp = os.path.join(out, "run-test.csv")',
  'open(fp, "w").write("first_name,last_name,email,zip\\nAda,Lovelace,ada@example.com,73301\\n")',
  'meta = {"file": fp, "brief": brief, "county_full": "Travis County, TX", "requested": brief.get("n", 25), "emitted": 1, "skipped_seen": 0, "seed": 7, "sha256": "abc"}',
  'open(fp.replace(".csv", ".meta.json"), "w").write(json.dumps(meta))',
  'print(json.dumps(meta))',
].join('\n');

function fakeDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swift-leads-'));
  fs.writeFileSync(path.join(dir, 'gen.py'), FAKE_GEN);
  return dir;
}

test('normalizeLeadBrief validates state, county, count and seed', () => {
  assert.equal(normalizeLeadBrief({ state: 'tx', n: 10, seed: 7 }).brief.state, 'TX');
  assert.equal(normalizeLeadBrief({ n: 9999 }).brief.n, 500);
  assert.equal(normalizeLeadBrief({ state: 'TEXAS' }).code, 'invalid');
  assert.equal(normalizeLeadBrief({ county: 'Travis' }).code, 'invalid');
  assert.equal(normalizeLeadBrief({ n: 0 }).code, 'invalid');
  assert.equal(normalizeLeadBrief({ seed: 1.5 }).code, 'invalid');
});

test('parseLeadsCsv handles quoted cells and row objects', () => {
  const out = parseLeadsCsv('first_name,email,"note"\n"Ada, A",ada@example.com,"say ""hi"""\n');
  assert.deepEqual(out.columns, ['first_name', 'email', 'note']);
  assert.equal(out.rows[0].first_name, 'Ada, A');
  assert.equal(out.rows[0].note, 'say "hi"');
});

test('lead engine runs gen.py, returns the CSV, lists runs and blocks path escapes', async () => {
  const dir = fakeDir();
  try {
    const eng = createLeadEngine({ dir });
    assert.equal(eng.available(), true);
    const out = await eng.run({ state: 'TX', n: 1 });
    assert.equal(out.ok, true, out.error || '');
    assert.match(out.csv, /ada@example\.com/);
    assert.equal(out.meta.rel, 'out/run-test.csv');
    const recent = eng.runs();
    assert.equal(recent.length, 1);
    assert.equal(recent[0].state, 'TX');
    assert.match(eng.readFile('out/run-test.csv'), /Ada/);
    assert.equal(eng.readFile('../gen.py'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lead engine reports missing install, and /leads + /api/leads serve the page and JSON', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swift-leads-empty-'));
  const server = createServer({ leadgenDir: dir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const health = await (await fetch(base + '/api/health')).json();
  assert.equal(health.leads, false);
  const page = await fetch(base + '/leads');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /LEADGEN-GEO/);
  const api = await (await fetch(base + '/api/leads')).json();
  assert.equal(api.ok, true);
  assert.equal(api.installed, false);
  const missing = await fetch(base + '/api/leads', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(missing.status, 503);
});

test('landing hub and console link Lead Gen', () => {
  const read = (rel) => fs.readFileSync(new URL('../' + rel, import.meta.url), 'utf8');
  const landing = read('public/landing.html');
  assert.match(landing, /id="choice-leads" data-ws="leads"/);
  assert.match(landing, /id="go-leads" href="\/leads"/);
  assert.match(landing, /five tools/);
  const index = read('public/index.html');
  assert.match(index, /id="ws-leads" href="\/leads"/);
});
