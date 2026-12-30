// Outbound notifications: Telegram, Discord webhook, generic webhook. Zero deps, 5 s timeout each.
const TIMEOUT_MS = 5000;

export function normalizePush(settings = {}) {
  const p = settings && typeof settings.push === 'object' && settings.push ? settings.push : {};
  const tg = p.telegram && typeof p.telegram === 'object' ? p.telegram : {};
  const dc = p.discord && typeof p.discord === 'object' ? p.discord : {};
  const wh = p.webhook && typeof p.webhook === 'object' ? p.webhook : {};
  return {
    telegram: { enabled: !!tg.enabled, token: String(tg.token || ''), chatId: String(tg.chatId || '') },
    discord: { enabled: !!dc.enabled, webhookUrl: String(dc.webhookUrl || '') },
    webhook: { enabled: !!wh.enabled, url: String(wh.url || '') },
  };
}

export function pushConfigured(settings) {
  const p = normalizePush(settings);
  const out = [];
  if (p.telegram.enabled && p.telegram.token && p.telegram.chatId) out.push('telegram');
  if (p.discord.enabled && p.discord.webhookUrl) out.push('discord');
  if (p.webhook.enabled && p.webhook.url) out.push('webhook');
  return out;
}

export function formatOtpText(message, { label = '', publicUrl = '' } = {}) {
  const lines = [];
  const who = [message.service, message.code].filter(Boolean).join(' · ');
  lines.push('🔐 ' + (who || 'New SMS'));
  const num = (message.number || '') + (label ? ' → ' + label : '');
  if (num) lines.push(num);
  if (message.from) lines.push('from ' + message.from);
  const text = String(message.text || '').replace(/\s+/g, ' ').trim();
  if (text) lines.push(text.length > 200 ? text.slice(0, 197) + '…' : text);
  if (publicUrl) lines.push(publicUrl);
  return lines.join('\n');
}

async function post(fetchImpl, url, body) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      return { ok: false, error: 'HTTP ' + res.status + (detail ? ' ' + detail.slice(0, 120) : '') };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.name === 'AbortError' ? 'timeout' : String(err && err.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

// Notify every enabled target; returns per-target results (never throws).
export async function notifyPush(settings, message, { fetchImpl = globalThis.fetch, publicUrl = '', label = '' } = {}) {
  const p = normalizePush(settings);
  const text = formatOtpText(message, { publicUrl, label });
  const results = [];
  const jobs = [];
  if (p.telegram.enabled && p.telegram.token && p.telegram.chatId) {
    jobs.push(post(fetchImpl, 'https://api.telegram.org/bot' + p.telegram.token + '/sendMessage', {
      chat_id: p.telegram.chatId, text, disable_web_page_preview: true,
    }).then((r) => ({ target: 'telegram', ...r })));
  }
  if (p.discord.enabled && p.discord.webhookUrl) {
    jobs.push(post(fetchImpl, p.discord.webhookUrl, { content: text }).then((r) => ({ target: 'discord', ...r })));
  }
  if (p.webhook.enabled && p.webhook.url) {
    jobs.push(post(fetchImpl, p.webhook.url, {
      event: 'otp',
      code: message.code || null,
      service: message.service || '',
      number: message.number || '',
      from: message.from || '',
      text: message.text || '',
      provider: message.provider || '',
      receivedAt: message.receivedAt || null,
      expiresAt: message.expiresAt || null,
      label,
    }).then((r) => ({ target: 'webhook', ...r })));
  }
  if (!jobs.length) return results;
  results.push(...await Promise.all(jobs));
  return results;
}

export function maskPush(settings) {
  const p = normalizePush(settings);
  return {
    telegram: { enabled: p.telegram.enabled, chatId: p.telegram.chatId, token: '', tokenSet: !!p.telegram.token },
    discord: { enabled: p.discord.enabled, webhookUrl: '', urlSet: !!p.discord.webhookUrl },
    webhook: { enabled: p.webhook.enabled, url: p.webhook.url },
  };
}

// Merge incoming masked settings with stored ones so blank secret fields keep their old value.
export function mergePushSettings(incoming, existing = {}) {
  const cur = normalizePush(existing && existing.push !== undefined ? existing : { push: existing });
  const inc = incoming && typeof incoming === 'object' ? incoming : {};
  const t = inc.telegram && typeof inc.telegram === 'object' ? inc.telegram : {};
  const d = inc.discord && typeof inc.discord === 'object' ? inc.discord : {};
  const w = inc.webhook && typeof inc.webhook === 'object' ? inc.webhook : {};
  const out = {
    telegram: {
      enabled: t.enabled !== undefined ? !!t.enabled : cur.telegram.enabled,
      token: t.token ? String(t.token) : cur.telegram.token,
      chatId: t.chatId !== undefined ? String(t.chatId) : cur.telegram.chatId,
    },
    discord: {
      enabled: d.enabled !== undefined ? !!d.enabled : cur.discord.enabled,
      webhookUrl: d.webhookUrl ? String(d.webhookUrl) : cur.discord.webhookUrl,
    },
    webhook: {
      enabled: w.enabled !== undefined ? !!w.enabled : cur.webhook.enabled,
      url: w.url !== undefined ? String(w.url) : cur.webhook.url,
    },
  };
  if (t.clearToken) out.telegram.token = '';
  if (d.clearWebhookUrl) out.discord.webhookUrl = '';
  return out;
}
