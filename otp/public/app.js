// OTP Grabber dashboard: vanilla ES module, no dependencies.
const $ = (id) => document.getElementById(id);
const state = {
  token: '',
  numbers: [],
  messages: [],
  settings: null,
  providers: {},
  filterNumber: '',
  q: '',
  version: '0.2.0',
  now: Date.now(),
};

// ---- auth token (from ?token= once, then sessionStorage) ----
try {
  const params = new URLSearchParams(location.search);
  const t = params.get('token');
  if (t) {
    sessionStorage.setItem('otp_token', t);
    params.delete('token');
    const qs = params.toString();
    history.replaceState(null, '', location.pathname + (qs ? '?' + qs : '') + location.hash);
  }
  state.token = sessionStorage.getItem('otp_token') || '';
} catch { /* storage blocked */ }

function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (state.token) headers.authorization = 'Bearer ' + state.token;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  return fetch(path, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  }).then(async (res) => {
    let data = {};
    try { data = await res.json(); } catch { /* non json */ }
    if (!res.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  });
}

function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.remove('show'), 2200);
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function copyText(text, label = 'Copied') {
  const done = () => toast(label);
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(String(text)).then(done).catch(() => fallbackCopy(text, done));
  } else fallbackCopy(text, done);
}
function fallbackCopy(text, done) {
  const ta = document.createElement('textarea');
  ta.value = String(text);
  ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); done(); } catch { toast('Copy failed'); }
  ta.remove();
}

