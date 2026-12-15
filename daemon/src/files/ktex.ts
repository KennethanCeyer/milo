import zlib from 'node:zlib';

// Precomputed CRC32 table for PNG chunk checksums
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  out.writeUInt32BE(crc, 8 + data.length);
  return out;
}

export function encodeRgbaToPng(width: number, height: number, rgba: Uint8Array, flipY = true): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const srcY = flipY ? height - 1 - y : y;
    const dstOff = y * (stride + 1);
    raw[dstOff] = 0; // filter type: None
    raw.set(rgba.subarray(srcY * stride, (srcY + 1) * stride), dstOff + 1);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw, { level: 6 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0))
  ]);
}

function unpackRgb565(c: number): [number, number, number] {
  const r = ((c >> 11) & 0x1f);
  const g = ((c >> 5) & 0x3f);
  const b = (c & 0x1f);
  return [(r << 3) | (r >> 2), (g << 2) | (g >> 4), (b << 3) | (b >> 2)];
}

function decodeDxtColorBlock(
  src: Uint8Array,
  off: number,
  isDxt1: boolean,
  colors: Uint8Array
): void {
  const c0 = src[off] | (src[off + 1] << 8);
  const c1 = src[off + 2] | (src[off + 3] << 8);
  const [r0, g0, b0] = unpackRgb565(c0);
  const [r1, g1, b1] = unpackRgb565(c1);

  colors[0] = r0; colors[1] = g0; colors[2] = b0; colors[3] = 255;
  colors[4] = r1; colors[5] = g1; colors[6] = b1; colors[7] = 255;

  if (!isDxt1 || c0 > c1) {
    colors[8] = Math.round((2 * r0 + r1) / 3);
    colors[9] = Math.round((2 * g0 + g1) / 3);
    colors[10] = Math.round((2 * b0 + b1) / 3);
    colors[11] = 255;
    colors[12] = Math.round((r0 + 2 * r1) / 3);
    colors[13] = Math.round((g0 + 2 * g1) / 3);
    colors[14] = Math.round((b0 + 2 * b1) / 3);
    colors[15] = 255;
  } else {
    colors[8] = (r0 + r1) >> 1;
    colors[9] = (g0 + g1) >> 1;
    colors[10] = (b0 + b1) >> 1;
    colors[11] = 255;
    colors[12] = 0; colors[13] = 0; colors[14] = 0; colors[15] = 0;
  }
}

function decodeDxt(data: Uint8Array, width: number, height: number, format: 0 | 1 | 2): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  const bw = Math.max(1, Math.ceil(width / 4));
  const bh = Math.max(1, Math.ceil(height / 4));
  const blockSize = format === 0 ? 8 : 16;
  const colors = new Uint8Array(16);
  const alphas = new Uint8Array(8);

  let off = 0;
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      if (off + blockSize > data.length) break;

      const colorOff = format === 0 ? off : off + 8;
      decodeDxtColorBlock(data, colorOff, format === 0, colors);

      const indices =
        (data[colorOff + 4] |
          (data[colorOff + 5] << 8) |
          (data[colorOff + 6] << 16) |
          (data[colorOff + 7] << 24)) >>> 0;

      let alphaBitsLo = 0;
      let alphaBitsHi = 0;
      if (format === 2) {
        const a0 = data[off];
        const a1 = data[off + 1];
        alphas[0] = a0;
        alphas[1] = a1;
        if (a0 > a1) {
          for (let i = 1; i <= 6; i++) {
            alphas[i + 1] = Math.round(((7 - i) * a0 + i * a1) / 7);
          }
        } else {
          for (let i = 1; i <= 4; i++) {
            alphas[i + 1] = Math.round(((5 - i) * a0 + i * a1) / 5);
          }
          alphas[6] = 0;
          alphas[7] = 255;
        }
        alphaBitsLo = (data[off + 2] | (data[off + 3] << 8) | (data[off + 4] << 16)) >>> 0;
        alphaBitsHi = (data[off + 5] | (data[off + 6] << 8) | (data[off + 7] << 16)) >>> 0;
      }

      for (let py = 0; py < 4; py++) {
        const y = by * 4 + py;
        if (y >= height) continue;
        for (let px = 0; px < 4; px++) {
          const x = bx * 4 + px;
          if (x >= width) continue;
          const idx = py * 4 + px;
          const ci = ((indices >>> (idx * 2)) & 0x3) * 4;
          let alpha = colors[ci + 3];
          if (format === 1) {
            const byte = data[off + (idx >> 1)];
            const nibble = (idx & 1) ? (byte >> 4) : (byte & 0x0f);
            alpha = nibble | (nibble << 4);
          } else if (format === 2) {
            const bitOff = idx * 3;
            const ai = bitOff < 24
              ? (alphaBitsLo >>> bitOff) & 0x7
              : (alphaBitsHi >>> (bitOff - 24)) & 0x7;
            alpha = alphas[ai];
          }
          const dst = (y * width + x) * 4;
          rgba[dst] = colors[ci];
          rgba[dst + 1] = colors[ci + 1];
          rgba[dst + 2] = colors[ci + 2];
          rgba[dst + 3] = alpha;
        }
      }
      off += blockSize;
    }
  }
  return rgba;
}

/**
 * Decodes a Klei Entertainment KTEX (.tex) texture file (used by Don't Starve Together)
 * into a standard PNG buffer for mobile/web Image Viewer display.
 */
export function ktexToPng(buf: Buffer): Buffer {
  if (buf.length < 18 || buf.subarray(0, 4).toString('ascii') !== 'KTEX') {
    throw new Error('Invalid KTEX texture header');
  }
  const spec = buf.readUInt32LE(4);
  const pixelFormat = (spec >>> 4) & 0x1f;
  const numMips = (spec >>> 13) & 0x1f;
  if (numMips < 1 || buf.length < 8 + numMips * 10) {
    throw new Error('Invalid KTEX mipmap table');
  }

  const width = buf.readUInt16LE(8);
  const height = buf.readUInt16LE(10);
  const dataSize = buf.readUInt32LE(14);
  const dataStart = 8 + numMips * 10;
  if (width === 0 || height === 0 || dataStart + dataSize > buf.length) {
    throw new Error('Invalid KTEX mip0 dimensions or truncated payload');
  }

  const mipData = buf.subarray(dataStart, dataStart + dataSize);
  let rgba: Uint8Array;
  if (pixelFormat === 0 || pixelFormat === 1 || pixelFormat === 2) {
    rgba = decodeDxt(mipData, width, height, pixelFormat);
  } else if (pixelFormat === 4) {
    rgba = new Uint8Array(mipData.subarray(0, width * height * 4));
  } else if (pixelFormat === 5) {
    rgba = new Uint8Array(width * height * 4);
    for (let i = 0, j = 0; i < width * height * 3 && j < rgba.length; i += 3, j += 4) {
      rgba[j] = mipData[i];
      rgba[j + 1] = mipData[i + 1];
      rgba[j + 2] = mipData[i + 2];
      rgba[j + 3] = 255;
    }
  } else {
    throw new Error(`Unsupported KTEX pixel format: ${pixelFormat}`);
  }

  return encodeRgbaToPng(width, height, rgba, true);
}
