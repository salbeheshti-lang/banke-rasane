'use client';

import type { FFmpeg } from '@ffmpeg/ffmpeg';

const MAX_VIDEO_INPUT_BYTES = 200 * 1024 * 1024;
const MAX_VIDEO_DURATION_SECONDS = 60;
const FFMPEG_CORE_BASES = [
  '/api/ffmpeg',
  'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd',
  'https://unpkg.com/@ffmpeg/core@0.12.10/dist/umd',
];

let ffmpegInstance: Promise<FFmpeg> | null = null;

function fileWithType(blob: Blob, name: string, type: string): File {
  return new File([blob], name, { type, lastModified: Date.now() });
}

function hasAnimatedImageMarkers(bytes: Uint8Array, mime: string): boolean {
  const ascii = (start: number, end: number) => new TextDecoder().decode(bytes.subarray(start, end));
  if (mime === 'image/gif') {
    if (bytes.length < 13) return false;
    let offset = 13;
    const packed = bytes[10];
    if (packed & 0x80) offset += 3 * (1 << ((packed & 0x07) + 1));
    let frames = 0;
    while (offset < bytes.length) {
      const marker = bytes[offset++];
      if (marker === 0x3b) break;
      if (marker === 0x2c) {
        frames++;
        if (frames > 1) return true;
        if (offset + 9 > bytes.length) break;
        const imagePacked = bytes[offset + 8];
        offset += 9;
        if (imagePacked & 0x80) offset += 3 * (1 << ((imagePacked & 0x07) + 1));
        offset++;
      } else if (marker === 0x21) {
        offset++;
      } else break;
      while (offset < bytes.length) {
        const blockSize = bytes[offset++];
        if (blockSize === 0) break;
        offset += blockSize;
      }
    }
    return false;
  }
  if (mime === 'image/png') {
    for (let i = 8; i + 4 <= bytes.length;) {
      const length = new DataView(bytes.buffer, bytes.byteOffset + i, 4).getUint32(0);
      if (ascii(i + 4, i + 8) === 'acTL') return true;
      i += 12 + length;
      if (length > bytes.length || i > bytes.length) break;
    }
  }
  if (mime === 'image/avif' && bytes.length >= 16 && ascii(4, 8) === 'ftyp') {
    const boxSize = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, false);
    const brands = ascii(8, Math.min(bytes.length, Math.max(16, boxSize)));
    if (brands.includes('avis') || brands.includes('msf1')) return true;
  }
  if (mime === 'image/webp') {
    for (let i = 12; i + 8 <= bytes.length;) {
      const chunk = ascii(i, i + 4);
      const length = new DataView(bytes.buffer, bytes.byteOffset + i + 4, 4).getUint32(0, true);
      if (chunk === 'ANIM' || chunk === 'ANMF') return true;
      i += 8 + length + (length % 2);
      if (length > bytes.length || i > bytes.length) break;
    }
  }
  return false;
}


function inferImageMime(file: File): string {
  const declared = file.type.split(';')[0].trim().toLowerCase();
  if (declared === 'image/jpg') return 'image/jpeg';
  if (declared.startsWith('image/')) return declared;
  const extension = file.name.split('.').pop()?.toLowerCase() || '';
  const byExtension: Record<string, string> = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', jpe: 'image/jpeg',
    png: 'image/png', apng: 'image/png', webp: 'image/webp', gif: 'image/gif',
    avif: 'image/avif', heic: 'image/heic', heif: 'image/heif',
    tif: 'image/tiff', tiff: 'image/tiff', bmp: 'image/bmp',
    svg: 'image/svg+xml', ico: 'image/x-icon', jp2: 'image/jp2',
    j2k: 'image/jp2', jpx: 'image/jpx', jxl: 'image/jxl',
  };
  return byExtension[extension] || '';
}

function pngCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.byteLength);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.byteLength, false);
  for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i);
  chunk.set(data, 8);
  view.setUint32(8 + data.byteLength, pngCrc32(chunk.subarray(4, 8 + data.byteLength)), false);
  return chunk;
}

