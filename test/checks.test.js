import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BANK_ROUTING, CHECK_DESIGNS, DEFAULT_DESIGN, ROUTING_WEIGHTS,
  MICR_GLYPHS, MICR_ADVANCE, MICR_CAP_HEIGHT, MICR_CELL_PX, MICR_CAP_PX, micrOutline, micrSvgPath, renderMicrSvg, renderMicrHtml,
  amountInWords, bankForRouting, centsToNumeric, checksToCsv, escapeHtml, formatCheckDate,
  isValidIsoDate, micrLine, parseAmountCents, renderCheckHtml, renderCheckSvg,
  routingDistrict, validateAccount, validateCheck, validateCheckNumber, validateRouting,
  isSignatureImage, makeLicenseKey, normalizeLicenseKey, validateLicenseKey, LICENSE_PREFIX,
  CALIBRATION_LIMIT, calibrationTransform, normalizeCalibration, renderCalibrationGridSvg,
  MAX_SAVED_ACCOUNTS, accountProfileId, normalizeAccountProfile, upsertAccountProfile, removeAccountProfile,
  fractionalRouting, isStaleDate, STALE_MONTHS, duplicateCheckPayload, renderCheckPdf,
  CHECK_BACKGROUNDS, CHECK_BACKGROUND_CATS, CHECK_PRESETS, checkPresetStyle, DEFAULT_BACKGROUND, isBackgroundImage, normalizeBackgroundOpacity, renderBackgroundSvg,
  MAX_BATCH, BATCH_PER_PAGE, normalizeBatchCount, batchCheckInputs, renderBatchPdf, renderBatchSheetHtml,
  MAX_PAYEES, normalizePayee, upsertPayee, removePayee, findPayee, payeesFromLog, filterCheckLog,
  bumpCheckNumber, voidAndReissueLog, checkLogSummary, checksToQif, checksToLedgerCsv,
  encryptProfiles, decryptProfiles, PROFILES_ENC_SCHEMA, MIN_PASSPHRASE,
} from '../shared/checks.js';

const FULL = {
  bankName: 'Chase Bank', bankAddress: 'New York, NY', routing: '021000021', account: '123456789',
  checkNumber: '0101', date: '2026-12-28', amount: '1,234.56', payee: 'Acme Supply Co.',
  memo: 'Invoice 1042', signature: 'Jane Doe',
};

test('every bundled bank preset passes the ABA 3-7-1 checksum', () => {
  assert.ok(BANK_ROUTING.length >= 5);
  for (const b of BANK_ROUTING) {
    const r = validateRouting(b.routing);
    assert.equal(r.ok, true, b.bank + ' ' + r.error);
    assert.equal(bankForRouting(b.routing).bank, b.bank);
  }
  assert.equal(ROUTING_WEIGHTS.join(','), '3,7,1,3,7,1,3,7,1');
});

test('validateRouting rejects wrong length, bad checksum, all zeros and bad prefix', () => {
  assert.equal(validateRouting('021000021').ok, true);
  assert.equal(validateRouting('121000248').ok, true);
  assert.match(validateRouting('021000022').error, /checksum/);
  assert.match(validateRouting('02100002').error, /9 digits/);
  assert.match(validateRouting('').error, /required/);
  assert.match(validateRouting('000000000').error, /all zeros/);
  assert.match(validateRouting('991234567').error, /prefix/);
});

test('routingDistrict maps prefixes to Federal Reserve districts', () => {
  assert.match(validateRouting('021000021').district.name, /New York \(district 2\)/);
  assert.match(validateRouting('091000022').district.name, /Minneapolis \(district 9\)/);
  assert.match(validateRouting('121000248').district.name, /San Francisco \(district 12\)/);
  assert.match(routingDistrict('321000000').name, /district 12/);
  assert.match(routingDistrict('610000000').name, /district 1/);
  assert.equal(routingDistrict('800000000').name, 'Traveler’s checks');
  assert.equal(routingDistrict('451000000'), null);
  assert.equal(routingDistrict('02100002'), null);
});

test('validateAccount and validateCheckNumber enforce digit rules', () => {
  assert.deepEqual(validateAccount('12-3456-78'), { ok: true, account: '12345678', error: '' });
  assert.match(validateAccount('123').error, /4–17/);
  assert.match(validateAccount('123456789012345678').error, /4–17/);
  assert.match(validateAccount('abc').error, /required/);
  assert.equal(validateCheckNumber('0101').checkNumber, '0101');
  assert.equal(validateCheckNumber('').ok, false);
  assert.equal(validateCheckNumber('12345678901').ok, false);
});

test('parseAmountCents accepts money forms and rejects bad ones', () => {
  assert.equal(parseAmountCents('1,234.56').cents, 123456);
  assert.equal(parseAmountCents('$12').cents, 1200);
  assert.equal(parseAmountCents('0.05').cents, 5);
  assert.equal(parseAmountCents(19.99).cents, 1999);
  assert.match(parseAmountCents('12.345').error, /2 decimals/);
  assert.match(parseAmountCents('-5').error, /2 decimals|greater/);
  assert.match(parseAmountCents('0').error, /greater than/);
  assert.match(parseAmountCents('').error, /required/);
  assert.match(parseAmountCents('abc').error, /2 decimals/);
  assert.match(parseAmountCents('10000000000').error, /exceeds/);
});

test('amountInWords handles zero, cents, scales and the max', () => {
  assert.equal(amountInWords(5), 'Zero and 05/100');
  assert.equal(amountInWords(123456), 'One thousand two hundred thirty-four and 56/100');
  assert.equal(amountInWords(100000000), 'One million and 00/100');
  assert.equal(amountInWords(999999999999), 'Nine billion nine hundred ninety-nine million nine hundred ninety-nine thousand nine hundred ninety-nine and 99/100');
  assert.equal(amountInWords(100000), 'One thousand and 00/100');
  assert.equal(centsToNumeric(123456), '1,234.56');
  assert.equal(centsToNumeric(999999999999), '9,999,999,999.99');
});

test('dates validate and format as US MM/DD/YYYY', () => {
  assert.equal(isValidIsoDate('2026-12-28'), true);
  assert.equal(isValidIsoDate('2026-02-30'), false);
  assert.equal(isValidIsoDate('12/28/2026'), false);
  assert.equal(formatCheckDate('2026-12-28'), '12/28/2026');
  assert.equal(formatCheckDate('bad'), 'bad');
});

test('micrLine builds ⑈check⑈ ⑆routing⑆ account ⑉ and stays empty when incomplete', () => {
  assert.equal(micrLine({ routingNumber: '021000021', accountNumber: '123456789', checkNumber: '0101' }),
    '⑈0101⑈ ⑆021000021⑆ 123456789 ⑉');
  assert.equal(micrLine({ routingNumber: '02100002', accountNumber: '123456789', checkNumber: '0101' }), '');
});

test('MICR E-13B glyphs: vector outlines on the 1/8 in grid with distinct control symbols', () => {
  for (const ch of ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '⑆', '⑇', '⑈', '⑉']) {
    assert.ok(MICR_GLYPHS[ch] && MICR_GLYPHS[ch].length > 200, 'outline for ' + ch);
  }
  assert.equal(new Set(['⑆', '⑇', '⑈', '⑉'].map((ch) => MICR_GLYPHS[ch])).size, 4, 'transit, amount, on-us and dash differ');
  assert.equal(MICR_ADVANCE, 1536);
  assert.equal(MICR_CAP_HEIGHT, 1438);
  assert.equal(MICR_CELL_PX, 18.75);
  assert.equal(MICR_CAP_PX, 17.55, '0.117 in cap height at 150 dpi');
  const line = '⑈0101⑈ ⑆021000021⑆ 123456789 ⑉';
  assert.equal(Array.from(line).length, 30);
  const outline = micrOutline(line, { anchor: 'middle', centerX: 600, baseline: 522 });
  assert.equal(outline.width, 30 * MICR_CELL_PX);
  assert.equal(outline.x, 600 - outline.width / 2);
  assert.ok(outline.segments.length > 400, 'one outline per glyph');
  assert.ok(outline.segments.every((seg) => seg.length === 1 || seg.slice(1).every(Number.isFinite)));
  let top = Infinity, bottom = -Infinity;
  for (const seg of outline.segments) {
    if (seg[0] === 'Z') continue;
    for (let i = 1; i < seg.length; i += 2) { top = Math.min(top, seg[i + 1]); bottom = Math.max(bottom, seg[i + 1]); }
  }
  assert.ok(bottom > 522 - 0.01 && bottom <= 522 + 0.01, 'descenderless glyphs sit on the baseline');
  assert.ok(522 - top > MICR_CAP_PX * 0.99 && 522 - top <= MICR_CAP_PX + 0.01, 'cap height preserved');
  assert.equal(micrOutline('0X0').width, 3 * MICR_CELL_PX, 'unknown characters keep the fixed pitch');
  assert.equal(micrOutline('').segments.length, 0);
  assert.ok(micrSvgPath(outline).startsWith('M'));
  assert.equal(renderMicrSvg(''), '');
  assert.equal(renderMicrHtml(''), '');
});

