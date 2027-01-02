// Pure dirty-tile RGBA decoder compatible with pkg/zuko/tiles.blood (browser + Node >= 22).
const textDec = new TextDecoder('utf-8', { ignoreBOM: true });

async function inflateRaw(bytes) {
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch (err) {
    throw new Error('tiles: invalid deflate-raw data: ' + ((err && err.message) || String(err)));
  }
}

export async function decodeTilePayloadToOps(u8) {
  if (!(u8 instanceof Uint8Array)) u8 = new Uint8Array(u8);
  if (u8.byteLength < 8) throw new Error('tiles: truncated header');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const width = dv.getUint16(0, true), height = dv.getUint16(2, true);
  const flags = u8[4], tileSize = u8[5] || 64, dirtyCount = dv.getUint16(6, true);
  const ops = [];
  let pos = 8;
  for (let i = 0; i < dirtyCount; i++) {
    if (pos + 14 > u8.byteLength) throw new Error('tiles: truncated tile header');
    const tx = dv.getUint16(pos, true), ty = dv.getUint16(pos + 2, true);
    const w = dv.getUint16(pos + 4, true), h = dv.getUint16(pos + 6, true);
    const enc = u8[pos + 8], dataLen = dv.getUint32(pos + 10, true);
    pos += 14;
    if (pos + dataLen > u8.byteLength) throw new Error('tiles: truncated tile data');
    const data = u8.subarray(pos, pos + dataLen);
    pos += dataLen;
    const base = { enc, x: tx * tileSize, y: ty * tileSize, w, h }, expected = w * h * 4;
    if (enc === 0) {
      if (dataLen !== 4) throw new Error('tiles: solid tile requires 4 bytes');
      ops.push({ ...base, color: data.slice(0, 4) });
    } else if (enc === 1) {
      if (dataLen !== expected) throw new Error('tiles: raw tile size mismatch');
      ops.push({ ...base, rgba: data.slice(0, dataLen) });
    } else if (enc === 2) {
      const rgba = await inflateRaw(data);
      if (rgba.byteLength !== expected) throw new Error('tiles: deflate tile size mismatch');
      ops.push({ ...base, rgba });
    } else throw new Error('tiles: unknown encoding ' + enc);
  }
  return { width, height, flags, tileSize, ops };
}

export function drawTileOps(ctx, decoded, ImageDataCtor) {
  const ID = ImageDataCtor || globalThis.ImageData;
  for (const op of decoded.ops) {
    if (op.enc === 0) {
      const [r, g, b, a] = op.color;
      ctx.fillStyle = a === 255 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${(a / 255).toFixed(4)})`;
      ctx.fillRect(op.x, op.y, op.w, op.h);
    } else {
      ctx.putImageData(new ID(new Uint8ClampedArray(op.rgba), op.w, op.h), op.x, op.y);
    }
  }
}

export { textDec, inflateRaw };
