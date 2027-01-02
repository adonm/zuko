// Pure desktop viewport (zoom/pan), coordinate transform, pointer acceleration,
// wheel normalization, keyboard helpers, and touch gesture recognizer.

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 4;
export const ZOOM_SNAP = 1.04;
export const ZOOM_STEP = 1.35;

export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
export const clampNorm = (v) => Math.max(0, Math.min(65535, Math.round(v)));

export const MODIFIER_KEYSYMS = {
  ctrl: 0xffe3,
  alt: 0xffe9,
  shift: 0xffe1,
  super: 0xffeb,
};

export const DESKTOP_SHORTCUTS = {
  esc: [0xff1b],
  tab: [0xff09],
  super: [0xffeb],
  'alt-tab': [0xffe9, 0xff09],
  'ctrl-c': [0xffe3, 0x63],
  'ctrl-v': [0xffe3, 0x76],
  'ctrl-z': [0xffe3, 0x7a],
  'ctrl-alt-t': [0xffe3, 0xffe9, 0x74],
  'ctrl-alt-del': [0xffe3, 0xffe9, 0xffff],
  print: [0xff61],
  steam: [0xffe3, 0x31],
  qam: [0xffe3, 0x32],
};

const EXTRA_KEYSYMS = {
  PrintScreen: 0xff61,
  CapsLock: 0xffe5,
  OS: 0xffeb,
  Super: 0xffeb,
  Spacebar: 0x0020,
  ' ': 0x0020,
};

export function resolveDesktopKeysym(key, baseFn) {
  if (!key) return 0;
  if (key in EXTRA_KEYSYMS) return EXTRA_KEYSYMS[key];
  return baseFn ? baseFn(key) : 0;
}

// ---- Viewport & zoom/pan geometry ----

export function computeDesktopViewport(stageW, stageH, frameW, frameH, zoom = 1, panX = 0, panY = 0) {
  const sw = Math.max(120, Math.floor(stageW || 0));
  const sh = Math.max(80, Math.floor(stageH || 0));
  const iw = Math.max(1, frameW || 16);
  const ih = Math.max(1, frameH || 9);
  const baseScale = Math.min(sw / iw, sh / ih);
  const rawZ = clamp(Number.isFinite(zoom) ? zoom : 1, MIN_ZOOM, MAX_ZOOM);
  const z = rawZ < ZOOM_SNAP ? 1 : rawZ;
  const dw = Math.max(1, iw * baseScale * z);
  const dh = Math.max(1, ih * baseScale * z);
  const maxPanX = Math.max(0, (dw - sw) / 2);
  const maxPanY = Math.max(0, (dh - sh) / 2);
  const px = z <= 1 ? 0 : clamp(Number.isFinite(panX) ? panX : 0, -maxPanX, maxPanX);
  const py = z <= 1 ? 0 : clamp(Number.isFinite(panY) ? panY : 0, -maxPanY, maxPanY);
  const x = (sw - dw) / 2 + px;
  const y = (sh - dh) / 2 + py;
  return { x, y, w: dw, h: dh, zoom: z, panX: px, panY: py, maxPanX, maxPanY, stageW: sw, stageH: sh };
}

export function screenToNorm(localX, localY, vp) {
  return {
    nx: clampNorm(((localX - vp.x) / Math.max(1, vp.w)) * 65535),
    ny: clampNorm(((localY - vp.y) / Math.max(1, vp.h)) * 65535),
  };
}

export function normToScreen(nx, ny, vp) {
  return {
    x: vp.x + (nx / 65535) * vp.w,
    y: vp.y + (ny / 65535) * vp.h,
  };
}