async function transformPngDeflate(data: Uint8Array, mode: 'compress' | 'decompress'): Promise<Uint8Array> {
  const copy = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
  const stream = new Blob([copy]).stream();
  const transformed = mode === 'compress'
    ? stream.pipeThrough(new CompressionStream('deflate'))
    : stream.pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(transformed).arrayBuffer());
}

/**
 * Recompress only the PNG zlib stream. The decompressed scanline bytes,
 * IHDR dimensions, color data and every non-IDAT chunk remain unchanged.
 * If the browser cannot prove a smaller, byte-identical result, keep the
 * original file and let the normal upload continue.
 */
async function optimizePngLossless(file: File): Promise<File> {
  const mime = inferImageMime(file);
  const original = mime && file.type !== mime ? fileWithType(file, file.name, mime) : file;
  if (mime !== 'image/png' || typeof CompressionStream === 'undefined' ||
      typeof DecompressionStream === 'undefined') return original;

  try {
    const source = new Uint8Array(await file.arrayBuffer());
    const signature = [137, 80, 78, 71, 13, 10, 26, 10];
    if (source.length < 45 || !signature.every((value, index) => source[index] === value)) return original;
    if (hasAnimatedImageMarkers(source, 'image/png')) return original;

    const headerLength = new DataView(source.buffer, source.byteOffset + 8, 4).getUint32(0, false);
    if (headerLength !== 13 || new TextDecoder().decode(source.subarray(12, 16)) !== 'IHDR') return original;
    const width = new DataView(source.buffer, source.byteOffset + 16, 4).getUint32(0, false);
    const height = new DataView(source.buffer, source.byteOffset + 20, 4).getUint32(0, false);
    if (!width || !height) return original;

    const parts: Array<{ type: 'raw'; bytes: Uint8Array } | { type: 'idat' }> = [];
    const idatChunks: Uint8Array[] = [];
    let sawIdat = false;
    let idatClosed = false;
    let sawIend = false;
    for (let offset = 8; offset + 12 <= source.length;) {
      const length = new DataView(source.buffer, source.byteOffset + offset, 4).getUint32(0, false);
      if (length > source.length - offset - 12) return original;
      const type = new TextDecoder().decode(source.subarray(offset + 4, offset + 8));
      const dataStart = offset + 8;
      const dataEnd = dataStart + length;
      const chunkEnd = dataEnd + 4;
      if (type === 'IDAT') {
        if (idatClosed) return original;
        if (!sawIdat) parts.push({ type: 'idat' });
        sawIdat = true;
        idatChunks.push(source.slice(dataStart, dataEnd));
      } else {
        if (sawIdat) idatClosed = true;
        if (type === 'acTL') return original;
        parts.push({ type: 'raw', bytes: source.slice(offset, chunkEnd) });
      }
      offset = chunkEnd;
      if (type === 'IEND') {
        sawIend = true;
        if (offset !== source.length) return original;
        break;
      }
    }
    if (!sawIdat || !sawIend || !idatChunks.length) return original;

    const compressedLength = idatChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const originalDeflate = new Uint8Array(compressedLength);
    let cursor = 0;
    for (const chunk of idatChunks) {
      originalDeflate.set(chunk, cursor);
      cursor += chunk.byteLength;
    }

    const decoded = await transformPngDeflate(originalDeflate, 'decompress');
    const recompressed = await transformPngDeflate(decoded, 'compress');
    if (!recompressed.length || recompressed.byteLength >= originalDeflate.byteLength) return original;

    const verification = await transformPngDeflate(recompressed, 'decompress');
    if (verification.byteLength !== decoded.byteLength) return original;
    for (let i = 0; i < decoded.byteLength; i++) {
      if (decoded[i] !== verification[i]) return original;
    }

    const outputParts: Uint8Array[] = [];
    let totalLength = 0;
    for (const part of parts) {
      const bytes = part.type === 'idat' ? makePngChunk('IDAT', recompressed) : part.bytes;
      outputParts.push(bytes);
      totalLength += bytes.byteLength;
    }
    if (totalLength >= source.byteLength) return original;
    const output = new Uint8Array(totalLength);
    cursor = 0;
    for (const part of outputParts) {
      output.set(part, cursor);
      cursor += part.byteLength;
    }

    // IHDR is copied verbatim: the encoded pixel width and height cannot change.
    const outputWidth = new DataView(output.buffer, 16, 4).getUint32(0, false);
    const outputHeight = new DataView(output.buffer, 20, 4).getUint32(0, false);
    if (outputWidth !== width || outputHeight !== height) return original;
    return fileWithType(new Blob([output.buffer as ArrayBuffer], { type: 'image/png' }), file.name, 'image/png');
  } catch {
    // Optimization is optional. Decoder, memory or browser API failures must
    // never block the original image upload.
    return original;
  }
}
function hasNonDefaultJpegOrientation(bytes: Uint8Array): boolean {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  const read16 = (offset: number, little: boolean) => little
    ? bytes[offset] | (bytes[offset + 1] << 8)
    : (bytes[offset] << 8) | bytes[offset + 1];
  const read32 = (offset: number, little: boolean) => little
    ? (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0
    : ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
  let offset = 2;
  while (offset + 4 < bytes.length) {
    if (bytes[offset] !== 0xff) { offset++; continue; }
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const length = read16(offset, false);
    if (length < 2 || offset + length > bytes.length) break;
    if (marker === 0xe1 && length >= 14 &&
        bytes[offset + 2] === 0x45 && bytes[offset + 3] === 0x78 &&
        bytes[offset + 4] === 0x69 && bytes[offset + 5] === 0x66 &&
        bytes[offset + 6] === 0 && bytes[offset + 7] === 0) {
      const tiff = offset + 8;
      const little = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
      const big = bytes[tiff] === 0x4d && bytes[tiff + 1] === 0x4d;
      if (!little && !big) return true;
      const ifd = tiff + read32(tiff + 4, little);
      if (ifd + 2 > bytes.length) return true;
      const entries = read16(ifd, little);
      for (let index = 0; index < entries; index++) {
        const entry = ifd + 2 + index * 12;
        if (entry + 12 > bytes.length) return true;
        if (read16(entry, little) === 0x0112) {
          const type = read16(entry + 2, little);
          const count = read32(entry + 4, little);
          if (type !== 3 || count < 1) return true;
          const orientation = read16(entry + 8, little);
          return orientation !== 1;
        }
      }
    }
    offset += length;
  }
  return false;
}

async function optimizeRasterToWebp(file: File, mime: string): Promise<File> {
  // WebP is already a compressed delivery format. Avoid repeated lossy generations.
  if (mime === 'image/webp') return file;
  try {
    const sourceBytes = new Uint8Array(await file.arrayBuffer());
    // EXIF rotation can swap displayed width/height. Preserve these files byte-for-byte rather than risk changing the original dimensions or orientation.
    if (mime === 'image/jpeg' && hasNonDefaultJpegOrientation(sourceBytes)) return file;
    // Animated formats must retain every frame. They are already compressed
    // formats, so preserve them rather than flattening animation to one frame.
    if (hasAnimatedImageMarkers(sourceBytes, mime)) return file;
    if (typeof createImageBitmap !== 'function') return file;

    const bitmap = await createImageBitmap(file);
    const width = bitmap.width;
    const height = bitmap.height;
    if (!width || !height) {
      bitmap.close();
      return file;
    }

    let canvas: OffscreenCanvas | HTMLCanvasElement;
    if (typeof OffscreenCanvas !== 'undefined') {
      canvas = new OffscreenCanvas(width, height);
    } else if (typeof document !== 'undefined') {
      const element = document.createElement('canvas');
      element.width = width;
      element.height = height;
      canvas = element;
    } else {
      bitmap.close();
      return file;
    }

    const context = canvas.getContext('2d', { alpha: true });
    if (!context) {
      bitmap.close();
      return file;
    }
    context.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();

    const qualities = [0.995, 0.99, 0.985, 0.98, 0.96, 0.94, 0.92];
    for (const quality of qualities) {
      let blob: Blob | null = null;
      if ('convertToBlob' in canvas) {
        blob = await canvas.convertToBlob({ type: 'image/webp', quality });
      } else {
        blob = await new Promise<Blob | null>(resolve => {
          (canvas as HTMLCanvasElement).toBlob(resolve, 'image/webp', quality);
        });
      }
      if (!blob || blob.type !== 'image/webp' || blob.size < 1 || blob.size >= file.size) continue;

      const baseName = file.name.replace(/\.[^.]+$/, '') || 'image';
      const output = fileWithType(blob, baseName + '.webp', 'image/webp');
      const decoded = await createImageBitmap(output);
      const dimensionsMatch = decoded.width === width && decoded.height === height;
      decoded.close();
      if (!dimensionsMatch) return file;
      return output;
    }
    // If the source is already efficiently encoded, keep it; never reject an
    // otherwise valid image just because re-encoding cannot make it smaller.
    return file;
  } catch {
    // Browser decoder/encoder availability is optional; the upload must remain
    // available on browsers that cannot perform this secondary optimization.
    return file;
  }
}

async function optimizeImage(file: File): Promise<File> {
  const mime = inferImageMime(file);
  if (!mime) return file;
  const normalized = file.type === mime ? file : fileWithType(file, file.name, mime);
  if (mime === 'image/png') {
    const lossless = await optimizePngLossless(normalized);
    if (lossless !== normalized) return lossless;
  }
  return optimizeRasterToWebp(normalized, mime);
}

async function toBlobURL(url: string, type: string): Promise<string> {
  const response = await fetch(url, { mode: 'cors', cache: 'force-cache' });
  if (!response.ok) throw new Error('دریافت موتور فشرده‌سازی ویدئو ناموفق بود.');
  return URL.createObjectURL(new Blob([await response.arrayBuffer()], { type }));
}

async function loadFFmpeg(): Promise<FFmpeg> {
  if (!ffmpegInstance) {
    ffmpegInstance = (async () => {
      const { FFmpeg } = await import('@ffmpeg/ffmpeg');
      const ffmpeg = new FFmpeg();
      let lastError: unknown;
      for (const base of FFMPEG_CORE_BASES) {
        let coreURL = '';
        let wasmURL = '';
        try {
          [coreURL, wasmURL] = await Promise.all([
            toBlobURL(base + '/ffmpeg-core.js', 'text/javascript'),
            toBlobURL(base + '/ffmpeg-core.wasm', 'application/wasm'),
          ]);
          await ffmpeg.load({ coreURL, wasmURL });
          URL.revokeObjectURL(coreURL);
          URL.revokeObjectURL(wasmURL);
          return ffmpeg;
        } catch (error) {
          lastError = error;
          if (coreURL) URL.revokeObjectURL(coreURL);
          if (wasmURL) URL.revokeObjectURL(wasmURL);
        }
      }
      ffmpeg.terminate();
      throw lastError instanceof Error ? lastError : new Error('موتور فشرده‌سازی ویدئو بارگذاری نشد.');
    })().catch(error => {
      ffmpegInstance = null;
      throw error;
    });
  }
  return ffmpegInstance;
}

function readVideoMetadata(file: File): Promise<{ width: number; height: number; duration: number }> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.onloadedmetadata = () => {
      const result = { width: video.videoWidth, height: video.videoHeight, duration: video.duration };
      URL.revokeObjectURL(url);
      if (!result.width || !result.height || !Number.isFinite(result.duration)) reject(new Error('اطلاعات ویدئوی ورودی معتبر نیست.'));
      else resolve(result);
    };
    video.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('مرورگر نمی‌تواند مشخصات ویدئوی ورودی را بخواند.'));
    };
    video.src = url;
  });
}

