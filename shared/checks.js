// US bank check builder: ABA routing validation, amount-in-words, MICR line, printable HTML and CSV.
// Zero dependencies, pure functions so the console (browser) and tests share one source of truth.

export const ROUTING_WEIGHTS = [3, 7, 1, 3, 7, 1, 3, 7, 1];

export const FED_DISTRICTS = {
  1: 'Boston', 2: 'New York', 3: 'Philadelphia', 4: 'Cleveland', 5: 'Richmond', 6: 'Atlanta',
  7: 'Chicago', 8: 'St. Louis', 9: 'Minneapolis', 10: 'Kansas City', 11: 'Dallas', 12: 'San Francisco',
};

// Well-known routing numbers, checked by the ABA 3-7-1 checksum (see test/checks.test.js).
export const BANK_ROUTING = [
  { routing: '021000021', bank: 'Chase Bank', city: 'New York, NY' },
  { routing: '026009593', bank: 'Bank of America', city: 'New York, NY' },
  { routing: '121000248', bank: 'Wells Fargo', city: 'San Francisco, CA' },
  { routing: '021000089', bank: 'Citibank', city: 'New York, NY' },
  { routing: '091000022', bank: 'U.S. Bank', city: 'Minneapolis, MN' },
  { routing: '043000096', bank: 'PNC Bank', city: 'Pittsburgh, PA' },
  { routing: '051405515', bank: 'Capital One', city: 'Richmond, VA' },
  { routing: '031101169', bank: 'TD Bank', city: 'Mount Laurel, NJ' },
  { routing: '121202211', bank: 'Charles Schwab Bank', city: 'Westlake, TX' },
];

const ONES = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const SCALES = ['', 'thousand', 'million', 'billion'];
export const MAX_CENTS = 999999999999; // $9,999,999,999.99

// Offline license key: SWCK-<8 payload><4 checksum>, alphabet without look-alike I/O/0/1.
export const LICENSE_PREFIX = 'SWCK';
export const LICENSE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const LICENSE_PAYLOAD_LEN = 8;
const LICENSE_CHECK_LEN = 4;

function licenseChecksum(payload) {
  let h = 0x811c9dc5;
  for (let i = 0; i < payload.length; i++) {
    h ^= payload.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  let out = '';
  for (let i = 0; i < LICENSE_CHECK_LEN; i++) {
    out += LICENSE_ALPHABET[h & 31];
    h = Math.imul((h >>> 5) ^ 0x9e3779b9, 0x01000193) >>> 0;
  }
  return out;
}

export function formatLicenseKey(body) {
  return LICENSE_PREFIX + '-' + body.slice(0, 4) + '-' + body.slice(4, 8) + '-' + body.slice(8, 12);
}

export function normalizeLicenseKey(value) {
  let s = String(value == null ? '' : value).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.startsWith(LICENSE_PREFIX)) s = s.slice(LICENSE_PREFIX.length);
  return s;
}

export function validateLicenseKey(value) {
  const compact = String(value == null ? '' : value).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (compact.startsWith(LICENSE2_PREFIX) && compact.length !== LICENSE_PREFIX.length + LICENSE_PAYLOAD_LEN + LICENSE_CHECK_LEN) {
    const signed = compact.slice(LICENSE2_PREFIX.length);
    if (signed.length !== LIC2_BODY_LEN) return { ok: false, key: '', payload: '', kind: '', error: 'Signed key must be SWCK2 plus 72 characters' };
    for (const ch of signed) {
      if (!LICENSE_ALPHABET.includes(ch)) return { ok: false, key: '', payload: '', kind: '', error: 'License key has an invalid character (no I, O, 0 or 1)' };
    }
    const v = lic2VerifyBody(signed);
    if (!v) return { ok: false, key: '', payload: '', kind: '', error: 'Signed license key is not valid' };
    return { ok: true, key: formatSignedLicenseKey(signed), payload: lic2Encode(v.payload), kind: 'signed', error: '' };
  }
  const body = normalizeLicenseKey(value);
  if (!body) return { ok: false, key: '', payload: '', kind: '', error: 'License key is required' };
  if (body.length !== LICENSE_PAYLOAD_LEN + LICENSE_CHECK_LEN) return { ok: false, key: '', payload: '', kind: '', error: 'License key must be SWCK plus 12 characters' };
  for (const ch of body) {
    if (!LICENSE_ALPHABET.includes(ch)) return { ok: false, key: '', payload: '', kind: '', error: 'License key has an invalid character (no I, O, 0 or 1)' };
  }
  const payload = body.slice(0, LICENSE_PAYLOAD_LEN);
  const check = body.slice(LICENSE_PAYLOAD_LEN);
  if (licenseChecksum(payload) !== check) return { ok: false, key: '', payload: '', kind: '', error: 'License key checksum is wrong' };
  return { ok: true, key: formatLicenseKey(body), payload, kind: 'legacy', error: '' };
}

export function makeLicenseKey(seed) {
  const raw = String(seed == null ? '' : seed).toUpperCase().replace(/[^A-Z0-9]/g, '');
  let payload = '';
  for (const ch of raw) {
    const i = LICENSE_ALPHABET.indexOf(ch);
    payload += i >= 0 ? ch : LICENSE_ALPHABET[ch.charCodeAt(0) % LICENSE_ALPHABET.length];
    if (payload.length === LICENSE_PAYLOAD_LEN) break;
  }
  while (payload.length < LICENSE_PAYLOAD_LEN) payload += LICENSE_ALPHABET[payload.length % LICENSE_ALPHABET.length];
  return formatLicenseKey(payload + licenseChecksum(payload));
}



// --- SHA-512 + Ed25519 (pure JS, BigInt) for offline signed license keys (SWCK2) ---
export const LICENSE2_PREFIX = 'SWCK2';
const LIC2_PAYLOAD_CHARS = 8;
const LIC2_PAYLOAD_BYTES = 5;
const LIC2_PREFIX_BYTES = 8;
const LIC2_TOTAL_BYTES = 45;
const LIC2_BODY_LEN = 72;
// Public half of the signing seed (scripts/make-license.js); the private seed never ships.
export const LICENSE2_PUBLIC_KEY = Uint8Array.from([136, 132, 51, 164, 45, 228, 204, 135, 166, 72, 173, 87, 254, 92, 200, 117, 202, 69, 167, 46, 124, 192, 129, 108, 126, 161, 176, 205, 31, 211, 96, 248]);

let SHA512_TABLES = null;
function sha512Primes() {
  const out = [];
  for (let n = 2; out.length < 80; n++) {
    let prime = true;
    for (let d = 2; d * d <= n; d++) if (n % d === 0) { prime = false; break; }
    if (prime) out.push(n);
  }
  return out;
}
function bigIntRoot(n, k) {
  let lo = 0n, hi = 1n;
  const kk = BigInt(k);
  while (hi ** kk <= n) hi <<= 1n;
  while (lo + 1n < hi) {
    const mid = (lo + hi) >> 1n;
    if (mid ** kk <= n) lo = mid; else hi = mid;
  }
  return lo;
}
function sha512Init() {
  if (SHA512_TABLES) return;
  const primes = sha512Primes();
  const M64 = (1n << 64n) - 1n;
  // K[i] = frac(cbrt(prime_i)) * 2^64, H[i] = frac(sqrt(prime_i)) * 2^64, derived instead of typed.
  SHA512_TABLES = {
    k: primes.map((p) => bigIntRoot(BigInt(p) << 192n, 3) & M64),
    h: primes.slice(0, 8).map((p) => bigIntRoot(BigInt(p) << 128n, 2) & M64),
  };
}
export function sha512(bytes) {
  sha512Init();
  const M64 = (1n << 64n) - 1n;
  const rotr = (x, n) => ((x >> n) | (x << (64n - n))) & M64;
  const data = Array.from(bytes || []);
  const bitLen = BigInt(data.length) * 8n;
  data.push(0x80);
  while (data.length % 128 !== 112) data.push(0);
  for (let i = 15; i >= 0; i--) data.push(Number((bitLen >> BigInt(i * 8)) & 0xffn));
  const H = SHA512_TABLES.h.slice();
  const W = new Array(80);
  for (let off = 0; off < data.length; off += 128) {
    for (let i = 0; i < 16; i++) {
      let v = 0n;
      for (let j = 0; j < 8; j++) v = (v << 8n) | BigInt(data[off + i * 8 + j]);
      W[i] = v;
    }
    for (let i = 16; i < 80; i++) {
      const s0 = rotr(W[i - 15], 1n) ^ rotr(W[i - 15], 8n) ^ (W[i - 15] >> 7n);
      const s1 = rotr(W[i - 2], 19n) ^ rotr(W[i - 2], 61n) ^ (W[i - 2] >> 6n);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) & M64;
    }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let i = 0; i < 80; i++) {
      const S1 = rotr(e, 14n) ^ rotr(e, 18n) ^ rotr(e, 41n);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA512_TABLES.k[i] + W[i]) & M64;
      const S0 = rotr(a, 28n) ^ rotr(a, 34n) ^ rotr(a, 39n);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) & M64;
      h = g; g = f; f = e; e = (d + t1) & M64;
      d = c; c = b; b = a; a = (t1 + t2) & M64;
    }
    H[0] = (H[0] + a) & M64; H[1] = (H[1] + b) & M64; H[2] = (H[2] + c) & M64; H[3] = (H[3] + d) & M64;
    H[4] = (H[4] + e) & M64; H[5] = (H[5] + f) & M64; H[6] = (H[6] + g) & M64; H[7] = (H[7] + h) & M64;
  }
  const out = new Uint8Array(64);
  for (let i = 0; i < 8; i++) {
    for (let j = 0; j < 8; j++) out[i * 8 + j] = Number((H[i] >> BigInt((7 - j) * 8)) & 0xffn);
  }
  return out;
}

const ED_P = (1n << 255n) - 19n;
const ED_L = (1n << 252n) + 27742317777372353535851937790883648493n;
function edMod(a) { const r = a % ED_P; return r >= 0n ? r : r + ED_P; }
function edPow(a, e) {
  let r = 1n, base = edMod(a);
  while (e > 0n) {
    if (e & 1n) r = (r * base) % ED_P;
    base = (base * base) % ED_P;
    e >>= 1n;
  }
  return r;
}
const ED_D = edMod(-121665n * edPow(121666n, ED_P - 2n));
const ED_SQRT_M1 = edPow(2n, (ED_P - 1n) / 4n);
const ED_IDENTITY = [0n, 1n, 1n, 0n];
function edAdd(p, q) {
  const X1 = p[0], Y1 = p[1], Z1 = p[2], T1 = p[3];
  const X2 = q[0], Y2 = q[1], Z2 = q[2], T2 = q[3];
  const A = edMod((Y1 - X1) * (Y2 - X2));
  const B = edMod((Y1 + X1) * (Y2 + X2));
  const C = edMod(2n * ED_D * T1 * T2);
  const D = edMod(2n * Z1 * Z2);
  const E = edMod(B - A), F = edMod(D - C), G = edMod(D + C), H = edMod(B + A);
  return [edMod(E * F), edMod(G * H), edMod(F * G), edMod(E * H)];
}
function edMul(p, s) {
  let r = ED_IDENTITY, q = p, n = s;
  while (n > 0n) {
    if (n & 1n) r = edAdd(r, q);
    q = edAdd(q, q);
    n >>= 1n;
  }
  return r;
}
function edCompress(p) {
  const zi = edPow(p[2], ED_P - 2n);
  const x = edMod(p[0] * zi), y = edMod(p[1] * zi);
  const out = new Uint8Array(32);
  let v = y;
  for (let i = 0; i < 32; i++) { out[i] = Number(v & 255n); v >>= 8n; }
  if (x & 1n) out[31] |= 0x80;
  return out;
}
function edDecompress(bytes) {
  if (!bytes || bytes.length !== 32) return null;
  const sign = (bytes[31] & 0x80) !== 0;
  const yb = Array.from(bytes);
  yb[31] &= 0x7f;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(yb[i]);
  if (y >= ED_P) return null;
  const y2 = edMod(y * y);
  const u = edMod(y2 - 1n), v = edMod(ED_D * y2 + 1n);
  const x2 = edMod(u * edPow(v, ED_P - 2n));
  let x = edPow(x2, (ED_P + 3n) / 8n);
  if (edMod(x * x - x2) !== 0n) x = edMod(x * ED_SQRT_M1);
  if (edMod(x * x - x2) !== 0n) return null;
  if (x === 0n && sign) return null;
  if ((x & 1n) !== (sign ? 1n : 0n)) x = edMod(-x);
  return [x, y, 1n, edMod(x * y)];
}
const ED_BASE_BYTES = new Uint8Array(32);
ED_BASE_BYTES[0] = 0x58;
for (let i = 1; i < 32; i++) ED_BASE_BYTES[i] = 0x66;
const ED_BASE = edDecompress(ED_BASE_BYTES);
function bytesConcat() {
  let len = 0;
  for (let i = 0; i < arguments.length; i++) len += arguments[i].length;
  const out = new Uint8Array(len);
  let at = 0;
  for (let i = 0; i < arguments.length; i++) { out.set(arguments[i], at); at += arguments[i].length; }
  return out;
}
function bytesToBigLE(bytes) {
  let v = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(bytes[i]);
  return v;
}
function bigToBytesLE(v, len) {
  const out = new Uint8Array(len);
  let n = v;
  for (let i = 0; i < len; i++) { out[i] = Number(n & 255n); n >>= 8n; }
  return out;
}
export function ed25519Verify(message, signature, publicKey) {
  if (!signature || signature.length !== 64 || !publicKey || publicKey.length !== 32) return false;
  const A = edDecompress(publicKey);
  if (!A) return false;
  const s = bytesToBigLE(signature.slice(32, 64));
  if (s >= ED_L) return false;
  const k = bytesToBigLE(sha512(bytesConcat(signature.slice(0, 32), publicKey, message))) % ED_L;
  const R = edAdd(edMul(ED_BASE, s), edMul(A, k === 0n ? 0n : ED_L - k));
  const Rc = edCompress(R);
  for (let i = 0; i < 32; i++) if (Rc[i] !== signature[i]) return false;
  return true;
}

