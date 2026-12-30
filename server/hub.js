// Hub: node registry, pairing, subscription (watch) state and message routing.
// Transport-agnostic: tests drive it with fake connections too.
import { validateMessage, randomCode, PROTOCOL_VERSION, encodeFrame, readFrameHeader, compareVersions } from '../shared/protocol.js';
import { parseOperators } from '../shared/operators.js';
import { can, CAPABILITIES, isAuthCurrent } from '../shared/roles.js';
import { normalizeMonitors, selectScreens } from '../shared/monitors.js';
import { isCamMode, normalizeCamMode, aggregateCamMode } from '../shared/cam.js';

const DEFAULT_WANT = { cam: true, screen: true, fps: 8, quality: 'lan' };
const QUALITY_RANK = { low: 1, wan: 2, lan: 3, ultra: 4 };
const QUALITY_BY_RANK = { 1: 'low', 2: 'wan', 3: 'lan', 4: 'ultra' };
export function normalizeQuality(q) {
  const k = String(q || '').toLowerCase();
  return QUALITY_RANK[k] ? k : 'lan';
}
// Aggregate watcher quality: the highest-ranked request wins (a LAN watcher forces LAN; all-WAN → WAN; all-LOW → LOW).
export function aggregateQuality(wants) {
  let best = 0;
  for (const w of wants) best = Math.max(best, QUALITY_RANK[normalizeQuality(w)] || 0);
  return QUALITY_BY_RANK[best] || 'lan';
}

const defaultSchedule = (fn, ms) => { const t = setTimeout(fn, ms); if (t && typeof t.unref === 'function') t.unref(); return t; };
const defaultCancel = (timer) => { if (timer != null) clearTimeout(timer); };

// Human-readable reason an agent connection ended (shown in the audit log).
export function describeClose(conn) {
  if (!conn) return '';
  const parts = [];
  if (conn.closeCode != null && conn.closeCode !== 1000) parts.push('ws code ' + conn.closeCode + (conn.closeReason ? ' ' + conn.closeReason : ''));
  if (conn.transportError) parts.push(String(conn.transportError));
  return parts.join(', ').slice(0, 120);
}

export class Hub {
  constructor({
    now = () => Date.now(), codeGen = randomCode, state = null, onChange = null,
    auditSize = 500, thumbEvery = 3000, maxClaimFails = 5, claimLockMs = 30000,
    serverVersion = '', chatSize = 100, slowWatcherBytes = 2 * 1024 * 1024,
    offlineGraceMs = 4000, schedule = defaultSchedule, cancelSchedule = defaultCancel,
    autoPair = false,
  } = {}) {
    this.serverVersion = serverVersion;
    // A quick reconnect (agent auto-update, Wi-Fi blip, proxy reset) is absorbed inside this grace
    // window: the node keeps its id, its watchers and its pairing, and never flips to offline.
    this.offlineGraceMs = Math.max(0, Number(offlineGraceMs) || 0);
    this.schedule = schedule;
    this.cancelSchedule = cancelSchedule;
    this.chatSize = chatSize;
    this.slowWatcherBytes = slowWatcherBytes;
    this.chats = new Map();
    this.now = now;
    this.codeGen = codeGen;
    this.onChange = onChange || (() => {});
    this.audit = [];
    this.auditSize = auditSize;
    this.thumbEvery = thumbEvery;
    this.maxClaimFails = maxClaimFails;
    this.claimLockMs = claimLockMs;
    this.meta = new Map();
    if (state && state.meta && typeof state.meta === 'object') {
      for (const [key, m] of Object.entries(state.meta)) {
        if (!m || typeof m !== 'object') continue;
        this.meta.set(key, {
          name: String(m.name || key).slice(0, 64),
          tags: Array.isArray(m.tags) ? m.tags.filter((t) => typeof t === 'string').slice(0, 8) : [],
          note: typeof m.note === 'string' ? m.note.slice(0, 4000) : '',
          claimed: Boolean(m.claimed),
        });
      }
    }
    if (state && state.chats && typeof state.chats === 'object') {
      for (const [key, list] of Object.entries(state.chats)) {
        if (!Array.isArray(list)) continue;
        const clean = list.filter((m) => m && typeof m.text === 'string').slice(-this.chatSize);
        if (clean.length) this.chats.set(key, clean);
      }
    }
    // Operator access tokens (hashed) live with hub state so persistence covers them too.
    this.operators = state && state.operators ? parseOperators(state.operators) : [];
    // Auto-update source for the hub itself (set from the console or --update-url); persisted.
    this.hubUpdateUrl = state && typeof state.hubUpdateUrl === 'string' ? state.hubUpdateUrl.slice(0, 500) : '';
    // Auto-pair: a machine that connects with the server token joins the fleet by itself (no click
    // on Pending). On by default on the server; persisted so the choice survives restarts.
    this.autoPair = state && typeof state.autoPair === 'boolean' ? state.autoPair : Boolean(autoPair);
    // Label keys the operator pressed STOP on: kept across agent reboots and hub restarts until Resume.
    this.heldMeta = new Set(state && Array.isArray(state.heldMeta) ? state.heldMeta.filter((k) => typeof k === 'string') : []);
    this.nodes = new Map();
    this.consoles = new Set();
    // Node ids the operator has disconnected with one click: capture stopped, agent link held closed
    // until the console resumes them. In-memory only (a hub restart lets agents come back).
    this.held = new Set();
    this.seq = 0;
    // Optional live LiveFace presence snapshot provider (set by server.js): () => entries[].
    this.livefacePresence = null;
  }

