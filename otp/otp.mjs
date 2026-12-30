// Pure OTP logic: code extraction, service guessing, phone/sender normalisation and freshness.
export const DEFAULT_CODE_TTL_MS = 10 * 60 * 1000;

// Explicit-context patterns first (most trusted), then generic fallbacks.
const CONTEXT_PATTERNS = [
  /(?:code|otp|pin|passcode|verification\s*code|verify|security\s*code|one[- ]time)[^0-9\n]{0,24}(\d{3}[-\s]\d{3}|\d{4,8})(?![0-9])/i,
  /(?:^|[^A-Za-z0-9])G-(\d{6})(?![0-9])/i,
  /(?:^|[^0-9])(\d{3}[-\s]\d{3}|\d{4,8})[^0-9]{0,12}(?:is\s+your|is\s+the|as\s+your|to\s+verify)/i,
];
const GENERIC = /(?<![A-Za-z0-9])(\d{3}[-\s]\d{3}|\d{4,8})(?![A-Za-z0-9])/g;

function cleanCode(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length < 4 || digits.length > 8) return null;
  return digits;
}

// Extract the verification code from an SMS body; returns the digit string or null.
export function extractCode(text) {
  if (typeof text !== 'string') return null;
  const s = text.replace(/\s+/g, ' ').trim();
  if (!s) return null;
  for (const re of CONTEXT_PATTERNS) {
    const m = s.match(re);
    if (m) {
      const code = cleanCode(m[1]);
      if (code) return code;
    }
  }
  // Fallback: standalone 4-8 digit group, prefer 6 digits, skip year-looking 4-digit numbers when possible.
  const candidates = [];
  GENERIC.lastIndex = 0;
  let m;
  while ((m = GENERIC.exec(s))) {
    const code = cleanCode(m[1]);
    if (!code) continue;
    let score = 0;
    if (code.length === 6) score += 3;
    else if (code.length === 4) score += 1;
    else if (code.length === 5 || code.length === 7 || code.length === 8) score += 2;
    if (code.length === 4 && (code.startsWith('19') || code.startsWith('20'))) score -= 2;
    candidates.push({ code, score, index: m.index });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.score - a.score || a.index - b.index);
  return candidates[0].score > 0 ? candidates[0].code : null;
}

const SERVICES = [
  ['Google', /\bgoogle\b|g-\d{6}\b|google verification/i],
  ['WhatsApp', /\bwhatsapp\b/i],
  ['Telegram', /\btelegram\b/i],
  ['Facebook', /\bfacebook\b|\bmeta\b/i],
  ['Instagram', /\binstagram\b/i],
  ['Apple', /\bapple\b|apple id/i],
  ['Microsoft', /\bmicrosoft\b|\bxbox\b|\boutlook\b/i],
  ['Amazon', /\bamazon\b|\baws\b/i],
  ['Uber', /\buber\b/i],
  ['PayPal', /\bpaypal\b/i],
  ['TikTok', /\btiktok\b/i],
  ['Snapchat', /\bsnapchat\b|\bsnap\b/i],
  ['Discord', /\bdiscord\b/i],
  ['Binance', /\bbinance\b/i],
  ['Coinbase', /\bcoinbase\b/i],
  ['Cash App', /\bcash app\b/i],
  ['Venmo', /\bvenmo\b/i],
  ['DoorDash', /\bdoordash\b/i],
  ['Airbnb', /\bairbnb\b/i],
  ['LinkedIn', /\blinkedin\b/i],
  ['Netflix', /\bnetflix\b/i],
  ['Steam', /\bsteam\b/i],
  ['OpenAI', /\bopenai\b|chatgpt/i],
  ['Anthropic', /\banthropic\b|\bclaude\b/i],
  ['Signal', /\bsignal\b/i],
  ['Wise', /\bwise\b/i],
  ['Revolut', /\brevolut\b/i],
  ['Stripe', /\bstripe\b/i],
  ['GitHub', /\bgithub\b/i],
  ['Yahoo', /\byahoo\b/i],
  ['Slack', /\bslack\b/i],
  ['DHL', /\bdhl\b/i],
  ['FedEx', /\bfedex\b/i],
];

// Guess which service sent the code, from sender id and message keywords.
export function guessService({ from = '', text = '' } = {}) {
  const blob = String(from) + ' ' + String(text);
  for (const [name, re] of SERVICES) {
    if (re.test(blob)) return name;
  }
  const alpha = String(from).replace(/^\+?[\d\s().-]+/, '').trim();
  if (alpha) return alpha.slice(0, 24);
  const digits = String(from).replace(/\D/g, '');
  return digits ? 'SMS ·' + digits.slice(-4) : 'Unknown';
}

// Normalise a phone number to E.164-ish digits (+ and digits); keeps leading + when present.
export function normalizePhone(raw, defaultCountry = 'US') {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  const hasPlus = s.startsWith('+');
  let digits = s.replace(/\D/g, '');
  if (!digits) return '';
  if (!hasPlus) {
    if (defaultCountry === 'US' && digits.length === 10) digits = '1' + digits;
    else if (defaultCountry === 'US' && digits.length === 11 && digits.startsWith('1')) { /* keep */ }
    return '+' + digits;
  }
  return '+' + digits;
}

export function samePhone(a, b) {
  const da = String(a || '').replace(/\D/g, '');
  const db = String(b || '').replace(/\D/g, '');
  if (!da || !db) return false;
  if (da === db) return true;
  // match a 10-digit national number against a 1-prefixed 11-digit one
  if (da.length === 10 && db.length === 11 && db.startsWith('1')) return da === db.slice(1);
  if (db.length === 10 && da.length === 11 && da.startsWith('1')) return db === da.slice(1);
  return false;
}

export function normalizeInbound(input, provider = 'sms', now = Date.now()) {
  const text = String(input.text ?? input.body ?? '').trim();
  const from = normalizePhone(input.from ?? input.fromNumber ?? '');
  const to = normalizePhone(input.to ?? input.toNumber ?? '');
  const messageId = String(input.messageId ?? input.id ?? '');
  const receivedAt = Number.isFinite(Number(input.receivedAt)) && Number(input.receivedAt) > 0
    ? Number(input.receivedAt) : now;
  const id = messageId ? provider + ':' + messageId : provider + ':' + from + ':' + receivedAt + ':' + text.slice(0, 32);
  const code = extractCode(text);
  const service = guessService({ from: input.from ?? input.fromNumber ?? '', text });
  return { id, provider, number: to, from, text, messageId, receivedAt, code, service, usedAt: null, expired: false };
}

export function isFresh(message, now = Date.now(), ttlMs = DEFAULT_CODE_TTL_MS) {
  if (!message || !message.code) return false;
  if (message.usedAt) return false;
  return (Number(message.receivedAt) + ttlMs) > now;
}

export function freshness(message, now = Date.now(), ttlMs = DEFAULT_CODE_TTL_MS) {
  if (!message || !message.code) return { state: 'none', msLeft: 0 };
  if (message.usedAt) return { state: 'used', msLeft: 0 };
  const msLeft = Number(message.receivedAt) + ttlMs - now;
  return msLeft > 0 ? { state: 'active', msLeft } : { state: 'expired', msLeft: 0 };
}
