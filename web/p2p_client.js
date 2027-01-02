// Zuko P2P browser transport: device identity, saved hosts, pairing, terminal & desktop channels.
import { bindBrowser, identityFromSeed, TokenPairJoiner, deriveTokenLookupKey, DEFAULT_ICE_SERVERS, DEFAULT_RELAY_URL, toHex, fromHex } from './vendor/p2p.js';
import { createClientAuth, openServerAuthAndCreateSession, MAX_AEAD_WIRE_BYTES, AUTH_KIND_TERM, AUTH_KIND_DESKTOP, textEnc, textDec } from './session_crypto.js';
import { decodeTilePayloadToOps } from './tiles.js';

export const TAG_DATA = 0x00, TAG_RESIZE = 0x01, TAG_PING = 0x04, TAG_PONG = 0x05, TAG_ERROR = 0x09;
export const TAG_RESUME = 0x0e, TAG_RESUMED = 0x0f, TAG_TAKEOVER = 0x10, TAG_OWNERSHIP = 0x11, TAG_DATA_CHUNK = 0x12;
export const RESUME_MODE_REHYDRATE = 1;
export const DTAG_INFO = 0x20, DTAG_STATUS = 0x22, DTAG_TILES = 0x24, DTAG_VIDEO = 0x25, DTAG_AUDIO = 0x26, DTAG_RTC_SIGNAL = 0x27;
export const DTAG_ATTACH = 0x30, DTAG_POINTER_MOVE = 0x31, DTAG_POINTER_BTN = 0x32, DTAG_POINTER_SCROLL = 0x33, DTAG_KEY = 0x34, DTAG_KEYFRAME = 0x35, DTAG_GAMEPAD = 0x36, DTAG_RTC_SIGNAL_IN = 0x37, DTAG_POINTER_REL = 0x38;
export const ATTACH_FLAG_H264 = 0x01, ATTACH_FLAG_AUDIO = 0x02, ATTACH_FLAG_WEBRTC = 0x04;
export const VIDEO_FLAG_KEYFRAME = 0x01, VIDEO_FLAG_MORE = 0x02;
export const PROTOCOL_PAIR = 'zuko-pair/1', PROTOCOL_WEB = 'zuko-web/1';
export { toHex as bytesToHex, fromHex as hexToBytes, textEnc, textDec };

const K_SEED = 'zuko.device_seed.v1', K_HOSTS = 'zuko.hosts.v1', K_LAST = 'zuko.last_host.v1', K_TURN = 'zuko.turn.v1';
const K_AUTO = 'zuko.auto_connect.v1', K_MODE = 'zuko.last_mode.v1', K_DEV_NAME = 'zuko.device_name.v1';
const PERSIST_KEYS = [K_SEED, K_HOSTS, K_LAST, K_AUTO, K_MODE, K_DEV_NAME, K_TURN];
const IDB_NAME = 'zuko-persist-v1', IDB_STORE = 'kv';
const ZERO_16 = new Uint8Array(16), HEX64 = /^[0-9a-f]{64}$/i;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v | 0));
const errMsg = (e) => (e && e.message) || String(e);
const emit = (fn, ...args) => { try { fn && fn(...args); } catch {} };
const tryCall = (fn, label, ...args) => { try { fn && fn(...args); } catch (err) { console.error(label, err); } };
const pack = (size, fill) => { const b = new Uint8Array(size); fill(b, new DataView(b.buffer)); return b; };

export const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));

let idbPromise = null;
function openPersistDb() {
  if (idbPromise) return idbPromise;
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  idbPromise = new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const t = setTimeout(() => done(null), 2000);
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
      };
      req.onsuccess = () => { clearTimeout(t); done(req.result); };
      req.onerror = () => { clearTimeout(t); done(null); };
      req.onblocked = () => { clearTimeout(t); done(null); };
    } catch { clearTimeout(t); done(null); }
  });
  return idbPromise;
}

function idbWrite(k, v) {
  openPersistDb().then((db) => {
    if (!db) return;
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const st = tx.objectStore(IDB_STORE);
      if (v == null) st.delete(k); else st.put(String(v), k);
    } catch {}
  }).catch(() => {});
}