export function zoomAroundPoint(vp, stageW, stageH, frameW, frameH, targetZoom, anchorX, anchorY) {
  const rawZ = clamp(targetZoom, MIN_ZOOM, MAX_ZOOM);
  if (rawZ < ZOOM_SNAP) return computeDesktopViewport(stageW, stageH, frameW, frameH, 1, 0, 0);
  const fx = clamp((anchorX - vp.x) / Math.max(1, vp.w), 0, 1);
  const fy = clamp((anchorY - vp.y) / Math.max(1, vp.h), 0, 1);
  const zero = computeDesktopViewport(stageW, stageH, frameW, frameH, rawZ, 0, 0);
  const desiredPanX = anchorX - (zero.x + fx * zero.w);
  const desiredPanY = anchorY - (zero.y + fy * zero.h);
  return computeDesktopViewport(stageW, stageH, frameW, frameH, rawZ, desiredPanX, desiredPanY);
}

export function autoPanForCursor(vp, stageW, stageH, frameW, frameH, nx, ny, margin = 36) {
  if (vp.zoom <= 1.02) return vp;
  const pt = normToScreen(nx, ny, vp);
  const mx = Math.min(margin, stageW * 0.25);
  const my = Math.min(margin, stageH * 0.25);
  let panX = vp.panX;
  let panY = vp.panY;
  if (pt.x < mx) panX += mx - pt.x;
  else if (pt.x > stageW - mx) panX -= pt.x - (stageW - mx);
  if (pt.y < my) panY += my - pt.y;
  else if (pt.y > stageH - my) panY -= pt.y - (stageH - my);
  if (panX === vp.panX && panY === vp.panY) return vp;
  return computeDesktopViewport(stageW, stageH, frameW, frameH, vp.zoom, panX, panY);
}

// ---- Trackpad acceleration & wheel smoothing ----

export function accelerateTrackpadDelta(dx, dy, dtMs, vp) {
  const dt = clamp(dtMs || 16, 4, 80);
  const speed = Math.hypot(dx, dy) / dt; // CSS px per ms
  const t = clamp((speed - 0.16) / 1.5, 0, 1);
  const gain = 0.85 + t * t * 1.45; // 0.85x slow precision -> 2.3x brisk swipe
  return {
    dnx: ((dx * gain) / Math.max(120, vp.w)) * 65535,
    dny: ((dy * gain) / Math.max(80, vp.h)) * 65535,
  };
}

export class WheelAccumulator {
  constructor(pxPerStep = 40) {
    this.pxPerStep = pxPerStep;
    this.accX = 0;
    this.accY = 0;
    this.lastTime = 0;
  }

  reset() { this.accX = 0; this.accY = 0; this.lastTime = 0; }

  push(deltaX, deltaY, deltaMode = 0, now = performance.now()) {
    if (this.lastTime && now - this.lastTime > 250) { this.accX = 0; this.accY = 0; }
    this.lastTime = now;
    const scale = deltaMode === 1 ? this.pxPerStep : deltaMode === 2 ? this.pxPerStep * 4 : 1;
    const x = deltaX * scale;
    const y = deltaY * scale;
    if (x && Math.sign(x) !== Math.sign(this.accX)) this.accX = 0;
    if (y && Math.sign(y) !== Math.sign(this.accY)) this.accY = 0;
    this.accX += x;
    this.accY += y;
    const sx = clamp(Math.trunc(this.accX / this.pxPerStep), -5, 5);
    const sy = clamp(Math.trunc(this.accY / this.pxPerStep), -5, 5);
    if (sx) this.accX -= sx * this.pxPerStep;
    if (sy) this.accY -= sy * this.pxPerStep;
    return { sx, sy };
  }
}

// ---- Unified touch gesture recognizer (Trackpad + Direct Touch + Pinch/Pan/Scroll) ----

export class TouchGestureController {
  constructor(hooks) {
    this.hooks = hooks;
    this.pointers = new Map();
    this.gesture = null;
    this.lastTap = null;
    this.dragHolding = false;
  }

  _clearLong() {
    if (this.gesture?.longTimer) {
      clearTimeout(this.gesture.longTimer);
      this.gesture.longTimer = null;
    }
  }