  // Serializable slice of hub state (node metadata, chat, operators) for persistence across restarts.
  toState() {
    return {
      meta: Object.fromEntries(this.meta), chats: Object.fromEntries(this.chats), operators: this.operators,
      hubUpdateUrl: this.hubUpdateUrl, autoPair: this.autoPair, heldMeta: [...this.heldMeta],
    };
  }

  setHubUpdateUrl(url) {
    this.hubUpdateUrl = String(url == null ? '' : url).trim().slice(0, 500);
    return this.hubUpdateUrl;
  }

  // Turn auto-pair on/off. Turning it on also pairs every node that is waiting right now.
  setAutoPair(on, { by } = {}) {
    const next = Boolean(on);
    if (next === this.autoPair) return this.autoPair;
    this.autoPair = next;
    let paired = 0;
    if (next) {
      for (const node of this.nodes.values()) {
        if (node.claimed || !node.online) continue;
        node.claimed = true;
        paired++;
        const entry = this.meta.get(node.metaKey) || { name: node.name, tags: [], note: '' };
        entry.claimed = true;
        this.meta.set(node.metaKey, entry);
        this.recordAudit('pair.auto', node, node.name + ' auto-paired (auto-pair is on)', by ? { by } : {});
      }
    }
    this.recordAudit('hub.autopair', null, 'auto-pair new nodes ' + (next ? 'on' : 'off'), by ? { by } : {});
    this.onChange(this);
    if (paired) this.broadcastRoster();
    return this.autoPair;
  }

  // Role gate for console messages. Connections without auth (unit tests, open mode) get full access.
  // Auth captured at connect/upgrade is re-checked on every message: a revoked operator token
  // (or an open-mode console after the first token is created) loses access without reconnecting.
  guard(conn, msg) {
    const auth = conn.auth;
    if (!auth || !auth.role) return null;
    if (!isAuthCurrent(auth, this.operators)) {
      return {
        t: 'error',
        code: 'unauthorized',
        message: auth.kind === 'operator' ? 'access revoked — this token is no longer valid' : 'server now requires an access token',
        close: true,
      };
    }
    if (msg.t === 'hello' && msg.role === 'agent' && !auth.master) {
      return { t: 'error', message: 'operator tokens cannot register agents — use the server token', code: 'forbidden' };
    }
    const need = { claim: 'pair', input: 'control', cmd: 'cmd', hold: 'cmd', meta: 'meta', chat: 'chat' }[msg.t];
    if (need && !can(auth.role, need)) {
      return { t: 'error', message: auth.role + ' access cannot ' + msg.t, code: 'forbidden' };
    }
    return null;
  }

  recordAudit(type, node, text, extra = {}) {
    const entry = {
      ts: this.now(), type, nodeId: node ? node.id : null, nodeName: node ? node.name : null,
      text: String(text == null ? '' : text).slice(0, 400), ...extra,
    };
    this.audit.push(entry);
    if (this.audit.length > this.auditSize) this.audit.splice(0, this.audit.length - this.auditSize);
    for (const c of this.consoles) {
      if (c.closed) continue;
      try { c.sendJson({ t: 'audit', entry }); } catch { /* ignore */ }
    }
    return entry;
  }

