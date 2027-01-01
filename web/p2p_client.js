// Zuko P2P browser transport: device identity, saved hosts, pairing, terminal & desktop channels.
// Uses the vendored blood-p2p browser SDK and pure WebCrypto session_crypto.js.
import {
  bindBrowser,
  identityFromSeed,
  TokenPairJoiner,
  deriveTokenLookupKey,
  DEFAULT_ICE_SERVERS,
  DEFAULT_RELAY_URL,
  toHex,
  fromHex,
} from './vendor/p2p.js';
import {
  createClientAuth,
  openServerAuthAndCreateSession,
  MAX_AEAD_WIRE_BYTES,
  AUTH_KIND_TERM,
  AUTH_KIND_DESKTOP,
  textEnc,
  textDec,
} from './session_crypto.js';
import { decodeTilePayloadToOps } from './tiles.js';

// ---- Terminal Frame tags (must match pkg/zuko/wire.blood) ----
export const TAG_DATA = 0x00;
export const TAG_RESIZE = 0x01;
export const TAG_PING = 0x04;
export const TAG_PONG = 0x05;
export const TAG_ERROR = 0x09;
export const TAG_RESUME = 0x0e;
export const TAG_RESUMED = 0x0f;
export const TAG_TAKEOVER = 0x10;
export const TAG_OWNERSHIP = 0x11;
export const TAG_DATA_CHUNK = 0x12;
export const RESUME_MODE_REHYDRATE = 1;

// ---- Desktop binary message tags ----
export const DTAG_INFO = 0x20;
export const DTAG_STATUS = 0x22;
export const DTAG_TILES = 0x24;
export const DTAG_ATTACH = 0x30;
export const DTAG_POINTER_MOVE = 0x31;
export const DTAG_POINTER_BTN = 0x32;
export const DTAG_POINTER_SCROLL = 0x33;
export const DTAG_KEY = 0x34;
export const DTAG_KEYFRAME = 0x35;

export const PROTOCOL_PAIR = 'zuko-pair/1';
export const PROTOCOL_WEB = 'zuko-web/1';

const STORAGE_DEVICE_SEED = 'zuko.device_seed.v1';
const STORAGE_HOSTS = 'zuko.hosts.v1';
const STORAGE_LAST_HOST = 'zuko.last_host.v1';
const STORAGE_TURN = 'zuko.turn.v1';

const ZERO_16 = new Uint8Array(16);
const textEncLocal = textEnc;
const textDecLocal = textDec;

export function randomBytes(n) {
  return crypto.getRandomValues(new Uint8Array(n));
}

export function bytesToHex(bytes) {
  return toHex(bytes);
}

export function hexToBytes(hex) {
  return fromHex(hex);
}

function readJson(key, fallback) {
  try {
    if (typeof localStorage === 'undefined') return fallback;
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const val = JSON.parse(raw);
    return val == null ? fallback : val;
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function queryParam(name) {
  try {
    if (typeof location === 'undefined') return '';
    return new URLSearchParams(location.search).get(name) || '';
  } catch {
    return '';
  }
}

// ---- Device identity ----

export function getOrCreateDeviceSeed() {
  try {
    if (typeof localStorage !== 'undefined') {
      const existing = localStorage.getItem(STORAGE_DEVICE_SEED);
      if (existing && /^[0-9a-f]{64}$/i.test(existing)) return fromHex(existing.toLowerCase());
    }
  } catch {}
  const seed = randomBytes(32);
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_DEVICE_SEED, toHex(seed));
  } catch {}
  return seed;
}

export function defaultDeviceLabel() {
  try {
    const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
    if (/iPhone|iPad|iPod/i.test(ua)) return 'ios-pwa';
    if (/Android/i.test(ua)) return 'android-pwa';
  } catch {}
  return 'web-pwa';
}

export function sanitizeLabel(value, maxLen = 64) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, maxLen);
}

export function sanitizeHostName(value) {
  return sanitizeLabel(value, 48);
}

// ---- Relay / ICE / TURN config ----

