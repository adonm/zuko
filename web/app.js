import { loadBloodVt } from './vt_wasm.js';

const TAG_DATA = 0x00;
const TAG_RESIZE = 0x01;
const TAG_PING = 0x04;
const TAG_PONG = 0x05;
const TAG_ATTACH = 0x06;
const TAG_ATTACHED = 0x07;
const TAG_ERROR = 0x09;
const TAG_RESUME = 0x0e;
const TAG_RESUMED = 0x0f;
const TAG_TAKEOVER = 0x10;
const TAG_OWNERSHIP = 0x11;
const TAG_DATA_CHUNK = 0x12;

const RESUME_MODE_DELTA = 0;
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

function encodeAttach(token16, cols, rows, pxW, pxH) {
  const payload = new Uint8Array(24);
  payload.set(token16, 0);
  const dv = new DataView(payload.buffer);
  dv.setUint16(16, cols, false);
  dv.setUint16(18, rows, false);
  dv.setUint16(20, pxW, false);
  dv.setUint16(22, pxH, false);
  return encodeFrame(TAG_ATTACH, payload);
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
    this.stage = document.getElementById('terminal-stage');
    this.mobileInput = document.getElementById('mobile-input');
    this.statusPill = document.getElementById('status-pill');
    this.titleEl = document.getElementById('term-title');
    this.overlay = document.getElementById('overlay-banner');
    this.overlayMsg = document.getElementById('overlay-message');
    this.takeoverBtn = document.getElementById('btn-takeover');
    this.readonlyBanner = document.getElementById('readonly-banner');
    this.pairDialog = document.getElementById('pair-dialog');
    this.pairForm = document.getElementById('pair-form');
    this.pairCodeInput = document.getElementById('pair-code');
    this.pairLabelInput = document.getElementById('pair-label');
    this.pairError = document.getElementById('pair-error');

    this.vt = null;
    this.ws = null;
    this.attached = false;
    this.useV3 = true;
    this.isOwner = true;
    this.lastRxOffset = 0n;
    this.rxBuf = new Uint8Array(0);
    this.reconnectDelay = 1000;
    this.reconnectTimer = null;
    this.connectSeq = 0;
    this.stickyCtrl = false;
    this.stickyAlt = false;
    this.hostInfo = null;
    this.touchY = null;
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
  }

  hideOverlay() {
    this.overlay.hidden = true;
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
  }

  clearToken() {
    localStorage.removeItem(this.tokenKey());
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

    // Auto-handle QR code fragment `#pair=<code>` and immediately scrub it from the address bar.
    const hash = location.hash || '';
    const match = hash.match(/pair=([a-zA-Z0-9-]+)/);
    if (match) {
      history.replaceState(null, '', location.pathname + location.search);
      this.pairCodeInput.value = match[1];
      await this.submitPairing(match[1], this.defaultDeviceLabel());
      return;
    }

    if (this.getSavedToken()) {
      this.connect();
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
      }
    } catch {}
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
          this.useV3 = true;
          this.reconnectDelay = 1000;
          this.setOwnership(isOwner);
          if (mode === RESUME_MODE_REHYDRATE) {
            needsRender = true;
          }
        } else if (f.tag === TAG_ATTACHED) {
          this.attached = true;
          this.useV3 = false;
          this.reconnectDelay = 1000;
          this.setOwnership(true);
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
          // Host vt_mirror answers VT queries (DSR/DA1) centrally; do not echo browser replies.
        } else if (f.tag === TAG_DATA) {
          const { dirty, replies, title } = this.vt.feed(f.payload);
          if (dirty) needsRender = true;
          if (title) this.titleEl.textContent = title;
          if (!this.useV3 && replies && replies.length) this.sendBytes(replies);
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

  bindViewportResize() {
    const syncSize = () => {
      if (window.visualViewport) {
        document.getElementById('app').style.blockSize = `${Math.floor(window.visualViewport.height)}px`;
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
    document.getElementById('btn-reconnect').addEventListener('click', () => this.connect({ passive: false }));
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

    const onKeyDown = (ev) => {
      if (this.pairDialog.open) return;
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
        this.sendText(val);
        this.mobileInput.value = '';
      }
    });

    document.addEventListener('paste', (ev) => {
      if (this.pairDialog.open) return;
      const txt = ev.clipboardData?.getData('text/plain');
      if (txt) {
        ev.preventDefault();
        const safe = sanitizePasteText(txt);
        if (safe) this.sendBytes(textEnc.encode(safe));
      }
    });

    // Extra keys toolbar for mobile users
    document.getElementById('extra-keys').addEventListener('click', async (ev) => {
      const btn = ev.target.closest('.key-btn');
      if (!btn) return;
      if (btn.dataset.mod) {
        const mod = btn.dataset.mod;
        const next = mod === 'ctrl' ? !this.stickyCtrl : !this.stickyAlt;
        this.setSticky(mod, next);
      } else if (btn.dataset.seq) {
        this.sendBytes(textEnc.encode(btn.dataset.seq));
      } else if (btn.dataset.action === 'paste') {
        try {
          const txt = await navigator.clipboard.readText();
          const safe = txt ? sanitizePasteText(txt) : '';
          if (safe) this.sendBytes(textEnc.encode(safe));
        } catch {}
      } else if (btn.dataset.action === 'kbd') {
        if (document.activeElement === this.mobileInput) {
          this.mobileInput.blur();
        } else {
          this.mobileInput.focus({ preventScroll: true });
        }
      }
    });

    setInterval(() => {
      if (this.vt) {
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