test('renderCheckSvg, renderCheckHtml and renderCheckPdf draw the MICR as vector glyphs', () => {
  const res = validateCheck(FULL);
  const svg = renderCheckSvg(res);
  assert.ok(svg.includes('class="ck-micr-glyphs"'), 'vector group');
  assert.ok(svg.includes('<path d="M'), 'glyph path');
  assert.ok(svg.includes('>⑈0101⑈ ⑆021000021⑆ 123456789 ⑉</title>'), 'readable line kept for accessibility');
  assert.ok(!svg.includes('OCR B'), 'no font fallback for the MICR line');
  assert.ok(!/<text[^>]*>⑈/.test(svg), 'not drawn as text');
  const html = renderCheckHtml(res);
  assert.ok(html.includes('class="ck-micr-svg"'));
  assert.ok(html.includes('<title>⑈0101⑈ ⑆021000021⑆ 123456789 ⑉</title>'));
  const pdf = renderCheckPdf(res);
  assert.ok(pdf.includes(' m ') && pdf.includes(' c ') && pdf.includes('f Q'), 'PDF filled vector paths');
  const pending = validateCheck({ ...FULL, routing: '123' });
  const pendingSvg = renderCheckSvg(pending);
  assert.ok(pendingSvg.includes('MICR pending'));
  assert.ok(!pendingSvg.includes('ck-micr-glyphs'));
  assert.ok(renderCheckHtml(pending).includes('MICR pending'));
});


test('validateCheck returns a full normalized check', () => {
  const res = validateCheck(FULL);
  assert.equal(res.ok, true);
  assert.deepEqual(res.errors, []);
  assert.equal(res.check.checkNumber, '0101');
  assert.equal(res.check.dateDisplay, '12/28/2026');
  assert.equal(res.check.amountCents, 123456);
  assert.equal(res.check.amountNumeric, '1,234.56');
  assert.equal(res.check.amountWords, 'One thousand two hundred thirty-four and 56/100');
  assert.equal(res.check.bankName, 'Chase Bank');
  assert.equal(res.check.district.name, 'Federal Reserve Bank of New York (district 2)');
  assert.equal(res.check.micr, '⑈0101⑈ ⑆021000021⑆ 123456789 ⑉');
});

test('validateCheck reports every failing field together', () => {
  const res = validateCheck({ routing: '123', account: '1', checkNumber: '', date: 'nope', amount: '0', payee: ' ', signature: '' });
  assert.equal(res.ok, false);
  const fields = res.errors.map((e) => e.field).sort();
  assert.deepEqual(fields, ['account', 'amount', 'checkNumber', 'date', 'payee', 'routing', 'signature']);
  assert.equal(res.check.micr, '');
});

test('bank name falls back to the routing preset, then YOUR BANK', () => {
  const a = validateCheck({ ...FULL, bankName: '', bankAddress: '' });
  assert.equal(a.check.bankName, 'Chase Bank');
  const b = validateCheck({ ...FULL, bankName: '', routing: '061000104' });
  assert.equal(validateRouting('061000104').ok, true);
  assert.equal(b.check.bankName, 'YOUR BANK');
});

test('renderCheckSvg embeds design colors, MICR and a valid signature image only', () => {
  const res = validateCheck(FULL);
  for (const id of Object.keys(CHECK_DESIGNS)) {
    const svg = renderCheckSvg(res, { design: id });
    assert.ok(svg.startsWith('<svg '), 'svg root');
    assert.ok(svg.includes(CHECK_DESIGNS[id].paper), 'paper color for ' + id);
    assert.ok(svg.includes(CHECK_DESIGNS[id].accent), 'accent for ' + id);
    assert.ok(svg.includes('⑈0101⑈ ⑆021000021⑆ 123456789 ⑉'));
    assert.ok(!svg.includes('<image '), 'no image without signature');
  }
  assert.ok(renderCheckSvg(res, { design: 'nope' }).includes(CHECK_DESIGNS[DEFAULT_DESIGN].paper));
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  assert.ok(renderCheckSvg(res, { signatureImage: png }).includes('<image href="' + png + '"'));
  const evil = 'javascript:alert(1)';
  assert.ok(!renderCheckSvg(res, { signatureImage: evil }).includes('<image '));
});

test('renderCheckSvg and renderCheckHtml escape user text', () => {
  const res = validateCheck({ ...FULL, payee: 'A & B <script>x</script>', memo: '"quoted"' });
  const svg = renderCheckSvg(res);
  assert.ok(!svg.includes('<script>'));
  assert.ok(svg.includes('A &amp; B &lt;script&gt;x&lt;/script&gt;'));
  const html = renderCheckHtml(res);
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.equal(escapeHtml('"<>\'&'), '&quot;&lt;&gt;&#39;&amp;');
});

test('checksToCsv quotes commas/quotes and ends with a newline', () => {
  const res = validateCheck({ ...FULL, payee: 'Smith, "Bob" & Co' });
  const csv = checksToCsv([res]);
  const lines = csv.trimEnd().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(lines[0], 'check_number,date,payee,amount,routing_number,account_number,bank_name,memo,mobile_deposit,void,non_negotiable,cosigner');
  assert.ok(lines[1].includes('"Smith, ""Bob"" & Co"'));
  assert.ok(lines[1].includes('"1,234.56"'));
  assert.ok(lines[1].endsWith(',no,no,no,'));
  assert.ok(csv.endsWith('\n'));
  assert.equal(checksToCsv([]).trimEnd().split('\n').length, 1);
});

test('isSignatureImage accepts raster data URLs only and renderCheckSvg embeds jpeg/webp', () => {
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  const jpeg = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
  const webp = 'data:image/webp;base64,UklGRh4AAABXRUJQ';
  assert.equal(isSignatureImage(png), true);
  assert.equal(isSignatureImage(jpeg), true);
  assert.equal(isSignatureImage(webp), true);
  assert.equal(isSignatureImage('data:image/svg+xml;base64,PHN2Zz4='), false);
  assert.equal(isSignatureImage('javascript:alert(1)'), false);
  assert.equal(isSignatureImage('data:text/html;base64,PHNjcmlwdD4='), false);
  assert.equal(isSignatureImage(''), false);
  assert.equal(isSignatureImage(null), false);
  assert.equal(isSignatureImage('data:image/png;base64,' + 'A'.repeat(800001)), false);
  const res = validateCheck(FULL);
  const svg = renderCheckSvg(res, { signatureImage: jpeg });
  assert.ok(svg.includes('<image href="' + jpeg + '"'));
  assert.ok(!renderCheckSvg(res, { signatureImage: webp.replace('webp', 'svg+xml') }).includes('<image '));
});