export async function initPersistentStorage() {
  try { navigator?.storage?.persist?.().catch(() => {}); } catch {}
  const db = await openPersistDb();
  if (!db) return false;
  const fromIdb = await new Promise((resolve) => {
    const out = new Map();
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const st = tx.objectStore(IDB_STORE);
      let left = PERSIST_KEYS.length;
      for (const k of PERSIST_KEYS) {
        const r = st.get(k);
        r.onsuccess = () => { if (r.result != null) out.set(k, String(r.result)); if (--left === 0) resolve(out); };
        r.onerror = () => { if (--left === 0) resolve(out); };
      }
    } catch { resolve(out); }
  });
  for (const k of PERSIST_KEYS) {
    const lsVal = lsGet(k);
    const idbVal = fromIdb.has(k) ? fromIdb.get(k) : null;
    if (lsVal == null && idbVal != null) {
      try { if (typeof localStorage !== 'undefined') localStorage.setItem(k, idbVal); } catch {}
    } else if (lsVal != null && idbVal !== lsVal) {
      idbWrite(k, lsVal);
    }
  }
  return true;
}

const lsGet = (k) => { try { return typeof localStorage !== 'undefined' ? localStorage.getItem(k) : null; } catch { return null; } };
const lsSet = (k, v) => {
  try { if (typeof localStorage !== 'undefined') v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {}
  if (PERSIST_KEYS.includes(k)) idbWrite(k, v);
};
const readJson = (k, fb) => { try { const r = lsGet(k); const v = r ? JSON.parse(r) : null; return v == null ? fb : v; } catch { return fb; } };
const writeJson = (k, v) => lsSet(k, JSON.stringify(v));
const queryParam = (n) => { try { return typeof location !== 'undefined' ? new URLSearchParams(location.search).get(n) || '' : ''; } catch { return ''; } };

// ---- Device identity & relay / ICE config ----

export function getOrCreateDeviceSeed() {
  const existing = lsGet(K_SEED);
  if (existing && HEX64.test(existing)) return fromHex(existing.toLowerCase());
  const seed = randomBytes(32);
  lsSet(K_SEED, toHex(seed));
  return seed;
}

export async function getDevicePubHex() {
  const id = await identityFromSeed(getOrCreateDeviceSeed());
  return toHex(id.publicKey).toLowerCase();
}

export function defaultDeviceLabel(uaInput) {
  const ua = typeof uaInput === 'string' ? uaInput : ((typeof navigator !== 'undefined' && navigator.userAgent) || '');
  const os = /iPhone|iPad|iPod/i.test(ua) ? 'ios'
    : /Android/i.test(ua) ? 'android'
    : /Mac OS X|Macintosh/i.test(ua) ? 'macos'
    : /Windows/i.test(ua) ? 'windows'
    : /Linux|CrOS/i.test(ua) ? 'linux' : '';
  const br = /Edg\//i.test(ua) ? 'edge'
    : /Firefox\//i.test(ua) ? 'firefox'
    : /Chrome\/|CriOS\//i.test(ua) ? 'chrome'
    : /Safari\//i.test(ua) ? 'safari' : '';
  if (br && os) return `${br}-${os}`;
  if (os) return `${os}-pwa`;
  return 'web-pwa';
}

export const getDeviceName = () => sanitizeLabel(lsGet(K_DEV_NAME), 48) || defaultDeviceLabel();
export const setDeviceName = (name) => lsSet(K_DEV_NAME, sanitizeLabel(name, 48) || null);
export const getAutoConnect = () => lsGet(K_AUTO) !== '0';
export const setAutoConnect = (on) => lsSet(K_AUTO, on ? '1' : '0');
export const getLastMode = () => (lsGet(K_MODE) === 'desktop' ? 'desktop' : 'term');
export const setLastMode = (mode) => lsSet(K_MODE, mode === 'desktop' ? 'desktop' : 'term');

export const sanitizeLabel = (v, maxLen = 64) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen);
export const sanitizeHostName = (v) => sanitizeLabel(v, 48);

export function getRelayUrl() {
  const q = queryParam('relay');
  return q && /^wss?:\/\//i.test(q) ? q : DEFAULT_RELAY_URL;
}

export function getTurnConfig() {
  let cfg = readJson(K_TURN, null);
  const qUrl = queryParam('turn');
  if (qUrl && /^(turn|turns|stun|stuns):/i.test(qUrl)) {
    cfg = { url: qUrl, username: queryParam('turnUser') || '', credential: queryParam('turnPass') || '' };
    writeJson(K_TURN, cfg);
  }
  return cfg && typeof cfg === 'object' && cfg.url
    ? { url: String(cfg.url), username: String(cfg.username || ''), credential: String(cfg.credential || '') }
    : null;
}