  reset() {
    this._clearLong();
    if (this.dragHolding) {
      this.dragHolding = false;
      this.hooks.onMouseUp?.(0);
    }
    this.pointers.clear();
    this.gesture = null;
  }

  _twoMetrics() {
    const [a, b] = Array.from(this.pointers.values());
    return {
      dist: Math.max(12, Math.hypot(b.x - a.x, b.y - a.y)),
      mx: (a.x + b.x) / 2,
      my: (a.y + b.y) / 2,
    };
  }

  pointerDown(id, x, y, now = performance.now()) {
    this._clearLong();
    this.pointers.set(id, { x, y, sx: x, sy: y });
    if (this.pointers.size === 1) {
      const isSecondTap = Boolean(
        this.lastTap &&
        now - this.lastTap.time < 300 &&
        Math.hypot(x - this.lastTap.x, y - this.lastTap.y) < 32
      );
      this.gesture = {
        kind: 'pending',
        startTime: now,
        lastMoveTime: now,
        maxCount: 1,
        moved: false,
        isSecondTap,
        scrollAccX: 0,
        scrollAccY: 0,
        pinchStartDist: 0,
        pinchStartZoom: 1,
        pinchMidX: x,
        pinchMidY: y,
        longTimer: null,
      };
      if (this.hooks.getMode() === 'touch' && !this.hooks.isDragLocked?.()) {
        this.gesture.longTimer = setTimeout(() => {
          if (this.pointers.size !== 1 || !this.gesture || this.gesture.moved) return;
          this.gesture.kind = 'long-press';
          this.gesture.moved = true;
          this.lastTap = null;
          this.hooks.onRightClick?.({ x, y });
        }, 420);
      }
    } else if (this.pointers.size === 2) {
      if (this.dragHolding) {
        this.dragHolding = false;
        this.hooks.onMouseUp?.(0);
      }
      const m = this._twoMetrics();
      const vp = this.hooks.getViewport();
      if (!this.gesture) {
        this.gesture = { startTime: now, lastMoveTime: now, moved: false, isSecondTap: false };
      }
      Object.assign(this.gesture, {
        kind: 'two-pending',
        maxCount: Math.max(this.gesture.maxCount || 2, 2),
        pinchStartDist: m.dist,
        pinchStartZoom: vp.zoom,
        pinchMidX: m.mx,
        pinchMidY: m.my,
        scrollAccX: 0,
        scrollAccY: 0,
      });
    } else if (this.gesture) {
      this.gesture.maxCount = Math.max(this.gesture.maxCount, this.pointers.size);
    }
  }