test('license keys are generated, normalized and checksum-checked', () => {
  const key = makeLicenseKey('ACME2526');
  assert.match(key, /^SWCK-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  assert.equal(makeLicenseKey('ACME2526'), key, 'deterministic');
  assert.notEqual(makeLicenseKey('OTHER999'), key);
  const ok = validateLicenseKey(key);
  assert.equal(ok.ok, true);
  assert.equal(ok.key, key);
  assert.equal(ok.payload, 'ACME2526');
  assert.equal(normalizeLicenseKey(key.toLowerCase().replace(/-/g, ' ')), 'ACME2526' + key.slice(-4));
  assert.equal(validateLicenseKey('  ' + key.toLowerCase() + '  ').ok, true);
  const wrong = key.slice(0, -1) + (key.endsWith('A') ? 'B' : 'A');
  assert.match(validateLicenseKey(wrong).error, /checksum/);
  assert.match(validateLicenseKey('').error, /required/);
  assert.match(validateLicenseKey('SWCK-ACME-2026').error, /12 characters/);
  assert.match(validateLicenseKey('SWCK-ACME-I026-XXXX').error, /invalid character/);
});

test('licensed render drops the UNLICENSED mark, unlicensed keeps it', () => {
  const res = validateCheck(FULL);
  assert.ok(renderCheckSvg(res).includes('UNLICENSED'));
  assert.ok(!renderCheckSvg(res, { licensed: true }).includes('UNLICENSED'));
  assert.ok(renderCheckSvg(res, { licensed: 'yes' }).includes('UNLICENSED'));
});

test('mobile deposit switch adds the endorsement everywhere and CSV says yes', () => {
  const off = validateCheck(FULL);
  assert.equal(off.check.mobileDeposit, false);
  assert.equal(off.check.endorsement, '');
  assert.ok(!renderCheckSvg(off).includes('MOBILE DEPOSIT'));
  for (const flag of [true, 'true', 1, '1', 'on']) {
    const on = validateCheck({ ...FULL, mobileDeposit: flag });
    assert.equal(on.check.mobileDeposit, true);
    assert.equal(on.check.endorsement, 'For mobile deposit only at Chase Bank');
    const svg = renderCheckSvg(on);
    assert.ok(svg.includes('FOR MOBILE DEPOSIT ONLY AT CHASE BANK'));
    assert.ok(renderCheckHtml(on).includes('For mobile deposit only at Chase Bank'));
    assert.ok(checksToCsv([on]).trimEnd().endsWith(',yes,no,no,'));
  }
  const noBank = validateCheck({ ...FULL, bankName: '', mobileDeposit: true });
  assert.equal(noBank.check.endorsement, 'For mobile deposit only at Chase Bank');
  assert.match(checksToCsv([off]).trimEnd(), /,no,no,no,$/);
});

test('print calibration clamps X/Y offsets to ±1 inch and formats the print transform', () => {
  assert.equal(CALIBRATION_LIMIT, 1);
  assert.deepEqual(normalizeCalibration({ x: 5, y: -5 }), { x: 1, y: -1 });
  assert.deepEqual(normalizeCalibration({ x: '0.254', y: 'nope' }), { x: 0.25, y: 0 });
  assert.deepEqual(normalizeCalibration(null), { x: 0, y: 0 });
  const t = calibrationTransform({ x: 0.1, y: -0.05 });
  assert.equal(t.css, 'translate(0.10in, -0.05in)');
  assert.equal(t.label, 'X +0.10 in · Y -0.05 in');
  assert.equal(calibrationTransform({ x: 0, y: 0 }).label, 'X 0.00 in · Y 0.00 in');
});

test('calibration grid svg draws the 8 x 3.66 in check area and shifts the crosshair', () => {
  const base = renderCalibrationGridSvg();
  assert.ok(base.startsWith('<svg '));
  assert.ok(base.includes('height="366"'), 'check area outline');
  assert.ok(base.includes('x1="372"') && base.includes('x2="428"'), 'centered horizontal crosshair');
  assert.ok(base.includes('y1="155"') && base.includes('y2="211"'), 'centered vertical crosshair');
  const moved = renderCalibrationGridSvg({ x: 0.5, y: -0.25 });
  assert.ok(moved.includes('x1="422"') && moved.includes('x2="478"'), 'crosshair x shifted +0.5 in');
  assert.ok(moved.includes('y1="130"') && moved.includes('y2="186"'), 'crosshair y shifted -0.25 in');
  assert.ok(renderCalibrationGridSvg({ x: 9, y: 9 }).includes('X +1.00 in'));
});

test('saved accounts normalize fields, slug ids and reject non-raster signatures', () => {
  const p = normalizeAccountProfile({
    name: 'Business Checking!', bankName: ' Chase Bank ', routing: '021000021', account: '123456789',
    design: 'modern', signature: 'Jane Doe', mobileDeposit: true, nextCheckNumber: '1002',
    signatureImage: 'data:image/svg+xml;base64,PHN2Zz4=',
  });
  assert.equal(p.id, 'business-checking');
  assert.equal(p.name, 'Business Checking!');
  assert.equal(p.bankName, 'Chase Bank');
  assert.equal(p.design, 'modern');
  assert.equal(p.mobileDeposit, true);
  assert.equal(p.nextCheckNumber, '1002');
  assert.equal(p.signatureImage, '', 'svg signature stripped');
  assert.equal(accountProfileId('   '), 'account');
  assert.equal(normalizeAccountProfile({ name: 'X', design: 'nope' }).design, DEFAULT_DESIGN);
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  assert.equal(normalizeAccountProfile({ name: 'X', signatureImage: png }).signatureImage, png);
});

test('upsertAccountProfile replaces by id, appends new, caps the list and removes', () => {
  let list = upsertAccountProfile([], { name: 'Personal', routing: '021000021', account: '12345678' });
  list = upsertAccountProfile(list, { name: 'Business', routing: '121000248', account: '87654321', design: 'green' });
  assert.deepEqual(list.map((p) => p.id), ['personal', 'business']);
  list = upsertAccountProfile(list, { name: 'Personal', routing: '091000022', account: '55555555', design: 'modern' });
  assert.equal(list.length, 2);
  assert.equal(list[0].routing, '091000022');
  assert.equal(list[0].design, 'modern');
  assert.equal(list[0].id, 'personal');
  for (let i = 0; i < MAX_SAVED_ACCOUNTS + 5; i++) list = upsertAccountProfile(list, { name: 'Acct ' + i, routing: '021000021', account: '12345678' });
  assert.equal(list.length, MAX_SAVED_ACCOUNTS);
  const removed = removeAccountProfile(list, 'personal');
  assert.equal(removed.length, MAX_SAVED_ACCOUNTS - 1);
  assert.ok(!removed.some((p) => p.id === 'personal'));
  assert.deepEqual(removeAccountProfile(null, 'x'), []);
});

test('VOID watermark is opt-in and renders as its own SVG/HTML layer', () => {
  const plain = validateCheck(FULL);
  assert.equal(plain.check.void, false);
  assert.ok(!renderCheckSvg(plain).includes('>VOID</text>'));
  assert.ok(!renderCheckHtml(plain).includes('ck-void'));
  for (const flag of [true, 'true', 1, 'on']) {
    const res = validateCheck({ ...FULL, void: flag });
    assert.equal(res.check.void, true);
    assert.ok(renderCheckSvg(res).includes('>VOID</text>'));
    assert.ok(renderCheckHtml(res).includes('ck-void'));
  }
  assert.equal(validateCheck({ ...FULL, voided: true }).check.void, true);
});

test('non-negotiable copy adds the stamp to SVG/HTML and the CSV column', () => {
  const base = validateCheck(FULL);
  assert.equal(base.check.nonNegotiable, false);
  assert.ok(!renderCheckSvg(base).includes('>NON-NEGOTIABLE</text>'));
  const nn = validateCheck({ ...FULL, nonNegotiable: true });
  assert.equal(nn.check.nonNegotiable, true);
  assert.ok(renderCheckSvg(nn).includes('>NON-NEGOTIABLE</text>'));
  assert.ok(renderCheckHtml(nn).includes('ck-stamp'));
  assert.ok(checksToCsv([nn]).trimEnd().split('\n')[1].includes(',no,no,yes,'));
});

test('microprint warning band is on by default and can be turned off', () => {
  const res = validateCheck(FULL);
  assert.equal(res.check.microprint, true);
  assert.ok(renderCheckSvg(res).includes('HOLD TO LIGHT'));
  assert.ok(renderCheckSvg(res).includes('MICROPRINT'));
  assert.ok(renderCheckHtml(res).includes('ck-micro'));
  const off = validateCheck({ ...FULL, microprint: false });
  assert.equal(off.check.microprint, false);
  assert.ok(!renderCheckSvg(off).includes('HOLD TO LIGHT'));
  assert.ok(!renderCheckHtml(off).includes('ck-micro'));
  for (const falsy of [false, 0, '0', 'off', 'false', 'no']) {
    assert.equal(validateCheck({ ...FULL, microprint: falsy }).check.microprint, false);
  }
});

test('joint signature requires a second signer and draws the second signature line', () => {
  const missing = validateCheck({ ...FULL, jointSignature: true });
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.errors.map((e) => e.field), ['jointSignature']);
  assert.equal(missing.check.cosigner, '');
  const joint = validateCheck({ ...FULL, jointSignature: true, cosigner: 'John Doe' });
  assert.equal(joint.ok, true);
  assert.equal(joint.check.jointSignature, true);
  assert.equal(joint.check.cosigner, 'John Doe');
  const svg = renderCheckSvg(joint);
  assert.ok(svg.includes('>John Doe</text>'));
  assert.ok(svg.includes('x1="596"') && svg.includes('x1="880"'));
  assert.ok(!renderCheckSvg(validateCheck(FULL)).includes('x1="596"'));
  assert.ok(renderCheckHtml(joint).includes('ck-sign-2'));
  assert.ok(checksToCsv([joint]).trimEnd().endsWith(',John Doe'));
});

