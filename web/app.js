import { loadBloodVt } from './vt_wasm.js';
import {
  TerminalConnection, DesktopConnection, pairWithInput, listSavedHosts, getHostByName,
  removeHost, touchHost, sanitizePasteText, keyToX11Keysym, encodeTakeover, encodeResize,
  encodePointerMove, encodePointerBtn, encodePointerScroll, encodeDesktopKey, encodeKeyframeRequest,
  TAG_DATA, TAG_RESUMED, TAG_OWNERSHIP, TAG_DATA_CHUNK, TAG_ERROR, RESUME_MODE_REHYDRATE,
  getTurnConfig, setTurnConfig, textEnc, textDec,
} from './p2p_client.js';
import { drawTileOps } from './tiles.js';

const $ = (id) => document.getElementById(id);
const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const clampNorm = (v) => Math.max(0, Math.min(65535, Math.round(v)));
const guard = (ok, map) => Object.fromEntries(Object.entries(map).map(([k, fn]) => [k, (...a) => ok() && fn(...a)]));
const errStr = (err, fb = '') => (err && err.message) || fb || String(err);

function formatLastUsed(ts) {
  if (!ts) return 'never';
  const d = Math.max(0, Date.now() - ts);
  if (d < 60_000) return 'just now';
  for (const [lim, unit, div] of [[3_600_000, 'm', 60_000], [86_400_000, 'h', 3_600_000], [7 * 86_400_000, 'd', 86_400_000]]) {
    if (d < lim) return Math.floor(d / div) + unit + ' ago';
  }
  try { return new Date(ts).toLocaleDateString(); } catch { return ''; }
}

const TERM_KEY_MAP = {
  Enter: '\r', Backspace: '\x7f', Escape: '\x1b',
  ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowRight: '\x1b[C', ArrowLeft: '\x1b[D',
  Home: '\x1b[H', End: '\x1b[F', Delete: '\x1b[3~', PageUp: '\x1b[5~', PageDown: '\x1b[6~',
};

const DOM_IDS = {
  appEl: 'app', canvas: 'term-canvas', stage: 'terminal-stage', deskView: 'desktop-view',
  deskVideoWrap: 'desktop-video-wrap', deskCanvas: 'desktop-canvas', deskCursorEl: 'desk-cursor',
  deskHud: 'desktop-hud', trackpadPanel: 'trackpad-panel', trackpadSurface: 'trackpad-surface',
  gamepadPanel: 'gamepad-panel', extraKeysEl: 'extra-keys', deskKeysEl: 'desktop-keys',
  modeTermBtn: 'btn-mode-term', modeDeskBtn: 'btn-mode-desk', mobileInput: 'mobile-input',
  statusPill: 'status-pill', titleEl: 'term-title', pathBadge: 'path-badge',
  overlay: 'overlay-banner', overlayMsg: 'overlay-message', overlayBtn: 'btn-overlay-pair',
  hostsList: 'hosts-list', hostsEmpty: 'hosts-empty', pairInlineForm: 'pair-inline-form',
  pairInput: 'pair-input', pairName: 'pair-name', pairError: 'pair-error',
  pairSubmitBtn: 'btn-pair-submit', turnUrlInput: 'turn-url', turnUserInput: 'turn-user',
  turnPassInput: 'turn-pass', turnStatus: 'turn-status',
};

class ZukoWebApp {
  constructor() {
    for (const [prop, id] of Object.entries(DOM_IDS)) this[prop] = $(id);
    this.deskCtx = this.deskCanvas.getContext('2d');
    Object.assign(this, {
      mode: 'term', vt: null, term: null, currentHost: null, attached: false, isOwner: true, termTail: '',
      stickyCtrl: false, stickyAlt: false, touchY: null,
      desk: null, deskFrameCanvas: null, deskFrameCtx: null,
      deskRect: { x: 0, y: 0, w: 1, h: 1 }, deskCursor: { nx: 32768, ny: 32768 },
      deskInputMode: 'pad', deskModeUserChosen: false, deskTouch: null,
      padPointers: new Map(), padGesture: null, gpRepeatTimers: new Map(),
    });
  }

  get inSession() { return this.appEl.dataset.view !== 'landing'; }

  syncView(view) {
    if (view) this.appEl.dataset.view = view;
    const isDesk = this.appEl.dataset.view === 'desktop';
    this.modeTermBtn.setAttribute('aria-selected', String(!isDesk));
    this.modeDeskBtn.setAttribute('aria-selected', String(isDesk));
    this.appEl.dataset.role = !this.inSession || !this.attached ? 'none' : (this.isOwner ? 'owner' : 'readonly');
    if (isDesk) this.setDesktopInputMode(this.deskInputMode, false);
  }

  setStatus(state, label) { this.statusPill.dataset.state = state; this.statusPill.textContent = label; }

