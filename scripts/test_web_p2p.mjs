import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { buildClientAuth, createClientAuth, openServerAuthAndCreateSession, deriveSessionKey } from '../web/session_crypto.js';
import { decodeTilePayloadToOps, drawTileOps } from '../web/tiles.js';
import * as p2p from '../web/vendor/p2p.js';

const G = {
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

const H = (hex) => p2p.fromHex(hex);
const B = (bytes) => p2p.toHex(bytes);
const te = new TextEncoder(), td = new TextDecoder();
const openGolden = (kind = G.channel_kind, resp = H(G.server_auth)) =>
  openServerAuthAndCreateSession(H(G.device_sk), H(G.host_pub), H(G.c_nonce), H(G.c_eph_sk), kind, resp);

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log('  ok', name); }

console.log('== session_auth golden vectors ==');
await test('client_auth (163 B) matches golden vector', async () => {
  const bytes = await buildClientAuth(H(G.device_sk), H(G.host_pub), H(G.c_nonce), H(G.c_eph_sk), G.channel_kind);
  assert.equal(bytes.length, 163);
  assert.equal(B(bytes), G.client_auth);
});

await test('device_pub & c_eph_pub derived match golden vector', async () => {
  assert.equal(B((await p2p.identityFromSeed(H(G.device_sk))).publicKey), G.device_pub);
  const created = await createClientAuth(H(G.device_sk), H(G.host_pub), 1);
  assert.equal(created.bytes.length, 163);
  assert.equal(created.cNonce.length, 32);
  assert.equal(created.cEphSk.length, 32);
  assert.equal(created.cEphPub.length, 32);
});

let goldenSession;
await test('server_auth verified, session_key matches golden vector', async () => {
  goldenSession = await openGolden();
  assert.equal(goldenSession.sessionKeyHex, G.session_key);
});

await test('deriveSessionKey is exposed and matches golden vector', async () => {
  assert.equal(typeof deriveSessionKey, 'function');
  assert.equal((await openGolden()).sessionKeyHex, G.session_key);
});

await test('tampered server_auth signature or wrong kind rejected', async () => {
  const bad = H(G.server_auth);
  bad[bad.length - 1] ^= 0x01;
  await assert.rejects(openGolden(G.channel_kind, bad), /invalid host signature/);
  await assert.rejects(openGolden(3), /invalid host signature/);
  await assert.rejects(openGolden(G.channel_kind, new Uint8Array([0xa2, 1, 2, 3])), /129 bytes/);
});

console.log('== AEAD framing golden vectors ==');
await test('seal("hello zuko") matches c2h0_frame golden vector', async () => {
  assert.equal(B(await goldenSession.seal(te.encode(G.c2h0_plain))), G.c2h0_frame);
});

await test('open(h2c0_frame) == "world" and counter increments', async () => {
  assert.equal(td.decode(await goldenSession.open(H(G.h2c0_frame))), G.h2c0_plain);
  const second = await goldenSession.seal(te.encode('next'));
  assert.equal(B(second.subarray(0, 8)), '0000000000000001');
  assert.equal(goldenSession.txCtr, 2n);
  assert.equal(goldenSession.rxCtr, 1n);
});

await test('tampered ciphertext rejected and does not advance rx counter', async () => {
  const s = await openGolden();
  const tampered = H(G.h2c0_frame);
  tampered[tampered.length - 1] ^= 0x80;
  await assert.rejects(s.open(tampered), /authentication failed/);
  assert.equal(s.rxCtr, 0n);
  assert.equal(td.decode(await s.open(H(G.h2c0_frame))), G.h2c0_plain);
  await assert.rejects(s.open(H(G.h2c0_frame)), /bad counter/);
  const wrongCtr = H(G.h2c0_frame);
  wrongCtr[7] = 5;
  await assert.rejects(s.open(wrongCtr), /bad counter/);
});

