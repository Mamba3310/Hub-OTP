// Max Sender campaigns: parsing, merge tags, sender presets, engine concurrency, API and UI wiring.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server.js';
import { createCampaignEngine } from '../server/campaigns.js';
import net from 'node:net';
import {
  SENDER_PRESETS, MAX_WORKERS, CAMPAIGN_MAX_BATCH, normalizeSender, parseRecipients, recipientsToText,
  applyTemplate, renderMessage, validateCampaign, campaignStats, campaignResultsCsv, sampleCampaignText,
  validateRecipient, classifyFailure, unsubToken, verifyUnsubToken, unsubscribeUrl, renderMessage as renderMsg,
} from '../shared/campaigns.js';

function startFakeSmtp() {
  const got = { cmds: [], data: '', users: [] };
  const srv = net.createServer((sock) => {
    sock.write('220 fake ESMTP ready\r\n');
    let buf = '';
    let inData = false;
    let authStage = 0;
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (;;) {
        const i = buf.indexOf('\r\n');
        if (i < 0) break;
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') { inData = false; sock.write('250 2.0.0 queued\r\n'); }
          else got.data += line + '\n';
          continue;
        }
        if (authStage === 1) { got.users.push(Buffer.from(line, 'base64').toString('utf8')); authStage = 2; sock.write('334 UGFzc3dvcmQ6\r\n'); continue; }
        if (authStage === 2) { authStage = 3; sock.write('235 2.7.0 authenticated\r\n'); continue; }
        got.cmds.push(line);
        if (/^EHLO/i.test(line)) sock.write('250-fake\r\n250-AUTH LOGIN PLAIN\r\n250 OK\r\n');
        else if (/^AUTH LOGIN/i.test(line)) { authStage = 1; sock.write('334 VXNlcm5hbWU6\r\n'); }
        else if (/^MAIL FROM/i.test(line)) sock.write('250 2.1.0 OK\r\n');
        else if (/^RCPT TO/i.test(line)) sock.write('250 2.1.5 OK\r\n');
        else if (/^DATA/i.test(line)) { inData = true; sock.write('354 go ahead\r\n'); }
        else if (/^QUIT/i.test(line)) sock.write('221 bye\r\n');
        else sock.write('250 OK\r\n');
      }
    });
    sock.on('error', () => {});
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, got, close: () => new Promise((r) => srv.close(r)) }));
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await wait(10);
  }
  throw new Error('timed out waiting for condition');
}
function recipientsCsv(n) {
  const rows = ['email,name,company'];
  for (let i = 0; i < n; i++) rows.push('user' + i + '@example.com,User ' + i + ',Co ' + i);
  return rows.join('\n');
}

test('parseRecipients handles CSV headers, duplicates, invalid rows and quoted cells', () => {
  const parsed = parseRecipients([
    'email,first name,company',
    'Ada@Northstar.example,Ada,Northstar Labs',
    'ada@northstar.example,Ada Again,Northstar',
    'not-an-email,Bad,Co',
    'grace@harbor.example,Grace,"Harbor, Works"',
  ].join('\n'));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.total, 4);
  assert.equal(parsed.recipients.length, 2);
  assert.equal(parsed.duplicates, 1);
  assert.equal(parsed.invalid.length, 1);
  assert.match(parsed.invalid[0].reason, /valid email/);
  assert.equal(parsed.recipients[0].email, 'ada@northstar.example');
  assert.equal(parsed.recipients[0].first_name, 'Ada');
  assert.equal(parsed.recipients[1].company, 'Harbor, Works');
  assert.ok(parsed.fields.includes('company'));
});

test('parseRecipients accepts bare lines, Name <email>, comments and semicolon CSV', () => {
  const a = parseRecipients([
    '# my list',
    'Jane Doe <jane@example.com>',
    'Bob <bob@example.com>',
    'carol@example.com,Carol,Co',
    '',
  ].join('\n'));
  assert.equal(a.recipients.length, 3);
  assert.equal(a.recipients[0].name, 'Jane Doe');
  assert.equal(a.recipients[0].email, 'jane@example.com');
  assert.equal(a.recipients[2].company, 'Co');
  const b = parseRecipients('email;name;company\nx@example.com;X;Y');
  assert.equal(b.recipients.length, 1);
  assert.equal(b.recipients[0].name, 'X');
  assert.equal(parseRecipients('').ok, false);
});