function lic2Encode(bytes) {
  let bits = 0, val = 0, out = '';
  for (let i = 0; i < bytes.length; i++) {
    val = (val << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) { out += LICENSE_ALPHABET[(val >>> (bits - 5)) & 31]; bits -= 5; }
    val &= (1 << bits) - 1;
  }
  if (bits > 0) out += LICENSE_ALPHABET[(val << (5 - bits)) & 31];
  return out;
}
function lic2Decode(str, len) {
  const out = new Uint8Array(len);
  let bits = 0, val = 0, at = 0;
  for (let i = 0; i < str.length; i++) {
    const idx = LICENSE_ALPHABET.indexOf(str[i]);
    if (idx < 0) return null;
    val = (val << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      if (at < len) out[at++] = (val >> bits) & 255;
      val &= (1 << bits) - 1;
    }
  }
  if (bits >= 5 || at !== len) return null;
  return out;
}
export function formatSignedLicenseKey(body) {
  return LICENSE2_PREFIX + '-' + String(body).match(/.{1,4}/g).join('-');
}
function lic2SeedPayload(seed) {
  const raw = String(seed == null ? '' : seed).toUpperCase().replace(/[^A-Z0-9]/g, '');
  let payload = '';
  for (const ch of raw) {
    const i = LICENSE_ALPHABET.indexOf(ch);
    payload += i >= 0 ? ch : LICENSE_ALPHABET[ch.charCodeAt(0) % LICENSE_ALPHABET.length];
    if (payload.length === LIC2_PAYLOAD_CHARS) break;
  }
  while (payload.length < LIC2_PAYLOAD_CHARS) payload += LICENSE_ALPHABET[payload.length % LICENSE_ALPHABET.length];
  return payload;
}
function lic2VerifyBody(body) {
  const raw = lic2Decode(body, LIC2_TOTAL_BYTES);
  if (!raw) return null;
  const payload = raw.slice(0, LIC2_PAYLOAD_BYTES);
  const prefix = raw.slice(LIC2_PAYLOAD_BYTES, LIC2_PAYLOAD_BYTES + LIC2_PREFIX_BYTES);
  const s = bytesToBigLE(raw.slice(LIC2_PAYLOAD_BYTES + LIC2_PREFIX_BYTES, LIC2_TOTAL_BYTES));
  if (s >= ED_L) return null;
  const A = edDecompress(LICENSE2_PUBLIC_KEY);
  if (!A) return null;
  const k = bytesToBigLE(sha512(bytesConcat(prefix, LICENSE2_PUBLIC_KEY, payload))) % ED_L;
  const Rc = edCompress(edAdd(edMul(ED_BASE, s), edMul(A, k === 0n ? 0n : ED_L - k)));
  for (let i = 0; i < LIC2_PREFIX_BYTES; i++) if (Rc[i] !== prefix[i]) return null;
  return { payload };
}
// Offline signer for scripts/make-license.js: secretHex is a 32-byte seed, never bundled.
export function signCheckLicense(seed, secretHex) {
  const clean = String(secretHex == null ? '' : secretHex).replace(/[^0-9a-fA-F]/g, '');
  if (clean.length !== 64) throw new Error('Secret seed must be 32 bytes of hex');
  const secret = new Uint8Array(32);
  for (let i = 0; i < 32; i++) secret[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  const h = sha512(secret);
  const aBytes = h.slice(0, 32);
  aBytes[0] &= 248; aBytes[31] &= 127; aBytes[31] |= 64;
  const a = bytesToBigLE(aBytes);
  const A = edCompress(edMul(ED_BASE, a));
  const payload = lic2Decode(lic2SeedPayload(seed), LIC2_PAYLOAD_BYTES);
  const ascii = new Uint8Array([83, 87, 67, 75, 50]); // "SWCK2"
  const nonce = bytesToBigLE(sha512(bytesConcat(ascii, aBytes, payload))) % ED_L;
  const prefix = edCompress(edMul(ED_BASE, nonce)).slice(0, LIC2_PREFIX_BYTES);
  const k = bytesToBigLE(sha512(bytesConcat(prefix, A, payload))) % ED_L;
  const s = (nonce + k * a) % ED_L;
  const body = lic2Encode(bytesConcat(payload, prefix, bigToBytesLE(s, 32)));
  return { key: formatSignedLicenseKey(body), payload: lic2Encode(payload), publicKey: Array.from(A) };
}

// Uploaded signature or drawn pad: raster data URL only, sane size.
export const MAX_SIGNATURE_CHARS = 800000;
export function isSignatureImage(value) {
  return typeof value === 'string'
    && value.length <= MAX_SIGNATURE_CHARS
    && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value);
}

export function digitsOnly(value) {
  return String(value == null ? '' : value).replace(/\D+/g, '');
}

function cleanText(value, max) {
  const s = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  return max ? s.slice(0, max) : s;
}

export function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function bankForRouting(routing) {
  const r = digitsOnly(routing);
  return BANK_ROUTING.find((b) => b.routing === r) || null;
}

export function routingDistrict(routing) {
  const r = digitsOnly(routing);
  if (r.length !== 9) return null;
  const prefix = Number(r.slice(0, 2));
  if (prefix === 80) return { code: '80', name: 'Traveler’s checks' };
  let n = 0;
  if (prefix >= 1 && prefix <= 12) n = prefix;
  else if (prefix >= 21 && prefix <= 32) n = prefix - 20;
  else if (prefix >= 61 && prefix <= 72) n = prefix - 60;
  if (!n || !FED_DISTRICTS[n]) return null;
  return { code: String(prefix).padStart(2, '0'), name: 'Federal Reserve Bank of ' + FED_DISTRICTS[n] + ' (district ' + n + ')' };
}

export function validateRouting(value) {
  const routing = digitsOnly(value);
  if (!routing) return { ok: false, routing, error: 'Routing number is required' };
  if (routing.length !== 9) return { ok: false, routing, error: 'Routing number must be 9 digits' };
  if (routing === '000000000') return { ok: false, routing, error: 'Routing number cannot be all zeros' };
  const district = routingDistrict(routing);
  if (!district) return { ok: false, routing, error: 'Invalid routing prefix (must be 01–12, 21–32, 61–72 or 80)' };
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += Number(routing[i]) * ROUTING_WEIGHTS[i];
  if (sum % 10 !== 0) return { ok: false, routing, error: 'Routing number fails the ABA checksum' };
  const preset = bankForRouting(routing);
  return { ok: true, routing, district, bank: preset ? preset.bank : '', error: '' };
}

export function validateAccount(value) {
  const account = digitsOnly(value);
  if (!account) return { ok: false, account, error: 'Account number is required' };
  if (account.length < 4 || account.length > 17) return { ok: false, account, error: 'Account number must be 4–17 digits' };
  return { ok: true, account, error: '' };
}

export function validateCheckNumber(value) {
  const checkNumber = digitsOnly(value);
  if (!checkNumber) return { ok: false, checkNumber, error: 'Check number is required' };
  if (checkNumber.length > 10) return { ok: false, checkNumber, error: 'Check number must be 1–10 digits' };
  return { ok: true, checkNumber, error: '' };
}

export function parseAmountCents(value) {
  let raw = value;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return { ok: false, cents: 0, error: 'Amount must be a number' };
    raw = raw.toFixed(2);
  }
  const s = String(raw == null ? '' : raw).trim().replace(/^\$/, '').replace(/,/g, '');
  if (!s) return { ok: false, cents: 0, error: 'Amount is required' };
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return { ok: false, cents: 0, error: 'Amount must be dollars with at most 2 decimals' };
  const parts = s.split('.');
  const cents = Number(parts[0]) * 100 + Number(((parts[1] || '') + '00').slice(0, 2));
  if (!Number.isSafeInteger(cents)) return { ok: false, cents: 0, error: 'Amount is too large' };
  if (cents <= 0) return { ok: false, cents: 0, error: 'Amount must be greater than $0.00' };
  if (cents > MAX_CENTS) return { ok: false, cents: 0, error: 'Amount exceeds $9,999,999,999.99' };
  return { ok: true, cents, error: '' };
}

