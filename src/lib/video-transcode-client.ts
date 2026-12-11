'use client';

import type { FFmpeg } from '@ffmpeg/ffmpeg';

const MAX_INPUT_BYTES = 200 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 12 * 1024 * 1024;
const CORE_BASES = [
  '/api/ffmpeg',
  'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd',
  'https://unpkg.com/@ffmpeg/core@0.12.10/dist/umd',
];

let ffmpegPromise: Promise<FFmpeg> | null = null;

async function toBlobURL(url: string, type: string): Promise<string> {
  const response = await fetch(url, { mode: 'cors', cache: 'force-cache' });
  if (!response.ok) throw new Error('دریافت موتور تبدیل ویدئو ناموفق بود');
  return URL.createObjectURL(new Blob([await response.arrayBuffer()], { type }));
}

async function loadFFmpeg(): Promise<FFmpeg> {
  if (!ffmpegPromise) {
    ffmpegPromise = (async () => {
      const { FFmpeg } = await import('@ffmpeg/ffmpeg');
      const ffmpeg = new FFmpeg();
      let lastError: unknown;
      for (const base of CORE_BASES) {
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
      throw lastError instanceof Error ? lastError : new Error('موتور تبدیل ویدئو بارگذاری نشد');
    })().catch((error) => {
      ffmpegPromise = null;
      throw error;
    });
  }
  return ffmpegPromise;
}

async function loadBitmap(path: string): Promise<ImageBitmap> {
  const response = await fetch(path, { cache: 'force-cache' });
  if (!response.ok) throw new Error('لوگوی رسمی برای ساخت ویدئوی برندشده پیدا نشد');
  return createImageBitmap(await response.blob());
}

async function loadOfficialOrganizationLogo(): Promise<ImageBitmap> {
  // Use the exact same fixed official organization logo asset as the still
  // social cover. A configurable client logo here made the visible mark and
  // its transparent padding differ, despite identical outer slot dimensions.
  return loadBitmap('/client-logo-white.png');
}

function makeLogoSlot(bitmap: ImageBitmap): HTMLCanvasElement {
  // Match createBrandedCover() in the central Cloudflare publish route:
  // object-fit: contain inside an exact 115×40 logo box. Keep source
  // transparency intact so the visible mark has the same footprint as the cover.
  const slot = document.createElement('canvas');
  slot.width = 115;
  slot.height = 40;
  const context = slot.getContext('2d');
  if (!context) throw new Error('آماده‌سازی لوگوی رسمی ممکن نشد');
  const scale = Math.min(115 / bitmap.width, 40 / bitmap.height);
  const width = bitmap.width * scale;
  const height = bitmap.height * scale;
  context.drawImage(bitmap, (115 - width) / 2, (40 - height) / 2, width, height);
  bitmap.close();
  return slot;
}

async function createLogoStrip(): Promise<Blob> {
  const [mainLogo, organizationLogo] = await Promise.all([
    loadBitmap('/banke-rasane-logo.png'),
    loadOfficialOrganizationLogo(),
  ]);
  const first = makeLogoSlot(mainLogo);
  const second = makeLogoSlot(organizationLogo);
  // Identical to the central still-cover lockup: two 115×40 slots and a 16px gap.
  const gap = 16;
  const strip = document.createElement('canvas');
  strip.width = 115 + 115 + gap;
  strip.height = 40;
  const context = strip.getContext('2d');
  if (!context) throw new Error('ساخت نوار لوگو ممکن نشد');
  context.drawImage(first, 0, 0);
  context.drawImage(second, 115 + gap, 0);
  return new Promise((resolve, reject) => {
    strip.toBlob((blob) => blob ? resolve(blob) : reject(new Error('تولید لوگوی ویدئو ناموفق بود')), 'image/png');
  });
}

export async function transcodeAndBrandSocialVideo(
  file: File,
  start: number,
  end: number,
  onProgress?: (percent: number) => void,
): Promise<File> {
  if (!(file instanceof File) || file.size <= 0 || file.size > MAX_INPUT_BYTES) {
    throw new Error('حجم ویدئوی ورودی باید کمتر از ۲۰۰ مگابایت باشد');
  }
  const duration = end - start;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || duration <= 0 || duration > 30) {
    throw new Error('مدت کلیپ باید بیشتر از صفر و حداکثر ۳۰ ثانیه باشد');
  }

  const ffmpeg = await loadFFmpeg();
  const extension = (file.name.split('.').pop() || 'mp4').toLowerCase().replace(/[^a-z0-9]/g, '') || 'mp4';
  const inputName = 'source.' + extension;
  const logoName = 'official-logo-strip.png';
  const outputName = 'bankresaneh-social.mp4';
  const progressHandler = ({ progress }: { progress: number }) => onProgress?.(Math.max(0, Math.min(100, Math.round(progress * 100))));
  ffmpeg.on('progress', progressHandler);

  try {
    const logoStrip = await createLogoStrip();
    await ffmpeg.writeFile(inputName, new Uint8Array(await file.arrayBuffer()));
    await ffmpeg.writeFile(logoName, new Uint8Array(await logoStrip.arrayBuffer()));
    const filter = '[0:v]scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,setsar=1,fps=30,drawbox=x=8:y=8:w=iw-16:h=ih-16:color=0xD7B56D@0.96:t=4[base];[base][1:v]overlay=x=(main_w-overlay_w)/2:y=main_h-overlay_h-18:shortest=1:format=auto[v]';
    const exitCode = await ffmpeg.exec([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-ss', start.toFixed(3), '-noautorotate', '-i', inputName,
      '-loop', '1', '-framerate', '30', '-i', logoName,
      '-t', duration.toFixed(3),
      '-filter_complex', filter,
      '-map', '[v]', '-map', '0:a?',
      '-map_metadata', '-1',
      '-c:v', 'libx264', '-preset', 'veryfast',
      '-b:v', '1400k', '-maxrate', '1600k', '-bufsize', '2800k',
      '-s:v', '1280x720', '-aspect:v', '16:9', '-r:v', '30',
      '-metadata:s:v:0', 'rotate=0', '-metadata', 'comment=bankresaneh-social-v1', '-pix_fmt', 'yuv420p', '-profile:v', 'baseline', '-level:v', '3.1',
      '-c:a', 'aac', '-b:a', '96k', '-ac', '2',
      '-movflags', '+faststart', '-shortest', '-f', 'mp4', outputName,
    ]);
    if (exitCode !== 0) throw new Error('تبدیل ویدئو به MP4 برندشده ناموفق بود');
    const data = await ffmpeg.readFile(outputName);
    if (!(data instanceof Uint8Array) || data.byteLength < 12) throw new Error('فایل MP4 خروجی معتبر نیست');
    if (new TextDecoder().decode(data.subarray(4, 8)) !== 'ftyp') throw new Error('ساختار MP4 خروجی معتبر نیست');
    if (data.byteLength > MAX_OUTPUT_BYTES) throw new Error('حجم ویدئوی خروجی بیش از ۱۲ مگابایت است؛ بازه کوتاه‌تری انتخاب کنید');
    const bytes = new Uint8Array(data);
    return new File([bytes.buffer as ArrayBuffer], 'bankresaneh-social.mp4', {
      type: 'video/mp4',
      lastModified: Date.now(),
    });
  } finally {
    ffmpeg.off('progress', progressHandler);
    await Promise.all([inputName, logoName, outputName].map(name => ffmpeg.deleteFile(name).catch(() => {})));
  }
}