  updatePathBadge(path) {
    this.pathBadge.dataset.path = path || '';
    this.pathBadge.textContent = path === 'relayed' ? 'Relayed' : path === 'direct' ? 'Direct · P2P' : (path ? String(path) : 'P2P');
  }

  setOwnership(isOwner) {
    this.isOwner = Boolean(isOwner);
    this.syncView();
    if (this.mode === 'term') this.refreshTermStatus();
  }

  refreshTermStatus() {
    if (!this.inSession || this.mode !== 'term' || !this.term?.connected || !this.attached) return;
    this.setStatus(this.isOwner ? 'connected' : 'readonly', this.isOwner ? 'connected' : 'read-only');
    if (this.term.currentPath) this.updatePathBadge(this.term.currentPath);
    this.overlay.hidden = true;
  }

  showOverlay(msg, showAction = false) {
    this.overlayMsg.textContent = msg;
    this.overlayBtn.hidden = !showAction;
    this.overlayBtn.textContent = 'Hosts';
    this.overlay.hidden = false;
  }

  setPairError(msg) { this.pairError.textContent = msg || ''; this.pairError.hidden = !msg; }
  refitTerm() { if (this.vt) requestAnimationFrame(() => { if (this.vt && this.mode === 'term' && this.inSession) this.vt.fitToContainer(this.stage); }); }
  closeTerm() { const old = this.term; this.term = null; old?.disconnect(); }
  shutdown() { this.closeDesktop(); this.closeTerm(); }

  renderHosts() {
    const hosts = listSavedHosts();
    this.hostsList.replaceChildren();
    this.hostsEmpty.hidden = hosts.length > 0;
    hosts.forEach((host, idx) => {
      const row = mk('div', 'host-row');
      const btn = mk('button', 'host-connect'); btn.type = 'button'; btn.dataset.host = host.name;
      btn.append(mk('span', 'host-name', host.name), mk('span', 'host-meta', `${host.hostPubHex.slice(0, 8)}… · ${formatLastUsed(host.lastUsed)}`));
      if (idx === 0) btn.append(mk('span', 'host-badge', 'last'));
      btn.addEventListener('click', () => this.openHost(host).catch((err) => { console.error(err); this.setStatus('error', 'connect error'); this.showOverlay(errStr(err), true); }));
      const rm = mk('button', 'host-remove', '×'); rm.type = 'button'; rm.setAttribute('aria-label', 'Forget ' + host.name);
      rm.addEventListener('click', (ev) => { ev.stopPropagation(); removeHost(host.name); this.renderHosts(); });
      row.append(btn, rm);
      this.hostsList.append(row);
    });
  }