export function getRelayUrl() {
  const q = queryParam('relay');
  if (q && /^wss?:\/\//i.test(q)) return q;
  return DEFAULT_RELAY_URL;
}

export function getTurnConfig() {
  let cfg = readJson(STORAGE_TURN, null);
  const qUrl = queryParam('turn');
  if (qUrl && /^(turn|turns|stun|stuns):/i.test(qUrl)) {
    cfg = {
      url: qUrl,
      username: queryParam('turnUser') || '',
      credential: queryParam('turnPass') || '',
    };
    writeJson(STORAGE_TURN, cfg);
  }
  if (!cfg || typeof cfg !== 'object' || !cfg.url) return null;
  return {
    url: String(cfg.url),
    username: String(cfg.username || ''),
    credential: String(cfg.credential || ''),
  };
}

export function setTurnConfig(cfg) {
  if (!cfg || !cfg.url || !String(cfg.url).trim()) {
    try {
      if (typeof localStorage !== 'undefined') localStorage.removeItem(STORAGE_TURN);
    } catch {}
    return;
  }
  writeJson(STORAGE_TURN, {
    url: String(cfg.url).trim(),
    username: String(cfg.username || '').trim(),
    credential: String(cfg.credential || ''),
  });
}

export function getIceServers() {
  const servers = DEFAULT_ICE_SERVERS.map((s) => ({ urls: s.urls }));
  const turn = getTurnConfig();
  if (turn && turn.url) {
    const entry = { urls: turn.url };
    if (turn.username) entry.username = turn.username;
    if (turn.credential) entry.credential = turn.credential;
    servers.push(entry);
  }
  return servers;
}

// ---- Saved hosts ----

function normalizeHost(h) {
  return {
    name: String(h.name),
    hostPubHex: String(h.hostPubHex).toLowerCase(),
    rawPeerKeyHex: String(h.rawPeerKeyHex).toLowerCase(),
    relayUrl: typeof h.relayUrl === 'string' && h.relayUrl ? h.relayUrl : DEFAULT_RELAY_URL,
    resumeTokenHex: /^[0-9a-f]{32}$/i.test(String(h.resumeTokenHex || ''))
      ? String(h.resumeTokenHex).toLowerCase()
      : toHex(randomBytes(16)),
    lastUsed: Number(h.lastUsed) || 0,
  };
}

function isValidHostRecord(h) {
  return (
    h && typeof h === 'object' &&
    typeof h.name === 'string' && h.name.length > 0 &&
    /^[0-9a-f]{64}$/i.test(String(h.hostPubHex || '')) &&
    /^[0-9a-f]{64}$/i.test(String(h.rawPeerKeyHex || ''))
  );
}

export function listSavedHosts() {
  const map = readJson(STORAGE_HOSTS, {});
  if (!map || typeof map !== 'object') return [];
  return Object.values(map)
    .filter(isValidHostRecord)
    .map(normalizeHost)
    .sort((a, b) => (b.lastUsed - a.lastUsed) || a.name.localeCompare(b.name));
}

export function getHostByName(name) {
  return listSavedHosts().find((h) => h.name === name) || null;
}

export function getLastHostName() {
  try {
    if (typeof localStorage === 'undefined') return '';
    return localStorage.getItem(STORAGE_LAST_HOST) || '';
  } catch {
    return '';
  }
}

export function setLastHostName(name) {
  try {
    if (typeof localStorage === 'undefined') return;
    if (name) localStorage.setItem(STORAGE_LAST_HOST, name);
    else localStorage.removeItem(STORAGE_LAST_HOST);
  } catch {}
}

export function saveHost(input) {
  const map = readJson(STORAGE_HOSTS, {});
  const hosts = map && typeof map === 'object' ? map : {};
  const hostPubHex = String(input.hostPubHex || '').toLowerCase();
  const rawPeerKeyHex = String(input.rawPeerKeyHex || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hostPubHex) || !/^[0-9a-f]{64}$/.test(rawPeerKeyHex)) {
    throw new Error('Cannot save host: invalid host keys');
  }
  let name = sanitizeHostName(input.name) || hostPubHex.slice(0, 8);
  const atName = hosts[name];
  if (atName && isValidHostRecord(atName) && String(atName.hostPubHex).toLowerCase() !== hostPubHex) {
    name = name.slice(0, 40) + '-' + hostPubHex.slice(0, 4);
  }
  for (const [k, v] of Object.entries(hosts)) {
    if (k !== name && v && String(v.hostPubHex || '').toLowerCase() === hostPubHex) delete hosts[k];
  }
  const host = normalizeHost({
    name,
    hostPubHex,
    rawPeerKeyHex,
    relayUrl: input.relayUrl || getRelayUrl(),
    resumeTokenHex: input.resumeTokenHex,
    lastUsed: input.lastUsed || Date.now(),
  });
  hosts[name] = host;
  writeJson(STORAGE_HOSTS, hosts);
  return host;
}