  recentAudit(limit = 100) {
    const n = Math.max(1, Math.min(this.auditSize, Number(limit) || 100));
    return this.audit.slice(-n);
  }

  findMetaKey(name) {
    const lower = String(name || '').toLowerCase();
    if (this.meta.has(lower)) return lower;
    for (const [key, m] of this.meta) if (m.name.toLowerCase() === lower) return key;
    return null;
  }

  addConn(conn) {
    conn.role = null;
    conn.nodeId = null;
    conn.on('message', (text) => this.handleText(conn, text));
    conn.on('binary', (buf) => this.handleBinary(conn, buf));
    conn.on('close', () => this.handleClose(conn));
  }

  handleText(conn, raw) {
    const parsed = validateMessage(raw);
    if (!parsed.ok) { conn.sendJson({ t: 'error', message: parsed.error }); return; }
    const msg = parsed.msg;
    const denied = this.guard(conn, msg);
    if (denied) {
      const { close, ...err } = denied;
      conn.sendJson(err);
      if (close) conn.close();
      return;
    }
    switch (msg.t) {
      case 'hello': return this.onHello(conn, msg);
      case 'claim': return this.onClaim(conn, msg);
      case 'watch': return this.onWatch(conn, msg);
      case 'release': return this.onRelease(conn, msg);
      case 'hold': return this.onHold(conn, msg);
      case 'stats': return this.onStats(conn, msg);
      case 'input': return this.relayToNode(conn, msg, 'input');
      case 'cmd': return this.relayToNode(conn, msg, 'cmd');
      case 'cmdResult': {
        // Only an agent reports command results; a console must not be able to spoof one.
        if (conn.role !== 'agent') { conn.sendJson({ t: 'error', message: 'cmdResult requires an agent connection' }); return; }
        return this.broadcastToConsoles({ ...msg, nodeId: conn.nodeId }, null);
      }
      case 'meta': return this.onMeta(conn, msg);
      case 'chat': return this.onChat(conn, msg);
      case 'ping': conn.sendJson({ t: 'pong', ts: msg.ts ?? this.now() }); return;
      default: conn.sendJson({ t: 'error', message: 'unhandled: ' + msg.t });
    }
  }

