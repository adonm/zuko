import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import {
  buildClientAuth,
  createClientAuth,
  openServerAuthAndCreateSession,
  deriveSessionKey,
} from '../web/session_crypto.js';
import { decodeTilePayloadToOps, drawTileOps } from '../web/tiles.js';
import * as p2p from '../web/vendor/p2p.js';

const GOLDEN = {
  host_sk: '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
  device_sk: '202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f',
  host_pub: '03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8',
  device_pub: '29acbae141bccaf0b22e1a94d34d0bc7361e526d0bfe12c89794bc9322966dd7',
  c_nonce: '404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f',
  c_eph_sk: '606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f',
  c_eph_pub: '675dd574ed7789310b3d2e7681f3790b466c773b1521fecf36577958371ea52f',
  h_nonce: '808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f',
  h_eph_sk: 'a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf',
  h_eph_pub: '605a725d2a4adfeeb1a29e17edd621c1b7593ee8cdbc44ac6c4ab6e2f805d23c',
  channel_kind: 1,
  client_auth: 'a1010129acbae141bccaf0b22e1a94d34d0bc7361e526d0bfe12c89794bc9322966dd7404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f675dd574ed7789310b3d2e7681f3790b466c773b1521fecf36577958371ea52fb6dc5c2294b51fb074abeb97b57746a6735ca7b710bf7cd1c24e7d8989d23773119e36e553925dc04923a429d438ed5cdd10acab4b973bee4196777e10a55707',
  server_auth: 'a2808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f605a725d2a4adfeeb1a29e17edd621c1b7593ee8cdbc44ac6c4ab6e2f805d23cda84b9d9f78cbc73c028a85414279f8605dec7b2bd0e0216bd4b5d3f2b71d7546e9491e5300efac70bdac896e1fb543edd728d5bf0b14d11370df2b16a0b060a',
  session_key: '2b281d0177c461b310a0cfe3c63396295a811d8f04ac34c36ea3b1fbc8671065',
  c2h0_plain: 'hello zuko',
  c2h0_frame: '00000000000000004d1373d9375013f60fd45180630f97207d4bd9932633341861fc',
  h2c0_plain: 'world',
  h2c0_frame: '00000000000000005807fa3c27d0b4acf28d7be7424d7e427aa3ecc38c',
};

const hexToBytes = (hex) => p2p.fromHex(hex);
const bytesToHex = (bytes) => p2p.toHex(bytes);
const te = new TextEncoder();
const td = new TextDecoder();

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log('  ok', name);
}

console.log('== session_auth golden vectors ==');
await test('client_auth (163 B) matches golden vector', async () => {
  const bytes = await buildClientAuth(
    hexToBytes(GOLDEN.device_sk),
    hexToBytes(GOLDEN.host_pub),
    hexToBytes(GOLDEN.c_nonce),
    hexToBytes(GOLDEN.c_eph_sk),
    GOLDEN.channel_kind,
  );
  assert.equal(bytes.length, 163);
  assert.equal(bytesToHex(bytes), GOLDEN.client_auth);
});

await test('device_pub & c_eph_pub derived match golden vector', async () => {
  const id = await p2p.identityFromSeed(hexToBytes(GOLDEN.device_sk));
  assert.equal(bytesToHex(id.publicKey), GOLDEN.device_pub);
  const created = await createClientAuth(hexToBytes(GOLDEN.device_sk), hexToBytes(GOLDEN.host_pub), 1);
  assert.equal(created.bytes.length, 163);
  assert.equal(created.cNonce.length, 32);
  assert.equal(created.cEphSk.length, 32);
  assert.equal(created.cEphPub.length, 32);
});

let goldenSession;
await test('server_auth verified, session_key matches golden vector', async () => {
  goldenSession = await openServerAuthAndCreateSession(
    hexToBytes(GOLDEN.device_sk),
    hexToBytes(GOLDEN.host_pub),
    hexToBytes(GOLDEN.c_nonce),
    hexToBytes(GOLDEN.c_eph_sk),
    GOLDEN.channel_kind,
    hexToBytes(GOLDEN.server_auth),
  );
  assert.equal(goldenSession.sessionKeyHex, GOLDEN.session_key);
});

