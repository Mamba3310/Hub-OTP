// Max Sender campaign engine: persisted campaigns, parallel workers, webhook/sandbox transport.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { SENDER_PRESETS, normalizeSender, normalizeCampaign, validateCampaign, campaignStats, campaignSummary, renderMessage, parseRecipients, isEmail, validateRecipient, verifyUnsubToken, classifyFailure, unsubscribeUrl, unsubToken, REAL_TRANSPORTS } from '../shared/campaigns.js';
import { smtpDeliver, buildMimeMessage } from './smtp.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const LOG_LIMIT = 400;

function cleanId() {
  return 'cmp_' + crypto.randomBytes(6).toString('hex');
}

function normalizeStoredRecipient(r) {
  const email = String((r && r.email) || '').trim().toLowerCase();
  const status = ['queued', 'sending', 'sent', 'failed', 'skipped'].includes(r && r.status) ? r.status : 'queued';
  return {
    email,
    name: String((r && r.name) || '').slice(0, 120),
    first_name: String((r && r.first_name) || '').slice(0, 80),
    last_name: String((r && r.last_name) || '').slice(0, 80),
    company: String((r && r.company) || '').slice(0, 120),
    fields: (r && r.fields && typeof r.fields === 'object') ? r.fields : { email },
    status: status === 'sending' ? 'queued' : status,
    attempts: Number(r && r.attempts) || 0,
    error: String((r && r.error) || '').slice(0, 200),
    sentAt: Number(r && r.sentAt) || 0,
  };
}

export class CampaignEngine {
  constructor({ file = '', fetchImpl = globalThis.fetch, sandboxLatencyMs = 0, now = () => Date.now(), smtpImpl = smtpDeliver } = {}) {
    this.file = file || '';
    this.fetchImpl = fetchImpl;
    this.sandboxLatencyMs = Math.max(0, Number(sandboxLatencyMs) || 0);
    this.now = now;
    this.smtpImpl = smtpImpl;
    this.campaigns = [];
    this.suppressed = [];
    this.secret = crypto.randomBytes(8).toString('hex');
    this.runtime = new Map();
    this.schedules = new Map();
    this.flushTimer = null;
    this._load();
  }