function fmtCountdown(ms) {
  if (!(ms > 0)) return '0:00';
  const s = Math.ceil(ms / 1000);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

function fmtTime(ts) {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch { return ''; }
}

function timeAgo(ts) {
  const d = Math.max(0, state.now - ts);
  if (d < 60000) return Math.floor(d / 1000) + 's ago';
  if (d < 3600000) return Math.floor(d / 60000) + 'm ago';
  return Math.floor(d / 3600000) + 'h ago';
}

function otpState(otp) {
  if (!otp) return { active: false, msLeft: 0 };
  const msLeft = Math.max(0, (otp.expiresAt || (otp.receivedAt + 600000)) - state.now);
  return { active: !otp.usedAt && msLeft > 0, msLeft };
}

// ---- rendering ----
function renderChips() {
  $('chip-version').textContent = 'v' + state.version;
  $('chip-pool').textContent = state.numbers.length + (state.numbers.length === 1 ? ' number' : ' numbers');
  const entries = Object.values(state.providers || {});
  const ready = entries.filter((p) => p.configured).map((p) => p.name || p.id);
  $('chip-providers').textContent = ready.length ? ready.join(' + ') + ' on' : 'providers off';
  $('chip-providers').className = 'chip ' + (ready.length ? 'ok' : 'warn');
  const t = state.settings && state.settings.tunnel;
  const pub = state.settings && state.settings.publicUrl;
  const poll = state.settings && state.settings.poll;
  if (poll && poll.enabled && !pub) {
    $('chip-tunnel').textContent = 'poll ' + (poll.intervalMs / 1000) + 's';
    $('chip-tunnel').className = 'chip ' + (poll.lastError ? 'warn' : 'ok');
    $('chip-tunnel').title = poll.lastError ? 'last poll error: ' + poll.lastError : 'polling provider API — no tunnel needed';
  } else {
    $('chip-tunnel').textContent = pub ? 'webhook ' + pub.replace(/^https?:\/\//, '').slice(0, 28) : 'no public url';
    $('chip-tunnel').className = 'chip ' + (pub ? 'ok' : (poll && poll.enabled ? 'ok' : 'warn'));
    $('chip-tunnel').title = t && t.running ? 'tunnel: ' + t.provider + ' ' + t.url : '';
  }
  const f = $('filter-num');
  if (state.filterNumber) { f.hidden = false; f.textContent = 'number: ' + state.filterNumber + ' ×'; }
  else f.hidden = true;
  renderGvChip();
}

function renderGvChip() {
  const gv = state.settings && state.settings.gv;
  const el = $('chip-gv');
  if (!el) return;
  if (!gv) { el.textContent = 'gv off'; el.className = 'chip'; return; }
  if (gv.live) { el.textContent = 'gv live · ' + gv.messages; el.className = 'chip ok'; el.title = 'Google Voice bridge sent ' + gv.messages + ' message' + (gv.messages === 1 ? '' : 's'); return; }
  if (gv.number) { el.textContent = 'gv waiting'; el.className = 'chip warn'; el.title = 'Google Voice number ' + gv.number + ' — run the bridge on voice.google.com'; return; }
  el.textContent = 'gv off'; el.className = 'chip'; el.title = 'Add your Google Voice number in Settings';
}

function renderNumbers() {
  const wrap = $('numbers');
  $('empty').hidden = state.numbers.length > 0;
  wrap.innerHTML = state.numbers.map((n) => {
    const otp = n.otp;
    const st = otpState(otp);
    const selected = state.filterNumber === n.phoneNumber;
    const codeBlock = otp && st.active
      ? '<div class="otp-big"><span class="otp-code" data-code="' + esc(otp.code) + '">' + esc(otp.code) + '</span></div>'
        + '<div class="otp-meta"><span class="live">● live</span><span>' + esc(otp.service || 'SMS') + '</span>'
        + '<span class="countdown" data-expires="' + esc(otp.expiresAt) + '">' + fmtCountdown(st.msLeft) + '</span></div>'
      : '<div class="otp-big"><span class="otp-code stale">' + (otp ? 'expired ' + esc(otp.code) : 'waiting for SMS…') + '</span></div>'
        + '<div class="otp-meta"><span>' + (otp ? 'expired' : 'no code yet') + '</span><span>' + n.messageCount + ' msg</span></div>';
    return '<article class="num-card' + (selected ? ' selected' : '') + '" data-number="' + esc(n.phoneNumber) + '" data-id="' + esc(n.id) + '">'
      + '<div class="num-top"><span class="num-phone">' + esc(n.phoneNumber) + '</span>'
      + '<span class="badge ' + esc(n.provider) + '">' + esc(n.provider) + '</span></div>'
      + '<div class="num-label">' + esc(n.label || 'unlabelled') + '</div>'
      + codeBlock
      + '<div class="num-foot">'
      + (otp && st.active ? '<button class="btn tiny" data-copy-code type="button">Copy code</button>' : '')
      + '<button class="btn tiny ghost" data-sim="' + esc(n.phoneNumber) + '" type="button">Test SMS</button>'
      + '<button class="btn tiny danger" data-release="' + esc(n.id) + '" type="button">Release</button>'
      + '</div></article>';
  }).join('');
}

function renderInbox() {
  const wrap = $('inbox');
  const q = state.q.trim().toLowerCase();
  const rows = state.messages.filter((m) => {
    if (state.filterNumber) {
      const a = String(m.number || '').replace(/\D/g, '');
      const b = String(state.filterNumber).replace(/\D/g, '');
      if (!(a === b || a.endsWith(b) || b.endsWith(a))) return false;
    }
    if (q) {
      const blob = [m.text, m.from, m.service, m.code, m.number].join(' ').toLowerCase();
      if (!blob.includes(q)) return false;
    }
    return true;
  });
  $('inbox-empty').hidden = rows.length > 0;
  $('inbox-empty').textContent = state.messages.length ? 'No messages match this filter.' : 'No messages yet. Codes appear here the moment an SMS hits your webhook.';
  wrap.innerHTML = rows.map((m) => {
    const stale = m.state !== 'active' || m.usedAt;
    const code = m.code
      ? '<span class="msg-code' + (stale ? ' expired' : '') + '" data-code="' + esc(m.code) + '">' + esc(m.code) + '</span>'
      : '';
    return '<div class="msg' + (m.code ? ' otp' : '') + (m.usedAt ? ' used' : '') + '" data-id="' + esc(m.id) + '">'
      + '<div class="msg-time" title="' + esc(fmtTime(m.receivedAt)) + '">' + timeAgo(m.receivedAt) + '</div>'
      + '<div><div class="msg-head"><span class="msg-svc">' + esc(m.service || 'SMS') + '</span>'
      + '<span class="msg-num">' + esc(m.number) + '</span><span class="msg-from">from ' + esc(m.from) + '</span>'
      + (m.provider ? '<span class="badge ' + esc(m.provider) + '">' + esc(m.provider) + '</span>' : '')
      + '</div><div class="msg-text">' + esc(m.text) + '</div></div>'
      + '<div class="msg-side">' + code
      + '<div class="msg-actions">'
      + (m.code ? '<button class="btn tiny" data-copy-code type="button">Copy</button>' : '')
      + (m.code && !m.usedAt ? '<button class="btn tiny ghost" data-used="' + esc(m.id) + '" type="button">Use</button>' : '')
      + '</div></div></div>';
  }).join('');
}

function renderSettings() {
  const s = state.settings;
  if (!s) return;
  if (document.activeElement !== $('set-public-url')) $('set-public-url').value = s.publicUrl || '';
  $('wh-twilio').textContent = s.webhookUrls.twilio || '(set a public URL first)';
  $('wh-telnyx').textContent = s.webhookUrls.telnyx || '(set a public URL first)';
  const t = s.tunnel || {};
  $('tunnel-status').textContent = t.running ? 'tunnel: ' + t.provider + ' on' : (t.error ? 'tunnel: ' + t.error : 'tunnel: off');
  $('tunnel-status').className = 'chip ' + (t.running ? 'ok' : (t.error ? 'warn' : ''));
  $('btn-tunnel-stop').disabled = !t.running;
  renderPoll();
  renderGv();
  const p = s.push || {};
  if (document.activeElement !== $('tg-token')) $('tg-token').placeholder = p.telegram && p.telegram.tokenSet ? '•••••• saved (leave blank to keep)' : 'Bot token (from @BotFather)';
  if (document.activeElement !== $('dc-url')) $('dc-url').placeholder = p.discord && p.discord.urlSet ? '•••••• saved (leave blank to keep)' : 'Channel webhook URL';
  if (!settingsTouched) {
    $('tg-enabled').checked = !!(p.telegram && p.telegram.enabled);
    $('tg-chat').value = (p.telegram && p.telegram.chatId) || '';
    $('dc-enabled').checked = !!(p.discord && p.discord.enabled);
    $('wh-enabled').checked = !!(p.webhook && p.webhook.enabled);
    $('wh-url').value = (p.webhook && p.webhook.url) || '';
  }
}
function renderPoll() {
  const poll = state.settings && state.settings.poll;
  if (!poll) return;
  $('set-poll-enabled').checked = !!poll.enabled;
  const nums = poll.numbers || [];
  const ready = nums.filter((n) => n.configured).length;
  const err = poll.lastError || (nums.find((n) => n.lastError) || {}).lastError || '';
  let text = 'poll: ' + (poll.enabled ? 'every ' + (poll.intervalMs / 1000) + 's' : 'off');
  if (poll.enabled) {
    if (!nums.length) text += ' · no numbers yet';
    else if (!ready) text += ' · provider key missing';
    else if (poll.lastPollAt) text += ' · ' + poll.added + ' caught';
    else text += ' · ' + ready + (ready === 1 ? ' number' : ' numbers') + ' ready';
  }
  if (err) text += ' · ' + err.slice(0, 60);
  $('poll-status').textContent = text;
  $('poll-status').className = 'chip ' + (poll.enabled ? (err ? 'warn' : 'ok') : (poll.enabled ? '' : ''));
  $('poll-status').title = err;
}

function renderGv() {
  const gv = state.settings && state.settings.gv;
  if (!gv) return;
  const input = $('set-gv-number');
  if (input && document.activeElement !== input) input.value = gv.number || '';
  const el = $('gv-status');
  if (el) {
    let text = 'gv: waiting for bridge';
    if (gv.live) text = 'gv: connected · ' + gv.messages + ' msg' + (gv.messages === 1 ? '' : 's');
    else if (!gv.number) text = 'gv: set your number first';
    else if (gv.messages) text = 'gv: idle · ' + gv.messages + ' saved';
    el.textContent = text;
    el.className = 'chip ' + (gv.live ? 'ok' : (gv.number ? 'warn' : ''));
    el.title = gv.lastAt ? 'last bridge post ' + timeAgo(gv.lastAt) : 'no bridge post yet';
  }
}

function gvScriptUrl() {
  const base = location.origin + '/gv-bridge.user.js';
  return state.token ? base + '?token=' + encodeURIComponent(state.token) : base;
}

function gvSnippet() {
  return "fetch('" + gvScriptUrl() + "').then(r=>r.text()).then(t=>eval(t))";
}

let settingsTouched = false;
for (const id of ['tg-enabled', 'tg-token', 'tg-chat', 'dc-enabled', 'dc-url', 'wh-enabled', 'wh-url']) {
  document.addEventListener('change', (e) => { if (e.target && e.target.id === id) settingsTouched = true; });
}

// ---- data loading ----
async function loadAll() {
  try {
    const [health, nums, inbox, settings] = await Promise.all([
      api('/api/health'), api('/api/numbers'), api('/api/inbox?limit=200'), api('/api/settings'),
    ]);
    state.version = health.version || state.version;
    state.providers = health.providers || {};
    state.numbers = nums.numbers || [];
    state.messages = inbox.messages || [];
    state.now = inbox.now || Date.now();
    state.settings = settings.settings || null;
    renderChips(); renderNumbers(); renderInbox(); renderSettings();
  } catch (err) {
    if (/token|401/i.test(err.message)) {
      toast('API token needed — open the dashboard with ?token=…');
      $('chip-providers').textContent = 'auth needed';
      $('chip-providers').className = 'chip warn';
    } else {
      toast('Load failed: ' + err.message);
    }
  }
}

async function syncOwned() {
  try {
    const out = await api('/api/numbers/sync', { method: 'POST' });
    const n = (out.added || []).length;
    toast(n ? 'Imported ' + n + ' number' + (n === 1 ? '' : 's') : 'No new numbers found on your account');
    if (out.errors && out.errors.length) toast('Sync warning — ' + out.errors[0]);
    await Promise.all([refreshNumbers(), refreshSettings()]);
  } catch (err) { toast('Sync failed — ' + err.message); }
}

async function refreshNumbers() {
  try {
    const nums = await api('/api/numbers');
    state.numbers = nums.numbers || [];
    state.providers = nums.providers || state.providers;
    state.now = nums.now || Date.now();
    renderChips(); renderNumbers();
    if (state.filterNumber && !state.numbers.some((n) => n.phoneNumber === state.filterNumber)) {
      state.filterNumber = '';
      renderChips(); renderInbox();
    }
  } catch { /* keep old view */ }
}

async function refreshInbox() {
  try {
    const inbox = await api('/api/inbox?limit=200');
    state.messages = inbox.messages || [];
    state.now = inbox.now || Date.now();
    renderInbox();
  } catch { /* keep old view */ }
}

async function refreshSettings() {
  try {
    const res = await api('/api/settings');
    state.settings = res.settings || null;
    renderChips(); renderSettings();
    if (state.numbers.length) renderNumbers();
  } catch { /* ignore */ }
}

// ---- actions ----
async function simulateSms(number) {
  try {
    const res = await api('/api/sim/inbound', { method: 'POST', body: number ? { number } : {} });
    toast('Test SMS in · code ' + (res.message && res.message.code || '—'));
    await Promise.all([refreshNumbers(), refreshInbox()]);
  } catch (err) { toast('Test SMS failed: ' + err.message); }
}

async function releaseNumber(id) {
  const rec = state.numbers.find((n) => n.id === id);
  const label = rec ? rec.phoneNumber : id;
  if (!confirm('Release ' + label + '? This also releases it at the provider (may stop billing).')) return;
  try {
    await api('/api/numbers/' + encodeURIComponent(id), { method: 'DELETE' });
    toast('Released ' + label);
    if (rec && state.filterNumber === rec.phoneNumber) { state.filterNumber = ''; }
    await Promise.all([refreshNumbers(), refreshInbox(), refreshSettings()]);
  } catch (err) {
    toast('Release failed: ' + err.message);
  }
}

async function markUsed(id) {
  try {
    await api('/api/messages/' + encodeURIComponent(id) + '/used', { method: 'POST', body: {} });
    await Promise.all([refreshNumbers(), refreshInbox()]);
  } catch (err) { toast('Failed: ' + err.message); }
}

async function searchNumbers(e) {
  e.preventDefault();
  const provider = $('rent-provider').value;
  const country = $('rent-country').value.trim().toUpperCase() || 'US';
  const areaCode = $('rent-area').value.trim();
  const label = $('rent-label').value.trim();
  const status = $('rent-status');
  const results = $('rent-results');
  status.className = 'status'; status.textContent = 'Searching ' + provider + '…';
  results.innerHTML = '';
  try {
    const qs = new URLSearchParams({ provider, country, areaCode, limit: '12' });
    const out = await api('/api/numbers/search?' + qs.toString());
    const list = out.available || [];
    if (!list.length) { status.textContent = 'No SMS numbers found for that area code — try another or clear it.'; return; }
    status.textContent = list.length + ' numbers available';
    results.innerHTML = list.map((n) =>
      '<div class="result-row"><span class="num-phone">' + esc(n.phoneNumber) + '</span>'
      + '<span class="where">' + esc([n.locality, n.region, n.country].filter(Boolean).join(', ')) + '</span>'
      + '<button class="btn tiny primary" data-rent="' + esc(n.phoneNumber) + '" data-provider="' + esc(provider) + '" data-country="' + esc(country) + '" data-area="' + esc(areaCode) + '" data-label="' + esc(label) + '" type="button">Rent</button></div>'
    ).join('');
  } catch (err) {
    status.className = 'status err';
    status.textContent = err.message;
  }
}

async function rentNumber(btn) {
  const status = $('rent-status');
  btn.disabled = true;
  status.className = 'status'; status.textContent = 'Renting ' + btn.dataset.rent + '…';
  try {
    const out = await api('/api/numbers', {
      method: 'POST',
      body: {
        provider: btn.dataset.provider, phoneNumber: btn.dataset.rent,
        country: btn.dataset.country, areaCode: btn.dataset.area, label: btn.dataset.label,
      },
    });
    status.className = 'status ok';
    status.textContent = 'Rented ' + out.number.phoneNumber + (out.warnings && out.warnings.length ? ' · ' + out.warnings.join(' ') : '');
    toast('Rented ' + out.number.phoneNumber);
    await Promise.all([refreshNumbers(), refreshSettings()]);
    setTimeout(() => { if (status.textContent.startsWith('Rented')) closeModal('modal-rent'); }, 900);
  } catch (err) {
    status.className = 'status err';
    status.textContent = err.message;
    btn.disabled = false;
  }
}

async function saveSettings() {
  const status = $('settings-status');
  status.className = 'status'; status.textContent = 'Saving…';
  try {
    const res = await api('/api/settings', {
      method: 'PUT',
      body: {
        publicUrl: $('set-public-url').value.trim(),
        gvNumber: $('set-gv-number').value.trim(),
        push: {
          telegram: { enabled: $('tg-enabled').checked, token: $('tg-token').value.trim(), chatId: $('tg-chat').value.trim() },
          discord: { enabled: $('dc-enabled').checked, webhookUrl: $('dc-url').value.trim() },
          webhook: { enabled: $('wh-enabled').checked, url: $('wh-url').value.trim() },
        },
      },
    });
    state.settings = res.settings;
    $('tg-token').value = ''; $('dc-url').value = '';
    settingsTouched = false;
    renderChips(); renderSettings();
    status.className = 'status ok'; status.textContent = 'Saved';
  } catch (err) {
    status.className = 'status err'; status.textContent = err.message;
  }
}

async function downloadGvBridge() {
  try {
    const headers = state.token ? { authorization: 'Bearer ' + state.token } : {};
    const res = await fetch('/gv-bridge.user.js', { headers });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const text = await res.text();
    const url = URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));
    const a = document.createElement('a');
    a.href = url; a.download = 'otp-gv-bridge.user.js';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    toast('Saved otp-gv-bridge.user.js — install it in Tampermonkey');
  } catch (err) { toast('Download failed — ' + err.message); }
}

