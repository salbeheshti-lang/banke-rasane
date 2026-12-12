/**
 * Crops transparent padding from an 8-bit RGBA PNG.
 * Used at the edge so the visible logo artwork, rather than its transparent
 * source canvas, determines the spacing between official marks.
 */
export async function trimTransparentPngDataUrl(dataUrl: string): Promise<{ dataUrl: string; width: number; height: number }> {
  const match = dataUrl.match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/);
  if (!match) throw new Error('لوگوی رسمی PNG معتبر نیست');
  const binary = atob(match[1]);
  const input = Uint8Array.from(binary, char => char.charCodeAt(0));
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (signature.some((value, index) => input[index] !== value)) throw new Error('ساختار PNG لوگو معتبر نیست');

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat: Uint8Array[] = [];
  for (let offset = 8; offset + 12 <= input.length;) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...input.subarray(offset + 4, offset + 8));
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > input.length) throw new Error('دادهٔ PNG لوگو ناقص است');
    if (type === 'IHDR') {
      width = view.getUint32(dataStart);
      height = view.getUint32(dataStart + 4);
      bitDepth = input[dataStart + 8];
      colorType = input[dataStart + 9];
      interlace = input[dataStart + 12];
    } else if (type === 'IDAT') {
      idat.push(input.slice(dataStart, dataEnd));
    }
    offset = dataEnd + 4;
    if (type === 'IEND') break;
  }
  if (!width || !height || bitDepth !== 8 || colorType !== 6 || interlace !== 0 || !idat.length) {
    throw new Error('فرمت لوگو برای حذف حاشیهٔ شفاف پشتیبانی نمی‌شود');
  }

  const compressedLength = idat.reduce((sum, part) => sum + part.length, 0);
  const compressed = new Uint8Array(compressedLength);
  let compressedOffset = 0;
  for (const part of idat) { compressed.set(part, compressedOffset); compressedOffset += part.length; }
  const inflated = new Uint8Array(await new Response(new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
  const stride = width * 4;
  if (inflated.length !== (stride + 1) * height) throw new Error('ابعاد پیکسل‌های لوگو معتبر نیست');
  const pixels = new Uint8Array(stride * height);
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)];
    const rowStart = y * (stride + 1) + 1;
    const outStart = y * stride;
    for (let x = 0; x < stride; x++) {
      const raw = inflated[rowStart + x];
      const left = x >= 4 ? pixels[outStart + x - 4] : 0;
      const above = y > 0 ? pixels[outStart + x - stride] : 0;
      const upperLeft = y > 0 && x >= 4 ? pixels[outStart + x - stride - 4] : 0;
      const predictor = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? above : filter === 3 ? Math.floor((left + above) / 2) : filter === 4 ? paeth(left, above, upperLeft) : -1;
      if (predictor < 0) throw new Error('فیلتر PNG لوگو پشتیبانی نمی‌شود');
      pixels[outStart + x] = (raw + predictor) & 255;
    }
  }

  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (pixels[(y * width + x) * 4 + 3] > 8) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX || maxY < minY) throw new Error('لوگوی رسمی کاملاً شفاف است');
  const pad = 1;
  minX = Math.max(0, minX - pad); minY = Math.max(0, minY - pad);
  maxX = Math.min(width - 1, maxX + pad); maxY = Math.min(height - 1, maxY + pad);
  const cropWidth = maxX - minX + 1, cropHeight = maxY - minY + 1;
  const rows = new Uint8Array((cropWidth * 4 + 1) * cropHeight);
  for (let y = 0; y < cropHeight; y++) {
    const target = y * (cropWidth * 4 + 1);
    rows[target] = 0;
    rows.set(pixels.subarray((minY + y) * stride + minX * 4, (minY + y) * stride + (minX + cropWidth) * 4), target + 1);
  }
  const packed = new Uint8Array(await new Response(new Blob([rows]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c >>> 0; }
  const crc32 = (data: Uint8Array) => { let c = 0xffffffff; for (const byte of data) c = crcTable[(c ^ byte) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Uint8Array) => {
    const result = new Uint8Array(data.length + 12), dv = new DataView(result.buffer);
    dv.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) result[4 + i] = type.charCodeAt(i);
    result.set(data, 8);
    dv.setUint32(8 + data.length, crc32(result.subarray(4, 8 + data.length)));
    return result;
  };
  const ihdr = new Uint8Array(13), ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, cropWidth); ihdrView.setUint32(4, cropHeight);
  ihdr[8] = 8; ihdr[9] = 6;
  const parts = [new Uint8Array(signature), chunk('IHDR', ihdr), chunk('IDAT', packed), chunk('IEND', new Uint8Array())];
  const outputLength = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(outputLength);
  let outputOffset = 0;
  for (const part of parts) { output.set(part, outputOffset); outputOffset += part.length; }
  let encoded = '';
  for (let i = 0; i < output.length; i += 0x8000) encoded += String.fromCharCode(...output.subarray(i, i + 0x8000));
  return { dataUrl: 'data:image/png;base64,' + btoa(encoded), width: cropWidth, height: cropHeight };
}