type VideoProbe = { frameCount: number; hasAudio: boolean };

async function probeVideo(ffmpeg: FFmpeg, name: string): Promise<VideoProbe> {
  let frameCount = 0;
  let hasAudio = false;
  const onLog = ({ message }: { message: string }) => {
    if (/\bAudio:/i.test(message)) hasAudio = true;
    const frames = message.match(/Parsed_showinfo[^\n]*\bn:\s*\d+/g);
    if (frames) frameCount += frames.length;
  };
  ffmpeg.on('log', onLog);
  let code = -1;
  try {
    code = await ffmpeg.exec([
      '-hide_banner', '-loglevel', 'info', '-i', name,
      '-map', '0:v:0', '-vf', 'showinfo', '-fps_mode', 'passthrough',
      '-f', 'null', '-',
    ]);
  } finally {
    ffmpeg.off('log', onLog);
  }
  if (code !== 0 || frameCount < 1) throw new Error('رمزگشایی کامل فریم‌های ویدئو ناموفق بود؛ نسخه اصلی ذخیره نشد.');
  return { frameCount, hasAudio };
}

async function verifyAudioDecode(ffmpeg: FFmpeg, name: string, hasAudio: boolean): Promise<void> {
  if (!hasAudio) return;
  const code = await ffmpeg.exec([
    '-hide_banner', '-loglevel', 'error', '-i', name,
    '-map', '0:a:0', '-f', 'null', '-',
  ]);
  if (code !== 0) throw new Error('رمزگشایی صدای ویدئو ناموفق بود؛ نسخه اصلی ذخیره نشد.');
}