  onHello(conn, msg) {
    if (msg.role === 'agent') {
      const name = String(msg.name || '').slice(0, 64) || ('agent-' + (this.seq + 1));
      let metaKey = this.findMetaKey(name);
      let created = false;
      if (!metaKey) { metaKey = name.toLowerCase(); this.meta.set(metaKey, { name, tags: [], note: '' }); created = true; }
      const saved = this.meta.get(metaKey);
      // A label set from the console (rename) sticks across reconnects.
      const displayName = (!created && saved.name) ? saved.name : name;
      // Stable identity: an agent that reconnects under the same label keeps its node id, pairing code,
      // claimed state and watchers — so the console never sees a "new" node every time the link blips.
      let existing = null;
      for (const n of this.nodes.values()) if (n.metaKey === metaKey) existing = n;
      const id = existing ? existing.id : 'n' + (++this.seq).toString(36) + Math.random().toString(36).slice(2, 6);
      let code;
      if (existing) {
        code = existing.code;
      } else {
        code = msg.code && /^[A-Za-z0-9]{6}$/.test(String(msg.code)) ? String(msg.code).toUpperCase() : this.codeGen();
        while (this.findByCode(code)) code = this.codeGen();
      }
      const appVersion = typeof msg.appVersion === 'string' ? msg.appVersion.slice(0, 32) : null;
      const monitors = normalizeMonitors(msg.monitors);
      const wasReconnecting = Boolean(existing && existing.reconnecting);
      const wasHeld = Boolean(existing && existing.held);
      if (existing && existing.offlineTimer != null) { this.cancelSchedule(existing.offlineTimer); existing.offlineTimer = null; }
      // A stale socket whose close we have not seen yet must not later mark the new connection offline.
      // A node that was paired before (same label, persisted in state) rejoins paired after a restart/update.
      let claimed = existing ? existing.claimed : Boolean(!created && saved.claimed);
      let autoPaired = false;
      if (!claimed && this.autoPair) {
        // Unattended machines: a node that connects with the server token joins the fleet by itself.
        claimed = true;
        autoPaired = true;
        saved.claimed = true;
        this.meta.set(metaKey, saved);
        this.onChange(this);
      }
      // A PC the operator pressed STOP on stays stopped after it reboots (label is remembered).
      const keepHeld = this.heldMeta.has(metaKey);
      const node = {
        id, code, name: displayName,
        os: String(msg.os || 'unknown').slice(0, 32), caps: Array.isArray(msg.caps) ? msg.caps : [],
        version: msg.version || PROTOCOL_VERSION, appVersion,
        autoUpdate: msg.autoUpdate !== false,
        claimed, online: !keepHeld, reconnecting: false, held: keepHeld,
        mac: typeof msg.mac === 'string' ? msg.mac.slice(0, 32) : null,
        ips: Array.isArray(msg.ips) ? msg.ips.filter((s) => typeof s === 'string' && s.trim()).slice(0, 4).map((s) => s.trim().slice(0, 45)) : [],
        host: typeof msg.host === 'string' ? msg.host.slice(0, 64) : null,
        metaKey, meta: { tags: [...saved.tags], note: saved.note },
        monitors, lastSeen: this.now(), stats: existing ? existing.stats : {}, conn,
        watchers: existing ? existing.watchers : new Set(), want: null,
        lastFrame: {}, thumbAt: {}, offlineTimer: null, lastClose: existing ? existing.lastClose || '' : '',
      };
      this.held.delete(id);
      if (keepHeld) this.held.add(id);
      else {
        // A fresh agent connection (manual start, auto-update) clears an in-memory hold.
        node.held = false;
      }
      this.nodes.set(id, node);
      conn.role = 'agent'; conn.nodeId = id;
      conn.sendJson({ t: 'registered', nodeId: id, code });
      if (autoPaired) this.recordAudit('pair.auto', node, node.name + ' auto-paired (auto-pair is on)');
      if (keepHeld) {
        // Stay stopped: tell the agent to hold and back the message up by closing the socket.
        try { conn.sendJson({ t: 'hold', on: true }); } catch { /* ignore */ }
        const heldConn = conn;
        this.schedule(() => { if (node.conn === heldConn) { try { heldConn.close(); } catch { /* ignore */ } } }, 1500);
        this.recordAudit('node.hold', node, node.name + ' stayed stopped after reboot (operator pressed STOP before)');
        this.broadcastRoster();
        return;
      }
      // Auto-update: if this agent is older than the server, announce the server version (unless it opted out).
      if (this.serverVersion && node.autoUpdate && compareVersions(this.serverVersion, appVersion || '0.0.0') > 0) {
        conn.sendJson({ t: 'update', version: this.serverVersion, notes: 'server ' + this.serverVersion + ' > agent ' + (appVersion || 'unknown') });
        this.recordAudit('update.announce', node, 'update offered to ' + node.name + ': ' + appVersion + ' -> ' + this.serverVersion);
      }
      // Absorb fast reconnects quietly: only a node that had truly gone offline logs a new "online" line.
      if (!wasReconnecting) this.recordAudit('node.online', node, (wasHeld ? node.name + ' resumed by operator' : node.name + ' connected (' + node.os + ')'));
      if (created) this.onChange(this);
      this.broadcastRoster();
      // Resume streaming for consoles that were already watching this node (same id, watchers kept).
      if (node.watchers.size) this.syncWant(node);
      return;
    }
    if (msg.role === 'console') {
      conn.role = 'console';
      this.consoles.add(conn);
      const auth = conn.auth || { role: 'admin', name: 'owner' };
      conn.sendJson({
        t: 'you', role: auth.role, name: auth.name,
        caps: [...(CAPABILITIES[auth.role] || CAPABILITIES.admin)],
      });
      conn.sendJson({ t: 'roster', ...this.rosterFor(conn) });
      if (typeof this.livefacePresence === 'function') {
        try { conn.sendJson({ t: 'liveface', presence: this.livefacePresence() }); } catch { /* ignore */ }
      }
      return;
    }
    conn.sendJson({ t: 'error', message: 'unknown role' });
  }

  // Close live console connections presenting a revoked operator token (called by the revoke route).
  dropOperator(id) {
    for (const c of [...this.consoles]) {
      if (!c.auth || c.auth.kind !== 'operator' || c.auth.id !== id) continue;
      try { c.sendJson({ t: 'error', code: 'unauthorized', message: 'access revoked — this token is no longer valid' }); } catch { /* ignore */ }
      try { c.close(); } catch { /* ignore */ }
    }
  }