test('all security marks combine with mobile deposit, licensing and a signature image', () => {
  const res = validateCheck({ ...FULL, void: true, nonNegotiable: true, jointSignature: true, cosigner: 'John Doe', mobileDeposit: true });
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  const svg = renderCheckSvg(res, { licensed: true, signatureImage: png });
  for (const needle of ['>VOID</text>', '>NON-NEGOTIABLE</text>', 'HOLD TO LIGHT', 'FOR MOBILE DEPOSIT ONLY AT CHASE BANK', '>John Doe</text>', '<image href="' + png + '"', '⑈0101⑈ ⑆021000021⑆ 123456789 ⑉']) {
    assert.ok(svg.includes(needle), needle);
  }
  assert.ok(!svg.includes('UNLICENSED'));
  const row = checksToCsv([res]).trimEnd().split('\n')[1];
  assert.ok(row.includes(',yes,yes,yes,John Doe'));
  // Calibration grid + check offset stay independent of the marks.
  assert.ok(renderCalibrationGridSvg({ x: -0.25, y: 0.1 }).includes('-0.25 in'));
});

test('fractionalRouting builds PP-YYYY/XXXX from the routing and an optional prefix', () => {
  assert.equal(fractionalRouting('021000021').text, '2-2/210');
  assert.equal(fractionalRouting('021000021', '21').text, '21-2/210');
  assert.equal(fractionalRouting('129131673', '11').text, '11-3167/1291');
  assert.equal(fractionalRouting('021000021', '9').text, '9-2/210');
  assert.equal(fractionalRouting('02100002').ok, false);
  assert.equal(fractionalRouting('').ok, false);
  const res = validateCheck({ ...FULL, fractionalPrefix: '21' });
  assert.equal(res.check.fractional, '21-2/210');
  assert.equal(res.check.fractionalPrefix, '21');
  assert.equal(validateCheck(FULL).check.fractional, '2-2/210');
  assert.equal(validateCheck({ ...FULL, routing: '123' }).check.fractional, '');
});

test('isStaleDate flags checks dated more than six months before today', () => {
  assert.equal(STALE_MONTHS, 6);
  assert.equal(isStaleDate('2026-06-27', '2026-12-28'), true);
  assert.equal(isStaleDate('2026-06-28', '2026-12-28'), false);
  assert.equal(isStaleDate('2026-12-28', '2026-12-28'), false);
  assert.equal(isStaleDate('2027-01-05', '2026-12-28'), false);
  assert.equal(isStaleDate('2026-08-31', '2027-02-28'), false, 'clamps to end of month');
  assert.equal(isStaleDate('2026-08-31', '2027-03-01'), true);
  assert.equal(isStaleDate('bad', '2026-12-28'), false);
});

test('validateCheck adds a non-blocking stale-date warning and keeps ok true', () => {
  const fresh = validateCheck({ ...FULL, date: '2026-12-28', today: '2026-12-28' });
  assert.deepEqual(fresh.warnings, []);
  assert.equal(fresh.ok, true);
  const stale = validateCheck({ ...FULL, date: '2025-01-15', today: '2026-12-28' });
  assert.equal(stale.ok, true, 'warning only');
  assert.deepEqual(stale.errors, []);
  assert.equal(stale.warnings.length, 1);
  assert.equal(stale.warnings[0].field, 'date');
  assert.match(stale.warnings[0].message, /6 months/);
  const bad = validateCheck({ ...FULL, date: 'nope', today: '2026-12-28' });
  assert.deepEqual(bad.warnings, []);
});

test('duplicateCheckPayload bumps the check number, dates today and clears VOID', () => {
  const src = validateCheck({ ...FULL, void: true, voucher: true, payeeAddress: '1200 Main St', nonNegotiable: true, mobileDeposit: true, jointSignature: true, cosigner: 'John Doe', fractionalPrefix: '21' }).check;
  const dup = duplicateCheckPayload(src, '2027-01-05');
  assert.equal(dup.checkNumber, '0102');
  assert.equal(dup.date, '2027-01-05');
  assert.equal(dup.void, false);
  assert.equal(dup.payee, src.payee);
  assert.equal(dup.amount, '1,234.56');
  assert.equal(dup.routing, '021000021');
  assert.equal(dup.account, '123456789');
  assert.equal(dup.payeeAddress, '1200 Main St');
  assert.equal(dup.voucher, true);
  assert.equal(dup.nonNegotiable, true);
  assert.equal(dup.mobileDeposit, true);
  assert.equal(dup.jointSignature, true);
  assert.equal(dup.cosigner, 'John Doe');
  assert.equal(dup.fractionalPrefix, '21');
  const again = validateCheck(dup);
  assert.equal(again.ok, true, JSON.stringify(again.errors));
  assert.equal(again.check.fractional, '21-2/210');
  assert.equal(duplicateCheckPayload({ checkNumber: '999' }, '2027-01-05').checkNumber, '1000');
  assert.equal(duplicateCheckPayload({ checkNumber: 'A1' }, '2027-01-05').checkNumber, '2');
  assert.equal(duplicateCheckPayload(null, '2027-01-05').date, '2027-01-05');
});

test('voucher stub enlarges the SVG/HTML with payee address, memo and amount details', () => {
  const plain = validateCheck(FULL);
  assert.equal(plain.check.voucher, false);
  assert.equal(plain.check.payeeAddress, '');
  assert.ok(renderCheckSvg(plain).includes('viewBox="0 0 1200 550"'));
  const v = validateCheck({ ...FULL, voucher: true, payeeAddress: '1200 Main St, Austin, TX 78701' });
  assert.equal(v.check.voucher, true);
  assert.equal(v.check.payeeAddress, '1200 Main St, Austin, TX 78701');
  const svg = renderCheckSvg(v);
  assert.ok(svg.includes('viewBox="0 0 1200 850"'));
  assert.ok(svg.includes('REMITTANCE STUB'));
  for (const needle of ['Acme Supply Co.', '1200 Main St, Austin, TX 78701', 'Invoice 1042', '1,234.56', '12/28/2026', '0101']) {
    assert.ok(svg.includes(needle), needle);
  }
  const html = renderCheckHtml(v);
  assert.ok(html.includes('ck-stub'));
  assert.ok(html.includes('1200 Main St'));
  assert.ok(!renderCheckHtml(plain).includes('ck-stub'));
  for (const flag of [true, 'true', 1, 'on']) assert.equal(validateCheck({ ...FULL, voucher: flag }).check.voucher, true);
});

function pdfBasics(pdf) {
  assert.ok(pdf.startsWith('%PDF-1.4'));
  assert.ok(pdf.trimEnd().endsWith('%%EOF'));
  const m = pdf.match(/startxref\n(\d+)\n%%EOF/);
  assert.ok(m, 'startxref');
  const at = Number(m[1]);
  assert.equal(pdf.slice(at, at + 4), 'xref');
  const size = Number(pdf.match(/\/Size (\d+)/)[1]);
  const rows = pdf.slice(at).split('\n').filter((l) => / 00000 n \r?$/.test(l));
  assert.equal(rows.length, size - 1);
  for (let i = 0; i < rows.length; i++) {
    const off = Number(rows[i].slice(0, 10));
    assert.ok(pdf.slice(off).startsWith((i + 1) + ' 0 obj'), 'object ' + (i + 1) + ' offset');
  }
  return pdf;
}

