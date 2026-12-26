// Thin JS host around Blood's pure-Blood `pkg/vt` WebAssembly module (`zuko_vt.wasm`).
// Zero third-party JS dependencies; zero WASM host imports.

const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

function argbToCss(argb) {
  const r = (argb >>> 16) & 0xff;
  const g = (argb >>> 8) & 0xff;
  const b = argb & 0xff;
  return `rgb(${r},${g},${b})`;
}

export class BloodVtCanvas {
  constructor(canvas, wasmExports) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.e = wasmExports;
    this.handle = 0n;
    this.rows = 24;
    this.cols = 80;
    this.fontSize = 14;
    this.fontFamily = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace';
    this.cellW = 8.4;
    this.cellH = 18;
    this.hdrPtr = this.alloc(32);
    this.cellPtr = 0;
    this.cellCap = 0;
    this.scratchPtr = this.alloc(4096);
    this.scratchCap = 4096;
    this.cursorBlinkOn = true;
    this.focused = true;
    this.measureFont();
    this.handle = this.e.zuko_vt_new(this.rows, this.cols);
  }

  alloc(len) {
    const ptr = this.e.blood_alloc(len, 16) >>> 0;
    if (!ptr) throw new Error(`WASM alloc failed (${len} bytes)`);
    return ptr;
  }

  free(ptr, len) {
    if (ptr && len > 0) this.e.blood_free(ptr, len);
  }

  ensureCellBuf(bytesNeeded) {
    if (bytesNeeded <= this.cellCap) return;
    if (this.cellPtr) this.free(this.cellPtr, this.cellCap);
    this.cellPtr = this.alloc(bytesNeeded);
    this.cellCap = bytesNeeded;
  }

  measureFont() {
    const narrow = window.innerWidth < 520;
    this.fontSize = narrow ? 12.5 : 14;
    this.ctx.font = `${this.fontSize}px ${this.fontFamily}`;
    const m = this.ctx.measureText('M');
    this.cellW = Math.max(6, Math.ceil(m.width * 10) / 10);
    this.cellH = Math.ceil(this.fontSize * 1.35);
  }

  fitToContainer(stageEl) {
    this.measureFont();
    const dpr = window.devicePixelRatio || 1;
    const rect = stageEl.getBoundingClientRect();
    const w = Math.max(120, Math.floor(rect.width));
    const h = Math.max(80, Math.floor(rect.height));
    const cols = Math.max(20, Math.floor((w - 8) / this.cellW));
    const rows = Math.max(6, Math.floor((h - 8) / this.cellH));

    this.canvas.width = Math.floor(w * dpr);
    this.canvas.height = Math.floor(h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const changed = cols !== this.cols || rows !== this.rows;
    this.cols = cols;
    this.rows = rows;
    if (changed && this.handle) {
      this.e.zuko_vt_resize(this.handle, rows, cols);
    }
    this.render();
    return { cols, rows, pixelWidth: w, pixelHeight: h, changed };
  }

  feed(uint8) {
    if (!this.handle || !uint8.length) return { dirty: false, replies: null, title: '' };
    const ptr = this.alloc(uint8.length);
    try {
      new Uint8Array(this.e.memory.buffer, ptr, uint8.length).set(uint8);
      const dirty = (this.e.zuko_vt_feed(this.handle, ptr, uint8.length) >>> 0) !== 0;
      const rlen = this.e.zuko_vt_take_replies(this.handle, this.scratchPtr, this.scratchCap) >>> 0;
      let replies = null;
      if (rlen > 0) {
        replies = new Uint8Array(this.e.memory.buffer, this.scratchPtr, rlen).slice();
      }
      const tlen = this.e.zuko_vt_title(this.handle, this.scratchPtr, this.scratchCap) >>> 0;
      const title = tlen > 0 ? decoder.decode(new Uint8Array(this.e.memory.buffer, this.scratchPtr, tlen)) : '';
      return { dirty, replies, title };
    } finally {
      this.free(ptr, uint8.length);
    }
  }

  scroll(delta) {
    if (!this.handle) return;
    this.e.zuko_vt_scroll(this.handle, delta);
    this.render();
  }

  render() {
    if (!this.handle) return;
    const hdrLen = this.e.zuko_vt_header(this.handle, this.hdrPtr, 32) >>> 0;
    if (hdrLen < 32) return;
    const hdr = new DataView(this.e.memory.buffer, this.hdrPtr, 32);
    const rows = hdr.getUint32(0, true);
    const cols = hdr.getUint32(4, true);
    const curRow = hdr.getUint32(8, true);
    const curCol = hdr.getUint32(12, true);
    const curVisible = hdr.getUint32(16, true) !== 0;
    const vpOffset = hdr.getUint32(24, true);

    const bytesNeeded = rows * cols * 16;
    this.ensureCellBuf(bytesNeeded);
    const got = this.e.zuko_vt_render_cells(this.handle, this.cellPtr, this.cellCap) >>> 0;
    if (got < bytesNeeded) return;

    const ctx = this.ctx;
    const dpr = window.devicePixelRatio || 1;
    const cssW = this.canvas.width / dpr;
    const cssH = this.canvas.height / dpr;
    ctx.fillStyle = '#080b10';
    ctx.fillRect(0, 0, cssW, cssH);

    const view = new DataView(this.e.memory.buffer, this.cellPtr, bytesNeeded);
    const padX = 4;
    const padY = 4;
    const cw = this.cellW;
    const ch = this.cellH;
    ctx.textBaseline = 'top';

    let off = 0;
    for (let r = 0; r < rows; r++) {
      const y = padY + r * ch;
      for (let c = 0; c < cols; c++) {
        const cp = view.getUint32(off, true);
        const fg = view.getUint32(off + 4, true);
        const bg = view.getUint32(off + 8, true);
        const flags = view.getUint32(off + 12, true);
        off += 16;

        const widthBits = (flags >>> 18) & 3;
        if (widthBits === 2) continue; // wide char trailing cell

        const x = padX + c * cw;
        const spanW = widthBits === 1 ? cw * 2 : cw;

        if (bg !== 0xff080b10) {
          ctx.fillStyle = argbToCss(bg);
          ctx.fillRect(x, y, Math.ceil(spanW), Math.ceil(ch));
        }

        if (cp > 0x20) {
          const bold = (flags & 1) !== 0;
          const dim = (flags & 2) !== 0;
          const italic = (flags & 4) !== 0;
          const strike = (flags & 128) !== 0;
          const underline = (flags & (1 << 16)) !== 0;

          ctx.font = `${italic ? 'italic ' : ''}${bold ? '700 ' : ''}${this.fontSize}px ${this.fontFamily}`;
          ctx.globalAlpha = dim ? 0.6 : 1.0;
          ctx.fillStyle = argbToCss(fg);
          ctx.fillText(String.fromCodePoint(cp), x, y + 1);
          ctx.globalAlpha = 1.0;

          if (underline) {
            ctx.fillRect(x, y + ch - 2, spanW, 1);
          }
          if (strike) {
            ctx.fillRect(x, y + Math.floor(ch / 2), spanW, 1);
          }
        }
      }
    }

    if (curVisible && vpOffset === 0 && curRow < rows && curCol < cols) {
      const cx = padX + curCol * cw;
      const cy = padY + curRow * ch;
      if (this.focused && this.cursorBlinkOn) {
        ctx.fillStyle = 'rgba(239, 125, 60, 0.82)';
        ctx.fillRect(cx, cy, Math.ceil(cw), Math.ceil(ch));
      } else {
        ctx.strokeStyle = '#ef7d3c';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(cx + 0.5, cy + 0.5, cw - 1, ch - 1);
      }
    }
  }
}

export async function loadBloodVt(canvas) {
  const resp = await fetch('/zuko_vt.wasm');
  if (!resp.ok) throw new Error(`Failed to fetch /zuko_vt.wasm (${resp.status})`);
  const bytes = await resp.arrayBuffer();
  const { module, instance } = await WebAssembly.instantiate(bytes, {});
  if (WebAssembly.Module.imports(module).length > 0) {
    throw new Error('Unexpected WASM imports in zuko_vt.wasm');
  }
  if (typeof instance.exports.__wasm_call_ctors === 'function') {
    instance.exports.__wasm_call_ctors();
  }
  return new BloodVtCanvas(canvas, instance.exports);
}