test('applyTemplate merges built-ins, custom fields, case-insensitively, with fallbacks', () => {
  const rec = parseRecipients('email,first_name,company,plan\nada@x.example,Ada,Northstar,pro').recipients[0];
  assert.equal(applyTemplate('Hi {{first_name}} from {{company}} on {{plan}}', rec), 'Hi Ada from Northstar on pro');
  assert.equal(applyTemplate('Hi {{ FIRST_NAME | there }}', rec), 'Hi Ada');
  assert.equal(applyTemplate('Hi {{missing|friend}} and {{nope}}', rec), 'Hi friend and ');
  assert.equal(renderMessage({ subject: 'Hey {{first_name}}', body: 'To {{email}}', fromName: 'Jo', fromEmail: 'jo@x.example' }, rec).subject, 'Hey Ada');
  assert.match(renderMessage({ body: 'a < b\nnext' }, rec).html, /a &lt; b<br>next/);
});

test('sender presets: MAX is the default with 32 workers, zero throttle, and clamps to the max', () => {
  assert.equal(SENDER_PRESETS.max.workers, 32);
  assert.equal(SENDER_PRESETS.max.delayMs, 0);
  assert.deepEqual(normalizeSender(), { preset: 'max', workers: 32, batchSize: 200, delayMs: 0 });
  const custom = normalizeSender({ preset: 'custom', workers: 999, batchSize: 0, delayMs: -5 });
  assert.equal(custom.preset, 'max');
  assert.equal(custom.workers, MAX_WORKERS);
  assert.equal(custom.batchSize, 1);
  assert.equal(custom.delayMs, 0);
  assert.equal(normalizeSender({ preset: 'drip' }).delayMs, SENDER_PRESETS.drip.delayMs);
  assert.ok(CAMPAIGN_MAX_BATCH >= 200);
});

test('validateCampaign reports every missing field and webhook URL problem', () => {
  const empty = validateCampaign({});
  assert.equal(empty.ok, false);
  const fields = empty.errors.map((e) => e.field).sort();
  assert.deepEqual(fields, ['body', 'name', 'recipients', 'subject']);
  const badHook = validateCampaign({
    name: 'Blast', subject: 'Hi', body: 'Body', recipientsText: 'a@example.com', transport: 'webhook', webhookUrl: 'ftp://nope',
  });
  assert.equal(badHook.ok, false);
  assert.equal(badHook.errors[0].field, 'webhookUrl');
  const good = validateCampaign({ name: 'Blast', subject: 'Hi', body: 'Body', recipientsText: 'a@example.com' });
  assert.equal(good.ok, true);
  assert.equal(good.campaign.sender.preset, 'max');
});

test('campaignStats and campaignResultsCsv reflect queued, sent, failed and skipped states', () => {
  const c = {
    status: 'sending', startedAt: 1000,
    recipients: [
      { email: 'a@x.com', status: 'sent', attempts: 1, sentAt: 1500 },
      { email: 'b@x.com', status: 'failed', attempts: 1, error: 'HTTP 500' },
      { email: 'c@x.com', status: 'queued' },
      { email: 'd@x.com', status: 'skipped' },
    ],
  };
  const s = campaignStats(c, 3000);
  assert.equal(s.total, 4);
  assert.equal(s.sent, 1);
  assert.equal(s.failed, 1);
  assert.equal(s.queued, 1);
  assert.equal(s.skipped, 1);
  assert.equal(s.done, 3);
  assert.equal(s.percent, 75);
  assert.equal(s.rate, 0.5);
  const csv = campaignResultsCsv(c);
  assert.match(csv, /^email,name,status,attempts,error,sent_at/);
  assert.match(csv, /b@x\.com,,failed,1,HTTP 500,/);
  assert.match(csv, /a@x\.com,,sent,1,,1970-01-01T00:00:01\.500Z/);
});

