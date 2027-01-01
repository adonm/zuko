// Blood blooddesk-compatible tile payload decoder + canvas drawing.
// Pure decode logic has zero DOM dependencies (works in Node 26 via DecompressionStream).
const textDec = new TextDecoder('utf-8', { ignoreBOM: true });

async function inflateRaw(bytes) {
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  } catch (err) {
    throw new Error('tiles: invalid deflate-raw data: ' + (err && err.message ? err.message : String(err)));
  }
}

/**
 * Decodes a tile payload (the bytes after DTAG_TILES 0x24):
 *   8B header: [w u16 LE][h u16 LE][flags u8][tile_size u8][dirty_count u16 LE]
 *   per tile 14B: [tx u16 LE][ty u16 LE][tw u16 LE][th u16 LE][enc u8][rsv u8][data_len u32 LE][data]
 * enc: 0=Solid (4 RGBA), 1=Raw (tw*th*4 RGBA), 2=DeflateRaw (deflate-raw of tw*th*4 RGBA).
 * Returns { width, height, flags, tileSize, ops } with pure-data ops.
 */
export async function decodeTilePayloadToOps(u8) {
  if (!(u8 instanceof Uint8Array)) u8 = new Uint8Array(u8);
  if (u8.byteLength < 8) throw new Error('tiles: truncated header');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const width = dv.getUint16(0, true);
  const height = dv.getUint16(2, true);
  const flags = u8[4];
  const tileSize = u8[5] || 64;
  const dirtyCount = dv.getUint16(6, true);
  const ops = [];
  let pos = 8;
  for (let i = 0; i < dirtyCount; i++) {
    if (pos + 14 > u8.byteLength) throw new Error('tiles: truncated tile header');
    const tx = dv.getUint16(pos, true);
    const ty = dv.getUint16(pos + 2, true);
    const tw = dv.getUint16(pos + 4, true);
    const th = dv.getUint16(pos + 6, true);
    const enc = u8[pos + 8];
    const dataLen = dv.getUint32(pos + 10, true);
    pos += 14;
    if (pos + dataLen > u8.byteLength) throw new Error('tiles: truncated tile data');
    const data = u8.subarray(pos, pos + dataLen);
    pos += dataLen;
    const x = tx * tileSize;
    const y = ty * tileSize;
    const expected = tw * th * 4;
    if (enc === 0) {
      if (dataLen !== 4) throw new Error('tiles: solid tile requires 4 bytes');
      ops.push({ enc: 0, x, y, w: tw, h: th, color: data.slice(0, 4) });
    } else if (enc === 1) {
      if (dataLen !== expected) throw new Error('tiles: raw tile size mismatch');
      ops.push({ enc: 1, x, y, w: tw, h: th, rgba: data.slice(0, dataLen) });
    } else if (enc === 2) {
      const rgba = await inflateRaw(data);
      if (rgba.byteLength !== expected) throw new Error('tiles: deflate tile size mismatch');
      ops.push({ enc: 2, x, y, w: tw, h: th, rgba });
    } else {
      throw new Error('tiles: unknown encoding ' + enc);
    }
  }
  return { width, height, flags, tileSize, ops };
}

/** Browser canvas draw: applies decoded tile ops 1:1 onto a CanvasRenderingContext2D. */
export function drawTileOps(ctx, decoded, ImageDataCtor) {
  const ID = ImageDataCtor || globalThis.ImageData;
  for (const op of decoded.ops) {
    if (op.enc === 0) {
      const [r, g, b, a] = op.color;
      ctx.fillStyle = a === 255
        ? 'rgb(' + r + ',' + g + ',' + b + ')'
        : 'rgba(' + r + ',' + g + ',' + b + ',' + (a / 255).toFixed(4) + ')';
      ctx.fillRect(op.x, op.y, op.w, op.h);
    } else {
      const pixels = new Uint8ClampedArray(op.rgba);
      ctx.putImageData(new ID(pixels, op.w, op.h), op.x, op.y);
    }
  }
}

export { textDec, inflateRaw };
