import { EventEmitter } from 'node:events';

export class FakeConn extends EventEmitter {
  constructor() {
    super();
    this.sent = [];
    this.binaries = [];
    this.closed = false;
  }
  sendJson(obj) { this.sent.push(obj); }
  inject(obj) { this.emit('message', JSON.stringify(obj)); }
  sendBinary(buf) { this.binaries.push(buf); }
  close() { this.closed = true; this.emit('close'); }
  take() { const out = this.sent; this.sent = []; return out; }
  waitFor(type, pred = () => true) {
    return new Promise((resolve, reject) => {
      const check = () => {
        const idx = this.sent.findIndex((m) => m.t === type && pred(m));
        if (idx >= 0) { clearTimeout(timer); resolve(this.sent.splice(idx, 1)[0]); }
      };
      const timer = setTimeout(() => reject(new Error('timed out waiting for ' + type)), 2000);
      this.on('sent', check);
      check();
    });
  }
}
// Patch sendJson to notify waiters.
const origSend = FakeConn.prototype.sendJson;
FakeConn.prototype.sendJson = function (obj) { origSend.call(this, obj); this.emit('sent', obj); };