test('recipientsToText round-trips custom fields without losing duplicates guard data', () => {
  const parsed = parseRecipients('email,name,company,city\nada@x.com,Ada,Northstar,Austin\ngrace@x.com,Grace,Harbor,NYC');
  const text = recipientsToText(parsed.recipients);
  assert.match(text, /^email,name,company,city/);
  const again = parseRecipients(text);
  assert.equal(again.recipients.length, 2);
  assert.equal(again.recipients[0].fields.city, 'Austin');
  assert.equal(again.recipients[1].company, 'Harbor');
});

test('engine runs a MAX SENDER sandbox blast to completion and logs it', async () => {
  const engine = createCampaignEngine();
  const saved = engine.save({
    name: 'Max blast', fromName: 'Jo', fromEmail: 'jo@x.example',
    subject: 'Hey {{first_name}}', body: 'Hello {{first_name}} at {{company}}',
    recipientsText: recipientsCsv(120), sender: { preset: 'max' },
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.campaign.status, 'draft');
  const started = engine.start(saved.campaign.id, { sender: { preset: 'max', workers: 32, batchSize: 200, delayMs: 0 } });
  assert.equal(started.ok, true);
  await waitFor(() => engine.get(saved.campaign.id).status === 'done');
  const done = engine.get(saved.campaign.id);
  assert.equal(done.stats.sent, 120);
  assert.equal(done.stats.failed, 0);
  assert.equal(done.stats.percent, 100);
  assert.ok(done.log.some((l) => l.status === 'start' && /MAX SENDER/.test(l.detail)));
  assert.ok(done.log.some((l) => l.status === 'done'));
});

test('engine honours worker concurrency and webhook payload rendering', async () => {
  let active = 0, peak = 0;
  const payloads = [];
  const engine = createCampaignEngine({
    fetchImpl: async (url, opts) => {
      active++;
      peak = Math.max(peak, active);
      payloads.push(JSON.parse(opts.body));
      await wait(12);
      active--;
      return { ok: true, status: 202 };
    },
  });
  const saved = engine.save({
    name: 'Hook blast', subject: 'Hi {{first_name}}', body: 'Company: {{company}}',
    transport: 'webhook', webhookUrl: 'https://hooks.example/send',
    recipientsText: recipientsCsv(48), sender: { preset: 'max', workers: 12, batchSize: 48, delayMs: 0 },
  });
  assert.equal(engine.start(saved.campaign.id).ok, true);
  await waitFor(() => engine.get(saved.campaign.id).status === 'done', 5000);
  const c = engine.get(saved.campaign.id);
  assert.equal(c.stats.sent, 48);
  assert.ok(peak >= 8 && peak <= 12, 'peak concurrent workers ' + peak);
  assert.equal(payloads.length, 48);
  const p = payloads.find((x) => x.to === 'user3@example.com');
  assert.equal(p.subject, 'Hi User');
  assert.equal(p.body, 'Company: Co 3');
  assert.equal(p.recipient.company, 'Co 3');
  assert.equal(p.from.email, '');
});

test('engine records webhook failures, retries them, pause/resume and cancel work', async () => {
  let fail = true;
  const engine = createCampaignEngine({
    fetchImpl: async () => (fail ? { ok: false, status: 503 } : { ok: true, status: 200 }),
  });
  const saved = engine.save({
    name: 'Retry me', subject: 'S', body: 'B', transport: 'webhook', webhookUrl: 'https://hooks.example/x',
    recipientsText: 'a@x.com\nb@x.com\nc@x.com', sender: { preset: 'max' },
  });
  engine.start(saved.campaign.id);
  await waitFor(() => engine.get(saved.campaign.id).status === 'done');
  assert.equal(engine.get(saved.campaign.id).stats.failed, 3);
  fail = false;
  const retry = engine.retry(saved.campaign.id);
  assert.equal(retry.ok, true);
  assert.equal(retry.requeued, 3);
  await waitFor(() => engine.get(saved.campaign.id).status === 'done');
  assert.equal(engine.get(saved.campaign.id).stats.sent, 3);
  assert.equal(engine.get(saved.campaign.id).stats.failed, 0);

  // Pause mid-flight, then cancel the rest.
  let release;
  const gate = new Promise((r) => { release = r; });
  const slow = createCampaignEngine({ fetchImpl: async () => { await gate; return { ok: true, status: 200 }; } });
  const s2 = slow.save({
    name: 'Pause me', subject: 'S', body: 'B', transport: 'webhook', webhookUrl: 'https://h/x',
    recipientsText: recipientsCsv(40), sender: { preset: 'max', workers: 2, batchSize: 40, delayMs: 0 },
  });
  slow.start(s2.campaign.id);
  await waitFor(() => slow.get(s2.campaign.id).stats.sending > 0);
  assert.equal(slow.pause(s2.campaign.id).ok, true);
  assert.equal(slow.get(s2.campaign.id).status, 'paused');
  release();
  await waitFor(() => slow.get(s2.campaign.id).stats.sending === 0);
  assert.equal(slow.get(s2.campaign.id).status, 'paused');
  assert.ok(slow.get(s2.campaign.id).stats.sent >= 1);
  assert.equal(slow.cancel(s2.campaign.id).ok, true);
  assert.equal(slow.get(s2.campaign.id).status, 'cancelled');
  assert.ok(slow.get(s2.campaign.id).stats.skipped > 0);
});

test('engine persists campaigns to disk and reloads interrupted sends as paused', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swift-campaigns-'));
  const file = path.join(dir, 'campaigns.json');
  const engine = createCampaignEngine({ file });
  const saved = engine.save({ name: 'Saved', subject: 'S', body: 'B', recipientsText: recipientsCsv(3) });
  engine.start(saved.campaign.id);
  await waitFor(() => engine.get(saved.campaign.id).status === 'done');
  engine.dispose();
  const again = createCampaignEngine({ file });
  const loaded = again.get(saved.campaign.id);
  assert.ok(loaded);
  assert.equal(loaded.name, 'Saved');
  assert.equal(loaded.recipients.length, 3);
  assert.equal(loaded.stats.sent, 3);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.campaigns[0].status = 'sending';
  raw.campaigns[0].recipients[0].status = 'sending';
  fs.writeFileSync(file, JSON.stringify(raw));
  const interrupted = createCampaignEngine({ file });
  assert.equal(interrupted.get(saved.campaign.id).status, 'paused');
  assert.equal(interrupted.get(saved.campaign.id).recipients[0].status, 'queued');
});

