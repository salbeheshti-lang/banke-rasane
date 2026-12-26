'use client';

import type { FFmpeg } from '@ffmpeg/ffmpeg';

const MAX_INPUT_BYTES = 200 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_CLIP_SECONDS = 30;
const CORE_BASES = [
  '/api/ffmpeg',
  'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd',
  'https://unpkg.com/@ffmpeg/core@0.12.10/dist/umd',
];

let ffmpegPromise: Promise<FFmpeg> | null = null;

async function toBlobURL(url: string, type: string): Promise<string> {
  const response = await fetch(url, { mode: 'cors', cache: 'force-cache', signal: AbortSignal.timeout(20_000) });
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

async function loadOrganizationLogo(): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => image.naturalWidth > 0 ? resolve(image) : reject(new Error('لوگوی سازمان معتبر نیست'));
    image.onerror = () => reject(new Error('لوگوی رسمی سازمان برای ساخت ویدئو پیدا نشد'));
    image.src = '/client-logo-white.png';
  });
}

async function readEncodedVideoDuration(file: File): Promise<number> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    const timeout = window.setTimeout(() => finish(new Error('بررسی مدت ویدئوی خروجی بیش از حد طول کشید')), 10_000);
    const cleanup = () => {
      window.clearTimeout(timeout);
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
    };
    const finish = (error?: Error) => {
      const duration = video.duration;
      cleanup();
      if (error) reject(error);
      else if (!Number.isFinite(duration) || duration <= 0) reject(new Error('مدت واقعی فایل خروجی قابل تأیید نیست'));
      else resolve(duration);
    };
    video.preload = 'metadata';
    video.onloadedmetadata = () => finish();
    video.onerror = () => finish(new Error('خواندن مدت واقعی فایل MP4 خروجی ناموفق بود'));
    video.src = url;
  });
}

async function loadVideoAppLogo(): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => image.naturalWidth > 0 ? resolve(image) : reject(new Error('لوگوی بانک رسانه معتبر نیست'));
    image.onerror = () => reject(new Error('لوگوی بانک رسانه برای ساخت ویدئو پیدا نشد'));
    image.src = '/banke-rasane-logo.png';
  });
}

/** Video-only branding: two independent official marks, side by side at bottom centre. */
function getVisibleLogoBounds(logo: HTMLImageElement) {
  const scan = document.createElement('canvas');
  scan.width = logo.naturalWidth;
  scan.height = logo.naturalHeight;
  const scanContext = scan.getContext('2d', { willReadFrequently: true });
  if (!scanContext) throw new Error('خواندن محدودهٔ لوگوی رسمی ممکن نشد');
  scanContext.drawImage(logo, 0, 0);
  const { data, width, height } = scanContext.getImageData(0, 0, scan.width, scan.height);
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (data[(y * width + x) * 4 + 3] > 8) {
      minX = Math.min(minX, x); minY = Math.min(minY, y);
      maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
    }
  }
  if (maxX < minX || maxY < minY) throw new Error('لوگوی رسمی کاملاً شفاف است');
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