  // Close open-mode consoles still connected when the token gate turns on.
  closeOpenConsoles() {
    for (const c of [...this.consoles]) {
      if (!c.auth || c.auth.kind !== 'open') continue;
      try { c.sendJson({ t: 'error', code: 'unauthorized', message: 'server now requires an access token' }); } catch { /* ignore */ }
      try { c.close(); } catch { /* ignore */ }
    }
  }

  findByCode(code) {
    const c = String(code).toUpperCase();
    for (const n of this.nodes.values()) if (n.code === c) return n;
    return null;
  }

  onClaim(conn, msg) {
    if (conn.role !== 'console') { conn.sendJson({ t: 'error', message: 'only a console can pair' }); return; }
    const now = this.now();
    if (conn.claimLockedUntil && now < conn.claimLockedUntil) {
      const wait = Math.ceil((conn.claimLockedUntil - now) / 1000);
      conn.sendJson({ t: 'error', message: 'too many wrong codes — retry in ' + wait + 's', code: 'locked' });
      return;
    }
    const node = (typeof msg.nodeId === 'string' && msg.nodeId)
      ? this.nodes.get(msg.nodeId)
      : this.findByCode(msg.code);
    if (!node) {
      conn.claimFails = (conn.claimFails || 0) + 1;
      if (conn.claimFails >= this.maxClaimFails) {
        conn.claimFails = 0;
        conn.claimLockedUntil = now + this.claimLockMs;
        this.recordAudit('pair.locked', null, 'pairing paused after ' + this.maxClaimFails + ' wrong codes');
        conn.sendJson({ t: 'error', message: 'too many wrong codes — pairing paused for ' + Math.round(this.claimLockMs / 1000) + 's', code: 'locked' });
        return;
      }
      const label = String(msg.code || msg.nodeId || '').toUpperCase();
      this.recordAudit('pair.failed', null, 'wrong pairing code: ' + label);
      conn.sendJson({
        t: 'error',
        code: 'no_such_code',
        message: 'no node with code ' + label + ' on this server — the code changes when the agent reconnects; click the pending node to pair',
      });
      return;
    }
    conn.claimFails = 0;
    conn.claimLockedUntil = 0;
    node.claimed = true;
    const entry = this.meta.get(node.metaKey);
    if (entry && !entry.claimed) { entry.claimed = true; this.meta.set(node.metaKey, entry); this.onChange(this); }
    this.recordAudit('pair', node, node.name + ' paired with console', conn.auth && conn.auth.kind === 'operator' ? { by: conn.auth.name } : {});
    conn.sendJson({ t: 'claimed', nodeId: node.id });
    this.broadcastRoster();
  }

  onMeta(conn, msg) {
    if (conn.role !== 'console') { conn.sendJson({ t: 'error', message: 'only a console can edit node metadata' }); return; }
    const node = this.nodes.get(msg.nodeId);
    if (!node) { conn.sendJson({ t: 'error', message: 'unknown node ' + msg.nodeId, code: 'no_such_node' }); return; }
    const entry = this.meta.get(node.metaKey) || { name: node.name, tags: [], note: '' };
    let changed = false;
    if (typeof msg.name === 'string' && msg.name.trim()) {
      const nextName = msg.name.trim().slice(0, 64);
      if (nextName !== node.name) { node.name = nextName; entry.name = nextName; changed = true; }
    }
    if (Array.isArray(msg.tags)) {
      const seen = new Set();
      const tags = [];
      for (const raw of msg.tags) {
        const t = String(raw).trim().slice(0, 24);
        if (!t || seen.has(t.toLowerCase())) continue;
        seen.add(t.toLowerCase());
        tags.push(t);
        if (tags.length >= 8) break;
      }
      entry.tags = tags;
      node.meta.tags = [...tags];
      changed = true;
    }
    if (typeof msg.note === 'string') {
      const note = msg.note.slice(0, 4000);
      entry.note = note;
      node.meta.note = note;
      changed = true;
    }
    this.meta.set(node.metaKey, entry);
    if (changed) {
      this.recordAudit('node.meta', node, node.name + ' labels/notes updated');
      this.onChange(this);
    }
    this.broadcastRoster();
  }

  // One-click per-machine stop: cam + screens stop on the remote PC and its link is held closed
  // until the operator clicks Resume. Roster carries held:true so every console shows it stopped.
  isHeld(nodeId) {
    return this.held.has(String(nodeId || ''));
  }