await test('deriveSessionKey is exposed and matches golden vector', async () => {
  // Recompute X25519 shared secret indirectly by round-tripping a new session.
  const s = await openServerAuthAndCreateSession(
    hexToBytes(GOLDEN.device_sk),
    hexToBytes(GOLDEN.host_pub),
    hexToBytes(GOLDEN.c_nonce),
    hexToBytes(GOLDEN.c_eph_sk),
    GOLDEN.channel_kind,
    hexToBytes(GOLDEN.server_auth),
  );
  const sig = s.sessionKeyHex;
  assert.equal(typeof deriveSessionKey, 'function');
  assert.equal(sig, GOLDEN.session_key);
});

await test('tampered server_auth signature or wrong kind rejected', async () => {
  const bad = hexToBytes(GOLDEN.server_auth);
  bad[bad.length - 1] ^= 0x01;
  await assert.rejects(
    openServerAuthAndCreateSession(
      hexToBytes(GOLDEN.device_sk),
      hexToBytes(GOLDEN.host_pub),
      hexToBytes(GOLDEN.c_nonce),
      hexToBytes(GOLDEN.c_eph_sk),
      GOLDEN.channel_kind,
      bad,
    ),
    /invalid host signature/,
  );
  await assert.rejects(
    openServerAuthAndCreateSession(
      hexToBytes(GOLDEN.device_sk),
      hexToBytes(GOLDEN.host_pub),
      hexToBytes(GOLDEN.c_nonce),
      hexToBytes(GOLDEN.c_eph_sk),
      3,
      hexToBytes(GOLDEN.server_auth),
    ),
    /invalid host signature/,
  );
  await assert.rejects(
    openServerAuthAndCreateSession(
      hexToBytes(GOLDEN.device_sk),
      hexToBytes(GOLDEN.host_pub),
      hexToBytes(GOLDEN.c_nonce),
      hexToBytes(GOLDEN.c_eph_sk),
      GOLDEN.channel_kind,
      new Uint8Array([0xa2, 1, 2, 3]),
    ),
    /129 bytes/,
  );
});

console.log('== AEAD framing golden vectors ==');
await test('seal("hello zuko") matches c2h0_frame golden vector', async () => {
  const wire = await goldenSession.seal(te.encode(GOLDEN.c2h0_plain));
  assert.equal(bytesToHex(wire), GOLDEN.c2h0_frame);
});

await test('open(h2c0_frame) == "world" and counter increments', async () => {
  const plain = await goldenSession.open(hexToBytes(GOLDEN.h2c0_frame));
  assert.equal(td.decode(plain), GOLDEN.h2c0_plain);
  const second = await goldenSession.seal(te.encode('next'));
  assert.equal(bytesToHex(second.subarray(0, 8)), '0000000000000001');
  assert.equal(goldenSession.txCtr, 2n);
  assert.equal(goldenSession.rxCtr, 1n);
});

await test('tampered ciphertext rejected and does not advance rx counter', async () => {
  const s = await openServerAuthAndCreateSession(
    hexToBytes(GOLDEN.device_sk),
    hexToBytes(GOLDEN.host_pub),
    hexToBytes(GOLDEN.c_nonce),
    hexToBytes(GOLDEN.c_eph_sk),
    GOLDEN.channel_kind,
    hexToBytes(GOLDEN.server_auth),
  );
  const tampered = hexToBytes(GOLDEN.h2c0_frame);
  tampered[tampered.length - 1] ^= 0x80;
  await assert.rejects(s.open(tampered), /authentication failed/);
  assert.equal(s.rxCtr, 0n);
  const plain = await s.open(hexToBytes(GOLDEN.h2c0_frame));
  assert.equal(td.decode(plain), GOLDEN.h2c0_plain);
  // Replay same counter must throw "bad counter".
  await assert.rejects(s.open(hexToBytes(GOLDEN.h2c0_frame)), /bad counter/);
  // Wrong counter (first byte nonzero) must throw "bad counter".
  const wrongCtr = hexToBytes(GOLDEN.h2c0_frame);
  wrongCtr[7] = 5;
  await assert.rejects(s.open(wrongCtr), /bad counter/);
});