export function centsToNumeric(cents) {
  const n = Math.max(0, Math.floor(Number(cents) || 0));
  const dollars = String(Math.floor(n / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return dollars + '.' + String(n % 100).padStart(2, '0');
}

function wordsBelowThousand(n) {
  const parts = [];
  if (n >= 100) { parts.push(ONES[Math.floor(n / 100)] + ' hundred'); n %= 100; }
  if (n >= 20) {
    const tens = TENS[Math.floor(n / 10)];
    const ones = n % 10;
    parts.push(ones ? tens + '-' + ONES[ones] : tens);
  } else if (n > 0) {
    parts.push(ONES[n]);
  }
  return parts.join(' ');
}

export function amountInWords(cents) {
  const n = Math.max(0, Math.min(Math.floor(Number(cents) || 0), MAX_CENTS));
  const dollars = Math.floor(n / 100);
  const rem = n % 100;
  let whole = 'Zero';
  if (dollars > 0) {
    const chunks = [];
    let rest = dollars;
    let scale = 0;
    while (rest > 0) {
      const chunk = rest % 1000;
      if (chunk) chunks.unshift(wordsBelowThousand(chunk) + (SCALES[scale] ? ' ' + SCALES[scale] : ''));
      rest = Math.floor(rest / 1000);
      scale++;
    }
    const text = chunks.join(' ');
    whole = text.charAt(0).toUpperCase() + text.slice(1);
  }
  return whole + ' and ' + String(rem).padStart(2, '0') + '/100';
}

// Words printed on the check line: cents-zero amounts end in 'Dollars Only'.
export function amountWordsFull(cents) {
  const n = Math.max(0, Math.min(Math.floor(Number(cents) || 0), MAX_CENTS));
  return amountInWords(n) + (n % 100 === 0 ? ' Dollars Only' : ' Dollars');
}

export function isValidIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function formatCheckDate(iso) {
  if (!isValidIsoDate(iso)) return String(iso || '');
  const [y, m, d] = iso.split('-');
  return m + '/' + d + '/' + y;
}

// Fractional routing form: PP-YYYY/XXXX (prefix, ABA institution id, Fed routing symbol).
export function fractionalRouting(routing, prefix) {
  const r = digitsOnly(routing);
  if (r.length !== 9) return { ok: false, text: '', error: 'Fraction needs a 9-digit routing number' };
  let pp = digitsOnly(prefix).slice(0, 2).replace(/^0+(?=\d)/, '');
  if (!pp) pp = r.slice(0, 2).replace(/^0+(?=\d)/, '');
  const inst = r.slice(4, 8).replace(/^0+(?=\d)/, '');
  const sym = r.slice(0, 4).replace(/^0+(?=\d)/, '');
  return { ok: true, text: pp + '-' + inst + '/' + sym, prefix: pp, error: '' };
}

// Stale-date guard: a check dated more than six months before today.
export const STALE_MONTHS = 6;
export function isStaleDate(iso, todayIso) {
  if (!isValidIsoDate(iso)) return false;
  const ref = isValidIsoDate(todayIso) ? todayIso : new Date().toISOString().slice(0, 10);
  const [y, m, d] = iso.split('-').map(Number);
  let cy = y, cm = m + STALE_MONTHS;
  while (cm > 12) { cm -= 12; cy++; }
  const last = new Date(Date.UTC(cy, cm, 0)).getUTCDate();
  const cutoff = cy + '-' + String(cm).padStart(2, '0') + '-' + String(Math.min(d, last)).padStart(2, '0');
  return ref > cutoff;
}

// One-click duplicate of a logged check: same details, next check number, today's date, VOID cleared.
export function duplicateCheckPayload(source, todayIso) {
  const c = source && source.check ? source.check : (source || {});
  const num = digitsOnly(c.checkNumber);
  const next = /^\d+$/.test(num) ? String(Number(num) + 1).padStart(num.length, '0') : num;
  return {
    bankName: c.bankName || '', bankAddress: c.bankAddress || '',
    routing: c.routingNumber || c.routing || '', account: c.accountNumber || c.account || '',
    checkNumber: next, date: isValidIsoDate(todayIso) ? todayIso : new Date().toISOString().slice(0, 10),
    amount: c.amountNumeric || c.amount || '', payee: c.payee || '', payeeAddress: c.payeeAddress || '',
    memo: c.memo || '', signature: c.signature || '', mobileDeposit: Boolean(c.mobileDeposit),
    void: false, nonNegotiable: Boolean(c.nonNegotiable), microprint: c.microprint !== false,
    jointSignature: Boolean(c.jointSignature), cosigner: c.cosigner || '',
    voucher: Boolean(c.voucher), fractionalPrefix: c.fractionalPrefix || '',
  };
}

// Payee book: recurring payees with their address, most recently used first.
export const MAX_PAYEES = 50;
export function normalizePayee(entry) {
  const src = entry || {};
  const rawName = src.name != null ? src.name : src.payee;
  const rawAddr = src.address != null ? src.address : src.payeeAddress;
  return { name: cleanText(rawName, 100), address: cleanText(rawAddr, 160) };
}
export function upsertPayee(list, entry) {
  const p = normalizePayee(entry);
  const base = (list || []).map(normalizePayee).filter((x) => x.name);
  if (!p.name) return base;
  const key = p.name.toLowerCase();
  const prev = base.find((x) => x.name.toLowerCase() === key);
  if (prev && !p.address && prev.address) p.address = prev.address;
  const rest = base.filter((x) => x.name.toLowerCase() !== key);
  return [p].concat(rest).slice(0, MAX_PAYEES);
}
export function removePayee(list, name) {
  const key = cleanText(name, 100).toLowerCase();
  return (list || []).map(normalizePayee).filter((x) => x.name && x.name.toLowerCase() !== key);
}
export function findPayee(list, name) {
  const key = cleanText(name, 100).toLowerCase();
  if (!key) return null;
  return (list || []).map(normalizePayee).find((x) => x.name.toLowerCase() === key) || null;
}
export function payeesFromLog(rows) {
  let out = [];
  for (const row of rows || []) {
    const c = row && row.check ? row.check : row;
    if (c && c.payee) out = upsertPayee(out, { name: c.payee, address: c.payeeAddress || '' });
  }
  return out;
}

// Check register search: matches check number, date, payee, amount, memo and bank name.
export function filterCheckLog(rows, query) {
  const list = (rows || []).map((row) => (row && row.check ? row.check : (row || {})));
  const q = String(query == null ? '' : query).trim().toLowerCase();
  if (!q) return list;
  return list.filter((c) => {
    const amount = String(c.amountNumeric == null ? '' : c.amountNumeric);
    const hay = [c.checkNumber, c.dateDisplay, c.date, c.payee, amount, amount.replace(/,/g, ''), c.memo, c.bankName]
      .map((v) => String(v == null ? '' : v).toLowerCase()).join('\n');
    return hay.indexOf(q) !== -1;
  });
}

export function micrLine(check) {
  const c = check || {};
  const routing = digitsOnly(c.routingNumber != null ? c.routingNumber : c.routing);
  const account = digitsOnly(c.accountNumber != null ? c.accountNumber : c.account);
  const number = digitsOnly(c.checkNumber);
  if (routing.length !== 9 || !account || !number) return '';
  return '⑈' + number + '⑈ ⑆' + routing + '⑆ ' + account + ' ⑉';
}

// MICR E-13B (ISO 1004): 0-9 and the transit/amount/on-us/dash symbols as vector outlines, so the
// bottom line looks like real bank encoding on screen, in PNG/SVG exports and in the PDF with no font.
export const MICR_ADVANCE = 1536; // 1/8 in character pitch at 12,288 units/in
export const MICR_CAP_HEIGHT = 1438; // 0.117 in cap height
export const MICR_GLYPHS = {
  '0': 'M209 319v799q0 84 43 160q43 74 116.5 117t159.5 43h480q86 0 159 -43q74 -43 117 -117q43 -76 43 -160v-799q0 -86 -43 -159.5t-117 -116.5q-73 -43 -159 -43h-480q-86 0 -159.5 43t-116.5 116.5t-43 159.5zM369 1118v-799q0 -65 47 -112t112 -47h480q65 0 112 47 t47 112v799q0 66 -47 113q-45 47 -112 47h-480q-65 0 -112 -47t-47 -113z',
  '1': 'M768 1438h160q35 0 57 -23q23 -22 23 -57v-639q0 -33 22 -55q25 -25 57 -25h160q33 0 58 -23q22 -22 22 -57v-479q0 -27 -22 -53q-25 -27 -58 -27h-479q-33 0 -55 27q-25 26 -25 53v479q0 35 25 57q22 23 55 23q35 0 57 25q23 22 23 55v399q0 35 -23 58q-22 22 -57 22 q-33 0 -55 25q-25 22 -25 55v80q0 35 25 57q22 23 55 23z',
  '2': 'M768 1438h479q33 0 58 -23q22 -22 22 -57v-639q0 -33 -22 -55q-25 -25 -58 -25h-319q-31 0 -56 -23q-24 -22 -24 -57v-319q0 -31 24 -56q25 -24 56 -24h319q33 0 58 -23q22 -22 22 -57q0 -33 -22 -55q-25 -25 -58 -25h-479q-33 0 -55 25q-25 22 -25 55v639q0 35 25 57 q22 23 55 23h319q33 0 58 22q22 25 22 58v319q0 37 -22 57q-25 23 -58 23h-319q-33 0 -55 25q-25 22 -25 55q0 35 25 57q22 23 55 23z',
  '3': 'M1247 0h-639q-33 0 -55 25q-25 22 -25 55q0 35 25 57q22 23 55 23h320q35 0 57 24q23 25 23 56v319q0 35 -23 57q-22 23 -57 23h-320q-33 0 -55 25q-25 22 -25 55q0 35 25 57q22 23 55 23h320q35 0 57 24q23 25 23 56v319q0 35 -23 57q-22 23 -57 23h-320q-33 0 -55 25 q-25 22 -25 55q0 35 25 57q22 23 55 23h479q33 0 58 -23q22 -20 22 -57v-559q0 -31 25 -56q22 -24 55 -24t58 -23q22 -22 22 -57v-559q0 -33 -22 -55q-25 -25 -58 -25z',
  '4': 'M1247 0h-160q-32 0 -57 25q-22 22 -22 55v160q0 32 -23 57q-20 22 -57 22h-479q-33 0 -58 23q-22 25 -22 57v959q0 35 22 57q25 23 58 23h159q33 0 58 -23q22 -22 22 -57v-799q0 -33 25 -55q22 -25 55 -25h160q35 0 57 25q23 22 23 55q0 35 22 57q25 23 57 23h160 q33 0 58 -23q22 -22 22 -57v-479q0 -33 -22 -55q-25 -25 -58 -25z',
  '5': 'M1247 0h-639q-33 0 -55 25q-25 22 -25 55q0 35 25 57q22 23 55 23h479q33 0 58 22q22 25 22 58v319q0 37 -22 57q-25 23 -58 23h-479q-33 0 -55 25q-25 22 -25 55v639q0 35 25 57q22 23 55 23h639q33 0 58 -23q22 -22 22 -57q0 -33 -22 -55q-25 -25 -58 -25h-479 q-33 0 -55 -23q-25 -22 -25 -57v-319q0 -31 25 -56q22 -24 55 -24h479q33 0 58 -23q22 -22 22 -57v-639q0 -33 -22 -55q-25 -25 -58 -25z',
  '6': 'M768 1278h-160q-33 0 -55 -23q-25 -22 -25 -57v-479q0 -33 25 -55q22 -25 55 -25h639q33 0 58 -23q22 -22 22 -57v-479q0 -33 -22 -55q-25 -25 -58 -25h-798q-33 0 -58 25q-22 22 -22 55v1278q0 35 22 57q25 23 58 23h479q35 0 57 -23q23 -22 23 -57v-240q0 -33 -23 -55 q-22 -25 -57 -25q-31 0 -56 25q-24 22 -24 55v80q0 35 -23 57q-22 23 -57 23zM608 160h479q33 0 58 22q22 25 22 58v159q0 35 -22 58q-25 22 -58 22h-479q-33 0 -55 -22q-25 -25 -25 -58v-159q0 -31 25 -56q22 -24 55 -24z',
  '7': 'M608 1438h639q33 0 58 -23q22 -22 22 -57v-504q0 -27 -16 -47q-17 -23 -45 -31l-197 -84q-29 -8 -45 -28.5t-16 -49.5v-534q0 -33 -23 -55q-22 -25 -57 -25q-31 0 -56 25q-24 22 -24 55v639q0 26 16 49q17 20 45 29l197 84q29 8 45 28q16 21 16 49v240q0 37 -22 57 q-25 23 -58 23h-319q-33 0 -55 -23q-25 -22 -25 -57v-160q0 -32 -22 -57q-25 -23 -58 -23t-55 23q-25 25 -25 57v320q0 35 25 57q22 23 55 23z',
  '8': 'M449 1438h638q33 0 58 -23q22 -20 22 -57v-559q0 -31 25 -56q22 -24 55 -24t58 -23q22 -22 22 -57v-559q0 -33 -22 -55q-25 -25 -58 -25h-958q-33 0 -56 25q-24 22 -24 55v559q0 35 24 57q23 23 56 23q35 0 57 24q23 25 23 56v559q0 35 22 57q25 23 58 23zM528 1198v-319 q0 -31 25 -56q22 -24 55 -24h320q35 0 57 24q23 25 23 56v319q0 35 -23 57q-22 23 -57 23h-320q-33 0 -55 -23q-25 -22 -25 -57zM528 559v-319q0 -31 25 -56q22 -24 55 -24h320q35 0 57 24q23 25 23 56v319q0 35 -23 57q-22 23 -57 23h-320q-33 0 -55 -23q-25 -22 -25 -57z',
  '9': 'M1087 1278h-479q-33 0 -55 -23q-25 -22 -25 -57v-319q0 -31 25 -56q22 -24 55 -24h479q33 0 58 22q22 25 22 58v319q0 37 -22 57q-25 23 -58 23zM449 1438h798q33 0 58 -23q22 -22 22 -57v-1278q0 -33 -22 -55q-25 -25 -58 -25h-160q-32 0 -57 25q-22 22 -22 55v479 q0 35 -23 57q-22 23 -57 23h-479q-33 0 -58 25q-22 22 -22 55v639q0 35 22 57q25 23 58 23z',
  '⑆': 'M928 1438h319q33 0 58 -23q22 -22 22 -57v-320q0 -32 -22 -57q-25 -23 -58 -23h-319q-31 0 -56 23q-24 25 -24 57v320q0 35 24 57q25 23 56 23zM289 1198h160q32 0 57 -22q22 -23 22 -58v-799q0 -34 -22 -57q-25 -22 -57 -22h-160q-33 0 -56 22q-24 25 -24 57v799 q0 35 23.5 57.5t56.5 22.5zM928 479h319q33 0 58 -22q22 -25 22 -58v-319q0 -33 -22 -55q-25 -25 -58 -25h-319q-31 0 -56 25q-24 22 -24 55v319q0 33 24 58q25 22 56 22z',
  '⑇': 'M1087 1438h160q33 0 58 -23q22 -22 22 -57v-479q0 -31 -22 -56q-25 -24 -58 -24h-160q-32 0 -57 24q-22 25 -22 56v479q0 35 22 57q25 23 57 23zM289 639h160q32 0 57 -23q22 -20 22 -57v-479q0 -35 -22 -57q-25 -23 -57 -23h-160q-33 0 -56 25q-24 22 -24 55v479 q0 35 24 57q23 23 56 23zM848 1038v-479q0 -33 -23 -55q-22 -25 -57 -25q-33 0 -55 25q-25 22 -25 55v479q0 33 25 58q22 22 55 22q35 0 57 -22q23 -25 23 -58z',
  '⑈': 'M688 1118v-799q0 -32 -22 -57q-25 -22 -58 -22t-55 22q-25 25 -25 57v799q0 35 25 58q22 22 55 22t58 -22q22 -23 22 -58zM369 1118v-799q0 -32 -23 -57q-22 -22 -57 -22q-33 0 -56 22q-24 25 -24 57v799q0 35 23.5 57.5t56.5 22.5q35 0 57 -22q23 -23 23 -58zM928 1358 h319q33 0 58 -23q22 -22 22 -57v-479q0 -31 -22 -56q-25 -24 -58 -24h-319q-31 0 -56 24q-24 25 -24 56v479q0 35 24 57q25 23 56 23z',
  '⑉': 'M289 1038h160q34 0 56.5 -22.5t22.5 -57.5v-479q0 -35 -22 -57q-25 -23 -57 -23h-160q-33 0 -56 25q-24 22 -24 55v479q0 33 22 58q25 22 58 22zM1327 958v-479q0 -33 -22 -55q-25 -25 -58 -25t-55 25q-25 22 -25 55v479q0 33 23 58q22 22 57 22t58 -22q22 -25 22 -58z M768 1038h160q37 0 57 -22q23 -25 23 -58v-479q0 -33 -23 -55q-22 -25 -57 -25h-160q-33 0 -55 25q-25 22 -25 55v479q0 33 23 58q22 22 57 22z',
  ' ': '',
};
export const MICR_CELL_PX = 18.75; // 1/8 in at 150 px per inch (1200 px = 8 in check)
export const MICR_CAP_PX = Math.round(MICR_CAP_HEIGHT / MICR_ADVANCE * MICR_CELL_PX * 100) / 100;

const MICR_TOKEN = /[a-zA-Z]|-?\d*\.?\d+(?:e[-+]\d+)?/g;
const MICR_SEGMENT_CACHE = new Map();

// Parse one glyph path (M/L/H/V/Q/T/Z) into absolute M/L/C/Z segments, quadratics as cubics.
function parseMicrPath(d) {
  const segs = [];
  const tokens = String(d || '').match(MICR_TOKEN) || [];
  let i = 0, cmd = '', cx = 0, cy = 0, sx = 0, sy = 0, qx = NaN, qy = NaN;
  const read = () => Number(tokens[i++]);
  while (i < tokens.length) {
    if (/[a-zA-Z]/.test(tokens[i])) cmd = tokens[i++];
    else if (cmd === 'M') cmd = 'L';
    else if (cmd === 'm') cmd = 'l';
    const up = cmd.toUpperCase(), rel = cmd !== up;
    const dx = rel ? cx : 0, dy = rel ? cy : 0;
    if (up === 'Z') { segs.push(['Z']); cx = sx; cy = sy; qx = NaN; continue; }
    if (up === 'M') {
      const x = read() + dx, y = read() + dy;
      segs.push(['M', x, y]); cx = sx = x; cy = sy = y; qx = NaN;
    } else if (up === 'L') {
      const x = read() + dx, y = read() + dy;
      segs.push(['L', x, y]); cx = x; cy = y; qx = NaN;
    } else if (up === 'H') {
      cx = read() + dx; segs.push(['L', cx, cy]); qx = NaN;
    } else if (up === 'V') {
      cy = read() + dy; segs.push(['L', cx, cy]); qx = NaN;
    } else if (up === 'Q' || up === 'T') {
      let x1, y1;
      if (up === 'Q') { x1 = read() + dx; y1 = read() + dy; }
      else if (Number.isNaN(qx)) { x1 = cx; y1 = cy; }
      else { x1 = 2 * cx - qx; y1 = 2 * cy - qy; }
      const x = read() + dx, y = read() + dy;
      segs.push(['C',
        cx + (x1 - cx) * 2 / 3, cy + (y1 - cy) * 2 / 3,
        x + (x1 - x) * 2 / 3, y + (y1 - y) * 2 / 3, x, y]);
      qx = x1; qy = y1; cx = x; cy = y;
    } else {
      i++;
    }
  }
  return segs;
}

function micrGlyphSegments(d) {
  let s = MICR_SEGMENT_CACHE.get(d);
  if (!s) { s = parseMicrPath(d); MICR_SEGMENT_CACHE.set(d, s); }
  return s;
}

// Place a MICR line in check pixels: fixed 1/8 in cells, glyph grid y-up, check y-down.
// Unknown characters still advance one cell so the fixed pitch grid never collapses.
export function micrOutline(text, opts) {
  const o = opts || {};
  const cell = Number(o.cellPx) > 0 ? Number(o.cellPx) : MICR_CELL_PX;
  const scale = cell / MICR_ADVANCE;
  const chars = Array.from(String(text == null ? '' : text));
  const width = chars.length * cell;
  const centerX = o.centerX != null ? Number(o.centerX) : 600;
  const x0 = o.anchor === 'middle' ? centerX - width / 2 : (Number(o.x) || 0);
  const baseline = o.baseline != null ? Number(o.baseline) : 0;
  const segments = [];
  chars.forEach((ch, col) => {
    const d = MICR_GLYPHS[ch];
    if (!d) return;
    const ox = x0 + col * cell;
    for (const seg of micrGlyphSegments(d)) {
      if (seg[0] === 'Z') { segments.push(['Z']); continue; }
      if (seg[0] === 'C') {
        segments.push(['C',
          ox + seg[1] * scale, baseline - seg[2] * scale,
          ox + seg[3] * scale, baseline - seg[4] * scale,
          ox + seg[5] * scale, baseline - seg[6] * scale]);
      } else {
        segments.push([seg[0], ox + seg[1] * scale, baseline - seg[2] * scale]);
      }
    }
  });
  return { x: x0, width, cellPx: cell, baseline, segments };
}

function micrRound(n) {
  return String(Math.round(n * 10) / 10);
}

export function micrSvgPath(outline) {
  const out = [];
  for (const seg of (outline && outline.segments) || []) {
    if (seg[0] === 'Z') out.push('Z');
    else out.push(seg[0] + seg.slice(1).map(micrRound).join(' '));
  }
  return out.join(' ');
}

// Vector MICR line for the check SVG (and therefore PNG): one filled path, readable line in <title>.
export function renderMicrSvg(text, opts) {
  const o = opts || {};
  const outline = micrOutline(text, o);
  if (!outline.segments.length) return '';
  const label = escapeHtml(String(text == null ? '' : text));
  return '<g class="ck-micr-glyphs" fill="' + (o.color || '#111111') + '" aria-label="MICR ' + label + '">'
    + '<title>' + label + '</title><path d="' + micrSvgPath(outline) + '"/></g>';
}

// Inline SVG of the MICR line for the HTML fragment version of the check.
export function renderMicrHtml(text) {
  const baseline = Math.round(MICR_CAP_PX * 10) / 10;
  const outline = micrOutline(text, { x: 0, baseline });
  if (!outline.segments.length) return '';
  const h = Math.ceil(MICR_CAP_PX) + 1;
  return '<svg class="ck-micr-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + Math.round(outline.width * 10) / 10 + ' ' + h + '" height="' + h + '" role="img" aria-label="MICR line">'
    + '<title>' + escapeHtml(String(text == null ? '' : text)) + '</title>'
    + '<path fill="currentColor" d="' + micrSvgPath(outline) + '"/></svg>';
}

function micrPdfPath(outline, X, Y, f) {
  const out = [];
  for (const seg of outline.segments) {
    if (seg[0] === 'Z') { out.push('h'); continue; }
    if (seg[0] === 'C') {
      out.push(f(X(seg[1])) + ' ' + f(Y(seg[2])) + ' ' + f(X(seg[3])) + ' ' + f(Y(seg[4])) + ' ' + f(X(seg[5])) + ' ' + f(Y(seg[6])) + ' c');
    } else {
      out.push(f(X(seg[1])) + ' ' + f(Y(seg[2])) + (seg[0] === 'M' ? ' m' : ' l'));
    }
  }
  return out.join(' ');
}

// Print calibration: X/Y paper offset in inches, applied at print time only.
export const CALIBRATION_LIMIT = 1;
export const GRID_SVG_ATTRS = 'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 400" width="800" height="400" role="img" aria-label="Print calibration grid"';

export function normalizeCalibration(value) {
  const v = value || {};
  const clamp = (n) => {
    const x = Number(n);
    if (!Number.isFinite(x)) return 0;
    return Math.round(Math.max(-CALIBRATION_LIMIT, Math.min(CALIBRATION_LIMIT, x)) * 100) / 100;
  };
  return { x: clamp(v.x), y: clamp(v.y) };
}

export function calibrationTransform(value) {
  const c = normalizeCalibration(value);
  const sign = (n) => (n > 0 ? '+' : '') + n.toFixed(2);
  return {
    x: c.x,
    y: c.y,
    css: 'translate(' + c.x.toFixed(2) + 'in, ' + c.y.toFixed(2) + 'in)',
    label: 'X ' + sign(c.x) + ' in · Y ' + sign(c.y) + ' in',
  };
}

export function renderCalibrationGridSvg(value) {
  const c = normalizeCalibration(value);
  const out = [];
  out.push('<svg ' + GRID_SVG_ATTRS + '>');
  out.push('<rect x="0" y="0" width="800" height="400" fill="#ffffff"/>');
  for (let i = 1; i < 8; i++) out.push('<line x1="' + (i * 100) + '" y1="0" x2="' + (i * 100) + '" y2="400" stroke="#9fb8cf" stroke-width="0.7"/>');
  for (let j = 1; j < 4; j++) out.push('<line x1="0" y1="' + (j * 100) + '" x2="800" y2="' + (j * 100) + '" stroke="#9fb8cf" stroke-width="0.7"/>');
  for (let t = 25; t < 800; t += 25) out.push('<line x1="' + t + '" y1="0" x2="' + t + '" y2="' + (t % 100 ? 10 : 18) + '" stroke="#111" stroke-width="1"/>');
  for (let t = 25; t < 400; t += 25) out.push('<line x1="0" y1="' + t + '" x2="' + (t % 100 ? 10 : 18) + '" y2="' + t + '" stroke="#111" stroke-width="1"/>');
  out.push('<rect x="0" y="0" width="800" height="366" fill="none" stroke="#c0392b" stroke-width="1.5" stroke-dasharray="6 4"/>');
  const cx = 400 + c.x * 100;
  const cy = 183 + c.y * 100;
  out.push('<g stroke="#c0392b" stroke-width="2"><line x1="' + (cx - 28) + '" y1="' + cy + '" x2="' + (cx + 28) + '" y2="' + cy + '"/><line x1="' + cx + '" y1="' + (cy - 28) + '" x2="' + cx + '" y2="' + (cy + 28) + '"/></g>');
  out.push('<circle cx="' + cx + '" cy="' + cy + '" r="11" fill="none" stroke="#c0392b" stroke-width="2"/>');
  out.push('<text x="14" y="30" font-family="Arial, Helvetica, sans-serif" font-size="13" font-weight="700" fill="#111">8 × 3.66 in check area · 1 in grid · 1/4 in ticks</text>');
  out.push('<text x="14" y="50" font-family="\'Courier New\', monospace" font-size="12" fill="#444">Offset ' + escapeHtml(calibrationTransform(c).label) + ' (100 px = 1 in)</text>');
  out.push('</svg>');
  return out.join('\n');
}

// Saved accounts: named collection of check presets (bank, routing, account, design, signature, next check no.).
export const MAX_SAVED_ACCOUNTS = 20;

export function accountProfileId(name) {
  return cleanText(name, 40).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'account';
}

export function normalizeAccountProfile(input) {
  const src = input || {};
  const name = cleanText(src.name, 40);
  return {
    id: accountProfileId(src.id || name),
    name,
    bankName: cleanText(src.bankName, 60),
    bankAddress: cleanText(src.bankAddress, 80),
    routing: digitsOnly(src.routing != null ? src.routing : src.routingNumber).slice(0, 9),
    account: digitsOnly(src.account != null ? src.account : src.accountNumber).slice(0, 17),
    design: CHECK_DESIGNS[src.design] ? src.design : DEFAULT_DESIGN,
    background: cleanText(src.background, 60) || DEFAULT_BACKGROUND,
    backgroundOpacity: normalizeBackgroundOpacity(src.backgroundOpacity),
    signature: cleanText(src.signature, 80),
    signatureImage: isSignatureImage(src.signatureImage) ? src.signatureImage : '',
    mobileDeposit: src.mobileDeposit === true || src.mobileDeposit === 'true' || src.mobileDeposit === 1 || src.mobileDeposit === '1' || src.mobileDeposit === 'on',
    nextCheckNumber: digitsOnly(src.nextCheckNumber).slice(0, 10),
  };
}

export function upsertAccountProfile(list, profile) {
  const cur = Array.isArray(list) ? list.slice() : [];
  const p = normalizeAccountProfile(profile);
  const at = cur.findIndex((x) => x && x.id === p.id);
  if (at >= 0) { cur[at] = p; return cur; }
  if (cur.length >= MAX_SAVED_ACCOUNTS) return cur;
  cur.push(p);
  return cur;
}

export function removeAccountProfile(list, id) {
  return (Array.isArray(list) ? list : []).filter((x) => x && x.id !== id);
}

export const PROFILES_BACKUP_SCHEMA = 'swiftrmm.checks.profiles.v1';

export function exportProfilesJson(list, now) {
  const profiles = (Array.isArray(list) ? list : []).map(normalizeAccountProfile).filter((p) => p.name);
  return JSON.stringify({
    schema: PROFILES_BACKUP_SCHEMA,
    exportedAt: now ? String(now) : new Date().toISOString(),
    profiles,
  }, null, 2) + '\n';
}

export function importProfilesJson(text, existing) {
  const base = Array.isArray(existing) ? existing.slice() : [];
  let data;
  try { data = JSON.parse(String(text == null ? '' : text)); }
  catch { return { ok: false, error: 'Backup is not valid JSON', profiles: base, added: 0, updated: 0, skipped: 0 }; }
  const rows = Array.isArray(data) ? data : (data && Array.isArray(data.profiles) ? data.profiles : null);
  if (!rows) return { ok: false, error: 'Backup has no profiles list', profiles: base, added: 0, updated: 0, skipped: 0 };
  let profiles = base, added = 0, updated = 0, skipped = 0;
  for (const row of rows) {
    const p = normalizeAccountProfile(row);
    if (!p.name) { skipped++; continue; }
    const had = profiles.some((x) => x && x.id === p.id);
    const before = profiles.length;
    const next = upsertAccountProfile(profiles, p);
    if (had) { profiles = next; updated++; }
    else if (next.length > before) { profiles = next; added++; }
    else skipped++;
  }
  return { ok: true, error: '', profiles, added, updated, skipped };
}

// Encrypted saved accounts: AES-256-GCM under a PBKDF2-SHA256 passphrase (WebCrypto, no deps).
export const PROFILES_ENC_SCHEMA = 'swiftrmm.checks.profiles.enc.v1';
export const PROFILE_KDF_ITERATIONS = 100000;
export const MIN_PASSPHRASE = 4;

function bytesToB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function b64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function profileCrypto() {
  const c = globalThis.crypto;
  return c && c.subtle ? c : null;
}

function deriveProfileKey(c, passphrase, salt, iterations, usage) {
  const base = c.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return base.then((key) => c.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key,
    { name: 'AES-GCM', length: 256 }, false, [usage]
  ));
}

export function encryptProfiles(list, passphrase, now) {
  const pass = String(passphrase == null ? '' : passphrase);
  if (pass.length < MIN_PASSPHRASE) return Promise.resolve({ ok: false, error: 'Passphrase must be at least ' + MIN_PASSPHRASE + ' characters', blob: '' });
  const c = profileCrypto();
  if (!c) return Promise.resolve({ ok: false, error: 'Encryption is not available here (secure context required)', blob: '' });
  const payload = exportProfilesJson(list, now);
  return (async () => {
    try {
      const salt = c.getRandomValues(new Uint8Array(16));
      const iv = c.getRandomValues(new Uint8Array(12));
      const aes = await deriveProfileKey(c, pass, salt, PROFILE_KDF_ITERATIONS, 'encrypt');
      const ct = new Uint8Array(await c.subtle.encrypt({ name: 'AES-GCM', iv }, aes, new TextEncoder().encode(payload)));
      const blob = JSON.stringify({
        schema: PROFILES_ENC_SCHEMA, kdf: 'PBKDF2-SHA256', iterations: PROFILE_KDF_ITERATIONS,
        salt: bytesToB64(salt), iv: bytesToB64(iv), ciphertext: bytesToB64(ct),
      });
      return { ok: true, error: '', blob };
    } catch {
      return { ok: false, error: 'Could not encrypt saved accounts', blob: '' };
    }
  })();
}

export function decryptProfiles(blob, passphrase) {
  const pass = String(passphrase == null ? '' : passphrase);
  const c = profileCrypto();
  let data;
  try { data = typeof blob === 'string' ? JSON.parse(blob) : blob; } catch { data = null; }
  if (!data || typeof data !== 'object' || data.schema !== PROFILES_ENC_SCHEMA || typeof data.ciphertext !== 'string') {
    return Promise.resolve({ ok: false, error: 'No encrypted accounts found', profiles: [] });
  }
  if (!pass) return Promise.resolve({ ok: false, error: 'Enter the passphrase', profiles: [] });
  if (!c) return Promise.resolve({ ok: false, error: 'Encryption is not available here (secure context required)', profiles: [] });
  const iterations = Math.min(1000000, Math.max(1000, Math.floor(Number(data.iterations) || PROFILE_KDF_ITERATIONS)));
  let salt, iv, ct;
  try {
    salt = b64ToBytes(String(data.salt || ''));
    iv = b64ToBytes(String(data.iv || ''));
    ct = b64ToBytes(data.ciphertext);
  } catch {
    return Promise.resolve({ ok: false, error: 'Encrypted accounts are damaged', profiles: [] });
  }
  if (salt.length < 8 || iv.length !== 12) return Promise.resolve({ ok: false, error: 'Encrypted accounts are damaged', profiles: [] });
  return (async () => {
    try {
      const aes = await deriveProfileKey(c, pass, salt, iterations, 'decrypt');
      const plain = await c.subtle.decrypt({ name: 'AES-GCM', iv }, aes, ct);
      const text = new TextDecoder().decode(plain);
      const res = importProfilesJson(text, []);
      if (!res.ok) return { ok: false, error: 'Encrypted accounts are damaged', profiles: [] };
      return { ok: true, error: '', profiles: res.profiles };
    } catch {
      return { ok: false, error: 'Wrong passphrase or damaged file', profiles: [] };
    }
  })();
}

// Void + reissue: keeps the voided row as the audit trail and appends replacement #+1 dated today.
export function bumpCheckNumber(value) {
  const s = String(value == null ? '' : value).trim();
  if (!/^[0-9]+$/.test(s)) return s;
  const next = String(Number(s) + 1);
  return next.length < s.length ? next.padStart(s.length, '0') : next;
}

function rowCheck(row) { return row && row.check ? row.check : (row || {}); }

function rowCents(c) {
  if (c.amountCents !== undefined && c.amountCents !== null && c.amountCents !== '' && Number.isFinite(Number(c.amountCents))) {
    return Math.max(0, Math.round(Number(c.amountCents)));
  }
  const p = parseAmountCents(c.amountNumeric != null ? c.amountNumeric : (c.amount != null ? c.amount : 0));
  return p.ok ? p.cents : 0;
}

export function voidAndReissueLog(rows, index, todayIso) {
  const cur = Array.isArray(rows) ? rows.slice() : [];
  const at = Number.isInteger(index) ? index : -1;
  if (at < 0 || at >= cur.length) return { ok: false, error: 'Check not found', log: cur, voided: null, replacement: null };
  const src = Object.assign({}, cur[at] || {});
  if (src.void) return { ok: false, error: 'Check #' + (src.checkNumber || '?') + ' is already void', log: cur, voided: null, replacement: null };
  const today = isValidIsoDate(String(todayIso || '')) ? String(todayIso) : new Date().toISOString().slice(0, 10);
  const nextNumber = bumpCheckNumber(src.checkNumber);
  const voided = Object.assign({}, src, { void: true, voidedAt: today, reissuedAs: nextNumber });
  const candidate = Object.assign({}, src, { checkNumber: nextNumber, date: today, void: false, reissuedFrom: src.checkNumber });
  delete candidate.voidedAt;
  delete candidate.reissuedAs;
  const res = validateCheck(Object.assign({}, candidate, { today }));
  const replacement = res.ok ? Object.assign({}, res.check, { reissuedFrom: src.checkNumber }) : candidate;
  replacement.dateDisplay = formatCheckDate(today);
  if (res.ok) replacement.micr = micrLine(replacement);
  const next = cur.slice();
  next[at] = voided;
  next.push(replacement);
  return { ok: true, error: '', log: next, voided, replacement };
}

export function checkLogSummary(rows) {
  let count = 0, voided = 0, activeCents = 0, voidCents = 0;
  for (const row of rows || []) {
    const c = rowCheck(row);
    const cents = rowCents(c);
    count++;
    if (c.void) { voided++; voidCents += cents; } else activeCents += cents;
  }
  return {
    count, active: count - voided, voided, activeCents, voidCents,
    activeTotal: centsToNumeric(activeCents), voidTotal: centsToNumeric(voidCents),
  };
}

const MICROPRINT_UNIT = 'SWIFT·RMM·VALID·DOCUMENT·HOLD·TO·LIGHT·';
function microprintBand() {
  return MICROPRINT_UNIT.repeat(8).slice(0, 230);
}

function checkWordsFull(c) {
  if (c && c.amountWordsFull) return c.amountWordsFull;
  const words = c && c.amountWords ? String(c.amountWords) : '';
  if (!words) return '—';
  return words + (/ and 00\/100$/.test(words) ? ' Dollars Only' : ' Dollars');
}

function withMarks(c) {
  const o = c || {};
  return Object.assign({}, o, {
    void: boolFlag(o.void, false),
    nonNegotiable: boolFlag(o.nonNegotiable, false),
    microprint: boolFlag(o.microprint, true),
    jointSignature: boolFlag(o.jointSignature, false),
    cosigner: cleanText(o.cosigner, 80),
  });
}

function boolFlag(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  const s = String(value).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'on' || s === 'yes') return true;
  if (s === 'false' || s === '0' || s === 'off' || s === 'no') return false;
  return fallback;
}

