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

function makeLogoTile(bitmap: ImageBitmap): HTMLCanvasElement {
  // Fit each official logo into the same 115×40 visual slot, then trim only
  // fully transparent padding. Keeping that padding made a nominal 5px gap
  // render as roughly 17px between the visible marks in the encoded video.
  const tile = document.createElement('canvas');
  tile.width = 115;
  tile.height = 40;
  const context = tile.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('ساخت نوار لوگو ممکن نشد');
  const scale = Math.min(115 / bitmap.width, 40 / bitmap.height);
  const width = bitmap.width * scale;
  const height = bitmap.height * scale;
  context.drawImage(bitmap, (115 - width) / 2, (40 - height) / 2, width, height);
  bitmap.close();

  const pixels = context.getImageData(0, 0, tile.width, tile.height).data;
  let minX = tile.width;
  let minY = tile.height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < tile.height; y++) {
    for (let x = 0; x < tile.width; x++) {
      if (pixels[(y * tile.width + x) * 4 + 3] === 0) continue;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  if (maxX < minX || maxY < minY) throw new Error('لوگوی رسمی خالی است');
  const trimmed = document.createElement('canvas');
  trimmed.width = maxX - minX + 1;
  trimmed.height = maxY - minY + 1;
  const trimmedContext = trimmed.getContext('2d');
  if (!trimmedContext) throw new Error('برش فضای شفاف لوگو ممکن نشد');
  trimmedContext.drawImage(tile, minX, minY, trimmed.width, trimmed.height, 0, 0, trimmed.width, trimmed.height);
  return trimmed;
}

async function createLogoStrip(): Promise<Blob> {
  const [mainLogo, organizationLogo] = await Promise.all([
    loadBitmap('/banke-rasane-logo.png'),
    loadOfficialOrganizationLogo(),
  ]);
  const first = makeLogoTile(mainLogo);
  const second = makeLogoTile(organizationLogo);
  // Scale the still-cover's 23px gap (190px logo slot) to this 115px slot.
  const gap = 20;
  const strip = document.createElement('canvas');
  strip.width = first.width + second.width + gap;
  strip.height = 40;
  const context = strip.getContext('2d');
  if (!context) throw new Error('ساخت نوار لوگو ممکن نشد');
  context.drawImage(first, 0, Math.round((40 - first.height) / 2));
  context.drawImage(second, first.width + gap, Math.round((40 - second.height) / 2));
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
    const filter = '[0:v]scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,setsar=1,fps=30,drawbox=x=8:y=8:w=iw-16:h=ih-16:color=0xD7B56D@0.96:t=4[base];[1:v]format=rgba[logos];[base][logos]overlay=x=(main_w-overlay_w)/2:y=main_h-overlay_h-36:shortest=1:format=auto[v]';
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
