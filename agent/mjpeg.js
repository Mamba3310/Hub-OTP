// Split a byte stream of concatenated JPEG images into individual frames.
// Handles frames split across arbitrary chunk boundaries.
// Read width/height from a JPEG's SOF marker (best effort, 0 when unknown).
export function jpegDimensions(buf) {
  if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return { width: 0, height: 0 };
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const marker = buf[i + 1];
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    if (i + 3 >= buf.length) break;
    const len = buf.readUInt16BE(i + 2);
    if (len < 2) break;
    i += 2 + len;
  }
  return { width: 0, height: 0 };
}

export function createJpegSplitter(onFrame) {
  let buf = Buffer.alloc(0);
  let started = false;
  return {
    push(chunk) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
      while (true) {
        if (!started) {
          const soi = buf.indexOf(Buffer.from([0xff, 0xd8]));
          if (soi < 0) { buf = buf.subarray(Math.max(0, buf.length - 1)); return; }
          buf = buf.subarray(soi);
          started = true;
        }
        const eoi = buf.indexOf(Buffer.from([0xff, 0xd9]), 2);
        if (eoi < 0) {
          if (buf.length > 8 * 1024 * 1024) { buf = Buffer.alloc(0); started = false; }
          return;
        }
        const frame = Buffer.from(buf.subarray(0, eoi + 2));
        buf = buf.subarray(eoi + 2);
        started = false;
        onFrame(frame);
      }
    },
    reset() { buf = Buffer.alloc(0); started = false; },
  };
}
