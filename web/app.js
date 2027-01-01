import { loadBloodVt } from './vt_wasm.js';
import {
  TerminalConnection,
  DesktopConnection,
  pairWithInput,
  listSavedHosts,
  getHostByName,
  removeHost,
  touchHost,
  setLastHostName,
  sanitizePasteText,
  keyToX11Keysym,
  encodeTakeover,
  encodeResize,
  encodeDataChunks,
  encodePointerMove,
  encodePointerBtn,
  encodePointerScroll,
  encodeDesktopKey,
  encodeKeyframeRequest,
  TAG_DATA,
  TAG_RESUMED,
  TAG_OWNERSHIP,
  TAG_DATA_CHUNK,
  TAG_ERROR,
  RESUME_MODE_REHYDRATE,
  DTAG_INFO,
  DTAG_STATUS,
  DTAG_TILES,
  getTurnConfig,
  setTurnConfig,
  textEnc,
  textDec,
} from './p2p_client.js';

import { drawTileOps } from './tiles.js';

function formatLastUsed(ts) {
  if (!ts) return 'never';
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 60_000) return 'just now';
  if (diff < 3_600_000) return Math.floor(diff / 60_000) + 'm ago';
  if (diff < 86_400_000) return Math.floor(diff / 3_600_000) + 'h ago';
  if (diff < 7 * 86_400_000) return Math.floor(diff / 86_400_000) + 'd ago';
  try { return new Date(ts).toLocaleDateString(); } catch { return ''; }
}