test('API creates, starts, reports and deletes a campaign', async (t) => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = async (p, body) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
    return { status: r.status, json: await r.json() };
  };
  const sample = sampleCampaignText();
  const created = await post('/api/campaigns', {
    name: sample.name, fromName: sample.fromName, fromEmail: sample.fromEmail,
    subject: sample.subject, body: sample.body, recipientsText: sample.recipientsText,
    sender: { preset: 'max', workers: 16, batchSize: 50, delayMs: 0 },
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.ok, true);
  const id = created.json.campaign.id;
  assert.equal(created.json.campaign.recipients.length, 6);
  const started = await post('/api/campaigns/' + id + '/start', { sender: { preset: 'max', workers: 16, batchSize: 50, delayMs: 0 } });
  assert.equal(started.status, 200);
  await waitFor(async () => {
    const r = await (await fetch(base + '/api/campaigns/' + id)).json();
    return r.campaign && r.campaign.status === 'done';
  });
  const detail = await (await fetch(base + '/api/campaigns/' + id)).json();
  assert.equal(detail.campaign.stats.sent, 6);
  const list = await (await fetch(base + '/api/campaigns')).json();
  assert.equal(list.campaigns.length, 1);
  assert.equal(list.campaigns[0].stats.sent, 6);
  const del = await fetch(base + '/api/campaigns/' + id, { method: 'DELETE' });
  assert.equal(del.status, 200);
  const gone = await fetch(base + '/api/campaigns/' + id);
  assert.equal(gone.status, 404);
});