export function touchHost(name) {
  const map = readJson(STORAGE_HOSTS, {});
  if (!map || typeof map !== 'object' || !map[name]) return;
  map[name].lastUsed = Date.now();
  writeJson(STORAGE_HOSTS, map);
}

export function removeHost(name) {
  const map = readJson(STORAGE_HOSTS, {});
  if (!map || typeof map !== 'object') return;
  delete map[name];
  writeJson(STORAGE_HOSTS, map);
  if (getLastHostName() === name) setLastHostName('');
}

// ---- Frame codecs (terminal) ----

export function encodeFrame(tag, payload = new Uint8Array(0)) {
  const len = payload.byteLength;
  if (len > 0xffff) throw new RangeError('frame payload exceeds 65535 bytes');
  const frame = new Uint8Array(3 + len);
  frame[0] = tag & 0xff;
  frame[1] = (len >>> 8) & 0xff;
  frame[2] = len & 0xff;
  frame.set(payload, 3);
  return frame;
}

export function decodeFrames(buf) {
  const frames = [];
  let off = 0;
  while (off + 3 <= buf.length) {
    const tag = buf[off];
    const len = (buf[off + 1] << 8) | buf[off + 2];
    if (off + 3 + len > buf.length) break;
    frames.push({ tag, payload: buf.subarray(off + 3, off + 3 + len) });
    off += 3 + len;
  }
  return { frames, consumed: off };
}

export function encodeDataChunks(bytes) {
  const chunks = [];
  for (let off = 0; off < bytes.length; off += 32768) {
    chunks.push(encodeFrame(TAG_DATA, bytes.subarray(off, off + 32768)));
  }
  return chunks;
}

export function encodeResume(token16, lastOffset, cols, rows, pxW, pxH, passive) {
  if (!(token16 instanceof Uint8Array) || token16.byteLength !== 16) {
    throw new Error('resume token must be 16 bytes');
  }
  const payload = new Uint8Array(33);
  payload.set(token16, 0);
  const dv = new DataView(payload.buffer);
  dv.setBigUint64(16, BigInt(lastOffset), false);
  dv.setUint16(24, cols, false);
  dv.setUint16(26, rows, false);
  dv.setUint16(28, pxW, false);
  dv.setUint16(30, pxH, false);
  payload[32] = passive ? 1 : 0;
  return encodeFrame(TAG_RESUME, payload);
}

export function encodeTakeover(cols, rows, pxW, pxH) {
  const payload = new Uint8Array(8);
  const dv = new DataView(payload.buffer);
  dv.setUint16(0, cols, false);
  dv.setUint16(2, rows, false);
  dv.setUint16(4, pxW, false);
  dv.setUint16(6, pxH, false);
  return encodeFrame(TAG_TAKEOVER, payload);
}

export function encodeResize(cols, rows, pxW, pxH) {
  const payload = new Uint8Array(8);
  const dv = new DataView(payload.buffer);
  dv.setUint16(0, cols, false);
  dv.setUint16(2, rows, false);
  dv.setUint16(4, pxW, false);
  dv.setUint16(6, pxH, false);
  return encodeFrame(TAG_RESIZE, payload);
}

export function encodePing(payload = new Uint8Array(8)) {
  return encodeFrame(TAG_PING, payload);
}

// ---- Desktop message encoders ----

export function encodeDesktopAttach(token16, maxW, maxH, fps) {
  const out = new Uint8Array(22);
  out[0] = DTAG_ATTACH;
  if (token16 instanceof Uint8Array && token16.byteLength === 16) out.set(token16, 1);
  else out.set(ZERO_16, 1);
  const dv = new DataView(out.buffer);
  dv.setUint16(17, Math.max(1, Math.min(65535, maxW | 0)), false);
  dv.setUint16(19, Math.max(1, Math.min(65535, maxH | 0)), false);
  out[21] = Math.max(1, Math.min(255, fps | 0));
  return out;
}

export function encodePointerMove(nx, ny) {
  const out = new Uint8Array(5);
  out[0] = DTAG_POINTER_MOVE;
  const dv = new DataView(out.buffer);
  dv.setUint16(1, Math.max(0, Math.min(65535, nx | 0)), false);
  dv.setUint16(3, Math.max(0, Math.min(65535, ny | 0)), false);
  return out;
}