class ZukoWebApp {
  constructor() {
    this.canvas = document.getElementById('term-canvas');
    this.stage = document.getElementById('terminal-stage');
    this.landing = document.getElementById('landing');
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
    this.mobileInput = document.getElementById('mobile-input');
    this.statusPill = document.getElementById('status-pill');
    this.titleEl = document.getElementById('term-title');
    this.pathBadge = document.getElementById('path-badge');
    this.sessionActions = document.getElementById('session-actions');
    this.overlay = document.getElementById('overlay-banner');
    this.overlayMsg = document.getElementById('overlay-message');
    this.overlayBtn = document.getElementById('btn-overlay-pair');
    this.takeoverBtn = document.getElementById('btn-takeover');
    this.readonlyBanner = document.getElementById('readonly-banner');
    this.hostsList = document.getElementById('hosts-list');
    this.hostsEmpty = document.getElementById('hosts-empty');
    this.pairInlineForm = document.getElementById('pair-inline-form');
    this.pairInput = document.getElementById('pair-input');
    this.pairName = document.getElementById('pair-name');
    this.pairError = document.getElementById('pair-error');
    this.pairSubmitBtn = document.getElementById('btn-pair-submit');
    this.turnUrlInput = document.getElementById('turn-url');
    this.turnUserInput = document.getElementById('turn-user');
    this.turnPassInput = document.getElementById('turn-pass');
    this.turnStatus = document.getElementById('turn-status');
    this.turnSaveBtn = document.getElementById('btn-turn-save');

    this.mode = 'term';
    this.vt = null;
    this.term = null;
    this.currentHost = null;
    this.attached = false;
    this.isOwner = true;
    this.lastRxOffset = 0n;
    this.termTail = '';
    this.stickyCtrl = false;
    this.stickyAlt = false;
    this.kbdOpen = false;
    this.touchY = null;
    this.pairing = false;

    this.desk = null;
    this.deskConnected = false;
    this.deskFrameW = 0;
    this.deskFrameH = 0;
    this.deskFrameCanvas = null;
    this.deskFrameCtx = null;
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

  updatePathBadge(path) {
    if (!this.pathBadge) return;
    this.pathBadge.hidden = false;
    this.pathBadge.dataset.path = path || '';
    if (path === 'relayed') this.pathBadge.textContent = 'Relayed';
    else if (path === 'direct') this.pathBadge.textContent = 'Direct · P2P';
    else this.pathBadge.textContent = path ? String(path) : 'P2P';
  }

  setOwnership(isOwner) {
    this.isOwner = Boolean(isOwner);
    if (this.takeoverBtn) this.takeoverBtn.hidden = !this.attached || this.isOwner;
    if (this.readonlyBanner) this.readonlyBanner.hidden = !this.attached || this.isOwner;
    if (this.mode === 'term') this.refreshTermStatus();
  }

  refreshTermStatus() {
    if (this.stage.hidden) return;
    if (this.mode !== 'term') return;
    if (this.term && this.term.connected && this.attached) {
      this.setStatus(this.isOwner ? 'connected' : 'readonly', this.isOwner ? 'connected' : 'read-only');
      if (this.term.currentPath) this.updatePathBadge(this.term.currentPath);
      this.overlay.hidden = true;
    }
  }

  showOverlay(msg, showAction = false) {
    this.overlayMsg.textContent = msg;
    if (this.overlayBtn) {
      this.overlayBtn.hidden = !showAction;
      this.overlayBtn.textContent = 'Hosts';
    }
    this.overlay.hidden = false;
  }

  hideOverlay() {
    this.overlay.hidden = true;
  }

  setPairError(msg) {
    this.pairError.textContent = msg || '';
    this.pairError.hidden = !msg;
  }

  renderHosts() {
    const hosts = listSavedHosts();
    this.hostsList.replaceChildren();
    if (!hosts.length) {
      this.hostsEmpty.hidden = false;
      return;
    }
    this.hostsEmpty.hidden = true;
    const last = listSavedHosts()[0];
    for (const host of hosts) {
      const row = document.createElement('div');
      row.className = 'host-row';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'host-connect';
      btn.dataset.host = host.name;
      const nameEl = document.createElement('span');
      nameEl.className = 'host-name';
      nameEl.textContent = host.name;
      const metaEl = document.createElement('span');
      metaEl.className = 'host-meta';
      metaEl.textContent = host.hostPubHex.slice(0, 8) + '… · ' + formatLastUsed(host.lastUsed);
      btn.append(nameEl, metaEl);
      if (last && host.name === last.name) {
        const badge = document.createElement('span');
        badge.className = 'host-badge';
        badge.textContent = 'last';
        btn.append(badge);
      }
      btn.addEventListener('click', () => { this.openHost(host).catch((err) => this.handleOpenError(err)); });
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'host-remove';
      rm.setAttribute('aria-label', 'Forget ' + host.name);
      rm.textContent = '×';
      rm.addEventListener('click', (ev) => {
        ev.stopPropagation();
        removeHost(host.name);
        this.renderHosts();
      });
      row.append(btn, rm);
      this.hostsList.append(row);
    }
  }

  initTurnFields() {
    const cfg = getTurnConfig();
    if (cfg) {
      this.turnUrlInput.value = cfg.url || '';
      this.turnUserInput.value = cfg.username || '';
      this.turnPassInput.value = cfg.credential || '';
    }
  }

  extractHashPairToken() {
    const hash = location.hash || '';
    if (!hash) return null;
    if (hash.startsWith('#pair=')) {
      try { return decodeURIComponent(hash.slice(6)); } catch { return hash.slice(6); }
    }
    if (/^#[A-Za-z0-9_-]{22}$/.test(hash)) return hash.slice(1);
    const m = hash.match(/[#&]pair=([^&]+)/);
    if (m) { try { return decodeURIComponent(m[1]); } catch { return m[1]; } }
    return null;
  }

  scrubHash() {
    try {
      if (location.hash) history.replaceState(null, '', location.pathname + location.search);
    } catch {}
  }

  async init() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
    this.setStatus('connecting', 'loading vt…');
    this.vt = await loadBloodVt(this.canvas);
    this.vt.fitToContainer(this.stage);

    this.bindEvents();
    this.bindViewportResize();
    this.initTurnFields();
    this.renderHosts();

    const hashToken = this.extractHashPairToken();
    if (hashToken) {
      this.scrubHash();
      this.pairInput.value = hashToken;
      await this.pairAndConnect(hashToken, '');
      return;
    }
    this.showLanding();
  }

  showLanding() {
    this.closeDesktop();
    if (this.term) {
      const old = this.term;
      this.term = null;
      old.disconnect();
    }
    this.currentHost = null;
    this.attached = false;
    this.isOwner = true;
    this.mode = 'term';
    this.titleEl.textContent = 'zuko';
    this.pathBadge.hidden = true;
    this.sessionActions.hidden = true;
    this.takeoverBtn.hidden = true;
    this.readonlyBanner.hidden = true;
    this.overlay.hidden = true;
    this.extraKeysEl.hidden = true;
    this.deskKeysEl.hidden = true;
    this.stage.hidden = true;
    this.landing.hidden = false;
    this.canvas.hidden = false;
    this.deskView.hidden = true;
    this.setStatus('disconnected', 'ready');
    this.renderHosts();
  }

  async shutdown() {
    this.closeDesktop();
    if (this.term) {
      const old = this.term;
      this.term = null;
      old.disconnect();
    }
  }

  friendlyPairError(err) {
    const msg = err && err.message ? err.message : String(err);
    if (/invalid_token|token pair|expected 22|base64url/i.test(msg)) return 'Invalid pairing code or link.';
    if (/not found/i.test(msg)) return msg;
    if (/timed out|timeout/i.test(msg)) return msg;
    return msg || 'Pairing failed.';
  }

  async pairAndConnect(input, name) {
    if (this.pairing) return;
    this.pairing = true;
    this.setPairError('');
    if (this.pairSubmitBtn) {
      this.pairSubmitBtn.disabled = true;
      this.pairSubmitBtn.textContent = 'Pairing…';
    }
    this.setStatus('connecting', 'pairing…');
    try {
      const host = await pairWithInput(input, {
        name: name || '',
        onProgress: (msg) => this.setStatus('connecting', msg),
      });
      this.pairInput.value = '';
      this.pairName.value = '';
      this.renderHosts();
      await this.openHost(host);
    } catch (err) {
      this.setStatus('error', 'pair failed');
      this.setStatus('disconnected', 'ready');
      this.setPairError(this.friendlyPairError(err));
      this.landing.hidden = false;
      this.stage.hidden = true;
    } finally {
      this.pairing = false;
      if (this.pairSubmitBtn) {
        this.pairSubmitBtn.disabled = false;
        this.pairSubmitBtn.textContent = 'Pair & Connect';
      }
    }
  }

  handleOpenError(err) {
    console.error(err);
    this.setStatus('error', 'connect error');
    this.showOverlay(err && err.message ? err.message : String(err), true);
  }

  async openHost(host) {
    this.closeDesktop();
    if (this.term) {
      const old = this.term;
      this.term = null;
      old.disconnect();
    }
    this.currentHost = host;
    setLastHostName(host.name);
    touchHost(host.name);
    this.scrubHash();

    this.attached = false;
    this.isOwner = true;
    this.lastRxOffset = 0n;
    this.titleEl.textContent = host.name;
    this.landing.hidden = true;
    this.stage.hidden = false;
    this.sessionActions.hidden = false;
    this.pathBadge.hidden = false;
    this.pathBadge.dataset.path = '';
    this.pathBadge.textContent = 'connecting…';
    this.mode = 'term';
    this.applyModeUI();
    this.overlay.hidden = true;
    this.readonlyBanner.hidden = true;
    this.takeoverBtn.hidden = true;
    this.setStatus('connecting', 'connecting…');
    if (this.vt) requestAnimationFrame(() => { if (this.vt && this.mode === 'term') this.vt.fitToContainer(this.stage); });

    const conn = new TerminalConnection(host, {
      onStatus: (state, label) => {
        if (this.term !== conn) return;
        if (state === 'connecting') {
          this.setStatus('connecting', label || 'connecting…');
        } else if (state === 'reconnecting') {
          this.setStatus('reconnecting', 'reconnecting…');
          this.showOverlay(label || 'Reconnecting…', false);
        } else if (state === 'error') {
          this.setStatus('error', 'error');
        }
      },
      onPath: (path) => {
        if (this.term !== conn) return;
        this.updatePathBadge(path);
      },
      onConnected: (path) => {
        if (this.term !== conn) return;
        this.updatePathBadge(path);
        this.hideOverlay();
        if (this.mode === 'term') this.refreshTermStatus();
      },
      onDrop: () => {
        if (this.term !== conn) return;
        this.attached = false;
        this.takeoverBtn.hidden = true;
        this.readonlyBanner.hidden = true;
      },
      onFrame: (frame) => {
        if (this.term !== conn) return;
        this.handleTermFrame(frame);
      },
      onError: (err, fatal) => {
        if (this.term !== conn) return;
        this.attached = false;
        this.takeoverBtn.hidden = true;
        this.readonlyBanner.hidden = true;
        this.setStatus('error', 'error');
        this.showOverlay((err && err.message) || 'Connection failed', Boolean(fatal));
      },
    });
    conn.setDimsProvider(() => {
      if (!this.vt || this.stage.hidden) return { cols: 80, rows: 24, pixelWidth: 800, pixelHeight: 480 };
      const d = this.vt.fitToContainer(this.stage);
      return { cols: d.cols, rows: d.rows, pixelWidth: d.pixelWidth, pixelHeight: d.pixelHeight };
    });
    this.term = conn;
    conn.start({ passive: false }).catch(() => {});
  }

  handleTermFrame(f) {
    if (f.tag === TAG_RESUMED && f.payload.length === 26) {
      const dv = new DataView(f.payload.buffer, f.payload.byteOffset, f.payload.byteLength);
      this.lastRxOffset = dv.getBigUint64(16, false);
      const mode = f.payload[24];
      const isOwner = f.payload[25] !== 0;
      this.attached = true;
      this.overlay.hidden = true;
      this.setOwnership(isOwner);
      if (this.term && this.term.currentPath) this.updatePathBadge(this.term.currentPath);
      if (mode === RESUME_MODE_REHYDRATE && this.vt) this.vt.render();
    } else if (f.tag === TAG_OWNERSHIP && f.payload.length >= 1) {
      this.setOwnership(f.payload[0] !== 0);
    } else if (f.tag === TAG_DATA_CHUNK && f.payload.length >= 8) {
      const dv = new DataView(f.payload.buffer, f.payload.byteOffset, f.payload.byteLength);
      const offset = dv.getBigUint64(0, false);
      const chunk = f.payload.subarray(8);
      this.lastRxOffset = offset + BigInt(chunk.length);
      this.termTail = (this.termTail + textDec.decode(chunk, { stream: true })).slice(-8192);
      if (!this.vt) return;
      const { dirty, title } = this.vt.feed(chunk);
      if (dirty) this.vt.render();
      if (title) this.titleEl.textContent = title;
    } else if (f.tag === TAG_DATA) {
      this.termTail = (this.termTail + textDec.decode(f.payload, { stream: true })).slice(-8192);
      if (!this.vt) return;
      const { dirty, title } = this.vt.feed(f.payload);
      if (dirty) this.vt.render();
      if (title) this.titleEl.textContent = title;
    } else if (f.tag === TAG_ERROR) {
      const code = f.payload[0] || 0;
      const msg = textDec.decode(f.payload.subarray(1));
      this.setStatus('error', code === 1 ? 'unauthorized' : 'error');
      this.showOverlay(msg || 'Connection rejected by host.', true);
    }
  }

  canSendTermInput() {
    return Boolean(this.term && this.term.connected && this.attached && this.isOwner && this.mode === 'term');
  }

  sendBytes(bytes) {
    if (!this.canSendTermInput() || !bytes || !bytes.length) return;
    this.term.sendBytes(bytes);
  }

  sendText(str) {
    if (!str) return;
    let out = str;
    if (this.stickyCtrl && out.length === 1) {
      const code = out.toUpperCase().charCodeAt(0);
      if (code >= 64 && code <= 95) out = String.fromCharCode(code - 64);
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
    const btn = document.querySelector('.key-btn[data-mod="' + mod + '"]');
    if (btn) btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }

  encodeKeyEvent(ev) {
    if (ev.isComposing || ev.keyCode === 229) return null;
    const ctrl = ev.ctrlKey || this.stickyCtrl;
    const alt = ev.altKey || this.stickyAlt;
    const map = {
      Enter: '\r', Backspace: '\x7f', Tab: ev.shiftKey ? '\x1b[Z' : '\t', Escape: '\x1b',
      ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowRight: '\x1b[C', ArrowLeft: '\x1b[D',
      Home: '\x1b[H', End: '\x1b[F', Delete: '\x1b[3~', PageUp: '\x1b[5~', PageDown: '\x1b[6~',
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

  requestTakeover() {
    if (!this.term || !this.term.connected || !this.attached || !this.vt) return;
    const dim = this.vt.fitToContainer(this.stage);
    this.term.sendFrame(encodeTakeover(dim.cols, dim.rows, dim.pixelWidth, dim.pixelHeight));
  }

  reconnectUser() {
    if (this.mode === 'desktop') {
      this.desk?.disconnect();
      this.connectDesktop();
      return;
    }
    if (!this.term || !this.currentHost) return;
    this.hideOverlay();
    this.term.reconnect({ passive: false }).catch(() => {});
  }

  // ---- Mode & UI layout ----

  applyModeUI() {
    const isDesk = this.mode === 'desktop';
    const inSession = !this.stage.hidden;
    this.modeTermBtn.setAttribute('aria-selected', isDesk ? 'false' : 'true');
    this.modeDeskBtn.setAttribute('aria-selected', isDesk ? 'true' : 'false');
    this.canvas.hidden = isDesk;
    this.deskView.hidden = !isDesk;
    this.extraKeysEl.hidden = !inSession || isDesk;
    this.deskKeysEl.hidden = !inSession || !isDesk;
    if (isDesk) this.setDesktopInputMode(this.deskInputMode, false);
  }

  setMode(nextMode) {
    if (this.mode === nextMode) return;
    this.mode = nextMode;
    if (nextMode === 'desktop') {
      this.connectDesktop();
    } else {
      this.closeDesktop();
      if (this.vt) requestAnimationFrame(() => { if (this.vt && this.mode === 'term') this.vt.fitToContainer(this.stage); });
      this.refreshTermStatus();
    }
    this.applyModeUI();
  }

  // ---- Desktop channel ----

  ensureDeskFrameCanvas(w, h) {
    if (this.deskFrameCtx && this.deskFrameW === w && this.deskFrameH === h) return;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, w, h);
    this.deskFrameCanvas = c;
    this.deskFrameCtx = ctx;
    this.deskFrameW = w;
    this.deskFrameH = h;
  }

  drawDesktopFrame() {
    const rect = this.deskVideoWrap.getBoundingClientRect();
    const sw = Math.max(120, Math.floor(rect.width));
    const sh = Math.max(80, Math.floor(rect.height));
    this.deskCtx.save();
    this.deskCtx.setTransform(1, 0, 0, 1, 0, 0);
    this.deskCtx.fillStyle = '#000000';
    this.deskCtx.fillRect(0, 0, this.deskCanvas.width, this.deskCanvas.height);
    this.deskCtx.restore();
    this.deskCtx.setTransform(window.devicePixelRatio || 1, 0, 0, window.devicePixelRatio || 1, 0, 0);
    const iw = this.deskFrameW || 16;
    const ih = this.deskFrameH || 9;
    const scale = Math.min(sw / iw, sh / ih);
    const dw = Math.max(1, Math.floor(iw * scale));
    const dh = Math.max(1, Math.floor(ih * scale));
    const dx = Math.floor((sw - dw) / 2);
    const dy = Math.floor((sh - dh) / 2);
    this.deskRect = { x: dx, y: dy, w: dw, h: dh };
    if (this.deskFrameCanvas && this.deskFrameW && this.deskFrameH) {
      this.deskCtx.drawImage(this.deskFrameCanvas, dx, dy, dw, dh);
    }
    this.updateDeskCursorVisual();
  }

  fitDesktopCanvas() {
    const dpr = window.devicePixelRatio || 1;
    const rect = this.deskVideoWrap.getBoundingClientRect();
    const w = Math.max(120, Math.floor(rect.width));
    const h = Math.max(80, Math.floor(rect.height));
    this.deskCanvas.width = Math.floor(w * dpr);
    this.deskCanvas.height = Math.floor(h * dpr);
    this.deskCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.drawDesktopFrame();
    return { w, h };
  }

  updateDeskCursorVisual() {
    if (!this.deskCursorEl) return;
    const show = this.mode === 'desktop' && this.deskInputMode === 'pad';
    this.deskCursorEl.hidden = !show;
    if (!show) return;
    const px = this.deskRect.x + (this.deskCursor.nx / 65535) * this.deskRect.w;
    const py = this.deskRect.y + (this.deskCursor.ny / 65535) * this.deskRect.h;
    this.deskCursorEl.style.transform = 'translate3d(' + px.toFixed(1) + 'px, ' + py.toFixed(1) + 'px, 0)';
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
    requestAnimationFrame(() => { if (this.mode === 'desktop') this.fitDesktopCanvas(); });
  }

  closeDesktop() {
    const d = this.desk;
    this.desk = null;
    this.deskConnected = false;
    if (d) d.disconnect();
    if (this.deskHud) this.deskHud.textContent = '';
    this.deskCursorEl.hidden = true;
  }

  connectDesktop() {
    if (!this.currentHost) return;
    this.closeDesktop();
    this.deskFrameW = 0;
    this.deskFrameH = 0;
    this.deskFrameCanvas = null;
    this.deskFrameCtx = null;
    this.deskHud.textContent = 'connecting…';
    this.fitDesktopCanvas();
    if (this.mode === 'desktop') this.setStatus('connecting', 'desktop…');
    const host = this.currentHost;
    const conn = new DesktopConnection(host, {
      onStatus: (state, label) => {
        if (this.desk !== conn || this.mode !== 'desktop') return;
        if (state === 'connecting') this.setStatus('connecting', label || 'desktop…');
      },
      onConnected: (path) => {
        if (this.desk !== conn || this.mode !== 'desktop') return;
        this.deskConnected = true;
        this.updatePathBadge(path);
        this.setStatus('connected', 'desktop');
      },
      onInfo: (info) => {
        if (this.desk !== conn) return;
        this.handleDeskInfo(info);
      },
      onStatusMsg: (st) => {
        if (this.desk !== conn) return;
        this.handleDeskStatus(st);
      },
      onTiles: (decoded) => {
        if (this.desk !== conn) return;
        this.handleDeskTiles(decoded);
      },
      onError: (err, fatal) => {
        if (this.desk !== conn) return;
        this.deskConnected = false;
        this.deskHud.textContent = (err && err.message) || 'desktop error';
        if (this.mode === 'desktop') this.setStatus('error', 'desktop err');
      },
      onClosed: () => {
        if (this.desk !== conn) return;
        this.desk = null;
        this.deskConnected = false;
        if (this.mode === 'desktop') {
          this.deskHud.textContent = 'disconnected';
          this.setStatus('disconnected', 'desktop closed');
        }
      },
    });
    this.desk = conn;
    const narrow = window.innerWidth < 700;
    const maxW = narrow ? 960 : 1280;
    const maxH = narrow ? 540 : 720;
    conn.connect({ maxW, maxH, fps: 20 }).catch(() => {});
  }

  handleDeskInfo(info) {
    if (!info.w || !info.h) return;
    this.ensureDeskFrameCanvas(info.w, info.h);
    this.deskConnected = true;
    this.deskHud.textContent = info.w + '×' + info.h + ' · ' + info.fps + 'fps · ' + info.backend;
    if (this.mode === 'desktop') this.setStatus('connected', 'desktop');
    if (!this.deskModeUserChosen && info.backend.startsWith('steam-gamescope') &&
        window.matchMedia('(pointer: coarse)').matches) {
      this.setDesktopInputMode('steam', false);
    }
    this.fitDesktopCanvas();
  }

  handleDeskStatus(st) {
    if (st.code !== 0) {
      if (this.mode === 'desktop') this.setStatus('error', 'desktop err');
      this.deskHud.textContent = st.msg || 'desktop error';
    } else if (st.msg) {
      this.deskHud.textContent = st.msg;
    }
  }

  handleDeskTiles(decoded) {
    if (!decoded || !decoded.width || !decoded.height) return;
    this.ensureDeskFrameCanvas(decoded.width, decoded.height);
    if (!this.deskFrameCtx) return;
    drawTileOps(this.deskFrameCtx, decoded);
    if (this.mode === 'desktop') this.drawDesktopFrame();
  }

  sendDesk(bytes) {
    if (!this.desk) return;
    this.desk.send(bytes);
  }

  mapDesktopPoint(clientX, clientY) {
    const r = this.deskCanvas.getBoundingClientRect();
    const lx = clientX - r.left - this.deskRect.x;
    const ly = clientY - r.top - this.deskRect.y;
    const nx = Math.max(0, Math.min(65535, Math.round((lx / Math.max(1, this.deskRect.w)) * 65535)));
    const ny = Math.max(0, Math.min(65535, Math.round((ly / Math.max(1, this.deskRect.h)) * 65535)));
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
        document.getElementById('app').style.blockSize = Math.floor(window.visualViewport.height) + 'px';
      }
      if (this.stage.hidden) return;
      if (this.mode === 'desktop') {
        this.fitDesktopCanvas();
        return;
      }
      if (!this.vt) return;
      const dim = this.vt.fitToContainer(this.stage);
      if (dim.changed && this.term && this.term.connected && this.attached && this.isOwner) {
        this.term.sendFrame(encodeResize(dim.cols, dim.rows, dim.pixelWidth, dim.pixelHeight));
      }
    };
    window.addEventListener('resize', syncSize);
    if (window.visualViewport) window.visualViewport.addEventListener('resize', syncSize);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.mode === 'desktop' && this.desk) {
        this.desk.requestKeyframe();
        this.fitDesktopCanvas();
      }
    });
  }

