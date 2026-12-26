import { loadBloodVt } from './vt_wasm.js';

const TAG_DATA = 0x00;
const TAG_RESIZE = 0x01;
const TAG_PING = 0x04;
const TAG_PONG = 0x05;
const TAG_ERROR = 0x09;
const TAG_RESUME = 0x0e;
const TAG_RESUMED = 0x0f;
const TAG_TAKEOVER = 0x10;
const TAG_OWNERSHIP = 0x11;
const TAG_DATA_CHUNK = 0x12;

const DTAG_INFO = 0x20;
const DTAG_FRAME_JPEG = 0x21;
const DTAG_STATUS = 0x22;
const DTAG_FRAME_H264 = 0x23;
const DTAG_ATTACH = 0x30;
const DTAG_POINTER_MOVE = 0x31;
const DTAG_POINTER_BTN = 0x32;
const DTAG_POINTER_SCROLL = 0x33;
const DTAG_KEY = 0x34;
const DTAG_KEYFRAME = 0x35;

const RESUME_MODE_REHYDRATE = 1;

const STORAGE_CLIENT_KEY = 'zuko-pwa-client-key-v1';
const STORAGE_HOST_TOKEN_PREFIX = 'zuko-pwa-token:';

// Strips ESC, C0/C1 control chars (preserving \t, \n, \r), DEL, and Unicode BiDi overrides/isolates
// to prevent escape-sequence injection and Trojan-Source spoofing on paste.
function sanitizePasteText(str) {
  let out = '';
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    if (cp === 0x09 || cp === 0x0a || cp === 0x0d) {
      out += ch;
    } else if (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) {
      continue;
    } else if (
      cp === 0x061c ||
      cp === 0x200e ||
      cp === 0x200f ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2066 && cp <= 0x2069)
    ) {
      continue;
    } else {
      out += ch;
    }
  }
  return out;
}

const textEnc = new TextEncoder();
const textDec = new TextDecoder('utf-8', { ignoreBOM: true });

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function getOrCreateClientKey() {
  const existing = localStorage.getItem(STORAGE_CLIENT_KEY);
  if (existing && /^[0-9a-f]{64}$/.test(existing)) {
    return hexToBytes(existing);
  }
  const key = new Uint8Array(32);
  crypto.getRandomValues(key);
  localStorage.setItem(STORAGE_CLIENT_KEY, bytesToHex(key));
  return key;
}

async function deriveSessionToken(clientSecret, hostId) {
  const prefix = textEnc.encode('zuko-session-token-v1');
  const hostBytes = textEnc.encode(hostId);
  const input = new Uint8Array(prefix.length + clientSecret.length + hostBytes.length);
  input.set(prefix, 0);
  input.set(clientSecret, prefix.length);
  input.set(hostBytes, prefix.length + clientSecret.length);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  return digest.slice(0, 16);
}

function encodeFrame(tag, payload) {
  const frame = new Uint8Array(3 + payload.length);
  frame[0] = tag;
  frame[1] = (payload.length >>> 8) & 0xff;
  frame[2] = payload.length & 0xff;
  frame.set(payload, 3);
  return frame;
}