export function setTurnConfig(cfg) {
  const url = cfg && cfg.url ? String(cfg.url).trim() : '';
  if (!url) { lsSet(K_TURN, null); return; }
  writeJson(K_TURN, { url, username: String(cfg.username || '').trim(), credential: String(cfg.credential || '') });
}

export function getIceServers() {
  const servers = DEFAULT_ICE_SERVERS.map((s) => ({ urls: s.urls }));
  const turn = getTurnConfig();
  if (turn && turn.url) servers.push({ urls: turn.url, ...(turn.username && { username: turn.username }), ...(turn.credential && { credential: turn.credential }) });
  return servers;
}

// ---- Saved hosts ----

const isValidHost = (h) => Boolean(h && typeof h === 'object' && typeof h.name === 'string' && h.name && HEX64.test(String(h.hostPubHex || '')) && HEX64.test(String(h.rawPeerKeyHex || '')));
const normalizeHost = (h) => ({
  name: String(h.name),
  hostPubHex: String(h.hostPubHex).toLowerCase(),
  rawPeerKeyHex: String(h.rawPeerKeyHex).toLowerCase(),
  relayUrl: typeof h.relayUrl === 'string' && h.relayUrl ? h.relayUrl : DEFAULT_RELAY_URL,
  resumeTokenHex: /^[0-9a-f]{32}$/i.test(String(h.resumeTokenHex || '')) ? String(h.resumeTokenHex).toLowerCase() : toHex(randomBytes(16)),
  lastUsed: Number(h.lastUsed) || 0,
  pairedAt: Number(h.pairedAt) || Number(h.lastUsed) || 0,
});

function editHosts(fn) {
  const raw = readJson(K_HOSTS, {});
  const hosts = raw && typeof raw === 'object' ? raw : {};
  const res = fn(hosts);
  if (res !== false) writeJson(K_HOSTS, hosts);
  return res;
}

export function listSavedHosts() {
  const map = readJson(K_HOSTS, {});
  return map && typeof map === 'object'
    ? Object.values(map).filter(isValidHost).map(normalizeHost).sort((a, b) => (b.lastUsed - a.lastUsed) || a.name.localeCompare(b.name))
    : [];
}

export const getHostByName = (name) => listSavedHosts().find((h) => h.name === name) || null;
export const getLastHostName = () => lsGet(K_LAST) || '';
export const setLastHostName = (name) => lsSet(K_LAST, name || null);

export function saveHost(input) {
  const hostPubHex = String(input.hostPubHex || '').toLowerCase();
  const rawPeerKeyHex = String(input.rawPeerKeyHex || '').toLowerCase();
  if (!HEX64.test(hostPubHex) || !HEX64.test(rawPeerKeyHex)) throw new Error('Cannot save host: invalid host keys');
  return editHosts((hosts) => {
    let name = sanitizeHostName(input.name) || hostPubHex.slice(0, 8);
    if (isValidHost(hosts[name]) && String(hosts[name].hostPubHex).toLowerCase() !== hostPubHex) name = `${name.slice(0, 40)}-${hostPubHex.slice(0, 4)}`;
    let prevPairedAt = 0;
    for (const [k, v] of Object.entries(hosts)) {
      if (v && String(v.hostPubHex || '').toLowerCase() === hostPubHex) {
        prevPairedAt = prevPairedAt || Number(v.pairedAt) || Number(v.lastUsed) || 0;
        if (k !== name) delete hosts[k];
      }
    }
    const now = Date.now();
    return (hosts[name] = normalizeHost({
      name, hostPubHex, rawPeerKeyHex,
      relayUrl: input.relayUrl || getRelayUrl(),
      resumeTokenHex: input.resumeTokenHex,
      lastUsed: input.lastUsed || now,
      pairedAt: Number(input.pairedAt) || prevPairedAt || now,
    }));
  });
}

export const touchHost = (name) => editHosts((hosts) => (hosts[name] ? ((hosts[name].lastUsed = Date.now()), true) : false));
export function removeHost(name) {
  editHosts((hosts) => { delete hosts[name]; });
  if (getLastHostName() === name) setLastHostName('');
  if (listSavedHosts().length === 0) setAutoConnect(false);
}

