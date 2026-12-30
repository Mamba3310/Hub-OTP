// Network helpers shared by the server and tests: MAC normalisation + Wake-on-LAN packet.

export function normalizeMac(mac) {
  const hex = String(mac == null ? '' : mac).replace(/[^0-9a-fA-F]/g, '').toLowerCase();
  if (hex.length !== 12) return null;
  return hex.match(/.{2}/g).join(':');
}

// 6 bytes of 0xFF followed by the target MAC repeated 16 times (102 bytes).
export function buildWolPacket(mac) {
  const norm = normalizeMac(mac);
  if (!norm) return null;
  const target = Buffer.from(norm.split(':').map((b) => parseInt(b, 16)));
  const packet = Buffer.alloc(102, 0xff);
  for (let i = 0; i < 16; i++) target.copy(packet, 6 + i * 6);
  return packet;
}