  _load() {
    if (!this.file) return;
    let raw;
    try { raw = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { return; }
    const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.campaigns) ? raw.campaigns : []);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      if (Array.isArray(raw.suppressed)) this.suppressed = raw.suppressed.map((x) => ({ email: String((x && x.email) || x || '').trim().toLowerCase(), at: Number((x && x.at) || 0) || this.now(), reason: String((x && x.reason) || 'unsubscribed').slice(0, 80) })).filter((x) => isEmail(x.email));
      if (typeof raw.secret === 'string' && raw.secret) this.secret = raw.secret;
    }
    const now = this.now();
    for (const item of list) {
      if (!item || typeof item !== 'object' || !item.id) continue;
      const base = normalizeCampaign(item);
      const status = ['draft', 'sending', 'paused', 'done', 'cancelled'].includes(item.status) ? item.status : 'draft';
      const recs = Array.isArray(item.recipients) && item.recipients.length
        ? item.recipients.map(normalizeStoredRecipient).filter((r) => isEmail(r.email))
        : base.recipients.map((r) => normalizeStoredRecipient(r));
      const c = {
        id: String(item.id),
        name: base.name || item.name || 'Untitled campaign',
        fromName: base.fromName,
        fromEmail: base.fromEmail,
        subject: base.subject,
        body: base.body,
        transport: base.transport,
        webhookUrl: base.webhookUrl,
        replyTo: base.replyTo || '',
        provider: base.provider || normalizeCampaign({}).provider,
        scheduleAt: base.scheduleAt || 0,
        domainLimit: base.domainLimit || 0,
        appendUnsub: base.appendUnsub !== false,
        unsubscribeBase: typeof item.unsubscribeBase === 'string' ? item.unsubscribeBase : '',
        sender: normalizeSender(item.sender),
        recipients: recs,
        status,
        createdAt: Number(item.createdAt) || now,
        updatedAt: Number(item.updatedAt) || now,
        startedAt: Number(item.startedAt) || 0,
        finishedAt: Number(item.finishedAt) || 0,
        log: Array.isArray(item.log) ? item.log.slice(-LOG_LIMIT) : [],
      };
      if (c.status === 'sending') {
        c.status = 'paused';
        c.log.push({ at: now, to: '', status: 'paused', detail: 'hub restarted mid-campaign · press Resume' });
        if (c.log.length > LOG_LIMIT) c.log.splice(0, c.log.length - LOG_LIMIT);
      }
      this.campaigns.push(c);
    }
  }

  _find(id) {
    return this.campaigns.find((c) => c.id === id) || null;
  }

  _rt(id) {
    let rt = this.runtime.get(id);
    if (!rt) { rt = { pumping: false }; this.runtime.set(id, rt); }
    return rt;
  }

  _log(c, to, status, detail) {
    c.log.push({ at: this.now(), to: to || '', status, detail: String(detail == null ? '' : detail).slice(0, 240) });
    if (c.log.length > LOG_LIMIT) c.log.splice(0, c.log.length - LOG_LIMIT);
  }

  _scheduleFlush() {
    if (!this.file || this.flushTimer) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flush(); }, 150);
    if (this.flushTimer.unref) this.flushTimer.unref();
  }

  flush() {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      const payload = JSON.stringify({ campaigns: this.campaigns, suppressed: this.suppressed, secret: this.secret });
      fs.writeFileSync(tmp, payload, 'utf8');
      try { fs.renameSync(tmp, this.file); } catch { fs.writeFileSync(this.file, payload, 'utf8'); }
    } catch { /* disk full or unwritable: the in-memory campaign keeps going */ }
  }

  dispose() {
    this.flush();
    for (const rt of this.runtime.values()) rt.pumping = false;
    for (const t of this.schedules.values()) clearTimeout(t);
    this.schedules.clear();
  }

  suppression() {
    return this.suppressed.slice().sort((a, b) => (b.at || 0) - (a.at || 0)).map((x) => ({ ...x }));
  }

  isSuppressed(email) {
    const key = String(email || '').trim().toLowerCase();
    return this.suppressed.some((x) => x.email === key);
  }

  suppress(email, reason = 'unsubscribed') {
    const key = String(email || '').trim().toLowerCase();
    if (!isEmail(key)) return { ok: false, error: 'Not a valid email address' };
    if (!this.isSuppressed(key)) {
      this.suppressed.push({ email: key, at: this.now(), reason: String(reason || 'unsubscribed').slice(0, 80) });
      this.flush();
    }
    return { ok: true, email: key, count: this.suppressed.length };
  }

  unsuppress(email) {
    const key = String(email || '').trim().toLowerCase();
    const before = this.suppressed.length;
    this.suppressed = this.suppressed.filter((x) => x.email !== key);
    if (this.suppressed.length !== before) this.flush();
    return { ok: true, removed: before - this.suppressed.length, count: this.suppressed.length };
  }

  replaceSuppression(emails) {
    const list = Array.isArray(emails) ? emails : String(emails == null ? '' : emails).split(/[\s,;]+/);
    const now = this.now();
    const seen = new Set();
    const next = [];
    for (const item of list) {
      const key = String(item || '').trim().toLowerCase();
      if (!isEmail(key) || seen.has(key)) continue;
      seen.add(key);
      const prev = this.suppressed.find((x) => x.email === key);
      next.push({ email: key, at: prev ? prev.at : now, reason: prev ? prev.reason : 'manual' });
    }
    this.suppressed = next;
    this.flush();
    return { ok: true, count: this.suppressed.length };
  }

  unsubscribe(email, token) {
    const key = String(email || '').trim().toLowerCase();
    if (!verifyUnsubToken(key, token, this.secret)) return { ok: false, error: 'Invalid or expired unsubscribe link' };
    const r = this.suppress(key, 'unsubscribed');
    return { ...r, email: key };
  }

  downloadUnsubUrl(email) {
    const key = String(email || '').trim().toLowerCase();
    return '/unsubscribe?e=' + encodeURIComponent(key) + '&t=' + unsubToken(key, this.secret);
  }

  list() {
    return this.campaigns
      .slice()
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map(campaignSummary);
  }

  get(id) {
    const c = this._find(id);
    if (!c) return null;
    return { ...c, stats: campaignStats(c, this.now()) };
  }

  save(input = {}) {
    const raw = input && typeof input === 'object' ? input : {};
    const normalized = normalizeCampaign(raw);
    const now = this.now();
    let c = normalized.id ? this._find(normalized.id) : null;
    if (c && c.status === 'sending') {
      return { ok: false, error: 'Pause the campaign before editing', code: 'busy' };
    }
    const isNew = !c;
    if (!c) {
      let id = normalized.id || cleanId();
      while (this._find(id)) id = cleanId();
      c = {
        id, name: '', fromName: '', fromEmail: '', subject: '', body: '',
        transport: 'sandbox', webhookUrl: '', sender: normalizeSender(),
        replyTo: '', provider: normalized.provider, scheduleAt: 0, domainLimit: 0, appendUnsub: true, unsubscribeBase: '',
        recipients: [], status: 'draft', createdAt: now, updatedAt: now,
        startedAt: 0, finishedAt: 0, log: [],
      };
      this.campaigns.unshift(c);
    }
    c.name = normalized.name;
    c.fromName = normalized.fromName;
    c.fromEmail = normalized.fromEmail;
    c.subject = normalized.subject;
    c.body = normalized.body;
    c.transport = normalized.transport;
    c.webhookUrl = normalized.webhookUrl;
    c.replyTo = normalized.replyTo;
    c.provider = normalized.provider;
    c.scheduleAt = normalized.scheduleAt;
    c.domainLimit = normalized.domainLimit;
    c.appendUnsub = normalized.appendUnsub;
    c.sender = normalizeSender(normalized.sender);
    if ('recipients' in raw || 'recipientsText' in raw) {
      c.recipients = normalized.recipients.map((r) => ({
        ...r, status: 'queued', attempts: 0, error: '', sentAt: 0,
      }));
      c.log = [];
    }
    c.status = 'draft';
    c.startedAt = 0;
    c.finishedAt = 0;
    c.updatedAt = now;
    this.flush();
    return { ok: true, created: isNew, campaign: this.get(c.id) };
  }

  start(id, options = {}) {
    const c = this._find(id);
    if (!c) return { ok: false, error: 'Campaign not found', code: 'not_found' };
    if (options && options.sender) c.sender = normalizeSender(options.sender);
    if (options && options.baseUrl) c.unsubscribeBase = String(options.baseUrl).replace(/\/+$/, '');
    if (c.status === 'paused') return this.resume(id);
    if (c.status === 'sending') return { ok: true, campaign: this.get(id) };
    if (c.status === 'scheduled') { this._clearSchedule(id); c.status = 'draft'; }
    const check = validateCampaign({ ...c, recipients: c.recipients });
    if (!check.ok) return { ok: false, error: check.errors[0].message, errors: check.errors, code: 'invalid' };
    c.fromName = check.campaign.fromName;
    c.fromEmail = check.campaign.fromEmail;
    c.replyTo = check.campaign.replyTo;
    c.transport = check.campaign.transport;
    c.webhookUrl = check.campaign.webhookUrl;
    c.provider = check.campaign.provider;
    c.domainLimit = check.campaign.domainLimit;
    c.appendUnsub = check.campaign.appendUnsub;
    c.scheduleAt = check.campaign.scheduleAt;
    const wantDelay = !(options && options.now) && c.scheduleAt && c.scheduleAt > this.now() + 500;
    if (wantDelay) {
      c.status = 'scheduled';
      c.updatedAt = this.now();
      this._log(c, '', 'scheduled', 'starts ' + new Date(c.scheduleAt).toISOString());
      this._armSchedule(c);
      this.flush();
      return { ok: true, scheduled: true, campaign: this.get(id) };
    }
    if (!c.recipients.some((r) => r.status === 'queued')) {
      if (c.recipients.some((r) => r.status === 'failed')) {
        for (const r of c.recipients) if (r.status === 'failed') { r.status = 'queued'; r.attempts = 0; r.error = ''; }
      } else {
        return { ok: false, error: 'No queued recipients — add a new list or duplicate the campaign', code: 'empty' };
      }
    }
    const now = this.now();
    c.status = 'sending';
    if (!c.startedAt) c.startedAt = now;
    c.finishedAt = 0;
    c.updatedAt = now;
    this._log(c, '', 'start', 'MAX SENDER packet: ' + c.sender.workers + ' workers · batch ' + c.sender.batchSize + ' · delay ' + c.sender.delayMs + 'ms · ' + c.transport);
    this.flush();
    this._pump(c);
    return { ok: true, campaign: this.get(id) };
  }

  _clearSchedule(id) {
    const t = this.schedules.get(id);
    if (t) { clearTimeout(t); this.schedules.delete(id); }
  }

  _armSchedule(c) {
    this._clearSchedule(c.id);
    const delay = Math.max(0, Math.min(0x7fffffff, (c.scheduleAt || 0) - this.now()));
    const t = setTimeout(() => {
      this.schedules.delete(c.id);
      const cur = this._find(c.id);
      if (!cur || cur.status !== 'scheduled') return;
      if (cur.scheduleAt > this.now() + 500) { this._armSchedule(cur); return; }
      cur.status = 'draft';
      const out = this.start(cur.id, { now: true });
      if (!out.ok && out.error) this._log(cur, '', 'failed', 'scheduled start failed: ' + out.error);
    }, delay);
    if (t.unref) t.unref();
    this.schedules.set(c.id, t);
  }

  pause(id) {
    const c = this._find(id);
    if (!c) return { ok: false, error: 'Campaign not found', code: 'not_found' };
    if (c.status === 'scheduled') {
      this._clearSchedule(id);
      c.status = 'draft';
      c.updatedAt = this.now();
      this._log(c, '', 'paused', 'schedule cancelled');
      this.flush();
      return { ok: true, campaign: this.get(id) };
    }
    if (c.status !== 'sending') return { ok: true, campaign: this.get(id) };
    c.status = 'paused';
    c.updatedAt = this.now();
    this._log(c, '', 'paused', 'queue paused; in-flight sends finish');
    this.flush();
    return { ok: true, campaign: this.get(id) };
  }

  resume(id, options = {}) {
    const c = this._find(id);
    if (!c) return { ok: false, error: 'Campaign not found', code: 'not_found' };
    if (options && options.baseUrl) c.unsubscribeBase = String(options.baseUrl).replace(/\/+$/, '');
    if (c.status === 'sending') return { ok: true, campaign: this.get(id) };
    if (c.status !== 'paused') return { ok: false, error: 'Campaign is not paused', code: 'state' };
    if (!c.recipients.some((r) => r.status === 'queued' || r.status === 'sending')) {
      this._finish(c);
      return { ok: true, campaign: this.get(id) };
    }
    c.status = 'sending';
    c.updatedAt = this.now();
    this._log(c, '', 'resumed', 'workers back on the queue');
    this.flush();
    this._pump(c);
    return { ok: true, campaign: this.get(id) };
  }

  retry(id) {
    const c = this._find(id);
    if (!c) return { ok: false, error: 'Campaign not found', code: 'not_found' };
    if (c.status === 'sending') return { ok: false, error: 'Campaign is already sending', code: 'busy' };
    let requeued = 0;
    for (const r of c.recipients) {
      if (r.status === 'failed') { r.status = 'queued'; r.attempts = 0; r.error = ''; r.sentAt = 0; requeued++; }
    }
    if (!requeued) return { ok: true, requeued: 0, campaign: this.get(id) };
    const now = this.now();
    c.status = 'sending';
    if (!c.startedAt) c.startedAt = now;
    c.finishedAt = 0;
    c.updatedAt = now;
    this._log(c, '', 'retry', requeued + ' failed recipient' + (requeued === 1 ? '' : 's') + ' requeued');
    this.flush();
    this._pump(c);
    return { ok: true, requeued, campaign: this.get(id) };
  }

  cancel(id) {
    const c = this._find(id);
    if (!c) return { ok: false, error: 'Campaign not found', code: 'not_found' };
    if (c.status === 'scheduled') this._clearSchedule(id);
    if (c.status === 'done' || c.status === 'cancelled') return { ok: true, campaign: this.get(id) };
    for (const r of c.recipients) if (r.status === 'queued') r.status = 'skipped';
    c.status = 'cancelled';
    c.finishedAt = this.now();
    c.updatedAt = c.finishedAt;
    this._log(c, '', 'cancelled', 'queued recipients skipped');
    this.flush();
    return { ok: true, campaign: this.get(id) };
  }

  remove(id) {
    const idx = this.campaigns.findIndex((c) => c.id === id);
    if (idx < 0) return { ok: false, error: 'Campaign not found', code: 'not_found' };
    const c = this.campaigns[idx];
    if (c.status === 'sending') return { ok: false, error: 'Pause or stop the campaign before deleting it', code: 'busy' };
    this._clearSchedule(id);
    this.campaigns.splice(idx, 1);
    this.runtime.delete(id);
    this.flush();
    return { ok: true, id };
  }

  async _deliverHttp(c, rec, msg) {
    if (typeof this.fetchImpl !== 'function') throw new Error('fetch is unavailable');
    const prov = c.provider || {};
    const from = (c.fromName ? c.fromName + ' <' + c.fromEmail + '>' : c.fromEmail);
    let url, init, okCodes;
    if (c.transport === 'resend') {
      url = 'https://api.resend.com/emails';
      init = { method: 'POST', headers: { authorization: 'Bearer ' + prov.apiKey, 'content-type': 'application/json' },
        body: JSON.stringify({ from, to: [rec.email], subject: msg.subject, text: msg.body, html: msg.html, ...(c.replyTo ? { reply_to: c.replyTo } : {}) }) };
      okCodes = [200, 201];
    } else if (c.transport === 'sendgrid') {
      url = 'https://api.sendgrid.com/v3/mail/send';
      init = { method: 'POST', headers: { authorization: 'Bearer ' + prov.apiKey, 'content-type': 'application/json' },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: rec.email, ...(rec.name ? { name: rec.name } : {}) }], subject: msg.subject }],
          from: { email: c.fromEmail, ...(c.fromName ? { name: c.fromName } : {}) },
          ...(c.replyTo ? { reply_to: { email: c.replyTo } } : {}),
          content: [{ type: 'text/plain', value: msg.body }, { type: 'text/html', value: msg.html }],
        }) };
      okCodes = [200, 202];
    } else {
      url = 'https://api.mailgun.net/v3/' + encodeURIComponent(prov.mailgunDomain || (c.fromEmail.split('@')[1] || '')) + '/messages';
      const form = new URLSearchParams({ from, to: rec.email, subject: msg.subject, text: msg.body, html: msg.html });
      if (c.replyTo) form.set('h:Reply-To', c.replyTo);
      init = { method: 'POST', headers: { authorization: 'Basic ' + Buffer.from('api:' + prov.apiKey).toString('base64'), 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() };
      okCodes = [200];
    }
    const res = await this.fetchImpl(url, init);
    if (!res || !okCodes.includes(res.status)) {
      let detail = '';
      try { detail = await res.text(); } catch { /* ignore */ }
      const err = new Error(c.transport + ' HTTP ' + (res ? res.status : 'error') + (detail ? ' ' + detail.slice(0, 120) : ''));
      err.status = res ? res.status : 0;
      throw err;
    }
  }

  async _deliverSmtp(c, rec, msg) {
    const prov = c.provider || {};
    const raw = buildMimeMessage({
      fromName: c.fromName, fromEmail: c.fromEmail, to: rec.email, toName: rec.name,
      subject: msg.subject, text: msg.body, html: msg.html, replyTo: c.replyTo, date: this.now(),
    });
    await this.smtpImpl({
      host: prov.smtpHost, port: prov.smtpPort || 587, secure: Boolean(prov.smtpSecure),
      user: prov.smtpUser, pass: prov.smtpPass, from: c.fromEmail, to: rec.email, raw,
    });
  }

  async _deliver(c, rec) {
    if (this.isSuppressed(rec.email)) {
      rec.status = 'skipped';
      rec.error = 'suppressed (unsubscribed)';
      rec.errorKind = 'suppressed';
      this._log(c, rec.email, 'skipped', rec.error);
      c.updatedAt = this.now();
      this._scheduleFlush();
      return;
    }
    const msg = renderMessage({ ...c, unsubscribeBase: c.unsubscribeBase || '', unsubSecret: this.secret }, rec);
    try {
      if (c.transport === 'webhook') {
        if (typeof this.fetchImpl !== 'function') throw new Error('fetch is unavailable');
        const payload = {
          campaign: { id: c.id, name: c.name },
          recipient: { ...rec.fields, email: rec.email, name: rec.name, first_name: rec.first_name, last_name: rec.last_name, company: rec.company },
          to: msg.to,
          from: msg.from,
          replyTo: msg.replyTo,
          subject: msg.subject,
          body: msg.body,
          html: msg.html,
          unsubscribeUrl: msg.unsubscribeUrl,
          sentAt: new Date(this.now()).toISOString(),
        };
        const res = await this.fetchImpl(c.webhookUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!res || !res.ok) throw new Error('webhook HTTP ' + (res ? res.status : 'error'));
      } else if (c.transport === 'smtp') {
        await this._deliverSmtp(c, rec, msg);
      } else if (REAL_TRANSPORTS.includes(c.transport)) {
        await this._deliverHttp(c, rec, msg);
      } else if (this.sandboxLatencyMs > 0) {
        await sleep(this.sandboxLatencyMs);
      }
      rec.status = 'sent';
      rec.sentAt = this.now();
      rec.error = '';
      rec.errorKind = '';
      this._log(c, rec.email, 'sent', c.transport === 'webhook' ? 'webhook 2xx' : c.transport === 'sandbox' ? 'sandbox' : c.transport + ' accepted');
    } catch (e) {
      rec.status = 'failed';
      rec.error = String((e && e.message) || e).slice(0, 200);
      rec.errorKind = classifyFailure((e && (e.smtpCode || e.status)) || 0, rec.error);
      this._log(c, rec.email, 'failed', rec.error);
    }
    c.updatedAt = this.now();
    this._scheduleFlush();
  }

  async _domainGate(rt, email, perSec) {
    if (!rt.domainNext) rt.domainNext = new Map();
    const domain = String(email || '').toLowerCase().split('@')[1] || '';
    const now = Date.now();
    const at = Math.max(now, rt.domainNext.get(domain) || 0);
    rt.domainNext.set(domain, at + Math.ceil(1000 / Math.max(1, perSec)));
    if (at > now) await sleep(at - now);
  }

  _pump(c) {
    const rt = this._rt(c.id);
    if (c.status !== 'sending' || rt.pumping) return;
    rt.pumping = true;
    const run = async () => {
      try {
        while (c.status === 'sending') {
          const queued = c.recipients.filter((r) => r.status === 'queued');
          if (!queued.length) break;
          const batch = queued.slice(0, c.sender.batchSize);
          let next = 0;
          const worker = async () => {
            while (c.status === 'sending') {
              const idx = next++;
              if (idx >= batch.length) return;
              const rec = batch[idx];
              if (!rec || rec.status !== 'queued') continue;
              const limit = Number(c.domainLimit) || 0;
              if (limit > 0) await this._domainGate(rt, rec.email, limit);
              rec.status = 'sending';
              rec.attempts = (rec.attempts || 0) + 1;
              await this._deliver(c, rec);
            }
          };
          const count = Math.max(1, Math.min(c.sender.workers, batch.length));
          await Promise.all(Array.from({ length: count }, () => worker()));
          if (c.status === 'sending' && c.sender.delayMs > 0) await sleep(c.sender.delayMs);
        }
      } finally {
        rt.pumping = false;
        if (c.status === 'sending') {
          if (c.recipients.some((r) => r.status === 'queued')) {
            const t = setTimeout(() => this._pump(c), 0);
            if (t.unref) t.unref();
          } else {
            this._finish(c);
          }
        }
      }
    };
    run().catch(() => { rt.pumping = false; });
  }

  _finish(c) {
    if (c.status !== 'sending') return;
    if (c.recipients.some((r) => r.status === 'queued' || r.status === 'sending')) return;
    c.status = 'done';
    c.finishedAt = this.now();
    c.updatedAt = c.finishedAt;
    const s = campaignStats(c, c.finishedAt);
    this._log(c, '', 'done', s.sent + ' sent · ' + s.failed + ' failed');
    this.flush();
  }
}

export function createCampaignEngine(options = {}) {
  return new CampaignEngine(options);
}

export { parseRecipients };
