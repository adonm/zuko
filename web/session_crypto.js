// Pure WebCrypto zuko `session_auth` handshake + AES-256-GCM counter framing.
// Zero DOM dependencies: importable in browsers and Node >= 22 for tests.
import { identityFromSeed, verifyEd25519, toHex } from './vendor/p2p.js';

const textEnc = new TextEncoder();
const textDec = new TextDecoder('utf-8', { ignoreBOM: true });

// ASN.1 DER prefix for an RFC 8410 X25519 PKCS#8 private key wrapping a 32-byte scalar.
const X25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
]);

const AUTH_C1_DOMAIN = textEnc.encode('zuko-auth-c1');
const AUTH_S1_DOMAIN = textEnc.encode('zuko-auth-s1');
const SESSION_SALT = textEnc.encode('zuko-session-v1');
const KEY_INFO = textEnc.encode('key');
const ZERO_32 = new Uint8Array(32);

export const AUTH_KIND_TERM = 1;
export const AUTH_KIND_DESKTOP = 3;
export const CLIENT_AUTH_LEN = 163;
export const SERVER_AUTH_LEN = 129;
export const MAX_AEAD_FRAME_BYTES = 200_000;
export const MAX_AEAD_WIRE_BYTES = 200_024;

export function bytesToHex(bytes) {
  return toHex(bytes);
}

function concat(...parts) {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function base64UrlToBytes(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length & 3)) & 3);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function requireLen(name, bytes, len) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== len) {
    throw new Error('session_auth: ' + name + ' must be ' + len + ' bytes');
  }
}

async function x25519KeyPair(seed) {
  requireLen('X25519 seed', seed, 32);
  const pkcs8 = new Uint8Array(48);
  pkcs8.set(X25519_PKCS8_PREFIX, 0);
  pkcs8.set(seed, 16);
  try {
    const tmp = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'X25519' }, true, ['deriveBits']);
    const jwk = await crypto.subtle.exportKey('jwk', tmp);
    if (!jwk.x) throw new Error('session_auth: X25519 JWK export missing public key');
    const publicKey = base64UrlToBytes(jwk.x);
    if (publicKey.byteLength !== 32) throw new Error('session_auth: invalid X25519 public key length');
    const privateKey = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'X25519' }, false, ['deriveBits']);
    return { privateKey, publicKey };
  } finally {
    pkcs8.fill(0);
  }
}

async function x25519Shared(privateKey, peerPub) {
  requireLen('X25519 peer public', peerPub, 32);
  let shared;
  try {
    const pub = await crypto.subtle.importKey('raw', peerPub, { name: 'X25519' }, false, []);
    shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'X25519', public: pub }, privateKey, 256));
  } catch {
    throw new Error('session_auth: invalid X25519 public key');
  }
  if (shared.byteLength !== 32 || shared.every((b) => b === 0)) {
    shared.fill(0);
    throw new Error('session_auth: all-zero X25519 shared secret');
  }
  return shared;
}

/** HKDF-SHA256(salt="zuko-session-v1", ikm=dh) -> expand(info, 32). */
export async function deriveSessionKey(dh, hostPub32, devicePub32, hNonce32, cNonce32, kind) {
  requireLen('dh', dh, 32);
  requireLen('host_pub', hostPub32, 32);
  requireLen('device_pub', devicePub32, 32);
  requireLen('h_nonce', hNonce32, 32);
  requireLen('c_nonce', cNonce32, 32);
  const info = concat(KEY_INFO, hostPub32, devicePub32, hNonce32, cNonce32, new Uint8Array([kind & 0xff]));
  const hkdfKey = await crypto.subtle.importKey('raw', dh, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: SESSION_SALT, info },
    hkdfKey,
    256,
  );
  return new Uint8Array(bits);
}

/**
 * Builds the 163-byte `ClientAuth` message:
 *   [0xA1][0x01][kind] || device_pub[32] || c_nonce[32] || c_eph_pub[32] || sig[64]
 */
export async function buildClientAuth(deviceSk32, hostPub32, cNonce32, cEphSk32, kind) {
  requireLen('device_sk', deviceSk32, 32);
  requireLen('host_pub', hostPub32, 32);
  requireLen('c_nonce', cNonce32, 32);
  requireLen('c_eph_sk', cEphSk32, 32);
  const identity = await identityFromSeed(deviceSk32);
  const devicePub = identity.publicKey;
  const eph = await x25519KeyPair(cEphSk32);
  const sigMsg = concat(
    AUTH_C1_DOMAIN,
    hostPub32,
    devicePub,
    cNonce32,
    eph.publicKey,
    new Uint8Array([kind & 0xff]),
  );
  const sig = await identity.sign(sigMsg);
  if (sig.byteLength !== 64) throw new Error('session_auth: Ed25519 signature length mismatch');
  const out = new Uint8Array(CLIENT_AUTH_LEN);
  out[0] = 0xa1;
  out[1] = 0x01;
  out[2] = kind & 0xff;
  let off = 3;
  out.set(devicePub, off); off += 32;
  out.set(cNonce32, off); off += 32;
  out.set(eph.publicKey, off); off += 32;
  out.set(sig, off);
  return out;
}

