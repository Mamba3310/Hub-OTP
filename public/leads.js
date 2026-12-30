// Lead Gen workspace: brief form -> POST /api/leads -> table + CSV from gen.py.
const $ = (id) => document.getElementById(id);
const TOKEN_KEY = 'swiftrmm.token';

let token = '';
try {
  const u = new URL(location.href);
  token = u.searchParams.get('token') || localStorage.getItem(TOKEN_KEY) || '';
  if (token) localStorage.setItem(TOKEN_KEY, token);
  if (u.searchParams.has('token')) {
    u.searchParams.delete('token');
    history.replaceState(null, '', u.pathname + (u.search ? u.search : '') + u.hash);
  }
} catch { token = ''; }

let current = { csv: '', file: 'leads.csv', meta: null };
let busy = false;

function parseCsv(text) {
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
    return columns.map((_, i) => (cells[i] == null ? '' : cells[i]));
  });
  return { columns, rows };
}

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (token) headers['x-swift-token'] = token;
  if (opts.body != null) headers['content-type'] = 'application/json';
  const res = await fetch(path, { ...opts, headers, body: opts.body != null ? JSON.stringify(opts.body) : undefined });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

function showAuth(on) { $('ld-auth').hidden = !on; }

function setMsg(text, kind) {
  const el = $('ld-msg');
  el.textContent = text || '';
  el.className = 'ld-msg mono' + (kind ? ' ' + kind : '');
}

function renderMeta(meta) {
  const box = $('ld-meta');
  if (!meta) { box.hidden = true; box.innerHTML = ''; return; }
  const rows = [
    ['File', meta.file],
    ['County', meta.county_full || '—'],
    ['Emitted', String(meta.emitted) + (meta.requested !== meta.emitted ? ' / ' + meta.requested + ' asked' : '')],
    ['Skipped (seen)', meta.skipped_seen == null ? '—' : String(meta.skipped_seen)],
    ['Seed', String(meta.seed)],
    ['SHA-256', meta.sha256 ? meta.sha256.slice(0, 16) + '…' : '—'],
  ];
  box.innerHTML = rows.map(([k, v]) => '<div><dt>' + k + '</dt><dd>' + escapeHtml(String(v == null ? '—' : v)) + '</dd></div>').join('');
  box.hidden = false;
}

function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderTable(csv, meta) {
  const { columns, rows } = parseCsv(csv);
  const head = $('ld-thead');
  const body = $('ld-tbody');
  head.innerHTML = '<tr>' + columns.map((c) => '<th>' + escapeHtml(c.replace(/_/g, ' ')) + '</th>').join('') + '</tr>';
  body.innerHTML = rows.slice(0, 500).map((r) => '<tr>' + r.map((v, i) => {
    const mono = ['email', 'phone', 'zip', 'lat', 'lng', 'street'].includes(columns[i]);
    return '<td' + (mono ? ' class="mono"' : '') + '>' + escapeHtml(v) + '</td>';
  }).join('') + '</tr>').join('');
  const label = (meta && meta.emitted != null ? meta.emitted : rows.length) + ' lead' + (rows.length === 1 ? '' : 's');
  $('ld-count').textContent = label + (meta && meta.county_full ? ' · ' + meta.county_full : '');
  $('ld-copy').disabled = !rows.length;
  $('ld-dl').disabled = !rows.length;
  if ($('ld-send')) $('ld-send').disabled = !rows.length;
}

function blankTable(text) {
  $('ld-thead').innerHTML = '';
  $('ld-tbody').innerHTML = '<tr><td class="dim">' + escapeHtml(text || '') + '</td></tr>';
  $('ld-count').textContent = text || 'No run yet';
  $('ld-copy').disabled = true;
  $('ld-dl').disabled = true;
  if ($('ld-send')) $('ld-send').disabled = true;
}

function loadResult(data) {
  current = { csv: data.csv, file: (data.meta && data.meta.file) || 'leads.csv', meta: data.meta };
  renderMeta(data.meta);
  renderTable(data.csv, data.meta);
}

