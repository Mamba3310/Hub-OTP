// Minimal SMTP delivery (plain, STARTTLS or TLS on connect) + MIME builder.
// No dependencies: talks SMTP over node:net / node:tls so the single-file hub stays self-contained.
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';

function b64(s) { return Buffer.from(String(s == null ? '' : s), 'utf8').toString('base64'); }

function encodeHeader(value) {
  const v = String(value == null ? '' : value);
  return /^[\x20-\x7e]*$/.test(v) ? v : '=?UTF-8?B?' + b64(v) + '?=';
}

export function buildMimeMessage({ fromName = '', fromEmail = '', to = '', toName = '', subject = '', text = '', html = '', replyTo = '', date = new Date(), messageId = '' }) {
  const from = (fromName ? encodeHeader(fromName) + ' ' : '') + '<' + fromEmail + '>';
  const domain = String(fromEmail || 'localhost').split('@')[1] || 'localhost';
  const mid = messageId || ('<' + crypto.randomBytes(8).toString('hex') + '@' + domain + '>');
  const boundary = 'swift-' + crypto.randomBytes(8).toString('hex');
  const headers = [
    'From: ' + from,
    'To: ' + (toName ? encodeHeader(toName) + ' ' : '') + '<' + to + '>',
    'Subject: ' + encodeHeader(subject),
    'Date: ' + (date instanceof Date ? date : new Date(date)).toUTCString(),
    'Message-ID: ' + mid,
    'MIME-Version: 1.0',
  ];
  if (replyTo) headers.push('Reply-To: <' + replyTo + '>');
  headers.push('Content-Type: multipart/alternative; boundary="' + boundary + '"');
  const body = [
    '--' + boundary,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64(text).replace(/(.{76})/g, '$1\r\n'),
    '--' + boundary,
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64(html || text).replace(/(.{76})/g, '$1\r\n'),
    '--' + boundary + '--',
    '',
  ].join('\r\n');
  return headers.join('\r\n') + '\r\n\r\n' + body;
}

function dotStuff(raw) {
  return raw.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
}

export function smtpDeliver({ host, port = 587, secure = false, user = '', pass = '', from = '', to = '', raw = '', helo = 'localhost', timeoutMs = 20000, starttls = true }) {
  return new Promise((resolve, reject) => {
    let socket;
    let done = false;
    let buffer = '';
    let caps = '';
    const waiters = [];
    const timer = setTimeout(() => { fail(new Error('SMTP timeout connecting to ' + host)); }, Math.max(500, Number(timeoutMs) || 20000));
    if (timer.unref) timer.unref();

    function cleanup() {
      clearTimeout(timer);
      try { if (socket) socket.destroy(); } catch { /* ignore */ }
    }
    function fail(err) {
      if (done) return;
      done = true;
      cleanup();
      reject(err);
    }
    function succeed(value) {
      if (done) return;
      done = true;
      cleanup();
      resolve(value);
    }
    function attach(sock) {
      socket = sock;
      buffer = '';
      sock.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        for (;;) {
          const idx = buffer.indexOf('\n');
          if (idx < 0) break;
          const line = buffer.slice(0, idx).replace(/\r$/, '');
          buffer = buffer.slice(idx + 1);
          if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
            const code = Number(line.slice(0, 3));
            const w = waiters.shift();
            if (w) w.resolve({ code, text: line + '\n' + caps });
            // capture multi-line caps from EHLO response
            caps += line + '\n';
          } else if (/^\d{3}-/.test(line)) {
            caps += line + '\n';
          }
        }
      });
      sock.on('error', (e) => fail(e));
      sock.on('close', () => { if (!done && waiters.length) fail(new Error('SMTP connection closed')); });
      sock.on('timeout', () => fail(new Error('SMTP timeout')));
      sock.setTimeout(Math.max(500, Number(timeoutMs) || 20000));
    }
    function nextReply() {
      return new Promise((resolveReply, rejectReply) => {
        waiters.push({ resolve: resolveReply, reject: rejectReply });
      });
    }
    async function cmd(line, okCodes, memo) {
      socket.write(line + '\r\n');
      const r = await nextReply();
      if (memo) memo.push(r);
      if (!okCodes.includes(r.code)) {
        const err = new Error('SMTP ' + r.code + ' ' + r.text.split('\n')[0]);
        err.smtpCode = r.code;
        throw err;
      }
      return r;
    }
    (async () => {
      if (secure) {
        attach(tls.connect({ host, port, servername: host }));
      } else {
        attach(net.connect({ host, port }));
      }
      let r = await nextReply();
      if (r.code !== 220) throw new Error('SMTP ' + r.code + ' greeting');
      caps = '';
      const ehlo = await cmd('EHLO ' + helo, [250]);
      const ehloCaps = ehlo.text.toLowerCase();
      if (!secure && starttls && /starttls/.test(ehloCaps)) {
        await cmd('STARTTLS', [220]);
        const upgraded = tls.connect({ socket, servername: host });
        socket.removeAllListeners('data');
        socket.removeAllListeners('error');
        socket.removeAllListeners('close');
        attach(upgraded);
        await new Promise((res, rej) => { upgraded.once('secureConnect', res); upgraded.once('error', rej); });
        caps = '';
        const ehlo2 = await cmd('EHLO ' + helo, [250]);
        const after = ehlo2.text.toLowerCase();
        if (user) {
          if (/auth/.test(after) && /login/.test(after)) {
            await cmd('AUTH LOGIN', [334]);
            await cmd(b64(user), [334]);
            await cmd(b64(pass), [235]);
          } else if (/auth/.test(after)) {
            await cmd('AUTH PLAIN ' + b64('\u0000' + user + '\u0000' + pass), [235]);
          } else throw new Error('SMTP server does not offer AUTH');
        }
      } else if (user) {
        if (/auth/.test(ehloCaps) && /login/.test(ehloCaps)) {
          await cmd('AUTH LOGIN', [334]);
          await cmd(b64(user), [334]);
          await cmd(b64(pass), [235]);
        } else if (/auth/.test(ehloCaps)) {
          await cmd('AUTH PLAIN ' + b64('\u0000' + user + '\u0000' + pass), [235]);
        } else throw new Error('SMTP server does not offer AUTH');
      }
      await cmd('MAIL FROM:<' + from + '>', [250]);
      await cmd('RCPT TO:<' + to + '>', [250, 251]);
      await cmd('DATA', [354]);
      socket.write(dotStuff(raw) + '\r\n.\r\n');
      const fin = await nextReply();
      if (fin.code !== 250) {
        const err = new Error('SMTP ' + fin.code + ' ' + fin.text.split('\n')[0]);
        err.smtpCode = fin.code;
        throw err;
      }
      try { socket.write('QUIT\r\n'); } catch { /* ignore */ }
      succeed({ ok: true, response: fin.text.split('\n')[0] });
    })().catch(fail);
  });
}