export function validateCheck(input) {
  const src = input || {};
  const errors = [];
  const warnings = [];
  const err = (field, message) => errors.push({ field, message });

  const routing = validateRouting(src.routing != null ? src.routing : src.routingNumber);
  if (!routing.ok) err('routing', routing.error);
  const account = validateAccount(src.account != null ? src.account : src.accountNumber);
  if (!account.ok) err('account', account.error);
  const checkNumber = validateCheckNumber(src.checkNumber);
  if (!checkNumber.ok) err('checkNumber', checkNumber.error);
  const amount = parseAmountCents(src.amount != null ? src.amount : centsToNumeric(src.amountCents || 0));
  if (!amount.ok) err('amount', amount.error);

  const payee = cleanText(src.payee, 100);
  if (!payee) err('payee', 'Payee is required');
  const signature = cleanText(src.signature, 80);
  if (!signature) err('signature', 'Signature name is required');
  const date = cleanText(src.date, 10);
  if (!isValidIsoDate(date)) err('date', 'Date must be a valid YYYY-MM-DD');
  else if (isStaleDate(date, src.today)) warnings.push({ field: 'date', message: 'Check is dated more than ' + STALE_MONTHS + ' months ago' });
  const memo = cleanText(src.memo, 80);
  const preset = routing.ok ? bankForRouting(routing.routing) : null;
  const bankName = cleanText(src.bankName, 60) || (preset ? preset.bank : (routing.ok ? routing.bank : '') || 'YOUR BANK');
  const bankAddress = cleanText(src.bankAddress, 80);
  const mobileDeposit = boolFlag(src.mobileDeposit, false);
  const voidMark = boolFlag(src.void !== undefined ? src.void : src.voided, false);
  const nonNegotiable = boolFlag(src.nonNegotiable, false);
  const microprint = boolFlag(src.microprint, true);
  const jointSignature = boolFlag(src.jointSignature, false);
  const cosigner = cleanText(src.cosigner, 80);
  if (jointSignature && !cosigner) err('jointSignature', 'Second signer name is required for a joint signature');
  const payeeAddress = cleanText(src.payeeAddress, 160);
  const voucher = boolFlag(src.voucher, false);
  const fer = routing.ok ? fractionalRouting(routing.routing, src.fractionalPrefix) : { ok: false, text: '' };

  const check = {
    checkNumber: checkNumber.ok ? checkNumber.checkNumber : cleanText(src.checkNumber, 10),
    date,
    dateDisplay: isValidIsoDate(date) ? formatCheckDate(date) : date,
    payee,
    amountCents: amount.ok ? amount.cents : 0,
    amountNumeric: amount.ok ? centsToNumeric(amount.cents) : '',
    amountWords: amount.ok ? amountInWords(amount.cents) : '',
    amountWordsFull: amount.ok ? amountWordsFull(amount.cents) : '',
    memo,
    bankName: bankName || 'YOUR BANK',
    bankAddress,
    signature,
    routingNumber: routing.ok ? routing.routing : digitsOnly(src.routing != null ? src.routing : src.routingNumber).slice(0, 9),
    accountNumber: account.ok ? account.account : digitsOnly(src.account != null ? src.account : src.accountNumber).slice(0, 17),
    district: routing.ok ? routing.district : null,
    mobileDeposit,
    endorsement: mobileDeposit ? 'For mobile deposit only at ' + bankName : '',
    void: voidMark,
    nonNegotiable,
    microprint,
    jointSignature,
    cosigner: jointSignature ? cosigner : '',
    fractional: fer.ok ? fer.text : '',
    fractionalPrefix: digitsOnly(src.fractionalPrefix).slice(0, 2),
    payeeAddress,
    voucher,
    micr: '',
  };
  if (routing.ok && account.ok && checkNumber.ok) check.micr = micrLine(check);
  return { ok: errors.length === 0, errors, warnings, check };
}

