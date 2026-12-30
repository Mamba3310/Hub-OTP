// Lead Gen workspace: runs leadgen-geo/gen.py from a brief and returns the CSV it wrote.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const LEADS_DEFAULT_N = 25;
export const LEADS_MAX_N = 500;
export const LEADS_TIMEOUT_MS = 180000;
const PYTHONS = ['python3', 'python', 'py'];

export function normalizeLeadBrief(input, { out = '' } = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const state = String(src.state == null ? '' : src.state).trim().toUpperCase();
  const county = String(src.county == null ? '' : src.county).trim();
  if (state && !/^[A-Z]{2}$/.test(state)) return { ok: false, code: 'invalid', error: 'state must be a 2-letter code like TX' };
  if (county.length > 60) return { ok: false, code: 'invalid', error: 'county name is too long' };
  if (!state && county) return { ok: false, code: 'invalid', error: 'pick a state when you enter a county' };
  let n = src.n === '' || src.n == null ? LEADS_DEFAULT_N : Number(src.n);
  if (!Number.isFinite(n) || Math.trunc(n) !== n || n < 1) return { ok: false, code: 'invalid', error: 'count must be a whole number of 1 or more' };
  n = Math.min(n, LEADS_MAX_N);
  let seed = null;
  if (src.seed !== '' && src.seed != null) {
    seed = Number(src.seed);
    if (!Number.isInteger(seed) || seed < 1 || seed > 2147483647) return { ok: false, code: 'invalid', error: 'seed must be a whole number between 1 and 2147483647' };
  }
  const brief = { n };
  if (state) brief.state = state;
  if (county) brief.county = county;
  if (seed != null) brief.seed = seed;
  if (out) brief.out = out;
  return { ok: true, brief };
}

// Parse the CSV gen.py writes (quoted cells, header row) into { columns, rows }.
export function parseLeadsCsv(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n').filter((l) => l.length > 0);
  if (!lines.length) return { columns: [], rows: [] };
  const split = (line) => {
    const cells = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quoted) {
        if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (c === '"') quoted = false;
        else cur += c;
      } else if (c === '"') quoted = true;
      else if (c === ',') { cells.push(cur); cur = ''; }
      else cur += c;
    }
    cells.push(cur);
    return cells;
  };
  const columns = split(lines[0]);
  const rows = lines.slice(1).map((l) => {
    const cells = split(l);
    const row = {};
    columns.forEach((c, i) => { row[c] = cells[i] == null ? '' : cells[i]; });
    return row;
  });
  return { columns, rows };
}

export function createLeadEngine({ dir = '', python = '', timeoutMs = LEADS_TIMEOUT_MS, outSubdir = 'out' } = {}) {
  const root = dir ? path.resolve(dir) : '';
  const genPy = root ? path.join(root, 'gen.py') : '';
  const outDir = root ? path.join(root, outSubdir) : '';
  let chosen = python || '';
  let chain = Promise.resolve();

  const available = () => Boolean(genPy) && fs.existsSync(genPy);
  const inside = (base, full) => full === base || full.startsWith(base + path.sep);

  function runOnce(cmd, args, stdin) {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(cmd, args, { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (e) {
        resolve({ code: -1, stdout: '', stderr: String((e && e.message) || e), missing: true });
        return;
      }
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let done = false;
      let timer = null;
      const finish = (r) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve(r);
      };
      timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }, timeoutMs);
      child.stdout.on('data', (d) => { if (stdout.length < 4e6) stdout += d; });
      child.stderr.on('data', (d) => { if (stderr.length < 65536) stderr += d; });
      child.on('error', (e) => finish({ code: -1, stdout, stderr, missing: Boolean(e && e.code === 'ENOENT') }));
      child.on('close', (code) => finish({ code, stdout, stderr, timedOut }));
      try { child.stdin.end(stdin); } catch { /* child gone */ }
    });
  }

  async function execGen(args, stdin) {
    const candidates = chosen ? [chosen] : PYTHONS;
    let last = null;
    for (const cmd of candidates) {
      const r = await runOnce(cmd, args, stdin);
      last = r;
      if (r.missing) continue;
      if (r.code !== 0 && !r.stdout.trim() && /Python was not found|not recognized as an internal or external command/i.test(r.stderr)) continue;
      chosen = cmd;
      return r;
    }
    return last || { code: -1, stdout: '', stderr: 'no python interpreter found', missing: true };
  }

  async function doRun(input) {
    if (!available()) return { ok: false, code: 'missing', error: 'leadgen-geo is not installed next to the hub (expected ' + (root || '..') + path.sep + 'gen.py)' };
    const norm = normalizeLeadBrief(input, { out: outDir });
    if (!norm.ok) return norm;
    fs.mkdirSync(outDir, { recursive: true });
    const r = await execGen([genPy, '--brief', '-'], JSON.stringify(norm.brief));
    if (r.missing) return { ok: false, code: 'python', error: 'no python interpreter found on the hub machine (tried ' + (chosen || PYTHONS.join(', ')) + ')' };
    if (r.timedOut) return { ok: false, code: 'timeout', error: 'gen.py timed out after ' + Math.round(timeoutMs / 1000) + 's — the first run for a county downloads its Census TIGER file' };
    if (r.code !== 0) {
      const msg = (r.stderr || r.stdout || 'gen.py failed').trim().split('\n').slice(-3).join(' ').slice(0, 500);
      return { ok: false, code: 'gen', error: msg };
    }
    let meta;
    try { meta = JSON.parse(r.stdout); } catch { return { ok: false, code: 'gen', error: 'gen.py did not return meta JSON' }; }
    let csv = '';
    try { csv = fs.readFileSync(meta.file, 'utf8'); } catch { return { ok: false, code: 'gen', error: 'gen.py wrote no file at ' + meta.file }; }
    const rel = path.relative(root, meta.file).split(path.sep).join('/');
    return { ok: true, brief: norm.brief, meta: { ...meta, rel, file: rel }, csv };
  }

  function run(input) {
    const p = chain.then(() => doRun(input));
    chain = p.catch(() => {});
    return p;
  }

  function readFile(rel) {
    if (!outDir) return null;
    const full = path.resolve(root, String(rel || ''));
    if (!inside(outDir, full)) return null;
    try {
      if (!fs.statSync(full).isFile()) return null;
      return fs.readFileSync(full, 'utf8');
    } catch { return null; }
  }

  function runs(limit = 12) {
    if (!outDir || !fs.existsSync(outDir)) return [];
    const found = [];
    const walk = (d) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (ent.name.endsWith('.csv')) found.push({ full, mtime: fs.statSync(full).mtimeMs });
      }
    };
    walk(outDir);
    found.sort((a, b) => b.mtime - a.mtime);
    return found.slice(0, limit).map((e) => {
      let meta = null;
      try { meta = JSON.parse(fs.readFileSync(e.full.replace(/\.csv$/, '.meta.json'), 'utf8')); } catch { /* older run without meta */ }
      return {
        rel: path.relative(root, e.full).split(path.sep).join('/'),
        file: path.basename(e.full),
        state: meta && meta.brief ? meta.brief.state : null,
        county: meta ? meta.county_full : null,
        requested: meta ? meta.requested : null,
        emitted: meta ? meta.emitted : null,
        skipped_seen: meta ? meta.skipped_seen : null,
        seed: meta ? meta.seed : null,
        sha256: meta ? meta.sha256 : null,
        generated_at: meta ? meta.generated_at : new Date(e.mtime).toISOString(),
      };
    });
  }

  return { dir: root, outDir, available, run, runs, readFile };
}
