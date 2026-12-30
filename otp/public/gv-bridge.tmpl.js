// ==UserScript==
// @name         OTP Grabber · Google Voice bridge
// @namespace    otp-grabber.local
// @version      0.3.0
// @description  Posts new Google Voice SMS to your local OTP Grabber dashboard (cards, long-poll API, push). Login stays in your browser.
// @match        https://voice.google.com/*
// @grant        GM_xmlhttpRequest
// @connect      *
// @run-at       document-idle
// ==/UserScript==
// Also works pasted into the voice.google.com DevTools console (no extension needed).
(function () {
  'use strict';
  var CONFIG = __OTP_CONFIG__;
  if (window.__otpGvBridge && typeof window.__otpGvBridge.stop === 'function') {
    try { window.__otpGvBridge.stop(); } catch (e) { /* replace old instance */ }
  }
  var sent = {};
  var runtime = { running: true, lastSend: 0, sentCount: 0, lastError: '', timer: null, version: '0.3.0' };

  function clean(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }
  function hash(s) {
    var h = 5381;
    for (var i = 0; i < s.length; i++) h = ((h * 33) + s.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }
  function isOutgoing(el) {
    var cls = typeof el.className === 'string' ? el.className : (el.getAttribute && el.getAttribute('class')) || '';
    var dir = (el.getAttribute && (el.getAttribute('data-direction') || el.getAttribute('data-is-outgoing') || el.getAttribute('data-outgoing'))) || '';
    var blob = cls + ' ' + dir;
    if (/(^|[\s_-])(out|outgoing|sent|sent-message|self)([\s_-]|$)/i.test(blob)) return true;
    var aria = (el.getAttribute && el.getAttribute('aria-label')) || '';
    if (/\b(sent by you|you sent|outgoing)\b/i.test(aria)) return true;
    return false;
  }
  function telFrom(el) {
    if (!el) return '';
    var scope = (el.closest && (el.closest('gv-thread, [data-thread], gv-conversation, .thread, [role="main"]') || el)) || el;
    var a = null;
    try { a = (el.querySelector && el.querySelector('a[href^="tel:"]')) || (scope.querySelector && scope.querySelector('a[href^="tel:"]')); } catch (e) { a = null; }
    if (a) return String(a.getAttribute('href') || '').replace(/^tel:/i, '').trim();
    var attr = el.getAttribute && (el.getAttribute('data-phone-number') || el.getAttribute('data-sender') || el.getAttribute('data-from'));
    if (attr) return String(attr).trim();
    var m = clean(el.textContent).match(/\+?\d[\d\s().-]{8,}\d/);
    return m ? m[0].trim() : '';
  }

  // Read the page: known message containers first, then a tolerant deepest-text scan for the conversation pane.
  function collect() {
    var out = [];
    var seen = {};
    function add(from, text, seed) {
      var t = clean(text);
      if (!t || t.length < 2 || t.length > 1000) return;
      var base = String(seed || hash(String(from || '') + '|' + t));
      var id = base;
      var n = 1;
      while (seen[id]) { n += 1; id = base + '-' + n; }
      seen[id] = true;
      out.push({ id: id, from: clean(from || ''), text: t, at: Date.now() });
    }
    var selectors = ['gv-message-item', '[data-message-id]', '[data-message-item]', '[class*="message-item"]', '[class*="message-bubble"]'];
    for (var s = 0; s < selectors.length; s++) {
      var els = [];
      try { els = Array.prototype.slice.call(document.querySelectorAll(selectors[s])); } catch (e) { els = []; }
      if (!els.length) continue;
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        if (isOutgoing(el)) continue;
        var text = el.innerText || el.textContent || '';
        var mid = (el.getAttribute && (el.getAttribute('data-message-id') || el.getAttribute('data-id'))) || '';
        add(telFrom(el), text, mid ? 'gv-' + mid : '');
      }
      if (out.length) return out;
    }
    var scope = document.querySelector('main, [role="main"], gv-conversation, gv-thread, .conversation') || document.body;
    if (!scope) return out;
    var from = telFrom(scope) || '';
    var all = [];
    try { all = Array.prototype.slice.call(scope.querySelectorAll('*')); } catch (e) { all = []; }
    for (var k = 0; k < all.length; k++) {
      var node = all[k];
      if (node.children && node.children.length > 6) continue;
      var txt = clean(node.textContent);
      if (txt.length < 4 || txt.length > 600) continue;
      if (/^\d{1,2}:\d{2}(\s?[ap]m)?$/i.test(txt)) continue;
      if (!/[a-z]{2,}/i.test(txt)) continue;
      // Phone numbers are not codes: mask number-like runs before probing for a 4–8 digit code.
      var probe = txt.replace(/\+?\d[\d\s().-]{7,}\d/g, ' ');
      if (!/\d{4,8}/.test(probe) && !/\b(code|otp|passcode|verification)\b/i.test(probe)) continue;
      if (node.closest && node.closest('a[href^="tel:"]')) continue;
      var inner = node.querySelectorAll ? node.querySelectorAll('*') : [];
      var duplicateChild = false;
      for (var c = 0; c < inner.length; c++) {
        if (clean(inner[c].textContent) === txt) { duplicateChild = true; break; }
      }
      if (duplicateChild) continue;
      if (isOutgoing(node)) continue;
      add(from, txt, '');
    }
    // Keep the fullest copy of each message (an outer block holds the whole SMS, its child holds a fragment).
    return out.filter(function (m) {
      return !out.some(function (o) { return o !== m && o.text.length > m.text.length && o.text.indexOf(m.text) !== -1; });
    });
  }

  function badge() {
    var el = document.getElementById('otp-gv-badge');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'otp-gv-badge';
    el.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;font:11px/1.45 ui-monospace,Consolas,monospace;background:#0b1220;color:#7bf;border:1px solid #2b4a66;border-radius:4px;padding:5px 9px;max-width:320px;opacity:.94;box-shadow:0 4px 18px rgba(0,0,0,.35);';
    (document.body || document.documentElement).appendChild(el);
    return el;
  }
  function setBadge(kind, detail) {
    var el = badge();
    var colors = { ok: '#55e6a5', wait: '#7f94ad', err: '#ff6b7a' };
    el.style.color = colors[kind] || '#7bf';
    el.textContent = 'OTP bridge · ' + detail;
  }

  function post(url, body) {
    var headers = { 'content-type': 'application/json' };
    if (CONFIG.token) headers.authorization = 'Bearer ' + CONFIG.token;
    if (typeof GM_xmlhttpRequest === 'function') {
      return new Promise(function (resolve, reject) {
        GM_xmlhttpRequest({
          method: 'POST', url: url, headers: headers, data: JSON.stringify(body),
          onload: function (r) {
            if (r.status < 200 || r.status >= 300) { reject(new Error('HTTP ' + r.status)); return; }
            try { resolve(JSON.parse(r.responseText)); } catch (e) { reject(e); }
          },
          onerror: function () { reject(new Error('network')); },
          ontimeout: function () { reject(new Error('timeout')); },
        });
      });
    }
    return fetch(url, { method: 'POST', mode: 'cors', headers: headers, body: JSON.stringify(body) }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    });
  }

  function tick() {
    if (!runtime.running) return;
    var all = [];
    try { all = collect(); } catch (e) { all = []; }
    var fresh = all.filter(function (m) { return !sent[m.id]; });
    var step = fresh.length
      ? post(CONFIG.base + '/api/gv/ingest', { messages: fresh }).then(function (out) {
          for (var i = 0; i < fresh.length; i++) sent[fresh[i].id] = Date.now();
          runtime.sentCount += fresh.length;
          runtime.lastSend = Date.now();
          runtime.lastError = '';
          var codes = (out.results || []).map(function (r) { return r.code; }).filter(Boolean);
          var added = Number(out.added) || 0;
          setBadge('ok', 'sent ' + fresh.length + (added ? ' · +' + added + ' new' : ' · already seen') + (codes.length ? ' · code ' + codes[codes.length - 1] : ''));
        })
      : Promise.resolve().then(function () {
          setBadge('wait', 'watching · ' + Object.keys(sent).length + ' sent' + (CONFIG.token ? '' : ' · OTP_API_TOKEN missing'));
        });
    step.catch(function (err) {
      runtime.lastError = String((err && err.message) || err);
      setBadge('err', 'server unreachable (' + runtime.lastError + ') — is OTP Grabber running on ' + CONFIG.base + '?');
    }).then(function () {
      if (runtime.running) runtime.timer = setTimeout(tick, CONFIG.pollMs || 2000);
    });
  }

  runtime.stop = function () { runtime.running = false; clearTimeout(runtime.timer); };
  runtime.collect = collect;
  runtime.pushNow = function () { runtime.running = true; clearTimeout(runtime.timer); tick(); };
  window.__otpGvBridge = runtime;
  setBadge('wait', 'starting…');
  tick();
})();