  onHold(conn, msg) {
    const node = this.nodes.get(msg.nodeId);
    if (!node) { conn.sendJson({ t: 'error', message: 'unknown node ' + msg.nodeId, code: 'no_such_node' }); return; }
    const by = conn.auth && conn.auth.kind === 'operator' ? { by: conn.auth.name } : {};
    if (msg.on) {
      this.held.add(node.id);
      if (node.metaKey) this.heldMeta.add(node.metaKey);
      node.held = true;
      node.online = false;
      node.reconnecting = false;
      node.want = null;
      node.lastSeen = this.now();
      if (node.offlineTimer != null) { this.cancelSchedule(node.offlineTimer); node.offlineTimer = null; }
      const c = node.conn;
      if (c) {
        try { c.sendJson({ t: 'hold', on: true }); } catch { /* ignore */ }
        // Old agents ignore the hold message: close their socket as a fallback so the button still works.
        this.schedule(() => { if (node.conn === c) { try { c.close(); } catch { /* ignore */ } } }, 1500);
      }
      this.recordAudit('node.hold', node, node.name + ' disconnected by operator — cam + screen stopped', by);
    } else {
      this.held.delete(node.id);
      if (node.metaKey) this.heldMeta.delete(node.metaKey);
      node.held = false;
      const c = node.conn;
      if (c) {
        node.online = true;
        node.reconnecting = false;
        try { c.sendJson({ t: 'hold', on: false }); } catch { /* ignore */ }
        if (node.watchers.size) this.syncWant(node);
      }
      this.recordAudit('node.resume', node, node.name + ' reconnected by operator', by);
    }
    this.onChange(this);
    this.broadcastRoster();
  }

  onWatch(conn, msg) {
    if (conn.role !== 'console') { conn.sendJson({ t: 'error', message: 'only a console can watch' }); return; }
    const node = this.nodes.get(msg.nodeId);
    if (!node) { conn.sendJson({ t: 'error', message: 'unknown node ' + msg.nodeId, code: 'no_such_node' }); return; }
    node.watchers.add(conn);
    conn.watching = conn.watching || new Set();
    conn.watching.add(node.id);
    conn.wants = conn.wants || new Map();
    const screens = msg.screen === false ? [] : selectScreens(
      msg.screens !== undefined ? msg.screens : (msg.screen === false ? [] : undefined), node.monitors);
    conn.wants.set(node.id, {
      cam: msg.cam !== false,
      screen: msg.screen !== false,
      screens,
      fps: Number.isFinite(msg.fps) && msg.fps > 0 ? Math.min(30, msg.fps) : DEFAULT_WANT.fps,
      quality: normalizeQuality(msg.quality),
      // Null when the console predates camera modes: the agent keeps its legacy cam behaviour.
      camMode: isCamMode(msg.camMode) ? normalizeCamMode(msg.camMode) : null,
    });
    this.syncWant(node);
  }

  onRelease(conn, msg) {
    const node = this.nodes.get(msg.nodeId);
    if (!node) return;
    node.watchers.delete(conn);
    if (conn.watching) conn.watching.delete(node.id);
    if (conn.wants) conn.wants.delete(node.id);
    this.syncWant(node);
  }

  // Aggregate what every console watching this node wants into one stream request for the agent.
  syncWant(node) {
    if (!node.online || !node.conn) return;
    let cam = false, screen = false, fps = 0, any = false;
    const qualities = [];
    const camModes = [];
    const screens = new Set();
    const known = new Set((node.monitors || []).map((m) => m.index));
    for (const w of node.watchers) {
      // Per-console want is stored on the connection (set by onWatch msg fields with defaults).
      const want = w.wants && w.wants.get(node.id);
      if (!want) continue;
      any = true;
      if (want.cam) cam = true;
      if (want.screen) {
        screen = true;
        // Screens that vanished (monitor unplugged) are dropped from the aggregate.
        for (const m of (Array.isArray(want.screens) && want.screens.length ? want.screens : [0])) {
          if (!known.size || known.has(m)) screens.add(m);
        }
      }
      if (want.fps > fps) fps = want.fps;
      qualities.push(want.quality);
      if (want.camMode) camModes.push(want.camMode);
    }
    if (screen && !screens.size) screens.add(0);
    const next = {
      cam, screen, screens: screen ? [...screens].sort((a, b) => a - b) : [],
      fps: fps || DEFAULT_WANT.fps, quality: any ? aggregateQuality(qualities) : 'lan',
    };
    // Only include camMode when a watcher asked for one (keeps old consoles/agents compatible).
    if (camModes.length) next.camMode = aggregateCamMode(camModes);
    const prev = node.want;
    if (prev && prev.cam === next.cam && prev.screen === next.screen && prev.fps === next.fps
      && prev.quality === next.quality && prev.camMode === next.camMode
      && JSON.stringify(prev.screens || []) === JSON.stringify(next.screens)) return;
    node.want = next;
    node.conn.sendJson({ t: 'watchset', ...next });
  }