const TINY_JPEG = 'data:image/jpeg;base64,' + Buffer.from(
  'ffd8ffc00011080010001003011100021101031101ffd9', 'hex').toString('base64');

test('check backgrounds: built-in patterns and imported images render in SVG and PDF', () => {
  const res = validateCheck(FULL);
  assert.ok(Object.keys(CHECK_BACKGROUNDS).length >= 6);
  assert.ok(CHECK_BACKGROUNDS[DEFAULT_BACKGROUND]);
  assert.equal(isBackgroundImage(TINY_JPEG), true);
  assert.equal(isBackgroundImage('data:image/svg+xml;base64,PHN2Zz4='), false);
  assert.equal(isBackgroundImage('https://x/y.png'), false);
  assert.equal(normalizeBackgroundOpacity(undefined), 1);
  assert.equal(normalizeBackgroundOpacity(0), 0.1);
  assert.equal(normalizeBackgroundOpacity(5), 1);
  assert.equal(normalizeBackgroundOpacity('0.55'), 0.55);
  const blue = renderCheckSvg(res, { background: 'safety-blue', backgroundOpacity: 0.6 });
  assert.ok(blue.includes('fill="#edf3fa"'), 'background paper');
  assert.ok(blue.includes('ck-clip-body'));
  assert.ok(blue.includes('opacity="0.6"'));
  assert.ok(!renderCheckSvg(res, { background: 'plain' }).includes('<g clip-path="url(#ck-clip-body)"'));
  const svg = renderCheckSvg(res, { backgroundImage: TINY_JPEG, backgroundOpacity: 0.5 });
  assert.ok(svg.includes('<image href="' + TINY_JPEG + '" x="0" y="0" width="1200" height="550"'));
  assert.ok(svg.includes('preserveAspectRatio="xMidYMid slice"'));
  assert.ok(!renderCheckSvg(res, { backgroundImage: 'javascript:alert(1)' }).includes('<image href="javascript'));
  for (const id of Object.keys(CHECK_BACKGROUNDS)) {
    const sw = renderBackgroundSvg(id, 1);
    assert.ok(sw.startsWith('<svg') && sw.endsWith('</svg>'));
    assert.ok(sw.includes(CHECK_BACKGROUNDS[id].paper || '#f6f1e3'), id);
  }
  const vec = pdfBasics(renderCheckPdf(res, { background: 'linen', backgroundOpacity: 0.8 }));
  assert.ok(vec.includes('/ExtGState << /GS1 << /ca 0.8 >> >>'));
  assert.ok(vec.includes(' re W n'));
  assert.ok(!vec.includes('/Im1 Do'));
  const pdf = pdfBasics(renderCheckPdf(res, { backgroundImage: TINY_JPEG, backgroundOpacity: 0.5, signatureJpeg: TINY_JPEG }));
  assert.ok(pdf.includes('/XObject << /Im0 9 0 R /Im1 10 0 R >>'));
  assert.ok(pdf.includes('/Im0 Do'));
  assert.ok(pdf.includes('/Im1 Do'));
  assert.ok(pdf.includes('/Width 16 /Height 16'));
  assert.ok(pdf.includes('/ExtGState << /GS1 << /ca 0.5 >> >>'));
  const solo = pdfBasics(renderCheckPdf(res, { backgroundImage: TINY_JPEG }));
  assert.ok(solo.includes('/XObject << /Im1 9 0 R >>'));
  assert.ok(!solo.includes('/Im0 Do'));
  assert.ok(!pdfBasics(renderCheckPdf(res, { backgroundImage: 'data:image/png;base64,iVBORw0KGgo=' })).includes('/Im1 Do'));
  const p = normalizeAccountProfile({ name: 'Ops', background: 'safety-green', backgroundOpacity: 0.75 });
  assert.equal(p.background, 'safety-green');
  assert.equal(p.backgroundOpacity, 0.75);
  assert.equal(normalizeAccountProfile({ name: 'Ops' }).background, 'plain');
});

test('check backgrounds: business and personal sets, grouped categories and presets render everywhere', () => {
  const res = validateCheck(FULL);
  const ids = Object.keys(CHECK_BACKGROUNDS);
  assert.ok(ids.length >= 20, 'built-in background count');
  assert.ok(CHECK_BACKGROUND_CATS.business && CHECK_BACKGROUND_CATS.personal && CHECK_BACKGROUND_CATS.classic);
  const biz = ids.filter((id) => CHECK_BACKGROUNDS[id].cat === 'business');
  const per = ids.filter((id) => CHECK_BACKGROUNDS[id].cat === 'personal');
  assert.ok(biz.length >= 5 && per.length >= 5, 'both check types covered');
  for (const id of ids) {
    const def = CHECK_BACKGROUNDS[id];
    assert.ok(def.label && CHECK_BACKGROUND_CATS[def.cat || 'classic'], id);
    if (id === 'plain') continue;
    assert.ok(def.k >= 1 && Array.isArray(def.c) && def.c.length >= 2, id);
    const svg = renderBackgroundSvg(id, 1);
    assert.ok(svg.includes('<line') || svg.includes('<poly') || svg.includes('<circle') || svg.includes('<rect'), id);
    const pdf = pdfBasics(renderCheckPdf(res, { background: id, backgroundOpacity: 0.7 }));
    assert.ok(pdf.includes(' re W n'), id);
    assert.ok(pdf.includes('q /GS1 gs'), id);
  }
  const pin = renderCheckSvg(res, { background: 'exec-pinstripe' });
  const dot = renderCheckSvg(res, { background: 'polka' });
  assert.notEqual(pin, dot);
  assert.ok(pin.includes('#f7f8fb') && pin.includes('#8ea5c2'));
  assert.ok(dot.includes('#fdf7f4') && dot.includes('<circle'));
  assert.ok(renderBackgroundSvg('guilloche', 1).includes('<circle'));
  assert.ok(renderBackgroundSvg('botanical', 1).includes('<polygon'));
  for (const [name, p] of Object.entries(CHECK_PRESETS)) {
    assert.ok(CHECK_DESIGNS[p.design], name);
    assert.ok(CHECK_BACKGROUNDS[p.background], name);
    assert.equal(CHECK_BACKGROUNDS[p.background].cat, name);
    const st = checkPresetStyle(name);
    assert.equal(st.design, p.design);
    assert.equal(st.background, p.background);
    assert.ok(st.backgroundOpacity >= 0.1 && st.backgroundOpacity <= 1);
  }
  assert.deepEqual(checkPresetStyle('nope'), checkPresetStyle('business'));
});
test('renderCheckPdf writes a valid one-page vector PDF with text, MICR and the design colors', () => {
  const res = validateCheck({ ...FULL, fractionalPrefix: '21' });
  const pdf = pdfBasics(renderCheckPdf(res, { design: 'modern', licensed: true }));
  assert.ok(pdf.includes('/MediaBox [0 0 612 276]'), 'check-height page');
  assert.ok(pdf.includes('(Acme Supply Co.)') || pdf.includes('(Acme Supply'));
  assert.ok(pdf.includes('(PAY TO THE ORDER OF)'));
  assert.ok(pdf.includes('0101'));
  const micr = micrOutline(res.check.micr, { anchor: 'middle', centerX: 600, baseline: 522 });
  assert.equal(micr.width, Array.from(res.check.micr).length * MICR_CELL_PX);
  assert.ok(micr.segments.length > 400, 'MICR drawn as outline segments');
  assert.ok(pdf.includes('21-2/210'), 'fractional routing');
  assert.ok(pdf.includes('(1,234.56)') || pdf.includes('$ 1,234.56'));
  assert.ok(pdf.includes('/BaseFont /Courier-Bold'));
  assert.ok(pdf.includes('/BaseFont /Times-Roman'));
  assert.ok(pdf.includes('/Encoding /WinAnsiEncoding'));
  assert.ok(!pdf.includes('UNLICENSED'));
  assert.ok(!pdf.includes('REMITTANCE'));
  assert.ok(!pdf.includes('/Subtype /Image'));
  assert.ok(renderCheckPdf(res).includes('(UNLICENSED)'));
  assert.ok(renderCheckPdf(validateCheck({ ...FULL, payee: 'A (B) \\ C' })).includes('A \\(B\\) \\\\ C'));
});

