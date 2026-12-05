import { NextRequest, NextResponse } from 'next/server';
import { gatePermission } from '@/lib/server-auth';
import { splitTelegramText, TELEGRAM_MESSAGE_LIMIT } from '@/lib/social-post-text';

export const runtime = 'nodejs';

// Both Telegram and Bale expose a Telegram-shaped Bot API:
//   Telegram: https://api.telegram.org/bot<TOKEN>/<method>
//   Bale:     https://tapi.bale.ai/bot<TOKEN>/<method>
const API_BASE: Record<string, string> = {
  telegram: 'https://api.telegram.org',
  bale: 'https://tapi.bale.ai',
};

interface PublishBody {
  platform: 'telegram' | 'bale';
  token: string;
  chatId: string;
  text: string;
  imageUrl?: string; // remote URL or optimized data URL for a program image
  videoUrl?: string; // direct HTTPS MP4 URL OR an MP4 data URL from the FFmpeg clip editor
}

function isDirectVideoUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && /\.mp4$/i.test(url.pathname);
  } catch {
    return false;
  }
}

function parseImageDataUrl(value: string): { mime: string; bytes: Buffer; extension: string } | null {
  const match = value.match(/^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=\r\n]+)$/i);
  if (!match) return null;
  const mime = match[1].toLowerCase();
  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length || bytes.length > 5 * 1024 * 1024) return null;
  const extension = mime === 'image/jpeg' ? 'jpg' : mime.split('/')[1];
  return { mime, bytes, extension };
}

// Only server-transcoded MP4 data URLs are accepted for publication.
function parseVideoDataUrl(value: string): { mime: string; bytes: Buffer; extension: string } | null {
  const match = value.match(/^data:(video\/mp4);base64,([A-Za-z0-9+/=\r\n]+)$/i);
  if (!match) return null;
  const mime = match[1].toLowerCase();
  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length || bytes.length > 8 * 1024 * 1024) return null;
  if (bytes.length < 12 || bytes.subarray(4, 8).toString('ascii') !== 'ftyp') return null;
  const extension = 'mp4';
  return { mime, bytes, extension };
}

