import { loadBloodVt } from './vt_wasm.js';
import {
  TerminalConnection, DesktopConnection, pairWithInput, listSavedHosts, getHostByName,
  removeHost, touchHost, sanitizePasteText, keyToX11Keysym, encodeTakeover, encodeResize,
  encodePointerMove, encodePointerRel, encodePointerBtn, encodePointerScroll, encodeDesktopKey,
  encodeKeyframeRequest, encodeDesktopGamepad, encodeDesktopRtcSignal,
  TAG_DATA, TAG_RESUMED, TAG_OWNERSHIP, TAG_DATA_CHUNK, TAG_ERROR, RESUME_MODE_REHYDRATE,
  getTurnConfig, setTurnConfig, getIceServers, textEnc, textDec,
  initPersistentStorage, getLastHostName, setLastHostName, getAutoConnect, setAutoConnect,
  getLastMode, setLastMode, getDeviceName, setDeviceName, getDevicePubHex, defaultDeviceLabel,
} from './p2p_client.js';
import { drawTileOps } from './tiles.js';
import {
  H264VideoPlayer, OpusAudioPlayer, WebRtcMediaReceiver,
  supportsWebCodecsH264, probeWebCodecsH264, supportsWebCodecsOpus,
} from './media_player.js';
import {
  MIN_ZOOM, MAX_ZOOM, ZOOM_STEP, clampNorm, MODIFIER_KEYSYMS, DESKTOP_SHORTCUTS,
  resolveDesktopKeysym, computeDesktopViewport, screenToNorm, normToScreen,
  zoomAroundPoint, autoPanForCursor, WheelAccumulator, TouchGestureController,
  GP_BITS, NEUTRAL_GAMEPAD_STATE, computeStickAxes, computeDpadMask,
  readPhysicalGamepadState, gamepadStatesEqual, VirtualGamepadController,
} from './desktop_input.js';

const $ = (id) => document.getElementById(id);
const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const guard = (ok, map) => Object.fromEntries(Object.entries(map).map(([k, fn]) => [k, (...a) => ok() && fn(...a)]));
const errStr = (err, fb = '') => (err && err.message) || fb || String(err);
const NATIVE_POPOVER = typeof HTMLElement !== 'undefined' && 'showPopover' in HTMLElement.prototype;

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
  deskVideoWrap: 'desktop-video-wrap', deskVideo: 'desktop-video', deskCanvas: 'desktop-canvas', deskCursorEl: 'desk-cursor',
  deskRippleEl: 'desk-ripple', deskHintEl: 'desk-hint', deskHud: 'desktop-hud',
  gamepadPanel: 'gamepad-panel', gpStatusBadge: 'gp-status-badge', gpKnobLeft: 'gp-knob-left', gpKnobRight: 'gp-knob-right', extraKeysEl: 'extra-keys', deskKeysEl: 'desktop-keys',
  deskKbdStrip: 'desk-kbd-strip', deskKeysPop: 'desk-keys-pop', deskMorePop: 'desk-more-pop',
  btnDeskMode: 'btn-desk-mode', iconModeTrackpad: 'icon-mode-trackpad', iconModeTouch: 'icon-mode-touch',
  labelDeskMode: 'label-desk-mode', btnDeskRclick: 'btn-desk-rclick', btnDeskKbd: 'btn-desk-kbd',
  btnDeskKeys: 'btn-desk-keys', btnDeskAudio: 'btn-desk-audio', iconAudioOff: 'icon-audio-off', iconAudioOn: 'icon-audio-on',
  btnDeskGamepad: 'btn-desk-gamepad', btnDeskFull: 'btn-desk-full',
  btnDeskZoomLabel: 'btn-desk-zoom-label', btnDeskMore: 'btn-desk-more', btnDeskRestore: 'btn-desk-restore',
  btnZoomReset: 'btn-zoom-reset', btnDragChip: 'btn-drag-chip', btnRclickChip: 'btn-rclick-chip', btnLockChip: 'btn-lock-chip',
  btnPopMode: 'btn-pop-mode', btnPopDrag: 'btn-pop-drag', btnPopLock: 'btn-pop-lock', btnPopAudio: 'btn-pop-audio',
  btnPopZoom: 'btn-pop-zoom', btnPopGamepad: 'btn-pop-gamepad', btnPopFull: 'btn-pop-full',
  selDeskRes: 'sel-desk-res', selDeskFps: 'sel-desk-fps', selDeskKbps: 'sel-desk-kbps', selDeskCodec: 'sel-desk-codec',
  modeTermBtn: 'btn-mode-term', modeDeskBtn: 'btn-mode-desk', mobileInput: 'mobile-input',
  statusPill: 'status-pill', titleEl: 'term-title', pathBadge: 'path-badge',
  overlay: 'overlay-banner', overlayMsg: 'overlay-message', overlayBtn: 'btn-overlay-pair',
  hostsList: 'hosts-list', hostsEmpty: 'hosts-empty', deviceIdentity: 'device-identity',
  pairDisclosure: 'pair-disclosure', pairInlineForm: 'pair-inline-form',
  pairInput: 'pair-input', pairName: 'pair-name', pairDeviceName: 'pair-device-name', pairError: 'pair-error',
  pairSubmitBtn: 'btn-pair-submit', turnUrlInput: 'turn-url', turnUserInput: 'turn-user',
  turnPassInput: 'turn-pass', turnStatus: 'turn-status',
};

class ZukoWebApp {
  constructor() {
    for (const [prop, id] of Object.entries(DOM_IDS)) this[prop] = $(id);
    this.deskCtx = this.deskCanvas.getContext('2d');
    const coarse = Boolean(window.matchMedia?.('(pointer: coarse)').matches);
    Object.assign(this, {
      mode: 'term', pendingInitialMode: '', vt: null, term: null, currentHost: null, attached: false, isOwner: true, termTail: '',
      stickyCtrl: false, stickyAlt: false, touchY: null,
      desk: null, deskFrameCanvas: null, deskFrameCtx: null,
      deskZoom: 1, deskPanX: 0, deskPanY: 0,
      deskVp: computeDesktopViewport(640, 360, 16, 9, 1, 0, 0),
      deskCursor: { nx: 32768, ny: 32768 },
      deskInputMode: 'trackpad', deskTouchActive: coarse, deskUsingMouse: !coarse,
      deskGamepadOpen: false, deskDragLock: false, deskNextRight: false, deskZen: false,
      deskPointerLocked: false, deskAudioMuted: true, deskAudioHostOn: false,
      deskRtcActive: false, deskRtcDisabled: false, deskH264Supported: supportsWebCodecsH264(),
      deskReconnectTimer: null, deskReconnectAttempts: 0, deskFatalErr: false,
      deskInfo: null, deskStats: null, deskRemoteW: 0, deskRemoteH: 0,
      h264Player: null, audioPlayer: null, rtcReceiver: null,
      deskPrefs: { res: 'auto', fps: 'auto', kbps: '0', codec: 'auto' },
      deskMods: { ctrl: false, alt: false, shift: false, super: false },
      heldDeskKeys: new Map(), heldMouseButtons: new Set(),
      gpCtrl: new VirtualGamepadController(), gpActiveSent: false, gpLastSent: null, gpRaf: 0, gpQamTimers: [], gpHostState: 'idle', gpPhysCount: 0, deskRippleTimer: null, deskHintTimer: null, deskHintShown: false,
      lastBackspaceKeydownAt: 0,
      wheelAcc: new WheelAccumulator(40),
    });
    this.touchCtrl = this.createTouchController();
  }

  get inSession() { return this.appEl.dataset.view !== 'landing'; }

