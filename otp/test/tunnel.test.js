import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { parseTunnelUrl, webhookUrls, tunnelCommand, startTunnel, createTunnelController } from '../tunnel.mjs';

function fakeSpawn(script) {
  const calls = [];
  const fn = (cmd, args) => {
    calls.push({ cmd, args });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => { child.killed = true; };
    const steps = script(cmd, args, child);
    if (steps) for (const [delay, run] of steps) setTimeout(() => run(child), delay);
    return child;
  };
  fn.calls = calls;
  return fn;
}

test('parseTunnelUrl reads cloudflared and ngrok output', () => {
  assert.equal(parseTunnelUrl('INF |  https://brave-lion-1234.trycloudflare.com  |'), 'https://brave-lion-1234.trycloudflare.com');
  assert.equal(parseTunnelUrl('t=2026 url=https://abc.ngrok-free.app'), 'https://abc.ngrok-free.app');
  assert.equal(parseTunnelUrl('{"url":"https://xyz.ngrok.io"}'), 'https://xyz.ngrok.io');
  assert.equal(parseTunnelUrl('nothing here'), '');
  assert.deepEqual(webhookUrls('https://a.test/'), { twilio: 'https://a.test/webhooks/twilio', telnyx: 'https://a.test/webhooks/telnyx' });
  assert.deepEqual(webhookUrls(''), { twilio: '', telnyx: '' });
  assert.equal(tunnelCommand('ngrok', 8791).cmd, 'ngrok');
  assert.deepEqual(tunnelCommand('cloudflared', 8791).args.slice(0, 3), ['tunnel', '--url', 'http://127.0.0.1:8791']);
});

test('startTunnel resolves the URL, and stop kills the child', async () => {
  const spawnImpl = fakeSpawn((cmd, args, child) => {
    if (cmd !== 'cloudflared') return null;
    return [[10, (c) => c.stderr.emit('data', 'INF https://otp-test.trycloudflare.com ready')]];
  });
  const res = await startTunnel({ port: 8791, spawnImpl });
  assert.equal(res.ok, true);
  assert.equal(res.provider, 'cloudflared');
  assert.equal(res.url, 'https://otp-test.trycloudflare.com');
  res.stop();
});

test('startTunnel falls back to ngrok when cloudflared is missing', async () => {
  const spawnImpl = fakeSpawn((cmd, args, child) => {
    if (cmd === 'cloudflared') {
      return [[5, (c) => c.emit('error', Object.assign(new Error('spawn cloudflared ENOENT'), { code: 'ENOENT' }))]];
    }
    return [[10, (c) => c.stdout.emit('data', 'url=https://otp.ngrok.app\n')]];
  });
  const res = await startTunnel({ port: 8791, spawnImpl });
  assert.equal(res.ok, true);
  assert.equal(res.provider, 'ngrok');
  assert.equal(res.url, 'https://otp.ngrok.app');
});

test('startTunnel reports a plain error when no tunnel binary exists', async () => {
  const spawnImpl = fakeSpawn((cmd, args, child) => [
    [5, (c) => c.emit('error', Object.assign(new Error('spawn ' + cmd + ' ENOENT'), { code: 'ENOENT' }))],
  ]);
  const res = await startTunnel({ port: 8791, spawnImpl });
  assert.equal(res.ok, false);
  assert.match(res.error, /cloudflared: not installed/);
  assert.match(res.error, /ngrok: not installed/);
});

test('tunnel controller tracks running state and stops cleanly', async () => {
  let stopped = 0;
  const ctl = createTunnelController({
    port: 8791,
    startImpl: async () => ({ ok: true, provider: 'cloudflared', url: 'https://c.test', stop: () => { stopped++; } }),
  });
  assert.equal(ctl.status().running, false);
  const started = await ctl.start();
  assert.equal(started.ok, true);
  assert.equal(ctl.status().running, true);
  assert.equal(ctl.status().url, 'https://c.test');
  const again = await ctl.start();
  assert.equal(again.url, 'https://c.test');
  const stoppedRes = ctl.stop();
  assert.equal(stoppedRes.running, false);
  assert.equal(stopped, 1);

  const failing = createTunnelController({ port: 1, startImpl: async () => ({ ok: false, error: 'no binary' }) });
  const res = await failing.start();
  assert.equal(res.ok, false);
  assert.equal(failing.status().error, 'no binary');
  assert.equal(failing.status().running, false);
});
