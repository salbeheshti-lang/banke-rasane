'use client';

import type { FFmpeg } from '@ffmpeg/ffmpeg';

const MAX_VIDEO_INPUT_BYTES = 200 * 1024 * 1024;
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
  if (mime === 'image/gif') return true;
  if (mime === 'image/png') {
    for (let i = 8; i + 4 <= bytes.length;) {
      const length = new DataView(bytes.buffer, bytes.byteOffset + i, 4).getUint32(0);
      if (ascii(i + 4, i + 8) === 'acTL') return true;
      i += 12 + length;
      if (length > bytes.length || i > bytes.length) break;
    }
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

async function optimizeImage(file: File): Promise<File> {
  const mime = file.type.split(';')[0].trim().toLowerCase();
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) {
    throw new Error('برای فشرده‌سازی امن، فعلاً فقط JPG، PNG و WebP ثابت پشتیبانی می‌شوند. فایل متحرک یا AVIF را پس از تکمیل مسیر سازگار بارگذاری کنید.');
  }
  const source = new Uint8Array(await file.arrayBuffer());
  if (hasAnimatedImageMarkers(source, mime)) {
    throw new Error('تصویر متحرک شناسایی شد؛ برای جلوگیری از حذف فریم‌ها، این فایل در حالت بهینه‌سازی ذخیره نمی‌شود.');
  }
  const bitmap = await createImageBitmap(file);
  try {
    if (!bitmap.width || !bitmap.height) throw new Error('ابعاد تصویر معتبر نیست.');
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext('2d', { alpha: true });
    if (!context) throw new Error('پردازش تصویر در این مرورگر در دسترس نیست.');
    context.drawImage(bitmap, 0, 0);
    let output: Blob | null = null;
    for (const quality of [0.96, 0.94, 0.92]) {
      output = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/webp', quality));
      if (output && output.size < file.size) break;
    }
    if (!output || output.type !== 'image/webp' || output.size >= file.size) {
      throw new Error('کاهش حجم تصویر با حفظ ابعاد و کیفیت قابل قبول ممکن نشد؛ فایل اصلی ذخیره نشد.');
    }
    const check = await createImageBitmap(output);
    try {
      if (check.width !== bitmap.width || check.height !== bitmap.height) {
        throw new Error('اعتبارسنجی ابعاد تصویر فشرده‌شده ناموفق بود.');
      }
    } finally {
      check.close();
    }
    return fileWithType(output, file.name.replace(/\.[^.]+$/, '') + '.webp', 'image/webp');
  } finally {
    bitmap.close();
  }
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

async function optimizeVideo(file: File): Promise<File> {
  if (!file.type.startsWith('video/')) throw new Error('نوع فایل ویدئو معتبر نیست.');
  if (file.size > MAX_VIDEO_INPUT_BYTES) throw new Error('برای جلوگیری از مصرف بیش از حد حافظه، ویدئوهای بالاتر از ۲۰۰ مگابایت فعلاً پشتیبانی نمی‌شوند.');
  const sourceMeta = await readVideoMetadata(file);
  const ffmpeg = await loadFFmpeg();
  const extension = (file.name.split('.').pop() || 'mp4').toLowerCase().replace(/[^a-z0-9]/g, '') || 'mp4';
  const inputName = 'archive-source.' + extension;
  const outputName = 'archive-optimized.mp4';
  try {
    await ffmpeg.writeFile(inputName, new Uint8Array(await file.arrayBuffer()));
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
      throw new Error('اعتبارسنجی ابعاد یا مدت ویدئوی فشرده‌شده ناموفق بود؛ نسخه اصلی ذخیره نشد.');
    }
    return optimized;
  } finally {
    await Promise.all([inputName, outputName].map(name => ffmpeg.deleteFile(name).catch(() => {})));
  }
}

export async function optimizeCentralMediaFile(file: File, enabled: boolean): Promise<File> {
  if (!enabled) return file;
  if (file.type.startsWith('image/')) return optimizeImage(file);
  if (file.type.startsWith('video/')) return optimizeVideo(file);
  return file;
}