  syncView(view) {
    if (view) this.appEl.dataset.view = view;
    const isDesk = this.appEl.dataset.view === 'desktop';
    this.modeTermBtn.setAttribute('aria-selected', String(!isDesk));
    this.modeDeskBtn.setAttribute('aria-selected', String(isDesk));
    this.appEl.dataset.role = !this.inSession || !this.attached ? 'none' : (this.isOwner ? 'owner' : 'readonly');
    this.appEl.dataset.deskTouch = String(this.deskTouchActive);
    this.deskView.dataset.touch = String(this.deskTouchActive);
    if (!isDesk && this.deskZen) this.setDesktopZen(false);
    if (isDesk) {
      this.syncDesktopControlsUI();
      requestAnimationFrame(() => {
        if (this.mode !== 'desktop') return;
        this.syncDeskBarHeight();
        this.fitDesktopCanvas();
        if (!this.deskTouchActive) this.deskCanvas.focus({ preventScroll: true });
      });
    } else {
      this.closeDeskPopovers();
      this.deskKbdStrip.hidden = true;
    }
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

  refreshDeviceIdentity() {
    if (this.pairDeviceName) this.pairDeviceName.placeholder = defaultDeviceLabel();
    if (!this.deviceIdentity) return;
    getDevicePubHex().then((hex) => {
      if (!this.deviceIdentity) return;
      this.deviceIdentity.textContent = `This browser: ${getDeviceName()} · ${hex.slice(0, 8)} (saved long-lived)`;
      this.deviceIdentity.hidden = false;
    }).catch(() => {});
  }

  renderHosts() {
    const hosts = listSavedHosts();
    this.hostsList.replaceChildren();
    this.hostsEmpty.hidden = hosts.length > 0;
    if (this.pairDisclosure) {
      this.pairDisclosure.open = hosts.length === 0 || Boolean(this.pairError?.textContent);
    }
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
    await initPersistentStorage().catch(() => {});
    this.vt = await loadBloodVt(this.canvas);
    this.vt.fitToContainer(this.stage);
    this.bindEvents();
    this.bindViewportResize();
    const cfg = getTurnConfig();
    if (cfg) { this.turnUrlInput.value = cfg.url || ''; this.turnUserInput.value = cfg.username || ''; this.turnPassInput.value = cfg.credential || ''; }
    this.refreshDeviceIdentity();
    this.renderHosts();
    const hashToken = this.extractHashPairToken();
    if (hashToken) {
      this.scrubHash();
      if (this.pairDisclosure) this.pairDisclosure.open = true;
      this.pairInput.value = hashToken;
      await this.pairAndConnect(hashToken, '');
      return;
    }
    if (getAutoConnect()) {
      const saved = getHostByName(getLastHostName()) || listSavedHosts()[0] || null;
      if (saved) {
        await this.openHost(saved, { initialMode: getLastMode() === 'desktop' ? 'desktop' : 'term' });
        return;
      }
    }
    this.showLanding();
  }

  showLanding(opts = {}) {
    if (opts.manual) { setAutoConnect(false); setLastMode('term'); }
    this.pendingInitialMode = '';
    this.shutdown();
    this.currentHost = null; this.attached = false; this.isOwner = true; this.mode = 'term';
    this.titleEl.textContent = 'zuko'; this.overlay.hidden = true;
    this.syncView('landing'); this.setStatus('disconnected', 'ready'); this.renderHosts();
  }

  async pairAndConnect(input, name, deviceLabel = '') {
    if (this.pairSubmitBtn.disabled) return;
    this.setPairError('');
    this.pairSubmitBtn.disabled = true; this.pairSubmitBtn.textContent = 'Pairing…';
    this.setStatus('connecting', 'pairing…');
    const cleanDev = String(deviceLabel || '').trim();
    if (cleanDev) setDeviceName(cleanDev);
    try {
      const host = await pairWithInput(input, { name: name || '', deviceLabel: cleanDev || undefined, onProgress: (msg) => this.setStatus('connecting', msg) });
      this.pairInput.value = this.pairName.value = '';
      if (this.pairDeviceName) this.pairDeviceName.value = '';
      this.refreshDeviceIdentity();
      this.renderHosts();
      await this.openHost(host);
    } catch (err) {
      const msg = errStr(err);
      this.setStatus('disconnected', 'ready');
      this.setPairError(/invalid_token|token pair|expected 22|base64url/i.test(msg) ? 'Invalid pairing code or link.' : (msg || 'Pairing failed.'));
      if (this.pairDisclosure) this.pairDisclosure.open = true;
      this.syncView('landing');
    } finally {
      this.pairSubmitBtn.disabled = false; this.pairSubmitBtn.textContent = 'Pair & Connect';
    }
  }

  async openHost(host, opts = {}) {
    this.shutdown();
    this.currentHost = host; touchHost(host.name); setLastHostName(host.name); setAutoConnect(true); this.scrubHash();
    this.attached = false; this.isOwner = true; this.mode = 'term';
    this.pendingInitialMode = opts.initialMode === 'desktop' ? 'desktop' : '';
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
      onConnected: (path) => {
        this.updatePathBadge(path); this.overlay.hidden = true;
        if (this.pendingInitialMode === 'desktop') {
          this.pendingInitialMode = '';
          this.setMode('desktop');
          return;
        }
        if (this.mode === 'term') this.refreshTermStatus();
      },
      onDrop: () => { this.attached = false; this.syncView(); },
      onFrame: (frame) => this.handleTermFrame(frame),
      onError: (err, fatal) => {
        this.attached = false; this.pendingInitialMode = ''; this.syncView();
        this.setStatus('error', 'error');
        const msg = errStr(err, 'Connection failed');
        if (fatal) setAutoConnect(false);
        const uiMsg = fatal && /not authorized|revoked/i.test(msg)
          ? `${msg} — re-pair with a fresh code from \`zuko share\` or pick another host.`
          : msg;
        this.showOverlay(uiMsg, Boolean(fatal));
      },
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
      const code = f.payload[0] || 0;
      if (code === 1) setAutoConnect(false);
      this.setStatus('error', code === 1 ? 'unauthorized' : 'error');
      const reason = textDec.decode(f.payload.subarray(1)) || 'Connection rejected by host.';
      this.showOverlay(code === 1 ? `${reason} — re-pair with a fresh code from \`zuko share\`.` : reason, true);
    }
  }

  canSendTermInput() { return Boolean(this.term?.connected && this.attached && this.isOwner && this.mode === 'term'); }
  sendBytes(bytes) { if (this.canSendTermInput() && bytes?.length) this.term.sendBytes(bytes); }

  setSticky(mod, on) {
    if (mod === 'ctrl') this.stickyCtrl = on; else if (mod === 'alt') this.stickyAlt = on;
    this.extraKeysEl.querySelector(`.key-btn[data-mod="${mod}"]`)?.setAttribute('aria-pressed', String(on));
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
    if (this.inSession) setLastMode(nextMode);
    if (nextMode === 'desktop') this.connectDesktop();
    else { this.closeDesktop(); this.refitTerm(); this.refreshTermStatus(); }
    this.syncView(this.inSession ? nextMode : 'landing');
  }

  // ---- Desktop channel & viewport ----

  ensureDeskFrameCanvas(w, h) {
    if (this.deskFrameCanvas?.width === w && this.deskFrameCanvas.height === h) return;
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d'); ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, h);
    this.deskFrameCanvas = c; this.deskFrameCtx = ctx;
  }

  getStageSize() {
    const rect = this.deskVideoWrap.getBoundingClientRect();
    return { sw: Math.max(120, Math.floor(rect.width)), sh: Math.max(80, Math.floor(rect.height)) };
  }

  syncDeskBarHeight() {
    const h = this.deskKeysEl?.getBoundingClientRect?.().height;
    if (h > 20) document.documentElement.style.setProperty('--desk-bar-h', `${Math.ceil(h)}px`);
  }

  drawDesktopFrame() {
    const { sw, sh } = this.getStageSize(), dpr = window.devicePixelRatio || 1;
    const h264Frame = this.h264Player?.lastFrame || null;
    const iw = (this.deskRtcActive && this.deskVideo?.videoWidth)
      || h264Frame?.displayWidth || this.deskRemoteW || this.deskFrameCanvas?.width || 16;
    const ih = (this.deskRtcActive && this.deskVideo?.videoHeight)
      || h264Frame?.displayHeight || this.deskRemoteH || this.deskFrameCanvas?.height || 9;
    const vp = computeDesktopViewport(sw, sh, iw, ih, this.deskZoom, this.deskPanX, this.deskPanY);
    this.deskVp = vp; this.deskZoom = vp.zoom; this.deskPanX = vp.panX; this.deskPanY = vp.panY;

    if (this.deskRtcActive && this.deskVideo) {
      this.deskVideo.hidden = false;
      this.deskVideo.style.left = `${vp.x}px`;
      this.deskVideo.style.top = `${vp.y}px`;
      this.deskVideo.style.width = `${vp.w}px`;
      this.deskVideo.style.height = `${vp.h}px`;
      this.deskCtx.setTransform(1, 0, 0, 1, 0, 0);
      this.deskCtx.clearRect(0, 0, this.deskCanvas.width, this.deskCanvas.height);
    } else {
      if (this.deskVideo && !this.deskVideo.hidden) this.deskVideo.hidden = true;
      this.deskCtx.setTransform(1, 0, 0, 1, 0, 0);
      this.deskCtx.fillStyle = '#000';
      this.deskCtx.fillRect(0, 0, this.deskCanvas.width, this.deskCanvas.height);
      this.deskCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.deskCtx.imageSmoothingEnabled = vp.zoom < 2.2;
      if (h264Frame) {
        this.deskCtx.drawImage(h264Frame, vp.x, vp.y, vp.w, vp.h);
      } else if (this.deskFrameCanvas) {
        this.deskCtx.drawImage(this.deskFrameCanvas, vp.x, vp.y, vp.w, vp.h);
      }
    }
    this.updateDeskCursorVisual();
    this.syncZoomUI();
  }

  fitDesktopCanvas() {
    const dpr = window.devicePixelRatio || 1, { sw, sh } = this.getStageSize();
    this.deskCanvas.width = Math.floor(sw * dpr);
    this.deskCanvas.height = Math.floor(sh * dpr);
    this.deskCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.drawDesktopFrame();
  }

  syncZoomUI() {
    const zoomed = this.deskZoom > 1.02;
    const pct = Math.round(this.deskZoom * 100);
    this.btnZoomReset.hidden = !zoomed;
    if (zoomed) this.btnZoomReset.textContent = `${this.deskZoom.toFixed(1)}× ✕`;
    this.btnDeskZoomLabel.textContent = zoomed ? `${pct}%` : 'Fit';
    this.btnPopZoom.textContent = zoomed ? `Fit (${pct}%)` : 'Fit (100%)';
  }

  setDesktopZoom(nextZoom, anchorX, anchorY) {
    const { sw, sh } = this.getStageSize();
    const iw = this.deskFrameCanvas?.width || 16, ih = this.deskFrameCanvas?.height || 9;
    const fallbackAnchor = this.deskInputMode === 'trackpad' && !this.deskUsingMouse
      ? normToScreen(this.deskCursor.nx, this.deskCursor.ny, this.deskVp)
      : { x: sw / 2, y: sh / 2 };
    const ax = Number.isFinite(anchorX) ? anchorX : fallbackAnchor.x;
    const ay = Number.isFinite(anchorY) ? anchorY : fallbackAnchor.y;
    const vp = zoomAroundPoint(this.deskVp, sw, sh, iw, ih, nextZoom, ax, ay);
    this.deskZoom = vp.zoom; this.deskPanX = vp.panX; this.deskPanY = vp.panY;
    this.drawDesktopFrame();
  }

  panDesktopBy(dx, dy) {
    if (this.deskZoom <= 1.02) return;
    this.deskPanX += dx; this.deskPanY += dy;
    this.drawDesktopFrame();
  }