export function encodePointerBtn(nx, ny, button, pressed) {
  const out = new Uint8Array(7);
  out[0] = DTAG_POINTER_BTN;
  const dv = new DataView(out.buffer);
  dv.setUint16(1, Math.max(0, Math.min(65535, nx | 0)), false);
  dv.setUint16(3, Math.max(0, Math.min(65535, ny | 0)), false);
  out[5] = button & 0xff;
  out[6] = pressed ? 1 : 0;
  return out;
}

export function encodePointerScroll(dx, dy) {
  const out = new Uint8Array(5);
  out[0] = DTAG_POINTER_SCROLL;
  const dv = new DataView(out.buffer);
  dv.setInt16(1, Math.max(-32768, Math.min(32767, dx | 0)), false);
  dv.setInt16(3, Math.max(-32768, Math.min(32767, dy | 0)), false);
  return out;
}

export function encodeDesktopKey(keysym, pressed) {
  const out = new Uint8Array(6);
  out[0] = DTAG_KEY;
  const dv = new DataView(out.buffer);
  dv.setUint32(1, (keysym >>> 0), false);
  out[5] = pressed ? 1 : 0;
  return out;
}

export function encodeKeyframeRequest() {
  return new Uint8Array([DTAG_KEYFRAME]);
}

export function keyToX11Keysym(key) {
  const special = {
    Backspace: 0xff08, Tab: 0xff09, Enter: 0xff0d, Escape: 0xff1b,
    Delete: 0xffff, Home: 0xff50, ArrowLeft: 0xff51, ArrowUp: 0xff52,
    ArrowRight: 0xff53, ArrowDown: 0xff54, PageUp: 0xff55, PageDown: 0xff56,
    End: 0xff57, Insert: 0xff63, Shift: 0xffe1, Control: 0xffe3,
    Alt: 0xffe9, Meta: 0xffeb, Super: 0xffeb,
    F1: 0xffbe, F2: 0xffbf, F3: 0xffc0, F4: 0xffc1, F5: 0xffc2, F6: 0xffc3,
    F7: 0xffc4, F8: 0xffc5, F9: 0xffc6, F10: 0xffc7, F11: 0xffc8, F12: 0xffc9,
  };
  if (special[key] !== undefined) return special[key];
  if (key && key.length === 1) {
    const cp = key.codePointAt(0);
    if (cp >= 0x20 && cp <= 0x7e) return cp;
    return 0x01000000 | cp;
  }
  return 0;
}

// Strips ESC, C0/C1 control chars (preserving \t, \n, \r), DEL, and Unicode BiDi overrides/isolates
// to prevent escape-sequence injection and Trojan-Source spoofing on paste.
export function sanitizePasteText(str) {
  let out = '';
  for (const ch of String(str || '')) {
    const cp = ch.codePointAt(0);
    if (cp === 0x09 || cp === 0x0a || cp === 0x0d) {
      out += ch;
    } else if (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) {
      continue;
    } else if (
      cp === 0x061c || cp === 0x200e || cp === 0x200f ||
      (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069)
    ) {
      continue;
    } else {
      out += ch;
    }
  }
  return out;
}

export function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message || 'operation timed out')), ms);
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

function routePath(conn) {
  try {
    const desc = conn && conn.describe && conn.describe();
    return desc && desc.route && desc.route.path ? desc.route.path : null;
  } catch {
    return null;
  }
}

function isClosedError(err) {
  return Boolean(err && (err.name === 'ConnClosedError' || err.type === 'ConnClosedError'));
}

// ---- Pairing ----