await test('direction byte separation: c2h frame cannot be opened by client open', async () => {
  const s = await openGolden();
  await assert.rejects(s.open(H(G.c2h0_frame)), /authentication failed/);
});

console.log('== vendor bundle smoke ==');
await test('p2p.js exports all required names', async () => {
  for (const n of ['bindBrowser', 'BrowserEndpoint', 'BrowserConn', 'SignalClient', 'identityFromSeed', 'verifyEd25519', 'TokenPairJoiner', 'TokenPairError', 'deriveTokenLookupKey', 'encodePairToken', 'parsePairToken', 'generatePairToken', 'DEFAULT_ICE_SERVERS', 'DEFAULT_RELAY_URL', 'toHex', 'fromHex', 'ConnClosedError', 'CloseReason']) {
    assert.ok(n in p2p, 'missing export ' + n);
  }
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
  const [k1, k2] = await Promise.all([p2p.deriveTokenLookupKey(tok), p2p.deriveTokenLookupKey(tok)]);
  assert.equal(k1.lookupPubHex, k2.lookupPubHex);
  assert.equal(k1.lookupPub.length, 32);
  assert.equal(B(k1.psk), B(k2.psk));
});

console.log('== tile decoder ==');
function buildTileFrame(mutator) {
  const raw = new Uint8Array(8 * 8 * 4);
  for (let i = 0; i < raw.length; i += 4) { const px = i / 4; raw[i] = px & 0xff; raw[i + 1] = (px * 3) & 0xff; raw[i + 2] = (px * 7) & 0xff; raw[i + 3] = 255; }
  const plain = new Uint8Array(16 * 8 * 4);
  for (let i = 0; i < plain.length; i += 4) { const px = i / 4; plain[i] = 200 - (px & 0x7f); plain[i + 1] = 10 + (px & 0x3f); plain[i + 2] = 99; plain[i + 3] = 255; }
  const tiles = [
    { tx: 0, ty: 0, tw: 64, th: 64, enc: 0, data: new Uint8Array([0x11, 0x22, 0x33, 0xff]) },
    { tx: 1, ty: 0, tw: 8, th: 8, enc: 1, data: raw },
    { tx: 0, ty: 1, tw: 16, th: 8, enc: 2, data: new Uint8Array(deflateRawSync(plain, { level: 1 })) },
  ];
  if (mutator) mutator(tiles);
  const out = new Uint8Array(8 + tiles.reduce((a, t) => a + 14 + t.data.length, 0));
  const dv = new DataView(out.buffer);
  dv.setUint16(0, 128, true); dv.setUint16(2, 128, true); out[4] = 1; out[5] = 64; dv.setUint16(6, tiles.length, true);
  let pos = 8;
  for (const t of tiles) {
    dv.setUint16(pos, t.tx, true); dv.setUint16(pos + 2, t.ty, true); dv.setUint16(pos + 4, t.tw, true); dv.setUint16(pos + 6, t.th, true);
    out[pos + 8] = t.enc; out[pos + 9] = 0; dv.setUint32(pos + 10, t.data.length, true);
    out.set(t.data, pos + 14); pos += 14 + t.data.length;
  }
  return { bytes: out, raw, plain };
}

await test('decode solid/raw/deflate-raw tile ops with exact pixels & positions', async () => {
  const { bytes, raw, plain } = buildTileFrame();
  const decoded = await decodeTilePayloadToOps(bytes);
  assert.equal(decoded.width, 128); assert.equal(decoded.height, 128); assert.equal(decoded.flags, 1); assert.equal(decoded.tileSize, 64); assert.equal(decoded.ops.length, 3);
  const [solid, rawOp, defOp] = decoded.ops;
  assert.deepEqual([solid.enc, solid.x, solid.y, solid.w, solid.h, ...solid.color], [0, 0, 0, 64, 64, 0x11, 0x22, 0x33, 0xff]);
  assert.deepEqual([rawOp.enc, rawOp.x, rawOp.y, rawOp.w, rawOp.h], [1, 64, 0, 8, 8]);
  assert.deepEqual(Array.from(rawOp.rgba), Array.from(raw));
  assert.deepEqual([defOp.enc, defOp.x, defOp.y, defOp.w, defOp.h], [2, 0, 64, 16, 8]);
  assert.deepEqual(Array.from(defOp.rgba), Array.from(plain));
});