/** Video-only branding: trim transparent source margins and join visible marks edge-to-edge. */
async function createLogoStrip(): Promise<Blob> {
  const [appLogo, organizationLogo] = await Promise.all([loadVideoAppLogo(), loadOrganizationLogo()]);
  const width = 1280;
  const height = 720;
  const maxLogoWidth = 150;
  const maxLogoHeight = 54;
  const bottom = 18;
  const appBounds = getVisibleLogoBounds(appLogo);
  const orgBounds = getVisibleLogoBounds(organizationLogo);
  const appScale = Math.min(maxLogoWidth / appBounds.width, maxLogoHeight / appBounds.height);
  const orgScale = Math.min(maxLogoWidth / orgBounds.width, maxLogoHeight / orgBounds.height);
  const appWidth = appBounds.width * appScale;
  const orgWidth = orgBounds.width * orgScale;
  const appHeight = appBounds.height * appScale;
  const orgHeight = orgBounds.height * orgScale;
  const rowHeight = Math.max(appHeight, orgHeight);
  const opticalOverlap = 0;
  const left = (width - appWidth - orgWidth + opticalOverlap) / 2;
  const top = height - bottom - rowHeight;
  const lockup = document.createElement('canvas');
  lockup.width = width;
  lockup.height = height;
  const ctx = lockup.getContext('2d');
  if (!ctx) throw new Error('آماده‌سازی لوگوهای ویدئو ممکن نشد');
  ctx.drawImage(appLogo, appBounds.x, appBounds.y, appBounds.width, appBounds.height,
    left, top + (rowHeight - appHeight) / 2, appWidth, appHeight);
  ctx.drawImage(organizationLogo, orgBounds.x, orgBounds.y, orgBounds.width, orgBounds.height,
    left + appWidth, top + (rowHeight - orgHeight) / 2, orgWidth, orgHeight);
  return new Promise((resolve, reject) => {
    lockup.toBlob((blob) => blob ? resolve(blob) : reject(new Error('تولید لوگوی ویدئو ناموفق بود')), 'image/png');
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
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || duration <= 0 || duration > MAX_CLIP_SECONDS) {
    throw new Error('مدت کلیپ باید بیشتر از صفر و حداکثر ۳۰ ثانیه باشد');
  }

  const ffmpeg = await loadFFmpeg();
  const extension = (file.name.split('.').pop() || 'mp4').toLowerCase().replace(/[^a-z0-9]/g, '') || 'mp4';
  const inputName = 'source.' + extension;
  const logoName = 'official-logo-strip.png';
  const outputName = 'bankresaneh-social.mp4';
  onProgress?.(1);
  const progressHandler = ({ progress }: { progress: number }) => onProgress?.(Math.max(1, Math.min(96, 4 + Math.round(progress * 92))));
  ffmpeg.on('progress', progressHandler);

  try {
    const logoStrip = await createLogoStrip();
    onProgress?.(3);
    await ffmpeg.writeFile(inputName, new Uint8Array(await file.arrayBuffer()));
    await ffmpeg.writeFile(logoName, new Uint8Array(await logoStrip.arrayBuffer()));
    onProgress?.(4);
    const filter = '[0:v]scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,setsar=1,fps=30,drawbox=x=iw*0.0073:y=ih*0.013:w=iw*0.9854:h=ih*0.974:color=0xD6AE52@1:t=4[base];[base][1:v]overlay=x=0:y=0:shortest=1:format=auto[v]';
    let timeoutId: number | undefined;
    const encodePromise = ffmpeg.exec([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-ss', start.toFixed(3), '-t', duration.toFixed(3), '-noautorotate', '-i', inputName,
      '-loop', '1', '-framerate', '30', '-i', logoName,
      '-t', duration.toFixed(3),
      '-filter_complex', filter,
      '-map', '[v]', '-map', '0:a?',
      '-map_metadata', '-1',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1',
      '-b:v', '1500k', '-maxrate', '1700k', '-bufsize', '3000k',
      '-s:v', '1280x720', '-aspect:v', '16:9', '-r:v', '30',
      '-metadata:s:v:0', 'rotate=0', '-metadata', 'comment=bankresaneh-social-v1', '-pix_fmt', 'yuv420p', '-profile:v', 'baseline', '-level:v', '3.1',
      '-c:a', 'aac', '-b:a', '96k', '-ac', '2',
      '-movflags', '+faststart', '-shortest', '-f', 'mp4', outputName,
    ]);
    const timeoutPromise = new Promise<number>((_, reject) => {
      timeoutId = window.setTimeout(() => {
        ffmpeg.terminate();
        ffmpegPromise = null;
        reject(new Error('پردازش ویدئو بیش از ۴ دقیقه طول کشید و برای جلوگیری از انتظار بی‌پایان متوقف شد؛ لطفاً کلیپ کوتاه‌تر یا فایل سبک‌تری انتخاب کنید.'));
      }, 240_000);
    });
    let exitCode: number;
    try { exitCode = await Promise.race([encodePromise, timeoutPromise]); }
    finally { if (timeoutId !== undefined) window.clearTimeout(timeoutId); }
    if (exitCode !== 0) throw new Error('تبدیل ویدئو به MP4 برندشده ناموفق بود');
    onProgress?.(97);
    const data = await ffmpeg.readFile(outputName);
    if (!(data instanceof Uint8Array) || data.byteLength < 12) throw new Error('فایل MP4 خروجی معتبر نیست');
    if (new TextDecoder().decode(data.subarray(4, 8)) !== 'ftyp') throw new Error('ساختار MP4 خروجی معتبر نیست');
    if (data.byteLength > MAX_OUTPUT_BYTES) throw new Error('حجم ویدئوی خروجی بیش از ۱۶ مگابایت است؛ بازه کوتاه‌تری انتخاب کنید');
    const bytes = new Uint8Array(data);
    const outputFile = new File([bytes.buffer as ArrayBuffer], 'bankresaneh-social.mp4', {
      type: 'video/mp4',
      lastModified: Date.now(),
    });
    const actualDuration = await readEncodedVideoDuration(outputFile);
    if (Math.abs(actualDuration - duration) > 0.15 || actualDuration > MAX_CLIP_SECONDS + 0.15) {
      throw new Error(`مدت واقعی خروجی (${actualDuration.toFixed(1)} ثانیه) با بازهٔ انتخاب‌شده (${duration.toFixed(1)} ثانیه) برابر نیست؛ فایل ذخیره نشد.`);
    }
    onProgress?.(100);
    return outputFile;
  } finally {
    ffmpeg.off('progress', progressHandler);
    await Promise.all([inputName, logoName, outputName].map(name => ffmpeg.deleteFile(name).catch(() => {})));
  }
}
