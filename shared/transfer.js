// Chunked file pull helpers shared by the agent and console. Zero deps, ESM.

export const PULL_CHUNK = 256 * 1024;

// Slice a buffer for one pull chunk. Returns base64 payload plus continuation info.
export function pullChunk(buffer, offset = 0, maxBytes = PULL_CHUNK) {
  const buf = buffer instanceof Uint8Array ? Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength) : buffer;
  const total = buf.length;
  const start = Math.max(0, Math.min(total, Math.floor(Number(offset) || 0)));
  const size = Math.max(1, Math.floor(Number(maxBytes) || PULL_CHUNK));
  const end = Math.min(total, start + size);
  const slice = buf.subarray(start, end);
  return {
    total, offset: start, nextOffset: end, more: end < total,
    chunkBytes: slice.length, dataB64: slice.toString('base64'),
  };
}

// Decode a base64 chunk into bytes (Uint8Array works in Node and browsers via atob fallback).
export function decodeB64(b64) {
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(String(b64 || ''), 'base64'));
  const bin = atob(String(b64 || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function pullTooLarge(size, maxBytes) {
  return Number.isFinite(maxBytes) && maxBytes > 0 && size > maxBytes;
}