  updateDeskCursorVisual() {
    const show = this.mode === 'desktop' && this.deskInputMode === 'trackpad' && !this.deskUsingMouse;
    this.deskCursorEl.hidden = !show;
    if (!show) return;
    const pt = normToScreen(this.deskCursor.nx, this.deskCursor.ny, this.deskVp);
    this.deskCursorEl.dataset.dragging = String(this.deskDragLock || this.touchCtrl.dragHolding);
    this.deskCursorEl.style.transform = `translate3d(${pt.x.toFixed(1)}px, ${pt.y.toFixed(1)}px, 0)`;
  }

  showDeskRipple(localX, localY, isRight = false) {
    clearTimeout(this.deskRippleTimer);
    this.deskRippleEl.hidden = false;
    this.deskRippleEl.dataset.btn = isRight ? 'right' : 'left';
    this.deskRippleEl.style.transform = `translate3d(${localX.toFixed(1)}px, ${localY.toFixed(1)}px, 0)`;
    this.deskRippleEl.classList.remove('is-anim');
    void this.deskRippleEl.offsetWidth;
    this.deskRippleEl.classList.add('is-anim');
    this.deskRippleTimer = setTimeout(() => { this.deskRippleEl.hidden = true; this.deskRippleEl.classList.remove('is-anim'); }, 270);
  }

  showDeskHint(msg) {
    clearTimeout(this.deskHintTimer);
    this.deskHintEl.textContent = msg;
    this.deskHintEl.dataset.fading = 'false';
    this.deskHintEl.hidden = false;
    this.deskHintTimer = setTimeout(() => this.hideDeskHint(), 3600);
  }

  hideDeskHint() {
    clearTimeout(this.deskHintTimer);
    if (this.deskHintEl.hidden) return;
    this.deskHintEl.dataset.fading = 'true';
    this.deskHintTimer = setTimeout(() => { this.deskHintEl.hidden = true; }, 260);
  }

  setDeskTouchActive(isTouch) {
    if (isTouch) this.deskUsingMouse = false;
    if (this.deskTouchActive === isTouch) return;
    this.deskTouchActive = isTouch;
    this.appEl.dataset.deskTouch = String(isTouch);
    this.deskView.dataset.touch = String(isTouch);
    this.updateDeskCursorVisual();
    requestAnimationFrame(() => this.syncDeskBarHeight());
  }

  setDesktopInputMode(dmode, notify = true) {
    const mode = dmode === 'touch' ? 'touch' : 'trackpad';
    this.deskInputMode = mode;
    this.deskView.dataset.dmode = mode;
    if (mode !== 'touch') this.setDesktopNextRight(false);
    this.syncDesktopControlsUI();
    this.updateDeskCursorVisual();
    if (notify && this.deskTouchActive) {
      this.showDeskHint(mode === 'trackpad'
        ? 'Trackpad: Slide to move · Tap click · 2-finger tap right-click · Pinch zoom'
        : 'Touch: Tap to click · Hold right-click · Pinch to zoom');
    }
  }

  updateGamepadBadge() {
    if (!this.gpStatusBadge) return;
    const phys = this.gpPhysCount > 0 ? ` + ${this.gpPhysCount} HW` : '';
    if (this.gpHostState === 'uinput') {
      this.gpStatusBadge.dataset.state = 'uinput';
      this.gpStatusBadge.textContent = `Virtual Pad${phys}`;
    } else if (this.gpHostState === 'fallback') {
      this.gpStatusBadge.dataset.state = 'fallback';
      this.gpStatusBadge.textContent = `Pad · Keys${phys}`;
    } else {
      this.gpStatusBadge.dataset.state = 'idle';
      this.gpStatusBadge.textContent = `Virtual Pad${phys}`;
    }
  }

  setStickKnobVisual(side, x, y) {
    const el = side === 'left' ? this.gpKnobLeft : this.gpKnobRight;
    if (el) el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
    const wrap = el?.closest('[data-gp-stick]');
    if (wrap) wrap.dataset.active = String(x !== 0 || y !== 0);
  }

  clearQamTimers() {
    for (const id of this.gpQamTimers) clearTimeout(id);
    this.gpQamTimers.length = 0;
  }

  flushGamepadState(force = false) {
    if (!this.desk) return;
    if (!this.deskGamepadOpen) {
      if (this.gpActiveSent) {
        this.gpActiveSent = false;
        this.gpLastSent = null;
        this.sendDesk(encodeDesktopGamepad(false, NEUTRAL_GAMEPAD_STATE));
      }
      return;
    }
    const phys = typeof navigator !== 'undefined' && navigator.getGamepads
      ? readPhysicalGamepadState(navigator.getGamepads())
      : { count: 0, state: NEUTRAL_GAMEPAD_STATE };
    if (phys.count !== this.gpPhysCount) {
      this.gpPhysCount = phys.count;
      this.updateGamepadBadge();
    }
    const snap = this.gpCtrl.snapshot(phys.count > 0 ? phys.state : null);
    if (!force && this.gpActiveSent && gamepadStatesEqual(snap, this.gpLastSent)) return;
    this.gpActiveSent = true;
    this.gpLastSent = snap;
    this.sendDesk(encodeDesktopGamepad(true, snap));
  }

  startGamepadLoop() {
    if (this.gpRaf) return;
    const tick = () => {
      if (!this.deskGamepadOpen || this.mode !== 'desktop') { this.gpRaf = 0; return; }
      this.flushGamepadState(false);
      this.gpRaf = requestAnimationFrame(tick);
    };
    this.gpRaf = requestAnimationFrame(tick);
  }

  stopGamepadLoop() {
    if (this.gpRaf) { cancelAnimationFrame(this.gpRaf); this.gpRaf = 0; }
  }

  triggerSteamQam() {
    this.clearQamTimers();
    this.gpCtrl.setExtraBits(GP_BITS.GUIDE);
    this.flushGamepadState(true);
    this.gpQamTimers.push(setTimeout(() => {
      this.gpCtrl.setExtraBits(GP_BITS.GUIDE | GP_BITS.A);
      this.flushGamepadState(true);
      this.gpQamTimers.push(setTimeout(() => {
        this.gpCtrl.setExtraBits(GP_BITS.GUIDE);
        this.flushGamepadState(true);
        this.gpQamTimers.push(setTimeout(() => {
          this.gpCtrl.setExtraBits(0);
          this.flushGamepadState(true);
        }, 40));
      }, 80));
    }, 40));
  }

  setDesktopGamepad(open) {
    const next = Boolean(open);
    const changed = this.deskGamepadOpen !== next;
    this.deskGamepadOpen = next;
    this.deskView.dataset.gamepad = String(this.deskGamepadOpen);
    this.gamepadPanel.hidden = !this.deskGamepadOpen;
    if (next) {
      if (changed) {
        this.gpCtrl.reset();
        this.setStickKnobVisual('left', 0, 0);
        this.setStickKnobVisual('right', 0, 0);
        this.gpHostState = 'idle';
        this.updateGamepadBadge();
      }
      this.flushGamepadState(true);
      this.startGamepadLoop();
    } else {
      this.clearQamTimers();
      this.stopGamepadLoop();
      this.gpCtrl.reset();
      this.setStickKnobVisual('left', 0, 0);
      this.setStickKnobVisual('right', 0, 0);
      for (const e of this.gamepadPanel.querySelectorAll('[data-active="true"]')) e.dataset.active = 'false';
      this.gpHostState = 'idle';
      this.updateGamepadBadge();
      if (this.gpActiveSent) {
        this.gpActiveSent = false;
        this.gpLastSent = null;
        this.sendDesk(encodeDesktopGamepad(false, NEUTRAL_GAMEPAD_STATE));
      }
    }
    this.syncDesktopControlsUI();
  }

  setDesktopDragLock(on) {
    const next = Boolean(on);
    if (this.deskDragLock === next) return;
    this.deskDragLock = next;
    const { nx, ny } = this.deskCursor;
    if (next) {
      this.heldMouseButtons.add(0);
      this.sendDesk(encodePointerBtn(nx, ny, 0, true));
    } else {
      this.heldMouseButtons.delete(0);
      this.sendDesk(encodePointerBtn(nx, ny, 0, false));
    }
    this.syncDesktopControlsUI();
    this.updateDeskCursorVisual();
  }

  setDesktopNextRight(on) {
    this.deskNextRight = Boolean(on);
    this.syncDesktopControlsUI();
  }

  setDesktopZen(on) {
    this.deskZen = Boolean(on);
    this.appEl.dataset.zen = String(this.deskZen);
    this.btnDeskRestore.hidden = !this.deskZen;
    if (this.deskZen) this.closeDeskPopovers();
    requestAnimationFrame(() => { if (this.mode === 'desktop') this.fitDesktopCanvas(); });
  }