export function renderCheckHtml(input) {
  const result = input && input.check && Array.isArray(input.errors) ? input : validateCheck(input);
  const c = withMarks(result.check);
  const esc = escapeHtml;
  return [
    '<div class="ck-top">',
    '  <div class="ck-bank"><b>' + esc(c.bankName) + '</b>' + (c.bankAddress ? '<span>' + esc(c.bankAddress) + '</span>' : '') + '</div>',
    '  <div class="ck-num"><span>Check No.</span><b>' + esc(c.checkNumber || '—') + '</b></div>',
    '</div>',
    '<div class="ck-row ck-date"><span>DATE</span><b>' + esc(c.dateDisplay || 'MM/DD/YYYY') + '</b></div>',
    '<div class="ck-payee"><span>PAY TO THE ORDER OF</span><b>' + esc(c.payee || '—') + '</b><em class="ck-box">$ ' + esc(c.amountNumeric || '0.00') + '</em></div>',
    '<div class="ck-words"><span>AMOUNT IN WORDS</span><b>' + esc(checkWordsFull(c)) + '</b></div>',
    '<div class="ck-row ck-memo"><span>MEMO</span><b>' + esc(c.memo || '') + '</b></div>',
    '<div class="ck-sign"><span>' + esc(c.signature || 'AUTHORIZED SIGNATURE') + '</span></div>',
    c.jointSignature && c.cosigner ? '<div class="ck-sign ck-sign-2"><span>' + esc(c.cosigner) + '</span></div>' : '',
    c.nonNegotiable ? '<div class="ck-stamp">NON-NEGOTIABLE</div>' : '',
    c.void ? '<div class="ck-void">VOID</div>' : '',
    c.microprint ? '<div class="ck-micro">HOLD TO LIGHT · WATERMARK AND MICROPRINT · VOID IF ALTERED</div>' : '',
    c.endorsement ? '<div class="ck-endorse">' + esc(c.endorsement) + '</div>' : '',
    c.voucher ? '<div class="ck-stub"><span>REMITTANCE STUB</span><b>' + esc(c.payee) + '</b>' + (c.payeeAddress ? '<em>' + esc(c.payeeAddress) + '</em>' : '') + '<i>$ ' + esc(c.amountNumeric) + ' · #' + esc(c.checkNumber) + ' · ' + esc(c.dateDisplay || '') + '</i></div>' : '',
    c.micr ? '<div class="ck-micr">' + renderMicrHtml(c.micr) + '</div>' : '<div class="ck-micr mono">MICR pending: valid routing, account and check number</div>',
  ].join('\n');
}

function csvCell(value) {
  const s = String(value == null ? '' : value);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

export function checksToCsv(rows) {
  const header = ['check_number', 'date', 'payee', 'amount', 'routing_number', 'account_number', 'bank_name', 'memo', 'mobile_deposit', 'void', 'non_negotiable', 'cosigner'];
  const lines = [header.join(',')];
  for (const row of rows || []) {
    const c = row && row.check ? row.check : (row || {});
    const amount = c.amountNumeric || centsToNumeric(c.amountCents || 0);
    lines.push([
      c.checkNumber, c.dateDisplay || c.date, c.payee, amount,
      c.routingNumber, c.accountNumber, c.bankName, c.memo, c.mobileDeposit ? 'yes' : 'no',
      c.void ? 'yes' : 'no', c.nonNegotiable ? 'yes' : 'no', c.cosigner || '',
    ].map(csvCell).join(','));
  }
  return lines.join('\n') + '\n';
}

function singleLine(value) {
  return String(value == null ? '' : value).replace(/[\r\n]+/g, ' ').trim();
}

function qifDate(c) {
  const d = String(c.dateDisplay || c.date || '');
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(d)) return d;
  if (isValidIsoDate(c.date)) return formatCheckDate(c.date);
  return d;
}

// Accounting export: QIF for Quicken and a mapped bank CSV for QuickBooks/Wave.
export function checksToQif(rows, options) {
  const opts = options || {};
  const includeVoid = opts.includeVoid === true;
  const out = ['!Type:Bank'];
  for (const row of rows || []) {
    const c = rowCheck(row);
    if (c.void && !includeVoid) continue;
    const cents = rowCents(c);
    out.push('D' + qifDate(c));
    out.push('T-' + centsToNumeric(cents).replace(/,/g, ''));
    if (c.checkNumber) out.push('N' + singleLine(c.checkNumber));
    if (c.payee) out.push('P' + singleLine(c.payee));
    if (c.memo) out.push('M' + singleLine(c.memo));
    out.push('C' + (c.void ? 'x' : '*'));
    out.push('^');
  }
  return out.join(String.fromCharCode(10)) + String.fromCharCode(10);
}

export function checksToLedgerCsv(rows, options) {
  const opts = options || {};
  const includeVoid = opts.includeVoid === true;
  const header = ['date', 'payee', 'check_number', 'memo', 'payment_account', 'amount', 'status'];
  const lines = [header.join(',')];
  for (const row of rows || []) {
    const c = rowCheck(row);
    if (c.void && !includeVoid) continue;
    const cents = rowCents(c);
    const acctLast4 = String(c.accountNumber || '').slice(-4);
    const account = (c.bankName || 'Checking') + (acctLast4 ? ' x' + acctLast4 : '');
    lines.push([
      qifDate(c), c.payee || '', c.checkNumber || '', c.memo || '', account,
      '-' + centsToNumeric(cents).replace(/,/g, ''), c.void ? 'Void' : 'Posted',
    ].map(csvCell).join(','));
  }
  return lines.join(String.fromCharCode(10)) + String.fromCharCode(10);
}


// Vector PDF: one dependency-free page (8 x 3.66 in check, taller with the voucher stub).
function jpegImage(value) {
  const s = String(value == null ? '' : value);
  const m = /^data:image\/jpeg;base64,(.*)$/.exec(s);
  const b64 = m ? m[1] : s;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length < 16) return null;
  let bytes;
  try { bytes = atob(b64); } catch { return null; }
  let i = 2, w = 0, h = 0;
  while (i + 9 < bytes.length && bytes.charCodeAt(i) === 0xff) {
    const marker = bytes.charCodeAt(i + 1);
    const len = (bytes.charCodeAt(i + 2) << 8) | bytes.charCodeAt(i + 3);
    if (marker >= 0xc0 && marker <= 0xc3) {
      h = (bytes.charCodeAt(i + 5) << 8) | bytes.charCodeAt(i + 6);
      w = (bytes.charCodeAt(i + 7) << 8) | bytes.charCodeAt(i + 8);
      break;
    }
    i += 2 + len;
  }
  if (!w || !h) return null;
  return { bytes, w, h };
}

export function renderCheckPdf(input, options) {
  const opts = options || {};
  const result = input && input.check && Array.isArray(input.errors) ? input : validateCheck(input);
  return buildCheckPdf([withMarks(result.check)], opts);
}

export function renderBatchPdf(inputs, options) {
  const opts = Object.assign({}, options || {}, { batch: true });
  const list = (Array.isArray(inputs) ? inputs : [inputs]).map((x) => withMarks((x && x.check && Array.isArray(x.errors) ? x : validateCheck(x)).check));
  if (!list.length) list.push(withMarks(validateCheck({}).check));
  return buildCheckPdf(list, opts);
}

export const MAX_BATCH = 12;
export const BATCH_PER_PAGE = 3;
export const BATCH_SLOT_PT = 264; // 11 in letter page / 3 slots
export const BATCH_SCALE = 0.45; // 7.5 in wide check on an 8.5 in page
export function normalizeBatchCount(v) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(MAX_BATCH, Math.max(1, n)) : 1;
}
export function batchCheckInputs(input, count) {
  const n = normalizeBatchCount(count);
  const src = input || {};
  const num = digitsOnly(src.checkNumber);
  const out = [];
  for (let i = 0; i < n; i++) {
    const copy = Object.assign({}, src);
    if (/^\d+$/.test(num)) copy.checkNumber = String(Number(num) + i).padStart(num.length, '0');
    out.push(copy);
  }
  return out;
}

// Printable 3-up sheet markup: three checks per letter page with dashed cut lines.
export function renderBatchSheetHtml(inputs, options) {
  const list = (Array.isArray(inputs) ? inputs : [inputs]).map((x) => (x && x.check && Array.isArray(x.errors) ? x : validateCheck(x)));
  const pages = [];
  for (let i = 0; i < list.length; i += BATCH_PER_PAGE) pages.push(list.slice(i, i + BATCH_PER_PAGE));
  return pages.map((page) => '<section class="chk-sheet-page">' + page.map((res, idx) => (idx ? '<div class="chk-cut" aria-hidden="true"><span>CUT</span></div>' : '') + '<div class="chk-sheet-slot">' + renderCheckSvg(res, options) + '</div>').join('') + '</section>').join('');
}

