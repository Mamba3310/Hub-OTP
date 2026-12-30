// Minimal RFC 6455 WebSocket server on top of node:http upgrades. No dependencies.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 16 * 1024 * 1024;

export function acceptKey(key) {
  return crypto.createHash('sha1').update(String(key) + GUID).digest('base64');
}

export function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode; header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode; header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode; header[1] = 127;
    header.writeUInt32BE(Math.floor(len / 0x100000000), 2);
    header.writeUInt32BE(len >>> 0, 6);
  }
  return Buffer.concat([header, payload]);
}

export class WsConn extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.closed = false;
    this.alive = true;
    this.closeCode = null;
    this.closeReason = '';
    this.transportError = null;
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', (hadError) => { if (hadError && !this.transportError) this.transportError = 'connection reset'; this._finish(); });
    socket.on('error', (e) => { this.transportError = (e && e.code) || 'socket error'; this._finish(); });
  }

  sendText(text) {
    if (this.closed) return;
    this.socket.write(encodeFrame(1, Buffer.from(text, 'utf8')));
  }

  sendJson(obj) {
    this.sendText(JSON.stringify(obj));
  }

  sendBinary(buf) {
    if (this.closed) return;
    this.socket.write(encodeFrame(2, Buffer.isBuffer(buf) ? buf : Buffer.from(buf)));
  }

  get bufferedBytes() { return this.closed ? 0 : (this.socket.writableLength || 0); }

  close(code = 1000) {
    if (this.closed) return;
    if (this.closeCode == null) this.closeCode = code;
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code, 0);
    try { this.socket.write(encodeFrame(8, payload)); } catch { /* ignore */ }
    try { this.socket.end(); } catch { /* ignore */ }
    this._finish();
  }

  _finish() {
    if (this.closed) return;
    this.closed = true;
    if (this.transportError == null && !this.closeCode) this.transportError = 'connection dropped';
    this.emit('close');
  }

  ping() {
    if (!this.closed) { try { this.socket.write(encodeFrame(9, Buffer.alloc(0))); } catch { /* ignore */ } }
  }

  _onData(chunk) {
    // Any bytes from the peer prove the link is alive: on a busy stream (large JPEG frames) the
    // client's pong control frame can sit behind queued video for many seconds, so a pong-only
    // heartbeat would drop healthy streaming connections. Data counts as a heartbeat too.
    if (chunk && chunk.length) this.alive = true;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (true) {
      const frame = this._readFrame();
      if (!frame) break;
      this._dispatch(frame);
    }
  }

  _readFrame() {
    const buf = this.buffer;
    if (buf.length < 2) return null;
    const fin = (buf[0] & 0x80) !== 0;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < 4) return null;
      len = buf.readUInt16BE(2); offset = 4;
    } else if (len === 127) {
      if (buf.length < 10) return null;
      len = buf.readUInt32BE(2) * 0x100000000 + buf.readUInt32BE(6); offset = 10;
    }
    if (len > MAX_PAYLOAD) { this.close(1009); return null; }
    let mask = null;
    if (masked) {
      if (buf.length < offset + 4) return null;
      mask = buf.subarray(offset, offset + 4); offset += 4;
    }
    if (buf.length < offset + len) return null;
    const payload = Buffer.from(buf.subarray(offset, offset + len));
    if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    this.buffer = buf.subarray(offset + len);
    return { fin, opcode, payload };
  }

  _dispatch({ fin, opcode, payload }) {
    if (opcode === 9) { this.socket.write(encodeFrame(10, payload)); return; } // ping → pong
    if (opcode === 10) { this.alive = true; return; }
    if (opcode === 8) {
      // Remember the peer's close code + reason (shows up in the audit log as "code 1006 ...").
      if (payload.length >= 2) {
        this.closeCode = payload.readUInt16BE(0);
        this.closeReason = payload.subarray(2, 162).toString('utf8');
      } else {
        this.closeCode = 1005;
      }
      this.close(this.closeCode || 1000);
      return;
    }
    if (opcode === 1 || opcode === 2) {
      if (fin) this._emitMessage(opcode, payload);
      else { this.fragmentOpcode = opcode; this.fragments = [payload]; }
      return;
    }
    if (opcode === 0 && this.fragmentOpcode) {
      this.fragments.push(payload);
      if (fin) {
        const full = Buffer.concat(this.fragments);
        const op = this.fragmentOpcode;
        this.fragments = []; this.fragmentOpcode = 0;
        this._emitMessage(op, full);
      }
    }
  }

  _emitMessage(opcode, payload) {
    if (opcode === 1) this.emit('message', payload.toString('utf8'));
    else this.emit('binary', payload);
  }
}

export function handleUpgrade(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    socket.destroy();
    return null;
  }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + acceptKey(key) + '\r\n\r\n'
  );
  socket.setNoDelay(true);
  return new WsConn(socket);
}