  onStats(conn, msg) {
    if (conn.role !== 'agent' || !conn.nodeId) return;
    const node = this.nodes.get(conn.nodeId);
    if (!node || node.conn !== conn) return;
    node.stats = msg.stats && typeof msg.stats === 'object' ? msg.stats : {};
    if (typeof node.stats.appVersion === 'string') node.appVersion = node.stats.appVersion.slice(0, 32);
    if (Array.isArray(node.stats.monitors)) {
      const nextMonitors = normalizeMonitors(node.stats.monitors);
      if (JSON.stringify(nextMonitors) !== JSON.stringify(node.monitors)) {
        node.monitors = nextMonitors;
        node.want = null; // force a fresh watchset so the agent streams the current monitor set
        this.syncWant(node);
      }
    }
    node.lastSeen = this.now();
    this.broadcastRoster();
  }

  relayToNode(conn, msg, kind) {
    if (conn.role !== 'console') { conn.sendJson({ t: 'error', message: kind + ' requires a console connection' }); return; }
    const node = this.nodes.get(msg.nodeId);
    if (!node || !node.online || !node.conn) {
      conn.sendJson({ t: 'error', message: 'node offline: ' + msg.nodeId, code: 'offline' });
      return;
    }
    if (kind === 'cmd') {
      const detail = msg.name === 'shell' && msg.args && msg.args.command ? ': ' + String(msg.args.command).slice(0, 120) : '';
      this.recordAudit(msg.name === 'update' ? 'node.update' : 'cmd', node, (msg.name === 'update' ? 'update requested' : 'cmd ' + msg.name) + detail, conn.auth && conn.auth.kind === 'operator' ? { by: conn.auth.name } : {});
    }
    node.conn.sendJson({ ...msg, nodeId: node.id });
  }

  onChat(conn, msg) {
    const nodeId = conn.role === 'agent' ? conn.nodeId : msg.nodeId;
    const out = {
      t: 'chat', nodeId,
      from: conn.role === 'agent' ? 'agent' : 'operator',
      text: String(msg.text).slice(0, 4000),
      ts: msg.ts || this.now(),
    };
    if (conn.role === 'console' && conn.auth && conn.auth.kind === 'operator') out.by = conn.auth.name;
    const node = this.nodes.get(nodeId);
    if (conn.role === 'console' && node && node.online && node.conn) node.conn.sendJson(out);
    this.broadcastToConsoles(out, nodeId);
    if (node) {
      const list = this.chats.get(node.metaKey) || [];
      list.push(out);
      if (list.length > this.chatSize) list.splice(0, list.length - this.chatSize);
      this.chats.set(node.metaKey, list);
      this.onChange(this);
    }
  }

  handleBinary(conn, buf) {
    if (conn.role !== 'agent' || !conn.nodeId) return;
    const node = this.nodes.get(conn.nodeId);
    if (!node || node.conn !== conn) return;
    const header = readFrameHeader(buf);
    const kind = header && header.k === 'cam' ? 'cam' : (header && header.k ? 'screen' : null);
    const mon = header && kind === 'screen' ? (Number(header.m) || 0) : 0;
    for (const w of node.watchers) {
      if (w.closed) continue;
      // Backpressure per stream kind: when a watcher's socket is backed up the big screen frames
      // yield first (half the budget), so the small camera frames and control replies keep flowing
      // to that console; a socket backed up past the full budget drops everything.
      const backlog = w.bufferedBytes || 0;
      if (this.slowWatcherBytes) {
        const cap = kind === 'screen' ? Math.round(this.slowWatcherBytes / 2) : this.slowWatcherBytes;
        if (backlog > cap) continue;
      }
      // Per-watcher filtering: only forward the sources and monitors that console asked for.
      if (header && kind) {
        const want = w.wants && w.wants.get(node.id);
        if (want) {
          if (kind === 'cam' && !want.cam) continue;
          if (kind === 'screen' && (!want.screen || !want.screens.includes(mon))) continue;
        }
      }
      w.sendBinary(buf);
    }
    if (!header || !header.k) return;
    const key = header.k === 'screen' ? 'screen:' + mon : 'cam';
    node.lastFrame = node.lastFrame || {};
    node.lastFrame[key] = { header };
    // Fleet-wall thumbnail: forward a throttled frame to consoles not watching this node.
    const now = this.now();
    const last = (node.thumbAt && node.thumbAt[key]) || 0;
    if (now - last < this.thumbEvery) return;
    node.thumbAt = node.thumbAt || {};
    node.thumbAt[key] = now;
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    const headLen = (bytes[0] << 8) | bytes[1];
    if (bytes.length < 2 + headLen) return;
    const out = Buffer.from(encodeFrame({ ...header, nodeId: node.id, thumb: true }, bytes.subarray(2 + headLen)));
    for (const c of this.consoles) {
      if (c.closed) continue;
      if (c.watching && c.watching.has(node.id)) continue;
      try { c.sendBinary(out); } catch { /* ignore */ }
    }
  }