// ---- Terminal & desktop codecs ----

export function encodeFrame(tag, payload = new Uint8Array(0)) {
  const len = payload.byteLength;
  if (len > 0xffff) throw new RangeError('frame payload exceeds 65535 bytes');
  return pack(3 + len, (f) => { f[0] = tag & 0xff; f[1] = (len >>> 8) & 0xff; f[2] = len & 0xff; f.set(payload, 3); });
}

export function decodeFrames(buf) {
  const frames = [];
  let off = 0;
  while (off + 3 <= buf.length) {
    const tag = buf[off], len = (buf[off + 1] << 8) | buf[off + 2];
    if (off + 3 + len > buf.length) break;
    frames.push({ tag, payload: buf.subarray(off + 3, off + 3 + len) });
    off += 3 + len;
  }
  return { frames, consumed: off };
}

export function encodeDataChunks(bytes) {
  const chunks = [];
  for (let off = 0; off < bytes.length; off += 32768) chunks.push(encodeFrame(TAG_DATA, bytes.subarray(off, off + 32768)));
  return chunks;
}

const encodeDims = (tag, cols, rows, pxW, pxH) => encodeFrame(tag, pack(8, (_, dv) => {
  dv.setUint16(0, cols); dv.setUint16(2, rows); dv.setUint16(4, pxW); dv.setUint16(6, pxH);
}));

export function encodeResume(token16, lastOffset, cols, rows, pxW, pxH, passive) {
  if (!(token16 instanceof Uint8Array) || token16.byteLength !== 16) throw new Error('resume token must be 16 bytes');
  return encodeFrame(TAG_RESUME, pack(33, (p, dv) => {
    p.set(token16, 0); dv.setBigUint64(16, BigInt(lastOffset));
    dv.setUint16(24, cols); dv.setUint16(26, rows); dv.setUint16(28, pxW); dv.setUint16(30, pxH);
    p[32] = passive ? 1 : 0;
  }));
}

export const encodeTakeover = (cols, rows, pxW, pxH) => encodeDims(TAG_TAKEOVER, cols, rows, pxW, pxH);
export const encodeResize = (cols, rows, pxW, pxH) => encodeDims(TAG_RESIZE, cols, rows, pxW, pxH);
export const encodePing = (payload = new Uint8Array(8)) => encodeFrame(TAG_PING, payload);

export const encodeDesktopAttach = (token16, maxW, maxH, fps, opts = {}) => pack(25, (o, dv) => {
  o[0] = DTAG_ATTACH;
  o.set(token16 instanceof Uint8Array && token16.byteLength === 16 ? token16 : ZERO_16, 1);
  dv.setUint16(17, clamp(maxW, 1, 65535)); dv.setUint16(19, clamp(maxH, 1, 65535));
  o[21] = clamp(fps, 1, 60);
  let flags = 0;
  if (opts.wantH264) flags |= ATTACH_FLAG_H264;
  if (opts.wantAudio) flags |= ATTACH_FLAG_AUDIO;
  if (opts.wantWebRtc) flags |= ATTACH_FLAG_WEBRTC;
  o[22] = flags;
  dv.setUint16(23, clamp(opts.bitrateKbps || 0, 0, 65535));
});
export const encodePointerMove = (nx, ny) => pack(5, (o, dv) => { o[0] = DTAG_POINTER_MOVE; dv.setUint16(1, clamp(nx, 0, 65535)); dv.setUint16(3, clamp(ny, 0, 65535)); });
export const encodePointerRel = (dx, dy) => pack(5, (o, dv) => { o[0] = DTAG_POINTER_REL; dv.setInt16(1, clamp(Math.round(dx), -32768, 32767)); dv.setInt16(3, clamp(Math.round(dy), -32768, 32767)); });
export const encodePointerBtn = (nx, ny, button, pressed) => pack(7, (o, dv) => { o[0] = DTAG_POINTER_BTN; dv.setUint16(1, clamp(nx, 0, 65535)); dv.setUint16(3, clamp(ny, 0, 65535)); o[5] = button & 0xff; o[6] = pressed ? 1 : 0; });
export const encodePointerScroll = (dx, dy) => pack(5, (o, dv) => { o[0] = DTAG_POINTER_SCROLL; dv.setInt16(1, clamp(dx, -32768, 32767)); dv.setInt16(3, clamp(dy, -32768, 32767)); });
export const encodeDesktopKey = (keysym, pressed) => pack(6, (o, dv) => { o[0] = DTAG_KEY; dv.setUint32(1, keysym >>> 0); o[5] = pressed ? 1 : 0; });
export const encodeKeyframeRequest = () => new Uint8Array([DTAG_KEYFRAME]);
export const encodeDesktopRtcSignal = (obj) => {
  const jb = textEnc.encode(typeof obj === 'string' ? obj : JSON.stringify(obj));
  const out = new Uint8Array(1 + jb.byteLength);
  out[0] = DTAG_RTC_SIGNAL_IN;
  out.set(jb, 1);
  return out;
};
export const encodeDesktopGamepad = (active, s = {}) => pack(14, (o, dv) => {
  o[0] = DTAG_GAMEPAD;
  o[1] = active ? 1 : 0;
  dv.setUint16(2, (s.buttons || 0) & 0xffff);
  dv.setInt16(4, clamp(Math.round(s.lx || 0), -32768, 32767));
  dv.setInt16(6, clamp(Math.round(s.ly || 0), -32768, 32767));
  dv.setInt16(8, clamp(Math.round(s.rx || 0), -32768, 32767));
  dv.setInt16(10, clamp(Math.round(s.ry || 0), -32768, 32767));
  o[12] = clamp(Math.round(s.lt || 0), 0, 255);
  o[13] = clamp(Math.round(s.rt || 0), 0, 255);
});

