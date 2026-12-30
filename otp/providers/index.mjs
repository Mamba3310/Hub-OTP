// Provider registry + small helpers shared by the server.
import * as twilio from './twilio.mjs';
import * as telnyx from './telnyx.mjs';

export const providers = { twilio, telnyx };
export const providerIds = ['twilio', 'telnyx'];

export function getProvider(id) {
  return Object.prototype.hasOwnProperty.call(providers, id) ? providers[id] : null;
}

export function providerStatus(env = {}) {
  const out = {};
  for (const pid of providerIds) {
    out[pid] = { id: pid, name: providers[pid].name, configured: providers[pid].configured(env), missing: providers[pid].missingEnv(env) };
  }
  return out;
}
