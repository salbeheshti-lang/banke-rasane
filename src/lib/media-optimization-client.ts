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

function compareImageQuality(source: ImageBitmap, output: ImageBitmap): { psnr: number; alphaPreserved: boolean } {
  const maxDimension = 512;
  const scale = Math.min(1, maxDimension / Math.max(source.width, source.height));
  const width = Math.max(1, Math.round(source.width * scale));
  const height = Math.max(1, Math.round(source.height * scale));
  const pixels = (bitmap: ImageBitmap) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { alpha: true, willReadFrequently: true });
    if (!context) throw new Error('اندازه‌گیری کیفیت تصویر در این مرورگر در دسترس نیست.');
    context.drawImage(bitmap, 0, 0, width, height);
    return context.getImageData(0, 0, width, height).data;
  };
  const original = pixels(source);
  const compressed = pixels(output);
  let squaredError = 0;
  let weightedChannels = 0;
  let alphaMismatch = 0;
  let sourceHasTransparency = false;
  let outputHasTransparency = false;
  for (let i = 0; i < original.length; i += 4) {
    const sourceAlpha = original[i + 3];
    const outputAlpha = compressed[i + 3];
    if (sourceAlpha < 255) sourceHasTransparency = true;
    if (outputAlpha < 255) outputHasTransparency = true;
    if (Math.abs(sourceAlpha - outputAlpha) > 1) alphaMismatch++;
    const weight = sourceAlpha / 255;
    if (weight === 0) continue;
    for (let channel = 0; channel < 3; channel++) {
      const difference = original[i + channel] - compressed[i + channel];
      squaredError += difference * difference * weight;
      weightedChannels += weight;
    }
  }
  const mse = weightedChannels ? squaredError / weightedChannels : 0;
  const psnr = mse === 0 ? Number.POSITIVE_INFINITY : 10 * Math.log10((255 * 255) / mse);
  return {
    psnr,
    alphaPreserved: alphaMismatch === 0 && (!sourceHasTransparency || outputHasTransparency),
  };
}

async function optimizeImage(file: File): Promise<File> {
  const mime = file.type.split(';')[0].trim().toLowerCase();
  if (!['image/jpeg', 'image/png', 'image/webp', 'image/avif'].includes(mime)) {
    throw new Error('برای فشرده‌سازی امن، JPG، PNG، WebP و AVIF ثابت پشتیبانی می‌شوند. فایل متحرک را در حالت بهینه‌سازی بارگذاری نکنید؛ تصاویر ثابت AVIF در صورت پشتیبانی مرورگر تبدیل می‌شوند.');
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
    // WebP is already the permanent optimized storage format. Avoid repeatedly
    // re-encoding an existing WebP and rejecting it merely because a second
    // lossy pass cannot make it smaller.
    if (mime === 'image/webp') return fileWithType(file, file.name.replace(/\.[^.]+$/, '') + '.webp', 'image/webp');

    let output: Blob | null = null;
    let qualityFailure = false;
    // Mobile browsers were spending excessive CPU on ten full-resolution
    // encodes and 1024px quality comparisons. Try a short descending ladder,
    // compare at 512px, preserve full source dimensions, and keep the first
    // (highest-quality) WebP that is smaller than the source.
    for (const quality of [0.92, 0.86, 0.80, 0.74, 0.68, 0.62]) {
      const candidate = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/webp', quality));
      if (!candidate || candidate.type !== 'image/webp') continue;
      const check = await createImageBitmap(candidate);
      try {
        if (check.width !== bitmap.width || check.height !== bitmap.height) {
          throw new Error('اعتبارسنجی ابعاد تصویر فشرده‌شده ناموفق بود.');
        }
        const metrics = compareImageQuality(bitmap, check);
        if (!metrics.alphaPreserved) continue;
        if (metrics.psnr < 34.0) {
          qualityFailure = true;
          break;
        }
        if (candidate.size < file.size) {
          output = candidate;
          break;
        }
      } finally {
        check.close();
      }
    }
    if (!output) {
      throw new Error(qualityFailure
        ? 'جزئیات این تصویر اجازهٔ فشرده‌سازی با حداقل کیفیت قابل قبول را نمی‌دهد؛ تصویر با ابعاد اصلی دست‌نخورده باقی ماند.'
        : 'این تصویر در قالب فعلی به‌اندازه کافی فشرده است و نسخه WebP کوچک‌تری با همان ابعاد تولید نشد؛ فایل اصلی ذخیره نشد.');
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
    if (ssim < 0.96) throw new Error('کیفیت ویدئوی فشرده‌شده به حداقل SSIM برابر ۰٫۹۶ نرسید؛ نسخه اصلی ذخیره نشد.');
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