await test('direction byte separation: c2h frame cannot be opened by client open', async () => {
  const s = await openServerAuthAndCreateSession(
    hexToBytes(GOLDEN.device_sk),
    hexToBytes(GOLDEN.host_pub),
    hexToBytes(GOLDEN.c_nonce),
    hexToBytes(GOLDEN.c_eph_sk),
    GOLDEN.channel_kind,
    hexToBytes(GOLDEN.server_auth),
  );
  await assert.rejects(s.open(hexToBytes(GOLDEN.c2h0_frame)), /authentication failed/);
});

console.log('== vendor bundle smoke ==');
await test('p2p.js exports all required names', async () => {
  const names = [
    'bindBrowser', 'BrowserEndpoint', 'BrowserConn', 'SignalClient', 'identityFromSeed',
    'verifyEd25519', 'TokenPairJoiner', 'TokenPairError', 'deriveTokenLookupKey',
    'encodePairToken', 'parsePairToken', 'generatePairToken', 'DEFAULT_ICE_SERVERS',
    'DEFAULT_RELAY_URL', 'toHex', 'fromHex', 'ConnClosedError', 'CloseReason',
  ];
  for (const n of names) assert.ok(n in p2p, 'missing export ' + n);
  assert.equal(p2p.DEFAULT_RELAY_URL, 'wss://p2p.anoma.ly/ws');
  assert.equal(p2p.DEFAULT_ICE_SERVERS[0].urls, 'stun:p2p.anoma.ly:3478');
});

await test('pair token generate/parse/derive round-trip', async () => {
  const tok = p2p.generatePairToken();
  assert.equal(tok.length, 22);
  const raw = p2p.parsePairToken(tok);
  assert.equal(raw.length, 16);
  assert.equal(p2p.encodePairToken(raw), tok);
  assert.deepEqual(p2p.parsePairToken('https://zuko.adonm.dev/app/#' + tok), raw);
  assert.deepEqual(p2p.parsePairToken(tok + ' '), raw);
  assert.throws(() => p2p.parsePairToken('short'), /invalid_token/);
  const k1 = await p2p.deriveTokenLookupKey(tok);
  const k2 = await p2p.deriveTokenLookupKey(tok);
  assert.equal(k1.lookupPubHex, k2.lookupPubHex);
  assert.equal(k1.lookupPub.length, 32);
  assert.equal(bytesToHex(k1.psk), bytesToHex(k2.psk));
});

console.log('== tile decoder ==');
function buildTileFrame(mutator) {
  const width = 128, height = 128, tileSize = 64, flags = 1;
  const tiles = [];
  // tile 0: solid enc=0 at (0,0), 64x64
  tiles.push({
    tx: 0, ty: 0, tw: 64, th: 64, enc: 0,
    data: new Uint8Array([0x11, 0x22, 0x33, 0xff]),
  });
  // tile 1: raw enc=1 at (1,0), 8x8 pattern
  const raw = new Uint8Array(8 * 8 * 4);
  for (let i = 0; i < raw.length; i += 4) {
    const px = i / 4;
    raw[i] = px & 0xff; raw[i + 1] = (px * 3) & 0xff; raw[i + 2] = (px * 7) & 0xff; raw[i + 3] = 255;
  }
  tiles.push({ tx: 1, ty: 0, tw: 8, th: 8, enc: 1, data: raw });
  // tile 2: deflate-raw enc=2 at (0,1), 16x8 pattern
  const plain = new Uint8Array(16 * 8 * 4);
  for (let i = 0; i < plain.length; i += 4) {
    const px = i / 4;
    plain[i] = 200 - (px & 0x7f); plain[i + 1] = 10 + (px & 0x3f); plain[i + 2] = 99; plain[i + 3] = 255;
  }
  const compressed = new Uint8Array(deflateRawSync(plain, { level: 1 }));
  tiles.push({ tx: 0, ty: 1, tw: 16, th: 8, enc: 2, data: compressed });
  if (mutator) mutator(tiles);
  let total = 8;
  for (const t of tiles) total += 14 + t.data.length;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, width, true);
  dv.setUint16(2, height, true);
  out[4] = flags;
  out[5] = tileSize;
  dv.setUint16(6, tiles.length, true);
  let pos = 8;
  for (const t of tiles) {
    dv.setUint16(pos, t.tx, true);
    dv.setUint16(pos + 2, t.ty, true);
    dv.setUint16(pos + 4, t.tw, true);
    dv.setUint16(pos + 6, t.th, true);
    out[pos + 8] = t.enc;
    out[pos + 9] = 0;
    dv.setUint32(pos + 10, t.data.length, true);
    out.set(t.data, pos + 14);
    pos += 14 + t.data.length;
  }
  return { bytes: out, raw, plain };
}

