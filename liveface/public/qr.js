// Minimal QR Code encoder (byte mode, ECC level M, versions 1-40).
// Pure ES module: encodeQR(text) -> { version, size, modules[][] } ; no dependencies.

const ECC_PER_BLOCK_M = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28];
const NUM_BLOCKS_M = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 27, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49];
const FORMAT_BITS_M = 0; // ECC level M format bits
const MAX_VERSION = 40;

function numRawDataModules(ver) {
  let result = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const numAlign = Math.floor(ver / 7) + 2;
    result -= (25 * numAlign - 10) * numAlign - 55;
    if (ver >= 7) result -= 36;
  }
  return result;
}

function numDataCodewords(ver) {
  return Math.floor(numRawDataModules(ver) / 8) - ECC_PER_BLOCK_M[ver] * NUM_BLOCKS_M[ver];
}

function alignmentPositions(ver) {
  if (ver === 1) return [];
  const numAlign = Math.floor(ver / 7) + 2;
  const step = Math.floor((ver * 8 + numAlign * 3 + 5) / (numAlign * 4 - 4)) * 2;
  const result = [6];
  for (let pos = ver * 4 + 10; result.length < numAlign; pos -= step) result.splice(1, 0, pos);
  return result;
}

function gfMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11D);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xFF;
}

function rsDivisor(degree) {
  const result = new Array(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = gfMul(result[j], root);
      if (j + 1 < result.length) result[j] ^= result[j + 1];
    }
    root = gfMul(root, 0x02);
  }
  return result;
}

function rsRemainder(data, divisor) {
  const result = new Array(divisor.length).fill(0);
  for (const b of data) {
    const factor = b ^ result.shift();
    result.push(0);
    for (let i = 0; i < divisor.length; i++) result[i] ^= gfMul(divisor[i], factor);
  }
  return result;
}

function utf8Bytes(str) {
  const out = [];
  const s = String(str == null ? '' : str);
  for (let i = 0; i < s.length; i++) {
    let c = s.codePointAt(i);
    if (c > 0xFFFF) i++;
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F));
    else if (c < 0x10000) out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
    else out.push(0xF0 | (c >> 18), 0x80 | ((c >> 12) & 0x3F), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
  }
  return out;
}

function chooseVersion(byteLen) {
  for (let ver = 1; ver <= MAX_VERSION; ver++) {
    const countBits = ver <= 9 ? 8 : 16;
    const capacityBits = numDataCodewords(ver) * 8;
    if (4 + countBits + byteLen * 8 <= capacityBits) return ver;
  }
  return 0;
}

function buildDataCodewords(bytes, ver) {
  const bits = [];
  const push = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  push(0b0100, 4); // byte mode
  push(bytes.length, ver <= 9 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  const capacity = numDataCodewords(ver) * 8;
  push(0, Math.min(4, capacity - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    out.push(v);
  }
  for (let pad = 0xEC; out.length < capacity / 8; pad ^= 0xEC ^ 0x11) out.push(pad);
  return out;
}

function addEccAndInterleave(data, ver) {
  const numBlocks = NUM_BLOCKS_M[ver];
  const blockEccLen = ECC_PER_BLOCK_M[ver];
  const rawCodewords = Math.floor(numRawDataModules(ver) / 8);
  const numShortBlocks = numBlocks - rawCodewords % numBlocks;
  const shortBlockLen = Math.floor(rawCodewords / numBlocks);
  const blocks = [];
  let k = 0;
  for (let i = 0; i < numBlocks; i++) {
    const datLen = shortBlockLen - blockEccLen + (i < numShortBlocks ? 0 : 1);
    const dat = data.slice(k, k + datLen);
    k += datLen;
    const ecc = rsRemainder(dat, rsDivisor(blockEccLen));
    if (i < numShortBlocks) dat.push(0); // placeholder for even interleaving
    blocks.push(dat.concat(ecc));
  }
  const result = [];
  for (let i = 0; i < shortBlockLen + 1; i++) {
    for (let j = 0; j < numBlocks; j++) {
      if (i !== shortBlockLen - blockEccLen || j >= numShortBlocks) result.push(blocks[j][i]);
    }
  }
  return result;
}

function bitAt(x, i) { return ((x >>> i) & 1) !== 0; }

class Grid {
  constructor(size) {
    this.size = size;
    this.modules = Array.from({ length: size }, () => new Array(size).fill(false));
    this.func = Array.from({ length: size }, () => new Array(size).fill(false));
  }
  setFunc(x, y, dark) {
    if (x < 0 || y < 0 || x >= this.size || y >= this.size) return;
    this.modules[y][x] = dark;
    this.func[y][x] = true;
  }
  drawFinder(cx, cy) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        this.setFunc(cx + dx, cy + dy, dist !== 2 && dist !== 4);
      }
    }
  }
  drawAlignment(cx, cy) {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        this.setFunc(cx + dx, cy + dy, dist !== 1);
      }
    }
  }
  drawFormatBits(mask) {
    const data = (FORMAT_BITS_M << 3) | mask;
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits = ((data << 10) | rem) ^ 0x5412;
    for (let i = 0; i <= 5; i++) this.setFunc(8, i, bitAt(bits, i));
    this.setFunc(8, 7, bitAt(bits, 6));
    this.setFunc(8, 8, bitAt(bits, 7));
    this.setFunc(7, 8, bitAt(bits, 8));
    for (let i = 9; i < 15; i++) this.setFunc(14 - i, 8, bitAt(bits, i));
    for (let i = 0; i < 8; i++) this.setFunc(this.size - 1 - i, 8, bitAt(bits, i));
    for (let i = 8; i < 15; i++) this.setFunc(8, this.size - 15 + i, bitAt(bits, i));
    this.setFunc(8, this.size - 8, true);
  }
  drawVersion(ver) {
    if (ver < 7) return;
    let rem = ver;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
    const bits = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = bitAt(bits, i);
      const a = this.size - 11 + i % 3;
      const b = Math.floor(i / 3);
      this.setFunc(a, b, dark);
      this.setFunc(b, a, dark);
    }
  }
}

