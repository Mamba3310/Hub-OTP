// Domain + HTTPS helper: writes a Caddyfile, checks DNS/HTTPS, lists hosting options.
// Usage:
//   node scripts/domain.js options
//   node scripts/domain.js caddy --domain rmm.example.com [--port 8787] [--email you@example.com] [--out deploy/Caddyfile]
//   node scripts/domain.js check --domain rmm.example.com [--expect-ip 203.0.113.10] [--path /api/health]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dns from 'node:dns/promises';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function isValidDomain(name) {
  const d = String(name || '').trim().toLowerCase().replace(/\.$/, '');
  if (!d || d.length > 253) return false;
  if (/^\d+(\.\d+){3}$/.test(d)) return true; // raw IPv4 is allowed for check
  return /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d);
}

export function normalizeDomain(name) {
  return String(name || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
}

// Caddy termination: automatic Let's Encrypt HTTPS on 443, WebSocket upgrades pass through untouched.
export function buildCaddyfile({ domain, port = 8787, email = '' } = {}) {
  const d = normalizeDomain(domain);
  if (!isValidDomain(d)) throw new Error('invalid domain: ' + domain);
  const lines = [];
  if (email) lines.push('{', '\temail ' + email, '}', '');
  lines.push(
    d + ' {',
    '\tencode zstd gzip',
    '\treverse_proxy 127.0.0.1:' + Number(port || 8787),
    '}',
    '',
    '# 1. Point an A (and AAAA if IPv6) record for ' + d + ' at this machine, open ports 80 + 443.',
    '# 2. Run: caddy run --config <this file>',
    '# 3. Start the console behind it: node server.js --token SECRET --public-url https://' + d + ' --trust-proxy',
    '',
  );
  return lines.join('\n');
}

// DNS + HTTPS readiness check. All network calls are injectable for tests.
export async function domainCheck({ domain, expectIp = '', port = 443, pathName = '/api/health', resolve4 = dns.resolve4, resolve6 = dns.resolve6, probe = defaultProbe } = {}) {
  const d = normalizeDomain(domain);
  const checks = [];
  if (!isValidDomain(d)) return { ok: false, verdict: 'invalid domain name', checks: [{ name: 'format', ok: false, detail: String(domain) }] };
  checks.push({ name: 'format', ok: true, detail: d });

  let a = [], aaaa = [];
  try { a = await resolve4(d); } catch { /* no A record */ }
  try { aaaa = await resolve6(d); } catch { /* no AAAA record */ }
  const hasIp = a.length > 0 || aaaa.length > 0;
  checks.push({ name: 'dns', ok: hasIp, detail: hasIp ? ('A ' + (a.join(', ') || '-') + (aaaa.length ? ' / AAAA ' + aaaa.join(', ') : '')) : 'no A/AAAA record yet' });
  if (expectIp) {
    const match = [...a, ...aaaa].includes(expectIp);
    checks.push({ name: 'points-here', ok: match, detail: match ? 'resolves to ' + expectIp : 'expected ' + expectIp + ', got ' + ([...a, ...aaaa].join(', ') || 'nothing') });
  }

  let https;
  if (hasIp) {
    try {
      const res = await probe('https://' + d + (port !== 443 ? ':' + port : '') + pathName);
      const ok = !!(res && res.ok && res.json && res.json.ok);
      https = { name: 'https', ok, detail: ok ? ('TLS ok, ' + (res.json.app || 'server') + ' ' + (res.json.version || '')) : ('probe returned ' + (res && (res.status || res.error) || 'no response')) };
    } catch (e) {
      https = { name: 'https', ok: false, detail: 'TLS probe failed: ' + (e && e.message || e) };
    }
  } else {
    https = { name: 'https', ok: false, detail: 'skipped: no DNS record yet' };
  }
  checks.push(https);

  const failed = checks.find((c) => !c.ok);
  let verdict = 'ready: domain points here and HTTPS answers with ' + (checks[checks.length - 1].detail || '');
  let hint = '';
  if (!hasIp) { verdict = 'not ready: no DNS record yet'; hint = 'Add an A record for ' + d + ' to this machine\'s public IP (or CNAME it to your tunnel hostname), then re-run.'; }
  else if (expectIp && !checks.find((c) => c.name === 'points-here').ok) { verdict = 'not ready: DNS points somewhere else'; hint = 'Update the A record to ' + expectIp + ' and wait for TTL, or use --expect-ip to match the real host.'; }
  else if (!https.ok) { verdict = 'DNS ok, HTTPS not answering'; hint = 'Put Caddy in front (node scripts/domain.js caddy --domain ' + d + ') and open ports 80 + 443, or run a Cloudflare/Tailscale tunnel.'; }
  return { ok: failed === undefined, verdict, hint, checks };
}

export async function defaultProbe(url, timeoutMs = 8000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctl.signal, headers: { accept: 'application/json' } });
    let json = null;
    try { json = await res.json(); } catch { /* not json */ }
    return { ok: res.ok, status: res.status, json };
  } finally { clearTimeout(timer); }
}

