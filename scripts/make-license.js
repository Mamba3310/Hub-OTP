// Generates check license keys. Usage: node scripts/make-license.js "Acme Corp"
// Emits a signed SWCK2 key (Ed25519, verified offline by shared/checks.js) and a legacy SWCK key.
import { makeLicenseKey, signCheckLicense, LICENSE2_PUBLIC_KEY } from '../shared/checks.js';

// Private signing seed for the SWCK2 keypair. Keep it out of the browser bundle; the
// matching public key is LICENSE2_PUBLIC_KEY in shared/checks.js.
export const LICENSE2_SECRET_SEED = '5bc63ca595944ea5ccdf2b248905a02eb8e464ac61ed08b02990faaec332f449';

export function makeSignedLicenseKey(seed) {
  return signCheckLicense(seed, LICENSE2_SECRET_SEED);
}

if (process.argv[1] && process.argv[1].endsWith('make-license.js')) {
  const seed = process.argv.slice(2).join(' ') || 'SWIFT-RMM';
  const signed = makeSignedLicenseKey(seed);
  if (JSON.stringify(signed.publicKey) !== JSON.stringify(Array.from(LICENSE2_PUBLIC_KEY))) {
    console.error('warning: signing seed does not match LICENSE2_PUBLIC_KEY in shared/checks.js');
  }
  console.log('payload:  ' + signed.payload);
  console.log('signed:   ' + signed.key);
  console.log('legacy:   ' + makeLicenseKey(seed));
}