function buildCheckPdf(checks, opts) {
  const batch = opts.batch === true;
  const first = checks[0];
  const d = CHECK_DESIGNS[opts.design] || CHECK_DESIGNS[DEFAULT_DESIGN];
  const sig = jpegImage(opts.signatureJpeg);
  const bgImg = jpegImage(opts.backgroundImage);
  const bgDef = !bgImg && CHECK_BACKGROUNDS[opts.background] && CHECK_BACKGROUNDS[opts.background].k ? CHECK_BACKGROUNDS[opts.background] : null;
  const bgOp = normalizeBackgroundOpacity(opts.backgroundOpacity);
  const S = batch ? BATCH_SCALE : 0.48;
  const OX = batch ? Math.round((612 - 1200 * S) / 2) : 18;
  const PW = 612;
  const H = batch ? 792 : Math.round(((first.voucher ? 856 : 550) * S + 12) * 100) / 100;
  const pageCount = batch ? Math.ceil(checks.length / BATCH_PER_PAGE) : 1;
  const f = (n) => Number(Number(n).toFixed(3));
  const rgb = (hex) => {
    const n = parseInt(hex.slice(1), 16);
    return f((n >> 16 & 255) / 255) + ' ' + f((n >> 8 & 255) / 255) + ' ' + f((n & 255) / 255);
  };
  const baseY = (v) => H - (batch ? 0 : 6) - v * S;
  const checkOps = (c, yOff) => {
    const ops = [];
    const X = (v) => OX + v * S;
    const Y = (v) => baseY(v) - yOff;
  const text = (x, y, size, font, color, str, anchor) => {
    const s = pdfText(str);
    const pt = f(size * S);
    let px = X(x);
    const len = s.length * pt * (font === 'F4' || font === 'F5' ? 0.6 : 0.52);
    if (anchor === 'end') px -= len;
    else if (anchor === 'middle') px -= len / 2;
    ops.push('BT ' + rgb(color) + ' rg /' + font + ' ' + pt + ' Tf ' + f(px) + ' ' + f(Y(y)) + ' Td (' + s + ') Tj ET');
  };
  const line = (x1, y1, x2, y2, color, w, dash) => {
    ops.push(rgb(color) + ' RG ' + f(w * S) + ' w ' + (dash ? '[' + f(dash[0] * S) + ' ' + f(dash[1] * S) + '] 0 d ' : '') + f(X(x1)) + ' ' + f(Y(y1)) + ' m ' + f(X(x2)) + ' ' + f(Y(y2)) + ' l S' + (dash ? ' [] 0 d' : ''));
  };
  const rect = (x, y, w, h, fill, stroke, sw) => {
    if (fill) ops.push(rgb(fill) + ' rg ' + f(X(x)) + ' ' + f(Y(y + h)) + ' ' + f(w * S) + ' ' + f(h * S) + ' re f');
    if (stroke) ops.push(rgb(stroke) + ' RG ' + f((sw || 1) * S) + ' w ' + f(X(x)) + ' ' + f(Y(y + h)) + ' ' + f(w * S) + ' ' + f(h * S) + ' re S');
  };
  const image = (x, y, w, h) => {
    if (!sig) return;
    ops.push('q ' + f(w * S) + ' 0 0 ' + f(h * S) + ' ' + f(X(x)) + ' ' + f(Y(y + h)) + ' cm /Im0 Do Q');
  };
  const drawBgPdf = () => {
    ops.push('q ' + (bgOp < 1 ? '/GS1 gs ' : '') + f(X(2)) + ' ' + f(Y(548)) + ' ' + f(1196 * S) + ' ' + f(546 * S) + ' re W n');
    if (bgImg) ops.push('q ' + f(1200 * S) + ' 0 0 ' + f(550 * S) + ' ' + f(X(0)) + ' ' + f(Y(550)) + ' cm /Im1 Do Q');
    else {
      const poly = (pts, col) => {
        let s = '';
        pts.forEach((pt, i) => { s += (i ? ' l ' : '') + f(X(pt[0])) + ' ' + f(Y(pt[1])); });
        ops.push(rgb(col) + ' rg ' + s + ' h f');
      };
      const strokePath = (pts, col, w, close) => {
        let s = '';
        pts.forEach((pt, i) => { s += (i ? ' l ' : '') + f(X(pt[0])) + ' ' + f(Y(pt[1])); });
        ops.push(rgb(col) + ' RG ' + f(w * S) + ' w ' + s + (close ? ' h S' : ' S'));
      };
      for (const sh of bgShapes(bgDef)) {
        if (sh.t === 'l') line(sh.x1, sh.y1, sh.x2, sh.y2, sh.col, sh.w * 0.85);
        else if (sh.t === 'r') ops.push(rgb(sh.col) + ' rg ' + f(X(sh.x)) + ' ' + f(Y(sh.y + sh.h)) + ' ' + f(sh.w * S) + ' ' + f(sh.h * S) + ' re f');
        else if (sh.t === 'c') {
          const pts = [];
          for (let i = 0; i < 20; i++) { const a = i / 20 * 6.2832; pts.push([sh.cx + Math.cos(a) * sh.r, sh.cy + Math.sin(a) * sh.r]); }
          if (sh.fill) poly(pts, sh.col); else strokePath(pts, sh.col, sh.w * 0.85, true);
        } else if (sh.t === 'p') {
          if (sh.fill) poly(sh.pts, sh.col); else strokePath(sh.pts, sh.col, sh.w * 0.85, false);
        }
      }
    }
    ops.push('Q');
  };
  if (bgImg || bgDef) drawBgPdf();

  rect(56, 38, 120, 8, d.accent, null, 0);
  rect(184, 38, 22, 8, d.line, null, 0);
  text(64, 96, 30, 'F3', d.ink, truncateText(c.bankName, 34));
  if (c.bankAddress) text(64, 120, 15, 'F1', d.soft, truncateText(c.bankAddress, 60));
  text(1140, 66, 11, 'F1', d.soft, 'CHECK NO.', 'end');
  text(1140, 98, 26, 'F5', d.ink, c.checkNumber || '-', 'end');
  if (c.fractional) text(1140, 130, 15, 'F4', d.soft, c.fractional, 'end');
  text(850, 148, 11, 'F1', d.soft, 'DATE');
  line(850, 178, 1140, 178, d.line, 1.5);
  text(856, 170, 20, 'F4', d.ink, c.dateDisplay || 'MM/DD/YYYY');
  text(64, 206, 11, 'F1', d.soft, 'PAY TO THE ORDER OF');
  line(64, 244, 864, 244, d.line, 1.5);
  text(204, 236, 24, 'F3', d.ink, truncateText(c.payee || '-', 44));
  rect(880, 192, 260, 58, d.tint, d.ink, 2);
  text(1010, 230, 26, 'F5', d.ink, '$ ' + (c.amountNumeric || '0.00'), 'middle');
  text(64, 284, 11, 'F1', d.soft, 'AMOUNT IN WORDS');
  line(64, 322, 1140, 322, d.line, 1.5);
  text(66, 314, 20, 'F3', d.ink, truncateText(c.amountWordsFull || checkWordsFull(c), 82));
  text(64, 364, 11, 'F1', d.soft, 'MEMO');
  line(64, 402, 640, 402, d.line, 1.5);
  text(68, 394, 17, 'F3', d.ink, truncateText(c.memo || '', 46));
  if (c.nonNegotiable) {
    rect(482, 106, 284, 54, d.tint, d.accent, 3);
    text(624, 141, 24, 'F2', d.accent, 'NON-NEGOTIABLE', 'middle');
  }
  if (c.jointSignature && c.cosigner) {
    line(596, 402, 852, 402, d.ink, 1.5);
    line(880, 402, 1140, 402, d.ink, 1.5);
    image(628, 316, 230, 82);
    text(724, 424, 10, 'F1', d.soft, truncateText(c.signature || 'AUTHORIZED SIGNATURE', 28), 'middle');
    text(1010, 424, 10, 'F1', d.soft, truncateText(c.cosigner, 28), 'middle');
  } else {
    line(760, 402, 1140, 402, d.ink, 1.5);
    image(796, 316, 308, 82);
    text(950, 424, 11, 'F1', d.soft, truncateText(c.signature || 'AUTHORIZED SIGNATURE', 36), 'middle');
  }
  if (c.endorsement) text(66, 440, 12, 'F2', d.accent, truncateText(c.endorsement.toUpperCase(), 64));
  if (opts.licensed !== true) text(1140, 440, 10, 'F1', d.soft, 'UNLICENSED', 'end');
  if (c.microprint) {
    text(600, 459, 8, 'F2', d.accent, 'HOLD TO LIGHT * WATERMARK AND MICROPRINT * VOID IF ALTERED', 'middle');
    text(600, 471, 5, 'F4', d.line, microprintBand(), 'middle');
  }
  const micrY = c.microprint ? 522 : 500;
  line(56, c.microprint ? 480 : 456, 1144, c.microprint ? 480 : 456, d.line, 1);
  if (c.micr) {
    ops.push('q ' + rgb(d.ink) + ' rg');
    ops.push(micrPdfPath(micrOutline(c.micr, { anchor: 'middle', centerX: 600, baseline: micrY }), X, Y, f));
    ops.push('f Q');
  } else {
    text(600, micrY, 16, 'F1', d.ink, 'MICR pending: valid routing, account and check number', 'middle');
  }
  if (c.void) {
    ops.push('q ' + rgb(d.accent) + ' rg BT /F2 132 Tf 0.94 0.342 -0.342 0.94 ' + f(X(300)) + ' ' + f(Y(390)) + ' Tm (VOID) Tj ET Q');
  }
  if (!batch && c.voucher) {
    const addr = c.payeeAddress || '';
    line(40, 562, 1160, 562, d.line, 2, [12, 9]);
    rect(2, 570, 1196, 276, d.tint, d.line, 2);
    text(56, 612, 12, 'F2', d.accent, 'REMITTANCE STUB * DETACH AND KEEP');
    text(56, 658, 24, 'F3', d.ink, truncateText(c.payee || '-', 40));
    if (addr) text(56, 690, 17, 'F3', d.ink, truncateText(addr.slice(0, 56), 56));
    if (addr.length > 56) text(56, 712, 17, 'F3', d.ink, truncateText(addr.slice(56, 112), 56));
    text(56, 764, 11, 'F1', d.soft, 'MEMO');
    text(56, 790, 18, 'F3', d.ink, truncateText(c.memo || '', 56));
    line(780, 630, 780, 796, d.line, 1.5);
    text(816, 632, 11, 'F1', d.soft, 'CHECK NO.');
    text(816, 662, 24, 'F5', d.ink, c.checkNumber || '-');
    text(1000, 632, 11, 'F1', d.soft, 'AMOUNT');
    text(1140, 662, 24, 'F5', d.ink, '$ ' + (c.amountNumeric || '0.00'), 'end');
    text(816, 716, 11, 'F1', d.soft, 'DATE');
    text(816, 746, 20, 'F4', d.ink, c.dateDisplay || '');
    text(1140, 746, 11, 'F1', d.soft, 'ACCT ****' + String(c.accountNumber || '').slice(-4), 'end');
    if (c.endorsement) text(1140, 812, 10, 'F1', d.soft, truncateText(c.endorsement, 54), 'end');
  }
    return ops;
  };
  const pages = [];
  for (let p = 0; p < pageCount; p++) {
    const ops = [];
    ops.push(rgb((bgDef && bgDef.paper) || d.paper) + ' rg 0 0 ' + f(PW) + ' ' + f(H) + ' re f');
    const slice = batch ? checks.slice(p * BATCH_PER_PAGE, p * BATCH_PER_PAGE + BATCH_PER_PAGE) : checks.slice(0, 1);
    slice.forEach((c, i) => {
      const yOff = batch ? i * BATCH_SLOT_PT + (BATCH_SLOT_PT - 550 * S) / 2 : 0;
      for (const op of checkOps(c, yOff)) ops.push(op);
    });
    if (batch) {
      for (let i = 1; i < BATCH_PER_PAGE; i++) {
        const cutY = f(H - i * BATCH_SLOT_PT);
        ops.push('0.45 0.45 0.45 RG 0.5 w [4 3] 0 d 14 ' + cutY + ' m 598 ' + cutY + ' l S [] 0 d');
        ops.push('BT 0.45 0.45 0.45 rg /F1 6 Tf 4 ' + f(H - i * BATCH_SLOT_PT - 2) + ' Td (CUT) Tj ET');
      }
    }
    pages.push(ops.join('\n'));
  }
  const fonts = [['F1', 'Helvetica'], ['F2', 'Helvetica-Bold'], ['F3', 'Times-Roman'], ['F4', 'Courier'], ['F5', 'Courier-Bold']];
  let nextObj = 3 + pageCount;
  const fontNums = fonts.map(() => nextObj++);
  const sigNum = sig ? nextObj++ : 0;
  const bgNum = bgImg ? nextObj++ : 0;
  const contentNums = pages.map(() => nextObj++);
  const xo = [];
  if (sig) xo.push('/Im0 ' + sigNum + ' 0 R');
  if (bgImg) xo.push('/Im1 ' + bgNum + ' 0 R');
  const resources = '<< /Font << ' + fonts.map((ft, i) => '/' + ft[0] + ' ' + fontNums[i] + ' 0 R').join(' ') + ' >>' + (xo.length ? ' /XObject << ' + xo.join(' ') + ' >>' : '') + (bgOp < 1 && (bgImg || bgDef) ? ' /ExtGState << /GS1 << /ca ' + f(bgOp) + ' >> >>' : '') + ' >>';
  const objs = [];
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  const kids = [];
  for (let i = 0; i < pageCount; i++) kids.push((3 + i) + ' 0 R');
  objs[2] = '<< /Type /Pages /Kids [' + kids.join(' ') + '] /Count ' + pageCount + ' >>';
  for (let i = 0; i < pageCount; i++) {
    objs[3 + i] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + PW + ' ' + H + '] /Resources ' + resources + ' /Contents ' + contentNums[i] + ' 0 R >>';
  }
  fonts.forEach((ft, i) => { objs[fontNums[i]] = '<< /Type /Font /Subtype /Type1 /BaseFont /' + ft[1] + ' /Encoding /WinAnsiEncoding >>'; });
  const imageObj = (im) => '<< /Type /XObject /Subtype /Image /Width ' + im.w + ' /Height ' + im.h + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + im.bytes.length + ' >>\nstream\n' + im.bytes + '\nendstream';
  if (sig) objs[sigNum] = imageObj(sig);
  if (bgImg) objs[bgNum] = imageObj(bgImg);
  for (let i = 0; i < pageCount; i++) {
    const content = pages[i];
    objs[contentNums[i]] = '<< /Length ' + content.length + ' >>\nstream\n' + content + '\nendstream';
  }
  let pdf = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets = [];
  const maxObj = nextObj - 1;
  for (let i = 1; i <= maxObj; i++) {
    offsets[i] = pdf.length;
    pdf += i + ' 0 obj\n' + objs[i] + '\nendobj\n';
  }
  const xrefAt = pdf.length;
  pdf += 'xref\n0 ' + (maxObj + 1) + '\n0000000000 65535 f \n';
  for (let i = 1; i <= maxObj; i++) pdf += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  pdf += 'trailer\n<< /Size ' + (maxObj + 1) + ' /Root 1 0 R >>\nstartxref\n' + xrefAt + '\n%%EOF\n';
  return pdf;
}
function pdfText(value) {
  let s = String(value == null ? '' : value)
    .replace(/[⑈⑆⑉]/g, '|')
    .replace(/[\u2013\u2014]/g, '-').replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"').replace(/\u2026/g, '...').replace(/\u00b7/g, '*')
    .replace(/[^\x20-\xff]/g, '?');
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const code = s.charCodeAt(i);
    if (ch === '\\' || ch === '(' || ch === ')') out += '\\' + ch;
    else if (code < 32 || code > 126) out += '\\' + code.toString(8).padStart(3, '0');
    else out += ch;
  }
  return out;
}

export const CHECK_DESIGNS = {
  classic: { label: 'Classic cream', paper: '#f6f1e3', ink: '#1b2330', accent: '#8a6d3b', line: '#b8ae93', soft: '#6b7280', tint: '#fffdf6' },
  modern: { label: 'Modern blue', paper: '#ffffff', ink: '#102a43', accent: '#1f6fb2', line: '#9fb8cf', soft: '#5b7085', tint: '#eef5fb' },
  green: { label: 'Executive green', paper: '#f4f7ef', ink: '#14301f', accent: '#2f6b45', line: '#a9c0ad', soft: '#59705f', tint: '#e9f1ea' },
};
export const DEFAULT_DESIGN = 'classic';