function encodeResume(token16, lastOffset, cols, rows, pxW, pxH, passive) {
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

function encodeTakeover(cols, rows, pxW, pxH) {
  const payload = new Uint8Array(8);
  const dv = new DataView(payload.buffer);
  dv.setUint16(0, cols, false);
  dv.setUint16(2, rows, false);
  dv.setUint16(4, pxW, false);
  dv.setUint16(6, pxH, false);
  return encodeFrame(TAG_TAKEOVER, payload);
}

function encodeResize(cols, rows, pxW, pxH) {
  const payload = new Uint8Array(8);
  const dv = new DataView(payload.buffer);
  dv.setUint16(0, cols, false);
  dv.setUint16(2, rows, false);
  dv.setUint16(4, pxW, false);
  dv.setUint16(6, pxH, false);
  return encodeFrame(TAG_RESIZE, payload);
}

function encodeDesktopAttach(token16, maxW, maxH, fps, wantH264) {
  const out = new Uint8Array(23);
  out[0] = DTAG_ATTACH;
  out.set(token16, 1);
  const dv = new DataView(out.buffer);
  dv.setUint16(17, maxW, false);
  dv.setUint16(19, maxH, false);
  out[21] = fps;
  out[22] = wantH264 ? 1 : 0;
  return out;
}

function encodePointerMove(nx, ny) {
  const out = new Uint8Array(5);
  out[0] = DTAG_POINTER_MOVE;
  const dv = new DataView(out.buffer);
  dv.setUint16(1, nx, false);
  dv.setUint16(3, ny, false);
  return out;
}

function encodePointerBtn(nx, ny, button, pressed) {
  const out = new Uint8Array(7);
  out[0] = DTAG_POINTER_BTN;
  const dv = new DataView(out.buffer);
  dv.setUint16(1, nx, false);
  dv.setUint16(3, ny, false);
  out[5] = button;
  out[6] = pressed ? 1 : 0;
  return out;
}

function encodePointerScroll(dx, dy) {
  const out = new Uint8Array(5);
  out[0] = DTAG_POINTER_SCROLL;
  const dv = new DataView(out.buffer);
  dv.setInt16(1, Math.max(-32768, Math.min(32767, dx)), false);
  dv.setInt16(3, Math.max(-32768, Math.min(32767, dy)), false);
  return out;
}

function encodeDesktopKey(keysym, pressed) {
  const out = new Uint8Array(6);
  out[0] = DTAG_KEY;
  const dv = new DataView(out.buffer);
  dv.setUint32(1, keysym >>> 0, false);
  out[5] = pressed ? 1 : 0;
  return out;
}

function keyToX11Keysym(key) {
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

function encodeDataChunks(bytes) {
  const chunks = [];
  for (let off = 0; off < bytes.length; off += 32768) {
    chunks.push(encodeFrame(TAG_DATA, bytes.subarray(off, off + 32768)));
  }
  return chunks;
}

function decodeFrames(buf) {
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

class ZukoWebApp {
  constructor() {
    this.canvas = document.getElementById('term-canvas');
    this.deskView = document.getElementById('desktop-view');
    this.deskVideoWrap = document.getElementById('desktop-video-wrap');
    this.deskCanvas = document.getElementById('desktop-canvas');
    this.deskCtx = this.deskCanvas.getContext('2d');
    this.deskCursorEl = document.getElementById('desk-cursor');
    this.deskHud = document.getElementById('desktop-hud');
    this.trackpadPanel = document.getElementById('trackpad-panel');
    this.trackpadSurface = document.getElementById('trackpad-surface');
    this.gamepadPanel = document.getElementById('gamepad-panel');
    this.extraKeysEl = document.getElementById('extra-keys');
    this.deskKeysEl = document.getElementById('desktop-keys');
    this.modeTermBtn = document.getElementById('btn-mode-term');
    this.modeDeskBtn = document.getElementById('btn-mode-desk');
    this.stage = document.getElementById('terminal-stage');
    this.mobileInput = document.getElementById('mobile-input');
    this.statusPill = document.getElementById('status-pill');
    this.titleEl = document.getElementById('term-title');
    this.overlay = document.getElementById('overlay-banner');
    this.overlayMsg = document.getElementById('overlay-message');
    this.lanBtn = document.getElementById('btn-lan');
    this.pairBtn = document.getElementById('btn-pair');
    this.takeoverBtn = document.getElementById('btn-takeover');
    this.readonlyBanner = document.getElementById('readonly-banner');
    this.pairDialog = document.getElementById('pair-dialog');
    this.pairForm = document.getElementById('pair-form');
    this.pairCodeInput = document.getElementById('pair-code');
    this.pairLabelInput = document.getElementById('pair-label');
    this.pairError = document.getElementById('pair-error');

    this.mode = 'term';
    this.vt = null;
    this.ws = null;
    this.attached = false;
    this.isOwner = true;
    this.lastRxOffset = 0n;
    this.rxBuf = new Uint8Array(0);
    this.reconnectDelay = 1000;
    this.reconnectTimer = null;
    this.connectSeq = 0;
    this.stickyCtrl = false;
    this.stickyAlt = false;
    this.kbdOpen = false;
    this.hostInfo = null;
    this.touchY = null;

    this.deskWs = null;
    this.deskSeq = 0;
    this.deskRendering = false;
    this.h264Decoder = null;
    this.h264NeedKey = true;
    this.h264Ts = 0;
    this.deskRect = { x: 0, y: 0, w: 1, h: 1 };
    this.deskCursor = { nx: 32768, ny: 32768 };
    this.deskInputMode = 'pad'; // 'pad' | 'steam' | 'touch'
    this.deskModeUserChosen = false;
    this.deskTouch = null;
    this.padPointers = new Map();
    this.padGesture = null;
    this.gpRepeatTimers = new Map();
  }

  setStatus(state, label) {
    this.statusPill.dataset.state = state;
    this.statusPill.textContent = label;
  }

  setOwnership(isOwner) {
    this.isOwner = Boolean(isOwner);
    if (this.takeoverBtn) this.takeoverBtn.hidden = !this.attached || this.isOwner;
    if (this.readonlyBanner) this.readonlyBanner.hidden = !this.attached || this.isOwner;
    if (this.attached) {
      this.setStatus(this.isOwner ? 'connected' : 'readonly', this.isOwner ? 'connected' : 'read-only');
    }
  }

  requestTakeover() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.attached || !this.vt) return;
    const dim = this.vt.fitToContainer(this.stage);
    this.ws.send(encodeTakeover(dim.cols, dim.rows, dim.pixelWidth, dim.pixelHeight));
  }

  showOverlay(msg) {
    this.overlayMsg.textContent = msg;
    this.overlay.hidden = false;
    if (this.pairBtn) this.pairBtn.hidden = false;
  }

  hideOverlay() {
    this.overlay.hidden = true;
    if (this.pairBtn) this.pairBtn.hidden = Boolean(this.getSavedToken());
  }

  tokenKey() {
    return STORAGE_HOST_TOKEN_PREFIX + location.origin;
  }

  getSavedToken() {
    const hex = localStorage.getItem(this.tokenKey());
    if (hex && /^[0-9a-f]{32}$/.test(hex)) return hexToBytes(hex);
    return null;
  }

  saveToken(token16) {
    localStorage.setItem(this.tokenKey(), bytesToHex(token16));
    if (this.pairBtn) this.pairBtn.hidden = true;
  }

  clearToken() {
    localStorage.removeItem(this.tokenKey());
    if (this.pairBtn) this.pairBtn.hidden = false;
  }

  async init() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }

    this.setStatus('connecting', 'loading vt…');
    this.vt = await loadBloodVt(this.canvas);
    this.vt.fitToContainer(this.stage);

    this.bindEvents();
    this.bindViewportResize();

    await this.fetchHostInfo();

    // Auto-handle `#pair=<code>` OR `#token=<32hex>&mode=desktop` (seamless LAN handoff) and scrub hash.
    const hash = location.hash || '';
    const pairMatch = hash.match(/pair=([a-zA-Z0-9-]+)/);
    if (pairMatch) {
      history.replaceState(null, '', location.pathname + location.search);
      this.pairCodeInput.value = pairMatch[1];
      await this.submitPairing(pairMatch[1], this.defaultDeviceLabel());
      return;
    }
    const tokMatch = hash.match(/token=([0-9a-f]{32})/i);
    const modeMatch = hash.match(/mode=(desktop|term)/i);
    if (tokMatch) {
      history.replaceState(null, '', location.pathname + location.search);
      this.saveToken(hexToBytes(tokMatch[1].toLowerCase()));
    }

    if (this.getSavedToken()) {
      this.connect();
      if (modeMatch && modeMatch[1].toLowerCase() === 'desktop') {
        this.setMode('desktop');
      }
    } else {
      this.setStatus('disconnected', 'unpaired');
      this.showOverlay('Scan a Zuko QR code or enter a pairing code to connect.');
    }
  }

  defaultDeviceLabel() {
    const ua = navigator.userAgent || '';
    if (/iPhone|iPad/i.test(ua)) return 'ios-pwa';
    if (/Android/i.test(ua)) return 'android-pwa';
    return 'web-pwa';
  }

  async fetchHostInfo() {
    try {
      const resp = await fetch('/api/info', { cache: 'no-store' });
      if (resp.ok) {
        this.hostInfo = await resp.json();
        if (this.hostInfo.label) this.titleEl.textContent = this.hostInfo.label;
        this.updateLanButton();
      }
    } catch {}
  }

  updateLanButton() {
    if (!this.lanBtn || !this.hostInfo) return;
    const isRemote = location.protocol === 'https:';
    if (isRemote && this.hostInfo.lan_url) {
      this.lanBtn.textContent = 'LAN';
      this.lanBtn.dataset.targetUrl = this.hostInfo.lan_url;
      this.lanBtn.hidden = false;
    } else if (!isRemote && this.hostInfo.remote_url && this.hostInfo.remote_url.startsWith('https://')) {
      this.lanBtn.textContent = 'Remote';
      this.lanBtn.dataset.targetUrl = this.hostInfo.remote_url;
      this.lanBtn.hidden = false;
    } else {
      this.lanBtn.hidden = true;
    }
  }

  async submitPairing(code, label) {
    this.pairError.hidden = true;
    if (!this.hostInfo) await this.fetchHostInfo();
    if (!this.hostInfo || !this.hostInfo.host_id) {
      this.pairError.textContent = 'Host unreachable; check your connection.';
      this.pairError.hidden = false;
      if (!this.pairDialog.open) this.pairDialog.showModal();
      return;
    }

    const clientKey = getOrCreateClientKey();
    const token = await deriveSessionToken(clientKey, this.hostInfo.host_id);
    try {
      const resp = await fetch('/api/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code: code.trim(),
          token_hex: bytesToHex(token),
          label: (label || this.defaultDeviceLabel()).trim(),
        }),
      });
      if (!resp.ok) {
        const msg = await resp.text();
        this.pairError.textContent = msg || `Pairing failed (${resp.status})`;
        this.pairError.hidden = false;
        if (!this.pairDialog.open) this.pairDialog.showModal();
        return;
      }
      this.saveToken(token);
      if (this.pairDialog.open) this.pairDialog.close();
      this.hideOverlay();
      this.connect();
    } catch (err) {
      this.pairError.textContent = String(err);
      this.pairError.hidden = false;
      if (!this.pairDialog.open) this.pairDialog.showModal();
    }
  }

  async mintTicket(token16, purpose) {
    const resp = await fetch('/api/ticket', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({
        token_hex: bytesToHex(token16),
        purpose,
      }),
    });
    if (resp.status === 401 || resp.status === 403) {
      const err = new Error('Client token not authorized. Re-pair with host.');
      err.fatalAuth = true;
      throw err;
    }
    if (!resp.ok) {
      throw new Error(`ticket request failed (${resp.status})`);
    }
    const data = await resp.json();
    if (!data || !data.ticket) {
      throw new Error('empty websocket ticket');
    }
    return data.ticket;
  }

  scheduleReconnect(passive) {
    clearTimeout(this.reconnectTimer);
    this.setStatus('disconnected', 'reconnecting…');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectDelay = Math.min(15000, this.reconnectDelay * 2);
      this.connect({ passive });
    }, this.reconnectDelay);
  }

  async connect(opts = {}) {
    const passive = Boolean(opts.passive);
    const seq = ++this.connectSeq;
    clearTimeout(this.reconnectTimer);
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
    const token = this.getSavedToken();
    if (!token) {
      this.setStatus('disconnected', 'unpaired');
      this.showOverlay('Pair this device to open a shell.');
      return;
    }

    this.attached = false;
    this.setOwnership(true);
    this.rxBuf = new Uint8Array(0);
    this.setStatus('connecting', 'connecting…');
    this.hideOverlay();

    let ticketQuery = '';
    try {
      const ticket = await this.mintTicket(token, 'terminal');
      if (seq !== this.connectSeq) return;
      ticketQuery = `?ticket=${encodeURIComponent(ticket)}`;
    } catch (err) {
      if (seq !== this.connectSeq) return;
      if (err && err.fatalAuth) {
        this.setStatus('error', 'unauthorized');
        this.showOverlay(err.message);
        return;
      }
      this.scheduleReconnect(true);
      return;
    }

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${location.host}/ws${ticketQuery}`;
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = () => {
      if (seq !== this.connectSeq) {
        ws.close();
        return;
      }
      const dim = this.vt.fitToContainer(this.stage);
      ws.send(encodeResume(token, this.lastRxOffset, dim.cols, dim.rows, dim.pixelWidth, dim.pixelHeight, passive));
    };

    ws.onmessage = (ev) => {
      if (seq !== this.connectSeq || !(ev.data instanceof ArrayBuffer)) return;
      const incoming = new Uint8Array(ev.data);
      const merged = new Uint8Array(this.rxBuf.length + incoming.length);
      merged.set(this.rxBuf, 0);
      merged.set(incoming, this.rxBuf.length);
      const { frames, consumed } = decodeFrames(merged);
      this.rxBuf = merged.slice(consumed);

      let needsRender = false;
      for (const f of frames) {
        if (f.tag === TAG_RESUMED && f.payload.length === 26) {
          const dv = new DataView(f.payload.buffer, f.payload.byteOffset, f.payload.byteLength);
          this.lastRxOffset = dv.getBigUint64(16, false);
          const mode = f.payload[24];
          const isOwner = f.payload[25] !== 0;
          this.attached = true;
          this.reconnectDelay = 1000;
          this.setOwnership(isOwner);
          if (mode === RESUME_MODE_REHYDRATE) {
            needsRender = true;
          }
        } else if (f.tag === TAG_OWNERSHIP && f.payload.length >= 1) {
          this.setOwnership(f.payload[0] !== 0);
        } else if (f.tag === TAG_DATA_CHUNK && f.payload.length >= 8) {
          const dv = new DataView(f.payload.buffer, f.payload.byteOffset, f.payload.byteLength);
          const offset = dv.getBigUint64(0, false);
          const chunk = f.payload.subarray(8);
          this.lastRxOffset = offset + BigInt(chunk.length);
          const { dirty, title } = this.vt.feed(chunk);
          if (dirty) needsRender = true;
          if (title) this.titleEl.textContent = title;
        } else if (f.tag === TAG_DATA) {
          // Non-offset-advancing VT rehydration snapshot; host vt_mirror answers VT queries centrally.
          const { dirty, title } = this.vt.feed(f.payload);
          if (dirty) needsRender = true;
          if (title) this.titleEl.textContent = title;
        } else if (f.tag === TAG_PING) {
          ws.send(encodeFrame(TAG_PONG, f.payload));
        } else if (f.tag === TAG_ERROR) {
          const code = f.payload[0] || 0;
          const msg = textDec.decode(f.payload.subarray(1));
          this.setStatus('error', code === 1 ? 'unauthorized' : 'error');
          this.showOverlay(msg || 'Connection rejected by host.');
          ws.onclose = null;
          ws.close();
          return;
        }
      }
      if (needsRender) this.vt.render();
    };

    ws.onclose = () => {
      if (seq !== this.connectSeq) return;
      this.attached = false;
      if (this.takeoverBtn) this.takeoverBtn.hidden = true;
      if (this.readonlyBanner) this.readonlyBanner.hidden = true;
      // Passive auto-reconnect avoids stealing resize/input ownership from another active client.
      this.scheduleReconnect(true);
    };

    ws.onerror = () => {
      if (seq !== this.connectSeq) return;
      this.setStatus('error', 'socket error');
    };
  }

  sendBytes(bytes) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.attached || !this.isOwner) return;
    for (const frame of encodeDataChunks(bytes)) {
      this.ws.send(frame);
    }
  }

  sendText(str) {
    if (!str) return;
    let out = str;
    if (this.stickyCtrl && out.length === 1) {
      const code = out.toUpperCase().charCodeAt(0);
      if (code >= 64 && code <= 95) {
        out = String.fromCharCode(code - 64);
      }
      this.setSticky('ctrl', false);
    }
    if (this.stickyAlt) {
      out = '\x1b' + out;
      this.setSticky('alt', false);
    }
    this.sendBytes(textEnc.encode(out));
  }

  setSticky(mod, on) {
    if (mod === 'ctrl') this.stickyCtrl = on;
    if (mod === 'alt') this.stickyAlt = on;
    const btn = document.querySelector(`.key-btn[data-mod="${mod}"]`);
    if (btn) btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }

  encodeKeyEvent(ev) {
    if (ev.isComposing || ev.keyCode === 229) return null;
    const ctrl = ev.ctrlKey || this.stickyCtrl;
    const alt = ev.altKey || this.stickyAlt;

    const map = {
      Enter: '\r',
      Backspace: '\x7f',
      Tab: ev.shiftKey ? '\x1b[Z' : '\t',
      Escape: '\x1b',
      ArrowUp: '\x1b[A',
      ArrowDown: '\x1b[B',
      ArrowRight: '\x1b[C',
      ArrowLeft: '\x1b[D',
      Home: '\x1b[H',
      End: '\x1b[F',
      Delete: '\x1b[3~',
      PageUp: '\x1b[5~',
      PageDown: '\x1b[6~',
    };

    if (map[ev.key]) {
      if (this.stickyCtrl) this.setSticky('ctrl', false);
      if (this.stickyAlt) this.setSticky('alt', false);
      return map[ev.key];
    }

    if (ev.key.length === 1 && !ev.metaKey) {
      let ch = ev.key;
      if (ctrl) {
        const up = ch.toUpperCase().charCodeAt(0);
        if (up >= 64 && up <= 95) ch = String.fromCharCode(up - 64);
        if (this.stickyCtrl) this.setSticky('ctrl', false);
      }
      if (alt) {
        ch = '\x1b' + ch;
        if (this.stickyAlt) this.setSticky('alt', false);
      }
      return ch;
    }
    return null;
  }

  fitDesktopCanvas() {
    const dpr = window.devicePixelRatio || 1;
    const rect = this.deskVideoWrap.getBoundingClientRect();
    const w = Math.max(120, Math.floor(rect.width));
    const h = Math.max(80, Math.floor(rect.height));
    this.deskCanvas.width = Math.floor(w * dpr);
    this.deskCanvas.height = Math.floor(h * dpr);
    this.deskCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.deskCtx.fillStyle = '#000000';
    this.deskCtx.fillRect(0, 0, w, h);
    this.updateDeskCursorVisual();
    return { w, h };
  }

  updateDeskCursorVisual() {
    if (!this.deskCursorEl) return;
    const show = this.mode === 'desktop' && this.deskInputMode === 'pad';
    this.deskCursorEl.hidden = !show;
    if (!show) return;
    const px = this.deskRect.x + (this.deskCursor.nx / 65535) * this.deskRect.w;
    const py = this.deskRect.y + (this.deskCursor.ny / 65535) * this.deskRect.h;
    this.deskCursorEl.style.transform = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0)`;
  }

  setDesktopInputMode(dmode, userChosen = true) {
    if (userChosen) this.deskModeUserChosen = true;
    this.deskInputMode = dmode;
    this.deskView.dataset.dmode = dmode;
    this.trackpadPanel.hidden = dmode !== 'pad';
    this.gamepadPanel.hidden = dmode !== 'steam';
    for (const btn of this.deskKeysEl.querySelectorAll('.key-btn[data-dmode]')) {
      btn.setAttribute('aria-pressed', btn.dataset.dmode === dmode ? 'true' : 'false');
    }
    this.updateDeskCursorVisual();
    requestAnimationFrame(() => this.fitDesktopCanvas());
  }

  setMode(nextMode) {
    if (this.mode === nextMode) return;
    this.mode = nextMode;
    const isDesk = nextMode === 'desktop';
    this.modeTermBtn.setAttribute('aria-selected', isDesk ? 'false' : 'true');
    this.modeDeskBtn.setAttribute('aria-selected', isDesk ? 'true' : 'false');
    this.canvas.hidden = isDesk;
    this.extraKeysEl.hidden = isDesk;
    this.deskView.hidden = !isDesk;
    this.deskKeysEl.hidden = !isDesk;
    if (isDesk) {
      this.setDesktopInputMode(this.deskInputMode, false);
      this.connectDesktop();
    } else {
      this.disconnectDesktop();
      if (this.vt) this.vt.fitToContainer(this.stage);
      if (this.attached) this.setOwnership(this.isOwner);
    }
  }

  closeH264Decoder() {
    if (this.h264Decoder) {
      try { this.h264Decoder.close(); } catch {}
      this.h264Decoder = null;
    }
    this.h264NeedKey = true;
  }

  drawDesktopImage(img, iw, ih) {
    const rect = this.deskVideoWrap.getBoundingClientRect();
    const sw = Math.max(120, Math.floor(rect.width));
    const sh = Math.max(80, Math.floor(rect.height));
    const scale = Math.min(sw / iw, sh / ih);
    const dw = Math.floor(iw * scale);
    const dh = Math.floor(ih * scale);
    const dx = Math.floor((sw - dw) / 2);
    const dy = Math.floor((sh - dh) / 2);
    this.deskRect = { x: dx, y: dy, w: Math.max(1, dw), h: Math.max(1, dh) };
    this.deskCtx.fillStyle = '#000000';
    this.deskCtx.fillRect(0, 0, sw, sh);
    this.deskCtx.drawImage(img, dx, dy, dw, dh);
    this.updateDeskCursorVisual();
    if (this.mode === 'desktop') this.setStatus('connected', 'desktop');
  }

  ensureH264Decoder() {
    if (this.h264Decoder && this.h264Decoder.state !== 'closed') return this.h264Decoder;
    if (typeof VideoDecoder === 'undefined') return null;
    this.h264NeedKey = true;
    const dec = new VideoDecoder({
      output: (frame) => {
        try {
          this.drawDesktopImage(frame, frame.displayWidth || frame.codedWidth, frame.displayHeight || frame.codedHeight);
        } finally {
          frame.close();
        }
      },
      error: () => {
        this.closeH264Decoder();
        this.sendDesk(new Uint8Array([DTAG_KEYFRAME]));
      },
    });
    dec.configure({
      codec: 'avc1.42c01f',
      optimizeForLatency: true,
      hardwareAcceleration: 'prefer-hardware',
    });
    this.h264Decoder = dec;
    return dec;
  }

  disconnectDesktop() {
    this.deskSeq++;
    this.closeH264Decoder();
    if (this.deskWs) {
      this.deskWs.onclose = null;
      this.deskWs.close();
      this.deskWs = null;
    }
  }

  async connectDesktop() {
    const seq = ++this.deskSeq;
    if (this.deskWs) {
      this.deskWs.onclose = null;
      this.deskWs.close();
      this.deskWs = null;
    }
    const token = this.getSavedToken();
    if (!token) {
      this.setStatus('disconnected', 'unpaired');
      this.showOverlay('Pair this device to view the desktop.');
      return;
    }
    this.hideOverlay();
    this.setStatus('connecting', 'desktop…');
    this.deskHud.textContent = 'connecting…';

    let ticketQuery = '';
    try {
      const ticket = await this.mintTicket(token, 'desktop');
      if (seq !== this.deskSeq || this.mode !== 'desktop') return;
      ticketQuery = `?ticket=${encodeURIComponent(ticket)}`;
    } catch (err) {
      if (seq !== this.deskSeq) return;
      this.setStatus('error', err && err.fatalAuth ? 'unauthorized' : 'desktop err');
      this.deskHud.textContent = String(err.message || err);
      return;
    }

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws/desktop${ticketQuery}`);
    ws.binaryType = 'arraybuffer';
    this.deskWs = ws;

    ws.onopen = () => {
      if (seq !== this.deskSeq) { ws.close(); return; }
      const narrow = window.innerWidth < 700;
      const maxW = narrow ? 960 : 1280;
      const maxH = narrow ? 540 : 720;
      const wantH264 = typeof VideoDecoder !== 'undefined';
      ws.send(encodeDesktopAttach(token, maxW, maxH, 24, wantH264));
    };

    ws.onmessage = async (ev) => {
      if (seq !== this.deskSeq || !(ev.data instanceof ArrayBuffer)) return;
      const buf = new Uint8Array(ev.data);
      if (buf.length < 1) return;
      const tag = buf[0];
      if (tag === DTAG_INFO && buf.length >= 6) {
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const w = dv.getUint16(1, false);
        const h = dv.getUint16(3, false);
        const fps = buf[5];
        const backend = textDec.decode(buf.subarray(6));
        this.setStatus('connected', 'desktop');
        this.deskHud.textContent = `${w}×${h} · ${fps}fps · ${backend}`;
        // Auto-select Steam D-pad mode on touch screens when connected to Gamescope/Steam.
        if (!this.deskModeUserChosen && backend.startsWith('steam-gamescope') && window.matchMedia('(pointer: coarse)').matches) {
          this.setDesktopInputMode('steam', false);
        }
      } else if (tag === DTAG_STATUS && buf.length >= 2) {
        const code = buf[1];
        const msg = textDec.decode(buf.subarray(2));
        if (code !== 0) {
          this.setStatus('error', 'desktop err');
          this.deskHud.textContent = msg || 'desktop error';
        } else if (msg) {
          this.deskHud.textContent = msg;
        }
      } else if (tag === DTAG_FRAME_H264 && buf.length > 6) {
        const isKey = (buf[1] & 1) !== 0;
        const dec = this.ensureH264Decoder();
        if (!dec) return;
        if (this.h264NeedKey && !isKey) return;
        if (!isKey && dec.decodeQueueSize > 2) return;
        this.h264NeedKey = false;
        this.h264Ts += 33333;
        try {
          dec.decode(new EncodedVideoChunk({
            type: isKey ? 'key' : 'delta',
            timestamp: this.h264Ts,
            data: buf.subarray(6),
          }));
        } catch {
          this.closeH264Decoder();
        }
      } else if (tag === DTAG_FRAME_JPEG && buf.length > 9) {
        if (this.deskRendering) return;
        this.deskRendering = true;
        try {
          const blob = new Blob([buf.subarray(9)], { type: 'image/jpeg' });
          const bmp = await createImageBitmap(blob);
          this.drawDesktopImage(bmp, bmp.width, bmp.height);
          bmp.close();
        } catch {}
        this.deskRendering = false;
      }
    };

    ws.onclose = () => {
      if (seq !== this.deskSeq || this.mode !== 'desktop') return;
      this.setStatus('disconnected', 'desktop closed');
    };
  }

  sendDesk(frame) {
    if (this.deskWs && this.deskWs.readyState === WebSocket.OPEN) {
      this.deskWs.send(frame);
    }
  }

  mapDesktopPoint(clientX, clientY) {
    const r = this.deskCanvas.getBoundingClientRect();
    const lx = clientX - r.left - this.deskRect.x;
    const ly = clientY - r.top - this.deskRect.y;
    const nx = Math.max(0, Math.min(65535, Math.round((lx / this.deskRect.w) * 65535)));
    const ny = Math.max(0, Math.min(65535, Math.round((ly / this.deskRect.h) * 65535)));
    this.deskCursor = { nx, ny };
    return { nx, ny };
  }

  sendDesktopTapKey(keysym, holdMs = 45) {
    if (!keysym) return;
    this.sendDesk(encodeDesktopKey(keysym, true));
    setTimeout(() => this.sendDesk(encodeDesktopKey(keysym, false)), holdMs);
  }

  sendDesktopClick(nx, ny, btn = 0, holdMs = 45) {
    this.sendDesk(encodePointerBtn(nx, ny, btn, true));
    setTimeout(() => this.sendDesk(encodePointerBtn(nx, ny, btn, false)), holdMs);
  }

  bindViewportResize() {
    const syncSize = () => {
      if (window.visualViewport) {
        document.getElementById('app').style.blockSize = `${Math.floor(window.visualViewport.height)}px`;
      }
      if (this.mode === 'desktop') {
        this.fitDesktopCanvas();
        return;
      }
      if (!this.vt) return;
      const dim = this.vt.fitToContainer(this.stage);
      if (dim.changed && this.ws && this.ws.readyState === WebSocket.OPEN && this.attached && this.isOwner) {
        this.ws.send(encodeResize(dim.cols, dim.rows, dim.pixelWidth, dim.pixelHeight));
      }
    };
    window.addEventListener('resize', syncSize);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', syncSize);
    }
  }

  bindEvents() {
    this.modeTermBtn.addEventListener('click', () => this.setMode('term'));
    this.modeDeskBtn.addEventListener('click', () => this.setMode('desktop'));
    if (this.lanBtn) {
      this.lanBtn.addEventListener('click', () => {
        const base = this.lanBtn.dataset.targetUrl;
        if (!base) return;
        const tok = this.getSavedToken();
        const frag = tok ? `#token=${bytesToHex(tok)}&mode=${this.mode}` : '';
        location.href = `${base}/${frag}`;
      });
    }
    document.getElementById('btn-reconnect').addEventListener('click', () => {
      if (this.mode === 'desktop') this.connectDesktop();
      else this.connect({ passive: false });
    });
    document.getElementById('btn-takeover').addEventListener('click', () => this.requestTakeover());
    document.getElementById('btn-banner-takeover').addEventListener('click', () => this.requestTakeover());
    const openPair = () => {
      this.pairError.hidden = true;
      if (!this.pairLabelInput.value) this.pairLabelInput.value = this.defaultDeviceLabel();
      this.pairDialog.showModal();
      this.pairCodeInput.focus();
    };
    document.getElementById('btn-pair').addEventListener('click', openPair);
    document.getElementById('btn-overlay-pair').addEventListener('click', openPair);
    document.getElementById('btn-pair-cancel').addEventListener('click', () => this.pairDialog.close());

    document.getElementById('btn-forget-host').addEventListener('click', () => {
      this.clearToken();
      this.disconnectDesktop();
      if (this.ws) {
        this.ws.onclose = null;
        this.ws.close();
      }
      this.pairDialog.close();
      this.setStatus('disconnected', 'unpaired');
      this.showOverlay('Token cleared. Pair again to reconnect.');
    });

    this.pairForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      this.submitPairing(this.pairCodeInput.value, this.pairLabelInput.value);
    });

    this.mobileInput.addEventListener('focus', () => { this.kbdOpen = true; });
    this.mobileInput.addEventListener('blur', () => { this.kbdOpen = false; });

    // Focus mobile input on tap so iOS/Android soft keyboards open smoothly.
    this.canvas.addEventListener('pointerdown', (ev) => {
      if (ev.pointerType === 'touch') {
        this.touchY = ev.clientY;
        this.mobileInput.focus({ preventScroll: true });
      } else {
        this.canvas.focus({ preventScroll: true });
      }
    });

    this.canvas.addEventListener('pointermove', (ev) => {
      if (ev.pointerType === 'touch' && this.touchY !== null) {
        const dy = ev.clientY - this.touchY;
        if (Math.abs(dy) >= 20) {
          this.vt.scroll(dy > 0 ? 3 : -3);
          this.touchY = ev.clientY;
        }
      }
    });

    this.canvas.addEventListener('pointerup', () => { this.touchY = null; });

    this.canvas.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      this.vt.scroll(ev.deltaY < 0 ? 3 : -3);
    }, { passive: false });

    // Desktop canvas: mouse works directly; touch uses trackpad in 'pad' mode and direct tap in 'touch' mode
    const bindTrackpadSurface = (el, onlyWhenPadMode) => {
      el.addEventListener('pointerdown', (ev) => {
        if (ev.pointerType !== 'touch') return;
        if (onlyWhenPadMode && this.deskInputMode !== 'pad') return;
        ev.preventDefault();
        try { el.setPointerCapture(ev.pointerId); } catch {}
        this.padPointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY, startX: ev.clientX, startY: ev.clientY });
        if (this.padPointers.size === 1) {
          this.padGesture = { startTime: performance.now(), maxFingers: 1, moved: false, scrollAcc: 0 };
        } else if (this.padGesture) {
          this.padGesture.maxFingers = Math.max(this.padGesture.maxFingers, this.padPointers.size);
        }
      });

      el.addEventListener('pointermove', (ev) => {
        if (ev.pointerType !== 'touch') return;
        const prev = this.padPointers.get(ev.pointerId);
        if (!prev) return;
        const dx = ev.clientX - prev.x;
        const dy = ev.clientY - prev.y;
        prev.x = ev.clientX;
        prev.y = ev.clientY;
        if (this.padGesture && Math.hypot(ev.clientX - prev.startX, ev.clientY - prev.startY) > 9) {
          this.padGesture.moved = true;
        }
        if (this.padPointers.size === 1) {
          const rect = el.getBoundingClientRect();
          const scale = 65535 / Math.max(220, Math.min(rect.width, rect.height) * 0.85);
          const nx = Math.max(0, Math.min(65535, Math.round(this.deskCursor.nx + dx * scale)));
          const ny = Math.max(0, Math.min(65535, Math.round(this.deskCursor.ny + dy * scale)));
          this.deskCursor = { nx, ny };
          this.updateDeskCursorVisual();
          this.sendDesk(encodePointerMove(nx, ny));
        } else if (this.padPointers.size === 2 && this.padGesture) {
          this.padGesture.scrollAcc += dy;
          if (Math.abs(this.padGesture.scrollAcc) >= 22) {
            const step = this.padGesture.scrollAcc > 0 ? -1 : 1;
            this.padGesture.scrollAcc = 0;
            this.sendDesk(encodePointerScroll(0, step));
          }
        }
      });

      const endPad = (ev) => {
        if (!this.padPointers.has(ev.pointerId)) return;
        this.padPointers.delete(ev.pointerId);
        if (this.padPointers.size === 0 && this.padGesture) {
          const g = this.padGesture;
          this.padGesture = null;
          const dt = performance.now() - g.startTime;
          if (!g.moved && dt < 280) {
            const btn = g.maxFingers >= 2 ? 2 : 0;
            this.sendDesktopClick(this.deskCursor.nx, this.deskCursor.ny, btn);
          }
        }
      };
      el.addEventListener('pointerup', endPad);
      el.addEventListener('pointercancel', endPad);
    };

    bindTrackpadSurface(this.trackpadSurface, false);
    bindTrackpadSurface(this.deskCanvas, true);

    // Physical-feel Left/Right trackpad buttons (support both quick taps and press-and-hold drag)
    const bindPadClickBtn = (id, btnNum) => {
      const el = document.getElementById(id);
      if (!el) return;
      let downAt = 0;
      el.addEventListener('pointerdown', (ev) => {
        ev.preventDefault();
        try { el.setPointerCapture(ev.pointerId); } catch {}
        el.dataset.active = 'true';
        downAt = performance.now();
        this.sendDesk(encodePointerBtn(this.deskCursor.nx, this.deskCursor.ny, btnNum, true));
      });
      const rel = () => {
        if (el.dataset.active !== 'true') return;
        el.dataset.active = 'false';
        const nx = this.deskCursor.nx;
        const ny = this.deskCursor.ny;
        const remain = Math.max(0, 45 - (performance.now() - downAt));
        if (remain > 0) {
          setTimeout(() => this.sendDesk(encodePointerBtn(nx, ny, btnNum, false)), remain);
        } else {
          this.sendDesk(encodePointerBtn(nx, ny, btnNum, false));
        }
      };
      el.addEventListener('pointerup', rel);
      el.addEventListener('pointercancel', rel);
      el.addEventListener('lostpointercapture', rel);
    };
    bindPadClickBtn('btn-pad-left', 0);
    bindPadClickBtn('btn-pad-right', 2);

    // Steam Big Picture Gamepad panel (D-pad with hold-to-repeat + ABXY + STEAM/QAM combos)
    const sendCombo = (keysyms) => {
      if (keysyms.length === 0) return;
      if (keysyms.length === 1) {
        this.sendDesktopTapKey(keysyms[0], 55);
        return;
      }
      const mods = keysyms.slice(0, -1);
      const mainKey = keysyms[keysyms.length - 1];
      for (const m of mods) this.sendDesk(encodeDesktopKey(m, true));
      setTimeout(() => {
        this.sendDesk(encodeDesktopKey(mainKey, true));
        setTimeout(() => {
          this.sendDesk(encodeDesktopKey(mainKey, false));
          setTimeout(() => {
            for (let i = mods.length - 1; i >= 0; i--) this.sendDesk(encodeDesktopKey(mods[i], false));
          }, 25);
        }, 55);
      }, 25);
    };
    const stopRepeat = (id) => {
      const t = this.gpRepeatTimers.get(id);
      if (t) {
        clearTimeout(t.delay);
        clearInterval(t.iv);
        this.gpRepeatTimers.delete(id);
      }
    };
    this.gamepadPanel.addEventListener('pointerdown', (ev) => {
      const btn = ev.target.closest('[data-gp-key], [data-gp-combo]');
      if (!btn) return;
      ev.preventDefault();
      try { btn.setPointerCapture(ev.pointerId); } catch {}
      btn.dataset.active = 'true';
      if (btn.dataset.gpCombo) {
        if (btn.dataset.gpCombo === 'steam') sendCombo([0xffe3, 0x31]); // Ctrl+1 -> Steam Menu
        else if (btn.dataset.gpCombo === 'qam') sendCombo([0xffe3, 0x32]); // Ctrl+2 -> Quick Access Menu
        return;
      }
      const ks = keyToX11Keysym(btn.dataset.gpKey);
      if (!ks) return;
      this.sendDesktopTapKey(ks);
      if (btn.classList.contains('gp-dpad')) {
        stopRepeat(ev.pointerId);
        const delay = setTimeout(() => {
          const iv = setInterval(() => this.sendDesktopTapKey(ks), 115);
          const cur = this.gpRepeatTimers.get(ev.pointerId);
          if (cur) cur.iv = iv;
        }, 280);
        this.gpRepeatTimers.set(ev.pointerId, { delay, iv: null });
      }
    });
    const endGp = (ev) => {
      stopRepeat(ev.pointerId);
      for (const el of this.gamepadPanel.querySelectorAll('[data-active="true"]')) {
        el.dataset.active = 'false';
      }
    };
    this.gamepadPanel.addEventListener('pointerup', endGp);
    this.gamepadPanel.addEventListener('pointercancel', endGp);

    // Desktop canvas direct mouse + direct touch (when in 'touch' mode)
    this.deskCanvas.addEventListener('contextmenu', (ev) => ev.preventDefault());
    this.deskCanvas.addEventListener('pointerdown', (ev) => {
      if (ev.pointerType === 'touch') {
        if (this.deskInputMode !== 'touch') return;
        const pt = this.mapDesktopPoint(ev.clientX, ev.clientY);
        const longTimer = setTimeout(() => {
          if (this.deskTouch && !this.deskTouch.moved) {
            this.deskTouch.longFired = true;
            this.sendDesktopClick(pt.nx, pt.ny, 2);
          }
        }, 450);
        this.deskTouch = { startX: ev.clientX, startY: ev.clientY, moved: false, longFired: false, longTimer };
        this.sendDesk(encodePointerMove(pt.nx, pt.ny));
      } else {
        const pt = this.mapDesktopPoint(ev.clientX, ev.clientY);
        this.deskCanvas.focus({ preventScroll: true });
        const btn = ev.button === 2 ? 2 : (ev.button === 1 ? 1 : 0);
        this.sendDesk(encodePointerBtn(pt.nx, pt.ny, btn, true));
      }
    });

    this.deskCanvas.addEventListener('pointermove', (ev) => {
      if (ev.pointerType === 'touch') {
        if (this.deskInputMode !== 'touch' || !this.deskTouch) return;
        const pt = this.mapDesktopPoint(ev.clientX, ev.clientY);
        if (Math.hypot(ev.clientX - this.deskTouch.startX, ev.clientY - this.deskTouch.startY) > 8) {
          this.deskTouch.moved = true;
          clearTimeout(this.deskTouch.longTimer);
        }
        this.sendDesk(encodePointerMove(pt.nx, pt.ny));
      } else {
        const pt = this.mapDesktopPoint(ev.clientX, ev.clientY);
        this.sendDesk(encodePointerMove(pt.nx, pt.ny));
      }
    });

    this.deskCanvas.addEventListener('pointerup', (ev) => {
      if (ev.pointerType === 'touch') {
        if (this.deskInputMode !== 'touch' || !this.deskTouch) return;
        const pt = this.mapDesktopPoint(ev.clientX, ev.clientY);
        clearTimeout(this.deskTouch.longTimer);
        const t = this.deskTouch;
        this.deskTouch = null;
        if (!t.moved && !t.longFired) {
          this.sendDesktopClick(pt.nx, pt.ny, 0);
        }
      } else {
        const pt = this.mapDesktopPoint(ev.clientX, ev.clientY);
        const btn = ev.button === 2 ? 2 : (ev.button === 1 ? 1 : 0);
        this.sendDesk(encodePointerBtn(pt.nx, pt.ny, btn, false));
      }
    });

    this.deskCanvas.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      const dy = ev.deltaY > 0 ? 1 : (ev.deltaY < 0 ? -1 : 0);
      const dx = ev.deltaX > 0 ? 1 : (ev.deltaX < 0 ? -1 : 0);
      this.sendDesk(encodePointerScroll(dx, dy));
    }, { passive: false });

    this.deskCanvas.addEventListener('keydown', (ev) => {
      if (this.pairDialog.open || ev.isComposing || ev.keyCode === 229) return;
      const ks = keyToX11Keysym(ev.key);
      if (ks) {
        ev.preventDefault();
        this.sendDesk(encodeDesktopKey(ks, true));
      }
    });
    this.deskCanvas.addEventListener('keyup', (ev) => {
      if (this.pairDialog.open) return;
      const ks = keyToX11Keysym(ev.key);
      if (ks) {
        ev.preventDefault();
        this.sendDesk(encodeDesktopKey(ks, false));
      }
    });

    const onKeyDown = (ev) => {
      if (this.pairDialog.open) return;
      if (this.mode === 'desktop') {
        const ks = keyToX11Keysym(ev.key);
        if (ks) {
          ev.preventDefault();
          this.sendDesktopTapKey(ks);
        }
        return;
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.key.toLowerCase() === 'v') return;
      const seq = this.encodeKeyEvent(ev);
      if (seq !== null) {
        ev.preventDefault();
        this.sendBytes(textEnc.encode(seq));
      }
    };
    this.canvas.addEventListener('keydown', onKeyDown);
    this.mobileInput.addEventListener('keydown', (ev) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === 'Enter' || ev.key === 'Backspace' || ev.key === 'Tab' || ev.key === 'Escape' || ev.key.startsWith('Arrow')) {
        onKeyDown(ev);
      }
    });

    this.mobileInput.addEventListener('input', () => {
      const val = this.mobileInput.value;
      if (val) {
        if (this.mode === 'desktop') {
          for (const ch of val) {
            this.sendDesktopTapKey(keyToX11Keysym(ch));
          }
        } else {
          this.sendText(val);
        }
        this.mobileInput.value = '';
      }
    });

    document.addEventListener('paste', (ev) => {
      if (this.pairDialog.open) return;
      const txt = ev.clipboardData?.getData('text/plain');
      if (txt) {
        ev.preventDefault();
        const safe = sanitizePasteText(txt);
        if (safe) {
          if (this.mode === 'desktop') {
            for (const ch of safe) this.sendDesktopTapKey(keyToX11Keysym(ch));
          } else {
            this.sendBytes(textEnc.encode(safe));
          }
        }
      }
    });

    // Prevent toolbar buttons from stealing focus from #mobile-input so iOS/Android
    // soft keyboards stay open while tapping CTRL, ALT, ESC, arrows, etc.
    const keepKbdOnToolbar = (navEl) => {
      const preventBlur = (ev) => {
        const btn = ev.target.closest('.key-btn');
        if (!btn || btn.dataset.action === 'kbd' || btn.dataset.dmode || btn.dataset.desk === 'refresh') return;
        if (!this.kbdOpen && document.activeElement !== this.mobileInput) return;
        ev.preventDefault();
      };
      navEl.addEventListener('pointerdown', preventBlur);
      navEl.addEventListener('mousedown', preventBlur);
    };
    keepKbdOnToolbar(this.extraKeysEl);
    keepKbdOnToolbar(this.deskKeysEl);

    // Extra keys toolbar for mobile terminal users
    this.extraKeysEl.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('.key-btn');
      if (!btn) return;
      const shouldKeepKbd = this.kbdOpen || document.activeElement === this.mobileInput;
      if (btn.dataset.mod) {
        const mod = btn.dataset.mod;
        const next = mod === 'ctrl' ? !this.stickyCtrl : !this.stickyAlt;
        this.setSticky(mod, next);
        if (shouldKeepKbd) this.mobileInput.focus({ preventScroll: true });
      } else if (btn.dataset.seq) {
        this.sendBytes(textEnc.encode(btn.dataset.seq));
        if (shouldKeepKbd) this.mobileInput.focus({ preventScroll: true });
      } else if (btn.dataset.action === 'paste') {
        try {
          const txt = await navigator.clipboard.readText();
          const safe = txt ? sanitizePasteText(txt) : '';
          if (safe) this.sendBytes(textEnc.encode(safe));
        } catch {}
        if (shouldKeepKbd) this.mobileInput.focus({ preventScroll: true });
      } else if (btn.dataset.action === 'kbd') {
        if (document.activeElement === this.mobileInput) {
          this.mobileInput.blur();
        } else {
          this.mobileInput.focus({ preventScroll: true });
        }
      }
    });

    // Desktop shortcut toolbar for mobile users
    this.deskKeysEl.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.key-btn');
      if (!btn) return;
      const shouldKeepKbd = this.kbdOpen || document.activeElement === this.mobileInput;
      if (btn.dataset.dmode) {
        this.setDesktopInputMode(btn.dataset.dmode, true);
        return;
      }
      const act = btn.dataset.desk;
      if (act === 'super') {
        this.sendDesktopTapKey(0xffeb);
      } else if (act === 'esc') {
        this.sendDesktopTapKey(0xff1b);
      } else if (act === 'refresh') {
        this.sendDesk(new Uint8Array([DTAG_KEYFRAME]));
      } else if (btn.dataset.action === 'kbd') {
        if (document.activeElement === this.mobileInput) this.mobileInput.blur();
        else this.mobileInput.focus({ preventScroll: true });
        return;
      }
      if (shouldKeepKbd) this.mobileInput.focus({ preventScroll: true });
    });

    setInterval(() => {
      if (this.vt && this.mode === 'term') {
        this.vt.cursorBlinkOn = !this.vt.cursorBlinkOn;
        this.vt.render();
      }
    }, 550);
  }
}

const app = new ZukoWebApp();
app.init().catch((err) => {
  console.error(err);
  const el = document.getElementById('status-pill');
  if (el) {
    el.dataset.state = 'error';
    el.textContent = 'init error';
  }
});