export async function pairWithInput(input, opts = {}) {
  const relayUrl = opts.relayUrl || getRelayUrl();
  const iceServers = opts.iceServers || getIceServers();
  let tokenInput = String(input == null ? '' : input).trim();
  if (!tokenInput) throw new Error('Paste a pairing code or link.');
  const pairIdx = tokenInput.indexOf('#pair=');
  if (pairIdx >= 0) {
    try { tokenInput = decodeURIComponent(tokenInput.slice(pairIdx + 6)); } catch { tokenInput = tokenInput.slice(pairIdx + 6); }
  }
  const report = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  let keys;
  try {
    keys = await deriveTokenLookupKey(tokenInput);
  } catch (err) {
    throw new Error('Invalid pairing code or link.');
  }
  const deviceSeed = getOrCreateDeviceSeed();
  const identity = await identityFromSeed(deviceSeed);
  let pairEp = null;
  let pairConn = null;
  try {
    report('Connecting to relay…');
    pairEp = await bindBrowser({ secretKey: randomBytes(32), relayUrl, iceServers });
    report('Looking up pairing code…');
    const found = await withTimeout(
      pairEp.signal.pairLookup(keys.lookupPub, { verify: true, timeoutMs: 10000 }),
      15000,
      'Pairing lookup timed out — check your connection and try again.',
    );
    if (!found) {
      throw new Error('Pairing code not found or expired — run `zuko share` on the host.');
    }
    if (found.status !== 'open') {
      throw new Error('Pairing code already used or expired — run `zuko share` on the host again.');
    }
    const rawPeerKeyHex = String(found.peerKeyHex || toHex(found.peerKey)).toLowerCase();
    report('Connecting to host…');
    pairConn = await pairEp.connect(found.peerKey || rawPeerKeyHex, { protocol: PROTOCOL_PAIR, timeoutMs: 15000 });
    const deviceLabel = sanitizeLabel(opts.deviceLabel) || defaultDeviceLabel();
    const req = {
      ed25519Pub: identity.publicKey,
      role: 'client',
      name: deviceLabel,
      platform: 'web',
    };
    const { joiner, request } = await TokenPairJoiner.start({
      token: keys,
      joinerKey: deviceSeed,
      req,
    });
    report('Pairing with host…');
    await pairConn.send(request);
    const respFrame = await withTimeout(
      pairConn.receive(),
      15000,
      'Host did not answer pairing request (timed out).',
    );
    let resp;
    try {
      resp = await joiner.finish(respFrame);
    } catch (err) {
      throw new Error('Pairing response rejected: ' + (err && err.message ? err.message : String(err)));
    }
    const hostPubHex = toHex(resp.serverPub).toLowerCase();
    const existing = listSavedHosts().find((h) => h.hostPubHex.toLowerCase() === hostPubHex);
    const resumeTokenHex = existing ? existing.resumeTokenHex : toHex(randomBytes(16));
    const fallbackName = sanitizeHostName(resp.serverName) || sanitizeHostName(resp.assignedName) || hostPubHex.slice(0, 8);
    const finalName = sanitizeHostName(opts.name) || (existing && existing.name) || fallbackName;
    const host = saveHost({
      name: finalName,
      hostPubHex,
      rawPeerKeyHex,
      relayUrl,
      resumeTokenHex,
      lastUsed: Date.now(),
    });
    setLastHostName(host.name);
    report('Paired.');
    return host;
  } finally {
    try { if (keys && typeof keys.wipe === 'function') keys.wipe(); } catch {}
    try { if (pairConn) pairConn.close(); } catch {}
    try { if (pairEp) pairEp.close(); } catch {}
  }
}

// ---- Terminal connection ("zuko-web/1", kind=1, Frame protocol over AEAD) ----

export class TerminalConnection {
  constructor(host, handlers = {}) {
    if (!host || !host.hostPubHex || !host.rawPeerKeyHex) throw new Error('invalid saved host');
    this.host = host;
    this.handlers = handlers;
    this.wanted = false;
    this.connected = false;
    this.ep = null;
    this.conn = null;
    this.session = null;
    this.txChain = Promise.resolve();
    this.lastOffset = 0n;
    this.backoffMs = 1000;
    this.retryTimer = null;
    this.seq = 0;
    this.dimsProvider = null;
    this.currentPath = null;
  }

  setDimsProvider(fn) {
    this.dimsProvider = fn;
  }

  start(opts = {}) {
    this.wanted = true;
    this.backoffMs = 1000;
    this._clearRetry();
    return this._attempt(Boolean(opts.passive));
  }

  reconnect(opts = {}) {
    this.wanted = true;
    this.backoffMs = 1000;
    this._clearRetry();
    this.seq++;
    this.connected = false;
    this.session = null;
    this._teardown();
    return this._attempt(Boolean(opts.passive));
  }

  disconnect() {
    this.wanted = false;
    this._clearRetry();
    this.seq++;
    this.connected = false;
    this.session = null;
    this._teardown();
    try { this.handlers.onClosed && this.handlers.onClosed(); } catch {}
  }

  /** Queues one complete Frame message, strictly preserving AEAD counter order. */
  sendFrame(frameBytes) {
    return this._enqueue(frameBytes, this.seq);
  }

  sendBytes(bytes) {
    if (!bytes || !bytes.length) return Promise.resolve();
    let last = Promise.resolve();
    for (const frame of encodeDataChunks(bytes)) last = this._enqueue(frame, this.seq);
    return last;
  }

