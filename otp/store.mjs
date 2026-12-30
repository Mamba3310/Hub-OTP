// Tiny JSON-file state: rented numbers, messages, settings. Atomic writes, dedupe by message id, OTP waiters.
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_CODE_TTL_MS, isFresh } from './otp.mjs';

function emptyState() {
  return { version: 1, numbers: [], messages: [], settings: {} };
}

export class Store {
  constructor(file, { now = () => Date.now(), maxMessages = 2000, ttlMs = DEFAULT_CODE_TTL_MS } = {}) {
    this.file = file;
    this.now = now;
    this.maxMessages = maxMessages;
    this.ttlMs = ttlMs;
    this.state = emptyState();
    this.listeners = new Set();
    this.waiters = new Set();
    this.load();
  }

  load() {
    if (!this.file) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && typeof raw === 'object') {
        this.state = {
          version: 1,
          numbers: Array.isArray(raw.numbers) ? raw.numbers : [],
          messages: Array.isArray(raw.messages) ? raw.messages : [],
          settings: raw.settings && typeof raw.settings === 'object' ? raw.settings : {},
        };
      }
    } catch { /* missing or corrupt file starts empty */ }
  }

  save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n');
    fs.renameSync(tmp, this.file);
  }

  onEvent(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(event, data) {
    for (const fn of [...this.listeners]) { try { fn(event, data); } catch { /* listener errors are ignored */ } }
  }

  // ---- numbers ----
  listNumbers() { return this.state.numbers.map((n) => ({ ...n })); }

  findNumber(query) {
    if (!query) return null;
    const q = String(query);
    return this.state.numbers.find((n) => n.id === q || n.phoneNumber === q || n.providerNumberId === q) || null;
  }

  addNumber(entry) {
    const existing = this.state.numbers.find((n) => n.id === entry.id);
    if (existing) return existing;
    const rec = { label: '', country: 'US', areaCode: '', providerNumberId: '', createdAt: this.now(), ...entry };
    this.state.numbers.push(rec);
    this.save();
    this.emit('number', rec);
    return rec;
  }

  updateNumber(id, patch) {
    const rec = this.findNumber(id);
    if (!rec) return null;
    for (const key of ['label', 'providerNumberId', 'note']) {
      if (patch && patch[key] !== undefined) rec[key] = String(patch[key]);
    }
    this.save();
    this.emit('number', rec);
    return rec;
  }

  removeNumber(id) {
    const rec = this.findNumber(id);
    if (!rec) return false;
    this.state.numbers = this.state.numbers.filter((n) => n !== rec);
    this.save();
    this.emit('number', null);
    return true;
  }

  // ---- messages ----
  recordMessage(record) {
    const dup = this.state.messages.find((m) => m.id === record.id);
    if (dup) return { message: dup, duplicate: true };
    const msg = { ...record, expiresAt: record.receivedAt + this.ttlMs };
    this.state.messages.push(msg);
    if (this.state.messages.length > this.maxMessages) {
      this.state.messages.splice(0, this.state.messages.length - this.maxMessages);
    }
    this.save();
    this.emit('message', msg);
    if (msg.code && !msg.usedAt) this.emit('otp', msg);
    for (const w of [...this.waiters]) {
      try { w(msg); } catch { /* ignore */ }
    }
    return { message: msg, duplicate: false };
  }

  listMessages({ number = '', q = '', limit = 100 } = {}) {
    const needle = String(q || '').toLowerCase();
    const numberDigits = String(number || '').replace(/\D/g, '');
    let out = this.state.messages.filter((m) => {
      if (numberDigits) {
        const md = String(m.number || '').replace(/\D/g, '');
        if (!(md === numberDigits || md.endsWith(numberDigits) || numberDigits.endsWith(md))) return false;
      }
      if (needle && !(String(m.text).toLowerCase().includes(needle) || String(m.from).toLowerCase().includes(needle)
        || String(m.service || '').toLowerCase().includes(needle) || String(m.code || '').includes(needle))) return false;
      return true;
    });
    out = out.sort((a, b) => b.receivedAt - a.receivedAt);
    const n = Math.max(1, Math.min(500, Number(limit) || 100));
    return out.slice(0, n);
  }

  markUsed(id) {
    const msg = this.state.messages.find((m) => m.id === id);
    if (!msg) return null;
    msg.usedAt = this.now();
    this.save();
    this.emit('used', msg);
    return msg;
  }

  latestOtp(number = '', { excludeId = '', now = this.now() } = {}) {
    const numberDigits = String(number || '').replace(/\D/g, '');
    const matches = this.state.messages.filter((m) => {
      if (!m.code || !isFresh(m, now, this.ttlMs)) return false;
      if (numberDigits) {
        const md = String(m.number || '').replace(/\D/g, '');
        if (!(md === numberDigits || md.endsWith(numberDigits) || numberDigits.endsWith(md))) return false;
      }
      return true;
    }).sort((a, b) => b.receivedAt - a.receivedAt);
    if (!matches.length) return null;
    if (excludeId && matches[0].id === excludeId) return matches[1] || null;
    return matches[0];
  }

  // Wait for an active OTP that is not the excluded id; resolves null on timeout.
  waitForOtp({ number = '', excludeId = '', waitMs = 0 } = {}) {
    const now = this.now();
    const immediate = this.latestOtp(number, { excludeId, now });
    if (immediate) return Promise.resolve(immediate);
    if (!(waitMs > 0)) return Promise.resolve(null);
    return new Promise((resolve) => {
      const finish = (msg) => {
        clearTimeout(timer);
        this.waiters.delete(check);
        resolve(msg);
      };
      const check = () => {
        const hit = this.latestOtp(number, { excludeId, now: this.now() });
        if (hit) finish(hit);
      };
      const timer = setTimeout(() => finish(null), waitMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.waiters.add(check);
    });
  }

  // ---- settings ----
  getSettings() { return { ...this.state.settings }; }
  setSettings(patch) {
    this.state.settings = { ...this.state.settings, ...patch };
    this.save();
    this.emit('settings', this.state.settings);
    return this.state.settings;
  }
}