async function testPush() {
  const status = $('settings-status');
  status.className = 'status'; status.textContent = 'Sending test…';
  try {
    const out = await api('/api/test-push', { method: 'POST', body: {} });
    const ok = (out.results || []).filter((r) => r.ok).map((r) => r.target);
    const bad = (out.results || []).filter((r) => !r.ok).map((r) => r.target + ': ' + r.error);
    status.className = 'status ' + (out.ok ? 'ok' : 'err');
    status.textContent = out.ok ? 'Sent via ' + ok.join(', ') : bad.join(' · ');
  } catch (err) { status.className = 'status err'; status.textContent = err.message; }
}

async function pollNow() {
  const status = $('settings-status');
  if (status) { status.className = 'status'; status.textContent = 'Checking provider for new SMS…'; }
  try {
    const out = await api('/api/poll/tick', { method: 'POST', body: {} });
    if (state.settings) state.settings.poll = out.poll;
    renderPoll(); renderChips();
    const n = (out.poll.numbers || []).length;
    const err = out.poll.lastError || '';
    if (status) {
      status.className = 'status ' + (err ? 'err' : 'ok');
      status.textContent = err ? 'Poll error — ' + err : (n ? 'Checked ' + n + (n === 1 ? ' number' : ' numbers') + ' — ' + out.poll.added + ' caught' : 'No numbers to check yet');
    }
    await Promise.all([refreshNumbers(), refreshInbox()]);
  } catch (err) {
    if (status) { status.className = 'status err'; status.textContent = err.message; }
  }
}