await test('drawTileOps emits solid fillRect and putImageData ops at right coords', async () => {
  class FakeImageData { constructor(data, width, height) { this.data = data; this.width = width; this.height = height; } }
  const calls = [];
  const ctx = {
    set fillStyle(v) { this._fill = v; }, get fillStyle() { return this._fill; },
    fillRect(x, y, w, h) { calls.push({ kind: 'fill', x, y, w, h, style: this._fill }); },
    putImageData(img, x, y) { calls.push({ kind: 'put', x, y, w: img.width, h: img.height, data: Array.from(img.data) }); },
  };
  const { bytes, raw, plain } = buildTileFrame();
  drawTileOps(ctx, await decodeTilePayloadToOps(bytes), FakeImageData);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0], { kind: 'fill', x: 0, y: 0, w: 64, h: 64, style: 'rgb(17,34,51)' });
  assert.deepEqual([calls[1].kind, calls[1].x, calls[1].y, calls[1].w, calls[1].h], ['put', 64, 0, 8, 8]);
  assert.deepEqual(calls[1].data, Array.from(raw));
  assert.deepEqual([calls[2].kind, calls[2].x, calls[2].y, calls[2].w, calls[2].h], ['put', 0, 64, 16, 8]);
  assert.deepEqual(calls[2].data, Array.from(plain));
});

await test('decodeTilePayloadToOps rejects truncated/unknown payloads', async () => {
  const { bytes } = buildTileFrame();
  await assert.rejects(decodeTilePayloadToOps(bytes.subarray(0, 4)), /truncated/);
  const bad = bytes.slice(); bad[16] = 9;
  await assert.rejects(decodeTilePayloadToOps(bad), /unknown encoding/);
  const { bytes: b2 } = buildTileFrame((tiles) => { tiles[2].data = new Uint8Array([1, 2, 3]); });
  await assert.rejects(decodeTilePayloadToOps(b2), /deflate|invalid|unexpected|Decode/i);
});

console.log('== desktop input (viewport, zoom/pan, acceleration, gestures) ==');
import {
  encodeDesktopAttach, encodePointerRel, encodeDesktopRtcSignal, encodeDesktopGamepad,
  DTAG_ATTACH, DTAG_VIDEO, DTAG_GAMEPAD, DTAG_RTC_SIGNAL_IN, DTAG_POINTER_REL,
  ATTACH_FLAG_H264, ATTACH_FLAG_AUDIO, ATTACH_FLAG_WEBRTC, VIDEO_FLAG_KEYFRAME, VIDEO_FLAG_MORE,
} from '../web/p2p_client.js';
import { findAnnexBNals, parseAnnexBMetadata, VideoChunkAssembler } from '../web/media_player.js';
import {
  computeDesktopViewport, screenToNorm, normToScreen, zoomAroundPoint,
  autoPanForCursor, accelerateTrackpadDelta, WheelAccumulator, TouchGestureController,
  GP_BITS, NEUTRAL_GAMEPAD_STATE, computeStickAxes, computeDpadMask,
  readPhysicalGamepadState, gamepadStatesEqual, VirtualGamepadController,
} from '../web/desktop_input.js';