  extractHashPairToken() {
    const h = location.hash || '';
    if (!h) return null;
    if (/^#[A-Za-z0-9_-]{22}$/.test(h)) return h.slice(1);
    const m = h.match(/[#&]pair=([^&]+)/);
    if (!m) return null;
    try { return decodeURIComponent(m[1]); } catch { return m[1]; }
  }

  scrubHash() { try { if (location.hash) history.replaceState(null, '', location.pathname + location.search); } catch {} }

  async init() {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
    this.setStatus('connecting', 'loading vt…');
    this.vt = await loadBloodVt(this.canvas);
    this.vt.fitToContainer(this.stage);
    this.bindEvents();
    this.bindViewportResize();
    const cfg = getTurnConfig();
    if (cfg) { this.turnUrlInput.value = cfg.url || ''; this.turnUserInput.value = cfg.username || ''; this.turnPassInput.value = cfg.credential || ''; }
    this.renderHosts();
    const hashToken = this.extractHashPairToken();
    if (hashToken) { this.scrubHash(); this.pairInput.value = hashToken; await this.pairAndConnect(hashToken, ''); return; }
    this.showLanding();
  }

  showLanding() {
    this.shutdown();
    this.currentHost = null; this.attached = false; this.isOwner = true; this.mode = 'term';
    this.titleEl.textContent = 'zuko'; this.overlay.hidden = true;
    this.syncView('landing'); this.setStatus('disconnected', 'ready'); this.renderHosts();
  }

  async pairAndConnect(input, name) {
    if (this.pairSubmitBtn.disabled) return;
    this.setPairError('');
    this.pairSubmitBtn.disabled = true; this.pairSubmitBtn.textContent = 'Pairing…';
    this.setStatus('connecting', 'pairing…');
    try {
      const host = await pairWithInput(input, { name: name || '', onProgress: (msg) => this.setStatus('connecting', msg) });
      this.pairInput.value = this.pairName.value = '';
      this.renderHosts();
      await this.openHost(host);
    } catch (err) {
      const msg = errStr(err);
      this.setStatus('disconnected', 'ready');
      this.setPairError(/invalid_token|token pair|expected 22|base64url/i.test(msg) ? 'Invalid pairing code or link.' : (msg || 'Pairing failed.'));
      this.syncView('landing');
    } finally {
      this.pairSubmitBtn.disabled = false; this.pairSubmitBtn.textContent = 'Pair & Connect';
    }
  }

  async openHost(host) {
    this.shutdown();
    this.currentHost = host; touchHost(host.name); this.scrubHash();
    this.attached = false; this.isOwner = true; this.mode = 'term';
    this.titleEl.textContent = host.name;
    this.pathBadge.dataset.path = ''; this.pathBadge.textContent = 'connecting…';
    this.overlay.hidden = true;
    this.syncView('term'); this.setStatus('connecting', 'connecting…'); this.refitTerm();

    const conn = new TerminalConnection(host, guard(() => this.term === conn, {
      onStatus: (state, label) => {
        if (state === 'connecting') this.setStatus('connecting', label || 'connecting…');
        else if (state === 'reconnecting') { this.setStatus('reconnecting', 'reconnecting…'); this.showOverlay(label || 'Reconnecting…', false); }
        else if (state === 'error') this.setStatus('error', 'error');
      },
      onPath: (path) => this.updatePathBadge(path),
      onConnected: (path) => { this.updatePathBadge(path); this.overlay.hidden = true; if (this.mode === 'term') this.refreshTermStatus(); },
      onDrop: () => { this.attached = false; this.syncView(); },
      onFrame: (frame) => this.handleTermFrame(frame),
      onError: (err, fatal) => { this.attached = false; this.syncView(); this.setStatus('error', 'error'); this.showOverlay(errStr(err, 'Connection failed'), Boolean(fatal)); },
    }));
    conn.setDimsProvider(() => (this.vt && this.inSession ? this.vt.fitToContainer(this.stage) : { cols: 80, rows: 24, pixelWidth: 800, pixelHeight: 480 }));
    this.term = conn;
    conn.start({ passive: false }).catch(() => {});
  }

  feedTerm(bytes) {
    this.termTail = (this.termTail + textDec.decode(bytes, { stream: true })).slice(-8192);
    if (!this.vt) return;
    const { dirty, title } = this.vt.feed(bytes);
    if (dirty) this.vt.render();
    if (title) this.titleEl.textContent = title;
  }

  handleTermFrame(f) {
    if (f.tag === TAG_RESUMED && f.payload.length === 26) {
      this.attached = true; this.overlay.hidden = true;
      this.setOwnership(f.payload[25] !== 0);
      if (this.term?.currentPath) this.updatePathBadge(this.term.currentPath);
      if (f.payload[24] === RESUME_MODE_REHYDRATE && this.vt) this.vt.render();
    } else if (f.tag === TAG_OWNERSHIP && f.payload.length >= 1) this.setOwnership(f.payload[0] !== 0);
    else if (f.tag === TAG_DATA_CHUNK && f.payload.length >= 8) this.feedTerm(f.payload.subarray(8));
    else if (f.tag === TAG_DATA) this.feedTerm(f.payload);
    else if (f.tag === TAG_ERROR) {
      this.setStatus('error', (f.payload[0] || 0) === 1 ? 'unauthorized' : 'error');
      this.showOverlay(textDec.decode(f.payload.subarray(1)) || 'Connection rejected by host.', true);
    }
  }

  canSendTermInput() { return Boolean(this.term?.connected && this.attached && this.isOwner && this.mode === 'term'); }
  sendBytes(bytes) { if (this.canSendTermInput() && bytes?.length) this.term.sendBytes(bytes); }

  setSticky(mod, on) {
    if (mod === 'ctrl') this.stickyCtrl = on; else if (mod === 'alt') this.stickyAlt = on;
    document.querySelector(`.key-btn[data-mod="${mod}"]`)?.setAttribute('aria-pressed', String(on));
  }

  clearSticky() { if (this.stickyCtrl) this.setSticky('ctrl', false); if (this.stickyAlt) this.setSticky('alt', false); }

  applyMods(str, ctrl = false, alt = false) {
    let out = str;
    if ((ctrl || this.stickyCtrl) && out.length === 1) {
      const code = out.toUpperCase().charCodeAt(0);
      if (code >= 64 && code <= 95) out = String.fromCharCode(code - 64);
      if (this.stickyCtrl) this.setSticky('ctrl', false);
    }
    if (alt || this.stickyAlt) { out = '\x1b' + out; if (this.stickyAlt) this.setSticky('alt', false); }
    return out;
  }

  sendText(str) { if (str) this.sendBytes(textEnc.encode(this.applyMods(str))); }

  encodeKeyEvent(ev) {
    if (ev.isComposing || ev.keyCode === 229) return null;
    const mapped = ev.key === 'Tab' ? (ev.shiftKey ? '\x1b[Z' : '\t') : TERM_KEY_MAP[ev.key];
    if (mapped) { this.clearSticky(); return mapped; }
    return ev.key.length === 1 && !ev.metaKey ? this.applyMods(ev.key, ev.ctrlKey, ev.altKey) : null;
  }

  requestTakeover() {
    if (!this.term?.connected || !this.attached || !this.vt) return;
    const d = this.vt.fitToContainer(this.stage);
    this.term.sendFrame(encodeTakeover(d.cols, d.rows, d.pixelWidth, d.pixelHeight));
  }

  reconnectUser() {
    if (this.mode === 'desktop') { this.desk?.disconnect(); this.connectDesktop(); return; }
    if (!this.term || !this.currentHost) return;
    this.overlay.hidden = true;
    this.term.reconnect({ passive: false }).catch(() => {});
  }

  setMode(nextMode) {
    if (this.mode === nextMode) return;
    this.mode = nextMode;
    if (nextMode === 'desktop') this.connectDesktop();
    else { this.closeDesktop(); this.refitTerm(); this.refreshTermStatus(); }
    this.syncView(this.inSession ? nextMode : 'landing');
  }

  // ---- Desktop channel ----

  ensureDeskFrameCanvas(w, h) {
    if (this.deskFrameCanvas?.width === w && this.deskFrameCanvas.height === h) return;
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d'); ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, h);
    this.deskFrameCanvas = c; this.deskFrameCtx = ctx;
  }

  drawDesktopFrame() {
    const rect = this.deskVideoWrap.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    const sw = Math.max(120, Math.floor(rect.width)), sh = Math.max(80, Math.floor(rect.height));
    this.deskCtx.setTransform(1, 0, 0, 1, 0, 0);
    this.deskCtx.fillStyle = '#000'; this.deskCtx.fillRect(0, 0, this.deskCanvas.width, this.deskCanvas.height);
    this.deskCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const iw = this.deskFrameCanvas?.width || 16, ih = this.deskFrameCanvas?.height || 9, scale = Math.min(sw / iw, sh / ih);
    const dw = Math.max(1, Math.floor(iw * scale)), dh = Math.max(1, Math.floor(ih * scale));
    const dx = Math.floor((sw - dw) / 2), dy = Math.floor((sh - dh) / 2);
    this.deskRect = { x: dx, y: dy, w: dw, h: dh };
    if (this.deskFrameCanvas) this.deskCtx.drawImage(this.deskFrameCanvas, dx, dy, dw, dh);
    this.updateDeskCursorVisual();
  }

  fitDesktopCanvas() {
    const dpr = window.devicePixelRatio || 1, rect = this.deskVideoWrap.getBoundingClientRect();
    this.deskCanvas.width = Math.floor(Math.max(120, Math.floor(rect.width)) * dpr);
    this.deskCanvas.height = Math.floor(Math.max(80, Math.floor(rect.height)) * dpr);
    this.deskCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.drawDesktopFrame();
  }

  updateDeskCursorVisual() {
    const show = this.mode === 'desktop' && this.deskInputMode === 'pad';
    this.deskCursorEl.hidden = !show;
    if (!show) return;
    const px = this.deskRect.x + (this.deskCursor.nx / 65535) * this.deskRect.w;
    const py = this.deskRect.y + (this.deskCursor.ny / 65535) * this.deskRect.h;
    this.deskCursorEl.style.transform = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0)`;
  }

  setDesktopInputMode(dmode, userChosen = true) {
    if (userChosen) this.deskModeUserChosen = true;
    this.deskInputMode = dmode; this.deskView.dataset.dmode = dmode;
    this.trackpadPanel.hidden = dmode !== 'pad'; this.gamepadPanel.hidden = dmode !== 'steam';
    for (const btn of this.deskKeysEl.querySelectorAll('.key-btn[data-dmode]')) btn.setAttribute('aria-pressed', String(btn.dataset.dmode === dmode));
    this.updateDeskCursorVisual();
    requestAnimationFrame(() => { if (this.mode === 'desktop') this.fitDesktopCanvas(); });
  }

  closeDesktop() {
    const d = this.desk; this.desk = null;
    d?.disconnect();
    this.deskHud.textContent = ''; this.deskCursorEl.hidden = true;
  }

  connectDesktop() {
    if (!this.currentHost) return;
    this.closeDesktop();
    this.deskFrameCanvas = this.deskFrameCtx = null;
    this.deskHud.textContent = 'connecting…'; this.fitDesktopCanvas();
    if (this.mode === 'desktop') this.setStatus('connecting', 'desktop…');
    const conn = new DesktopConnection(this.currentHost, guard(() => this.desk === conn, {
      onStatus: (state, label) => { if (this.mode === 'desktop' && state === 'connecting') this.setStatus('connecting', label || 'desktop…'); },
      onConnected: (path) => { if (this.mode !== 'desktop') return; this.updatePathBadge(path); this.setStatus('connected', 'desktop'); },
      onInfo: (info) => {
        if (!info.w || !info.h) return;
        this.ensureDeskFrameCanvas(info.w, info.h);
        this.deskHud.textContent = `${info.w}×${info.h} · ${info.fps}fps · ${info.backend}`;
        if (this.mode === 'desktop') this.setStatus('connected', 'desktop');
        if (!this.deskModeUserChosen && info.backend.startsWith('steam-gamescope') && window.matchMedia('(pointer: coarse)').matches) this.setDesktopInputMode('steam', false);
        this.fitDesktopCanvas();
      },
      onStatusMsg: (st) => {
        if (st.code !== 0) { if (this.mode === 'desktop') this.setStatus('error', 'desktop err'); this.deskHud.textContent = st.msg || 'desktop error'; }
        else if (st.msg) this.deskHud.textContent = st.msg;
      },
      onTiles: (decoded) => {
        if (!decoded?.width || !decoded?.height) return;
        this.ensureDeskFrameCanvas(decoded.width, decoded.height);
        drawTileOps(this.deskFrameCtx, decoded);
        if (this.mode === 'desktop') this.drawDesktopFrame();
      },
      onError: (err) => { this.deskHud.textContent = errStr(err, 'desktop error'); if (this.mode === 'desktop') this.setStatus('error', 'desktop err'); },
      onClosed: () => { this.desk = null; if (this.mode === 'desktop') { this.deskHud.textContent = 'disconnected'; this.setStatus('disconnected', 'desktop closed'); } },
    }));
    this.desk = conn;
    const narrow = window.innerWidth < 700;
    conn.connect({ maxW: narrow ? 960 : 1280, maxH: narrow ? 540 : 720, fps: 20 }).catch(() => {});
  }

  sendDesk(bytes) { this.desk?.send(bytes); }
  sendDesktopTapKey(ks, holdMs = 45) { if (!ks) return; this.sendDesk(encodeDesktopKey(ks, true)); setTimeout(() => this.sendDesk(encodeDesktopKey(ks, false)), holdMs); }
  sendDesktopText(str) { for (const ch of str) this.sendDesktopTapKey(keyToX11Keysym(ch)); }
  sendDesktopClick(nx, ny, btn = 0, holdMs = 45) { this.sendDesk(encodePointerBtn(nx, ny, btn, true)); setTimeout(() => this.sendDesk(encodePointerBtn(nx, ny, btn, false)), holdMs); }

  mapDesktopPoint(clientX, clientY) {
    const r = this.deskCanvas.getBoundingClientRect();
    return (this.deskCursor = {
      nx: clampNorm(((clientX - r.left - this.deskRect.x) / Math.max(1, this.deskRect.w)) * 65535),
      ny: clampNorm(((clientY - r.top - this.deskRect.y) / Math.max(1, this.deskRect.h)) * 65535),
    });
  }

  bindViewportResize() {
    const syncSize = () => {
      if (window.visualViewport) this.appEl.style.blockSize = Math.floor(window.visualViewport.height) + 'px';
      if (!this.inSession) return;
      if (this.mode === 'desktop') { this.fitDesktopCanvas(); return; }
      if (!this.vt) return;
      const d = this.vt.fitToContainer(this.stage);
      if (d.changed && this.canSendTermInput()) this.term.sendFrame(encodeResize(d.cols, d.rows, d.pixelWidth, d.pixelHeight));
    };
    window.addEventListener('resize', syncSize);
    window.visualViewport?.addEventListener('resize', syncSize);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.mode === 'desktop' && this.desk) { this.desk.requestKeyframe(); this.fitDesktopCanvas(); }
    });
  }

  bindEvents() {
    for (const [id, fn] of [
      ['btn-mode-term', () => this.setMode('term')], ['btn-mode-desk', () => this.setMode('desktop')],
      ['btn-reconnect', () => this.reconnectUser()], ['btn-disconnect', () => this.showLanding()],
      ['btn-takeover', () => this.requestTakeover()], ['btn-banner-takeover', () => this.requestTakeover()],
      ['btn-overlay-pair', () => this.showLanding()],
      ['btn-turn-save', () => { setTurnConfig({ url: this.turnUrlInput.value, username: this.turnUserInput.value, credential: this.turnPassInput.value }); this.turnStatus.textContent = 'Saved for future connections.'; }],
    ]) $(id).addEventListener('click', fn);

    this.pairInlineForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const input = this.pairInput.value.trim();
      if (!input) { this.setPairError('Paste a pairing code or link.'); return; }
      this.pairAndConnect(input, this.pairName.value.trim());
    });

    const on = (el, map, opts) => { for (const [k, fn] of Object.entries(map)) el.addEventListener(k, fn, opts); };
    on(this.canvas, {
      pointerdown: (ev) => { if (ev.pointerType === 'touch') { this.touchY = ev.clientY; this.mobileInput.focus({ preventScroll: true }); } else this.canvas.focus({ preventScroll: true }); },
      pointermove: (ev) => { if (ev.pointerType === 'touch' && this.touchY !== null && Math.abs(ev.clientY - this.touchY) >= 20) { this.vt?.scroll(ev.clientY > this.touchY ? 3 : -3); this.touchY = ev.clientY; } },
      pointerup: () => { this.touchY = null; },
    });
    this.canvas.addEventListener('wheel', (ev) => { ev.preventDefault(); this.vt?.scroll(ev.deltaY < 0 ? 3 : -3); }, { passive: false });

    const bindTrackpad = (el, onlyPad) => {
      el.addEventListener('pointerdown', (ev) => {
        if (ev.pointerType !== 'touch' || (onlyPad && this.deskInputMode !== 'pad')) return;
        ev.preventDefault(); try { el.setPointerCapture(ev.pointerId); } catch {}
        this.padPointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY, sx: ev.clientX, sy: ev.clientY });
        if (this.padPointers.size === 1) this.padGesture = { t: performance.now(), max: 1, moved: false, acc: 0 };
        else if (this.padGesture) this.padGesture.max = Math.max(this.padGesture.max, this.padPointers.size);
      });
      el.addEventListener('pointermove', (ev) => {
        if (ev.pointerType !== 'touch') return;
        const p = this.padPointers.get(ev.pointerId); if (!p) return;
        const dx = ev.clientX - p.x, dy = ev.clientY - p.y; p.x = ev.clientX; p.y = ev.clientY;
        if (this.padGesture && Math.hypot(ev.clientX - p.sx, ev.clientY - p.sy) > 9) this.padGesture.moved = true;
        if (this.padPointers.size === 1) {
          const r = el.getBoundingClientRect(), scale = 65535 / Math.max(220, Math.min(r.width, r.height) * 0.85);
          this.deskCursor = { nx: clampNorm(this.deskCursor.nx + dx * scale), ny: clampNorm(this.deskCursor.ny + dy * scale) };
          this.updateDeskCursorVisual(); this.sendDesk(encodePointerMove(this.deskCursor.nx, this.deskCursor.ny));
        } else if (this.padPointers.size === 2 && this.padGesture) {
          this.padGesture.acc += dy;
          if (Math.abs(this.padGesture.acc) >= 22) { const step = this.padGesture.acc > 0 ? -1 : 1; this.padGesture.acc = 0; this.sendDesk(encodePointerScroll(0, step)); }
        }
      });
      const endPad = (ev) => {
        if (!this.padPointers.delete(ev.pointerId) || this.padPointers.size !== 0 || !this.padGesture) return;
        const g = this.padGesture; this.padGesture = null;
        if (!g.moved && performance.now() - g.t < 280) this.sendDesktopClick(this.deskCursor.nx, this.deskCursor.ny, g.max >= 2 ? 2 : 0);
      };
      el.addEventListener('pointerup', endPad); el.addEventListener('pointercancel', endPad);
    };
    bindTrackpad(this.trackpadSurface, false);
    bindTrackpad(this.deskCanvas, true);

    for (const [id, btnNum] of [['btn-pad-left', 0], ['btn-pad-right', 2]]) {
      const el = $(id); let downAt = 0;
      el.addEventListener('pointerdown', (ev) => {
        ev.preventDefault(); try { el.setPointerCapture(ev.pointerId); } catch {}
        el.dataset.active = 'true'; downAt = performance.now();
        this.sendDesk(encodePointerBtn(this.deskCursor.nx, this.deskCursor.ny, btnNum, true));
      });
      const rel = () => {
        if (el.dataset.active !== 'true') return;
        el.dataset.active = 'false';
        const { nx, ny } = this.deskCursor, rem = Math.max(0, 45 - (performance.now() - downAt));
        const up = () => this.sendDesk(encodePointerBtn(nx, ny, btnNum, false));
        rem > 0 ? setTimeout(up, rem) : up();
      };
      for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) el.addEventListener(t, rel);
    }

    const sendCombo = (ks) => {
      if (!ks.length) return;
      if (ks.length === 1) { this.sendDesktopTapKey(ks[0], 55); return; }
      const mods = ks.slice(0, -1), main = ks[ks.length - 1];
      for (const m of mods) this.sendDesk(encodeDesktopKey(m, true));
      setTimeout(() => {
        this.sendDesk(encodeDesktopKey(main, true));
        setTimeout(() => {
          this.sendDesk(encodeDesktopKey(main, false));
          setTimeout(() => { for (let i = mods.length - 1; i >= 0; i--) this.sendDesk(encodeDesktopKey(mods[i], false)); }, 25);
        }, 55);
      }, 25);
    };
    const stopRepeat = (id) => { const t = this.gpRepeatTimers.get(id); if (t) { clearTimeout(t.d); clearInterval(t.iv); this.gpRepeatTimers.delete(id); } };
    this.gamepadPanel.addEventListener('pointerdown', (ev) => {
      const btn = ev.target.closest('[data-gp-key], [data-gp-combo]'); if (!btn) return;
      ev.preventDefault(); try { btn.setPointerCapture(ev.pointerId); } catch {}
      btn.dataset.active = 'true';
      if (btn.dataset.gpCombo) { sendCombo(btn.dataset.gpCombo === 'steam' ? [0xffe3, 0x31] : [0xffe3, 0x32]); return; }
      const ks = keyToX11Keysym(btn.dataset.gpKey); if (!ks) return;
      this.sendDesktopTapKey(ks);
      if (btn.classList.contains('gp-dpad')) {
        stopRepeat(ev.pointerId);
        const d = setTimeout(() => { const cur = this.gpRepeatTimers.get(ev.pointerId); if (cur) cur.iv = setInterval(() => this.sendDesktopTapKey(ks), 115); }, 280);
        this.gpRepeatTimers.set(ev.pointerId, { d, iv: null });
      }
    });
    const endGp = (ev) => { stopRepeat(ev.pointerId); for (const e of this.gamepadPanel.querySelectorAll('[data-active="true"]')) e.dataset.active = 'false'; };
    this.gamepadPanel.addEventListener('pointerup', endGp); this.gamepadPanel.addEventListener('pointercancel', endGp);

    const mouseBtn = (b) => (b === 2 ? 2 : b === 1 ? 1 : 0);
    on(this.deskCanvas, {
      contextmenu: (ev) => ev.preventDefault(),
      pointerdown: (ev) => {
        if (!this.desk) return;
        const touch = ev.pointerType === 'touch';
        if (touch && this.deskInputMode !== 'touch') return;
        const pt = this.mapDesktopPoint(ev.clientX, ev.clientY);
        if (touch) {
          const lt = setTimeout(() => { if (this.deskTouch && !this.deskTouch.moved) { this.deskTouch.long = true; this.sendDesktopClick(pt.nx, pt.ny, 2); } }, 450);
          this.deskTouch = { sx: ev.clientX, sy: ev.clientY, moved: false, lt };
          this.sendDesk(encodePointerMove(pt.nx, pt.ny));
        } else { this.deskCanvas.focus({ preventScroll: true }); this.sendDesk(encodePointerBtn(pt.nx, pt.ny, mouseBtn(ev.button), true)); }
      },
      pointermove: (ev) => {
        if (!this.desk) return;
        if (ev.pointerType === 'touch') {
          if (this.deskInputMode !== 'touch' || !this.deskTouch) return;
          if (Math.hypot(ev.clientX - this.deskTouch.sx, ev.clientY - this.deskTouch.sy) > 8) { this.deskTouch.moved = true; clearTimeout(this.deskTouch.lt); }
        }
        const pt = this.mapDesktopPoint(ev.clientX, ev.clientY);
        this.sendDesk(encodePointerMove(pt.nx, pt.ny));
      },
      pointerup: (ev) => {
        if (!this.desk) return;
        const pt = this.mapDesktopPoint(ev.clientX, ev.clientY);
        if (ev.pointerType === 'touch') {
          if (this.deskInputMode !== 'touch' || !this.deskTouch) return;
          clearTimeout(this.deskTouch.lt); const t = this.deskTouch; this.deskTouch = null;
          if (!t.moved && !t.long) this.sendDesktopClick(pt.nx, pt.ny, 0);
        } else this.sendDesk(encodePointerBtn(pt.nx, pt.ny, mouseBtn(ev.button), false));
      },
      keydown: (ev) => { if (!ev.isComposing && ev.keyCode !== 229) { const ks = keyToX11Keysym(ev.key); if (ks) { ev.preventDefault(); this.sendDesk(encodeDesktopKey(ks, true)); } } },
      keyup: (ev) => { const ks = keyToX11Keysym(ev.key); if (ks) { ev.preventDefault(); this.sendDesk(encodeDesktopKey(ks, false)); } },
    });
    this.deskCanvas.addEventListener('wheel', (ev) => { ev.preventDefault(); this.sendDesk(encodePointerScroll(Math.sign(ev.deltaX), Math.sign(ev.deltaY))); }, { passive: false });

    const onKeyDown = (ev) => {
      if (!this.inSession) return;
      if (this.mode === 'desktop') { const ks = keyToX11Keysym(ev.key); if (ks) { ev.preventDefault(); this.sendDesktopTapKey(ks); } return; }
      if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.key.toLowerCase() === 'v') return;
      const seq = this.encodeKeyEvent(ev);
      if (seq !== null) { ev.preventDefault(); this.sendBytes(textEnc.encode(seq)); }
    };
    this.canvas.addEventListener('keydown', onKeyDown);
    on(this.mobileInput, {
      keydown: (ev) => { if (!ev.isComposing && ev.keyCode !== 229 && (/^(Enter|Backspace|Tab|Escape|Arrow)/.test(ev.key))) onKeyDown(ev); },
      input: () => { const v = this.mobileInput.value; if (!v) return; this.mode === 'desktop' ? this.sendDesktopText(v) : this.sendText(v); this.mobileInput.value = ''; },
    });
    document.addEventListener('paste', (ev) => {
      if (!this.inSession) return;
      const safe = sanitizePasteText(ev.clipboardData?.getData('text/plain'));
      if (!safe) return;
      ev.preventDefault();
      if (this.mode === 'desktop') this.sendDesktopText(safe); else this.sendBytes(textEnc.encode(safe));
    });

    const toggleKbd = () => document.activeElement === this.mobileInput ? this.mobileInput.blur() : this.mobileInput.focus({ preventScroll: true });
    for (const nav of [this.extraKeysEl, this.deskKeysEl]) {
      const keep = (ev) => {
        const b = ev.target.closest('.key-btn');
        if (!b || b.dataset.action === 'kbd' || b.dataset.dmode || b.dataset.desk === 'refresh') return;
        if (document.activeElement === this.mobileInput) ev.preventDefault();
      };
      nav.addEventListener('pointerdown', keep); nav.addEventListener('mousedown', keep);
      nav.addEventListener('click', async (ev) => {
        const b = ev.target.closest('.key-btn'); if (!b) return;
        const keepFocus = document.activeElement === this.mobileInput;
        if (b.dataset.mod) this.setSticky(b.dataset.mod, b.dataset.mod === 'ctrl' ? !this.stickyCtrl : !this.stickyAlt);
        else if (b.dataset.seq) this.sendBytes(textEnc.encode(b.dataset.seq));
        else if (b.dataset.action === 'paste') { try { const s = sanitizePasteText(await navigator.clipboard.readText()); if (s) this.sendBytes(textEnc.encode(s)); } catch {} }
        else if (b.dataset.dmode) { this.setDesktopInputMode(b.dataset.dmode, true); return; }
        else if (b.dataset.desk === 'super') this.sendDesktopTapKey(0xffeb);
        else if (b.dataset.desk === 'esc') this.sendDesktopTapKey(0xff1b);
        else if (b.dataset.desk === 'refresh') this.sendDesk(encodeKeyframeRequest());
        else if (b.dataset.action === 'kbd') { toggleKbd(); return; }
        if (keepFocus) this.mobileInput.focus({ preventScroll: true });
      });
    }

    for (const ev of ['beforeunload', 'pagehide']) window.addEventListener(ev, () => this.shutdown());
    setInterval(() => { if (this.vt && this.mode === 'term' && this.inSession) { this.vt.cursorBlinkOn = !this.vt.cursorBlinkOn; this.vt.render(); } }, 550);
  }

  installTestHook() {
    window.zukoTest = {
      pairAndConnect: (input, name = '') => this.pairAndConnect(input, name),
      connectSaved: (name) => { const h = name ? getHostByName(name) : listSavedHosts()[0]; if (!h) throw new Error('no saved host'); return this.openHost(h); },
      listHosts: () => listSavedHosts(),
      disconnect: () => this.showLanding(),
      sendTermText: (text) => { if (!this.canSendTermInput()) throw new Error('terminal not attached as owner yet'); this.sendBytes(textEnc.encode(String(text))); },
      openDesktop: () => this.setMode('desktop'),
      closeDesktop: () => this.setMode('term'),
      sendDesktopKey: (ks, pressed = true) => this.sendDesk(encodeDesktopKey(ks, pressed)),
      requestKeyframe: () => this.desk?.requestKeyframe(),
      getState: () => ({
        host: this.currentHost?.name || null, mode: this.mode, landing: !this.inSession,
        status: this.statusPill.textContent, statusState: this.statusPill.dataset.state,
        path: this.pathBadge.textContent, attached: this.attached, isOwner: this.isOwner,
        termConnected: Boolean(this.term?.connected), deskConnected: Boolean(this.desk?.connected),
        deskFrameW: this.deskFrameCanvas?.width || 0, deskFrameH: this.deskFrameCanvas?.height || 0, desktopHud: this.deskHud.textContent,
        lastOffset: String(this.term?.lastOffset || 0n), termTail: this.termTail || '',
      }),
      waitForAttached: (timeoutMs = 20000) => new Promise((resolve, reject) => {
        const start = performance.now();
        const tick = () => {
          if (this.attached && this.term?.connected) resolve(this.currentHost?.name || '');
          else if (performance.now() - start > timeoutMs) reject(new Error('timeout waiting for attached'));
          else setTimeout(tick, 50);
        };
        tick();
      }),
    };
  }
}

const app = new ZukoWebApp();
app.installTestHook();
app.init().catch((err) => { console.error(err); const el = $('status-pill'); if (el) { el.dataset.state = 'error'; el.textContent = 'init error'; } });