test('API pauses mid-blast, resumes and finishes the queue', async (t) => {
  const server = createServer({ campaignLatencyMs: 18 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = async (p, body) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
    return { status: r.status, json: await r.json() };
  };
  const created = await post('/api/campaigns', {
    name: 'Pause test', subject: 'S', body: 'B', recipientsText: recipientsCsv(24),
    sender: { preset: 'max', workers: 2, batchSize: 24, delayMs: 0 },
  });
  const id = created.json.campaign.id;
  const started = await post('/api/campaigns/' + id + '/start');
  assert.equal(started.status, 200);
  await waitFor(async () => {
    const r = await (await fetch(base + '/api/campaigns/' + id)).json();
    return r.campaign.stats.sent >= 2;
  });
  const paused = await post('/api/campaigns/' + id + '/pause');
  assert.equal(paused.json.campaign.status, 'paused');
  await waitFor(async () => {
    const r = await (await fetch(base + '/api/campaigns/' + id)).json();
    return r.campaign.stats.sending === 0;
  });
  const resumed = await post('/api/campaigns/' + id + '/resume');
  assert.equal(resumed.json.campaign.status, 'sending');
  await waitFor(async () => {
    const r = await (await fetch(base + '/api/campaigns/' + id)).json();
    return r.campaign.status === 'done';
  });
  const detail = await (await fetch(base + '/api/campaigns/' + id)).json();
  assert.equal(detail.campaign.stats.sent, 24);
  assert.equal(detail.campaign.stats.percent, 100);
});

test('console, landing and standalone expose the Max Sender workspace', () => {
  const root = new URL('../', import.meta.url);
  const read = (rel) => fs.readFileSync(new URL(rel, root), 'utf8');
  const html = read('public/index.html');
  for (const id of ['ws-campaigns', 'btn-campaigns', 'campaigns', 'cms-form', 'cms-send', 'cms-audience', 'cms-presets']) {
    assert.ok(html.includes('id="' + id + '"'), 'missing #' + id);
  }
  assert.match(html, /MAX SENDER/);
  assert.match(html, /MAX SEND/);
  const app = read('public/app.js');
  assert.match(app, /from '\/shared\/campaigns\.js'/);
  assert.match(app, /function toggleCampaigns/);
  assert.match(app, /function cmsStart/);
  assert.match(app, /open === 'campaigns'/);
  const landing = read('public/landing.html');
  assert.match(landing, /id="choice-campaigns" data-ws="campaigns"/);
  assert.match(landing, /id="go-campaigns" href="\/console\?open=campaigns"/);
  const landingJs = read('public/landing.js');
  assert.match(landingJs, /open=campaigns/);
  assert.match(landingJs, /Continue: Max Sender/);
  const build = read('scripts/build-page.js');
  assert.match(build, /shared\/campaigns\.js/);
});

test('validateRecipient flags role and disposable addresses and classifyFailure detects bounces', () => {
  assert.equal(validateRecipient('ada@northstar.example').ok, true);
  assert.equal(validateRecipient('nope').ok, false);
  assert.deepEqual(validateRecipient('info@northstar.example').flags, ['role']);
  assert.deepEqual(validateRecipient('ada@mailinator.com').flags, ['disposable']);
  assert.equal(validateRecipient('a..b@x.com').ok, false);
  assert.equal(parseRecipients('info@x.com,Ada\nada@y.com,Ada2').recipients[0].flags[0], 'role');
  assert.equal(classifyFailure(550, ''), 'bounce');
  assert.equal(classifyFailure(0, 'webhook HTTP 500'), 'soft');
  assert.equal(classifyFailure(0, 'resend HTTP 500 boom'), 'soft');
  assert.equal(classifyFailure(0, 'SMTP 550 5.1.1 user unknown'), 'bounce');
  assert.equal(classifyFailure(421, 'try later'), 'soft');
});

test('unsubscribe token signs the address, renders into the message and verifies', () => {
  const secret = 's3cr3t';
  const tok = unsubToken('Ada@X.test', secret);
  assert.equal(verifyUnsubToken('ada@x.test', tok, secret), true);
  assert.equal(verifyUnsubToken('ada@x.test', 'wrong', secret), false);
  const url = unsubscribeUrl('https://hub.test/', 'ada@x.test', secret);
  assert.match(url, /^https:\/\/hub\.test\/unsubscribe\?e=ada%40x\.test&t=/);
  const msg = renderMessage({ subject: 'Hi', body: 'Body {{unsubscribe_url}}', unsubscribeBase: 'https://hub.test', unsubSecret: secret }, { email: 'ada@x.test', fields: {} });
  assert.ok(msg.body.includes(url));
  const auto = renderMessage({ subject: 'Hi', body: 'Plain body', unsubscribeBase: 'https://hub.test', unsubSecret: secret }, { email: 'ada@x.test', fields: {} });
  assert.ok(auto.body.includes('Unsubscribe: https://hub.test/unsubscribe'));
  assert.ok(auto.html.includes('Unsubscribe:'));
});

test('validateCampaign requires provider settings for real transports', () => {
  const base = { name: 'B', subject: 'S', body: 'B', recipientsText: 'a@x.test', fromEmail: 'jo@x.test' };
  assert.equal(validateCampaign(base).ok, true);
  const noFrom = validateCampaign({ ...base, fromEmail: '', transport: 'resend', provider: { apiKey: 're_1' } });
  assert.equal(noFrom.ok, false);
  assert.equal(noFrom.errors[0].field, 'fromEmail');
  const resend = validateCampaign({ ...base, transport: 'resend', provider: {} });
  assert.equal(resend.ok, false);
  assert.equal(resend.errors[0].field, 'apiKey');
  assert.equal(validateCampaign({ ...base, transport: 'resend', provider: { apiKey: 're_1' } }).ok, true);
  assert.equal(validateCampaign({ ...base, transport: 'smtp', provider: {} }).ok, false);
  assert.equal(validateCampaign({ ...base, transport: 'smtp', provider: { smtpHost: 'smtp.x.test' } }).ok, true);
  assert.equal(validateCampaign({ ...base, transport: 'mailgun', provider: { apiKey: 'k' } }).ok, false);
  assert.equal(validateCampaign({ ...base, replyTo: 'bad' }).errors[0].field, 'replyTo');
});

test('engine delivers through Resend, SendGrid and Mailgun with the right payloads', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: init.body });
    return { ok: true, status: url.includes('sendgrid') ? 202 : url.includes('mailgun') ? 200 : 200, text: async () => '' };
  };
  const eng = createCampaignEngine({ fetchImpl });
  const mk = (transport, provider) => eng.save({
    name: transport, fromName: 'Jo', fromEmail: 'jo@x.test', replyTo: 'help@x.test',
    subject: 'Hi {{first_name}}', body: 'Body', transport, provider,
    recipientsText: 'ada@x.test,Ada', sender: { preset: 'max', workers: 1, batchSize: 10, delayMs: 0 },
  }).campaign.id;
  for (const [transport, provider] of [
    ['resend', { apiKey: 're_key' }],
    ['sendgrid', { apiKey: 'SG.key' }],
    ['mailgun', { apiKey: 'mg_key', mailgunDomain: 'mg.x.test' }],
  ]) {
    const id = mk(transport, provider);
    const res = eng.start(id, { baseUrl: 'https://hub.test', now: true });
    assert.equal(res.ok, true, transport + ': ' + (res.error || ''));
    await waitFor(() => eng.get(id).status === 'done');
    assert.equal(eng.get(id).stats.sent, 1, transport);
  }
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.equal(calls[0].init.headers.authorization, 'Bearer re_key');
  const rj = JSON.parse(calls[0].body);
  assert.deepEqual(rj.to, ['ada@x.test']);
  assert.equal(rj.subject, 'Hi Ada');
  assert.equal(rj.reply_to, 'help@x.test');
  assert.ok(String(rj.text).includes('https://hub.test/unsubscribe?e=ada%40x.test'));
  assert.equal(calls[1].url, 'https://api.sendgrid.com/v3/mail/send');
  const sj = JSON.parse(calls[1].body);
  assert.equal(sj.personalizations[0].to[0].email, 'ada@x.test');
  assert.equal(sj.reply_to.email, 'help@x.test');
  assert.equal(calls[2].url, 'https://api.mailgun.net/v3/mg.x.test/messages');
  assert.match(calls[2].init.headers.authorization, /^Basic /);
  assert.match(String(calls[2].body), /h%3AReply-To=help%40x\.test/);
});

