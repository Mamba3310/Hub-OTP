// LiveFace (live face swap + voice stage) inside the Hub: links, capabilities and the sign-in gate.
// No Node-only imports here so the console bundle can include it.

import { can } from './roles.js';

export const LIVEFACE_PREFIX = '/liveface';
export const LIVEFACE_GRANT_COOKIE = 'lf_grant';
export const LIVEFACE_GRANT_TTL_MS = 12 * 60 * 60 * 1000;

// Per-token LiveFace overrides: { stage?: boolean, obs?: boolean }. Null means "use the role default".
export function normalizeLivefaceAccess(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const out = {};
  if (typeof input.stage === 'boolean') out.stage = input.stage;
  if (typeof input.obs === 'boolean') out.obs = input.obs;
  return Object.keys(out).length ? out : null;
}

// Capability map for the embedded stage, derived from the shared operator roles and the
// operator's optional per-token LiveFace toggles:
//   view    open the stage, pick faces/voices/backgrounds, record, share
//   control drive OBS (set up scene, start/stop virtual camera) — operator and admin
//   admin   admin-only LiveFace actions
export function livefaceCaps(role, access) {
  const roleView = can(role, 'view');
  const roleControl = can(role, 'control');
  const a = access && typeof access === 'object' ? access : {};
  const view = typeof a.stage === 'boolean' ? a.stage && roleView : roleView;
  const obs = typeof a.obs === 'boolean' ? a.obs : roleControl;
  return { view, control: view && obs && roleControl, admin: can(role, 'admin') };
}

function trimBase(base) {
  return String(base || '').replace(/\/+$/, '');
}

// Console / landing link to LiveFace carrying an operator or master token.
export function livefaceLink(base, token) {
  const origin = trimBase(base);
  const raw = String(token || '');
  return origin + LIVEFACE_PREFIX + '/' + (raw ? '?token=' + encodeURIComponent(raw) : '');
}

// Stage link (clean 16:9 window / OBS browser source) for a token or signed grant.
export function livefaceStageLink(base, token) {
  const origin = trimBase(base);
  const raw = String(token || '');
  return origin + LIVEFACE_PREFIX + '/?stage=1' + (raw ? '&token=' + encodeURIComponent(raw) : '');
}

export function isLivefaceApi(pathname) {
  return String(pathname || '').startsWith(LIVEFACE_PREFIX + '/api/');
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const key = part.slice(0, i).trim();
    if (!key) continue;
    const val = part.slice(i + 1).trim();
    try { out[key] = decodeURIComponent(val); } catch { out[key] = val; }
  }
  return out;
}

function escapeHtml(text) {
  return String(text == null ? '' : text).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

// Polls ./api/session while the stage is switched off for this token and reopens itself when
// an admin turns it back on (the session endpoint still answers 200 with caps.view=false).
const STAGE_OFF_SCRIPT = '<script>(function(){' +
  'var b=document.getElementById("recheck"),m=document.getElementById("recheck-msg"),busy=false;' +
  'function check(){if(busy)return;busy=true;' +
  'fetch("./api/session",{cache:"no-store",credentials:"same-origin"}).then(function(r){return r.ok?r.json():null;}).then(function(j){' +
  'if(j&&j.ok&&j.caps&&j.caps.view){location.reload();return;}' +
  'if(m)m.textContent="still off — checking again…";}).catch(function(){}).then(function(){busy=false;});}' +
  'if(b)b.addEventListener("click",check);setInterval(check,3000);})();</script>';

// Shown when someone opens /liveface/ without a valid Hub token or session, or while the
// token's LiveFace Stage access is switched off (stageOff: auto-rechecks until re-enabled).
export function livefaceGatePage({ error = '', stageOff = false } = {}) {
  const msg = error ? '<p class="err" role="alert">' + escapeHtml(error) + '</p>' : '';
  const retry = stageOff
    ? '\n<p>Turn <b>Stage</b> back on for this token under <b>Operators</b> in the Hub console. This page checks again every 3 seconds and opens by itself.</p>' +
      '\n<div class="retry"><button type="button" id="recheck">Check again</button><small id="recheck-msg"></small></div>' + STAGE_OFF_SCRIPT
    : '';
  return '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>LiveFace — Hub sign-in</title>\n<style>' +
    'body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0e13;color:#e6edf3;font:15px/1.5 system-ui,Segoe UI,sans-serif}' +
    '.box{width:min(92vw,420px);padding:28px;border:1px solid #263040;border-radius:14px;background:#11161f}' +
    'h1{margin:0 0 6px;font-size:20px;letter-spacing:.04em}small{color:#8b98a9}p{color:#b6c2d1}' +
    'form{display:flex;gap:8px;margin-top:16px}input{flex:1;padding:10px 12px;border-radius:8px;border:1px solid #334155;background:#0b0e13;color:#e6edf3}' +
    'button{padding:10px 16px;border-radius:8px;border:0;background:#3b82f6;color:#fff;font-weight:600;cursor:pointer}.err{color:#f87171}' +
    '.retry{display:flex;align-items:center;gap:10px;margin-top:12px}.retry small{color:#8b98a9}' +
    '</style>\n</head>\n<body>\n<div class="box">\n<h1>LIVEFACE</h1>\n<small>HUB ACCESS</small>' + msg +
    '\n<p>Paste your Hub operator token (or open LiveFace from the Hub console, which passes it for you).</p>' +
    '\n<form method="get" action="/liveface/" autocomplete="off"><input type="password" name="token" placeholder="Access token" spellcheck="false" aria-label="Access token" autofocus><button type="submit">Open</button></form>' + retry +
    '\n</div>\n</body>\n</html>\n';
}
