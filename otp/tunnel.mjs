// Public HTTPS URL helper: drive cloudflared/ngrok quick tunnels (optional) so Twilio/Telnyx can reach webhooks.
import { spawn } from 'node:child_process';

export function webhookUrls(publicUrl = '') {
  const base = String(publicUrl || '').replace(/\/+$/, '');
  return {
    twilio: base ? base + '/webhooks/twilio' : '',
    telnyx: base ? base + '/webhooks/telnyx' : '',
  };
}

export function parseTunnelUrl(line) {
  const s = String(line || '');
  const cf = s.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
  if (cf) return cf[0];
  const ng = s.match(/url=(https:\/\/[^\s"']+)/i) || s.match(/"url":"(https:\/\/[^"]+)"/i);
  if (ng) return ng[1];
  const any = s.match(/https:\/\/(?!api\.ngrok\.com|localhost)[^\s"']+/i);
  return any ? any[0] : '';
}

export function tunnelCommand(provider, port, env = {}) {
  if (provider === 'ngrok') return { cmd: env.NGROK_BIN || 'ngrok', args: ['http', String(port), '--log=stdout'] };
  return { cmd: env.CLOUDFLARED_BIN || 'cloudflared', args: ['tunnel', '--url', 'http://127.0.0.1:' + port, '--no-autoupdate'] };
}

// Start a tunnel; resolves { ok, provider, url } or { ok:false, error }. stop() kills the process.
export function startTunnel({ port, env = {}, providers = ['cloudflared', 'ngrok'], spawnImpl = spawn, timeoutMs = 25000 } = {}) {
  const errors = [];
  const tryNext = (index) => {
    if (index >= providers.length) {
      return Promise.resolve({ ok: false, error: 'No tunnel started — ' + errors.join(' | ') });
    }
    const provider = providers[index];
    const { cmd, args } = tunnelCommand(provider, port, env);
    return new Promise((resolve) => {
      let child;
      try { child = spawnImpl(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); }
      catch (err) {
        errors.push(provider + ': ' + (err.message || err));
        resolve(tryNext(index + 1));
        return;
      }
      let settled = false;
      let url = '';
      const buf = [];
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill(); } catch { /* ignore */ }
        errors.push(provider + ': timed out waiting for a public URL');
        resolve(tryNext(index + 1));
      }, timeoutMs);
      const onData = (chunk) => {
        const text = String(chunk);
        buf.push(text);
        const found = parseTunnelUrl(text) || parseTunnelUrl(buf.join(''));
        if (found && !settled) {
          settled = true;
          clearTimeout(timer);
          url = found;
          resolve({
            ok: true, provider, url,
            stop() { try { child.kill(); } catch { /* ignore */ } },
          });
        }
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        errors.push(provider + ': ' + (err.code === 'ENOENT' ? 'not installed' : (err.message || err)));
        resolve(tryNext(index + 1));
      });
      child.on('exit', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        errors.push(provider + ': exited with code ' + code);
        resolve(tryNext(index + 1));
      });
      if (url) { /* unreachable, url set on resolve */ }
    });
  };
  return tryNext(0);
}

// Keeps one tunnel at a time for the server/UI.
export function createTunnelController({ port, env = {}, startImpl = startTunnel } = {}) {
  let state = { running: false, provider: '', url: '', error: '', startedAt: 0 };
  let stopFn = null;
  const status = () => ({ ...state, localPort: port });
  const api = {
    status,
    async start(overrides = {}) {
      if (state.running) return { ok: true, ...status() };
      state = { ...state, error: '' };
      const res = await startImpl({ port, env: { ...env, ...overrides } });
      if (res.ok) {
        stopFn = res.stop || null;
        state = { running: true, provider: res.provider, url: res.url, error: '', startedAt: Date.now() };
      } else {
        state = { ...state, running: false, provider: '', url: '', error: res.error || 'tunnel failed' };
      }
      return { ok: res.ok, ...status() };
    },
    stop() {
      if (stopFn) { try { stopFn(); } catch { /* ignore */ } }
      stopFn = null;
      state = { running: false, provider: '', url: '', error: '', startedAt: 0 };
      return { ok: true, ...state };
    },
  };
  return api;
}