async function tunnelAction(kind) {
  const status = $('settings-status');
  status.className = 'status'; status.textContent = kind === 'start' ? 'Starting tunnel (first run may take a few seconds)…' : 'Stopping tunnel…';
  try {
    const out = await api('/api/tunnel/' + kind, { method: 'POST', body: {} });
    if (kind === 'start' && !out.ok) {
      status.className = 'status err';
      status.textContent = out.error || 'Tunnel failed — install cloudflared or ngrok, or paste a public URL.';
    } else {
      status.className = 'status ok';
      status.textContent = out.ok ? (kind === 'start' ? 'Tunnel up: ' + out.publicUrl : 'Tunnel stopped') : (out.error || 'stopped');
    }
    await refreshSettings();
  } catch (err) { status.className = 'status err'; status.textContent = err.message; }
}

function openModal(id) { $(id).hidden = false; }
function closeModal(id) { $(id).hidden = true; }

// ---- events ----
document.addEventListener('click', (e) => {
  const t = e.target instanceof Element ? e.target : null;
  if (!t) return;
  const closeBtn = t.closest('[data-close]');
  if (closeBtn) { closeModal(closeBtn.dataset.close); return; }
  const copyBtn = t.closest('[data-copy]');
  if (copyBtn) { const el = $(copyBtn.dataset.copy); copyText(el ? el.textContent : '', 'Copied'); return; }
  const copyCode = t.closest('[data-copy-code]');
  if (copyCode) {
    const host = copyCode.closest('[data-code], .num-card, .msg');
    const codeEl = copyCode.closest('.msg, .num-card')?.querySelector('[data-code]');
    const code = codeEl ? codeEl.dataset.code : (host ? host.dataset.code : '');
    if (code) copyText(code, 'Code ' + code + ' copied');
    return;
  }
  const simBtn = t.closest('[data-sim]');
  if (simBtn) { e.stopPropagation(); simulateSms(simBtn.dataset.sim); return; }
  const relBtn = t.closest('[data-release]');
  if (relBtn) { e.stopPropagation(); releaseNumber(relBtn.dataset.release); return; }
  const usedBtn = t.closest('[data-used]');
  if (usedBtn) { markUsed(usedBtn.dataset.used); return; }
  const rentBtn = t.closest('[data-rent]');
  if (rentBtn) { rentNumber(rentBtn); return; }
  const card = t.closest('.num-card');
  if (card && !t.closest('button')) {
    state.filterNumber = state.filterNumber === card.dataset.number ? '' : card.dataset.number;
    renderChips(); renderNumbers(); renderInbox();
    return;
  }
  if (t.id === 'btn-rent') { openModal('modal-rent'); $('rent-status').textContent = ''; $('rent-results').innerHTML = ''; return; }
  if (t.id === 'btn-settings') { settingsTouched = false; openModal('modal-settings'); refreshSettings(); return; }
  if (t.id === 'btn-save-settings') { saveSettings(); return; }
  if (t.id === 'btn-test-push') { testPush(); return; }
  if (t.id === 'btn-sim') { simulateSms(); return; }
  if (t.id === 'btn-poll-now') { pollNow(); return; }
  if (t.id === 'btn-gv-open') { window.open('https://voice.google.com/', '_blank', 'noopener'); return; }
  if (t.id === 'btn-gv-copy') { copyText(gvSnippet(), 'Snippet copied — paste it in the Voice tab console'); return; }
  if (t.id === 'btn-gv-download') { downloadGvBridge(); return; }
  if (t.id === 'btn-sync') { syncOwned(); return; }
  if (t.id === 'btn-tunnel-start') { tunnelAction('start'); return; }
  if (t.id === 'btn-tunnel-stop') { tunnelAction('stop'); return; }
  if (t.id === 'filter-num') { state.filterNumber = ''; renderChips(); renderNumbers(); renderInbox(); return; }
  if (t.classList.contains('modal')) { t.hidden = true; return; }
  if (t.id === 'inbox-q') return;
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { for (const id of ['modal-rent', 'modal-settings']) if (!$(id).hidden) closeModal(id); }
});
$('rent-form').addEventListener('submit', searchNumbers);
$('set-poll-enabled').addEventListener('change', async (e) => {
  try {
    const out = await api('/api/poll', { method: 'POST', body: { enabled: e.target.checked } });
    if (state.settings) state.settings.poll = out.poll;
    renderPoll(); renderChips();
    toast(out.poll.enabled ? 'Polling on' : 'Polling off');
  } catch (err) { toast('Poll toggle failed — ' + err.message); e.target.checked = !e.target.checked; }
});
$('inbox-q').addEventListener('input', (e) => { state.q = e.target.value; renderInbox(); });