test('renderCheckPdf adds the voucher page area, stale warning stays out and JPEG signatures embed', () => {
  const res = validateCheck({ ...FULL, voucher: true, payeeAddress: '1200 Main St, Austin, TX 78701', void: true, nonNegotiable: true, jointSignature: true, cosigner: 'John Doe', mobileDeposit: true });
  const pdf = pdfBasics(renderCheckPdf(res, { design: 'green', signatureJpeg: TINY_JPEG, licensed: true }));
  assert.ok(pdf.includes('/MediaBox [0 0 612 422.88]'), 'taller voucher page');
  for (const needle of ['REMITTANCE STUB', '1200 Main St', 'Invoice 1042', 'NON-NEGOTIABLE', 'VOID', 'FOR MOBILE DEPOSIT ONLY AT CHASE BANK', 'John Doe', '1,234.56']) {
    assert.ok(pdf.includes(needle), needle);
  }
  assert.ok(pdf.includes('/Subtype /Image'));
  assert.ok(pdf.includes('/Filter /DCTDecode'));
  assert.ok(pdf.includes('/Width 16 /Height 16'));
  assert.ok(pdf.includes('/Im0 Do'));
  assert.ok(pdf.includes('/XObject << /Im0 9 0 R >>'));
  // Broken or non-JPEG signature data is ignored instead of corrupting the PDF.
  const bare = pdfBasics(renderCheckPdf(res, { signatureJpeg: 'data:image/png;base64,iVBORw0KGgo=' }));
  assert.ok(!bare.includes('/Subtype /Image'));
  assert.ok(!bare.includes('/XObject'));
  const res2 = validateCheck(res);
  assert.deepEqual(res2.warnings, []);
});

test('PDF, voucher, stale warning and duplicate combine on one check', () => {
  const old = validateCheck({ ...FULL, date: '2025-05-01', today: '2026-12-28', voucher: true, payeeAddress: 'PO Box 7, Dallas, TX' });
  assert.equal(old.ok, true);
  assert.equal(old.warnings.length, 1);
  const dup = validateCheck(duplicateCheckPayload(old.check, '2026-12-28'));
  assert.equal(dup.ok, true);
  assert.equal(dup.warnings.length, 0, 'fresh date clears the stale warning');
  assert.equal(dup.check.checkNumber, '0102');
  assert.equal(dup.check.voucher, true);
  assert.ok(renderCheckSvg(dup).includes('viewBox="0 0 1200 850"'));
  const pdf = pdfBasics(renderCheckPdf(dup, { design: 'classic', signatureJpeg: TINY_JPEG }));
  assert.ok(pdf.includes('/MediaBox [0 0 612 422.88]'));
  assert.ok(pdf.includes('/Im0 Do'));
  assert.ok(pdf.includes('0102'));
});

test('old check log entries without mark fields still render with defaults', () => {
  const legacy = { check: { ...validateCheck(FULL).check }, errors: [] };
  delete legacy.check.microprint;
  delete legacy.check.jointSignature;
  delete legacy.check.cosigner;
  delete legacy.check.void;
  delete legacy.check.nonNegotiable;
  const svg = renderCheckSvg(legacy);
  assert.ok(svg.includes('HOLD TO LIGHT'));
  assert.ok(!svg.includes('>VOID</text>'));
  assert.ok(svg.includes('⑈0101⑈'));
});


import crypto from 'node:crypto';
import {
  amountWordsFull, sha512, ed25519Verify, signCheckLicense, formatSignedLicenseKey,
  LICENSE2_PUBLIC_KEY, LICENSE2_PREFIX, exportProfilesJson, importProfilesJson, PROFILES_BACKUP_SCHEMA,
} from '../shared/checks.js';
import { makeSignedLicenseKey, LICENSE2_SECRET_SEED } from '../scripts/make-license.js';

test('amount in words ends with Dollars Only for whole amounts and Dollars when there are cents', () => {
  assert.equal(amountWordsFull(100000), 'One thousand and 00/100 Dollars Only');
  assert.equal(amountWordsFull(0), 'Zero and 00/100 Dollars Only');
  assert.equal(amountWordsFull(123456), 'One thousand two hundred thirty-four and 56/100 Dollars');
  const whole = validateCheck({ ...FULL, amount: '500' });
  assert.equal(whole.check.amountWordsFull, 'Five hundred and 00/100 Dollars Only');
  const cents = validateCheck(FULL);
  assert.equal(cents.check.amountWordsFull, 'One thousand two hundred thirty-four and 56/100 Dollars');
  assert.ok(renderCheckSvg(whole).includes('Dollars Only'));
  assert.ok(renderCheckHtml(whole).includes('Dollars Only'));
  assert.ok(!renderCheckHtml(whole).includes('DOLLARS</em>'));
  assert.ok(renderCheckHtml(cents).includes('56/100 Dollars</b>'));
  assert.ok(!renderCheckHtml(cents).includes('Dollars Only'));
  const jpeg = 'data:image/jpeg;base64,/9j/4AAQ';
  assert.ok(renderCheckPdf(whole, { signatureJpeg: jpeg }).includes('Dollars Only'));
  assert.ok(!renderCheckPdf(cents).includes('Dollars Only'));
  // Older logged checks carry amountWords but no amountWordsFull.
  const legacy = { ...whole.check };
  delete legacy.amountWordsFull;
  assert.ok(renderCheckHtml(legacy).includes('Five hundred and 00/100 Dollars Only'));
  assert.ok(renderCheckSvg(legacy).includes('Dollars Only'));
});