test('engine delivers through a real SMTP conversation with AUTH LOGIN and headers', async () => {
  const smtp = await startFakeSmtp();
  try {
    const eng = createCampaignEngine();
    const saved = eng.save({
      name: 'SMTP blast', fromName: 'Jo', fromEmail: 'jo@x.test', replyTo: 'help@x.test',
      subject: 'Hi {{first_name}}', body: 'Line one\nUnsub: {{unsubscribe_url}}',
      transport: 'smtp', provider: { smtpHost: '127.0.0.1', smtpPort: smtp.port, smtpUser: 'mailer', smtpPass: 'pw' },
      recipientsText: 'ada@x.test,Ada', sender: { preset: 'max', workers: 1, batchSize: 10, delayMs: 0 },
    });
    const res = eng.start(saved.campaign.id, { baseUrl: 'https://hub.test', now: true });
    assert.equal(res.ok, true, res.error || '');
    await waitFor(() => eng.get(saved.campaign.id).status === 'done');
    const detail = eng.get(saved.campaign.id);
    assert.equal(detail.stats.sent, 1, JSON.stringify(detail.recipients));
    assert.ok(smtp.got.cmds.some((c) => /^MAIL FROM:<jo@x\.test>/.test(c)));
    assert.ok(smtp.got.cmds.some((c) => /^RCPT TO:<ada@x\.test>/.test(c)));
    assert.ok(smtp.got.cmds.some((c) => /^AUTH LOGIN|^AUTH PLAIN/.test(c) || smtp.got.users.length > 0));
    assert.deepEqual(smtp.got.users, ['mailer']);
    assert.match(smtp.got.data, /From: Jo <jo@x\.test>/);
    assert.match(smtp.got.data, /Reply-To: <help@x\.test>/);
    assert.match(smtp.got.data, /Subject: Hi Ada/);
    assert.match(smtp.got.data, /Message-ID: </);
    const htmlBody = smtp.got.data.split('Content-Type: text/html')[1] || '';
    const b64 = htmlBody.split('\n\n')[1].split(/--/)[0].replace(/\s+/g, '');
    assert.match(Buffer.from(b64, 'base64').toString('utf8'), /https:\/\/hub\.test\/unsubscribe\?e=ada%40x\.test/);
  } finally {
    await smtp.close();
  }
});