// ---- live updates ----
function connectEvents() {
  if (typeof EventSource === 'undefined') return;
  const qs = state.token ? '?token=' + encodeURIComponent(state.token) : '';
  let es;
  try { es = new EventSource('/api/events' + qs); } catch { return; }
  const refresh = () => { refreshNumbers(); refreshInbox(); };
  es.addEventListener('message', refresh);
  es.addEventListener('otp', refresh);
  es.addEventListener('used', refresh);
  es.addEventListener('number', () => { refreshNumbers(); refreshSettings(); });
  es.addEventListener('settings', () => refreshSettings());
  es.addEventListener('gv', (ev) => {
    try {
      const d = JSON.parse(ev.data);
      if (!state.settings || !d) return;
      state.settings.gv = d;
      renderGvChip(); renderGv();
    } catch { /* ignore */ }
  });
  es.addEventListener('poll', (ev) => {
    try {
      const d = JSON.parse(ev.data);
      if (!state.settings || !d) return;
      state.settings.poll = d;
      renderPoll(); renderChips();
    } catch { /* ignore */ }
  });
  es.addEventListener('push', (ev) => {
    try {
      const d = JSON.parse(ev.data);
      const bad = (d.results || []).filter((r) => !r.ok).map((r) => r.target + ': ' + r.error);
      if (bad.length) toast('Push failed — ' + bad.join(' · '));
    } catch { /* ignore */ }
  });
  es.onerror = () => { /* browser retries automatically */ };
}

function tick() {
  state.now = Date.now();
  for (const el of document.querySelectorAll('.countdown[data-expires]')) {
    const ms = Number(el.dataset.expires) - state.now;
    if (ms <= 0) { refreshNumbers(); return; }
    el.textContent = fmtCountdown(ms);
  }
}

loadAll().then(() => {
  document.body.dataset.ready = '1';
  connectEvents();
  setInterval(tick, 1000);
  setInterval(() => { refreshNumbers(); refreshInbox(); }, 15000);
  setInterval(() => { refreshSettings(); }, 15000);
});

// test hooks
export const __test = { otpState, fmtCountdown, esc };