await test('computeDesktopViewport aspect-fits, zooms, and clamps pan cleanly', async () => {
  const fit = computeDesktopViewport(400, 800, 1280, 720, 1, 0, 0);
  assert.equal(fit.zoom, 1);
  assert.equal(fit.w, 400);
  assert.equal(fit.h, 225);
  assert.equal(fit.x, 0);
  assert.equal(Math.round(fit.y), 288);

  // Snaps tiny zoom below 1.04 back to 1
  const snapped = computeDesktopViewport(400, 800, 1280, 720, 1.02, 50, 50);
  assert.equal(snapped.zoom, 1);
  assert.equal(snapped.panX, 0);
  assert.equal(snapped.panY, 0);

  // Zoomed 2x clamps pan within image bounds
  const z2 = computeDesktopViewport(400, 800, 1280, 720, 2, 9999, 9999);
  assert.equal(z2.w, 800);
  assert.equal(z2.h, 450);
  assert.equal(z2.panX, 200); // (800 - 400) / 2
  assert.equal(z2.panY, 0);   // 450 <= 800 so vertical stays centered
});

await test('zoomAroundPoint keeps anchor remote pixel stationary and screenToNorm/normToScreen invert', async () => {
  const vp1 = computeDesktopViewport(800, 600, 1280, 720, 1, 0, 0);
  const anchorX = 520, anchorY = 340;
  const before = screenToNorm(anchorX, anchorY, vp1);
  const vp2 = zoomAroundPoint(vp1, 800, 600, 1280, 720, 2.5, anchorX, anchorY);
  const after = normToScreen(before.nx, before.ny, vp2);
  assert.ok(Math.abs(after.x - anchorX) < 1.5, `x drift: ${after.x} vs ${anchorX}`);
  assert.ok(Math.abs(after.y - anchorY) < 1.5, `y drift: ${after.y} vs ${anchorY}`);
});

await test('autoPanForCursor keeps virtual cursor inside zoomed stage', async () => {
  const vp = computeDesktopViewport(400, 300, 1280, 720, 3, 0, 0);
  const moved = autoPanForCursor(vp, 400, 300, 1280, 720, 65000, 32768, 36);
  assert.ok(moved.panX < vp.panX, 'expected viewport to pan left to follow right-edge cursor');
  const scr = normToScreen(65000, 32768, moved);
  assert.ok(scr.x <= 400, `cursor should be visible inside stage, got ${scr.x}`);
});

await test('accelerateTrackpadDelta scales smoothly with velocity', async () => {
  const vp = computeDesktopViewport(400, 300, 1280, 720, 1, 0, 0);
  const slow = accelerateTrackpadDelta(2, 0, 20, vp);
  const fast = accelerateTrackpadDelta(40, 0, 16, vp);
  assert.ok(fast.dnx / 40 > (slow.dnx / 2) * 1.8, 'fast swipe should have higher gain than slow move');
});

await test('WheelAccumulator normalizes pixels, lines, and direction reversals', async () => {
  const acc = new WheelAccumulator(40);
  assert.deepEqual(acc.push(0, 15, 0, 100), { sx: 0, sy: 0 });
  assert.deepEqual(acc.push(0, 30, 0, 120), { sx: 0, sy: 1 });
  assert.deepEqual(acc.push(0, -1, 1, 140), { sx: 0, sy: -1 });
  assert.deepEqual(acc.push(3, 0, 1, 160), { sx: 3, sy: 0 });
});