export async function POST(request: NextRequest) {
  // Bot credentials and direct publishing are restricted to administrators.
  // Editors may export reports, but must never be able to submit or verify
  // a Bale/Telegram bot token through this endpoint.
  const gate = await gatePermission(request, 'manage_settings');
  if (!gate.ok) {
    const error = gate.status === 401
      ? 'احراز هویت لازم است'
      : gate.status === 503
        ? 'سرویس احراز هویت موقتاً در دسترس نیست؛ چند لحظه بعد دوباره تلاش کنید'
        : 'دسترسی غیرمجاز — مدیریت ربات انتشار فقط برای مدیران مجاز است';
    return NextResponse.json({ ok: false, error }, { status: gate.status });
  }
  // A configurable permission alone is not sufficient here: only an actual
  // administrator or the designated super-admin may handle bot credentials.
  if (gate.user.role !== 'admin' && !gate.user.isSuperAdmin) {
    return NextResponse.json(
      { ok: false, error: 'دسترسی غیرمجاز — فقط مدیران می‌توانند تنظیمات ربات انتشار را مدیریت کنند' },
      { status: 403 }
    );
  }
  const user = gate.user;
  try {
    const body = (await request.json()) as PublishBody & { verify?: boolean };
    const { platform, token, chatId, text, imageUrl } = body;

    // Basic validation — never echo the token back in errors.
    if (!platform || !API_BASE[platform]) {
      return NextResponse.json({ ok: false, error: 'پلتفرم نامعتبر است' }, { status: 400 });
    }
    if (!token || !/^[0-9]+:[A-Za-z0-9_-]{20,}$/.test(token)) {
      return NextResponse.json({ ok: false, error: 'توکن ربات نامعتبر است' }, { status: 400 });
    }

    // VERIFY MODE: if body.verify is true, just check the bot token is valid
    // via getMe (no message sent). This replaces the old unauthenticated GET
    // endpoint that accepted the token via query string.
    if (body.verify === true) {
      const res = await fetch(`${API_BASE[platform]}/bot${token}/getMe`, { signal: AbortSignal.timeout(15000) });
      const data = await res.json();
      if (!data.ok) {
        return NextResponse.json({ ok: false, error: data.description || 'توکن نامعتبر' }, { status: 502 });
      }
      return NextResponse.json({
        ok: true,
        bot: { id: data.result.id, username: data.result.username, first_name: data.result.first_name },
      });
    }

    if (!chatId) {
      return NextResponse.json({ ok: false, error: 'شناسهٔ مقصد (Chat ID) الزامی است' }, { status: 400 });
    }
    if (!text && !imageUrl && !body.videoUrl) {
      return NextResponse.json({ ok: false, error: 'متن، تصویر یا ویدئوی پست الزامی است' }, { status: 400 });
    }

    const base = API_BASE[platform];
    const rawText = typeof text === 'string' ? text : '';
    // Telegram/Bale hard limits: 1024 characters on a media caption, 4096 on
    // a standalone message. Instead of forcing the operator to trim the full
    // programme dossier, long text is split transparently: the media carries
    // the first caption-sized slice and the remainder is delivered as
    // follow-up text messages immediately after it — every character sent,
    // nothing silently truncated.
    const { caption, remainderChunks } = splitTelegramText(rawText);
    const MAX_FOLLOW_UP_MESSAGES = 8;
    if (remainderChunks.length > MAX_FOLLOW_UP_MESSAGES) {
      return NextResponse.json({ ok: false, error: 'متن پست بیش از حد طولانی است؛ لطفاً متن را کوتاه‌تر کنید' }, { status: 400 });
    }
    // Deliver the text that did not fit on the media as ordered follow-up
    // messages. Sequential sends keep the channel reading order intact.
    const sendFollowUps = async (): Promise<{ ok: boolean; messageIds: number[]; error?: string }> => {
      const ids: number[] = [];
      for (const chunk of remainderChunks) {
        const res = await fetch(`${base}/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, text: chunk }),
          signal: AbortSignal.timeout(20000),
        });
        const data = await res.json().catch(() => ({}));
        if (!data.ok) {
          return { ok: false, messageIds: ids, error: data.description || 'ارسال ادامهٔ متن ناموفق بود' };
        }
        if (typeof data.result?.message_id === 'number') ids.push(data.result.message_id);
      }
      return { ok: true, messageIds: ids };
    };
    const hasVideo = typeof body.videoUrl === 'string' && body.videoUrl.length > 0;
    // Early guard: accept only a direct HTTPS MP4 or the server-transcoded MP4
    // data URL. Browser-native WebM and streaming-page links are not publishable.
    if (hasVideo && !body.videoUrl!.startsWith('data:video/') && !isDirectVideoUrl(body.videoUrl!)) {
      return NextResponse.json({ ok: false, error: 'ویدئو باید فایل MP4 مستقیم یا خروجی MP4 ویرایشگر باشد؛ ابتدا فرمت‌های دیگر را با ویرایشگر به MP4 تبدیل کنید.' }, { status: 400 });
    }
    if (hasVideo && body.videoUrl!.startsWith('data:video/') && !parseVideoDataUrl(body.videoUrl!)) {
      return NextResponse.json({ ok: false, error: 'خروجی ویدئوی داخلی معتبر نیست؛ دوباره با ویرایشگر خروجی MP4 بگیرید.' }, { status: 400 });
    }
    const hasImage = typeof imageUrl === 'string' && imageUrl.length > 0;
    let imageData: ReturnType<typeof parseImageDataUrl> = null;
    if (hasImage) {
      if (imageUrl!.startsWith('data:')) {
        imageData = parseImageDataUrl(imageUrl!);
        if (!imageData) {
          return NextResponse.json({ ok: false, error: 'تصویر ذخیره‌شده معتبر نیست یا حجم آن از ۵ مگابایت بیشتر است' }, { status: 400 });
        }
      } else {
        try {
          const parsedImage = new URL(imageUrl!);
          if (parsedImage.protocol !== 'https:' || parsedImage.username || parsedImage.password) throw new Error('invalid');
        } catch {
          return NextResponse.json({ ok: false, error: 'لینک تصویر باید HTTPS معتبر یا تصویر ذخیره‌شدهٔ داخلی باشد' }, { status: 400 });
        }
      }
    }
    // When both the composed cover and the program video exist, publish one
    // ordered album. The album order mirrors the client preview exactly:
    // the cinematic 16:9 cover is the first slide and the program video is
    // always the second slide. The caption rides on the cover slide.
    if (hasVideo && hasImage) {
      // Parse the video early so we know whether it is an uploadable data URL
      // (clip from the editor) or a remote HTTPS URL.
      const videoData = body.videoUrl!.startsWith('data:video/') ? parseVideoDataUrl(body.videoUrl!) : null;
      const videoRemote = !videoData && isDirectVideoUrl(body.videoUrl!) ? body.videoUrl : null;
      const videoMediaRef = videoData ? 'attach://program_clip' : videoRemote;
      const photoMediaRef = imageData ? 'attach://program_cover' : imageUrl;
      const media = [
        { type: 'photo', media: photoMediaRef, ...(caption ? { caption } : {}) },
        { type: 'video', media: videoMediaRef },
      ];
      let tgRes: Response;
      if (imageData || videoData) {
        const form = new FormData();
        form.set('chat_id', chatId);
        form.set('media', JSON.stringify(media));
        if (videoData) {
          form.set('program_clip', new Blob([videoData.bytes.buffer.slice(videoData.bytes.byteOffset, videoData.bytes.byteOffset + videoData.bytes.byteLength) as ArrayBuffer], { type: videoData.mime }), `program-clip.${videoData.extension}`);
        }
        if (imageData) {
          form.set('program_cover', new Blob([imageData.bytes.buffer.slice(imageData.bytes.byteOffset, imageData.bytes.byteOffset + imageData.bytes.byteLength) as ArrayBuffer], { type: imageData.mime }), `program-cover.${imageData.extension}`);
        }
        tgRes = await fetch(`${base}/bot${token}/sendMediaGroup`, {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(120000),
        });
      } else {
        tgRes = await fetch(`${base}/bot${token}/sendMediaGroup`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, media }),
          signal: AbortSignal.timeout(120000),
        });
      }
      const tgData = await tgRes.json().catch(() => ({}));
      if (!tgData.ok) {
        return NextResponse.json({ ok: false, error: tgData.description || 'ارسال آلبوم ویدئو و تصویر ناموفق بود؛ هیچ پیام جداگانه‌ای ارسال نشد' }, { status: 502 });
      }
      // The album is live — deliver the rest of the dossier after it. A
      // follow-up failure is reported as a warning, never as a total failure:
      // the media (and any earlier follow-ups) are already in the channel.
      const followUp = await sendFollowUps();
      return NextResponse.json({
        ok: true,
        method: 'sendMediaGroup',
        messageIds: [
          ...(Array.isArray(tgData.result) ? tgData.result.map((item: any) => item.message_id) : []),
          ...followUp.messageIds,
        ],
        followUpMessages: remainderChunks.length,
        ...(followUp.ok ? {} : { warning: followUp.error }),
      });
    }

    if (hasVideo) {
      const videoDataUrl = body.videoUrl && body.videoUrl.startsWith('data:video/') ? parseVideoDataUrl(body.videoUrl) : null;
      const videoRemoteUrl = body.videoUrl && isDirectVideoUrl(body.videoUrl) ? body.videoUrl : null;
      if (!videoDataUrl && !videoRemoteUrl) {
        return NextResponse.json({ ok: false, error: 'ویدئو باید لینک مستقیم HTTPS به فایل MP4 یا خروجی MP4 ویرایشگر باشد.' }, { status: 400 });
      }
      let tgRes: Response;
      if (videoDataUrl) {
        // Upload only the validated H.264/AAC MP4 bytes produced by FFmpeg.
        const form = new FormData();
        form.set('chat_id', chatId);
        form.set('video', new Blob([videoDataUrl.bytes.buffer.slice(videoDataUrl.bytes.byteOffset, videoDataUrl.bytes.byteOffset + videoDataUrl.bytes.byteLength) as ArrayBuffer], { type: videoDataUrl.mime }), `program-clip.${videoDataUrl.extension}`);
        if (caption) form.set('caption', caption);
        tgRes = await fetch(`${base}/bot${token}/sendVideo`, {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(120000),
        });
      } else {
        tgRes = await fetch(`${base}/bot${token}/sendVideo`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, video: videoRemoteUrl, ...(caption ? { caption } : {}) }),
          signal: AbortSignal.timeout(120000),
        });
      }
      const tgData = await tgRes.json().catch(() => ({}));
      if (!tgData.ok) {
        return NextResponse.json({ ok: false, error: tgData.description || 'ارسال ویدئو ناموفق بود' }, { status: 502 });
      }
      const followUp = await sendFollowUps();
      return NextResponse.json({
        ok: true,
        method: 'sendVideo',
        messageId: tgData.result?.message_id,
        messageIds: [tgData.result?.message_id, ...followUp.messageIds].filter((id): id is number => typeof id === 'number'),
        followUpMessages: remainderChunks.length,
        ...(followUp.ok ? {} : { warning: followUp.error }),
      });
    }

    if (hasImage) {
      let tgRes: Response;
      if (imageData) {
        const form = new FormData();
        form.set('chat_id', chatId);
        form.set('photo', new Blob([imageData.bytes.buffer.slice(imageData.bytes.byteOffset, imageData.bytes.byteOffset + imageData.bytes.byteLength) as ArrayBuffer], { type: imageData.mime }), `program-image.${imageData.extension}`);
        if (caption) form.set('caption', caption);
        tgRes = await fetch(`${base}/bot${token}/sendPhoto`, {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(60000),
        });
      } else {
        tgRes = await fetch(`${base}/bot${token}/sendPhoto`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, photo: imageUrl, ...(caption ? { caption } : {}) }),
          signal: AbortSignal.timeout(60000),
        });
      }
      const tgData = await tgRes.json().catch(() => ({}));
      if (!tgData.ok) {
        return NextResponse.json({ ok: false, error: tgData.description || 'ارسال تصویر ناموفق بود' }, { status: 502 });
      }
      const followUp = await sendFollowUps();
      return NextResponse.json({
        ok: true,
        method: 'sendPhoto',
        messageId: tgData.result?.message_id,
        messageIds: [tgData.result?.message_id, ...followUp.messageIds].filter((id): id is number => typeof id === 'number'),
        followUpMessages: remainderChunks.length,
        ...(followUp.ok ? {} : { warning: followUp.error }),
      });
    }

    // Text-only post: send the full dossier as ordered messages of up to
    // 4096 characters each — re-split at message size since no media caption
    // is involved, so caption + chunks together carry the complete text.
    const textSplit = splitTelegramText(rawText, TELEGRAM_MESSAGE_LIMIT, TELEGRAM_MESSAGE_LIMIT);
    const textPieces = [textSplit.caption, ...textSplit.remainderChunks].filter((piece) => piece.length > 0);
    const sentIds: number[] = [];
    for (const piece of textPieces) {
      const tgRes = await fetch(`${base}/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text: piece }),
        signal: AbortSignal.timeout(20000),
      });
      const tgData = await tgRes.json().catch(() => ({}));
      if (!tgData.ok) {
        if (!sentIds.length) {
          return NextResponse.json({ ok: false, error: tgData.description || 'ارسال پیام ناموفق بود' }, { status: 502 });
        }
        return NextResponse.json({ ok: true, method: 'sendMessage', messageIds: sentIds, followUpMessages: sentIds.length - 1, warning: tgData.description || 'ارسال ادامهٔ متن ناموفق بود' });
      }
      if (typeof tgData.result?.message_id === 'number') sentIds.push(tgData.result.message_id);
    }
    return NextResponse.json({ ok: true, method: 'sendMessage', messageIds: sentIds, followUpMessages: Math.max(0, sentIds.length - 1) });
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: 'خطای سرور هنگام ارسال' },
      { status: 500 }
    );
  }
}

// NOTE: the original GET handler (which accepted the bot token via query
// string) is intentionally REMOVED. The frontend now uses POST with a
// JSON body for bot verification (see handleVerifyBot in page.tsx).
// This eliminates the token-in-URL leak vector (tokens in URLs get
// logged by proxies, server access logs, and browser history).
//
// If a GET is still needed in the future, it should:
//   1. Require authentication (requirePermission).
//   2. NOT accept the token via query string — use a header or POST body.