  handleClose(conn) {
    if (conn.role === 'console') {
      this.consoles.delete(conn);
      if (conn.watching) {
        for (const id of conn.watching) {
          const node = this.nodes.get(id);
          if (!node) continue;
          node.watchers.delete(conn);
          this.syncWant(node);
        }
        conn.watching.clear();
      }
    } else if (conn.role === 'agent' && conn.nodeId) {
      const node = this.nodes.get(conn.nodeId);
      // Ignore a superseded socket closing after the agent already reconnected under the same id.
      if (!node || node.conn !== conn) return;
      if (node.held || this.held.has(node.id)) {
        // Disconnected by the operator: no grace window, no reconnect churn, no offline alert.
        node.conn = null;
        node.online = false;
        node.reconnecting = false;
        node.want = null;
        node.lastSeen = this.now();
        this.broadcastRoster();
        return;
      }
      const reason = describeClose(conn);
      node.conn = null;
      node.online = false;
      node.reconnecting = true;
      node.want = null;
      node.lastSeen = this.now();
      node.lastClose = reason;
      // Debounce: a quick reconnect keeps id, pairing and watchers and never shows as offline.
      if (this.offlineGraceMs <= 0) { this.markOffline(node, reason); return; }
      const timer = this.schedule(() => {
        node.offlineTimer = null;
        if (node.conn) return; // reconnected inside the grace window
        this.markOffline(node, reason);
      }, this.offlineGraceMs);
      node.offlineTimer = timer;
      this.broadcastRoster();
    }
  }

  markOffline(node, reason) {
    node.online = false;
    node.reconnecting = false;
    node.want = null;
    this.recordAudit('node.offline', node, node.name + ' went offline' + (reason ? ' (' + reason + ')' : ''));
    for (const w of node.watchers) {
      try { w.sendJson({ t: 'error', message: 'node went offline: ' + node.name, code: 'offline' }); } catch { /* ignore */ }
    }
    this.broadcastRoster();
  }

  rosterFor(conn) {
    const nodes = [];
    const pending = [];
    for (const n of this.nodes.values()) {
      const pub = {
        id: n.id, name: n.name, os: n.os, caps: n.caps, online: n.online, reconnecting: Boolean(n.reconnecting), held: Boolean(n.held), claimed: n.claimed,
        stats: n.stats, lastSeen: n.lastSeen, mac: n.mac, appVersion: n.appVersion,
        ips: Array.isArray(n.ips) ? n.ips : [], host: n.host || null,
        monitors: n.monitors || normalizeMonitors(null), lastClose: n.lastClose || '',
        tags: n.meta.tags, note: n.meta.note,
        chat: (this.chats.get(n.metaKey) || []).slice(-30),
      };
      if (n.claimed) nodes.push(pub);
      else if (n.online) pending.push({ id: n.id, name: n.name, os: n.os });
    }
    return { nodes, pending };
  }

  broadcastRoster() {
    for (const c of this.consoles) {
      if (c.closed) continue;
      try { c.sendJson({ t: 'roster', ...this.rosterFor(c) }); } catch { /* ignore */ }
    }
  }

  broadcastToConsoles(msg, nodeId) {
    for (const c of this.consoles) {
      if (c.closed) continue;
      if (nodeId && !(c.watching && c.watching.has(nodeId))) continue;
      try { c.sendJson(msg); } catch { /* ignore */ }
    }
  }
}
