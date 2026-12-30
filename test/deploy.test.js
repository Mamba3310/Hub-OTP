import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createServer } from '../server.js';

const SCRIPT = 'scripts/deploy-vps.sh';
const PS1 = 'scripts/install-hub.ps1';

test('deploy-vps.sh: valid bash and installs hub + tunnel as boot services', () => {
  const text = fs.readFileSync(SCRIPT, 'utf8');
  assert.equal(text.endsWith('\n'), true);
  const hasBash = spawnSync('bash', ['--version']).status === 0;
  if (hasBash) {
    const chk = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' });
    assert.equal(chk.status, 0, chk.stderr);
  }
  assert.match(text, /ExecStart=.*\$NODE_BIN.*\$SAFE_ENTRY.*--port \$PORT --host 127\.0\.0\.1 --token/);
  assert.match(text, /Restart=always/);
  assert.match(text, /systemctl enable swift-rmm/);
  assert.match(text, /\/api\/update\/bundle\?scope=full/);
  assert.match(text, /cloudflared-linux-/);
  assert.match(text, /tunnel run --token/);
  assert.match(text, /cloudflared-swift-rmm/);
  assert.match(text, /--public-url https:\/\/\$SAFE_DOMAIN --trust-proxy/);
  assert.match(text, /--no-tunnel/);
});

test('deploy-vps.sh: header documents the one-line Cloudflare run', () => {
  const text = fs.readFileSync(SCRIPT, 'utf8');
  assert.match(text, /--from https:\/\/YOUR-HUB --secret YOUR_SECRET/);
  assert.match(text, /--domain hub\.yourdomain\.com --tunnel-token CLOUDFLARE_TUNNEL_TOKEN/);
  assert.match(text, /Open console : https:\/\/\$HOSTSHOW\/\?token=\$SECRET/);
});

test('install-hub.ps1: optional Cloudflare tunnel is hidden and starts at logon', () => {
  const text = fs.readFileSync(PS1, 'utf8');
  assert.match(text, /\[string\]\$TunnelToken = ''/);
  assert.match(text, /tunnel run --protocol http2 --token/);
  assert.match(text, /SwiftRMM-Tunnel\.vbs/);
  assert.match(text, /sh\.Run /);
});

test('hub serves /scripts/deploy-vps.sh', async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const res = await fetch('http://127.0.0.1:' + port + '/scripts/deploy-vps.sh');
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /swift-rmm\.service/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