test('sha512 and Ed25519 primitives match node:crypto', () => {
  const msg = new TextEncoder().encode('swift rmm signed check license');
  assert.equal(Buffer.from(sha512(msg)).toString('hex'), crypto.createHash('sha512').update(msg).digest('hex'));
  const big = new Uint8Array(300).fill(9);
  assert.equal(Buffer.from(sha512(big)).toString('hex'), crypto.createHash('sha512').update(big).digest('hex'));
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubRaw = new Uint8Array(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
  const sig = new Uint8Array(crypto.sign(null, msg, privateKey));
  assert.equal(ed25519Verify(msg, sig, pubRaw), true);
  const bad = new Uint8Array(sig); bad[10] ^= 1;
  assert.equal(ed25519Verify(msg, bad, pubRaw), false);
  assert.equal(ed25519Verify(new TextEncoder().encode('other'), sig, pubRaw), false);
  assert.equal(ed25519Verify(msg, new Uint8Array(10), pubRaw), false);
});

test('SWCK2 license keys are Ed25519-signed, verify offline and reject tampering', () => {
  const signed = makeSignedLicenseKey('ACME2526');
  assert.equal(signed.payload, 'ACME2526');
  assert.deepEqual(signed.publicKey, Array.from(LICENSE2_PUBLIC_KEY), 'signing seed matches bundled public key');
  assert.equal(signed.key.startsWith(LICENSE2_PREFIX + '-'), true);
  assert.match(signed.key, /^SWCK2-([A-HJ-NP-Z2-9]{4}-){17}[A-HJ-NP-Z2-9]{4}$/);
  const ok = validateLicenseKey(signed.key);
  assert.equal(ok.ok, true);
  assert.equal(ok.kind, 'signed');
  assert.equal(ok.payload, 'ACME2526');
  assert.equal(ok.key, signed.key);
  assert.equal(validateLicenseKey('  ' + signed.key.toLowerCase().replace(/-/g, ' ') + ' ').key, signed.key);
  assert.equal(signCheckLicense('ACME2526', LICENSE2_SECRET_SEED).key, signed.key, 'deterministic');
  // Any single-character change breaks the signature.
  const body = signed.key.replace(/^SWCK2-/, '').replace(/-/g, '');
  for (const at of [0, 7, 12, 40]) {
    const ch = body[at];
    const alt = ch === 'A' ? 'B' : 'A';
    const tampered = formatSignedLicenseKey(body.slice(0, at) + alt + body.slice(at + 1));
    assert.equal(validateLicenseKey(tampered).ok, false, 'tamper at ' + at);
    assert.match(validateLicenseKey(tampered).error, /not valid/);
  }
  assert.equal(validateLicenseKey(signed.key.slice(0, -5)).ok, false);
  assert.match(validateLicenseKey('SWCK2-ACME').error, /72 characters/);
  assert.match(validateLicenseKey('SWCK2-' + 'I'.repeat(72)).error, /invalid character/);
  // A key signed with another seed does not validate against the bundled public key.
  const foreign = signCheckLicense('ACME2526', '11'.repeat(32));
  assert.notEqual(foreign.key, signed.key);
  assert.equal(validateLicenseKey(foreign.key).ok, false);
  // Legacy checksum keys still work and report their kind.
  const legacy = validateLicenseKey(makeLicenseKey('ACME2526'));
  assert.equal(legacy.ok, true);
  assert.equal(legacy.kind, 'legacy');
  // Both kinds count as licensed in rendered checks.
  const res = validateCheck(FULL);
  assert.ok(!renderCheckSvg(res, { licensed: ok.ok }).includes('UNLICENSED'));
  assert.ok(!renderCheckSvg(res, { licensed: legacy.ok }).includes('UNLICENSED'));
});

test('saved account backups export JSON and merge imports idempotently', () => {
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  const accounts = [
    normalizeAccountProfile({ name: 'Personal', bankName: 'Chase Bank', routing: '021000021', account: '12345678', design: 'modern', background: 'linen', backgroundOpacity: 0.6, signature: 'Jane Doe', signatureImage: png, mobileDeposit: true, nextCheckNumber: '1002' }),
    normalizeAccountProfile({ name: 'Business', bankName: 'Wells Fargo', routing: '121000248', account: '87654321', design: 'green', background: 'custom:bg1', backgroundOpacity: 0.35, signature: 'Acme LLC', nextCheckNumber: '5000' }),
  ];
  const json = exportProfilesJson(accounts, '2026-12-29T00:00:00.000Z');
  const parsed = JSON.parse(json);
  assert.equal(parsed.schema, PROFILES_BACKUP_SCHEMA);
  assert.equal(parsed.exportedAt, '2026-12-29T00:00:00.000Z');
  assert.equal(parsed.profiles.length, 2);
  assert.ok(json.endsWith('\n'));
  const first = importProfilesJson(json, []);
  assert.equal(first.ok, true);
  assert.equal(first.added, 2);
  assert.equal(first.updated, 0);
  assert.equal(first.skipped, 0);
  assert.deepEqual(first.profiles, accounts);
  const again = importProfilesJson(json, first.profiles);
  assert.equal(again.added, 0);
  assert.equal(again.updated, 2);
  assert.equal(again.profiles.length, 2);
  assert.deepEqual(again.profiles, accounts);
  // Merge: update existing by id, add new, skip nameless rows.
  const merged = importProfilesJson(JSON.stringify({
    profiles: [
      { name: 'Personal', routing: '091000022', account: '55555555', design: 'green' },
      { name: 'Payroll', routing: '021000021', account: '22222222' },
      { name: '   ', routing: '021000021' },
    ],
  }), first.profiles);
  assert.equal(merged.ok, true);
  assert.equal(merged.updated, 1);
  assert.equal(merged.added, 1);
  assert.equal(merged.skipped, 1);
  assert.equal(merged.profiles.length, 3);
  assert.equal(merged.profiles.find((p) => p.id === 'personal').routing, '091000022');
  // Raw array form is accepted too.
  const raw = importProfilesJson(JSON.stringify([{ name: 'Raw Acct', routing: '021000021' }]), []);
  assert.equal(raw.ok, true);
  assert.equal(raw.added, 1);
  // Cap at MAX_SAVED_ACCOUNTS: overflow rows are skipped, never dropped silently.
  const many = Array.from({ length: MAX_SAVED_ACCOUNTS + 3 }, (_, i) => ({ name: 'Acct ' + i, routing: '021000021' }));
  const capped = importProfilesJson(JSON.stringify({ profiles: many }), []);
  assert.equal(capped.ok, true);
  assert.equal(capped.profiles.length, MAX_SAVED_ACCOUNTS);
  assert.equal(capped.added, MAX_SAVED_ACCOUNTS);
  assert.equal(capped.skipped, 3);
  // Bad input keeps the existing list and reports an error.
  for (const bad of ['not json', '{}', '{"profiles":"nope"}', 'null']) {
    const res = importProfilesJson(bad, accounts);
    assert.equal(res.ok, false);
    assert.ok(res.error);
    assert.deepEqual(res.profiles, accounts);
  }
});

test('batch 3-up: sequential check numbers, clamped count, cut-line page PDF and sheet markup', () => {
  assert.equal(normalizeBatchCount(0), 1);
  assert.equal(normalizeBatchCount(99), MAX_BATCH);
  assert.equal(normalizeBatchCount('abc'), 1);
  assert.equal(normalizeBatchCount('4'), 4);
  const inputs = batchCheckInputs({ ...FULL, checkNumber: '0101' }, 4);
  assert.equal(inputs.length, 4);
  assert.deepEqual(inputs.map((x) => x.checkNumber), ['0101', '0102', '0103', '0104']);
  assert.equal(inputs[0].payee, FULL.payee);
  assert.deepEqual(batchCheckInputs({ ...FULL, checkNumber: 'AB' }, 3).map((x) => x.checkNumber), ['AB', 'AB', 'AB']);
  const results = inputs.map((x) => validateCheck(x));
  assert.ok(results.every((r) => r.ok));
  const pdf = pdfBasics(renderBatchPdf(results, { design: 'modern', licensed: true, signatureJpeg: TINY_JPEG }));
  assert.equal((pdf.match(/\/Type \/Page\b/g) || []).length, 2, 'two letter pages');
  assert.ok(pdf.includes('/Count 2'));
  assert.ok(pdf.includes('/MediaBox [0 0 612 792]'));
  for (const num of ['0101', '0102', '0103', '0104']) assert.ok(pdf.includes('(' + num + ')'), num);
  assert.ok(pdf.includes('(CUT)'));
  assert.ok(pdf.includes('[4 3] 0 d'));
  assert.ok(pdf.includes('/Subtype /Image'));
  assert.equal((pdf.match(/\/Im0 Do/g) || []).length, 4, 'signature reused on every check');
  assert.ok(!pdf.includes('UNLICENSED'));
  // Voucher stub is dropped on a 3-up sheet; BATCH_PER_PAGE checks fill one page.
  const one = pdfBasics(renderBatchPdf([validateCheck({ ...FULL, voucher: true }), validateCheck({ ...FULL, checkNumber: '0102' }), validateCheck({ ...FULL, checkNumber: '0103' })]));
  assert.ok(one.includes('/Count 1'));
  assert.ok(!one.includes('REMITTANCE'));
  assert.equal(BATCH_PER_PAGE, 3);
  // Single-check PDF stays one page at check height.
  const single = pdfBasics(renderCheckPdf(validateCheck(FULL)));
  assert.ok(single.includes('/Count 1'));
  assert.ok(single.includes('/MediaBox [0 0 612 276]'));
  // Sheet HTML: three slots per page with dashed cut guides.
  const sheet = renderBatchSheetHtml(results);
  assert.equal((sheet.match(/class="chk-sheet-page"/g) || []).length, 2);
  assert.equal((sheet.match(/class="chk-sheet-slot"/g) || []).length, 4);
  assert.equal((sheet.match(/class="chk-cut"/g) || []).length, 2);
  assert.ok(sheet.includes('CUT'));
  assert.ok(sheet.includes('0104'));
});

test('payee book upserts by name, keeps addresses, caps the list and filters the register', () => {
  assert.deepEqual(normalizePayee({ payee: 'Acme Supply Co.', payeeAddress: '  1200 Main St  ' }), { name: 'Acme Supply Co.', address: '1200 Main St' });
  let book = upsertPayee([], { name: 'Acme Supply Co.', address: '1200 Main St, Austin, TX' });
  book = upsertPayee(book, { name: 'City Power', address: 'PO Box 7' });
  assert.deepEqual(book.map((p) => p.name), ['City Power', 'Acme Supply Co.']);
  book = upsertPayee(book, { name: 'acme supply co.' });
  assert.equal(book.length, 2);
  assert.equal(book[0].address, '1200 Main St, Austin, TX', 'address kept when blank');
  assert.equal(findPayee(book, 'CITY POWER').address, 'PO Box 7');
  assert.equal(findPayee(book, 'Nobody'), null);
  assert.equal(upsertPayee(book, { name: '  ' }).length, 2);
  assert.equal(removePayee(book, 'City Power').some((p) => /city/i.test(p.name)), false);
  const fromLog = payeesFromLog([{ payee: 'Old Vendor', payeeAddress: '1 Old Rd' }, { payee: 'Acme Supply Co.', payeeAddress: '' }]);
  assert.deepEqual(fromLog.map((p) => p.name), ['Acme Supply Co.', 'Old Vendor']);
  for (let i = 0; i < MAX_PAYEES + 5; i++) book = upsertPayee(book, { name: 'Payee ' + i });
  assert.equal(book.length, MAX_PAYEES);
  const rows = [validateCheck(FULL).check, validateCheck({ ...FULL, checkNumber: '0200', payee: 'City Power', memo: 'Power bill', amount: '88.10' }).check];
  assert.equal(filterCheckLog(rows, '').length, 2);
  assert.equal(filterCheckLog(rows, 'city power').length, 1);
  assert.equal(filterCheckLog(rows, '0200')[0].payee, 'City Power');
  assert.equal(filterCheckLog(rows, '1234.56').length, 1);
  assert.equal(filterCheckLog(rows, 'invoice 1042').length, 1);
  assert.equal(filterCheckLog(rows, 'zzz').length, 0);
});


test('void+reissue keeps the voided row as audit trail and appends replacement #+1 dated today', () => {
  const first = validateCheck(FULL).check;
  const second = validateCheck({ ...FULL, checkNumber: '0200', payee: 'City Power', amount: '88.10' }).check;
  const original = [first, second];
  const r = voidAndReissueLog(original, 0, '2026-12-29');
  assert.equal(r.ok, true);
  assert.equal(original.length, 2, 'input log untouched');
  assert.equal(r.log.length, 3);
  assert.equal(r.log[0].void, true);
  assert.equal(r.log[0].checkNumber, '0101');
  assert.equal(r.log[0].voidedAt, '2026-12-29');
  assert.equal(r.log[0].reissuedAs, '0102');
  assert.equal(r.log[0].amountCents, first.amountCents, 'voided row keeps original details');
  assert.equal(r.replacement.checkNumber, '0102');
  assert.equal(r.replacement.date, '2026-12-29');
  assert.equal(r.replacement.dateDisplay, '12/29/2026');
  assert.equal(r.replacement.void, false);
  assert.equal(r.replacement.reissuedFrom, '0101');
  assert.equal(r.replacement.payee, first.payee);
  assert.ok(r.replacement.micr.includes('0102'), 'MICR uses the new check number');
  assert.equal(r.log[2].checkNumber, '0102');
  assert.equal(voidAndReissueLog(r.log, 0, '2026-12-29').ok, false, 'already void');
  assert.equal(voidAndReissueLog(original, 9, '2026-12-29').ok, false, 'bad index');
  assert.equal(bumpCheckNumber('0099'), '0100');
  assert.equal(bumpCheckNumber('999'), '1000');
  assert.equal(bumpCheckNumber('A1'), 'A1');
  const sum = checkLogSummary(r.log);
  assert.equal(sum.count, 3);
  assert.equal(sum.active, 2);
  assert.equal(sum.voided, 1);
  assert.equal(sum.voidCents, first.amountCents);
  assert.equal(sum.activeCents, second.amountCents + first.amountCents);
  assert.equal(sum.activeTotal, '1,322.66');
  assert.equal(sum.voidTotal, '1,234.56');
});

test('saved accounts encrypt with a passphrase (AES-GCM) and reject wrong or tampered data', async () => {
  const accounts = [
    normalizeAccountProfile({ name: 'Business', bankName: 'Chase Bank', routing: '021000021', account: '123456789', signature: 'Acme LLC', nextCheckNumber: '1002' }),
  ];
  assert.equal(MIN_PASSPHRASE >= 4, true);
  const weak = await encryptProfiles(accounts, 'abc');
  assert.equal(weak.ok, false);
  assert.match(weak.error, /passphrase/i);
  const enc = await encryptProfiles(accounts, 'correct horse', '2026-12-29T00:00:00.000Z');
  assert.equal(enc.ok, true, enc.error);
  const blob = JSON.parse(enc.blob);
  assert.equal(blob.schema, PROFILES_ENC_SCHEMA);
  assert.equal(blob.kdf, 'PBKDF2-SHA256');
  assert.ok(blob.iterations >= 100000);
  for (const secret of ['021000021', '123456789', 'Business', 'Acme LLC']) {
    assert.equal(enc.blob.includes(secret), false, 'plaintext leaked: ' + secret);
  }
  const dec = await decryptProfiles(enc.blob, 'correct horse');
  assert.equal(dec.ok, true, dec.error);
  assert.deepEqual(dec.profiles, accounts);
  const wrong = await decryptProfiles(enc.blob, 'wrong pass');
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /passphrase|damaged/i);
  assert.deepEqual(wrong.profiles, []);
  const empty = await decryptProfiles(enc.blob, '');
  assert.equal(empty.ok, false);
  assert.match(empty.error, /passphrase/i);
  const tampered = (() => {
    const b = JSON.parse(enc.blob);
    const ch = b.ciphertext[0] === 'A' ? 'B' : 'A';
    b.ciphertext = ch + b.ciphertext.slice(1);
    return JSON.stringify(b);
  })();
  const bad = await decryptProfiles(tampered, 'correct horse');
  assert.equal(bad.ok, false);
  for (const junk of ['', '{}', 'not json', JSON.stringify({ schema: 'other', ciphertext: 'x' })]) {
    const res = await decryptProfiles(junk, 'correct horse');
    assert.equal(res.ok, false);
    assert.ok(res.error);
  }
  const emptyList = await encryptProfiles([], 'correct horse');
  assert.equal(emptyList.ok, true);
  assert.deepEqual((await decryptProfiles(emptyList.blob, 'correct horse')).profiles, []);
});