  _clearRetry() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  _teardown() {
    const conn = this.conn;
    const ep = this.ep;
    this.conn = null;
    this.ep = null;
    try { if (conn) conn.close(); } catch {}
    try { if (ep) ep.close(); } catch {}
  }

  async _attempt(passive) {
    const seq = ++this.seq;
    this.connected = false;
    this.session = null;
    this._teardown();
    try { this.handlers.onStatus && this.handlers.onStatus('connecting', passive ? 'reconnecting…' : 'connecting…'); } catch {}

    const seed = getOrCreateDeviceSeed();
    const hostPub = fromHex(this.host.hostPubHex);
    const relayUrl = this.host.relayUrl || getRelayUrl();
    const iceServers = getIceServers();

    try {
      const ep = await bindBrowser({ secretKey: seed, relayUrl, iceServers });
      if (!this.wanted || seq !== this.seq) { try { ep.close(); } catch {} return; }
      this.ep = ep;
      const conn = await ep.connect(this.host.rawPeerKeyHex, { protocol: PROTOCOL_WEB, timeoutMs: 20000 });
      if (!this.wanted || seq !== this.seq) { try { conn.close(); } catch {} return; }
      this.conn = conn;

      const { bytes, cNonce, cEphSk } = await createClientAuth(seed, hostPub, AUTH_KIND_TERM);
      await conn.send(bytes);
      const resp = await withTimeout(conn.receive(), 15000, 'session_auth timed out');
      if (!this.wanted || seq !== this.seq) return;
      if (resp.length > 0 && resp[0] === 0xa3) {
        const reason = textDecLocal.decode(resp.subarray(1));
        const err = new Error('Host rejected auth: ' + (reason || 'unauthorized'));
        err.fatal = true;
        throw err;
      }
      const session = await openServerAuthAndCreateSession(seed, hostPub, cNonce, cEphSk, AUTH_KIND_TERM, resp);
      if (!this.wanted || seq !== this.seq) return;
      this.session = session;
      this.txChain = Promise.resolve();

      const dims = (this.dimsProvider && this.dimsProvider()) || { cols: 80, rows: 24, pixelWidth: 800, pixelHeight: 480 };
      const token16 = fromHex(this.host.resumeTokenHex);
      await this._enqueue(
        encodeResume(token16, this.lastOffset, dims.cols, dims.rows, dims.pixelWidth, dims.pixelHeight, passive),
        seq,
      );
      if (!this.wanted || seq !== this.seq) return;
      this._rxLoop(conn, session, seq).catch(() => {});
    } catch (err) {
      if (!this.wanted || seq !== this.seq) return;
      this._drop(err, seq);
    }
  }

  async _rxLoop(conn, session, seq) {
    try {
      while (this.wanted && seq === this.seq) {
        const wire = await conn.receive();
        if (!this.wanted || seq !== this.seq) return;
        let plain;
        try {
          plain = await session.open(wire);
        } catch (err) {
          throw new Error('session decrypt failed: ' + (err && err.message ? err.message : String(err)));
        }
        if (!this.wanted || seq !== this.seq) return;
        const { frames, consumed } = decodeFrames(plain);
        if (consumed !== plain.length || frames.length !== 1) {
          throw new Error('malformed terminal frame');
        }
        const f = frames[0];
        if (f.tag === TAG_PING) {
          this._enqueue(encodeFrame(TAG_PONG, f.payload), seq);
          continue;
        }
        if (f.tag === TAG_RESUMED) {
          if (f.payload.length >= 26) {
            const dv = new DataView(f.payload.buffer, f.payload.byteOffset, f.payload.byteLength);
            this.lastOffset = dv.getBigUint64(16, false);
          }
          this.backoffMs = 1000;
          if (!this.connected) {
            this.connected = true;
            this.currentPath = routePath(conn) || 'direct';
            try { this.handlers.onPath && this.handlers.onPath(this.currentPath); } catch {}
            try { this.handlers.onConnected && this.handlers.onConnected(this.currentPath); } catch {}
          }
        } else if (f.tag === TAG_ERROR) {
          const code = f.payload[0] || 0;
          if (code === 1) {
            try { this.handlers.onFrame && this.handlers.onFrame(f); } catch {}
            const err = new Error(textDecLocal.decode(f.payload.subarray(1)) || 'Host rejected session');
            err.fatal = true;
            throw err;
          }
        }
        try { this.handlers.onFrame && this.handlers.onFrame(f); } catch (err) { console.error('frame handler error', err); }
      }
    } catch (err) {
      if (!this.wanted || seq !== this.seq) return;
      this._drop(err, seq);
    }
  }