function drawFunctionPatterns(grid, ver, mask) {
  const size = grid.size;
  for (let i = 0; i < size; i++) {
    grid.setFunc(6, i, i % 2 === 0);
    grid.setFunc(i, 6, i % 2 === 0);
  }
  grid.drawFinder(3, 3);
  grid.drawFinder(size - 4, 3);
  grid.drawFinder(3, size - 4);
  const align = alignmentPositions(ver);
  for (let i = 0; i < align.length; i++) {
    for (let j = 0; j < align.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)) continue;
      grid.drawAlignment(align[i], align[j]);
    }
  }
  grid.drawFormatBits(mask);
  grid.drawVersion(ver);
}

function drawCodewords(grid, codewords) {
  const size = grid.size;
  let bitIndex = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!grid.func[y][x] && bitIndex < codewords.length * 8) {
          grid.modules[y][x] = bitAt(codewords[bitIndex >>> 3], 7 - (bitIndex & 7));
          bitIndex++;
        }
      }
    }
  }
}

function maskBit(mask, x, y) {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5: return (x * y) % 2 + (x * y) % 3 === 0;
    case 6: return ((x * y) % 2 + (x * y) % 3) % 2 === 0;
    case 7: return ((x + y) % 2 + (x * y) % 3) % 2 === 0;
    default: return false;
  }
}

function applyMask(grid, mask) {
  const size = grid.size;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!grid.func[y][x] && maskBit(mask, x, y)) grid.modules[y][x] = !grid.modules[y][x];
    }
  }
}

function penaltyScore(modules) {
  const size = modules.length;
  let result = 0;
  // Rule 1: runs of 5+ same-colour modules in rows/cols
  for (let pass = 0; pass < 2; pass++) {
    for (let a = 0; a < size; a++) {
      let runColor = false, runLen = 0;
      for (let b = 0; b < size; b++) {
        const dark = pass === 0 ? modules[a][b] : modules[b][a];
        if (b === 0 || dark !== runColor) { runColor = dark; runLen = 1; }
        else { runLen++; if (runLen === 5) result += 3; else if (runLen > 5) result += 1; }
      }
    }
  }
  // Rule 2: 2x2 blocks
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const c = modules[y][x];
      if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) result += 3;
    }
  }
  // Rule 3: finder-like patterns 1:1:3:1:1 with 4 light modules
  const patternA = [true, false, true, true, true, false, true, false, false, false, false];
  const patternB = [false, false, false, false, true, false, true, true, true, false, true];
  const matches = (get) => {
    let n = 0;
    for (let i = 0; i <= size - 11; i++) {
      let okA = true, okB = true;
      for (let k = 0; k < 11; k++) {
        if (get(i + k) !== patternA[k]) okA = false;
        if (get(i + k) !== patternB[k]) okB = false;
      }
      if (okA || okB) n += 40;
    }
    return n;
  };
  for (let y = 0; y < size; y++) result += matches((x) => modules[y][x]);
  for (let x = 0; x < size; x++) result += matches((y) => modules[y][x]);
  // Rule 4: balance
  let dark = 0;
  for (const row of modules) for (const m of row) if (m) dark++;
  const percent = (dark * 100) / (size * size);
  result += Math.floor(Math.abs(percent - 50) / 5) * 10;
  return result;
}

export function encodeQR(text) {
  const bytes = utf8Bytes(text);
  const ver = chooseVersion(bytes.length);
  if (!ver) throw new Error('Text is too long for a QR code');
  const size = ver * 4 + 17;
  const data = buildDataCodewords(bytes, ver);
  const codewords = addEccAndInterleave(data, ver);
  let best = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const grid = new Grid(size);
    drawFunctionPatterns(grid, ver, mask);
    drawCodewords(grid, codewords);
    applyMask(grid, mask);
    const score = penaltyScore(grid.modules);
    if (score < bestScore) { bestScore = score; best = { modules: grid.modules.map((r) => r.slice()), mask }; }
  }
  return { version: ver, size, mask: best.mask, modules: best.modules };
}

export function qrCapacity(ver) {
  return ver >= 1 && ver <= MAX_VERSION ? numDataCodewords(ver) : 0;
}

// Draw a QR matrix onto a 2D canvas with a 4-module quiet zone.
export function drawQRCanvas(canvas, text, { padding = 4, dark = '#0b0e13', light = '#ffffff' } = {}) {
  const qr = encodeQR(text);
  const total = qr.size + padding * 2;
  const cell = Math.max(1, Math.floor((canvas.width || 240) / total));
  const px = cell * total;
  if (canvas.width !== px) canvas.width = px;
  if (canvas.height !== px) canvas.height = px;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = light;
  ctx.fillRect(0, 0, px, px);
  ctx.fillStyle = dark;
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (qr.modules[y][x]) ctx.fillRect((x + padding) * cell, (y + padding) * cell, cell, cell);
    }
  }
  return qr;
}
