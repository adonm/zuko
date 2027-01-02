// Pure WebCrypto zuko `session_auth` handshake + AES-256-GCM counter framing (browser + Node >= 22).
import { identityFromSeed, verifyEd25519, toHex } from './vendor/p2p.js';

const textEnc = new TextEncoder();
const textDec = new TextDecoder('utf-8', { ignoreBOM: true });
const X25519_PKCS8_PREFIX = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20]);
const AUTH_C1 = textEnc.encode('zuko-auth-c1');
const AUTH_S1 = textEnc.encode('zuko-auth-s1');
const SESSION_SALT = textEnc.encode('zuko-session-v1');
const KEY_INFO = textEnc.encode('key');

export const AUTH_KIND_TERM = 1;
export const AUTH_KIND_DESKTOP = 3;
export const CLIENT_AUTH_LEN = 163;
export const SERVER_AUTH_LEN = 129;
export const MAX_AEAD_FRAME_BYTES = 200_000;
export const MAX_AEAD_WIRE_BYTES = 200_024;
export { toHex as bytesToHex, textEnc, textDec };

export function concat(...parts) {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
}

function base64UrlToBytes(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length & 3)) & 3));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function requireLen(name, bytes, len) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== len) {
    throw new Error(`session_auth: ${name} must be ${len} bytes`);
  }
}

function require32(pairs) {
  for (const [name, b] of pairs) requireLen(name, b, 32);
}

async function x25519KeyPair(seed) {
  requireLen('X25519 seed', seed, 32);
  const pkcs8 = concat(X25519_PKCS8_PREFIX, seed);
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
  require32([['dh', dh], ['host_pub', hostPub32], ['device_pub', devicePub32], ['h_nonce', hNonce32], ['c_nonce', cNonce32]]);
  const info = concat(KEY_INFO, hostPub32, devicePub32, hNonce32, cNonce32, new Uint8Array([kind & 0xff]));
  const hkdfKey = await crypto.subtle.importKey('raw', dh, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: SESSION_SALT, info }, hkdfKey, 256));
}

async function clientAuthParts(deviceSk32, hostPub32, cNonce32, cEphSk32, kind) {
  require32([['device_sk', deviceSk32], ['host_pub', hostPub32], ['c_nonce', cNonce32], ['c_eph_sk', cEphSk32]]);
  const [identity, eph] = await Promise.all([identityFromSeed(deviceSk32), x25519KeyPair(cEphSk32)]);
  const sig = await identity.sign(concat(AUTH_C1, hostPub32, identity.publicKey, cNonce32, eph.publicKey, new Uint8Array([kind & 0xff])));
  if (sig.byteLength !== 64) throw new Error('session_auth: Ed25519 signature length mismatch');
  return { bytes: concat(new Uint8Array([0xa1, 0x01, kind & 0xff]), identity.publicKey, cNonce32, eph.publicKey, sig), cEphPub: eph.publicKey };
}

export async function buildClientAuth(deviceSk32, hostPub32, cNonce32, cEphSk32, kind) {
  return (await clientAuthParts(deviceSk32, hostPub32, cNonce32, cEphSk32, kind)).bytes;
}

export async function createClientAuth(deviceSk32, hostPub32, kind) {
  const cNonce = crypto.getRandomValues(new Uint8Array(32));
  const cEphSk = crypto.getRandomValues(new Uint8Array(32));
  const { bytes, cEphPub } = await clientAuthParts(deviceSk32, hostPub32, cNonce, cEphSk, kind);
  return { bytes, cNonce, cEphSk, cEphPub };
}

function aeadIv(dir, ctr) {
  const iv = new Uint8Array(12);
  iv[0] = 0x5a; iv[1] = 0x4b; iv[2] = 0x55; iv[3] = dir;
  new DataView(iv.buffer).setBigUint64(4, ctr, false);
  return iv;
}

/** Verifies `ServerAuthOk`, derives session key, and returns counter-based AES-256-GCM `seal`/`open`. */
export async function openServerAuthAndCreateSession(deviceSk32, hostPub32, cNonce32, cEphSk32, kind, serverAuthBytes) {
  require32([['device_sk', deviceSk32], ['host_pub', hostPub32], ['c_nonce', cNonce32], ['c_eph_sk', cEphSk32]]);
  if (!(serverAuthBytes instanceof Uint8Array) || serverAuthBytes.byteLength !== SERVER_AUTH_LEN) {
    throw new Error('session_auth: ServerAuthOk must be 129 bytes');
  }
  if (serverAuthBytes[0] !== 0xa2) throw new Error('session_auth: expected ServerAuthOk (0xA2)');
  const hNonce = serverAuthBytes.subarray(1, 33);
  const hEphPub = serverAuthBytes.subarray(33, 65);
  const sig = serverAuthBytes.subarray(65, 129);
  const [identity, cEph] = await Promise.all([identityFromSeed(deviceSk32), x25519KeyPair(cEphSk32)]);
  const sigMsg = concat(AUTH_S1, hostPub32, identity.publicKey, hNonce, hEphPub, cNonce32, cEph.publicKey, new Uint8Array([kind & 0xff]));
  if (!(await verifyEd25519(hostPub32, sigMsg, sig))) throw new Error('session_auth: invalid host signature');

  const dh = await x25519Shared(cEph.privateKey, hEphPub);
  let sessionKey;
  try { sessionKey = await deriveSessionKey(dh, hostPub32, identity.publicKey, hNonce, cNonce32, kind); }
  finally { dh.fill(0); }
  const gcmKey = await crypto.subtle.importKey('raw', sessionKey, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);

  let txCtr = 0n, rxCtr = 0n;
  async function seal(plainU8) {
    if (!(plainU8 instanceof Uint8Array)) plainU8 = new Uint8Array(plainU8);
    if (plainU8.byteLength > MAX_AEAD_FRAME_BYTES) throw new Error('session_auth: plaintext exceeds 200000 bytes');
    const ctr = txCtr++;
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: aeadIv(1, ctr), tagLength: 128 }, gcmKey, plainU8));
    const wire = new Uint8Array(8 + ct.byteLength);
    new DataView(wire.buffer, 0, 8).setBigUint64(0, ctr, false);
    wire.set(ct, 8);
    return wire;
  }
  async function open(wireU8) {
    if (!(wireU8 instanceof Uint8Array)) wireU8 = new Uint8Array(wireU8);
    if (wireU8.byteLength < 24) throw new Error('session_auth: truncated frame');
    const wireCtr = new DataView(wireU8.buffer, wireU8.byteOffset, wireU8.byteLength).getBigUint64(0, false);
    if (wireCtr !== rxCtr) throw new Error('session_auth: bad counter');
    let pt;
    try {
      pt = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: aeadIv(0, wireCtr), tagLength: 128 }, gcmKey, wireU8.subarray(8)));
    } catch {
      throw new Error('session_auth: authentication failed');
    }
    rxCtr = wireCtr + 1n;
    return pt;
  }
  return { seal, open, sessionKey, sessionKeyHex: toHex(sessionKey), get txCtr() { return txCtr; }, get rxCtr() { return rxCtr; } };
}