const SPECIAL_KEYSYMS = {
  Backspace: 0xff08, Tab: 0xff09, Enter: 0xff0d, Escape: 0xff1b, Delete: 0xffff,
  Home: 0xff50, ArrowLeft: 0xff51, ArrowUp: 0xff52, ArrowRight: 0xff53, ArrowDown: 0xff54,
  PageUp: 0xff55, PageDown: 0xff56, End: 0xff57, Insert: 0xff63,
  Shift: 0xffe1, Control: 0xffe3, Alt: 0xffe9, Meta: 0xffeb, Super: 0xffeb,
};

export function keyToX11Keysym(key) {
  if (SPECIAL_KEYSYMS[key] !== undefined) return SPECIAL_KEYSYMS[key];
  const fn = /^F([1-9]|1[0-2])$/.exec(key);
  if (fn) return 0xffbd + Number(fn[1]);
  if (key && key.length === 1) { const cp = key.codePointAt(0); return cp >= 0x20 && cp <= 0x7e ? cp : 0x01000000 | cp; }
  return 0;
}

export const sanitizePasteText = (str) => String(str || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');

export function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message || 'operation timed out')), ms);
    Promise.resolve(promise).then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}

const routePath = (conn) => { try { return conn?.describe?.()?.route?.path || null; } catch { return null; } };

// ---- Pairing ----