/** Generates fresh nonce + ephemeral X25519 scalar and returns the ClientAuth bytes. */
export async function createClientAuth(deviceSk32, hostPub32, kind) {
  const cNonce = crypto.getRandomValues(new Uint8Array(32));
  const cEphSk = crypto.getRandomValues(new Uint8Array(32));
  const bytes = await buildClientAuth(deviceSk32, hostPub32, cNonce, cEphSk, kind);
  const eph = await x25519KeyPair(cEphSk);
  return { bytes, cNonce, cEphSk, cEphPub: eph.publicKey };
}

function u64beBytes(n) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, n, false);
  return out;
}

/**
 * Verifies `ServerAuthOk`, derives the session key, and returns counter-based
 * AES-256-GCM `seal`/`open` closures (client sends dir=0x01, receives dir=0x00).
 */
export async function openServerAuthAndCreateSession(deviceSk32, hostPub32, cNonce32, cEphSk32, kind, serverAuthBytes) {
  requireLen('device_sk', deviceSk32, 32);
  requireLen('host_pub', hostPub32, 32);
  requireLen('c_nonce', cNonce32, 32);
  requireLen('c_eph_sk', cEphSk32, 32);
  if (!(serverAuthBytes instanceof Uint8Array) || serverAuthBytes.byteLength !== SERVER_AUTH_LEN) {
    throw new Error('session_auth: ServerAuthOk must be 129 bytes');
  }
  if (serverAuthBytes[0] !== 0xa2) {
    throw new Error('session_auth: expected ServerAuthOk (0xA2)');
  }
  const hNonce = serverAuthBytes.slice(1, 33);
  const hEphPub = serverAuthBytes.slice(33, 65);
  const sig = serverAuthBytes.slice(65, 129);

  const identity = await identityFromSeed(deviceSk32);
  const devicePub = identity.publicKey;
  const cEph = await x25519KeyPair(cEphSk32);
  const cEphPub = cEph.publicKey;

  const sigMsg = concat(
    AUTH_S1_DOMAIN,
    hostPub32,
    devicePub,
    hNonce,
    hEphPub,
    cNonce32,
    cEphPub,
    new Uint8Array([kind & 0xff]),
  );
  const ok = await verifyEd25519(hostPub32, sigMsg, sig);
  if (!ok) throw new Error('session_auth: invalid host signature');

  const dh = await x25519Shared(cEph.privateKey, hEphPub);
  let sessionKey;
  try {
    sessionKey = await deriveSessionKey(dh, hostPub32, devicePub, hNonce, cNonce32, kind);
  } finally {
    dh.fill(0);
  }

  const gcmKey = await crypto.subtle.importKey(
    'raw',
    sessionKey,
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt'],
  );

  let txCtr = 0n;
  let rxCtr = 0n;

  async function seal(plainU8) {
    if (!(plainU8 instanceof Uint8Array)) plainU8 = new Uint8Array(plainU8);
    if (plainU8.byteLength > MAX_AEAD_FRAME_BYTES) {
      throw new Error('session_auth: plaintext exceeds 200000 bytes');
    }
    const ctr = txCtr;
    txCtr = ctr + 1n;
    const iv = new Uint8Array(12);
    iv[0] = 0x5a; iv[1] = 0x4b; iv[2] = 0x55; iv[3] = 0x01;
    new DataView(iv.buffer).setBigUint64(4, ctr, false);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, tagLength: 128 }, gcmKey, plainU8));
    const wire = new Uint8Array(8 + ct.byteLength);
    new DataView(wire.buffer, 0, 8).setBigUint64(0, ctr, false);
    wire.set(ct, 8);
    return wire;
  }

  async function open(wireU8) {
    if (!(wireU8 instanceof Uint8Array)) wireU8 = new Uint8Array(wireU8);
    if (wireU8.byteLength < 8 + 16) throw new Error('session_auth: truncated frame');
    const wireCtr = new DataView(wireU8.buffer, wireU8.byteOffset, wireU8.byteLength).getBigUint64(0, false);
    if (wireCtr !== rxCtr) throw new Error('session_auth: bad counter');
    const iv = new Uint8Array(12);
    iv[0] = 0x5a; iv[1] = 0x4b; iv[2] = 0x55; iv[3] = 0x00;
    new DataView(iv.buffer).setBigUint64(4, wireCtr, false);
    let pt;
    try {
      pt = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv, tagLength: 128 },
          gcmKey,
          wireU8.subarray(8),
        ),
      );
    } catch {
      throw new Error('session_auth: authentication failed');
    }
    rxCtr = wireCtr + 1n;
    return pt;
  }

  return {
    seal,
    open,
    sessionKey,
    sessionKeyHex: toHex(sessionKey),
    get txCtr() { return txCtr; },
    get rxCtr() { return rxCtr; },
  };
}

export { textEnc, textDec, concat };