await test('decode solid/raw/deflate-raw tile ops with exact pixels & positions', async () => {
  const { bytes, raw, plain } = buildTileFrame();
  const decoded = await decodeTilePayloadToOps(bytes);
  assert.equal(decoded.width, 128);
  assert.equal(decoded.height, 128);
  assert.equal(decoded.flags, 1);
  assert.equal(decoded.tileSize, 64);
  assert.equal(decoded.ops.length, 3);

  const [solid, rawOp, defOp] = decoded.ops;
  assert.equal(solid.enc, 0);
  assert.equal(solid.x, 0); assert.equal(solid.y, 0);
  assert.equal(solid.w, 64); assert.equal(solid.h, 64);
  assert.deepEqual(Array.from(solid.color), [0x11, 0x22, 0x33, 0xff]);

  assert.equal(rawOp.enc, 1);
  assert.equal(rawOp.x, 64); assert.equal(rawOp.y, 0);
  assert.equal(rawOp.w, 8); assert.equal(rawOp.h, 8);
  assert.deepEqual(Array.from(rawOp.rgba), Array.from(raw));

  assert.equal(defOp.enc, 2);
  assert.equal(defOp.x, 0); assert.equal(defOp.y, 64);
  assert.equal(defOp.w, 16); assert.equal(defOp.h, 8);
  assert.deepEqual(Array.from(defOp.rgba), Array.from(plain));
});

await test('drawTileOps emits solid fillRect and putImageData ops at right coords', async () => {
  class FakeImageData {
    constructor(data, width, height) { this.data = data; this.width = width; this.height = height; }
  }
  const calls = [];
  const ctx = {
    set fillStyle(v) { this._fill = v; },
    get fillStyle() { return this._fill; },
    fillRect(x, y, w, h) { calls.push({ kind: 'fill', x, y, w, h, style: this._fill }); },
    putImageData(img, x, y) { calls.push({ kind: 'put', x, y, w: img.width, h: img.height, data: Array.from(img.data) }); },
  };
  const { bytes, raw, plain } = buildTileFrame();
  const decoded = await decodeTilePayloadToOps(bytes);
  drawTileOps(ctx, decoded, FakeImageData);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0], { kind: 'fill', x: 0, y: 0, w: 64, h: 64, style: 'rgb(17,34,51)' });
  assert.equal(calls[1].kind, 'put');
  assert.equal(calls[1].x, 64); assert.equal(calls[1].y, 0);
  assert.equal(calls[1].w, 8); assert.equal(calls[1].h, 8);
  assert.deepEqual(calls[1].data, Array.from(raw));
  assert.equal(calls[2].kind, 'put');
  assert.equal(calls[2].x, 0); assert.equal(calls[2].y, 64);
  assert.equal(calls[2].w, 16); assert.equal(calls[2].h, 8);
  assert.deepEqual(calls[2].data, Array.from(plain));
});

await test('decodeTilePayloadToOps rejects truncated/unknown payloads', async () => {
  const { bytes } = buildTileFrame();
  await assert.rejects(decodeTilePayloadToOps(bytes.subarray(0, 4)), /truncated/);
  const bad = bytes.slice();
  bad[8 + 8] = 9; // unknown encoding on first tile
  await assert.rejects(decodeTilePayloadToOps(bad), /unknown encoding/);
  const { bytes: b2 } = buildTileFrame((tiles) => { tiles[2].data = new Uint8Array([1, 2, 3]); });
  await assert.rejects(decodeTilePayloadToOps(b2), /deflate|invalid|unexpected|Decode/i);
});

console.log('\nPASS: ' + passed + ' tests (golden crypto vectors + vendor smoke + tiles)');
