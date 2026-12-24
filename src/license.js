'use strict';
/*
 * Activation verification (client side).
 * Asymmetric Ed25519: this app ships ONLY the public key.
 * The private key lives solely in Amr's standalone license-generator.
 * Honest limit: any purely offline client check can be patched by a
 * determined attacker with the binary; this stops casual copying,
 * which is the realistic threat for a shop system.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

function machineId() {
  if (process.env.HAWRS_MACHINE_ID) return process.env.HAWRS_MACHINE_ID.trim().toUpperCase();
  const macs = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const n of list || []) {
      if (!n.internal && n.mac && n.mac !== '00:00:00:00:00:00') macs.push(n.mac);
    }
  }
  macs.sort();
  const raw = [os.hostname(), os.platform(), os.arch(), macs.join(',')].join('|');
  const hash = crypto.createHash('sha256').update(raw).digest('hex').toUpperCase();
  return hash.slice(0, 16).replace(/(.{4})(?=.)/g, '$1-');
}

function publicKeyPem() {
  const p = process.env.HAWRS_PUBLIC_KEY_PATH || path.join(__dirname, 'activation-public-key.pem');
  try { return fs.readFileSync(p, 'utf8'); } catch { return null; }
}

function verifyActivationCode(code, mid) {
  const pem = publicKeyPem();
  if (!pem || !pem.includes('BEGIN PUBLIC KEY')) return false;
  try {
    const sig = Buffer.from(String(code).replace(/\s/g, ''), 'base64url');
    if (sig.length !== 64) return false;
    return crypto.verify(null, Buffer.from('HAWRS-ACTIVATE:' + mid), pem, sig);
  } catch { return false; }
}

module.exports = { machineId, verifyActivationCode };
