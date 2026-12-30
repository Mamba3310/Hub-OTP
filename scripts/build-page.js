// Bundles public/index.html + styles.css + shared modules + app.js into one
// self-contained page (public/standalone.html) for inline embeds / file:// use.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Strip ESM import/export syntax so the modules can share one classic script.
export function flattenModule(src) {
  return src
    .replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^export\s+(?=(const|let|var|function|class)\b)/gm, '');
}

// Conservative JS compactor: drops comments and whitespace that can never change a token.
export function compactJs(src) {
  const out = [];
  const n = src.length;
  let i = 0;
  let prevSig = '';
  let prevWord = '';
  const word = (ch) => /[A-Za-z0-9_$]/.test(ch);
  const regexAfterWord = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
  const regexAfterChar = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '^', '~', '<', '>']);
  while (i < n) {
    const ch = src[i];
    if (ch === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== String.fromCharCode(10)) i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '\x60') {
      const quote = ch;
      out.push(ch); i++;
      while (i < n) {
        const c = src[i];
        if (c === '\\' && i + 1 < n) { out.push(c, src[i + 1]); i += 2; continue; }
        out.push(c); i++;
        if (c === quote) break;
      }
      prevSig = quote; prevWord = '';
      continue;
    }
    if (ch === '/' && (regexAfterChar.has(prevSig) || (prevWord && regexAfterWord.has(prevWord)))) {
      out.push(ch); i++;
      let inClass = false;
      while (i < n) {
        const c = src[i];
        if (c === '\\' && i + 1 < n) { out.push(c, src[i + 1]); i += 2; continue; }
        out.push(c); i++;
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) break;
        else if (c === String.fromCharCode(10)) break;
      }
      while (i < n && word(src[i])) { out.push(src[i]); i++; }
      prevSig = '/'; prevWord = '';
      continue;
    }
    if (ch === ' ' || ch === String.fromCharCode(9) || ch === String.fromCharCode(10) || ch === String.fromCharCode(13)) {
      while (i < n) {
        const c = src[i];
        if (c === ' ' || c === String.fromCharCode(9) || c === String.fromCharCode(10) || c === String.fromCharCode(13)) i++;
        else break;
      }
      const next = i < n ? src[i] : '';
      if (!next) continue;
      const w1 = word(prevSig), w2 = word(next);
      const need =
        (w1 && w2) ||
        (prevSig === '/' && (next === '/' || next === '*')) ||
        ((prevSig === '+' || prevSig === '-') && prevSig === next) ||
        (prevSig === '?' && next === '.') ||
        prevSig === ':' ||
        (prevSig >= '0' && prevSig <= '9' && next === '.');
      if (need) out.push(' ');
      continue;
    }
    out.push(ch);
    if (word(ch)) prevWord = word(prevSig) ? prevWord + ch : ch;
    else prevWord = '';
    prevSig = ch;
    i++;
  }
  return out.join('');
}

// Conservative CSS compactor: drops comments and whitespace around separators while
// keeping descendant-selector spaces, strings and calc() spacing intact.
export function compactCss(src) {
  const s = String(src).replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  const n = s.length;
  let i = 0;
  while (i < n) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      out.push(ch); i++;
      while (i < n) {
        const c = s[i];
        out.push(c); i++;
        if (c === '\\' && i < n) { out.push(s[i]); i++; continue; }
        if (c === q) break;
      }
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      while (i < n && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\r')) i++;
      const prev = out.length ? out[out.length - 1] : '';
      const next = i < n ? s[i] : '';
      if (!prev || !next) continue;
      if ('{};,:>'.indexOf(prev) >= 0 || '{};,:>'.indexOf(next) >= 0) continue;
      out.push(' ');
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join('').replace(/;}/g, '}');
}

const compactHtml = (src) => String(src)
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/\n[ \t]+/g, '\n')
  .replace(/\n{2,}/g, '\n');

const SHARED_FILES = [
  'shared/monitors.js', 'shared/cam.js', 'shared/layout.js', 'shared/roles.js', 'shared/liveface.js',
  'shared/join.js', 'shared/protocol.js', 'shared/telemetry.js', 'shared/transfer.js', 'shared/checks.js',
  'shared/fleet.js', 'shared/campaigns.js',
];

function compactModule(root, rel) {
  const raw = flattenModule(fs.readFileSync(path.join(root, rel), 'utf8'))
    .replace(/^[ \t]+/gm, '').replace(/^\s*\/\/.*$/gm, '').replace(/\n{2,}/g, '\n');
  return compactJs(raw);
}

export function buildStandalone(root = ROOT) {
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  const html = compactHtml(read('public/index.html'));
  const css = compactCss(read('public/styles.css')).replace(/<\/style/gi, '<\\/style');
  const sharedJs = SHARED_FILES.map((rel) => compactModule(root, rel)).join('\n').replace(/<\/script/gi, '<\\/script');
  const appJs = compactModule(root, 'public/app.js').replace(/<\/script/gi, '<\\/script');
  const packed = zlib.gzipSync(Buffer.from(sharedJs, 'utf8'), { level: 9 }).toString('base64');
  const script = '(function () {\n\'use strict\';\n' +
    'const __packed = \'' + packed + '\';\n' +
    'const __app = ' + JSON.stringify(appJs) + ';\n' +
    'async function __start() {\n' +
    '  const bin = atob(__packed);\n' +
    '  const bytes = new Uint8Array(bin.length);\n' +
    '  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);\n' +
    '  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(\'gzip\'));\n' +
    '  const shared = await new Response(stream).text();\n' +
    '  (0, eval)(shared + \'\\n\' + __app);\n' +
    '}\n' +
    '__start().catch((err) => console.error(\'Swift RMM standalone failed to start\', err));\n' +
    '})();\n';

  const linkRe = /<link rel="stylesheet" href="\/styles\.css">/;
  const scriptRe = /<script type="module" src="\/app\.js"><\/script>/;
  if (!linkRe.test(html)) throw new Error('index.html: stylesheet link anchor missing');
  if (!scriptRe.test(html)) throw new Error('index.html: module script anchor missing');
  const out = html
    .replace(linkRe, () => '<style>\n' + css + '</style>')
    .replace(scriptRe, () => '<script>\n' + script + '</script>');
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = buildStandalone();
  const target = path.join(ROOT, 'public/standalone.html');
  fs.writeFileSync(target, out);
  console.log('wrote public/standalone.html (' + Buffer.byteLength(out) + ' bytes)');
}