  bindEvents() {
    this.modeTermBtn.addEventListener('click', () => this.setMode('term'));
    this.modeDeskBtn.addEventListener('click', () => this.setMode('desktop'));
    document.getElementById('btn-reconnect').addEventListener('click', () => this.reconnectUser());
    document.getElementById('btn-disconnect').addEventListener('click', () => this.showLanding());
    this.takeoverBtn.addEventListener('click', () => this.requestTakeover());
    document.getElementById('btn-banner-takeover').addEventListener('click', () => this.requestTakeover());
    if (this.overlayBtn) this.overlayBtn.addEventListener('click', () => this.showLanding());

    this.pairInlineForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const input = this.pairInput.value.trim();
      const name = this.pairName.value.trim();
      if (!input) { this.setPairError('Paste a pairing code or link.'); return; }
      this.pairAndConnect(input, name);
    });

    if (this.turnSaveBtn) {
      this.turnSaveBtn.addEventListener('click', () => {
        setTurnConfig({
          url: this.turnUrlInput.value,
          username: this.turnUserInput.value,
          credential: this.turnPassInput.value,
        });
        if (this.turnStatus) this.turnStatus.textContent = 'Saved for future connections.';
      });
    }

    this.mobileInput.addEventListener('focus', () => { this.kbdOpen = true; });
    this.mobileInput.addEventListener('blur', () => { this.kbdOpen = false; });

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
          if (this.vt) this.vt.scroll(dy > 0 ? 3 : -3);
          this.touchY = ev.clientY;
        }
      }
    });
    this.canvas.addEventListener('pointerup', () => { this.touchY = null; });
    this.canvas.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      if (this.vt) this.vt.scroll(ev.deltaY < 0 ? 3 : -3);
    }, { passive: false });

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
        if (remain > 0) setTimeout(() => this.sendDesk(encodePointerBtn(nx, ny, btnNum, false)), remain);
        else this.sendDesk(encodePointerBtn(nx, ny, btnNum, false));
      };
      el.addEventListener('pointerup', rel);
      el.addEventListener('pointercancel', rel);
      el.addEventListener('lostpointercapture', rel);
    };
    bindPadClickBtn('btn-pad-left', 0);
    bindPadClickBtn('btn-pad-right', 2);

    const sendCombo = (keysyms) => {
      if (keysyms.length === 0) return;
      if (keysyms.length === 1) { this.sendDesktopTapKey(keysyms[0], 55); return; }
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
      if (t) { clearTimeout(t.delay); clearInterval(t.iv); this.gpRepeatTimers.delete(id); }
    };
    this.gamepadPanel.addEventListener('pointerdown', (ev) => {
      const btn = ev.target.closest('[data-gp-key], [data-gp-combo]');
      if (!btn) return;
      ev.preventDefault();
      try { btn.setPointerCapture(ev.pointerId); } catch {}
      btn.dataset.active = 'true';
      if (btn.dataset.gpCombo) {
        if (btn.dataset.gpCombo === 'steam') sendCombo([0xffe3, 0x31]);
        else if (btn.dataset.gpCombo === 'qam') sendCombo([0xffe3, 0x32]);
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
      for (const el of this.gamepadPanel.querySelectorAll('[data-active="true"]')) el.dataset.active = 'false';
    };
    this.gamepadPanel.addEventListener('pointerup', endGp);
    this.gamepadPanel.addEventListener('pointercancel', endGp);

    this.deskCanvas.addEventListener('contextmenu', (ev) => ev.preventDefault());
    this.deskCanvas.addEventListener('pointerdown', (ev) => {
      if (!this.desk) return;
      if (ev.pointerType === 'touch') {
        if (this.deskInputMode !== 'touch') return;
        const pt = this.mapDesktopPoint(ev.clientX, ev.clientY);
        const longTimer = setTimeout(() => {
          if (this.deskTouch && !this.deskTouch.moved) {
            this.deskTouch.longFired = true;
            this.sendDesktopClick(pt.nx, pt.ny, 2);
          }
        }, 450);
        this.deskTouch = { startX: ev.clientX, startY: ev.clientY, moved: false, longTimer };
        this.sendDesk(encodePointerMove(pt.nx, pt.ny));
      } else {
        const pt = this.mapDesktopPoint(ev.clientX, ev.clientY);
        this.deskCanvas.focus({ preventScroll: true });
        const btn = ev.button === 2 ? 2 : (ev.button === 1 ? 1 : 0);
        this.sendDesk(encodePointerBtn(pt.nx, pt.ny, btn, true));
      }
    });
    this.deskCanvas.addEventListener('pointermove', (ev) => {
      if (!this.desk) return;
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
      if (!this.desk) return;
      if (ev.pointerType === 'touch') {
        if (this.deskInputMode !== 'touch' || !this.deskTouch) return;
        const pt = this.mapDesktopPoint(ev.clientX, ev.clientY);
        clearTimeout(this.deskTouch.longTimer);
        const t = this.deskTouch;
        this.deskTouch = null;
        if (!t.moved && !t.longFired) this.sendDesktopClick(pt.nx, pt.ny, 0);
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
      if (ev.isComposing || ev.keyCode === 229) return;
      const ks = keyToX11Keysym(ev.key);
      if (ks) { ev.preventDefault(); this.sendDesk(encodeDesktopKey(ks, true)); }
    });
    this.deskCanvas.addEventListener('keyup', (ev) => {
      const ks = keyToX11Keysym(ev.key);
      if (ks) { ev.preventDefault(); this.sendDesk(encodeDesktopKey(ks, false)); }
    });

    const onKeyDown = (ev) => {
      if (this.stage.hidden) return;
      if (this.mode === 'desktop') {
        const ks = keyToX11Keysym(ev.key);
        if (ks) { ev.preventDefault(); this.sendDesktopTapKey(ks); }
        return;
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.key.toLowerCase() === 'v') return;
      const seq = this.encodeKeyEvent(ev);
      if (seq !== null) { ev.preventDefault(); this.sendBytes(textEnc.encode(seq)); }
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
      if (!val) return;
      if (this.mode === 'desktop') {
        for (const ch of val) this.sendDesktopTapKey(keyToX11Keysym(ch));
      } else {
        this.sendText(val);
      }
      this.mobileInput.value = '';
    });

    document.addEventListener('paste', (ev) => {
      if (this.stage.hidden) return;
      const txt = ev.clipboardData && ev.clipboardData.getData('text/plain');
      if (!txt) return;
      ev.preventDefault();
      const safe = sanitizePasteText(txt);
      if (!safe) return;
      if (this.mode === 'desktop') {
        for (const ch of safe) this.sendDesktopTapKey(keyToX11Keysym(ch));
      } else {
        this.sendBytes(textEnc.encode(safe));
      }
    });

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
        if (document.activeElement === this.mobileInput) this.mobileInput.blur();
        else this.mobileInput.focus({ preventScroll: true });
      }
    });

    this.deskKeysEl.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.key-btn');
      if (!btn) return;
      const shouldKeepKbd = this.kbdOpen || document.activeElement === this.mobileInput;
      if (btn.dataset.dmode) {
        this.setDesktopInputMode(btn.dataset.dmode, true);
        return;
      }
      const act = btn.dataset.desk;
      if (act === 'super') this.sendDesktopTapKey(0xffeb);
      else if (act === 'esc') this.sendDesktopTapKey(0xff1b);
      else if (act === 'refresh') this.sendDesk(encodeKeyframeRequest());
      else if (btn.dataset.action === 'kbd') {
        if (document.activeElement === this.mobileInput) this.mobileInput.blur();
        else this.mobileInput.focus({ preventScroll: true });
        return;
      }
      if (shouldKeepKbd) this.mobileInput.focus({ preventScroll: true });
    });

    window.addEventListener('beforeunload', () => { this.shutdown(); });
    window.addEventListener('pagehide', () => { this.shutdown(); });

    setInterval(() => {
      if (this.vt && this.mode === 'term' && !this.stage.hidden) {
        this.vt.cursorBlinkOn = !this.vt.cursorBlinkOn;
        this.vt.render();
      }
    }, 550);
  }

  installTestHook() {
    const app = this;
    window.zukoTest = {
      pairAndConnect: (input, name = '') => app.pairAndConnect(input, name),
      connectSaved: (name) => {
        const host = name ? getHostByName(name) : listSavedHosts()[0];
        if (!host) throw new Error('no saved host');
        return app.openHost(host);
      },
      listHosts: () => listSavedHosts(),
      disconnect: () => app.showLanding(),
      sendTermText: (text) => {
        if (!app.canSendTermInput()) throw new Error('terminal not attached as owner yet');
        app.sendBytes(textEnc.encode(String(text)));
      },
      openDesktop: () => app.setMode('desktop'),
      closeDesktop: () => app.setMode('term'),
      sendDesktopKey: (keysym, pressed = true) => app.sendDesk(encodeDesktopKey(keysym, pressed)),
      requestKeyframe: () => { if (app.desk) app.desk.requestKeyframe(); },
      getState: () => ({
        host: app.currentHost ? app.currentHost.name : null,
        mode: app.mode,
        landing: !app.landing.hidden,
        status: app.statusPill.textContent,
        statusState: app.statusPill.dataset.state,
        path: app.pathBadge.textContent,
        attached: app.attached,
        isOwner: app.isOwner,
        termConnected: Boolean(app.term && app.term.connected),
        deskConnected: Boolean(app.desk && app.deskConnected),
        deskFrameW: app.deskFrameW,
        deskFrameH: app.deskFrameH,
        desktopHud: app.deskHud.textContent,
        lastOffset: String((app.term && app.term.lastOffset) || 0n),
        termTail: app.termTail || '',
      }),
      waitForAttached: (timeoutMs = 20000) => new Promise((resolve, reject) => {
        const start = performance.now();
        const tick = () => {
          if (app.attached && app.term && app.term.connected) {
            resolve(app.currentHost ? app.currentHost.name : '');
            return;
          }
          if (performance.now() - start > timeoutMs) {
            reject(new Error('timeout waiting for attached'));
            return;
          }
          setTimeout(tick, 50);
        };
        tick();
      }),
    };
  }
}

const app = new ZukoWebApp();
app.installTestHook();
app.init().catch((err) => {
  console.error(err);
  const el = document.getElementById('status-pill');
  if (el) {
    el.dataset.state = 'error';
    el.textContent = 'init error';
  }
});