function renderRecent(list) {
  const ul = $('ld-recent');
  if (!list || !list.length) { ul.innerHTML = '<li class="dim mono">none yet</li>'; return; }
  ul.innerHTML = '';
  for (const r of list) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    const where = [r.county || r.county_full || r.state || 'US', r.emitted != null ? r.emitted + ' leads' : ''].filter(Boolean).join(' · ');
    btn.innerHTML = '<span class="r-top">' + escapeHtml(where) + '</span>' +
      '<span class="r-sub">' + escapeHtml((r.state || '—') + ' · seed ' + (r.seed == null ? '—' : r.seed) + ' · ' + String(r.generated_at || '').slice(0, 10)) + '</span>';
    btn.title = r.rel;
    btn.addEventListener('click', async () => {
      // /api/leads/file answers text/csv, not JSON.
      const raw = await fetch('/api/leads/file?path=' + encodeURIComponent(r.rel), { headers: token ? { 'x-swift-token': token } : {} });
      if (raw.status === 401) { showAuth(true); return; }
      if (raw.status !== 200) { setMsg('could not open ' + r.file, 'err'); return; }
      const csv = await raw.text();
      current = { csv, file: r.file, meta: null };
      renderMeta({ file: r.rel, county_full: r.county || r.county_full, requested: r.requested, emitted: r.emitted, skipped_seen: r.skipped_seen, seed: r.seed, sha256: r.sha256 });
      renderTable(csv, { emitted: r.emitted, county_full: r.county || r.county_full });
      setMsg('loaded ' + r.rel, '');
    });
    li.appendChild(btn);
    ul.appendChild(li);
  }
}

async function refresh() {
  const res = await api('/api/leads');
  if (res.status === 401) { showAuth(true); $('ld-status').textContent = 'token required'; return; }
  showAuth(false);
  const d = res.data || {};
  if (!d.installed) {
    $('ld-status').textContent = 'leadgen-geo missing';
    setMsg('leadgen-geo is not installed next to the hub on this machine', 'err');
    $('ld-run').disabled = true;
  } else {
    $('ld-status').textContent = 'hub ready';
  }
  if (d.maxN && $('ld-n')) $('ld-n').max = String(d.maxN);
  renderRecent(d.recent || []);
}

async function runBrief(ev) {
  if (ev) ev.preventDefault();
  if (busy) return;
  busy = true;
  const btn = $('ld-run');
  btn.disabled = true;
  btn.textContent = 'Generating…';
  setMsg('running gen.py — first run for a county downloads its Census TIGER file', '');
  const body = {
    state: $('ld-state').value,
    county: $('ld-county').value.trim(),
    n: $('ld-n').value,
    seed: $('ld-seed').value.trim(),
  };
  try {
    const res = await api('/api/leads', { method: 'POST', body });
    if (res.status === 401) { showAuth(true); setMsg('access token required', 'err'); return; }
    const d = res.data || {};
    if (res.status !== 200 || !d.ok) {
      setMsg(d.error || ('failed (' + res.status + ')'), 'err');
      return;
    }
    loadResult(d);
    setMsg('wrote ' + d.meta.rel, 'ok');
    refresh();
  } catch (e) {
    setMsg('request failed: ' + (e && e.message || e), 'err');
  } finally {
    busy = false;
    btn.disabled = false;
    btn.innerHTML = 'Generate leads <span class="btn-arrow" aria-hidden="true">▸</span>';
  }
}

$('ld-form').addEventListener('submit', runBrief);
$('ld-auth-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const v = $('ld-auth-input').value.trim();
  if (!v) return;
  token = v;
  try { localStorage.setItem(TOKEN_KEY, v); } catch { /* storage blocked */ }
  showAuth(false);
  refresh();
});
$('ld-copy').addEventListener('click', async () => {
  if (!current.csv) return;
  try {
    await navigator.clipboard.writeText(current.csv);
    setMsg('CSV copied', 'ok');
  } catch {
    setMsg('clipboard blocked — use Download CSV', 'err');
  }
});
$('ld-send').addEventListener('click', () => {
  if (!current.csv) return;
  const meta = current.meta || {};
  const where = meta.county_full || meta.county || '';
  const name = 'Lead Gen' + (where ? ' · ' + where : '') + ' · ' + new Date().toLocaleDateString();
  try {
    localStorage.setItem('swiftrmm.leads.handoff', JSON.stringify({ csv: current.csv, file: current.file, name, at: Date.now() }));
  } catch {
    setMsg('browser storage blocked — use Copy CSV into Max Sender instead', 'err');
    return;
  }
  location.href = '/console?open=campaigns';
});
$('ld-dl').addEventListener('click', () => {
  if (!current.csv) return;
  const blob = new Blob([current.csv], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = current.file.split('/').pop() || 'leads.csv';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
});

blankTable('No run yet — pick a state and press Generate leads.');
refresh();