// Check backgrounds: built-in paper patterns + imported 1200x550 raster data URLs.
export const MAX_BACKGROUND_CHARS = 900000;
export function isBackgroundImage(v) {
  return typeof v === 'string' && v.length <= MAX_BACKGROUND_CHARS && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(v);
}
export function normalizeBackgroundOpacity(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(1, Math.max(0.1, Math.round(n * 100) / 100)) : 1;
}
export const CHECK_BACKGROUND_CATS = { classic: 'Classic', business: 'Business', personal: 'Personal' };
export const CHECK_BACKGROUNDS = {
  plain: { label: 'Plain paper', cat: 'classic' },
  'safety-blue': { label: 'Safety blue', cat: 'classic', paper: '#edf3fa', c: ['#a9c3de', '#c9dbec'], k: 1 },
  'safety-green': { label: 'Safety green', cat: 'classic', paper: '#edf6ef', c: ['#a5c9ad', '#c9e0ce'], k: 1 },
  linen: { label: 'Linen', cat: 'classic', paper: '#f6f1e7', c: ['#d9cfbd', '#e8e1d3'], k: 2 },
  marble: { label: 'Marble', cat: 'classic', paper: '#f4f2ee', c: ['#c8c0b1', '#dcd7cc'], k: 3 },
  waves: { label: 'Ocean waves', cat: 'classic', paper: '#ffffff', c: ['#dbeaf9', '#bcd8f2', '#9cc4e8'], k: 4 },
  'exec-pinstripe': { label: 'Executive pinstripe', cat: 'business', paper: '#f7f8fb', c: ['#8ea5c2', '#c8d4e3'], k: 5 },
  ledger: { label: 'Ledger grid', cat: 'business', paper: '#f3f8f4', c: ['#7fb892', '#bcdcc6'], k: 6 },
  guilloche: { label: 'Guilloche rings', cat: 'business', paper: '#f4f6fb', c: ['#9db6d8', '#c9d8ec'], k: 7 },
  diplomat: { label: 'Diplomat stripe', cat: 'business', paper: '#fbf6ee', c: ['#d9b98a', '#efe0c6'], k: 10 },
  carbon: { label: 'Carbon weave', cat: 'business', paper: '#f5f6f7', c: ['#b9c0c7', '#d8dde2'], k: 15 },
  blueprint: { label: 'Blueprint', cat: 'business', paper: '#f2f6fb', c: ['#8fb3d9', '#b9d0e8'], k: 18 },
  watermark: { label: 'Watermark waves', cat: 'business', paper: '#f2f8f7', c: ['#a9cfc9', '#cfe6e2'], k: 19 },
  polka: { label: 'Polka dots', cat: 'personal', paper: '#fdf7f4', c: ['#f2b5a7', '#f7d3c9'], k: 8 },
  sunset: { label: 'Sunset bands', cat: 'personal', paper: '#fffaf3', c: ['#ffd9a8', '#f7b7a3', '#e79a9a'], k: 9 },
  gingham: { label: 'Gingham plaid', cat: 'personal', paper: '#fbfdfb', c: ['#bfe0cf', '#f4cdd5'], k: 11 },
  confetti: { label: 'Confetti', cat: 'personal', paper: '#fffdf6', c: ['#f4a6b8', '#8ec5e8'], k: 12 },
  botanical: { label: 'Botanical', cat: 'personal', paper: '#f7fbf4', c: ['#a8cfa6', '#cbe4c6'], k: 13 },
  chevron: { label: 'Chevron', cat: 'personal', paper: '#fbfaff', c: ['#b8b0e8', '#d9d4f4'], k: 14 },
  starlight: { label: 'Starlight', cat: 'personal', paper: '#f3f5fb', c: ['#e3c06a', '#9fb0d6'], k: 16 },
  woodgrain: { label: 'Woodgrain', cat: 'personal', paper: '#fbf5ec', c: ['#cfa77a', '#e7cdae'], k: 17 },
  sunburst: { label: 'Sunburst', cat: 'personal', paper: '#fffaf2', c: ['#f3c88f', '#f7e0bf'], k: 20 },
};
export const DEFAULT_BACKGROUND = 'plain';
export const CHECK_PRESETS = {
  business: { label: 'Business look', design: 'green', background: 'exec-pinstripe', backgroundOpacity: 0.85 },
  personal: { label: 'Personal look', design: 'classic', background: 'botanical', backgroundOpacity: 0.8 },
};
export function checkPresetStyle(name) {
  const p = CHECK_PRESETS[name] || CHECK_PRESETS.business;
  return {
    design: CHECK_DESIGNS[p.design] ? p.design : DEFAULT_DESIGN,
    background: CHECK_BACKGROUNDS[p.background] ? p.background : DEFAULT_BACKGROUND,
    backgroundOpacity: normalizeBackgroundOpacity(p.backgroundOpacity),
  };
}
const BG_MARBLE = [[90, 40, 520, 0.3, 0], [210, 55, 720, 2.1, 1], [330, 42, 420, 4, 0], [445, 60, 640, 1.2, 1], [150, 30, 300, 5.2, 1]];
const BG_WAVES = [[400, 26, 3.5, 0, 0], [446, 30, 4.2, 1.4, 1], [492, 22, 5, 2.8, 2]];
function veinY(v, x) { return v[0] + Math.sin(x / v[2] * 6.283 + v[3]) * v[1] + Math.sin(x / 173 + v[3]) * v[1] * 0.3; }
function waveY(w, x) { return w[0] + Math.sin(x / 1200 * 6.283 * w[2] + w[3]) * w[1]; }

// One primitive list per pattern, shared by SVG preview/PNG/print and the vector PDF so all outputs match.
export function bgShapes(b) {
  const [c0, c1, c2] = b.c || [];
  const k = b.k, S = [];
  const L = (x1, y1, x2, y2, col, w) => S.push({ t: 'l', x1: Math.round(x1), y1: Math.round(y1), x2: Math.round(x2), y2: Math.round(y2), col, w: w || 1 });
  const P = (pts, col, fill, w) => S.push({ t: 'p', pts: pts.map((p) => [Math.round(p[0]), Math.round(p[1])]), col, fill: !!fill, w: w || 1 });
  const C = (cx, cy, r, col, fill) => S.push({ t: 'c', cx: Math.round(cx), cy: Math.round(cy), r: Math.round(r), col, fill: !!fill });
  const R = (x, y, w, h, col) => S.push({ t: 'r', x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h), col });
  const rng = (seed) => { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; };
  if (k === 1) {
    for (let x = -550; x < 1200; x += 28) L(x, 0, x + 550, 550, c0);
    for (let x = 0; x < 1750; x += 28) L(x, 0, x - 550, 550, c1);
    return S;
  }
  if (k === 2) {
    for (let y = 8; y < 550; y += 9) L(0, y, 1200, y, c0);
    for (let x = 9; x < 1200; x += 18) L(x, 0, x, 550, c1);
    return S;
  }
  if (k === 3) {
    for (const v of BG_MARBLE) {
      const pts = [];
      for (let x = 0; x <= 1200; x += 60) pts.push([x, veinY(v, x)]);
      P(pts, b.c[v[4]], false, v[4] ? 1.4 : 2.2);
    }
    return S;
  }
  if (k === 4) {
    for (const w of BG_WAVES) {
      const pts = [];
      for (let x = 0; x <= 1200; x += 60) pts.push([x, waveY(w, x)]);
      pts.push([1200, 550], [0, 550]);
      P(pts, b.c[w[4]], true);
    }
    return S;
  }
  if (k === 5) {
    for (let x = 12; x < 1200; x += 26) L(x, 0, x, 550, c1);
    for (let x = 25; x < 1200; x += 130) L(x, 0, x, 550, c0, 2);
    return S;
  }
  if (k === 6) {
    for (let y = 15; y < 550; y += 24) L(0, y, 1200, y, c1);
    for (let x = 15; x < 1200; x += 24) L(x, 0, x, 550, c1);
    for (let y = 15; y < 550; y += 120) L(0, y, 1200, y, c0, 1.4);
    for (let x = 15; x < 1200; x += 120) L(x, 0, x, 550, c0, 1.4);
    return S;
  }
  if (k === 7) {
    for (let i = 0, r = 26; r <= 430; i++, r += 26) C(600, 275, r, i % 2 ? c1 : c0, false);
    for (const base of [90, 190, 290]) {
      const pts = [];
      for (let i = 0; i < 72; i++) { const a = i / 72 * 6.2832, rr = base + Math.sin(a * 18) * 14; pts.push([600 + Math.cos(a) * rr, 275 + Math.sin(a) * rr]); }
      P(pts, c0, false, 1.2);
    }
    return S;
  }
  if (k === 8) {
    let row = 0;
    for (let y = 22; y < 550; y += 42, row++) for (let x = (row % 2 ? 44 : 22); x < 1200; x += 44) C(x, y, 5, (row + Math.round(x / 44)) % 3 ? c1 : c0, true);
    return S;
  }
  if (k === 9) {
    for (let i = 0; i < 6; i++) {
      const w = [260 + i * 50, 24 + i * 3, 3 + i * 0.4, i * 1.1, i % 3];
      const pts = [];
      for (let x = 0; x <= 1200; x += 60) pts.push([x, waveY(w, x)]);
      pts.push([1200, 550], [0, 550]);
      P(pts, [c0, c1, c2][w[4]], true);
    }
    return S;
  }
  if (k === 10) {
    let i = 0;
    for (let x = -620; x < 1200; x += 68, i++) L(x, 0, x + 550, 550, i % 2 ? c1 : c0, 32);
    return S;
  }
  if (k === 11) {
    for (let x = 0; x < 1200; x += 74) R(x, 0, 36, 550, c0);
    for (let y = 0; y < 550; y += 74) R(0, y, 1200, 36, c1);
    return S;
  }
  if (k === 12) {
    const rg = rng(7);
    for (let i = 0; i < 42; i++) {
      const x = rg() * 1200, y = rg() * 550, col = i % 2 ? c0 : c1, rr = 4 + rg() * 4;
      if (i % 3) C(x, y, rr, col, true);
      else P([[x, y - rr * 1.6], [x + rr, y], [x, y + rr * 1.6], [x - rr, y]], col, true);
    }
    return S;
  }
  if (k === 13) {
    const rg = rng(13);
    for (let i = 0; i < 20; i++) {
      const cx = rg() * 1240 - 20, cy = rg() * 580 - 15, len = 46 + rg() * 40, wid = 12 + rg() * 8, ang = rg() * 6.2832;
      const ux = Math.cos(ang), uy = Math.sin(ang), pts = [];
      for (let t = 0; t <= 1; t += 0.2) { const hw = Math.sin(Math.PI * t) * wid; pts.push([cx + ux * len * (t - 0.5) - uy * hw, cy + uy * len * (t - 0.5) + ux * hw]); }
      for (let t = 1; t >= 0; t -= 0.2) { const hw = Math.sin(Math.PI * t) * wid; pts.push([cx + ux * len * (t - 0.5) + uy * hw, cy + uy * len * (t - 0.5) - ux * hw]); }
      P(pts, i % 2 ? c0 : c1, true);
    }
    return S;
  }
  if (k === 14) {
    for (let r = 0, y = -20; y < 580; y += 56, r++) {
      const pts = [];
      for (let x = -24; x <= 1224; x += 48) pts.push([x, y + ((Math.round(x / 48) + r) % 2 ? 22 : 0)]);
      P(pts, r % 2 ? c0 : c1, false, 1.4);
    }
    return S;
  }
  if (k === 15) {
    for (let x = -550; x < 1200; x += 16) L(x, 0, x + 550, 550, c0);
    for (let x = 0; x < 1750; x += 16) L(x, 0, x - 550, 550, c1);
    return S;
  }
  if (k === 16) {
    const rg = rng(23);
    for (let i = 0; i < 70; i++) {
      const x = rg() * 1200, y = rg() * 550, col = i % 3 ? c1 : c0;
      if (i % 5 === 0) {
        const s = 5 + rg() * 5;
        P([[x, y - s], [x + s * 0.4, y - s * 0.4], [x + s, y], [x + s * 0.4, y + s * 0.4], [x, y + s], [x - s * 0.4, y + s * 0.4], [x - s, y], [x - s * 0.4, y - s * 0.4]], col, true);
      } else C(x, y, 1.5 + rg() * 1.5, col, true);
    }
    return S;
  }
  if (k === 17) {
    for (let i = 0, y = 6; y < 550; i++, y += 17) {
      const amp = 5 + (i % 5) * 3, wave = 90 + (i % 7) * 26, pts = [];
      for (let x = 0; x <= 1200; x += 48) pts.push([x, y + Math.sin(x / wave * 6.2832 + i * 0.8) * amp]);
      P(pts, i % 2 ? c0 : c1, false, 0.9);
    }
    return S;
  }
  if (k === 18) {
    for (let y = 0; y < 550; y += 21) L(0, y, 1200, y, c1, 0.6);
    for (let x = 0; x < 1200; x += 21) L(x, 0, x, 550, c1, 0.6);
    for (let x = 52; x < 1200; x += 105) for (let y = 52; y < 550; y += 105) {
      L(x - 8, y, x + 8, y, c0, 1.4);
      L(x, y - 8, x, y + 8, c0, 1.4);
    }
    return S;
  }
  if (k === 19) {
    for (let i = 0, y = 12; y < 550; i++, y += 20) {
      const pts = [];
      for (let x = 0; x <= 1200; x += 40) pts.push([x, y + Math.sin(x / 150 * 6.2832 + i * 0.55) * 7]);
      P(pts, i % 2 ? c0 : c1, false, i % 2 ? 1.2 : 0.8);
    }
    return S;
  }
  if (k === 20) {
    let i = 0;
    for (let a = -96; a <= 12; a += 3, i++) {
      const rad = a * Math.PI / 180;
      L(0, 550, Math.cos(rad) * 1600, 550 + Math.sin(rad) * 1600, i % 3 ? c1 : c0, i % 3 ? 2 : 9);
    }
    return S;
  }
  return S;
}
function shapesToSvg(shapes) {
  let out = '';
  for (const s of shapes) {
    if (s.t === 'l') out += '<line x1="' + s.x1 + '" y1="' + s.y1 + '" x2="' + s.x2 + '" y2="' + s.y2 + '" stroke="' + s.col + '"' + (s.w !== 1 ? ' stroke-width="' + s.w + '"' : '') + '/>';
    else if (s.t === 'p') {
      const pts = s.pts.map((p) => p[0] + ',' + p[1]).join(' ');
      out += s.fill ? '<polygon points="' + pts + '" fill="' + s.col + '"/>' : '<polyline points="' + pts + '" stroke="' + s.col + '" fill="none"' + (s.w !== 1 ? ' stroke-width="' + s.w + '"' : '') + '/>';
    } else if (s.t === 'c') out += '<circle cx="' + s.cx + '" cy="' + s.cy + '" r="' + s.r + '" ' + (s.fill ? 'fill="' + s.col + '" stroke="none"' : 'stroke="' + s.col + '" fill="none"') + '/>';
    else if (s.t === 'r') out += '<rect x="' + s.x + '" y="' + s.y + '" width="' + s.w + '" height="' + s.h + '" fill="' + s.col + '"/>';
  }
  return out;
}
function bgPatternSvg(b) { return shapesToSvg(bgShapes(b)); }
export function renderBackgroundSvg(id, o) {
  const b = CHECK_BACKGROUNDS[id] || CHECK_BACKGROUNDS[DEFAULT_BACKGROUND];
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 550"><rect width="1200" height="550" fill="' + (b.paper || '#f6f1e3') + '"/>' + (b.k ? '<g fill="none" stroke-width="1" opacity="' + normalizeBackgroundOpacity(o) + '">' + bgPatternSvg(b) + '</g>' : '') + '</svg>';
}