  _enqueue(plain, seq = this.seq) {
    if (!this.wanted || !this.session || !this.conn || seq !== this.seq) return Promise.resolve();
    const run = this.txChain.then(async () => {
      if (!this.wanted || seq !== this.seq || !this.session || !this.conn) return;
      const wire = await this.session.seal(plain);
      if (wire.byteLength > MAX_AEAD_WIRE_BYTES) throw new Error('AEAD frame exceeds wire limit');
      await this.conn.send(wire);
    });
    this.txChain = run.catch((err) => {
      if (seq !== this.seq) return;
      this._drop(err, seq);
    });
    return this.txChain;
  }

  _drop(err, seq) {
    if (seq !== this.seq) return;
    const fatal = Boolean(err && err.fatal);
    this.seq++;
    this.connected = false;
    this.session = null;
    this._teardown();
    if (!this.wanted) return;
    if (fatal) {
      this.wanted = false;
      try { this.handlers.onStatus && this.handlers.onStatus('error', 'error'); } catch {}
      try { this.handlers.onError && this.handlers.onError(err, true); } catch {}
      try { this.handlers.onClosed && this.handlers.onClosed(); } catch {}
      return;
    }
    try { this.handlers.onDrop && this.handlers.onDrop(err); } catch {}
    this._scheduleRetry();
  }

  _scheduleRetry() {
    if (!this.wanted || this.retryTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(10000, this.backoffMs * 2);
    try {
      this.handlers.onStatus && this.handlers.onStatus('reconnecting', 'reconnecting in ' + Math.round(delay / 1000) + 's…');
    } catch {}
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.wanted) return;
      this._attempt(true).catch(() => {});
    }, delay);
  }
}

// ---- Desktop connection ("zuko-web/1", kind=3, binary desktop messages over AEAD) ----

export class DesktopConnection {
  constructor(host, handlers = {}) {
    if (!host || !host.hostPubHex || !host.rawPeerKeyHex) throw new Error('invalid saved host');
    this.host = host;
    this.handlers = handlers;
    this.wanted = false;
    this.connected = false;
    this.ep = null;
    this.conn = null;
    this.session = null;
    this.txChain = Promise.resolve();
    this.tileChain = Promise.resolve();
    this.seq = 0;
    this.currentPath = null;
  }

  async connect(opts = {}) {
    this.disconnect(false);
    this.wanted = true;
    const seq = ++this.seq;
    this.connected = false;
    this.session = null;
    this.txChain = Promise.resolve();
    this.tileChain = Promise.resolve();
    const seed = randomBytes(32); // fresh signaling key per desktop endpoint
    const deviceSeed = getOrCreateDeviceSeed();
    const hostPub = fromHex(this.host.hostPubHex);
    const relayUrl = this.host.relayUrl || getRelayUrl();
    const iceServers = getIceServers();
    const maxW = opts.maxW || 1280;
    const maxH = opts.maxH || 720;
    const fps = opts.fps || 20;
    try { this.handlers.onStatus && this.handlers.onStatus('connecting', 'desktop…'); } catch {}

    try {
      const ep = await bindBrowser({ secretKey: seed, relayUrl, iceServers });
      if (!this.wanted || seq !== this.seq) { try { ep.close(); } catch {} return; }
      this.ep = ep;
      const conn = await ep.connect(this.host.rawPeerKeyHex, { protocol: PROTOCOL_WEB, timeoutMs: 20000 });
      if (!this.wanted || seq !== this.seq) { try { conn.close(); } catch {} return; }
      this.conn = conn;

      const { bytes, cNonce, cEphSk } = await createClientAuth(deviceSeed, hostPub, AUTH_KIND_DESKTOP);
      await conn.send(bytes);
      const resp = await withTimeout(conn.receive(), 15000, 'desktop session_auth timed out');
      if (!this.wanted || seq !== this.seq) return;
      if (resp.length > 0 && resp[0] === 0xa3) {
        const reason = textDecLocal.decode(resp.subarray(1));
        const err = new Error('Host rejected desktop auth: ' + (reason || 'unauthorized'));
        err.fatal = true;
        throw err;
      }
      const session = await openServerAuthAndCreateSession(deviceSeed, hostPub, cNonce, cEphSk, AUTH_KIND_DESKTOP, resp);
      if (!this.wanted || seq !== this.seq) return;
      this.session = session;
      await this._enqueue(encodeDesktopAttach(ZERO_16, maxW, maxH, fps), seq);
      if (!this.wanted || seq !== this.seq) return;
      this.currentPath = routePath(conn) || 'direct';
      this.connected = true;
      try { this.handlers.onConnected && this.handlers.onConnected(this.currentPath); } catch {}
      this._rxLoop(conn, session, seq).catch(() => {});
    } catch (err) {
      if (!this.wanted || seq !== this.seq) return;
      this._drop(err, seq);
    }
  }

