import test from 'node:test';
import assert from 'node:assert/strict';
import { isValidDomain, normalizeDomain, buildCaddyfile, domainCheck, HOSTING_OPTIONS } from '../scripts/domain.js';

test('isValidDomain + normalizeDomain accept real hosts and reject junk', () => {
  assert.equal(isValidDomain('rmm.example.com'), true);
  assert.equal(isValidDomain('a.b.co'), true);
  assert.equal(isValidDomain('localhost'), false);
  assert.equal(isValidDomain('bad_domain.com'), false);
  assert.equal(isValidDomain('-x.com'), false);
  assert.equal(isValidDomain(''), false);
  assert.equal(isValidDomain('203.0.113.10'), true);
  assert.equal(normalizeDomain('HTTPS://RMM.Example.com/path?x=1'), 'rmm.example.com');
});

test('buildCaddyfile renders an HTTPS reverse proxy for the console port', () => {
  const text = buildCaddyfile({ domain: 'rmm.example.com', port: 8787, email: 'ops@example.com' });
  assert.match(text, /\{\n\temail ops@example\.com\n\}/);
  assert.match(text, /rmm\.example\.com \{/);
  assert.match(text, /reverse_proxy 127\.0\.0\.1:8787/);
  assert.match(text, /--public-url https:\/\/rmm\.example\.com --trust-proxy/);
  assert.match(text, /encode zstd gzip/);
  assert.throws(() => buildCaddyfile({ domain: 'not a host' }), /invalid domain/);
});

test('domainCheck: DNS ok + HTTPS ok is ready', async () => {
  const res = await domainCheck({
    domain: 'rmm.example.com', expectIp: '203.0.113.10',
    resolve4: async () => ['203.0.113.10'], resolve6: async () => [],
    probe: async (url) => { assert.equal(url, 'https://rmm.example.com/api/health'); return { ok: true, status: 200, json: { ok: true, app: 'Swift RMM', version: '0.3.0' } }; },
  });
  assert.equal(res.ok, true);
  assert.match(res.verdict, /ready/);
  assert.equal(res.checks.find((c) => c.name === 'https').ok, true);
  assert.equal(res.checks.find((c) => c.name === 'points-here').ok, true);
});

test('domainCheck: missing DNS, wrong IP and TLS failure each explain what to do', async () => {
  const noDns = await domainCheck({
    domain: 'rmm.example.com',
    resolve4: async () => { throw new Error('ENOTFOUND'); }, resolve6: async () => { throw new Error('ENOTFOUND'); },
    probe: async () => { throw new Error('should not probe'); },
  });
  assert.equal(noDns.ok, false);
  assert.match(noDns.verdict, /no DNS record/);
  assert.match(noDns.hint, /A record/);

  const wrongIp = await domainCheck({
    domain: 'rmm.example.com', expectIp: '203.0.113.10',
    resolve4: async () => ['198.51.100.7'], resolve6: async () => [],
    probe: async () => ({ ok: true, status: 200, json: { ok: true } }),
  });
  assert.equal(wrongIp.ok, false);
  assert.match(wrongIp.verdict, /points somewhere else/);

  const noTls = await domainCheck({
    domain: 'rmm.example.com',
    resolve4: async () => ['203.0.113.10'], resolve6: async () => [],
    probe: async () => ({ ok: false, status: 502, json: null }),
  });
  assert.equal(noTls.ok, false);
  assert.match(noTls.verdict, /HTTPS not answering/);
  assert.match(noTls.hint, /Caddy/);

  const badDomain = await domainCheck({ domain: 'nope' });
  assert.equal(badDomain.ok, false);
  assert.match(badDomain.verdict, /invalid domain/);
});

test('HOSTING_OPTIONS covers own domain, Cloudflare, Tailscale, DuckDNS and LAN', () => {
  const names = HOSTING_OPTIONS.map((o) => o.name).join(' | ');
  for (const needle of ['Own domain', 'Cloudflare Tunnel', 'Tailscale', 'DuckDNS', 'LAN']) assert.ok(names.includes(needle), needle);
  for (const o of HOSTING_OPTIONS) assert.ok(o.steps.length >= 2);
});