function truncateText(value, max) {
  const s = String(value == null ? '' : value);
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

export function renderCheckSvg(input, options) {
  const opts = options || {};
  const result = input && input.check && Array.isArray(input.errors) ? input : validateCheck(input);
  const c = withMarks(result.check);
  const d = CHECK_DESIGNS[opts.design] || CHECK_DESIGNS[DEFAULT_DESIGN];
  const bgImg = isBackgroundImage(opts.backgroundImage) ? opts.backgroundImage : '';
  const bgDef = !bgImg && CHECK_BACKGROUNDS[opts.background] && CHECK_BACKGROUNDS[opts.background].k ? CHECK_BACKGROUNDS[opts.background] : null;
  const bgOp = normalizeBackgroundOpacity(opts.backgroundOpacity);
  const sig = isSignatureImage(opts.signatureImage) ? opts.signatureImage : '';
  const licensed = opts.licensed === true;
  const x = escapeHtml;
  const micrText = c.micr || 'MICR pending: valid routing, account and check number';
  const out = [];
  const svgH = c.voucher ? 850 : 550;
  out.push('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 ' + svgH + '" width="1200" height="' + svgH + '" role="img" aria-label="Check preview">');
  out.push('<defs>'
    + '<clipPath id="ck-clip-body"><rect x="2" y="2" width="1196" height="546" rx="14"/></clipPath>'
    + '<clipPath id="ck-clip-payee"><rect x="202" y="204" width="662" height="40"/></clipPath>'
    + '<clipPath id="ck-clip-words"><rect x="62" y="288" width="1000" height="34"/></clipPath>'
    + '<clipPath id="ck-clip-memo"><rect x="62" y="368" width="570" height="34"/></clipPath>'
    + '</defs>');
  out.push('<rect x="2" y="2" width="1196" height="546" rx="14" fill="' + (bgDef && bgDef.paper ? bgDef.paper : d.paper) + '" stroke="' + d.line + '" stroke-width="2"/>');
  if (bgImg) out.push('<image href="' + bgImg + '" x="0" y="0" width="1200" height="550" preserveAspectRatio="xMidYMid slice" clip-path="url(#ck-clip-body)" opacity="' + bgOp + '"/>');
  else if (bgDef) out.push('<g clip-path="url(#ck-clip-body)" opacity="' + bgOp + '" fill="none" stroke-width="1">' + bgPatternSvg(bgDef) + '</g>');
  // header accent
  out.push('<rect x="56" y="38" width="120" height="8" rx="2" fill="' + d.accent + '"/>');
  out.push('<rect x="184" y="38" width="22" height="8" rx="2" fill="' + d.line + '"/>');
  // bank identity
  out.push('<text x="64" y="96" font-family="Georgia, \'Times New Roman\', serif" font-size="30" font-weight="700" fill="' + d.ink + '">' + x(truncateText(c.bankName, 34)) + '</text>');
  if (c.bankAddress) out.push('<text x="64" y="120" font-family="Arial, Helvetica, sans-serif" font-size="15" fill="' + d.soft + '">' + x(truncateText(c.bankAddress, 60)) + '</text>');
  // check number
  out.push('<text x="1140" y="66" text-anchor="end" font-family="Arial, Helvetica, sans-serif" font-size="11" letter-spacing="2" fill="' + d.soft + '">CHECK NO.</text>');
  out.push('<text x="1140" y="98" text-anchor="end" font-family="\'Courier New\', monospace" font-size="26" font-weight="700" fill="' + d.ink + '">' + x(c.checkNumber || '—') + '</text>');
  if (c.fractional) out.push('<text x="1140" y="130" text-anchor="end" font-family="\'Courier New\', monospace" font-size="15" fill="' + d.soft + '">' + x(c.fractional) + '</text>');
  // date
  out.push('<text x="850" y="148" font-family="Arial, Helvetica, sans-serif" font-size="11" letter-spacing="2" fill="' + d.soft + '">DATE</text>');
  out.push('<line x1="850" y1="178" x2="1140" y2="178" stroke="' + d.line + '" stroke-width="1.5"/>');
  out.push('<text x="856" y="170" font-family="\'Courier New\', monospace" font-size="20" fill="' + d.ink + '">' + x(c.dateDisplay || 'MM/DD/YYYY') + '</text>');
  // payee + amount box
  out.push('<text x="64" y="206" font-family="Arial, Helvetica, sans-serif" font-size="11" letter-spacing="2" fill="' + d.soft + '">PAY TO THE ORDER OF</text>');
  out.push('<line x1="64" y1="244" x2="864" y2="244" stroke="' + d.line + '" stroke-width="1.5"/>');
  out.push('<text x="204" y="236" clip-path="url(#ck-clip-payee)" font-family="Georgia, \'Times New Roman\', serif" font-size="24" fill="' + d.ink + '">' + x(truncateText(c.payee || '—', 44)) + '</text>');
  out.push('<rect x="880" y="192" width="260" height="58" rx="6" fill="' + d.tint + '" stroke="' + d.ink + '" stroke-width="2"/>');
  out.push('<text x="1010" y="230" text-anchor="middle" font-family="\'Courier New\', monospace" font-size="26" font-weight="700" fill="' + d.ink + '">$ ' + x(c.amountNumeric || '0.00') + '</text>');
  // amount in words
  out.push('<text x="64" y="284" font-family="Arial, Helvetica, sans-serif" font-size="11" letter-spacing="2" fill="' + d.soft + '">AMOUNT IN WORDS</text>');
  out.push('<line x1="64" y1="322" x2="1140" y2="322" stroke="' + d.line + '" stroke-width="1.5"/>');
  out.push('<text x="66" y="314" clip-path="url(#ck-clip-words)" font-family="Georgia, \'Times New Roman\', serif" font-size="20" font-style="italic" fill="' + d.ink + '">' + x(truncateText(checkWordsFull(c), 82)) + '</text>');
  // memo
  out.push('<text x="64" y="364" font-family="Arial, Helvetica, sans-serif" font-size="11" letter-spacing="2" fill="' + d.soft + '">MEMO</text>');
  out.push('<line x1="64" y1="402" x2="640" y2="402" stroke="' + d.line + '" stroke-width="1.5"/>');
  out.push('<text x="68" y="394" clip-path="url(#ck-clip-memo)" font-family="Georgia, \'Times New Roman\', serif" font-size="17" fill="' + d.ink + '">' + x(truncateText(c.memo || '', 46)) + '</text>');
  // non-negotiable copy stamp
  if (c.nonNegotiable) {
    out.push('<g transform="rotate(-6 624 136)"><rect x="482" y="106" width="284" height="54" rx="5" fill="' + d.tint + '" stroke="' + d.accent + '" stroke-width="3"/><rect x="489" y="113" width="270" height="40" rx="3" fill="none" stroke="' + d.accent + '" stroke-width="1"/><text x="624" y="141" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="24" font-weight="800" letter-spacing="3" fill="' + d.accent + '">NON-NEGOTIABLE</text></g>');
  }
  // signature: one line, or two for a joint account
  if (c.jointSignature && c.cosigner) {
    out.push('<line x1="596" y1="402" x2="852" y2="402" stroke="' + d.ink + '" stroke-width="1.5"/>');
    out.push('<line x1="880" y1="402" x2="1140" y2="402" stroke="' + d.ink + '" stroke-width="1.5"/>');
    if (sig) out.push('<image href="' + sig + '" x="628" y="316" width="230" height="82" preserveAspectRatio="xMidYMax meet"/>');
    out.push('<text x="724" y="424" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="10" letter-spacing="1" fill="' + d.soft + '">' + x(truncateText(c.signature || 'AUTHORIZED SIGNATURE', 28)) + '</text>');
    out.push('<text x="1010" y="424" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="10" letter-spacing="1" fill="' + d.soft + '">' + x(truncateText(c.cosigner, 28)) + '</text>');
  } else {
    out.push('<line x1="760" y1="402" x2="1140" y2="402" stroke="' + d.ink + '" stroke-width="1.5"/>');
    if (sig) out.push('<image href="' + sig + '" x="796" y="316" width="308" height="82" preserveAspectRatio="xMidYMax meet"/>');
    out.push('<text x="950" y="424" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="11" letter-spacing="1" fill="' + d.soft + '">' + x(truncateText(c.signature || 'AUTHORIZED SIGNATURE', 36)) + '</text>');
  }
  // mobile deposit endorsement + license mark
  if (c.endorsement) out.push('<text x="66" y="440" font-family="Arial, Helvetica, sans-serif" font-size="12" font-weight="700" letter-spacing="1" fill="' + d.accent + '">' + x(truncateText(c.endorsement.toUpperCase(), 64)) + '</text>');
  if (!licensed) out.push('<text x="1140" y="440" text-anchor="end" font-family="Arial, Helvetica, sans-serif" font-size="10" letter-spacing="2" fill="' + d.soft + '">UNLICENSED</text>');
  // microprint / warning band
  if (c.microprint) {
    out.push('<text x="600" y="459" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="8" font-weight="700" letter-spacing="1.5" fill="' + d.accent + '">HOLD TO LIGHT · WATERMARK AND MICROPRINT · VOID IF ALTERED</text>');
    out.push('<text x="600" y="471" text-anchor="middle" font-family="\'Courier New\', monospace" font-size="5" letter-spacing="1" fill="' + d.line + '">' + x(microprintBand()) + '</text>');
  }
  // MICR
  out.push('<rect x="56" y="' + (c.microprint ? 480 : 456) + '" width="1088" height="1" fill="' + d.line + '" opacity="0.6"/>');
  const micrY = c.microprint ? 522 : 500;
  if (c.micr) out.push(renderMicrSvg(c.micr, { anchor: 'middle', centerX: 600, baseline: micrY, color: d.ink }));
  else out.push('<text x="600" y="' + micrY + '" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="18" letter-spacing="1" fill="' + d.ink + '">' + x(micrText) + '</text>');
  // VOID watermark (top layer)
  if (c.void) out.push('<g opacity="0.18" transform="rotate(-20 600 275)"><text x="600" y="338" text-anchor="middle" font-family="Arial Black, Arial, Helvetica, sans-serif" font-size="176" font-weight="900" letter-spacing="28" fill="' + d.accent + '">VOID</text></g>');
  if (c.voucher) {
    const addr = c.payeeAddress || '';
    out.push('<line x1="40" y1="562" x2="1160" y2="562" stroke="' + d.line + '" stroke-width="2" stroke-dasharray="12 9"/>');
    out.push('<rect x="2" y="570" width="1196" height="276" rx="12" fill="' + d.tint + '" stroke="' + d.line + '" stroke-width="2"/>');
    out.push('<text x="56" y="612" font-family="Arial, Helvetica, sans-serif" font-size="12" font-weight="700" letter-spacing="2" fill="' + d.accent + '">REMITTANCE STUB · DETACH AND KEEP</text>');
    out.push('<text x="56" y="658" font-family="Georgia, \'Times New Roman\', serif" font-size="24" font-weight="700" fill="' + d.ink + '">' + x(truncateText(c.payee || '—', 40)) + '</text>');
    if (addr) out.push('<text x="56" y="690" font-family="Georgia, \'Times New Roman\', serif" font-size="17" fill="' + d.ink + '">' + x(truncateText(addr.slice(0, 56), 56)) + '</text>');
    if (addr.length > 56) out.push('<text x="56" y="712" font-family="Georgia, \'Times New Roman\', serif" font-size="17" fill="' + d.ink + '">' + x(truncateText(addr.slice(56, 112), 56)) + '</text>');
    out.push('<text x="56" y="764" font-family="Arial, Helvetica, sans-serif" font-size="11" letter-spacing="2" fill="' + d.soft + '">MEMO</text>');
    out.push('<text x="56" y="790" font-family="Georgia, \'Times New Roman\', serif" font-size="18" fill="' + d.ink + '">' + x(truncateText(c.memo || '', 56)) + '</text>');
    out.push('<line x1="780" y1="630" x2="780" y2="796" stroke="' + d.line + '" stroke-width="1.5"/>');
    out.push('<text x="816" y="632" font-family="Arial, Helvetica, sans-serif" font-size="11" letter-spacing="2" fill="' + d.soft + '">CHECK NO.</text>');
    out.push('<text x="816" y="662" font-family="\'Courier New\', monospace" font-size="24" font-weight="700" fill="' + d.ink + '">' + x(c.checkNumber || '—') + '</text>');
    out.push('<text x="1000" y="632" font-family="Arial, Helvetica, sans-serif" font-size="11" letter-spacing="2" fill="' + d.soft + '">AMOUNT</text>');
    out.push('<text x="1140" y="662" text-anchor="end" font-family="\'Courier New\', monospace" font-size="24" font-weight="700" fill="' + d.ink + '">$ ' + x(c.amountNumeric || '0.00') + '</text>');
    out.push('<text x="816" y="716" font-family="Arial, Helvetica, sans-serif" font-size="11" letter-spacing="2" fill="' + d.soft + '">DATE</text>');
    out.push('<text x="816" y="746" font-family="\'Courier New\', monospace" font-size="20" fill="' + d.ink + '">' + x(c.dateDisplay || '') + '</text>');
    out.push('<text x="1140" y="746" text-anchor="end" font-family="Arial, Helvetica, sans-serif" font-size="11" letter-spacing="1" fill="' + d.soft + '">ACCT ····' + x(String(c.accountNumber || '').slice(-4)) + '</text>');
    if (c.endorsement) out.push('<text x="1140" y="812" text-anchor="end" font-family="Arial, Helvetica, sans-serif" font-size="10" fill="' + d.soft + '">' + x(truncateText(c.endorsement, 54)) + '</text>');
  }
  out.push('</svg>');
  return out.join('\n');
}