test('suppression list skips recipients, API manages it, and unsubscribe link verifies', async (t) => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = async (p, body) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
    return { status: r.status, json: await r.json() };
  };
  const add = await post('/api/campaigns/suppression', { email: 'optout@x.test' });
  assert.equal(add.status, 200);
  const list = await (await fetch(base + '/api/campaigns/suppression')).json();
  assert.equal(list.count, 1);
  assert.equal(list.suppressed[0].email, 'optout@x.test');
  const created = await post('/api/campaigns', {
    name: 'Sup', subject: 'S', body: 'B', recipientsText: 'optout@x.test\nkeep@x.test',
    sender: { preset: 'max', workers: 2, batchSize: 10, delayMs: 0 },
  });
  const id = created.json.campaign.id;
  await post('/api/campaigns/' + id + '/start', {});
  await waitFor(async () => ((await (await fetch(base + '/api/campaigns/' + id)).json()).campaign || {}).status === 'done');
  const detail = (await (await fetch(base + '/api/campaigns/' + id)).json()).campaign;
  assert.equal(detail.stats.sent, 1);
  assert.equal(detail.stats.skipped, 1);
  assert.equal(detail.stats.suppressed, 1);
  const skipped = detail.recipients.find((r) => r.email === 'optout@x.test');
  assert.match(skipped.error, /suppressed/);
  const url = server.campaigns.downloadUnsubUrl('new@x.test');
  const okPage = await fetch(base + url);
  assert.equal(okPage.status, 200);
  assert.match(await okPage.text(), /You are unsubscribed/);
  const badPage = await fetch(base + '/unsubscribe?e=new@x.test&t=nope');
  assert.equal(badPage.status, 400);
  const list2 = await (await fetch(base + '/api/campaigns/suppression')).json();
  assert.ok(list2.suppressed.some((x) => x.email === 'new@x.test'));
  const replace = await post('/api/campaigns/suppression', { emails: ['a@x.test', 'b@x.test', 'bad'] });
  assert.equal(replace.json.count, 2);
  const removed = await post('/api/campaigns/suppression', { remove: 'a@x.test' });
  assert.equal(removed.json.count, 1);
});