export async function pairWithInput(input, opts = {}) {
  const relayUrl = opts.relayUrl || getRelayUrl(), iceServers = opts.iceServers || getIceServers();
  let tokenInput = String(input ?? '').trim();
  if (!tokenInput) throw new Error('Paste a pairing code or link.');
  const pairIdx = tokenInput.indexOf('#pair=');
  if (pairIdx >= 0) { try { tokenInput = decodeURIComponent(tokenInput.slice(pairIdx + 6)); } catch { tokenInput = tokenInput.slice(pairIdx + 6); } }
  const report = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  let keys;
  try { keys = await deriveTokenLookupKey(tokenInput); } catch { throw new Error('Invalid pairing code or link.'); }
  const deviceSeed = getOrCreateDeviceSeed(), identity = await identityFromSeed(deviceSeed);
  let pairEp = null, pairConn = null;
  try {
    report('Connecting to relay…');
    pairEp = await bindBrowser({ secretKey: randomBytes(32), relayUrl, iceServers });
    report('Looking up pairing code…');
    const found = await withTimeout(pairEp.signal.pairLookup(keys.lookupPub, { verify: true, timeoutMs: 10000 }), 15000, 'Pairing lookup timed out — check your connection and try again.');
    if (!found) throw new Error('Pairing code not found or expired — run `zuko share` on the host.');
    if (found.status !== 'open') throw new Error('Pairing code already used or expired — run `zuko share` on the host again.');
    const rawPeerKeyHex = String(found.peerKeyHex || toHex(found.peerKey)).toLowerCase();
    report('Connecting to host…');
    pairConn = await pairEp.connect(found.peerKey || rawPeerKeyHex, { protocol: PROTOCOL_PAIR, timeoutMs: 15000 });
    const req = { ed25519Pub: identity.publicKey, role: 'client', name: sanitizeLabel(opts.deviceLabel) || getDeviceName(), platform: 'web' };
    const { joiner, request } = await TokenPairJoiner.start({ token: keys, joinerKey: deviceSeed, req });
    report('Pairing with host…');
    await pairConn.send(request);
    const respFrame = await withTimeout(pairConn.receive(), 15000, 'Host did not answer pairing request (timed out).');
    let resp;
    try { resp = await joiner.finish(respFrame); } catch (err) { throw new Error('Pairing response rejected: ' + errMsg(err)); }
    const hostPubHex = toHex(resp.serverPub).toLowerCase();
    const existing = listSavedHosts().find((h) => h.hostPubHex.toLowerCase() === hostPubHex);
    const host = saveHost({
      name: sanitizeHostName(opts.name) || existing?.name || sanitizeHostName(resp.serverName) || sanitizeHostName(resp.assignedName) || hostPubHex.slice(0, 8),
      hostPubHex, rawPeerKeyHex, relayUrl,
      resumeTokenHex: existing ? existing.resumeTokenHex : toHex(randomBytes(16)),
      lastUsed: Date.now(),
      pairedAt: existing?.pairedAt || Date.now(),
    });
    setLastHostName(host.name);
    setAutoConnect(true);
    report('Paired.');
    return host;
  } finally {
    try { keys?.wipe?.(); } catch {}
    try { pairConn?.close(); } catch {}
    try { pairEp?.close(); } catch {}
  }
}

// ---- Shared WebRTC + session_auth channel base ----

class PeerLink {
  constructor(host, handlers = {}) {
    if (!host || !host.hostPubHex || !host.rawPeerKeyHex) throw new Error('invalid saved host');
    Object.assign(this, { host, handlers, wanted: false, connected: false, ep: null, conn: null, session: null, txChain: Promise.resolve(), seq: 0, currentPath: null });
  }

  _isLive(seq) { return this.wanted && seq === this.seq; }

  _teardown() {
    const { conn, ep } = this;
    this.conn = this.ep = null;
    try { conn?.close(); } catch {}
    try { ep?.close(); } catch {}
  }

  _reset(want = this.wanted) {
    this.wanted = want; this.connected = false; this.session = null; this._teardown();
    return ++this.seq;
  }

  disconnect(notify = true) {
    this._reset(false);
    if (notify) emit(this.handlers.onClosed);
  }

  async _openAuthed(seq, { kind, epSeed, authTimeoutMsg, rejectPrefix }) {
    const deviceSeed = getOrCreateDeviceSeed(), hostPub = fromHex(this.host.hostPubHex);
    const ep = await bindBrowser({ secretKey: epSeed || deviceSeed, relayUrl: this.host.relayUrl || getRelayUrl(), iceServers: getIceServers() });
    if (!this._isLive(seq)) { try { ep.close(); } catch {} return null; }
    this.ep = ep;
    const conn = await ep.connect(this.host.rawPeerKeyHex, { protocol: PROTOCOL_WEB, timeoutMs: 20000 });
    if (!this._isLive(seq)) { try { conn.close(); } catch {} return null; }
    this.conn = conn;
    const { bytes, cNonce, cEphSk } = await createClientAuth(deviceSeed, hostPub, kind);
    await conn.send(bytes);
    const resp = await withTimeout(conn.receive(), 15000, authTimeoutMsg);
    if (!this._isLive(seq)) return null;
    if (resp.length > 0 && resp[0] === 0xa3) {
      const err = new Error(rejectPrefix + (textDec.decode(resp.subarray(1)) || 'unauthorized'));
      err.fatal = true;
      throw err;
    }
    const session = await openServerAuthAndCreateSession(deviceSeed, hostPub, cNonce, cEphSk, kind, resp);
    if (!this._isLive(seq)) return null;
    this.session = session; this.txChain = Promise.resolve();
    return { conn, session };
  }

  async _runRx(conn, session, seq, decryptPrefix, onPlain) {
    try {
      while (this._isLive(seq)) {
        const wire = await conn.receive();
        if (!this._isLive(seq)) return;
        let plain;
        try { plain = await session.open(wire); } catch (err) { throw new Error(decryptPrefix + errMsg(err)); }
        if (!this._isLive(seq)) return;
        onPlain(plain);
      }
    } catch (err) {
      if (this._isLive(seq)) this._drop(err, seq);
    }
  }