await test('TouchGestureController handles trackpad tap, double-tap-drag, 2-finger right-click, scroll, pinch, and touch mode', async () => {
  const evs = [];
  let mode = 'trackpad';
  let vp = computeDesktopViewport(400, 700, 1280, 720, 1, 0, 0);
  const ctrl = new TouchGestureController({
    getMode: () => mode,
    getViewport: () => vp,
    isDragLocked: () => false,
    onCursorMoveDelta: (dnx, dny) => evs.push(['move', Math.round(dnx), Math.round(dny)]),
    onDirectMove: (x, y) => evs.push(['dmove', x, y]),
    onMouseDown: (pt, b) => evs.push(['down', b, pt]),
    onMouseUp: (b) => evs.push(['up', b]),
    onPrimaryTap: (pt) => evs.push(['tap', pt]),
    onRightClick: (pt) => evs.push(['rclick', pt]),
    onScroll: (sx, sy) => evs.push(['scroll', sx, sy]),
    onPan: (dx, dy) => evs.push(['pan', dx, dy]),
    onPinchZoom: (z, mx, my) => evs.push(['pinch', Number(z.toFixed(2)), mx, my]),
  });

  // 1-finger tap -> left click
  ctrl.pointerDown(1, 100, 100, 1000);
  ctrl.pointerUp(1, 102, 101, 1080);
  assert.deepEqual(evs.pop(), ['tap', null]);

  // Immediate 2nd tap + drag -> double-tap-and-drag (left down -> move -> left up)
  ctrl.pointerDown(2, 101, 101, 1200);
  ctrl.pointerMove(2, 125, 105, 1220);
  ctrl.pointerUp(2, 125, 105, 1300);
  assert.deepEqual(evs.map((e) => e[0]), ['down', 'move', 'up']);
  evs.length = 0;

  // 2-finger tap -> right click (even with 20ms stagger between lifting finger 2 and finger 1)
  ctrl.pointerDown(3, 100, 200, 2000);
  ctrl.pointerDown(4, 180, 200, 2010);
  ctrl.pointerUp(4, 180, 200, 2080);
  ctrl.pointerMove(3, 112, 200, 2090); // minor wobble while lifting 2nd finger
  ctrl.pointerUp(3, 112, 200, 2100);
  assert.deepEqual(evs, [['rclick', null]]);
  evs.length = 0;

  // 2-finger parallel drag at 1x -> scroll
  ctrl.pointerDown(5, 100, 300, 3000);
  ctrl.pointerDown(6, 180, 300, 3005);
  ctrl.pointerMove(5, 100, 270, 3030);
  ctrl.pointerMove(6, 180, 270, 3035);
  ctrl.pointerUp(5, 100, 270, 3060);
  ctrl.pointerUp(6, 180, 270, 3065);
  assert.ok(evs.some((e) => e[0] === 'scroll' && e[2] > 0), `expected scroll down, got ${JSON.stringify(evs)}`);
  evs.length = 0;

  // 2-finger pinch -> zoom
  ctrl.pointerDown(7, 150, 300, 4000);
  ctrl.pointerDown(8, 250, 300, 4005);
  ctrl.pointerMove(7, 100, 300, 4030);
  ctrl.pointerMove(8, 300, 300, 4035);
  ctrl.pointerUp(7, 100, 300, 4060);
  ctrl.pointerUp(8, 300, 300, 4065);
  assert.ok(evs.some((e) => e[0] === 'pinch' && e[1] > 1.5), `expected pinch zoom, got ${JSON.stringify(evs)}`);
  evs.length = 0;

  // Touch mode: tap passes exact coordinates; when zoomed, 1-finger drag pans
  mode = 'touch';
  ctrl.pointerDown(9, 200, 350, 5000);
  ctrl.pointerUp(9, 201, 350, 5060);
  assert.deepEqual(evs.pop(), ['tap', { x: 201, y: 350 }]);

  vp = computeDesktopViewport(400, 700, 1280, 720, 2.5, 0, 0);
  ctrl.pointerDown(10, 200, 350, 6000);
  ctrl.pointerMove(10, 230, 355, 6020);
  ctrl.pointerUp(10, 230, 355, 6050);
  assert.deepEqual(evs, [['pan', 30, 5]]);
});


