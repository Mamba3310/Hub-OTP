// Swift RMM landing page: choose RMM console or Check builder, with the live fleet dashboard.
import { APP_NAME, APP_VERSION } from '/shared/protocol.js';
import { DASH_TABS, fleetRows, fleetSummary, filterFleetRows, rowsToCsv } from '/shared/fleet.js';
import { DEFAULT_DESIGN, validateCheck, renderCheckSvg } from '/shared/checks.js';
import { can } from '/shared/roles.js';

const $ = (id) => document.getElementById(id);
const TOKEN_KEY = 'swiftrmm.token';
// Remember which workspace the operator picked, so the hub can say "Continue: …".
const WORKSPACE_KEY = 'swiftrmm.workspace';
const reduceMotion = (() => {
  try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
})();

function safeGet(key) { try { return localStorage.getItem(key); } catch { return null; } }
function safeSet(key, val) { try { localStorage.setItem(key, val); } catch { /* storage blocked */ } }

let token = '';
let tokenStored = false;
try {
  const u = new URL(location.href);
  token = u.searchParams.get('token') || safeGet(TOKEN_KEY) || '';
  if (token) safeSet(TOKEN_KEY, token);
  tokenStored = Boolean(token) && safeGet(TOKEN_KEY) === token;
  if (u.searchParams.has('token')) {
    u.searchParams.delete('token');
    history.replaceState(null, '', u.pathname + (u.search ? u.search : '') + u.hash);
  }
} catch { token = ''; }

const ui = {
  nodes: [],
  pending: [],
  role: 'viewer',
  operatorName: '',
  tab: 'all',
  query: '',
  ws: null,
  retry: 0,
  timer: null,
  connected: false,
  authNeeded: false,
  healthHistory: [],
};

function apiHeaders() { return token ? { 'x-swift-token': token } : {}; }

function consoleHref(params) {
  const p = new URLSearchParams(params || {});
  if (token && !tokenStored) p.set('token', token);
  const qs = p.toString();
  return '/console' + (qs ? '?' + qs : '');
}

function lastWorkspace() {
  const v = safeGet(WORKSPACE_KEY);
  return v === 'checks' || v === 'campaigns' || v === 'rmm' || v === 'leads' ? v : '';
}
function rememberWorkspace(name) {
  if (name === 'checks' || name === 'campaigns' || name === 'rmm' || name === 'leads') safeSet(WORKSPACE_KEY, name);
}
function applyLastWorkspace() {
  const last = lastWorkspace();
  for (const card of document.querySelectorAll('.land-choice[data-ws]')) {
    card.classList.toggle('is-last', card.dataset.ws === last);
  }
  if ($('last-rmm')) $('last-rmm').hidden = last !== 'rmm';
  if ($('last-checks')) $('last-checks').hidden = last !== 'checks';
  if ($('last-campaigns')) $('last-campaigns').hidden = last !== 'campaigns';
  if ($('last-leads')) $('last-leads').hidden = last !== 'leads';
}

function leadsHref() {
  return '/leads' + (token && !tokenStored ? '?token=' + encodeURIComponent(token) : '');
}

function refreshLinks() {
  const plain = consoleHref();
  const checks = consoleHref({ open: 'checks' });
  const campaigns = consoleHref({ open: 'campaigns' });
  for (const a of document.querySelectorAll('.land-checks-link')) a.setAttribute('href', checks);
  if ($('go-rmm')) $('go-rmm').setAttribute('href', plain);
  if ($('go-campaigns')) $('go-campaigns').setAttribute('href', campaigns);
  if ($('go-leads')) $('go-leads').setAttribute('href', leadsHref());
  const liveQuery = token && !tokenStored ? '?token=' + encodeURIComponent(token) : '';
  const live = '/liveface/' + liveQuery;
  if ($('go-liveface')) $('go-liveface').setAttribute('href', live);
  for (const a of document.querySelectorAll('.land-liveface-stage')) {
    a.setAttribute('href', '/liveface/?stage=1' + (liveQuery ? '&' + liveQuery.slice(1) : ''));
  }
  if ($('land-console')) {
    const last = lastWorkspace();
    $('land-console').setAttribute('href', last === 'checks' ? checks : last === 'campaigns' ? campaigns : last === 'leads' ? leadsHref() : plain);
    $('land-console').textContent = last === 'checks' ? 'Continue: Check builder' : last === 'campaigns' ? 'Continue: Max Sender' : last === 'leads' ? 'Continue: Lead Gen' : last === 'rmm' ? 'Continue: RMM' : 'Open console';
  }
  applyLastWorkspace();
}

