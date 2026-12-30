// Max Sender campaign logic shared by server, console bundle and tests.
// No Node-only imports here so the browser (standalone) build can include it.

export const SENDER_PRESETS = {
  max:      { id: 'max',      label: 'MAX',      workers: 32, batchSize: 200, delayMs: 0,   blurb: '32 workers · zero throttle · biggest blast first' },
  turbo:    { id: 'turbo',    label: 'TURBO',    workers: 16, batchSize: 100, delayMs: 0,   blurb: '16 workers · zero throttle' },
  balanced: { id: 'balanced', label: 'BALANCED', workers: 8,  batchSize: 50,  delayMs: 25,  blurb: '8 workers · light spacing' },
  drip:     { id: 'drip',     label: 'DRIP',     workers: 2,  batchSize: 20,  delayMs: 250, blurb: '2 workers · 4 sends/sec' },
};

export const MAX_WORKERS = 64;
export const CAMPAIGN_MAX_BATCH = 500;
export const MAX_DELAY_MS = 60000;
export const CAMPAIGN_TRANSPORTS = ['sandbox', 'webhook', 'smtp', 'resend', 'sendgrid', 'mailgun'];
export const DEFAULT_TRANSPORT = 'sandbox';
export const CAMPAIGN_STATUSES = ['draft', 'scheduled', 'sending', 'paused', 'done', 'cancelled'];
export const REAL_TRANSPORTS = ['smtp', 'resend', 'sendgrid', 'mailgun'];
export const MAX_DOMAIN_LIMIT = 100;
export const DISPOSABLE_DOMAINS = ['mailinator.com', 'guerrillamail.com', '10minutemail.com', 'tempmail.com', 'throwawaymail.com', 'yopmail.com', 'sharklasers.com', 'trashmail.com', 'getnada.com', 'dispostable.com'];
export const ROLE_LOCALPARTS = ['admin', 'info', 'support', 'sales', 'billing', 'noreply', 'no-reply', 'postmaster', 'webmaster', 'office', 'help', 'contact', 'abuse'];

export function validateRecipient(email) {
  const raw = String(email == null ? '' : email).trim().toLowerCase();
  if (!isEmail(raw)) return { ok: false, reason: 'not a valid email', flags: ['invalid'] };
  const at = raw.lastIndexOf('@');
  const local = raw.slice(0, at);
  const domain = raw.slice(at + 1);
  const flags = [];
  if (ROLE_LOCALPARTS.includes(local)) flags.push('role');
  if (DISPOSABLE_DOMAINS.includes(domain)) flags.push('disposable');
  if (/\s/.test(raw) || raw.length > 254 || local.length > 64) return { ok: false, reason: 'not a valid email', flags: ['invalid'] };
  if (/\.\./.test(raw) || local.startsWith('.') || local.endsWith('.')) return { ok: false, reason: 'not a valid email', flags: ['invalid'] };
  return { ok: true, reason: '', flags };
}

// Short, stable token for unsubscribe links (not a password; tamper-evident per hub).
export function unsubToken(email, secret = '') {
  const s = String(email || '').trim().toLowerCase() + '|' + String(secret || '');
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + c, 0x85ebca6b) >>> 0;
    h2 = (h2 ^ (h2 >>> 13)) >>> 0;
  }
  return (h1.toString(36) + h2.toString(36)).padStart(13, '0').slice(-13);
}
export function verifyUnsubToken(email, token, secret = '') {
  return String(token || '') === unsubToken(email, secret);
}
export function unsubscribeUrl(base, email, secret = '') {
  const clean = String(base || '').replace(/\/+$/, '');
  if (!clean) return '';
  return clean + '/unsubscribe?e=' + encodeURIComponent(String(email || '').trim().toLowerCase()) + '&t=' + unsubToken(email, secret);
}

// Classify a delivery failure: 5xx / hard -> bounce (stop retrying that address), rest -> soft.
export function classifyFailure(status, message = '') {
  const text = String(message || '');
  const code = Number(status) || 0;
  if (code >= 550 && code <= 554) return 'bounce';
  if (/^smtp\s*5\d\d|invalid.*recipient|mailbox.*not found|no such user|user unknown|address rejected|domain not found|unrouteable/i.test(text)) return 'bounce';
  return 'soft';
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function normalizeSender(input = {}) {
  const raw = input && typeof input === 'object' ? input : {};
  const presetId = SENDER_PRESETS[raw.preset] ? raw.preset : 'max';
  const preset = SENDER_PRESETS[presetId];
  return {
    preset: presetId,
    workers: clampInt(raw.workers, 1, MAX_WORKERS, preset.workers),
    batchSize: clampInt(raw.batchSize, 1, CAMPAIGN_MAX_BATCH, preset.batchSize),
    delayMs: clampInt(raw.delayMs, 0, MAX_DELAY_MS, preset.delayMs),
  };
}

function splitCsvLine(line, delim) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; }
        else quoted = false;
      } else cur += ch;
      continue;
    }
    if (ch === '"' && cur === '') { quoted = true; continue; }
    if (ch === delim) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur.trim());
  return out;
}