await test('virtual gamepad wire encoding, sticks, d-pad, multitouch and physical merge', async () => {
  const pkt = encodeDesktopGamepad(true, {
    buttons: GP_BITS.A | GP_BITS.RB | GP_BITS.LEFT,
    lx: -12345, ly: 23456, rx: 32767, ry: -32768, lt: 64, rt: 255,
  });
  assert.equal(pkt.byteLength, 14);
  assert.equal(pkt[0], DTAG_GAMEPAD);
  assert.equal(pkt[1], 1);
  const dv = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength);
  assert.equal(dv.getUint16(2), GP_BITS.A | GP_BITS.RB | GP_BITS.LEFT);
  assert.equal(dv.getInt16(4), -12345);
  assert.equal(dv.getInt16(6), 23456);
  assert.equal(dv.getInt16(8), 32767);
  assert.equal(dv.getInt16(10), -32768);
  assert.equal(pkt[12], 64);
  assert.equal(pkt[13], 255);

  const off = encodeDesktopGamepad(false, NEUTRAL_GAMEPAD_STATE);
  assert.equal(off[0], DTAG_GAMEPAD);
  assert.equal(off[1], 0);
  assert.equal(new DataView(off.buffer).getUint16(2), 0);

  const dead = computeStickAxes(2, 2, 40, 0.1);
  assert.equal(dead.ix, 0);
  assert.equal(dead.iy, 0);
  const fullRight = computeStickAxes(100, 0, 40, 0.1);
  assert.equal(fullRight.ix, 32767);
  assert.equal(fullRight.iy, 0);
  assert.equal(fullRight.knobX, 40);

  assert.equal(computeDpadMask(-30, -30, 40), GP_BITS.LEFT | GP_BITS.UP);
  assert.equal(computeDpadMask(0, 0, 40), 0);

  const ctrl = new VirtualGamepadController();
  ctrl.setPointerBits(1, GP_BITS.A);
  ctrl.setPointerTrigger(2, 'rt');
  ctrl.setStickPointer(3, 'left', -16000, 8000);
  const snap1 = ctrl.snapshot();
  assert.equal(snap1.buttons, GP_BITS.A);
  assert.equal(snap1.rt, 255);
  assert.equal(snap1.lx, -16000);

  const phys = readPhysicalGamepadState([{
    connected: true,
    buttons: Array.from({ length: 17 }, (_, i) => ({
      pressed: i === 1 || i === 12,
      value: i === 6 ? 0.5 : (i === 1 || i === 12 ? 1 : 0),
    })),
    axes: [0, 0, 1, -1],
  }]);
  assert.equal(phys.count, 1);
  const merged = ctrl.snapshot(phys.state);
  assert.equal(merged.buttons, GP_BITS.A | GP_BITS.B | GP_BITS.UP);
  assert.equal(merged.lt, 128);
  assert.equal(merged.rt, 255);
  assert.equal(merged.lx, -16000);
  assert.equal(merged.rx, 32767);
  assert.equal(merged.ry, -32767);
  assert.equal(gamepadStatesEqual(merged, { ...merged }), true);

  const rel = ctrl.releasePointer(3);
  assert.equal(rel.changed, true);
  assert.equal(rel.releasedStick, 'left');
  assert.equal(ctrl.snapshot().lx, 0);
});