function toast(text, kind) {
  let box = document.querySelector('.toasts');
  if (!box) {
    box = document.createElement('div');
    box.className = 'toasts';
    box.setAttribute('aria-live', 'polite');
    document.body.appendChild(box);
  }
  const el = document.createElement('div');
  el.className = 'toast ' + (kind || '');
  el.textContent = text;
  box.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

function setConn(stateName, label) {
  const el = $('land-ws');
  if (!el) return;
  el.dataset.state = stateName;
  $('land-ws-label').textContent = label;
}

function showAuth(on, message) {
  ui.authNeeded = on;
  const bar = $('land-auth');
  if (!bar) return;
  bar.hidden = !on;
  const p = bar.querySelector('p');
  if (p && message) p.innerHTML = message;
}

// ------------------------------------------------------------------ Check preview
function renderSampleCheck() {
  const host = $('land-check-preview');
  if (!host) return;
  try {
    const today = new Date();
    const iso = new Date(today.getTime() - today.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    const sample = validateCheck({
      bankName: 'Northstar Bank',
      bankAddress: 'Austin, TX',
      routing: '021000021',
      account: '123456789',
      checkNumber: '1042',
      date: iso,
      amount: '1,284.50',
      payee: 'Acme Supply Co.',
      payeeAddress: '1200 Main St, Austin, TX 78701',
      memo: 'Invoice 1042',
      signature: 'Jordan Reed',
      microprint: true,
    });
    host.innerHTML = renderCheckSvg(sample, { design: DEFAULT_DESIGN, licensed: true });
  } catch {
    host.textContent = 'Check preview unavailable';
  }
}

// ------------------------------------------------------------------ HUD field + sparkline
function buildHudTicks() {
  const g = $('land-hud-ticks');
  if (!g || g.childNodes.length) return;
  const NS = 'http://www.w3.org/2000/svg';
  for (let i = 0; i < 36; i++) {
    const a = (i / 36) * Math.PI * 2;
    const outer = i % 3 === 0 ? 98 : 103;
    const ln = document.createElementNS(NS, 'line');
    ln.setAttribute('x1', (120 + Math.cos(a) * 92).toFixed(2));
    ln.setAttribute('y1', (120 + Math.sin(a) * 92).toFixed(2));
    ln.setAttribute('x2', (120 + Math.cos(a) * outer).toFixed(2));
    ln.setAttribute('y2', (120 + Math.sin(a) * outer).toFixed(2));
    if (i % 3 !== 0) ln.setAttribute('stroke-opacity', '.35');
    g.appendChild(ln);
  }
}

function drawSpark() {
  const cv = $('land-spark');
  if (!cv || !cv.getContext) return;
  const ctx = cv.getContext('2d');
  if (!ctx) return;
  const w = cv.width, h = cv.height;
  ctx.clearRect(0, 0, w, h);
  const hist = ui.healthHistory.length ? ui.healthHistory : [0, 0];
  const max = Math.max(100, ...hist);
  ctx.beginPath();
  hist.forEach((v, i) => {
    const x = hist.length === 1 ? w : (i / (hist.length - 1)) * (w - 4) + 2;
    const y = h - 3 - (Math.max(0, Math.min(1, v / max)) * (h - 6));
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.lineTo(w - 2, h - 1); ctx.lineTo(2, h - 1); ctx.closePath();
  const fill = ctx.createLinearGradient(0, 0, 0, h);
  fill.addColorStop(0, 'rgba(66, 211, 230, .28)');
  fill.addColorStop(1, 'rgba(66, 211, 230, 0)');
  ctx.fillStyle = fill; ctx.fill();
  ctx.beginPath();
  hist.forEach((v, i) => {
    const x = hist.length === 1 ? w : (i / (hist.length - 1)) * (w - 4) + 2;
    const y = h - 3 - (Math.max(0, Math.min(1, v / max)) * (h - 6));
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = 'rgba(66, 211, 230, .85)'; ctx.lineWidth = 1.2; ctx.stroke();
}

function initField() {
  const cv = $('land-field');
  if (!cv || !cv.getContext) return;
  const ctx = cv.getContext('2d');
  if (!ctx) return;
  let W = 0, H = 0, DPR = 1, raf = 0, t = 0;
  let stars = [];
  const seed = () => {
    const count = Math.max(18, Math.min(42, Math.round((W / DPR) / 38)));
    stars = Array.from({ length: count }, (_, i) => ({
      x: Math.random(), y: Math.random() * .78,
      r: 0.7 + Math.random() * 1.4,
      vx: (Math.random() - .5) * 0.000055,
      vy: (Math.random() - .5) * 0.00004,
      ph: Math.random() * Math.PI * 2,
      hot: i % 7 === 0,
    }));
  };
  const resize = () => {
    DPR = Math.min(2, window.devicePixelRatio || 1);
    W = cv.width = Math.max(1, Math.floor(window.innerWidth * DPR));
    H = cv.height = Math.max(1, Math.floor(window.innerHeight * DPR));
    cv.style.width = window.innerWidth + 'px';
    cv.style.height = window.innerHeight + 'px';
    seed();
  };
  const draw = (time) => {
    ctx.clearRect(0, 0, W, H);
    const vx = W * 0.5, vy = H * 0.4;
    // perspective floor
    ctx.lineWidth = Math.max(1, DPR * .6);
    for (let i = 0; i <= 12; i++) {
      const k = i / 12;
      const bx = -W * .6 + k * W * 2.2;
      ctx.strokeStyle = 'rgba(66, 211, 230, ' + (0.05 + 0.04 * (1 - k)) + ')';
      ctx.beginPath(); ctx.moveTo(vx, vy); ctx.lineTo(bx, H); ctx.stroke();
    }
    for (let i = 0; i < 7; i++) {
      const k = Math.pow(i / 6, 2.2);
      const y = vy + k * (H - vy);
      ctx.strokeStyle = 'rgba(66, 211, 230, ' + (0.035 + k * 0.085) + ')';
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
    }
    // drifting signal nodes
    const dt = time * 0.001;
    for (const s of stars) {
      if (!reduceMotion) {
        s.x += s.vx * (time ? 16 : 0);
        s.y += s.vy * (time ? 16 : 0);
        if (s.x < -.02) s.x = 1.02; if (s.x > 1.02) s.x = -.02;
        if (s.y < -.02) s.y = .8; if (s.y > .8) s.y = -.02;
      }
      s.px = s.x * W; s.py = s.y * H;
    }
    for (let i = 0; i < stars.length; i++) {
      for (let j = i + 1; j < stars.length; j++) {
        const a = stars[i], b = stars[j];
        const d = Math.hypot(a.px - b.px, a.py - b.py);
        const lim = 150 * DPR;
        if (d < lim) {
          const o = (1 - d / lim) * 0.16;
          ctx.strokeStyle = a.hot || b.hot ? 'rgba(255, 180, 84, ' + o * .8 + ')' : 'rgba(66, 211, 230, ' + o + ')';
          ctx.lineWidth = DPR * .5;
          ctx.beginPath(); ctx.moveTo(a.px, a.py); ctx.lineTo(b.px, b.py); ctx.stroke();
        }
      }
    }
    for (const s of stars) {
      const pulse = 0.55 + 0.45 * Math.sin(t * 1.4 + s.ph);
      ctx.fillStyle = s.hot
        ? 'rgba(255, 180, 84, ' + (0.55 + 0.3 * pulse) + ')'
        : 'rgba(66, 211, 230, ' + (0.25 + 0.35 * pulse) + ')';
      ctx.beginPath(); ctx.arc(s.px, s.py, s.r * DPR, 0, Math.PI * 2); ctx.fill();
    }
    // horizon shimmer
    const g = ctx.createLinearGradient(0, vy - 30 * DPR, 0, vy + 70 * DPR);
    g.addColorStop(0, 'rgba(66, 211, 230, 0)');
    g.addColorStop(.5, 'rgba(66, 211, 230, .05)');
    g.addColorStop(1, 'rgba(66, 211, 230, 0)');
    ctx.fillStyle = g; ctx.fillRect(0, vy - 30 * DPR, W, 100 * DPR);
  };
  const loop = (time) => {
    if (document.hidden) { raf = 0; return; }
    t = time * 0.0002;
    draw(time);
    raf = requestAnimationFrame(loop);
  };
  resize();
  draw(0);
  window.addEventListener('resize', () => { resize(); draw(0); }, { passive: true });
  if (!reduceMotion) {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && !raf) raf = requestAnimationFrame(loop);
    });
    raf = requestAnimationFrame(loop);
  }
}

function initLandingFx() {
  buildHudTicks();
  const clock = $('land-clock');
  const tickClock = () => { if (clock) clock.textContent = new Date().toTimeString().slice(0, 8); };
  tickClock();
  setInterval(tickClock, 1000);
  initField();
  if (reduceMotion) return;
  const hero = document.querySelector('.land-hero');
  if (hero) {
    hero.addEventListener('pointermove', (e) => {
      const r = hero.getBoundingClientRect();
      hero.style.setProperty('--px', ((e.clientX - r.left) / r.width * 2 - 1).toFixed(3));
      hero.style.setProperty('--py', ((e.clientY - r.top) / r.height * 2 - 1).toFixed(3));
    }, { passive: true });
    hero.addEventListener('pointerleave', () => {
      hero.style.setProperty('--px', '0'); hero.style.setProperty('--py', '0');
    }, { passive: true });
  }
  for (const card of document.querySelectorAll('.land-choice')) {
    card.addEventListener('pointermove', (e) => {
      const r = card.getBoundingClientRect();
      card.style.setProperty('--cx', ((e.clientX - r.left) / r.width * 100).toFixed(1) + '%');
      card.style.setProperty('--cy', ((e.clientY - r.top) / r.height * 100).toFixed(1) + '%');
    }, { passive: true });
  }
}

// ------------------------------------------------------------------ Dashboard
function renderDash() {
  const nodes = ui.nodes;
  const pending = ui.pending;
  const rows = fleetRows(nodes, pending);
  const sum = fleetSummary(nodes, pending);
  const set = (id, val) => { const el = $(id); if (el && el.textContent !== val) el.textContent = val; };
  set('lk-online', sum.counts.online + '/' + nodes.length);
  set('lk-cam', sum.camLive + '/' + nodes.length);
  set('lk-screens', sum.screensLive + '/' + nodes.length);
  set('lk-fps', rows.some((r) => !r.pending && r.status === 'online') ? String(sum.totalFps) : '–');
  set('lk-cpu', sum.avgCpu == null ? '–' : sum.avgCpu + '%');
  set('lk-mem', sum.avgMem == null ? '–' : sum.avgMem + '%');
  set('land-health-pct', sum.health + '%');
  set('land-health-sub', sum.counts.online + ' of ' + nodes.length + ' hosts online · ' + sum.counts.pending + ' pending');
  const bar = $('land-health-bar');
  if (bar) bar.style.width = sum.health + '%';
  set('land-hud-pct', sum.health + '%');
  set('land-hud-sub', sum.counts.online + ' of ' + nodes.length + ' online');
  set('hud-online', sum.counts.online + '/' + nodes.length);
  set('hud-cam', sum.camLive + '/' + nodes.length);
  set('hud-fps', rows.some((r) => !r.pending && r.status === 'online') ? String(sum.totalFps) : '–');
  const ring = $('land-hud-ring');
  if (ring) {
    const hp = Math.max(0, Math.min(100, Number(sum.health) || 0));
    ring.style.strokeDashoffset = String(100 - hp);
    ring.style.stroke = hp >= 60 ? 'var(--cyan)' : hp >= 25 ? 'var(--warn)' : 'var(--danger)';
  }
  if (ui.healthHistory[ui.healthHistory.length - 1] !== sum.health) {
    ui.healthHistory.push(sum.health);
    if (ui.healthHistory.length > 48) ui.healthHistory.shift();
    drawSpark();
  }
  for (const tab of DASH_TABS) set('lt-' + tab, String(sum.counts[tab] || 0));
  for (const b of document.querySelectorAll('#land-tabs .dash-tab')) b.classList.toggle('on', b.dataset.tab === ui.tab);
  set('land-updated', 'updated ' + new Date().toTimeString().slice(0, 8));

  const body = $('land-hosts');
  if (!body) return;
  body.textContent = '';
  const shown = filterFleetRows(rows, { tab: ui.tab, query: ui.query });
  const mk = (text) => { const td = document.createElement('td'); td.className = 'mono'; td.textContent = text; return td; };
  const canPair = can(ui.role, 'pair');

  for (const r of shown) {
    const tr = document.createElement('tr');
    tr.className = r.status + (r.pending ? ' pending-row' : '');
    if (!r.pending) tr.dataset.nodeId = r.id;
    const host = document.createElement('td');
    host.textContent = r.name;
    for (const tag of r.tags) {
      const t = document.createElement('span'); t.className = 'dash-tag'; t.textContent = tag;
      host.appendChild(t);
    }
    tr.appendChild(host);
    tr.appendChild(mk(r.ip || '--'));
    const osText = String(r.os || 'unknown').replace(/^win32/, 'Windows').replace(/^linux/, 'Linux').replace(/^darwin/, 'macOS');
    tr.appendChild(mk((r.agentVersion ? 'v' + r.agentVersion + ' · ' : '') + osText.slice(0, 26)));
    const status = document.createElement('td');
    const statusCls = r.status === 'online' ? 'dash-status-on' : (r.pending || r.status === 'reconnecting') ? 'dash-status-warn' : 'dash-status-off';
    const span = document.createElement('span');
    span.className = statusCls;
    span.textContent = r.pending ? 'PENDING' : r.status === 'online' ? 'ACTIVE' : r.status.toUpperCase();
    status.appendChild(span);
    tr.appendChild(status);
    const streams = r.pending ? '--' : (r.camFps > 0 ? r.camFps + ' fps cam' : 'cam off') + ' · ' + (r.screens ? r.screens + (r.screens > 1 ? ' screens' : ' screen') : 'no screen');
    tr.appendChild(mk(streams));
    tr.appendChild(mk(r.cpu == null && r.mem == null ? '--' : (r.cpu == null ? '--' : r.cpu + '%') + ' / ' + (r.mem == null ? '--' : r.mem + '%')));
    tr.appendChild(mk(r.pending ? 'waiting' : r.status === 'online' ? 'now' : r.ago));
    const acts = document.createElement('td');
    const box = document.createElement('div'); box.className = 'dash-acts';
    if (r.pending) {
      const pair = document.createElement('button');
      pair.type = 'button'; pair.className = 'dash-pick'; pair.textContent = canPair ? 'Pair' : 'Needs operator';
      pair.disabled = !canPair; pair.title = canPair ? 'Pair this pending node' : 'Viewers cannot pair nodes';
      pair.addEventListener('click', (e) => { e.stopPropagation(); pairNode(r.id); });
      box.appendChild(pair);
    } else {
      const watch = document.createElement('a');
      watch.className = 'land-act-link';
      watch.textContent = r.status === 'online' ? 'Watch' : 'Open';
      watch.setAttribute('href', consoleHref({ node: r.id }));
      watch.addEventListener('click', (e) => e.stopPropagation());
      box.appendChild(watch);
    }
    acts.appendChild(box);
    tr.appendChild(acts);
    body.appendChild(tr);
  }
  if (!shown.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 8;
    td.innerHTML = rows.length
      ? '<div class="land-empty">No hosts match this filter.</div>'
      : '<div class="land-empty"><b>No nodes yet.</b> Open the RMM console and copy the join link, then run it on a remote PC — the node appears here in seconds.</div>';
    tr.appendChild(td);
    body.appendChild(tr);
  }
  const note = $('land-host-note');
  if (note) {
    note.textContent = ui.connected
      ? 'connected as ' + (ui.operatorName || ui.role) + ' · ' + shown.length + ' of ' + rows.length + ' host' + (rows.length === 1 ? '' : 's')
      : (ui.authNeeded ? 'access token needed' : 'connecting to hub…');
  }
}

function pairNode(nodeId) {
  if (!ui.ws || ui.ws.readyState !== 1) { toast('Not connected to the hub', 'error'); return; }
  ui.ws.send(JSON.stringify({ t: 'claim', nodeId }));
}

function exportCsv() {
  const rows = filterFleetRows(fleetRows(ui.nodes, ui.pending), { tab: ui.tab, query: ui.query });
  if (!rows.length) { toast('Nothing to export', 'error'); return; }
  const blob = new Blob([rowsToCsv(rows)], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'swift-rmm-fleet-' + new Date().toISOString().slice(0, 10) + '.csv';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}

// ------------------------------------------------------------------ Hub link
function connect() {
  if (ui.timer) { clearTimeout(ui.timer); ui.timer = null; }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = proto + '//' + location.host + '/ws' + (token ? '?token=' + encodeURIComponent(token) : '');
  let ws;
  try { ws = new WebSocket(url); } catch { scheduleReconnect(); return; }
  ui.ws = ws;
  setConn('retry', 'connecting');
  ws.addEventListener('open', () => {
    if (ui.ws !== ws) return;
    ui.retry = 0;
    ui.connected = true;
    setConn('on', 'connected');
    ws.send(JSON.stringify({ t: 'hello', role: 'console', name: 'landing' }));
  });
  ws.addEventListener('message', (ev) => {
    if (typeof ev.data !== 'string') return;
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.t === 'roster') {
      ui.nodes = Array.isArray(msg.nodes) ? msg.nodes : [];
      ui.pending = Array.isArray(msg.pending) ? msg.pending : [];
      renderDash();
    } else if (msg.t === 'you') {
      if (msg.role) ui.role = msg.role;
      if (msg.name) ui.operatorName = msg.name;
      renderDash();
    } else if (msg.t === 'claimed') {
      toast('Paired with node — open the console to watch it', 'ok');
    } else if (msg.t === 'error') {
      if (msg.code === 'unauthorized') { showAuth(true, '<strong>Access token rejected.</strong> Paste a valid token for this hub.'); setConn('off', 'token needed'); }
      else toast(msg.message || 'server error', 'error');
    }
  });
  ws.addEventListener('close', () => {
    if (ui.ws !== ws) return;
    ui.connected = false;
    setConn('off', 'reconnecting');
    probe().then((health) => {
      if (ui.ws !== ws) return;
      if (health && health.auth === 'required') {
        showAuth(true, token ? '<strong>Access token rejected.</strong> Paste a valid token for this hub.' : '<strong>This hub needs an access token.</strong> Paste the token you started the server with (or your operator link token).');
        setConn('off', 'token needed');
        return;
      }
      scheduleReconnect();
    }).catch(scheduleReconnect);
  });
  ws.addEventListener('error', () => { /* close follows */ });
}

function scheduleReconnect() {
  const delay = Math.min(8000, 600 * Math.pow(1.6, ui.retry++));
  ui.timer = setTimeout(connect, delay);
}

async function probe() {
  try {
    const r = await fetch('/api/health', { cache: 'no-store', headers: apiHeaders() });
    const j = await r.json();
    if (j && j.ok && j.liveface === false && $('choice-liveface')) $('choice-liveface').hidden = true;
    if (j && j.ok && j.liveface === true && $('choice-liveface')) $('choice-liveface').hidden = false;
    return j && j.ok ? j : null;
  } catch { return null; }
}

async function start() {
  refreshLinks();
  renderSampleCheck();
  renderDash();
  initLandingFx();
  setInterval(() => { if (ui.nodes.length || ui.pending.length) renderDash(); }, 5000);
  setInterval(() => { if (ui.ws && ui.ws.readyState === 1) ui.ws.send(JSON.stringify({ t: 'ping', ts: Date.now() })); }, 20000);

  // Choosing a workspace from the hub is remembered for the next visit.
  document.addEventListener('click', (e) => {
    const el = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!el) return;
    const href = el.getAttribute('href') || '';
    if (href.indexOf('/leads') === 0) { rememberWorkspace('leads'); refreshLinks(); return; }
    if (href.indexOf('/console') !== 0) return;
    rememberWorkspace(/[?&]open=campaigns\b/.test(href) ? 'campaigns' : /[?&]open=checks\b/.test(href) ? 'checks' : 'rmm');
    refreshLinks();
  });
  $('land-tabs').addEventListener('click', (e) => {
    const b = e.target.closest('.dash-tab');
    if (!b) return;
    ui.tab = DASH_TABS.includes(b.dataset.tab) ? b.dataset.tab : 'all';
    renderDash();
  });
  $('land-search').addEventListener('input', (e) => { ui.query = e.target.value; renderDash(); });
  $('land-csv').addEventListener('click', exportCsv);
  $('land-auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const val = $('land-auth-input').value.trim();
    if (!val) return;
    token = val;
    safeSet(TOKEN_KEY, token);
    tokenStored = safeGet(TOKEN_KEY) === token;
    $('land-auth-input').value = '';
    refreshLinks();
    const health = await probe();
    if (health && health.auth === 'required') {
      showAuth(true, '<strong>Token rejected.</strong> Check the token and try again.');
      return;
    }
    showAuth(false);
    if (ui.ws) { try { ui.ws.close(); } catch { /* ignore */ } }
    ui.retry = 0;
    connect();
  });

  const health = await probe();
  if (health && health.auth === 'required') {
    showAuth(true, token ? '<strong>Access token rejected.</strong> Paste a valid token for this hub.' : '<strong>This hub needs an access token.</strong> Paste the token you started the server with (or your operator link token).');
    setConn('off', 'token needed');
    renderDash();
    return;
  }
  if (health) {
    if (health.role) ui.role = health.role;
    if (health.operator) ui.operatorName = health.operator;
  }
  connect();
}

$('land-version').textContent = APP_VERSION;
document.title = APP_NAME + ' // Hub';
start();