export const HOSTING_OPTIONS = [
  { name: 'Own domain + Caddy', cost: '~$10/yr', steps: ['Buy e.g. rmm-yourname.com (Cloudflare Registrar / Porkbun / Namecheap)', 'A record -> your machine public IP; open 80 + 443', 'node scripts/domain.js caddy --domain rmm.yourname.com', 'caddy run --config deploy/Caddyfile', 'node server.js --token SECRET --public-url https://rmm.yourname.com --trust-proxy'] },
  { name: 'Cloudflare Tunnel (free)', cost: 'free, no port forwarding', steps: ['winget install Cloudflare.cloudflared (or brew/apt)', 'cloudflared tunnel login', 'cloudflared tunnel create swift-rmm', 'cloudflared tunnel route dns swift-rmm rmm.yourname.com', 'cloudflared tunnel run --url http://localhost:8787 swift-rmm', 'Quick demo without a domain: cloudflared tunnel --url http://localhost:8787 (prints https://<random>.trycloudflare.com)'] },
  { name: 'Tailscale Funnel/Serve (free)', cost: 'free, private by default', steps: ['Install Tailscale on the console + nodes', 'tailscale serve --bg 8787   (tailnet only: https://<machine>.<tailnet>.ts.net)', 'tailscale funnel 8787       (public internet)', 'Agents use ws://<tailscale-ip>:8787/ws or wss://<machine>.<tailnet>.ts.net/ws'] },
  { name: 'Free subdomain (DuckDNS)', cost: 'free', steps: ['Create yourname.duckdns.org at duckdns.org pointing at your public IP', 'Still needs port 80/443 forward + Caddy (point --domain yourname.duckdns.org)', 'Good enough for testing; no branded name'] },
  { name: 'Self-signed / LAN only', cost: 'free', steps: ['Skip DNS: agents use ws://<lan-ip>:8787/ws', 'Browsers warn on self-signed TLS; fine for LAN-only fleets'] },
];

function parseArgs(argv) {
  const out = { cmd: argv[2] || 'options', domain: '', port: 8787, email: '', out: path.join('deploy', 'Caddyfile'), expectIp: '', pathName: '/api/health' };
  for (let i = 3; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--domain') out.domain = next() || '';
    else if (a === '--port') out.port = Number(next()) || 8787;
    else if (a === '--email') out.email = next() || '';
    else if (a === '--out') out.out = next() || out.out;
    else if (a === '--expect-ip') out.expectIp = next() || '';
    else if (a === '--path') out.pathName = next() || '/api/health';
    else if (a === '--help' || a === '-h') out.cmd = 'help';
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv);
  if (opts.cmd === 'options' || opts.cmd === 'help') {
    console.log('Domain options for Swift RMM (the console runs on YOUR machine; Uncensored does not host it):\n');
    for (const o of HOSTING_OPTIONS) {
      console.log('- ' + o.name + '  (' + o.cost + ')');
      for (const s of o.steps) console.log('    ' + s);
      console.log('');
    }
    console.log('Commands: node scripts/domain.js caddy --domain <host> | check --domain <host> [--expect-ip <ip>]');
    process.exit(0);
  }
  if (opts.cmd === 'caddy') {
    if (!opts.domain) { console.error('error: --domain <host> required'); process.exit(2); }
    const text = buildCaddyfile({ domain: opts.domain, port: opts.port, email: opts.email });
    const out = path.resolve(ROOT, opts.out);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, text);
    console.log('wrote ' + path.relative(ROOT, out) + ':\n\n' + text);
    process.exit(0);
  }
  if (opts.cmd === 'check') {
    if (!opts.domain) { console.error('error: --domain <host> required'); process.exit(2); }
    const res = await domainCheck({ domain: opts.domain, expectIp: opts.expectIp, port: opts.port === 8787 ? 443 : opts.port, pathName: opts.pathName });
    for (const c of res.checks) console.log((c.ok ? '  ok   ' : '  FAIL ') + c.name.padEnd(13) + c.detail);
    console.log('\n' + res.verdict + (res.hint ? '\n' + res.hint : ''));
    process.exit(res.ok ? 0 : 1);
  }
  console.error('unknown command: ' + opts.cmd + ' (try options | caddy | check)');
  process.exit(2);
}