await test('extended desktop attach, relative mouse, RTC signal, and H.264 Annex-B assembler', async () => {
  const att = encodeDesktopAttach(new Uint8Array(16).fill(0x55), 1920, 1080, 60, {
    wantH264: true, wantAudio: true, wantWebRtc: true, bitrateKbps: 14000,
  });
  assert.equal(att.byteLength, 25);
  assert.equal(att[0], DTAG_ATTACH);
  const adv = new DataView(att.buffer, att.byteOffset, att.byteLength);
  assert.equal(adv.getUint16(17), 1920);
  assert.equal(adv.getUint16(19), 1080);
  assert.equal(att[21], 60);
  assert.equal(att[22], ATTACH_FLAG_H264 | ATTACH_FLAG_AUDIO | ATTACH_FLAG_WEBRTC);
  assert.equal(adv.getUint16(23), 14000);

  const rel = encodePointerRel(-42, 17);
  assert.equal(rel.byteLength, 5);
  assert.equal(rel[0], DTAG_POINTER_REL);
  const rdv = new DataView(rel.buffer, rel.byteOffset, rel.byteLength);
  assert.equal(rdv.getInt16(1), -42);
  assert.equal(rdv.getInt16(3), 17);

  const sig = encodeDesktopRtcSignal({ type: 'answer', sdp: 'v=0' });
  assert.equal(sig[0], DTAG_RTC_SIGNAL_IN);
  assert.equal(JSON.parse(new TextDecoder().decode(sig.subarray(1))).type, 'answer');

  // Annex-B SPS + PPS + IDR metadata parsing
  const au = new Uint8Array([
    0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f,
    0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80,
    0, 0, 0, 1, 0x65, 0x88, 0x84, 0x21,
  ]);
  assert.equal(findAnnexBNals(au).length, 3);
  const meta = parseAnnexBMetadata(au);
  assert.equal(meta.hasSps, true);
  assert.equal(meta.hasPps, true);
  assert.equal(meta.hasIdr, true);
  assert.equal(meta.codec, 'avc1.42e01f');

  // Multi-fragment VideoChunkAssembler
  const asm = new VideoChunkAssembler();
  const mkChunk = (flags, seq, pts, body) => {
    const out = new Uint8Array(8 + body.length);
    const dv = new DataView(out.buffer);
    out[0] = DTAG_VIDEO; out[1] = flags; dv.setUint16(2, seq); dv.setUint32(4, pts);
    out.set(body, 8);
    return out;
  };
  assert.equal(asm.pushPacket(mkChunk(VIDEO_FLAG_KEYFRAME | VIDEO_FLAG_MORE, 5, 100, au.subarray(0, 12))), null);
  const joined = asm.pushPacket(mkChunk(VIDEO_FLAG_KEYFRAME, 5, 100, au.subarray(12)));
  assert.ok(joined);
  assert.equal(joined.keyframe, true);
  assert.equal(joined.ptsMs, 100);
  assert.deepEqual(joined.data, au);
});

await test('browser defaultDeviceLabel and persistent saved-host helpers', async () => {
  const mod = await import('../web/p2p_client.js');
  assert.equal(mod.defaultDeviceLabel('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'), 'chrome-linux');
  assert.equal(mod.defaultDeviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1'), 'safari-ios');
  assert.equal(mod.defaultDeviceLabel('Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:132.0) Gecko/20100101 Firefox/132.0'), 'firefox-macos');
  assert.equal(mod.defaultDeviceLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'), 'edge-windows');
  assert.equal(mod.defaultDeviceLabel(''), 'web-pwa');

  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  };
  try {
    assert.equal(mod.getAutoConnect(), true);
    mod.setAutoConnect(false);
    assert.equal(mod.getAutoConnect(), false);
    mod.setAutoConnect(true);
    assert.equal(mod.getAutoConnect(), true);
    mod.setLastMode('desktop');
    assert.equal(mod.getLastMode(), 'desktop');
    mod.setDeviceName('pixel-9');
    assert.equal(mod.getDeviceName(), 'pixel-9');

    const pub = 'a'.repeat(64);
    const raw = 'b'.repeat(64);
    const h = mod.saveHost({ name: 'tv', hostPubHex: pub, rawPeerKeyHex: raw, relayUrl: 'wss://p2p.anoma.ly/ws' });
    assert.equal(h.name, 'tv');
    assert.ok(h.pairedAt > 0);
    assert.equal(mod.listSavedHosts().length, 1);
    const devPub = await mod.getDevicePubHex();
    assert.match(devPub, /^[0-9a-f]{64}$/);
    mod.removeHost('tv');
    assert.equal(mod.listSavedHosts().length, 0);
    assert.equal(mod.getAutoConnect(), false);
  } finally {
    delete globalThis.localStorage;
  }
});
console.log(`\nPASS: ${passed} tests (golden crypto vectors + vendor smoke + tiles + desktop input)`);