  disconnect(notify = true) {
    this.wanted = false;
    this.connected = false;
    this.seq++;
    this.session = null;
    const conn = this.conn;
    const ep = this.ep;
    this.conn = null;
    this.ep = null;
    try { if (conn) conn.close(); } catch {}
    try { if (ep) ep.close(); } catch {}
    if (notify) { try { this.handlers.onClosed && this.handlers.onClosed(); } catch {} }
  }

  send(bytes) {
    return this._enqueue(bytes, this.seq);
  }

  requestKeyframe() {
    return this._enqueue(encodeKeyframeRequest(), this.seq);
  }

  async _rxLoop(conn, session, seq) {
    try {
      while (this.wanted && seq === this.seq) {
        const wire = await conn.receive();
        if (!this.wanted || seq !== this.seq) return;
        let plain;
        try {
          plain = await session.open(wire);
        } catch (err) {
          throw new Error('desktop decrypt failed: ' + (err && err.message ? err.message : String(err)));
        }
        if (!this.wanted || seq !== this.seq) return;
        if (plain.length < 1) continue;
        const tag = plain[0];
        if (tag === DTAG_INFO) {
          if (plain.length >= 6) {
            const dv = new DataView(plain.buffer, plain.byteOffset, plain.byteLength);
            try {
              this.handlers.onInfo && this.handlers.onInfo({
                w: dv.getUint16(1, false),
                h: dv.getUint16(3, false),
                fps: plain[5],
                backend: textDecLocal.decode(plain.subarray(6)),
              });
            } catch (err) { console.error('desktop info handler error', err); }
          }
        } else if (tag === DTAG_STATUS) {
          if (plain.length >= 2) {
            try {
              this.handlers.onStatusMsg && this.handlers.onStatusMsg({
                code: plain[1],
                msg: textDecLocal.decode(plain.subarray(2)),
              });
            } catch (err) { console.error('desktop status handler error', err); }
          }
        } else if (tag === DTAG_TILES) {
          const payload = plain.slice(1);
          const tileSeq = seq;
          this.tileChain = this.tileChain
            .then(async () => {
              if (!this.wanted || tileSeq !== this.seq) return;
              const decoded = await decodeTilePayloadToOps(payload);
              if (!this.wanted || tileSeq !== this.seq) return;
              try { this.handlers.onTiles && this.handlers.onTiles(decoded); } catch (err) { console.error('desktop tile draw error', err); }
            })
            .catch((err) => {
              if (tileSeq !== this.seq || !this.wanted) return;
              this._drop(err, tileSeq);
            });
        }
      }
    } catch (err) {
      if (!this.wanted || seq !== this.seq) return;
      this._drop(err, seq);
    }
  }

  _enqueue(plain, seq = this.seq) {
    if (!this.wanted || !this.session || !this.conn || seq !== this.seq) return Promise.resolve();
    const run = this.txChain.then(async () => {
      if (!this.wanted || seq !== this.seq || !this.session || !this.conn) return;
      const wire = await this.session.seal(plain);
      if (wire.byteLength > MAX_AEAD_WIRE_BYTES) throw new Error('AEAD frame exceeds wire limit');
      await this.conn.send(wire);
    });
    this.txChain = run.catch((err) => {
      if (seq !== this.seq) return;
      this._drop(err, seq);
    });
    return this.txChain;
  }

  _drop(err, seq) {
    if (seq !== this.seq) return;
    const fatal = Boolean(err && err.fatal);
    this.wanted = false;
    this.connected = false;
    this.seq++;
    this.session = null;
    const conn = this.conn;
    const ep = this.ep;
    this.conn = null;
    this.ep = null;
    try { if (conn) conn.close(); } catch {}
    try { if (ep) ep.close(); } catch {}
    try { this.handlers.onError && this.handlers.onError(err, fatal); } catch {}
    try { this.handlers.onClosed && this.handlers.onClosed(); } catch {}
  }
}

export { textEncLocal as textEnc, textDecLocal as textDec };