test('scheduled start arms, waits and then sends the queue', async () => {
  const eng = createCampaignEngine();
  const saved = eng.save({
    name: 'Later', subject: 'S', body: 'B', recipientsText: 'a@x.test\nb@x.test',
    scheduleAt: Date.now() + 700, sender: { preset: 'max', workers: 2, batchSize: 10, delayMs: 0 },
  });
  const res = eng.start(saved.campaign.id, { now: false });
  assert.equal(res.ok, true);
  assert.equal(res.scheduled, true);
  assert.equal(eng.get(saved.campaign.id).status, 'scheduled');
  assert.equal(eng.get(saved.campaign.id).stats.sent, 0);
  await waitFor(() => eng.get(saved.campaign.id).status === 'done', 4000);
  assert.equal(eng.get(saved.campaign.id).stats.sent, 2);
  assert.ok(eng.get(saved.campaign.id).log.some((l) => l.status === 'scheduled'));
});

test('domainLimit paces sends to the same recipient domain', async () => {
  const eng = createCampaignEngine();
  const rows = ['email'];
  for (let i = 0; i < 4; i++) rows.push('u' + i + '@same.test');
  const saved = eng.save({ name: 'Pace', subject: 'S', body: 'B', recipientsText: rows.join('\n'), domainLimit: 5, sender: { preset: 'max', workers: 4, batchSize: 10, delayMs: 0 } });
  const t0 = Date.now();
  eng.start(saved.campaign.id, { now: true });
  await waitFor(() => eng.get(saved.campaign.id).status === 'done');
  const elapsed = Date.now() - t0;
  assert.equal(eng.get(saved.campaign.id).stats.sent, 4);
  assert.ok(elapsed >= 500, 'expected pacing delay, got ' + elapsed + 'ms');
});

test('Lead Gen handoff, providers, schedule and suppression controls are wired in the UI', () => {
  const root = new URL('../', import.meta.url);
  const read = (rel) => fs.readFileSync(new URL(rel, root), 'utf8');
  const html = read('public/index.html');
  for (const id of ['cms-smtp-host', 'cms-smtp-port', 'cms-smtp-user', 'cms-smtp-pass', 'cms-apikey', 'cms-mailgun-domain', 'cms-reply-to', 'cms-schedule', 'cms-domain-limit', 'cms-supp-emails', 'cms-supp-save', 'cms-supp-count']) {
    assert.ok(html.includes('id="' + id + '"'), 'missing #' + id);
  }
  assert.match(html, /value="smtp"/);
  assert.match(html, /value="resend"/);
  assert.match(html, /\{\{unsubscribe_url\}\}/);
  const app = read('public/app.js');
  assert.match(app, /LEADS_HANDOFF_KEY/);
  assert.match(app, /swiftrmm\.leads\.handoff/);
  assert.match(app, /cmsConsumeLeadsHandoff/);
  assert.match(app, /cmsSaveSuppression/);
  assert.match(app, /\/api\/campaigns\/suppression/);
  const leadsHtml = read('public/leads.html');
  assert.match(leadsHtml, /id="ld-send"/);
  const leadsJs = read('public/leads.js');
  assert.match(leadsJs, /swiftrmm\.leads\.handoff/);
  assert.match(leadsJs, /\/console\?open=campaigns/);
});