  _enqueue(plain, seq = this.seq) {
    if (!this._isLive(seq) || !this.session || !this.conn) return Promise.resolve();
    const run = this.txChain.then(async () => {
      if (!this._isLive(seq) || !this.session || !this.conn) return;
      const wire = await this.session.seal(plain);
      if (wire.byteLength > MAX_AEAD_WIRE_BYTES) throw new Error('AEAD frame exceeds wire limit');
      await this.conn.send(wire);
    });
    this.txChain = run.catch((err) => { if (seq === this.seq) this._drop(err, seq); });
    return this.txChain;
  }
}

// ---- Terminal connection ("zuko-web/1", kind=1, Frame protocol over AEAD) ----

export class TerminalConnection extends PeerLink {
  constructor(host, handlers = {}) {
    super(host, handlers);
    this.lastOffset = 0n; this.backoffMs = 1000; this.retryTimer = null; this.dimsProvider = null;
  }

  setDimsProvider(fn) { this.dimsProvider = fn; }
  _clearRetry() { if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; } }
  start(opts = {}) { this.backoffMs = 1000; this._clearRetry(); return this._attempt(Boolean(opts.passive)); }
  reconnect(opts = {}) { return this.start(opts); }
  disconnect(notify = true) { this._clearRetry(); super.disconnect(notify); }
  sendFrame(frameBytes) { return this._enqueue(frameBytes, this.seq); }

  sendBytes(bytes) {
    if (!bytes || !bytes.length) return Promise.resolve();
    let last = Promise.resolve();
    for (const frame of encodeDataChunks(bytes)) last = this._enqueue(frame, this.seq);
    return last;
  }

  async _attempt(passive) {
    const seq = this._reset(true);
    emit(this.handlers.onStatus, 'connecting', passive ? 'reconnecting…' : 'connecting…');
    try {
      const opened = await this._openAuthed(seq, { kind: AUTH_KIND_TERM, authTimeoutMsg: 'session_auth timed out', rejectPrefix: 'Host rejected auth: ' });
      if (!opened) return;
      const d = (this.dimsProvider && this.dimsProvider()) || { cols: 80, rows: 24, pixelWidth: 800, pixelHeight: 480 };
      await this._enqueue(encodeResume(fromHex(this.host.resumeTokenHex), this.lastOffset, d.cols, d.rows, d.pixelWidth, d.pixelHeight, passive), seq);
      if (!this._isLive(seq)) return;
      this._runRx(opened.conn, opened.session, seq, 'session decrypt failed: ', (plain) => {
        const { frames, consumed } = decodeFrames(plain);
        if (consumed !== plain.length || frames.length !== 1) throw new Error('malformed terminal frame');
        const f = frames[0];
        if (f.tag === TAG_PING) { this._enqueue(encodeFrame(TAG_PONG, f.payload), seq); return; }
        if (f.tag === TAG_RESUMED) {
          if (f.payload.length >= 26) this.lastOffset = new DataView(f.payload.buffer, f.payload.byteOffset, f.payload.byteLength).getBigUint64(16, false);
          this.backoffMs = 1000;
          if (!this.connected) {
            this.connected = true; this.currentPath = routePath(opened.conn) || 'direct';
            emit(this.handlers.onPath, this.currentPath); emit(this.handlers.onConnected, this.currentPath);
          }
        } else if (f.tag === TAG_ERROR && (f.payload[0] || 0) === 1) {
          emit(this.handlers.onFrame, f);
          const err = new Error(textDec.decode(f.payload.subarray(1)) || 'Host rejected session');
          err.fatal = true;
          throw err;
        }
        tryCall(this.handlers.onFrame, 'frame handler error', f);
      }).catch(() => {});
    } catch (err) {
      if (this._isLive(seq)) this._drop(err, seq);
    }
  }

  _drop(err, seq) {
    if (seq !== this.seq) return;
    const fatal = Boolean(err && err.fatal);
    this._reset(this.wanted && !fatal);
    if (fatal) { emit(this.handlers.onStatus, 'error', 'error'); emit(this.handlers.onError, err, true); emit(this.handlers.onClosed); return; }
    if (!this.wanted) return;
    emit(this.handlers.onDrop, err);
    if (this.retryTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(10000, this.backoffMs * 2);
    emit(this.handlers.onStatus, 'reconnecting', `reconnecting in ${Math.round(delay / 1000)}s…`);
    this.retryTimer = setTimeout(() => { this.retryTimer = null; if (this.wanted) this._attempt(true).catch(() => {}); }, delay);
  }
}

