// One-link remote join: builders embed the hub + token into a double-clickable .cmd,
// a PowerShell one-liner and an sh script; the server serves them from /join*.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../server.js';
import { cleanOrigin, wsUrlFor, joinLink, safeName, batchScript, ps1Script, shScript, joinPage, isLoopbackOrigin, preferLanOrigin } from '../shared/join.js';

function listen(opts = {}) {
  return new Promise((resolve) => {
    const server = createServer(opts);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('join: a localhost link swaps to the LAN address for remote PCs', () => {
  assert.equal(isLoopbackOrigin('http://localhost:8787'), true);
  assert.equal(isLoopbackOrigin('http://127.0.0.1:8787'), true);
  assert.equal(isLoopbackOrigin('http://192.168.1.20:8787'), false);
  assert.equal(preferLanOrigin('http://localhost:8787', ['http://192.168.1.20:8787']), 'http://192.168.1.20:8787');
  assert.equal(preferLanOrigin('https://hub.tail1.ts.net', ['http://192.168.1.20:8787']), 'https://hub.tail1.ts.net');
  assert.equal(preferLanOrigin('http://localhost:8787', []), 'http://localhost:8787');
  assert.equal(preferLanOrigin('http://localhost:8787', ['not a url', 'http://10.0.0.5:8787']), 'http://10.0.0.5:8787');
});

test('join: health reports LAN addresses a remote PC can use', async () => {
  const server = await new Promise((resolve) => { const s = createServer({}); s.listen(0, '0.0.0.0', () => resolve(s)); });
  try {
    const { port } = server.address();
    const res = await fetch('http://127.0.0.1:' + port + '/api/health');
    const body = await res.json();
    assert.ok(Array.isArray(body.lanUrls));
    for (const u of body.lanUrls) assert.match(u, /^http:\/\/\d+\.\d+\.\d+\.\d+:\d+$/);
  } finally { server.close(); }
});

test('join: link and ws URL helpers', () => {
  assert.equal(cleanOrigin('https://hub.tail1.ts.net/'), 'https://hub.tail1.ts.net');
  assert.throws(() => cleanOrigin('https://hub; rm -rf /'));
  assert.equal(wsUrlFor('https://hub.tail1.ts.net', 's r'), 'wss://hub.tail1.ts.net/ws?token=s%20r');
  assert.equal(joinLink('https://hub.tail1.ts.net/', 'abc'), 'https://hub.tail1.ts.net/join?token=abc');
  assert.equal(joinLink('https://hub.tail1.ts.net', ''), 'https://hub.tail1.ts.net/join');
  assert.equal(safeName('OFFICE-PC 2'), 'OFFICE-PC 2');
  assert.equal(safeName('pc" & del *'), 'pc del');
  assert.equal(safeName(''), 'OFFICE-PC');
});

test('join: batch script is self-contained and downloads boot.js from the hub', () => {
  const bat = batchScript({ origin: 'https://hub.tail1.ts.net', token: 'sekret' });
  assert.match(bat, /set "HUB=https:\/\/hub\.tail1\.ts\.net"/);
  assert.match(bat, /set "WS=wss:\/\/hub\.tail1\.ts\.net\/ws\?token=sekret"/);
  assert.ok(bat.includes('winget install -e --id OpenJS.NodeJS.LTS'), 'installs Node when missing');
  assert.ok(bat.includes('curl.exe -fsSL "%HUB%/boot.js" -o "%DIR%\\boot.mjs"'));
  assert.ok(bat.includes('node "%DIR%\\boot.mjs" --server "%WS%" --name "%NAME%" --dir "%DIR%"'));
  assert.ok(bat.includes('{"type":"module"}'), 'writes package.json so ESM agent files run');
  assert.ok(bat.includes('pause'), 'keeps window open to show the pairing code');
  assert.equal(bat.endsWith('\r\n'), true);
});

test('join: ps1 and sh scripts carry hub + token and run the agent', () => {
  const ps = ps1Script({ origin: 'https://hub.tail1.ts.net', token: 'sekret', name: 'OFFICE-PC' });
  assert.ok(ps.includes("$Hub = 'https://hub.tail1.ts.net'"));
  assert.ok(ps.includes("$Ws = 'wss://hub.tail1.ts.net/ws?token=sekret'"));
  assert.ok(ps.includes("$Name = 'OFFICE-PC'"));
  assert.ok(ps.includes('Invoke-WebRequest -UseBasicParsing ($Hub + "/boot.js") -OutFile'));
  assert.ok(ps.includes('--dir $Dir'));
  const sh = shScript({ origin: 'https://hub.tail1.ts.net', token: 'sekret' });
  assert.ok(sh.includes("HUB='https://hub.tail1.ts.net'"));
  assert.ok(sh.includes('curl -fsSL "$HUB/boot.js" -o "$DIR/boot.mjs"'));
  assert.ok(sh.includes('exec node "$DIR/boot.mjs"'));
});

test('join: page has one download button, the PowerShell line and a no-token warning', () => {
  const page = joinPage({ origin: 'https://hub.tail1.ts.net', token: 'sekret', name: 'OFFICE-PC', version: '0.6.2' });
  assert.ok(page.includes('href="https://hub.tail1.ts.net/join.cmd?token=sekret&amp;name=OFFICE-PC"'));
  assert.ok(page.includes('download="Swift-RMM-Setup.cmd"'));
  assert.ok(page.includes('irm https://hub.tail1.ts.net/join.ps1?token=sekret&amp;name=OFFICE-PC | iex'));
  assert.ok(page.includes('/join.sh?token=sekret'));
  assert.ok(!page.includes('This link has no token'));
  assert.ok(joinPage({ origin: 'https://hub.tail1.ts.net' }).includes('This link has no token'));
});

test('join: server serves /join, /join.cmd, /join.ps1 and /join.sh with the public URL', async (t) => {
  const server = await listen({ token: 'sekret', publicUrl: 'https://hub.tail1.ts.net' });
  t.after(() => { server.closeAllConnections(); server.close(); });

  const pageRes = await fetch('http://127.0.0.1:' + server.address().port + '/join?token=sekret');
  assert.equal(pageRes.status, 200);
  const html = await pageRes.text();
  assert.ok(html.includes('https://hub.tail1.ts.net/join.cmd?token=sekret'));

  const cmdRes = await fetch('http://127.0.0.1:' + server.address().port + '/join.cmd?token=sekret');
  assert.equal(cmdRes.status, 200);
  assert.match(cmdRes.headers.get('content-disposition'), /attachment; filename="Swift-RMM-Setup\.cmd"/);
  const cmd = await cmdRes.text();
  assert.ok(cmd.includes('set "HUB=https://hub.tail1.ts.net"'));
  assert.ok(cmd.includes('token=sekret'));

  const psRes = await fetch('http://127.0.0.1:' + server.address().port + '/join.ps1?token=sekret');
  assert.equal(psRes.status, 200);
  assert.ok((await psRes.text()).includes("$Hub = 'https://hub.tail1.ts.net'"));

  const shRes = await fetch('http://127.0.0.1:' + server.address().port + '/join.sh?token=sekret');
  assert.equal(shRes.status, 200);
  assert.match(shRes.headers.get('content-disposition'), /swift-rmm-join\.sh/);
  assert.ok((await shRes.text()).includes("WS='wss://hub.tail1.ts.net/ws?token=sekret'"));
});