async function measureVideoSsim(ffmpeg: FFmpeg, sourceName: string, outputName: string): Promise<number> {
  const messages: string[] = [];
  const onLog = ({ message }: { message: string }) => { messages.push(message); };
  ffmpeg.on('log', onLog);
  let code = -1;
  try {
    code = await ffmpeg.exec([
      '-hide_banner', '-loglevel', 'info',
      '-i', sourceName, '-i', outputName,
      '-lavfi', '[0:v:0]setpts=PTS-STARTPTS[ref];[1:v:0]setpts=PTS-STARTPTS[dist];[ref][dist]ssim',
      '-f', 'null', '-',
    ]);
  } finally {
    ffmpeg.off('log', onLog);
  }
  if (code !== 0) throw new Error('اندازه‌گیری کیفیت ویدئو (SSIM) ناموفق بود؛ نسخه اصلی ذخیره نشد.');
  const matches = [...messages.join('\n').matchAll(/All:\s*([0-9]+(?:\.[0-9]+)?)/g)];
  const score = Number(matches.at(-1)?.[1]);
  if (!Number.isFinite(score)) throw new Error('امتیاز کیفیت ویدئو قابل محاسبه نبود؛ نسخه اصلی ذخیره نشد.');
  return score;
}

async function optimizeVideo(file: File, sourceMeta: { width: number; height: number; duration: number }): Promise<File> {
  if (!file.type.startsWith('video/')) throw new Error('نوع فایل ویدئو معتبر نیست.');
  if (file.size > MAX_VIDEO_INPUT_BYTES) throw new Error('برای جلوگیری از مصرف بیش از حد حافظه، ویدئوهای بالاتر از ۲۰۰ مگابایت فعلاً پشتیبانی نمی‌شوند.');
  const ffmpeg = await loadFFmpeg();
  const extension = (file.name.split('.').pop() || 'mp4').toLowerCase().replace(/[^a-z0-9]/g, '') || 'mp4';
  const inputName = 'archive-source.' + extension;
  const outputName = 'archive-optimized.mp4';
  try {
    await ffmpeg.writeFile(inputName, new Uint8Array(await file.arrayBuffer()));
    const sourceProbe = await probeVideo(ffmpeg, inputName);
    await verifyAudioDecode(ffmpeg, inputName, sourceProbe.hasAudio);
    const code = await ffmpeg.exec([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', inputName,
      '-map', '0:v:0', '-map', '0:a?',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19',
      '-fps_mode', 'passthrough',
      '-c:a', 'aac', '-b:a', '160k',
      '-movflags', '+faststart',
      '-metadata:s:v:0', 'rotate=0',
      '-map_metadata', '0',
      outputName,
    ]);
    if (code !== 0) throw new Error('تبدیل ویدئو به H.264 ناموفق بود؛ نسخه اصلی ذخیره نشد.');
    const data = await ffmpeg.readFile(outputName);
    if (!(data instanceof Uint8Array) || data.byteLength < 16 || new TextDecoder().decode(data.subarray(4, 8)) !== 'ftyp') {
      throw new Error('ساختار MP4 خروجی معتبر نیست؛ نسخه اصلی ذخیره نشد.');
    }
    if (data.byteLength >= file.size) throw new Error('فشرده‌سازی باعث کاهش حجم ویدئو نشد؛ نسخه اصلی ذخیره نشد.');
    const optimized = fileWithType(new Blob([new Uint8Array(data).buffer as ArrayBuffer], { type: 'video/mp4' }), file.name.replace(/\.[^.]+$/, '') + '.mp4', 'video/mp4');
    const outputMeta = await readVideoMetadata(optimized);
    if (outputMeta.width !== sourceMeta.width || outputMeta.height !== sourceMeta.height ||
        Math.abs(outputMeta.duration - sourceMeta.duration) > Math.max(0.5, sourceMeta.duration * 0.01)) {
      throw new Error('اعتبارسنجی ابعاد، جهت یا مدت ویدئوی فشرده‌شده ناموفق بود؛ نسخه اصلی ذخیره نشد.');
    }
    const outputProbe = await probeVideo(ffmpeg, outputName);
    if (outputProbe.frameCount !== sourceProbe.frameCount) {
      throw new Error('تعداد فریم‌های ویدئو پس از فشرده‌سازی تغییر کرده است؛ نسخه اصلی ذخیره نشد.');
    }
    if (outputProbe.hasAudio !== sourceProbe.hasAudio) {
      throw new Error('وجود یا نبود صدای ویدئو پس از فشرده‌سازی تغییر کرده است؛ نسخه اصلی ذخیره نشد.');
    }
    await verifyAudioDecode(ffmpeg, outputName, outputProbe.hasAudio);
    const sourceFps = sourceProbe.frameCount / sourceMeta.duration;
    const outputFps = outputProbe.frameCount / outputMeta.duration;
    if (!Number.isFinite(sourceFps) || !Number.isFinite(outputFps) ||
        Math.abs(outputFps - sourceFps) / Math.max(sourceFps, 0.001) > 0.005) {
      throw new Error('نرخ فریم ویدئو پس از فشرده‌سازی حفظ نشده است؛ نسخه اصلی ذخیره نشد.');
    }
    const ssim = await measureVideoSsim(ffmpeg, inputName, outputName);
    if (ssim < 0.96) throw new Error('کیفیت ویدئوی فشرده‌شده به حداقل SSIM برابر ۰٫۹۷ نرسید؛ نسخه اصلی ذخیره نشد.');
    return optimized;
  } finally {
    await Promise.all([inputName, outputName].map(name => ffmpeg.deleteFile(name).catch(() => {})));
  }
}
export async function optimizeCentralMediaFile(file: File, enabled: boolean): Promise<File> {
  // When the manager switch is OFF, preserve the existing upload path exactly:
  // do not inspect metadata, initialize FFmpeg, or impose compression-only limits.
  if (!enabled) return file;
  if (file.type.startsWith('video/')) {
    const sourceMeta = await readVideoMetadata(file);
    if (sourceMeta.duration > MAX_VIDEO_DURATION_SECONDS + 0.05) {
      throw new Error('مدت ویدئوی فشرده‌شده حداکثر باید ۶۰ ثانیه باشد.');
    }
    return optimizeVideo(file, sourceMeta);
  }
  if (file.type.startsWith('image/') || /\.(?:jpe?g|jpe|png|apng|webp|gif|avif|heic|heif|tiff?|bmp|svg|ico|jp2|j2k|jpx|jxl)$/i.test(file.name)) return optimizeImage(file);
  return file;
}