test('accounting exports: QIF ledger and mapped CSV skip voided checks and quote real data', () => {
  const posted = validateCheck(FULL).check;
  const comma = validateCheck({ ...FULL, checkNumber: '0102', payee: 'Smith, Jones & Co.', memo: 'Line 1' + String.fromCharCode(10) + 'Line 2', amount: '88.10' }).check;
  const voided = Object.assign({}, validateCheck({ ...FULL, checkNumber: '0103' }).check, { void: true });
  const rows = [posted, voided, comma];
  const qif = checksToQif(rows);
  assert.ok(qif.startsWith('!Type:Bank' + String.fromCharCode(10)));
  assert.ok(qif.endsWith(String.fromCharCode(10)));
  assert.equal((qif.match(/^\^/gm) || []).length, 2, 'voided check skipped');
  assert.ok(qif.includes('D12/28/2026'));
  assert.ok(qif.includes('T-1234.56'));
  assert.ok(qif.includes('N0101'));
  assert.ok(qif.includes('P' + posted.payee));
  assert.ok(qif.includes('MInvoice 1042'));
  assert.ok(qif.includes('C*'));
  assert.ok(qif.includes('PSmith, Jones & Co.'));
  assert.ok(!qif.includes(String.fromCharCode(10) + 'Line 2'), 'memo flattened to one line');
  assert.ok(!qif.includes('0103'));
  const withVoid = checksToQif(rows, { includeVoid: true });
  assert.equal((withVoid.match(/^\^/gm) || []).length, 3);
  assert.ok(withVoid.includes('Cx'));
  const csv = checksToLedgerCsv(rows);
  const lines = csv.trim().split(String.fromCharCode(10));
  assert.equal(lines[0], 'date,payee,check_number,memo,payment_account,amount,status');
  assert.equal(lines.length, 3);
  assert.ok(csv.endsWith(String.fromCharCode(10)));
  assert.ok(lines[1].includes('12/28/2026,Acme Supply Co.,0101,Invoice 1042,Chase Bank x6789,-1234.56,Posted'));
  assert.ok(lines[2].includes('"Smith, Jones & Co."'));
  assert.ok(lines[2].includes('Line 1 Line 2'));
  assert.ok(!csv.includes('0103'));
  assert.ok(checksToLedgerCsv(rows, { includeVoid: true }).includes('0103'));
});