  pointerMove(id, x, y, now = performance.now()) {
    const p = this.pointers.get(id);
    if (!p || !this.gesture) return;
    const dx = x - p.x;
    const dy = y - p.y;
    p.x = x;
    p.y = y;
    const dt = now - this.gesture.lastMoveTime;
    this.gesture.lastMoveTime = now;

    if (this.pointers.size === 2) {
      const m = this._twoMetrics();
      const dmx = m.mx - this.gesture.pinchMidX;
      const dmy = m.my - this.gesture.pinchMidY;
      this.gesture.pinchMidX = m.mx;
      this.gesture.pinchMidY = m.my;

      if (this.gesture.kind === 'two-pending') {
        const distDelta = Math.abs(m.dist - this.gesture.pinchStartDist);
        const ratioDelta = Math.abs(m.dist / this.gesture.pinchStartDist - 1);
        const travel = Array.from(this.pointers.values()).reduce(
          (acc, pt) => Math.max(acc, Math.hypot(pt.x - pt.sx, pt.y - pt.sy)),
          0
        );
        if (distDelta > 14 || (ratioDelta > 0.08 && distDelta > 8)) {
          this.gesture.kind = 'pinch';
          this.gesture.moved = true;
        } else if (travel > 10) {
          this.gesture.kind = this.hooks.getViewport().zoom > 1.03 ? 'pan' : 'scroll';
          this.gesture.moved = true;
        } else {
          return;
        }
      }

      if (this.gesture.kind === 'pinch') {
        const targetZoom = this.gesture.pinchStartZoom * (m.dist / this.gesture.pinchStartDist);
        this.hooks.onPinchZoom?.(targetZoom, m.mx, m.my, dmx, dmy);
      } else if (this.gesture.kind === 'pan') {
        this.hooks.onPan?.(dmx, dmy);
      } else if (this.gesture.kind === 'scroll') {
        this.gesture.scrollAccX += dmx;
        this.gesture.scrollAccY += dmy;
        let sx = 0;
        let sy = 0;
        if (Math.abs(this.gesture.scrollAccX) >= 24) {
          sx = clamp(Math.trunc(-this.gesture.scrollAccX / 24), -5, 5);
          this.gesture.scrollAccX += sx * 24;
        }
        if (Math.abs(this.gesture.scrollAccY) >= 24) {
          sy = clamp(Math.trunc(-this.gesture.scrollAccY / 24), -5, 5);
          this.gesture.scrollAccY += sy * 24;
        }
        if (sx || sy) this.hooks.onScroll?.(sx, sy);
      }
      return;
    }

    if (this.pointers.size !== 1) return;
    if (this.gesture.kind === 'long-press' || this.gesture.kind === 'two-done' || this.gesture.kind === 'two-pending') return;

    if (!this.gesture.moved) {
      if (Math.hypot(x - p.sx, y - p.sy) <= 9) return;
      this.gesture.moved = true;
      this._clearLong();
    }

    const mode = this.hooks.getMode();
    if (mode === 'trackpad') {
      if (this.gesture.kind === 'pending') {
        if (this.gesture.isSecondTap && !this.hooks.isDragLocked?.()) {
          this.dragHolding = true;
          this.hooks.onMouseDown?.(null, 0);
        }
        this.gesture.kind = 'cursor';
      }
      const { dnx, dny } = accelerateTrackpadDelta(dx, dy, dt, this.hooks.getViewport());
      this.hooks.onCursorMoveDelta?.(dnx, dny);
    } else {
      if (this.gesture.kind === 'pending') {
        if (this.hooks.getViewport().zoom > 1.05 && !this.gesture.isSecondTap && !this.hooks.isDragLocked?.()) {
          this.gesture.kind = 'pan';
        } else {
          this.gesture.kind = 'direct-drag';
          if (!this.hooks.isDragLocked?.()) {
            this.dragHolding = true;
            this.hooks.onMouseDown?.({ x: p.sx, y: p.sy }, 0);
          }
        }
      }
      if (this.gesture.kind === 'pan') this.hooks.onPan?.(dx, dy);
      else if (this.gesture.kind === 'direct-drag') this.hooks.onDirectMove?.(x, y);
    }
  }

  pointerUp(id, x, y, now = performance.now(), cancelled = false) {
    if (!this.pointers.delete(id)) return;
    this._clearLong();
    if (this.pointers.size > 0) {
      if (this.gesture && this.gesture.kind !== 'two-pending') {
        this.gesture.moved = true;
        this.gesture.kind = 'two-done';
      }
      return;
    }

    const g = this.gesture;
    this.gesture = null;
    if (this.dragHolding) {
      this.dragHolding = false;
      this.hooks.onMouseUp?.(0);
    }
    if (cancelled || !g || g.moved || now - g.startTime >= 280) return;

    const mode = this.hooks.getMode();
    if (g.maxCount >= 2) {
      this.lastTap = null;
      this.hooks.onRightClick?.(mode === 'touch' ? { x, y } : null);
    } else {
      this.lastTap = { time: now, x, y };
      this.hooks.onPrimaryTap?.(mode === 'touch' ? { x, y } : null);
    }
  }
}