// ---- Desktop connection ("zuko-web/1", kind=3, binary desktop messages over AEAD) ----

export class DesktopConnection extends PeerLink {
  constructor(host, handlers = {}) { super(host, handlers); this.tileChain = Promise.resolve(); this.tileGen = 0; this.lastInfoKey = ''; }
  send(bytes) { return this._enqueue(bytes, this.seq); }
  requestKeyframe() { return this._enqueue(encodeKeyframeRequest(), this.seq); }
  reconfigure(opts = {}) {
    if (!this.connected) return Promise.resolve();
    this.tileGen++;
    return this._enqueue(encodeDesktopAttach(ZERO_16, opts.maxW || 1280, opts.maxH || 720, opts.fps || 30, opts), this.seq);
  }

  async connect(opts = {}) {
    const seq = this._reset(true);
    this.txChain = this.tileChain = Promise.resolve();
    this.tileGen++;
    this.lastInfoKey = '';
    emit(this.handlers.onStatus, 'connecting', 'desktop…');
    try {
      const opened = await this._openAuthed(seq, { kind: AUTH_KIND_DESKTOP, epSeed: randomBytes(32), authTimeoutMsg: 'desktop session_auth timed out', rejectPrefix: 'Host rejected desktop auth: ' });
      if (!opened) return;
      await this._enqueue(encodeDesktopAttach(ZERO_16, opts.maxW || 1280, opts.maxH || 720, opts.fps || 30, opts), seq);
      if (!this._isLive(seq)) return;
      this.currentPath = routePath(opened.conn) || 'direct'; this.connected = true;
      emit(this.handlers.onConnected, this.currentPath);
      this._runRx(opened.conn, opened.session, seq, 'desktop decrypt failed: ', (plain) => {
        if (!plain.length) return;
        const tag = plain[0];
        if (tag === DTAG_INFO && plain.length >= 6) {
          const dv = new DataView(plain.buffer, plain.byteOffset, plain.byteLength);
          const info = { w: dv.getUint16(1), h: dv.getUint16(3), fps: plain[5], backend: textDec.decode(plain.subarray(6)) };
          const infoKey = `${info.w}x${info.h}:${info.backend}`;
          if (infoKey !== this.lastInfoKey) { this.lastInfoKey = infoKey; this.tileGen++; }
          tryCall(this.handlers.onInfo, 'desktop info handler error', info);
        } else if (tag === DTAG_STATUS && plain.length >= 2) {
          tryCall(this.handlers.onStatusMsg, 'desktop status handler error', { code: plain[1], msg: textDec.decode(plain.subarray(2)) });
        } else if (tag === DTAG_VIDEO) {
          tryCall(this.handlers.onVideo, 'desktop video handler error', plain);
        } else if (tag === DTAG_AUDIO) {
          tryCall(this.handlers.onAudio, 'desktop audio handler error', plain);
        } else if (tag === DTAG_RTC_SIGNAL && plain.length >= 2) {
          try {
            const parsed = JSON.parse(textDec.decode(plain.subarray(1)));
            tryCall(this.handlers.onRtcSignal, 'desktop rtc signal handler error', parsed);
          } catch {}
        } else if (tag === DTAG_TILES) {
          const payload = plain.slice(1);
          const gen = this.tileGen;
          this.tileChain = this.tileChain.then(async () => {
            if (!this._isLive(seq) || gen !== this.tileGen) return;
            const decoded = await decodeTilePayloadToOps(payload);
            if (this._isLive(seq) && gen === this.tileGen) tryCall(this.handlers.onTiles, 'desktop tile draw error', decoded);
          }).catch((err) => { if (this._isLive(seq)) this._drop(err, seq); });
        }
      }).catch(() => {});
    } catch (err) {
      if (this._isLive(seq)) this._drop(err, seq);
    }
  }

  _drop(err, seq) {
    if (seq !== this.seq) return;
    this._reset(false);
    emit(this.handlers.onError, err, Boolean(err && err.fatal));
    emit(this.handlers.onClosed);
  }
}