function pickDelimiter(lines) {
  const sample = lines.slice(0, 5).join('\n');
  if (sample.includes('\t')) return '\t';
  if (sample.includes(';') && !sample.includes(',')) return ';';
  return ',';
}

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
export function isEmail(value) {
  return EMAIL_RE.test(String(value || '').trim());
}

function normalKey(key, index) {
  const k = String(key || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return k || ('col_' + index);
}

const EMAIL_HEADER = /^(e_?mail|email_?address|mail|to)$/;

function looksLikeHeader(cells) {
  if (cells.some((c) => EMAIL_HEADER.test(normalKey(c, 0)))) return true;
  return cells.some((c) => !isEmail(c) && !/</.test(c) && /^(name|first_?name|last_?name|company|organization|org|phone|title|city|tag|tags)$/.test(normalKey(c, 0)));
}

function parseNameEmail(cell) {
  const m = String(cell || '').match(/^(.+?)\s*<([^<>]+)>$/);
  if (!m) return null;
  return { name: m[1].trim().replace(/^["']|["']$/g, ''), email: m[2].trim().toLowerCase() };
}

function makeRecipient(email, rawFields) {
  const fields = {};
  for (const [k, v] of Object.entries(rawFields || {})) fields[k] = String(v == null ? '' : v).trim();
  const emailLc = String(email || '').trim().toLowerCase();
  let name = fields.name || fields.full_name || fields.contact || '';
  let first = fields.first_name || fields.firstname || '';
  let last = fields.last_name || fields.lastname || '';
  if (!name && (first || last)) name = [first, last].filter(Boolean).join(' ');
  if (!first && name) {
    const parts = name.split(/\s+/).filter(Boolean);
    first = parts[0] || '';
    if (!last && parts.length > 1) last = parts.slice(1).join(' ');
  }
  if (!last && fields.full_name && name) {
    const parts = fields.full_name.split(/\s+/).filter(Boolean);
    last = parts.slice(1).join(' ');
  }
  fields.email = emailLc;
  fields.name = name;
  if (first) fields.first_name = first;
  if (last) fields.last_name = last;
  if (fields.company && !fields.organization) fields.organization = fields.company;
  const v = validateRecipient(emailLc);
  return {
    email: emailLc,
    name,
    first_name: first,
    last_name: last,
    company: fields.company || fields.organization || '',
    fields,
    flags: v.flags && v.flags.length && v.flags[0] !== 'invalid' ? v.flags : [],
  };
}

// Parse a pasted list or CSV: email,name,company columns, header optional,
// "Name <email>" lines supported. Always deduplicates case-insensitively.
export function parseRecipients(input) {
  const text = String(input == null ? '' : input).replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const empty = { ok: false, recipients: [], invalid: [], duplicates: 0, total: 0, fields: [] };
  if (!lines.length) return empty;
  const delim = pickDelimiter(lines);
  const rows = lines.map((l) => splitCsvLine(l, delim));
  let header = null;
  let dataRows = rows;
  if (looksLikeHeader(rows[0])) { header = rows[0].map((c, i) => normalKey(c, i)); dataRows = rows.slice(1); }
  let emailIdx = header ? header.findIndex((h) => EMAIL_HEADER.test(h)) : -1;
  if (header && emailIdx < 0) emailIdx = 0;
  const seen = new Set();
  const recipients = [];
  const invalid = [];
  const fieldSet = new Set();
  let duplicates = 0;
  let total = 0;
  for (let r = 0; r < dataRows.length; r++) {
    const cells = dataRows[r];
    if (!cells.some((c) => c !== '')) continue;
    total++;
    const lineNo = header ? r + 2 : r + 1;
    let email = '';
    let rawFields = {};
    if (header) {
      cells.forEach((cell, i) => {
        const key = header[i] || ('col_' + i);
        rawFields[key] = cell;
      });
      email = cells[emailIdx] || '';
      // If the chosen cell is "Name <email>", split it out.
      const pair = parseNameEmail(email);
      if (pair) { email = pair.email; if (!rawFields.name) rawFields.name = pair.name; }
    } else {
      const pair = parseNameEmail(cells[0]);
      if (pair) {
        email = pair.email;
        rawFields = { name: pair.name, ...(cells[1] ? { company: cells[1] } : {}) };
      } else if (isEmail(cells[0])) {
        email = cells[0];
        if (cells[1]) rawFields.name = cells[1];
        if (cells[2]) rawFields.company = cells[2];
      } else if (cells.length > 1 && isEmail(cells[1])) {
        email = cells[1];
        rawFields.name = cells[0];
        if (cells[2]) rawFields.company = cells[2];
      } else {
        email = cells[0] || '';
        if (cells[1]) rawFields.name = cells[1];
        if (cells[2]) rawFields.company = cells[2];
      }
    }
    email = String(email || '').trim();
    const pair = parseNameEmail(email);
    if (pair) {
      if (!rawFields.name) rawFields.name = pair.name;
      email = pair.email;
    }
    if (!isEmail(email)) {
      invalid.push({ line: lineNo, value: cells.join(delim), reason: email ? 'not a valid email' : 'email missing' });
      continue;
    }
    const key = email.toLowerCase();
    if (seen.has(key)) { duplicates++; continue; }
    seen.add(key);
    const rec = makeRecipient(key, rawFields);
    for (const k of Object.keys(rec.fields)) fieldSet.add(k);
    recipients.push(rec);
  }
  return {
    ok: recipients.length > 0,
    recipients,
    invalid,
    duplicates,
    total,
    fields: [...fieldSet],
  };
}

export function recipientsToText(recipients) {
  const list = Array.isArray(recipients) ? recipients : [];
  if (!list.length) return '';
  const extra = [];
  const seen = new Set(['email', 'name', 'first_name', 'last_name', 'company', 'organization', 'full_name']);
  for (const r of list) {
    for (const k of Object.keys((r && r.fields) || {})) if (!seen.has(k)) { seen.add(k); extra.push(k); }
  }
  const cols = ['email', 'name', 'company', ...extra];
  const esc = (v) => {
    const s = String(v == null ? '' : v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [cols.join(',')];
  for (const r of list) {
    const fields = (r && r.fields) || {};
    lines.push(cols.map((c) => esc(c === 'email' ? r.email : c === 'name' ? (r.name || fields.name) : c === 'company' ? (r.company || fields.company) : fields[c])).join(','));
  }
  return lines.join('\n');
}

export function applyTemplate(template, recipient, fallback = '') {
  const rec = recipient || {};
  const fields = rec.fields || {};
  const lookup = {};
  for (const [k, v] of Object.entries(fields)) lookup[String(k).toLowerCase()] = v;
  const direct = {
    email: rec.email, name: rec.name, first_name: rec.first_name, firstname: rec.first_name,
    last_name: rec.last_name, lastname: rec.last_name, company: rec.company,
    organization: rec.company || fields.organization,
  };
  for (const [k, v] of Object.entries(direct)) if (v != null && v !== '') lookup[k] = v;
  return String(template == null ? '' : template).replace(/\{\{\s*([\w.-]+)\s*(?:\|\s*([^{}]*?))?\s*\}\}/g, (m, key, def) => {
    const k = String(key).toLowerCase();
    const v = lookup[k];
    if (v != null && String(v).trim() !== '') return String(v);
    if (def != null && String(def).trim() !== '') return String(def).trim();
    return fallback;
  });
}

export function campaignEscapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function bodyToHtml(body) {
  return campaignEscapeHtml(body).replace(/\r?\n/g, '<br>');
}

export function renderMessage(campaign, recipient) {
  const c = campaign || {};
  const r = recipient || {};
  const unsub = unsubscribeUrl(c.unsubscribeBase || c.publicUrl || '', r.email || '', c.unsubSecret || '');
  const rec = unsub ? { ...r, fields: { ...(r.fields || {}), unsubscribe_url: unsub, unsubscribe: unsub } } : r;
  const subject = applyTemplate(c.subject || '', rec);
  let body = applyTemplate(c.body || '', rec);
  if (unsub && c.appendUnsub !== false && !/unsubscribe/i.test(body)) {
    body += '\n\nUnsubscribe: ' + unsub;
  }
  return {
    to: r.email || '',
    name: r.name || '',
    subject,
    body,
    html: bodyToHtml(body),
    from: { name: c.fromName || '', email: c.fromEmail || '' },
    replyTo: c.replyTo || '',
    unsubscribeUrl: unsub,
  };
}

function campaignStr(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function normalizeRecipientList(input) {
  if (Array.isArray(input)) {
    const out = [];
    const seen = new Set();
    for (const item of input) {
      if (!item) continue;
      if (typeof item === 'string') {
        const parsed = parseRecipients(item);
        for (const r of parsed.recipients) {
          if (!seen.has(r.email)) { seen.add(r.email); out.push(r); }
        }
        continue;
      }
      const email = String(item.email || '').trim().toLowerCase();
      if (!isEmail(email) || seen.has(email)) continue;
      seen.add(email);
      out.push(makeRecipient(email, item.fields || item));
    }
    return out;
  }
  if (typeof input === 'string') return parseRecipients(input).recipients;
  return [];
}

export function normalizeCampaign(input = {}) {
  const raw = input && typeof input === 'object' ? input : {};
  const transport = CAMPAIGN_TRANSPORTS.includes(raw.transport) ? raw.transport : DEFAULT_TRANSPORT;
  const recipients = normalizeRecipientList(raw.recipients != null ? raw.recipients : raw.recipientsText);
  const sender = normalizeSender(raw.sender && typeof raw.sender === 'object' ? raw.sender : raw);
  const name = campaignStr(raw.name, 80);
  const prov = raw.provider && typeof raw.provider === 'object' ? raw.provider : {};
  const provider = {
    apiKey: campaignStr(prov.apiKey, 400),
    smtpHost: campaignStr(prov.smtpHost, 200).toLowerCase(),
    smtpPort: clampInt(prov.smtpPort, 1, 65535, 587),
    smtpSecure: prov.smtpSecure === true || prov.smtpSecure === 'true' || prov.smtpSecure === 'on',
    smtpUser: campaignStr(prov.smtpUser, 200),
    smtpPass: campaignStr(prov.smtpPass, 400),
    mailgunDomain: campaignStr(prov.mailgunDomain, 200).toLowerCase(),
  };
  return {
    id: raw.id && /^[A-Za-z0-9_-]{1,80}$/.test(String(raw.id)) ? String(raw.id) : '',
    name,
    fromName: campaignStr(raw.fromName, 60),
    fromEmail: campaignStr(raw.fromEmail, 120).toLowerCase(),
    replyTo: campaignStr(raw.replyTo, 120).toLowerCase(),
    subject: campaignStr(raw.subject, 180),
    body: String(raw.body == null ? '' : raw.body).slice(0, 50000),
    transport,
    webhookUrl: campaignStr(raw.webhookUrl, 500),
    provider,
    scheduleAt: Math.max(0, Number(raw.scheduleAt) || 0),
    domainLimit: clampInt(raw.domainLimit, 0, MAX_DOMAIN_LIMIT, 0),
    appendUnsub: raw.appendUnsub === false || raw.appendUnsub === 'false' ? false : true,
    sender,
    recipients,
  };
}

export function validateCampaign(input = {}) {
  const c = normalizeCampaign(input);
  const errors = [];
  if (!c.name) errors.push({ field: 'name', message: 'Campaign name is required' });
  if (!c.subject) errors.push({ field: 'subject', message: 'Subject line is required' });
  if (!String(c.body || '').trim()) errors.push({ field: 'body', message: 'Message body is required' });
  if (c.fromEmail && !isEmail(c.fromEmail)) errors.push({ field: 'fromEmail', message: 'From email is not valid' });
  if (c.replyTo && !isEmail(c.replyTo)) errors.push({ field: 'replyTo', message: 'Reply-to email is not valid' });
  if (!c.recipients.length) errors.push({ field: 'recipients', message: 'Add at least one valid recipient email' });
  if (c.transport === 'webhook') {
    if (!c.webhookUrl) errors.push({ field: 'webhookUrl', message: 'Webhook URL is required for webhook transport' });
    else if (!/^https?:\/\//i.test(c.webhookUrl)) errors.push({ field: 'webhookUrl', message: 'Webhook URL must start with http:// or https://' });
  }
  if (REAL_TRANSPORTS.includes(c.transport) && !c.fromEmail) {
    errors.push({ field: 'fromEmail', message: 'From email is required for ' + c.transport + ' delivery' });
  }
  if (c.transport === 'smtp' && !c.provider.smtpHost) {
    errors.push({ field: 'smtpHost', message: 'SMTP host is required (e.g. smtp.example.com)' });
  }
  if ((c.transport === 'resend' || c.transport === 'sendgrid') && !c.provider.apiKey) {
    errors.push({ field: 'apiKey', message: c.transport === 'resend' ? 'Resend API key is required' : 'SendGrid API key is required' });
  }
  if (c.transport === 'smtp' && c.provider.smtpSecure === false && c.provider.smtpPort === 465) {
    errors.push({ field: 'smtpPort', message: 'Port 465 needs TLS on (use 587 for STARTTLS)' });
  }
  if (c.transport === 'mailgun' && (!c.provider.apiKey || !c.provider.mailgunDomain)) {
    errors.push({ field: 'apiKey', message: 'Mailgun API key and sending domain are required' });
  }
  return { ok: errors.length === 0, errors, campaign: c };
}

export function campaignStats(campaign, now = Date.now()) {
  const c = campaign || {};
  const list = Array.isArray(c.recipients) ? c.recipients : [];
  const counts = { queued: 0, sending: 0, sent: 0, failed: 0, skipped: 0 };
  let bounced = 0, suppressed = 0;
  for (const r of list) {
    const s = r && counts[r.status] !== undefined ? r.status : 'queued';
    counts[s]++;
    if (s === 'failed' && r.errorKind === 'bounce') bounced++;
    if (s === 'skipped' && /suppress|unsubscrib/i.test(String(r.error || ''))) suppressed++;
  }
  const total = list.length;
  const done = counts.sent + counts.failed + counts.skipped;
  const percent = total ? Math.round((done / total) * 100) : 0;
  const started = Number(c.startedAt) || 0;
  const finished = Number(c.finishedAt) || 0;
  const end = finished || now;
  const elapsedSec = started ? Math.max(0, (end - started) / 1000) : 0;
  const active = c.status === 'sending';
  const rate = elapsedSec > 0 ? counts.sent / elapsedSec : 0;
  const remaining = counts.queued + counts.sending;
  const etaSecs = active && rate > 0 ? Math.max(0, Math.round(remaining / rate)) : 0;
  return {
    total, queued: counts.queued, sending: counts.sending, sent: counts.sent,
    failed: counts.failed, skipped: counts.skipped, bounced, suppressed, done, percent,
    elapsedSec, rate, etaSecs,
    state: c.status || 'draft',
  };
}

function campaignCsvCell(value) {
  const s = String(value == null ? '' : value);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

export function campaignResultsCsv(campaign) {
  const c = campaign || {};
  const rows = Array.isArray(c.recipients) ? c.recipients : [];
  const lines = ['email,name,status,attempts,error,sent_at,error_kind'];
  for (const r of rows) {
    lines.push([
      campaignCsvCell(r.email), campaignCsvCell(r.name || ''), campaignCsvCell(r.status || 'queued'),
      campaignCsvCell(r.attempts || 0), campaignCsvCell(r.error || ''),
      campaignCsvCell(r.sentAt ? new Date(r.sentAt).toISOString() : ''),
      campaignCsvCell(r.errorKind || ''),
    ].join(','));
  }
  return lines.join('\n') + '\n';
}

export function campaignSummary(campaign) {
  const c = campaign || {};
  return {
    id: c.id, name: c.name || 'Untitled campaign', status: c.status || 'draft',
    transport: c.transport || DEFAULT_TRANSPORT, sender: c.sender || normalizeSender(),
    scheduleAt: c.scheduleAt || 0, replyTo: c.replyTo || '',
    createdAt: c.createdAt || 0, updatedAt: c.updatedAt || 0,
    startedAt: c.startedAt || 0, finishedAt: c.finishedAt || 0,
    stats: campaignStats(c),
  };
}

export function sampleCampaignText() {
  return {
    name: 'Launch blast',
    fromName: 'Jordan at Northstar',
    fromEmail: 'hello@northstar.example',
    subject: 'Quick one, {{first_name|friend}}',
    body: 'Hi {{first_name|there}},\n\nWe built Max Sender for {{company|your team}} — paste a list, hit send, watch it fly.\n\n— {{from_name|Jordan}}',
    recipientsText: [
      'email,name,company',
      'ada@northstar.example,Ada Lovelace,Northstar Labs',
      'grace@harbor.example,Grace Hopper,Harbor Works',
      'linus@kernel.example,Linus Torvalds,Kernel Club',
      'margaret@apollo.example,Margaret Hamilton,Apollo Systems',
      'alan@bletchley.example,Alan Turing,Bletchley Group',
      'katherine@orbital.example,Katherine Johnson,Orbital Co',
    ].join('\n'),
  };
}
