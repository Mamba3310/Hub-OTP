// Poll mode: pull inbound SMS straight from the provider API — no tunnel, no public URL, no webhook setup.
import { getProvider } from './providers/index.mjs';
import { samePhone } from './otp.mjs';

export const DEFAULT_POLL_INTERVAL_MS = 2000;
export const DEFAULT_POLL_WINDOW_MIN = 60;

// Read poll settings from env: OTP_POLL=off disables polling, OTP_POLL_MS=2000, OTP_POLL_WINDOW_MIN=60.
export function pollConfig(env = {}) {
  const raw = String(env.OTP_POLL ?? '').trim().toLowerCase();
  const enabledByEnv = !(raw === '0' || raw === 'off' || raw === 'false' || raw === 'no');
  const msRaw = Number(env.OTP_POLL_MS);
  const intervalMs = Number.isFinite(msRaw) && msRaw > 0 ? Math.max(500, Math.min(60000, Math.round(msRaw))) : DEFAULT_POLL_INTERVAL_MS;
  const winRaw = Number(env.OTP_POLL_WINDOW_MIN);
  const windowMin = Number.isFinite(winRaw) && winRaw > 0 ? Math.min(1440, winRaw) : DEFAULT_POLL_WINDOW_MIN;
  return { enabledByEnv, intervalMs, windowMs: windowMin * 60000 };
}

export function createPoller({ store, getEnv = () => ({}), onInbound = null, fetchImpl = (...a) => globalThis.fetch(...a), now = () => Date.now(), autoStart = false } = {}) {
  let timer = null;
  let running = false;
  let ticking = false;
  let pending = false;
  const perNumber = new Map();
  const stats = { ticks: 0, added: 0, lastPollAt: 0, lastError: '', lastAddedAt: 0 };

  const cfg = () => pollConfig(getEnv());
  // Runtime toggle in store settings wins over env; env default is on.
  const enabled = () => {
    const s = store.getSettings().pollEnabled;
    if (s === true) return true;
    if (s === false) return false;
    return cfg().enabledByEnv;
  };

  const recordFor = (rec) => {
    if (!perNumber.has(rec.id)) {
      perNumber.set(rec.id, { id: rec.id, phoneNumber: rec.phoneNumber, provider: rec.provider, lastPollAt: 0, lastError: '', fetched: 0, added: 0 });
    }
    return perNumber.get(rec.id);
  };

  function status() {
    const e = getEnv();
    const numbers = store.listNumbers();
    const c = cfg();
    return {
      enabled: enabled(),
      running,
      intervalMs: c.intervalMs,
      windowMin: Math.round(c.windowMs / 60000),
      ticks: stats.ticks,
      added: stats.added,
      lastPollAt: stats.lastPollAt,
      lastAddedAt: stats.lastAddedAt,
      lastError: stats.lastError,
      numbers: numbers.map((n) => {
        const r = recordFor(n);
        const p = getProvider(n.provider);
        return { ...r, configured: !!(p && p.configured(e)) };
      }),
    };
  }

  async function tick() {
    if (ticking) { pending = true; return status(); }
    const c = cfg();
    const e = getEnv();
    const numbers = store.listNumbers();
    if (!numbers.length) {
      stats.lastPollAt = now();
      return status();
    }
    ticking = true;
    let added = 0;
    let firstError = '';
    try {
      const since = new Date(now() - c.windowMs).toISOString();
      for (const rec of numbers) {
        const entry = recordFor(rec);
        const provider = getProvider(rec.provider);
        if (!provider || !provider.configured(e) || typeof provider.pollInbound !== 'function') {
          entry.lastError = provider ? 'provider not configured' : 'unknown provider';
          continue;
        }
        try {
          const rows = await provider.pollInbound({ phoneNumber: rec.phoneNumber, since, env: e, fetchImpl });
          entry.fetched += rows.length;
          for (const row of rows) {
            if (row.number && rec.phoneNumber && !samePhone(row.number, rec.phoneNumber)) continue;
            if (!onInbound) continue;
            const out = await onInbound(row);
            if (out && out.duplicate === false) { entry.added += 1; added += 1; }
          }
          entry.lastPollAt = now();
          entry.lastError = '';
        } catch (err) {
          entry.lastError = String(err && err.message || err).slice(0, 240);
          entry.lastPollAt = now();
          if (!firstError) firstError = entry.lastError;
        }
      }
      stats.ticks += 1;
      stats.lastPollAt = now();
      stats.lastError = firstError;
      if (added) { stats.added += added; stats.lastAddedAt = now(); }
      try { store.emit('poll', status()); } catch { /* status broadcast is best effort */ }
    } finally {
      ticking = false;
      if (pending) {
        pending = false;
        setTimeout(() => { tick().catch(() => {}); }, 0);
      }
    }
    return status();
  }

  function start() {
    if (timer) return status();
    running = true;
    const c = cfg();
    timer = setInterval(() => {
      if (!enabled()) return;
      tick().catch(() => {});
    }, c.intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    return status();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    running = false;
    return status();
  }

  // Pull right now (used after renting a number, by the "Check now" button and by tests).
  function kick() {
    if (!timer) return Promise.resolve(status());
    return tick();
  }

  function setEnabled(flag) {
    store.setSettings({ pollEnabled: !!flag });
    return status();
  }

  if (autoStart) start();
  return { status, tick, start, stop, kick, setEnabled, enabled, pollConfig: cfg };
}