  toggleDesktopFullscreen() {
    this.closeDeskPopovers();
    if (!document.fullscreenEnabled) { this.setDesktopZen(!this.deskZen); return; }
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      document.documentElement.requestFullscreen().catch(() => this.setDesktopZen(true));
    }
  }

  setDesktopMod(mod, on) {
    if (!(mod in this.deskMods)) return;
    this.deskMods[mod] = Boolean(on);
    for (const el of document.querySelectorAll(`[data-dmod="${mod}"]`)) el.setAttribute('aria-pressed', String(this.deskMods[mod]));
    const anyMod = Object.values(this.deskMods).some(Boolean);
    this.btnDeskKeys.dataset.hasMods = String(anyMod);
  }

  consumeDesktopMods() {
    const active = [];
    for (const [m, on] of Object.entries(this.deskMods)) {
      if (on) { active.push(MODIFIER_KEYSYMS[m]); this.setDesktopMod(m, false); }
    }
    return active;
  }

  clearDesktopMods() {
    for (const m of Object.keys(this.deskMods)) if (this.deskMods[m]) this.setDesktopMod(m, false);
  }

  syncDesktopControlsUI() {
    const isTrackpad = this.deskInputMode === 'trackpad';
    this.iconModeTrackpad.hidden = !isTrackpad;
    this.iconModeTouch.hidden = isTrackpad;
    this.labelDeskMode.textContent = isTrackpad ? 'Trackpad' : 'Touch';
    this.btnDeskMode.setAttribute('aria-label', `Pointer mode: ${isTrackpad ? 'Trackpad' : 'Touch'}`);
    this.btnPopMode.textContent = `Mode: ${isTrackpad ? 'Trackpad' : 'Touch'}`;

    this.btnDragChip.hidden = !this.deskDragLock;
    this.btnPopDrag.setAttribute('aria-pressed', String(this.deskDragLock));
    this.btnRclickChip.hidden = !this.deskNextRight;
    this.btnDeskRclick.setAttribute('aria-pressed', String(this.deskNextRight));

    this.btnDeskGamepad.setAttribute('aria-pressed', String(this.deskGamepadOpen));
    this.btnPopGamepad.setAttribute('aria-pressed', String(this.deskGamepadOpen));

    const audioOn = !this.deskAudioMuted;
    if (this.btnDeskAudio) this.btnDeskAudio.setAttribute('aria-pressed', String(audioOn));
    if (this.iconAudioOff) this.iconAudioOff.hidden = audioOn;
    if (this.iconAudioOn) this.iconAudioOn.hidden = !audioOn;
    if (this.btnPopAudio) {
      this.btnPopAudio.setAttribute('aria-pressed', String(audioOn));
      this.btnPopAudio.textContent = audioOn ? 'Audio: On' : 'Audio: Off';
    }
    if (this.btnLockChip) this.btnLockChip.hidden = !this.deskPointerLocked;
    if (this.btnPopLock) {
      this.btnPopLock.setAttribute('aria-pressed', String(this.deskPointerLocked));
      this.btnPopLock.textContent = this.deskPointerLocked ? 'Unlock Mouse' : 'Lock Mouse (FPS)';
    }
    if (this.deskView) this.deskView.dataset.rtc = String(this.deskRtcActive);

    const isFull = Boolean(document.fullscreenElement) || this.deskZen;
    this.btnDeskFull.setAttribute('aria-pressed', String(isFull));
    this.btnPopFull.setAttribute('aria-pressed', String(isFull));
    this.syncZoomUI();
  }

  closeDeskPopovers() {
    for (const pop of [this.deskKeysPop, this.deskMorePop]) {
      if (!pop) continue;
      if (NATIVE_POPOVER) { try { if (pop.matches(':popover-open')) pop.hidePopover(); } catch {} }
      else pop.classList.remove(':popover-open');
    }
    this.btnDeskKeys.setAttribute('aria-expanded', 'false');
    this.btnDeskMore.setAttribute('aria-expanded', 'false');
  }

  releaseAllDesktopInputs() {
    this.touchCtrl.reset();
    this.clearQamTimers();
    this.gpCtrl.reset();
    this.setStickKnobVisual('left', 0, 0);
    this.setStickKnobVisual('right', 0, 0);
    for (const e of this.gamepadPanel.querySelectorAll('[data-active="true"]')) e.dataset.active = 'false';
    if (this.deskGamepadOpen && this.desk) this.flushGamepadState(true);
    if (this.deskDragLock) this.setDesktopDragLock(false);
    this.setDesktopNextRight(false);
    this.clearDesktopMods();
    for (const btn of Array.from(this.heldMouseButtons)) {
      this.heldMouseButtons.delete(btn);
      this.sendDesk(encodePointerBtn(this.deskCursor.nx, this.deskCursor.ny, btn, false));
    }
    for (const ks of this.heldDeskKeys.values()) this.sendDesk(encodeDesktopKey(ks, false));
    this.heldDeskKeys.clear();
    this.wheelAcc.reset();
  }

  loadDeskPrefs() {
    try {
      const saved = JSON.parse(localStorage.getItem('zuko.stream.v1') || '{}');
      if (saved && typeof saved === 'object') {
        this.deskPrefs = {
          res: saved.res || 'auto',
          fps: saved.fps || 'auto',
          kbps: String(saved.kbps ?? '0'),
          codec: saved.codec || 'auto',
        };
      }
    } catch {}
    if (this.selDeskRes) this.selDeskRes.value = this.deskPrefs.res;
    if (this.selDeskFps) this.selDeskFps.value = this.deskPrefs.fps;
    if (this.selDeskKbps) this.selDeskKbps.value = this.deskPrefs.kbps;
    if (this.selDeskCodec) this.selDeskCodec.value = this.deskPrefs.codec;
  }

  saveDeskPrefs() {
    try { localStorage.setItem('zuko.stream.v1', JSON.stringify(this.deskPrefs)); } catch {}
  }

  buildDesktopAttachOpts() {
    const narrow = window.innerWidth < 700;
    const wantTilesOnly = this.deskPrefs.codec === 'tiles';
    const canH264 = !wantTilesOnly && !this.deskH264Disabled && this.deskH264Supported;
    const canRtc = !wantTilesOnly && !this.deskRtcDisabled && typeof RTCPeerConnection === 'function';
    let maxW = narrow ? 960 : (canH264 ? 1920 : 1280);
    let maxH = narrow ? 540 : (canH264 ? 1080 : 720);
    if (this.deskPrefs.res === '1280x720') { maxW = 1280; maxH = 720; }
    else if (this.deskPrefs.res === '1920x1080') { maxW = 1920; maxH = 1080; }
    let fps = canH264 ? (narrow ? 30 : 60) : 20;
    if (this.deskPrefs.fps !== 'auto') fps = Number(this.deskPrefs.fps) || fps;
    const bitrateKbps = Number(this.deskPrefs.kbps) || 0;
    const wantAudio = !this.deskAudioMuted && (supportsWebCodecsOpus() || canRtc);
    return { maxW, maxH, fps, wantH264: canH264, wantAudio, wantWebRtc: canRtc, bitrateKbps };
  }

  updateDeskHud() {
    if (!this.deskInfo) return;
    const { w, h, fps, backend } = this.deskInfo;
    const parts = [`${w}×${h}`];
    if (this.deskStats && this.deskStats.fps > 0 && !this.deskRtcActive) {
      const mbps = (this.deskStats.kbps / 1000).toFixed(1);
      parts.push(`${this.deskStats.fps}fps`);
      parts.push(`${mbps}Mbps`);
    } else {
      parts.push(`${fps}fps`);
    }
    if (backend) parts.push(backend);
    if (!this.deskAudioMuted && this.deskAudioHostOn) parts.push('audio');
    this.deskHud.textContent = parts.join(' · ');
  }

  toggleDesktopAudio() {
    this.deskAudioMuted = !this.deskAudioMuted;
    if (this.audioPlayer) this.audioPlayer.setMuted(this.deskAudioMuted);
    if (this.deskVideo) this.deskVideo.muted = this.deskAudioMuted;
    if (!this.deskAudioMuted && this.deskVideo && this.deskRtcActive) {
      this.deskVideo.play().catch(() => {});
    }
    this.syncDesktopControlsUI();
    if (this.desk?.connected && !this.deskAudioMuted && !this.deskAudioHostOn) {
      this.desk.reconfigure(this.buildDesktopAttachOpts());
    }
    this.updateDeskHud();
  }

  togglePointerLock() {
    if (!this.deskCanvas?.requestPointerLock) {
      this.showDeskHint('Pointer Lock is not supported in this browser');
      return;
    }
    if (document.pointerLockElement === this.deskCanvas) {
      document.exitPointerLock?.();
    } else {
      try {
        const res = this.deskCanvas.requestPointerLock();
        if (res && typeof res.catch === 'function') res.catch(() => {});
      } catch {}
    }
  }

  teardownDesktopMedia() {
    this.h264Player?.close(); this.h264Player = null;
    this.audioPlayer?.close(); this.audioPlayer = null;
    this.rtcReceiver?.close(); this.rtcReceiver = null;
    this.deskRtcActive = false;
    this.deskAudioHostOn = false;
    this.deskStats = null;
    if (this.deskVideo) {
      this.deskVideo.srcObject = null;
      this.deskVideo.hidden = true;
    }
  }

  closeDesktop(keepReconnectAttempts = false) {
    if (this.deskReconnectTimer) { clearTimeout(this.deskReconnectTimer); this.deskReconnectTimer = null; }
    if (!keepReconnectAttempts) this.deskReconnectAttempts = 0;
    if (document.pointerLockElement === this.deskCanvas) document.exitPointerLock?.();
    this.deskPointerLocked = false;
    this.releaseAllDesktopInputs();
    this.teardownDesktopMedia();
    const d = this.desk; this.desk = null;
    d?.disconnect();
    this.deskInfo = null;
    this.deskRemoteW = 0; this.deskRemoteH = 0;
    this.deskHud.textContent = '';
    this.deskCursorEl.hidden = true;
    this.deskZoom = 1; this.deskPanX = 0; this.deskPanY = 0;
    this.setDesktopGamepad(false);
    this.appEl.dataset.gamescope = 'false';
    this.deskView.dataset.gamescope = 'false';
    this.hideDeskHint();
    this.closeDeskPopovers();
    this.syncDesktopControlsUI();
  }

  reconfigureDesktopStream() {
    if (!this.desk?.connected) {
      if (this.mode === 'desktop' && this.inSession && this.currentHost) this.connectDesktop();
      return;
    }
    const wantTilesOnly = this.deskPrefs.codec === 'tiles';
    if (!wantTilesOnly) { this.deskH264Disabled = false; this.deskH264Errs = 0; }
    this.h264Player?.reset(wantTilesOnly);
    if (!wantTilesOnly) { this.deskFrameCanvas = this.deskFrameCtx = null; }
    if (this.rtcReceiver) {
      this.rtcReceiver.close();
      this.rtcReceiver = null;
      this.deskRtcActive = false;
      if (this.deskVideo) { this.deskVideo.srcObject = null; this.deskVideo.hidden = true; }
    }
    this.deskStats = null;
    this.desk.reconfigure(this.buildDesktopAttachOpts());
    this.syncDesktopControlsUI();
  }

  connectDesktop(isRetry = false) {
    if (!this.currentHost) return;
    this.closeDesktop(isRetry);
    this.deskFrameCanvas = this.deskFrameCtx = null;
    this.deskRtcDisabled = false; this.deskH264Disabled = false; this.deskH264Errs = 0; this.deskFatalErr = false;
    this.deskHud.textContent = 'connecting…';
    this.fitDesktopCanvas();
    if (this.mode === 'desktop') this.setStatus('connecting', 'desktop…');

    this.h264Player = new H264VideoPlayer({
      onFrame: (frame) => {
        if (this.deskRtcActive) return;
        if (frame.displayWidth && frame.displayHeight) {
          this.deskRemoteW = frame.displayWidth;
          this.deskRemoteH = frame.displayHeight;
        }
        if (this.mode === 'desktop') this.drawDesktopFrame();
      },
      onNeedKeyframe: () => this.desk?.requestKeyframe(),
      onStats: (st) => { this.deskStats = st; this.updateDeskHud(); },
      onError: (err) => {
        this.deskH264Errs = (this.deskH264Errs || 0) + 1;
        if (this.deskH264Errs >= 3 && !this.deskH264Disabled) {
          this.deskH264Disabled = true;
          this.reconfigureDesktopStream();
          return;
        }
        this.desk?.requestKeyframe();
      },
    });
    this.audioPlayer = new OpusAudioPlayer();
    this.audioPlayer.setMuted(this.deskAudioMuted);

    const conn = new DesktopConnection(this.currentHost, guard(() => this.desk === conn, {
      onStatus: (state, label) => { if (this.mode === 'desktop' && state === 'connecting') this.setStatus('connecting', label || 'desktop…'); },
      onConnected: (path) => { this.deskReconnectAttempts = 0; if (this.mode !== 'desktop') return; this.updatePathBadge(path); this.setStatus('connected', 'desktop'); },
      onInfo: (info) => {
        if (!info.w || !info.h) return;
        this.deskInfo = info;
        this.deskRemoteW = info.w; this.deskRemoteH = info.h;
        if (!info.backend?.includes('h264') && !info.backend?.includes('webrtc')) {
          this.h264Player?.reset(true);
          this.ensureDeskFrameCanvas(info.w, info.h);
        } else {
          this.deskFrameCanvas = this.deskFrameCtx = null;
        }
        this.updateDeskHud();
        if (this.mode === 'desktop') this.setStatus('connected', 'desktop');
        const isGs = Boolean(info.backend && info.backend.includes('gamescope'));
        this.appEl.dataset.gamescope = String(isGs);
        this.deskView.dataset.gamescope = String(isGs);
        this.fitDesktopCanvas();
        if (this.deskGamepadOpen) this.flushGamepadState(true);
        if (this.deskTouchActive && !this.deskHintShown) {
          this.deskHintShown = true;
          this.showDeskHint('Slide to move · Tap to click · 2-finger tap right-click · Pinch to zoom');
        }
      },
      onStatusMsg: (st) => {
        if (st.code === 0 && st.msg) {
          if (st.msg.startsWith('gamepad:')) {
            const mode = st.msg.slice('gamepad:'.length);
            this.gpHostState = mode === 'uinput' ? 'uinput' : mode === 'fallback' ? 'fallback' : 'idle';
            this.updateGamepadBadge();
            return;
          }
          if (st.msg === 'audio:opus' || st.msg === 'audio:webrtc') {
            this.deskAudioHostOn = true;
            this.updateDeskHud();
            return;
          }
          if (st.msg === 'audio:off') {
            this.deskAudioHostOn = false;
            this.updateDeskHud();
            return;
          }
          if (st.msg.startsWith('video:') || st.msg.startsWith('input:')) {
            this.updateDeskHud();
            return;
          }
        }
        if (st.code !== 0) {
          if (/revoked|not authorized/i.test(st.msg || '')) { this.deskFatalErr = true; setAutoConnect(false); }
          if (this.mode === 'desktop') this.setStatus('error', 'desktop err');
          this.deskHud.textContent = st.msg || 'desktop error';
        }
        else if (st.msg) this.deskHud.textContent = st.msg;
      },
      onVideo: (pkt) => { this.h264Player?.pushPacket(pkt); },
      onAudio: (pkt) => {
        this.deskAudioHostOn = true;
        this.audioPlayer?.pushPacket(pkt);
      },
      onRtcSignal: (sig) => {
        if (!this.rtcReceiver) {
          this.rtcReceiver = new WebRtcMediaReceiver({
            iceServers: getIceServers(),
            onSignalOut: (out) => this.sendDesk(encodeDesktopRtcSignal(out)),
            onStream: (stream) => {
              if (!this.deskVideo) return;
              this.deskVideo.srcObject = stream;
              this.deskVideo.muted = this.deskAudioMuted;
              this.deskRtcActive = true;
              this.deskVideo.play().catch(() => {});
              this.syncDesktopControlsUI();
              this.drawDesktopFrame();
            },
            onConnected: () => { this.syncDesktopControlsUI(); this.updateDeskHud(); },
            onFallback: () => {
              this.deskRtcDisabled = true;
              this.deskRtcActive = false;
              this.rtcReceiver = null;
              if (this.deskVideo) { this.deskVideo.srcObject = null; this.deskVideo.hidden = true; }
              this.reconfigureDesktopStream();
            },
          });
        }
        this.rtcReceiver.handleSignal(sig).catch(() => {});
      },
      onTiles: (decoded) => {
        if (!decoded?.width || !decoded?.height) return;
        this.ensureDeskFrameCanvas(decoded.width, decoded.height);
        drawTileOps(this.deskFrameCtx, decoded);
        if (this.mode === 'desktop') this.drawDesktopFrame();
      },
      onError: (err, fatal) => {
        if (fatal) this.deskFatalErr = true;
        this.deskHud.textContent = errStr(err, 'desktop error');
        if (this.mode === 'desktop') this.setStatus('error', 'desktop err');
      },
      onClosed: () => {
        this.teardownDesktopMedia();
        this.desk = null;
        if (this.mode !== 'desktop') return;
        if (this.inSession && this.currentHost && !this.deskFatalErr && this.deskReconnectAttempts < 4) {
          this.deskReconnectAttempts++;
          const delay = Math.min(5000, this.deskReconnectAttempts * 1200);
          this.deskHud.textContent = 'reconnecting…';
          this.setStatus('connecting', 'desktop…');
          this.deskReconnectTimer = setTimeout(() => {
            this.deskReconnectTimer = null;
            if (this.mode === 'desktop' && this.inSession && this.currentHost && !this.desk) this.connectDesktop(true);
          }, delay);
          return;
        }
        this.deskHud.textContent = 'disconnected';
        this.setStatus('disconnected', 'desktop closed');
      },
    }));
    this.desk = conn;
    conn.connect(this.buildDesktopAttachOpts()).catch(() => {});
  }

  sendDesk(bytes) { this.desk?.send(bytes); }

  sendDesktopCombo(keysyms, holdMs = 50) {
    if (!keysyms.length) return;
    if (keysyms.length === 1) {
      this.sendDesk(encodeDesktopKey(keysyms[0], true));
      setTimeout(() => this.sendDesk(encodeDesktopKey(keysyms[0], false)), holdMs);
      return;
    }
    const mods = keysyms.slice(0, -1), main = keysyms[keysyms.length - 1];
    for (const m of mods) this.sendDesk(encodeDesktopKey(m, true));
    setTimeout(() => {
      this.sendDesk(encodeDesktopKey(main, true));
      setTimeout(() => {
        this.sendDesk(encodeDesktopKey(main, false));
        setTimeout(() => { for (let i = mods.length - 1; i >= 0; i--) this.sendDesk(encodeDesktopKey(mods[i], false)); }, 25);
      }, holdMs);
    }, 25);
  }

  sendDesktopTapKey(ks, holdMs = 45) {
    if (!ks) return;
    const mods = this.consumeDesktopMods();
    this.sendDesktopCombo([...mods, ks], holdMs);
  }

  sendDesktopText(str) {
    for (const ch of str) {
      const ks = resolveDesktopKeysym(ch, keyToX11Keysym);
      if (ks) this.sendDesktopTapKey(ks);
    }
  }

  sendDesktopClick(nx, ny, btn = 0, holdMs = 45) {
    this.deskCursor = { nx: clampNorm(nx), ny: clampNorm(ny) };
    this.sendDesk(encodePointerBtn(this.deskCursor.nx, this.deskCursor.ny, btn, true));
    setTimeout(() => this.sendDesk(encodePointerBtn(this.deskCursor.nx, this.deskCursor.ny, btn, false)), holdMs);
    const pt = normToScreen(this.deskCursor.nx, this.deskCursor.ny, this.deskVp);
    if (this.deskTouchActive) this.showDeskRipple(pt.x, pt.y, btn === 2);
    this.updateDeskCursorVisual();
  }

  clientToCanvasLocal(clientX, clientY) {
    const r = this.deskCanvas.getBoundingClientRect();
    return { x: clientX - r.left, y: clientY - r.top };
  }

  mapDesktopPoint(clientX, clientY) {
    const loc = this.clientToCanvasLocal(clientX, clientY);
    this.deskCursor = screenToNorm(loc.x, loc.y, this.deskVp);
    return this.deskCursor;
  }

  createTouchController() {
    return new TouchGestureController({
      getMode: () => this.deskInputMode,
      getViewport: () => this.deskVp,
      isDragLocked: () => this.deskDragLock,
      onCursorMoveDelta: (dnx, dny) => {
        this.deskCursor = { nx: clampNorm(this.deskCursor.nx + dnx), ny: clampNorm(this.deskCursor.ny + dny) };
        const { sw, sh } = this.getStageSize();
        const iw = this.deskFrameCanvas?.width || 16, ih = this.deskFrameCanvas?.height || 9;
        const panned = autoPanForCursor(this.deskVp, sw, sh, iw, ih, this.deskCursor.nx, this.deskCursor.ny);
        if (panned.panX !== this.deskPanX || panned.panY !== this.deskPanY) {
          this.deskPanX = panned.panX; this.deskPanY = panned.panY;
          this.drawDesktopFrame();
        } else {
          this.updateDeskCursorVisual();
        }
        this.sendDesk(encodePointerMove(this.deskCursor.nx, this.deskCursor.ny));
      },
      onDirectMove: (lx, ly) => {
        this.deskCursor = screenToNorm(lx, ly, this.deskVp);
        this.sendDesk(encodePointerMove(this.deskCursor.nx, this.deskCursor.ny));
      },
      onMouseDown: (pt, btn) => {
        if (pt) this.deskCursor = screenToNorm(pt.x, pt.y, this.deskVp);
        this.heldMouseButtons.add(btn);
        this.sendDesk(encodePointerBtn(this.deskCursor.nx, this.deskCursor.ny, btn, true));
        this.updateDeskCursorVisual();
      },
      onMouseUp: (btn) => {
        this.heldMouseButtons.delete(btn);
        this.sendDesk(encodePointerBtn(this.deskCursor.nx, this.deskCursor.ny, btn, false));
        this.updateDeskCursorVisual();
      },
      onPrimaryTap: (pt) => {
        if (pt) this.deskCursor = screenToNorm(pt.x, pt.y, this.deskVp);
        if (this.deskDragLock) { this.setDesktopDragLock(false); return; }
        const btn = this.deskNextRight ? 2 : 0;
        if (this.deskNextRight) this.setDesktopNextRight(false);
        this.sendDesktopClick(this.deskCursor.nx, this.deskCursor.ny, btn);
      },
      onRightClick: (pt) => {
        if (pt) this.deskCursor = screenToNorm(pt.x, pt.y, this.deskVp);
        this.setDesktopNextRight(false);
        this.sendDesktopClick(this.deskCursor.nx, this.deskCursor.ny, 2);
      },
      onScroll: (sx, sy) => {
        this.sendDesk(encodePointerScroll(sx, sy));
      },
      onPan: (dx, dy) => this.panDesktopBy(dx, dy),
      onPinchZoom: (targetZoom, mx, my, dmx, dmy) => {
        this.deskPanX += dmx; this.deskPanY += dmy;
        this.setDesktopZoom(targetZoom, mx, my);
      },
    });
  }

  async pasteToDesktop() {
    try {
      const safe = sanitizePasteText(await navigator.clipboard.readText());
      if (safe) this.sendDesktopText(safe);
    } catch {}
  }

  handleDesktopAction(act) {
    if (act === 'toggle-mode') {
      this.setDesktopInputMode(this.deskInputMode === 'trackpad' ? 'touch' : 'trackpad', true);
    } else if (act === 'rclick') {
      if (this.deskInputMode === 'trackpad') this.sendDesktopClick(this.deskCursor.nx, this.deskCursor.ny, 2);
      else this.setDesktopNextRight(!this.deskNextRight);
    } else if (act === 'rclick-now') {
      this.closeDeskPopovers();
      this.sendDesktopClick(this.deskCursor.nx, this.deskCursor.ny, 2);
    } else if (act === 'mclick-now') {
      this.closeDeskPopovers();
      this.sendDesktopClick(this.deskCursor.nx, this.deskCursor.ny, 1);
    } else if (act === 'drag-lock') {
      this.closeDeskPopovers();
      this.setDesktopDragLock(!this.deskDragLock);
    } else if (act === 'kbd') {
      if (document.activeElement === this.mobileInput) this.mobileInput.blur();
      else this.mobileInput.focus({ preventScroll: true });
    } else if (act === 'kbd-open') {
      this.closeDeskPopovers();
      this.mobileInput.focus({ preventScroll: true });
    } else if (act === 'paste') {
      this.closeDeskPopovers();
      this.pasteToDesktop();
    } else if (act === 'zoom-in') {
      this.setDesktopZoom(this.deskZoom * ZOOM_STEP);
    } else if (act === 'zoom-out') {
      this.setDesktopZoom(this.deskZoom / ZOOM_STEP);
    } else if (act === 'zoom-reset') {
      this.setDesktopZoom(MIN_ZOOM);
    } else if (act === 'audio') {
      this.toggleDesktopAudio();
    } else if (act === 'pointer-lock') {
      this.closeDeskPopovers();
      this.togglePointerLock();
    } else if (act === 'gamepad') {
      this.closeDeskPopovers();
      this.setDesktopGamepad(!this.deskGamepadOpen);
    } else if (act === 'gamepad-close') {
      this.setDesktopGamepad(false);
    } else if (act === 'refresh') {
      this.closeDeskPopovers();
      this.sendDesk(encodeKeyframeRequest());
    } else if (act === 'fullscreen') {
      this.toggleDesktopFullscreen();
    } else if (act === 'zen') {
      this.setDesktopZen(true);
    }
  }

  bindViewportResize() {
    const syncSize = () => {
      if (window.visualViewport) this.appEl.style.blockSize = Math.floor(window.visualViewport.height) + 'px';
      if (!this.inSession) return;
      if (this.mode === 'desktop') { this.syncDeskBarHeight(); this.fitDesktopCanvas(); return; }
      if (!this.vt) return;
      const d = this.vt.fitToContainer(this.stage);
      if (d.changed && this.canSendTermInput()) this.term.sendFrame(encodeResize(d.cols, d.rows, d.pixelWidth, d.pixelHeight));
    };
    window.addEventListener('resize', syncSize);
    window.visualViewport?.addEventListener('resize', syncSize);
    document.addEventListener('fullscreenchange', () => {
      this.syncDesktopControlsUI();
      if (this.mode === 'desktop') requestAnimationFrame(() => this.fitDesktopCanvas());
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') this.releaseAllDesktopInputs();
      else if (document.visibilityState === 'visible' && this.mode === 'desktop' && this.desk) {
        this.desk.requestKeyframe();
        this.fitDesktopCanvas();
      }
    });
    window.addEventListener('blur', () => { if (this.mode === 'desktop') this.releaseAllDesktopInputs(); });
  }

  bindPopovers() {
    const pairs = [[this.btnDeskKeys, this.deskKeysPop], [this.btnDeskMore, this.deskMorePop]];
    for (const [btn, pop] of pairs) {
      if (NATIVE_POPOVER) {
        pop.addEventListener('toggle', (ev) => {
          const open = ev.newState === 'open';
          btn.setAttribute('aria-expanded', String(open));
          if (open) this.syncDeskBarHeight();
        });
      } else {
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const wasOpen = pop.classList.contains(':popover-open');
          this.closeDeskPopovers();
          if (!wasOpen) {
            this.syncDeskBarHeight();
            pop.classList.add(':popover-open');
            btn.setAttribute('aria-expanded', 'true');
          }
        });
      }
    }
    if (!NATIVE_POPOVER) {
      document.addEventListener('click', (ev) => {
        if (!ev.target.closest('.desk-popover, #btn-desk-keys, #btn-desk-more')) this.closeDeskPopovers();
      });
      document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') this.closeDeskPopovers(); });
    }
  }

  bindEvents() {
    for (const [id, fn] of [
      ['btn-mode-term', () => this.setMode('term')], ['btn-mode-desk', () => this.setMode('desktop')],
      ['btn-reconnect', () => this.reconnectUser()], ['btn-disconnect', () => this.showLanding({ manual: true })],
      ['btn-takeover', () => this.requestTakeover()], ['btn-banner-takeover', () => this.requestTakeover()],
      ['btn-overlay-pair', () => this.showLanding({ manual: true })],
      ['btn-zoom-reset', () => this.setDesktopZoom(MIN_ZOOM)],
      ['btn-drag-chip', () => this.setDesktopDragLock(false)],
      ['btn-rclick-chip', () => this.setDesktopNextRight(false)],
      ['btn-desk-restore', () => this.setDesktopZen(false)],
      ['btn-turn-save', () => { setTurnConfig({ url: this.turnUrlInput.value, username: this.turnUserInput.value, credential: this.turnPassInput.value }); this.turnStatus.textContent = 'Saved for future connections.'; }],
    ]) $(id).addEventListener('click', fn);

    this.pairInlineForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const input = this.pairInput.value.trim();
      if (!input) { this.setPairError('Paste a pairing code or link.'); return; }
      this.pairAndConnect(input, this.pairName.value.trim(), this.pairDeviceName?.value?.trim() || '');
    });

    const on = (el, map, opts) => { for (const [k, fn] of Object.entries(map)) el.addEventListener(k, fn, opts); };

    // Terminal canvas input
    on(this.canvas, {
      pointerdown: (ev) => { if (ev.pointerType === 'touch') { this.touchY = ev.clientY; this.mobileInput.focus({ preventScroll: true }); } else this.canvas.focus({ preventScroll: true }); },
      pointermove: (ev) => { if (ev.pointerType === 'touch' && this.touchY !== null && Math.abs(ev.clientY - this.touchY) >= 20) { this.vt?.scroll(ev.clientY > this.touchY ? 3 : -3); this.touchY = ev.clientY; } },
      pointerup: () => { this.touchY = null; },
    });
    this.canvas.addEventListener('wheel', (ev) => { ev.preventDefault(); this.vt?.scroll(ev.deltaY < 0 ? 3 : -3); }, { passive: false });

    // Virtual Gamepad overlay (multitouch uinput buttons, D-pad slide, dual analog sticks & triggers)
    const gpActiveEls = new Map();
    const gpDpadPointers = new Map();
    const gpStickEls = new Map();
    const syncDpadVisual = (grid, mask) => {
      for (const el of grid.querySelectorAll('[data-gp-bit]')) {
        const bit = GP_BITS[el.dataset.gpBit] || 0;
        el.dataset.active = String((mask & bit) !== 0);
      }
    };
    const updateStickFromEvent = (ev, stickEl) => {
      const side = stickEl.dataset.gpStick;
      const rect = stickEl.getBoundingClientRect();
      const radius = Math.max(16, Math.min(rect.width, rect.height) * 0.36);
      const res = computeStickAxes(ev.clientX - (rect.left + rect.width / 2), ev.clientY - (rect.top + rect.height / 2), radius);
      this.setStickKnobVisual(side, res.knobX, res.knobY);
      this.gpCtrl.setStickPointer(ev.pointerId, side, res.ix, res.iy);
      this.flushGamepadState(false);
    };
    this.gamepadPanel.addEventListener('pointerdown', (ev) => {
      const stickEl = ev.target.closest('[data-gp-stick]');
      if (stickEl) {
        ev.preventDefault();
        try { stickEl.setPointerCapture(ev.pointerId); } catch {}
        gpStickEls.set(ev.pointerId, stickEl);
        updateStickFromEvent(ev, stickEl);
        return;
      }
      const dpadGrid = ev.target.closest('[data-gp-dpad]');
      const btn = ev.target.closest('[data-gp-bit], [data-gp-trigger], [data-gp-action]');
      if (!btn) return;
      ev.preventDefault();
      try { btn.setPointerCapture(ev.pointerId); } catch {}
      if (btn.dataset.gpAction === 'qam') {
        btn.dataset.active = 'true';
        gpActiveEls.set(ev.pointerId, btn);
        this.triggerSteamQam();
        return;
      }
      if (btn.dataset.gpTrigger) {
        btn.dataset.active = 'true';
        gpActiveEls.set(ev.pointerId, btn);
        this.gpCtrl.setPointerTrigger(ev.pointerId, btn.dataset.gpTrigger);
        this.flushGamepadState(true);
        return;
      }
      const bit = GP_BITS[btn.dataset.gpBit] || 0;
      if (!bit) return;
      if (dpadGrid) {
        gpDpadPointers.set(ev.pointerId, dpadGrid);
        this.gpCtrl.setPointerBits(ev.pointerId, bit);
        syncDpadVisual(dpadGrid, bit);
        this.flushGamepadState(true);
      } else {
        btn.dataset.active = 'true';
        gpActiveEls.set(ev.pointerId, btn);
        this.gpCtrl.setPointerBits(ev.pointerId, bit);
        this.flushGamepadState(true);
      }
    });
    this.gamepadPanel.addEventListener('pointermove', (ev) => {
      const stickEl = gpStickEls.get(ev.pointerId);
      if (stickEl) {
        ev.preventDefault();
        updateStickFromEvent(ev, stickEl);
        return;
      }
      const dpadGrid = gpDpadPointers.get(ev.pointerId);
      if (dpadGrid) {
        ev.preventDefault();
        const rect = dpadGrid.getBoundingClientRect();
        const radius = Math.max(24, Math.min(rect.width, rect.height) * 0.5);
        const mask = computeDpadMask(ev.clientX - (rect.left + rect.width / 2), ev.clientY - (rect.top + rect.height / 2), radius);
        this.gpCtrl.setPointerBits(ev.pointerId, mask);
        syncDpadVisual(dpadGrid, mask);
        this.flushGamepadState(false);
      }
    });
    this.gamepadPanel.addEventListener('click', (ev) => {
      const act = ev.target.closest('[data-dact]')?.dataset.dact;
      if (act) this.handleDesktopAction(act);
    });
    const endGp = (ev) => {
      const el = gpActiveEls.get(ev.pointerId);
      if (el) { el.dataset.active = 'false'; gpActiveEls.delete(ev.pointerId); }
      const dpadGrid = gpDpadPointers.get(ev.pointerId);
      if (dpadGrid) { gpDpadPointers.delete(ev.pointerId); syncDpadVisual(dpadGrid, 0); }
      gpStickEls.delete(ev.pointerId);
      const { changed, releasedStick } = this.gpCtrl.releasePointer(ev.pointerId);
      if (releasedStick) this.setStickKnobVisual(releasedStick, 0, 0);
      if (changed) this.flushGamepadState(true);
    };
    this.gamepadPanel.addEventListener('pointerup', endGp);
    this.gamepadPanel.addEventListener('pointercancel', endGp);
    window.addEventListener('gamepadconnected', () => {
      if (this.mode === 'desktop' && this.deskGamepadOpen) this.flushGamepadState(true);
    });
    window.addEventListener('gamepaddisconnected', () => {
      if (this.mode === 'desktop' && this.deskGamepadOpen) this.flushGamepadState(true);
    });

    // Desktop canvas: unified touch gesture controller + direct 1:1 mouse/stylus + tracked physical keyboard
    const mouseBtn = (b) => (b === 2 ? 2 : b === 1 ? 1 : 0);
    on(this.deskCanvas, {
      contextmenu: (ev) => ev.preventDefault(),
      pointerdown: (ev) => {
        if (!this.desk) return;
        this.hideDeskHint();
        if (ev.pointerType === 'touch') {
          ev.preventDefault();
          this.setDeskTouchActive(true);
          try { this.deskCanvas.setPointerCapture(ev.pointerId); } catch {}
          const loc = this.clientToCanvasLocal(ev.clientX, ev.clientY);
          this.touchCtrl.pointerDown(ev.pointerId, loc.x, loc.y, performance.now());
          return;
        }
        this.deskUsingMouse = true;
        this.deskCursorEl.hidden = true;
        this.deskCanvas.focus({ preventScroll: true });
        try { this.deskCanvas.setPointerCapture(ev.pointerId); } catch {}
        const pt = this.mapDesktopPoint(ev.clientX, ev.clientY);
        const btn = mouseBtn(ev.button);
        this.heldMouseButtons.add(btn);
        this.sendDesk(encodePointerBtn(pt.nx, pt.ny, btn, true));
      },
      pointermove: (ev) => {
        if (!this.desk) return;
        if (ev.pointerType === 'touch') {
          ev.preventDefault();
          const loc = this.clientToCanvasLocal(ev.clientX, ev.clientY);
          this.touchCtrl.pointerMove(ev.pointerId, loc.x, loc.y, performance.now());
          return;
        }
        this.deskUsingMouse = true;
        if (!this.deskCursorEl.hidden) this.deskCursorEl.hidden = true;
        if (this.deskPointerLocked) {
          if (ev.movementX || ev.movementY) this.sendDesk(encodePointerRel(ev.movementX, ev.movementY));
          return;
        }
        const pt = this.mapDesktopPoint(ev.clientX, ev.clientY);
        this.sendDesk(encodePointerMove(pt.nx, pt.ny));
      },
      pointerup: (ev) => {
        if (!this.desk) return;
        if (ev.pointerType === 'touch') {
          ev.preventDefault();
          const loc = this.clientToCanvasLocal(ev.clientX, ev.clientY);
          this.touchCtrl.pointerUp(ev.pointerId, loc.x, loc.y, performance.now(), false);
          return;
        }
        const pt = this.mapDesktopPoint(ev.clientX, ev.clientY);
        const btn = mouseBtn(ev.button);
        this.heldMouseButtons.delete(btn);
        this.sendDesk(encodePointerBtn(pt.nx, pt.ny, btn, false));
      },
      pointercancel: (ev) => {
        if (ev.pointerType === 'touch') {
          const loc = this.clientToCanvasLocal(ev.clientX, ev.clientY);
          this.touchCtrl.pointerUp(ev.pointerId, loc.x, loc.y, performance.now(), true);
          return;
        }
        for (const btn of Array.from(this.heldMouseButtons)) {
          this.heldMouseButtons.delete(btn);
          this.sendDesk(encodePointerBtn(this.deskCursor.nx, this.deskCursor.ny, btn, false));
        }
      },
      keydown: (ev) => {
        if (!this.desk || ev.isComposing || ev.keyCode === 229) return;
        if (ev.ctrlKey && ev.altKey && (ev.key === 'l' || ev.key === 'L')) {
          ev.preventDefault();
          this.togglePointerLock();
          return;
        }
        const ks = resolveDesktopKeysym(ev.key, keyToX11Keysym);
        if (!ks) return;
        ev.preventDefault();
        const stickyMods = this.consumeDesktopMods();
        if (stickyMods.length) {
          this.sendDesktopCombo([...stickyMods, ks]);
          return;
        }
        if (ev.code) this.heldDeskKeys.set(ev.code, ks);
        this.sendDesk(encodeDesktopKey(ks, true));
      },
      keyup: (ev) => {
        if (!this.desk) return;
        const tracked = ev.code ? this.heldDeskKeys.get(ev.code) : 0;
        if (ev.code) this.heldDeskKeys.delete(ev.code);
        const ks = tracked || resolveDesktopKeysym(ev.key, keyToX11Keysym);
        if (ks) { ev.preventDefault(); this.sendDesk(encodeDesktopKey(ks, false)); }
      },
    });
    this.deskCanvas.addEventListener('wheel', (ev) => {
      if (!this.desk) return;
      ev.preventDefault();
      const { sx, sy } = this.wheelAcc.push(ev.deltaX, ev.deltaY, ev.deltaMode, performance.now());
      if (sx || sy) this.sendDesk(encodePointerScroll(sx, sy));
    }, { passive: false });

    // Terminal + soft keyboard input
    const onKeyDown = (ev) => {
      if (!this.inSession) return;
      if (this.mode === 'desktop') {
        const ks = resolveDesktopKeysym(ev.key, keyToX11Keysym);
        if (ks) {
          if (ev.key === 'Backspace') this.lastBackspaceKeydownAt = performance.now();
          ev.preventDefault();
          this.sendDesktopTapKey(ks);
        }
        return;
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.key.toLowerCase() === 'v') return;
      const seq = this.encodeKeyEvent(ev);
      if (seq !== null) { ev.preventDefault(); this.sendBytes(textEnc.encode(seq)); }
    };
    this.canvas.addEventListener('keydown', onKeyDown);

    on(this.mobileInput, {
      focus: () => {
        if (this.mode === 'desktop') {
          this.deskKbdStrip.hidden = false;
          this.btnDeskKbd.setAttribute('aria-pressed', 'true');
          requestAnimationFrame(() => this.fitDesktopCanvas());
        }
      },
      blur: () => {
        this.deskKbdStrip.hidden = true;
        this.btnDeskKbd.setAttribute('aria-pressed', 'false');
        if (this.mode === 'desktop') requestAnimationFrame(() => this.fitDesktopCanvas());
      },
      keydown: (ev) => {
        if (!ev.isComposing && ev.keyCode !== 229 && (/^(Enter|Backspace|Tab|Escape|Arrow)/.test(ev.key))) onKeyDown(ev);
      },
      beforeinput: (ev) => {
        if (this.mode === 'desktop' && ev.inputType === 'deleteContentBackward' && !this.mobileInput.value) {
          if (performance.now() - this.lastBackspaceKeydownAt > 60) this.sendDesktopTapKey(0xff08);
        }
      },
      input: () => {
        const v = this.mobileInput.value;
        if (!v) return;
        this.mode === 'desktop' ? this.sendDesktopText(v) : this.sendText(v);
        this.mobileInput.value = '';
      },
    });

    document.addEventListener('paste', (ev) => {
      if (!this.inSession) return;
      const safe = sanitizePasteText(ev.clipboardData?.getData('text/plain'));
      if (!safe) return;
      ev.preventDefault();
      if (this.mode === 'desktop') this.sendDesktopText(safe); else this.sendBytes(textEnc.encode(safe));
    });

    // Terminal extra-keys bar
    const keepTermFocus = (ev) => {
      const b = ev.target.closest('.key-btn');
      if (!b || b.dataset.action === 'kbd') return;
      if (document.activeElement === this.mobileInput) ev.preventDefault();
    };
    this.extraKeysEl.addEventListener('pointerdown', keepTermFocus);
    this.extraKeysEl.addEventListener('mousedown', keepTermFocus);
    this.extraKeysEl.addEventListener('click', async (ev) => {
      const b = ev.target.closest('.key-btn'); if (!b) return;
      const keepFocus = document.activeElement === this.mobileInput;
      if (b.dataset.mod) this.setSticky(b.dataset.mod, b.dataset.mod === 'ctrl' ? !this.stickyCtrl : !this.stickyAlt);
      else if (b.dataset.seq) this.sendBytes(textEnc.encode(b.dataset.seq));
      else if (b.dataset.action === 'paste') { try { const s = sanitizePasteText(await navigator.clipboard.readText()); if (s) this.sendBytes(textEnc.encode(s)); } catch {} }
      else if (b.dataset.action === 'kbd') { document.activeElement === this.mobileInput ? this.mobileInput.blur() : this.mobileInput.focus({ preventScroll: true }); return; }
      if (keepFocus) this.mobileInput.focus({ preventScroll: true });
    });

    // Desktop quick-key strip (keep OS keyboard open on tap!)
    const keepKbdFocus = (ev) => {
      if (ev.target.closest('.kbd-chip') && document.activeElement === this.mobileInput) ev.preventDefault();
    };
    this.deskKbdStrip.addEventListener('pointerdown', keepKbdFocus);
    this.deskKbdStrip.addEventListener('mousedown', keepKbdFocus);
    this.deskKbdStrip.addEventListener('click', (ev) => {
      const b = ev.target.closest('.kbd-chip'); if (!b) return;
      if (b.dataset.dmod) this.setDesktopMod(b.dataset.dmod, !this.deskMods[b.dataset.dmod]);
      else if (b.dataset.dkey) this.sendDesktopTapKey(resolveDesktopKeysym(b.dataset.dkey, keyToX11Keysym));
      else if (b.dataset.dact) this.handleDesktopAction(b.dataset.dact);
    });

    // Desktop bottom bar + popovers
    this.bindPopovers();
    for (const container of [this.deskKeysEl, this.deskKeysPop, this.deskMorePop]) {
      container.addEventListener('click', (ev) => {
        const b = ev.target.closest('[data-dact], [data-dmod], [data-dcombo]');
        if (!b) return;
        if (b.dataset.dmod) {
          this.setDesktopMod(b.dataset.dmod, !this.deskMods[b.dataset.dmod]);
        } else if (b.dataset.dcombo) {
          const seq = DESKTOP_SHORTCUTS[b.dataset.dcombo];
          if (seq) this.sendDesktopCombo(seq);
          this.closeDeskPopovers();
          if (!this.deskTouchActive) this.deskCanvas.focus({ preventScroll: true });
        } else if (b.dataset.dact) {
          this.handleDesktopAction(b.dataset.dact);
        }
      });
    }

    this.btnLockChip?.addEventListener('click', () => document.exitPointerLock?.());
    this.loadDeskPrefs();
    probeWebCodecsH264().then((ok) => { this.deskH264Supported = ok; }).catch(() => {});
    for (const [el, key] of [
      [this.selDeskRes, 'res'], [this.selDeskFps, 'fps'],
      [this.selDeskKbps, 'kbps'], [this.selDeskCodec, 'codec'],
    ]) {
      el?.addEventListener('change', () => {
        this.deskPrefs[key] = el.value;
        this.saveDeskPrefs();
        this.reconfigureDesktopStream();
      });
    }
    document.addEventListener('pointerlockchange', () => {
      this.deskPointerLocked = document.pointerLockElement === this.deskCanvas;
      this.syncDesktopControlsUI();
      if (this.deskPointerLocked) this.showDeskHint('Mouse locked for 3D/FPS · Press Esc to release', 2200);
    });
    this.deskVideo?.addEventListener('resize', () => { if (this.mode === 'desktop') this.drawDesktopFrame(); });

    for (const ev of ['beforeunload', 'pagehide']) window.addEventListener(ev, () => this.shutdown());
    setInterval(() => { if (this.vt && this.mode === 'term' && this.inSession) { this.vt.cursorBlinkOn = !this.vt.cursorBlinkOn; this.vt.render(); } }, 550);
  }

  installTestHook() {
    window.zukoTest = {
      pairAndConnect: (input, name = '', deviceLabel = '') => this.pairAndConnect(input, name, deviceLabel),
      connectSaved: (name) => { const h = name ? getHostByName(name) : listSavedHosts()[0]; if (!h) throw new Error('no saved host'); return this.openHost(h); },
      listHosts: () => listSavedHosts(),
      getDevicePubHex: () => getDevicePubHex(),
      disconnect: () => this.showLanding({ manual: true }),
      sendTermText: (text) => { if (!this.canSendTermInput()) throw new Error('terminal not attached as owner yet'); this.sendBytes(textEnc.encode(String(text))); },
      openDesktop: () => this.setMode('desktop'),
      closeDesktop: () => this.setMode('term'),
      sendDesktopKey: (ks, pressed = true) => this.sendDesk(encodeDesktopKey(ks, pressed)),
      requestKeyframe: () => this.desk?.requestKeyframe(),
      setDesktopInputMode: (m) => this.setDesktopInputMode(m, false),
      setDesktopZoom: (z) => this.setDesktopZoom(z),
      setDesktopZen: (on) => this.setDesktopZen(on),
      toggleGamepad: (on) => this.setDesktopGamepad(on === undefined ? !this.deskGamepadOpen : Boolean(on)),
      getDesktopControlState: () => ({
        inputMode: this.deskInputMode, touchActive: this.deskTouchActive, zoom: this.deskZoom,
        panX: this.deskPanX, panY: this.deskPanY, dragLock: this.deskDragLock,
        nextRight: this.deskNextRight, gamepadOpen: this.deskGamepadOpen, zen: this.deskZen,
        cursorVisible: !this.deskCursorEl.hidden, mods: { ...this.deskMods },
      }),
      getState: () => ({
        host: this.currentHost?.name || null, mode: this.mode, landing: !this.inSession,
        status: this.statusPill.textContent, statusState: this.statusPill.dataset.state,
        path: this.pathBadge.textContent, attached: this.attached, isOwner: this.isOwner,
        termConnected: Boolean(this.term?.connected), deskConnected: Boolean(this.desk?.connected),
        deskFrameW: this.deskFrameCanvas?.width || this.h264Player?.lastFrame?.displayWidth || this.deskVideo?.videoWidth || this.deskRemoteW || 0,
        deskFrameH: this.deskFrameCanvas?.height || this.h264Player?.lastFrame?.displayHeight || this.deskVideo?.videoHeight || this.deskRemoteH || 0,
        desktopHud: this.deskHud.textContent,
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