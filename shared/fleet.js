// Fleet dashboard model: status classification, counts, health, filtering and CSV.
// Pure functions shared by the console dashboard overlay and tests.

export const DASH_TABS = ['all', 'online', 'reconnecting', 'held', 'offline', 'pending'];

export function nodeStatus(node) {
  if (!node) return 'offline';
  if (node.held) return 'held';
  if (node.online) return 'online';
  return node.reconnecting ? 'reconnecting' : 'offline';
}

export function nodeIp(node) {
  const ips = node && Array.isArray(node.ips) ? node.ips : [];
  const hit = ips.find((ip) => typeof ip === 'string' && ip.trim());
  return hit ? hit.trim() : '';
}

export function fleetCounts(nodes = [], pending = []) {
  const counts = { all: 0, online: 0, reconnecting: 0, offline: 0, held: 0, pending: 0 };
  for (const n of nodes) {
    counts.all += 1;
    counts[nodeStatus(n)] += 1;
  }
  counts.pending = pending.length;
  counts.all += pending.length;
  return counts;
}

export function fleetHealth(nodes = []) {
  if (!nodes.length) return 0;
  const up = nodes.filter((n) => nodeStatus(n) === 'online').length;
  return Math.round((up / nodes.length) * 100);
}

export function fmtAgo(ts, now = Date.now()) {
  const t = Number(ts);
  if (!Number.isFinite(t) || t <= 0) return 'never';
  const sec = Math.max(0, Math.round((now - t) / 1000));
  if (sec < 5) return 'just now';
  if (sec < 60) return sec + 's ago';
  if (sec < 3600) return Math.floor(sec / 60) + 'm ago';
  if (sec < 86400) return Math.floor(sec / 3600) + 'h ago';
  return Math.floor(sec / 86400) + 'd ago';
}

export function fleetRow(node, now = Date.now()) {
  const st = node.stats || {};
  const status = nodeStatus(node);
  const monitors = Array.isArray(node.monitors) ? node.monitors : (Array.isArray(st.monitors) ? st.monitors : []);
  return {
    id: String(node.id || ''),
    name: String(node.name || node.id || 'node'),
    ip: nodeIp(node),
    os: String(node.os || 'unknown'),
    agentVersion: String(node.appVersion || st.appVersion || ''),
    status,
    held: Boolean(node.held),
    cpu: Number.isFinite(st.cpu) ? st.cpu : null,
    mem: Number.isFinite(st.mem) ? st.mem : null,
    screens: monitors.length,
    camFps: Number(st.fpsCam) || 0,
    screenFps: Number(st.fpsScreen) || 0,
    mac: String(node.mac || ''),
    tags: Array.isArray(node.tags) ? node.tags.slice(0, 8).map(String) : [],
    note: String(node.note || ''),
    lastSeen: Number.isFinite(node.lastSeen) ? node.lastSeen : null,
    ago: status === 'online' ? 'now' : fmtAgo(node.lastSeen, now),
    pending: false,
  };
}

export function fleetRows(nodes = [], pending = [], now = Date.now()) {
  const rows = nodes.map((n) => fleetRow(n, now));
  for (const p of pending) {
    rows.push({
      id: String(p.id || ''), name: String(p.name || p.id || 'pending'), ip: nodeIp(p), os: String(p.os || 'unknown'),
      agentVersion: '', status: 'pending', held: false, cpu: null, mem: null, screens: 0, camFps: 0, screenFps: 0,
      mac: String(p.mac || ''), tags: [], note: '', lastSeen: null, ago: 'waiting', pending: true,
    });
  }
  return rows;
}

export function rowMatches(row, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;
  return [row.name, row.ip, row.os, row.agentVersion, row.status, ...(row.tags || []), row.note]
    .some((s) => String(s || '').toLowerCase().includes(q));
}

export function filterFleetRows(rows = [], { tab = 'all', query = '' } = {}) {
  const status = DASH_TABS.includes(tab) ? tab : 'all';
  return rows.filter((r) => (status === 'all' || r.status === status) && rowMatches(r, query));
}

export function fleetSummary(nodes = [], pending = [], now = Date.now()) {
  const rows = fleetRows(nodes, pending, now);
  const online = rows.filter((r) => r.status === 'online');
  const avg = (pick) => {
    const vals = online.map(pick).filter((v) => Number.isFinite(v));
    return vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) : null;
  };
  return {
    counts: fleetCounts(nodes, pending),
    health: fleetHealth(nodes),
    camLive: online.filter((r) => r.camFps > 0).length,
    screensLive: online.filter((r) => r.screenFps > 0).length,
    totalFps: online.reduce((sum, r) => sum + r.camFps + r.screenFps, 0),
    avgCpu: avg((r) => r.cpu),
    avgMem: avg((r) => r.mem),
  };
}

export function rowsToCsv(rows = []) {
  const head = ['Hostname / Alias', 'IP Address', 'Agent & OS', 'Status', 'Agent Version', 'CPU %', 'RAM %', 'Screens', 'Last Seen', 'Tags'];
  const esc = (v) => {
    const s = String(v == null ? '' : v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [head.map(esc).join(',')];
  for (const r of rows) {
    lines.push([
      r.name, r.ip, r.os, String(r.status || '').toUpperCase(), r.agentVersion,
      r.cpu == null ? '' : r.cpu, r.mem == null ? '' : r.mem, r.screens, r.ago, (r.tags || []).join(' '),
    ].map(esc).join(','));
  }
  return lines.join('\n') + '\n';
}
