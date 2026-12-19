import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function fail(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store, private' } });
}

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('Unauthorized', 401);

  let body: unknown;
  try { body = await request.json(); } catch { return fail('درخواست نامعتبر است', 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('درخواست نامعتبر است', 400);
  const input = body as Record<string, unknown>;
  if (Object.keys(input).some(key => !['platform', 'token'].includes(key))) return fail('فقط پلتفرم و توکن ربات پذیرفته می‌شود', 400);
  const platform = String(input.platform || '');
  const token = String(input.token || '').trim();
  if (!['telegram', 'bale'].includes(platform) || !/^[0-9]+:[A-Za-z0-9_-]{20,}$/.test(token)) {
    return fail('ابتدا پلتفرم و توکن معتبر ربات را وارد کنید', 400);
  }

  const now = Math.floor(Date.now() / 1000);
  const windowStart = Math.floor(now / 60) * 60;
  const rateLimitResult = await db.prepare(`INSERT INTO social_discovery_rate_limits (user_id, window_start, window_count)
    VALUES (?, ?, 1)
    ON CONFLICT(user_id) DO UPDATE SET
      window_start = excluded.window_start,
      window_count = CASE WHEN social_discovery_rate_limits.window_start = excluded.window_start
        THEN social_discovery_rate_limits.window_count + 1 ELSE 1 END
    WHERE social_discovery_rate_limits.window_start <> excluded.window_start
       OR social_discovery_rate_limits.window_count < 5
    RETURNING window_count`).bind(user.id, windowStart).first<{ window_count: number }>();
  if (!rateLimitResult) return fail('تعداد درخواست‌های شناسایی مقصد زیاد است؛ یک دقیقه دیگر دوباره تلاش کنید', 429);

  const api = platform === 'telegram' ? 'https://api.telegram.org' : 'https://tapi.bale.ai';
  try {
    const meResponse = await fetch(api + '/bot' + token + '/getMe', { signal: AbortSignal.timeout(15000) });
    const me = await meResponse.json() as Record<string, any>;
    if (!me.ok || !me.result?.id) return fail('توکن ربات معتبر نیست', 400);

    const webhookResponse = await fetch(api + '/bot' + token + '/getWebhookInfo', { signal: AbortSignal.timeout(15000) });
    const webhook = await webhookResponse.json() as Record<string, any>;
    if (webhook.ok && webhook.result?.url) {
      return fail('ربات وب‌هوک فعال دارد. برای جلوگیری از اختلال در اتصال موجود، وب‌هوک را خودکار حذف نکردیم؛ مقصد را دستی وارد کنید.', 409);
    }

    const allowed = encodeURIComponent(JSON.stringify(['channel_post', 'my_chat_member', 'message']));
    const updatesResponse = await fetch(api + '/bot' + token + '/getUpdates?limit=100&timeout=0&allowed_updates=' + allowed,
      { signal: AbortSignal.timeout(15000) });
    const updates = await updatesResponse.json() as Record<string, any>;
    if (!updates.ok || !Array.isArray(updates.result)) {
      const reason = String(updates.description || '').slice(0, 160);
      return fail('شناسایی مقصدها انجام نشد. یک پیام تازه در کانال منتشر کنید و دوباره تلاش کنید.' + (reason ? ' ' + reason : ''), 400);
    }

    const found = new Map<string, { id: string; title: string; type: string }>();
    for (const update of updates.result) {
      for (const chat of [update.channel_post?.chat, update.my_chat_member?.chat, update.message?.chat]) {
        if (!chat?.id || chat.type !== 'channel') continue;
        const id = String(chat.id);
        found.set(id, { id, title: String(chat.title || chat.username || id), type: 'channel' });
      }
    }
    return NextResponse.json({
      success: true,
      bot: { id: me.result.id, username: String(me.result.username || '') },
      chats: [...found.values()],
      scannedUpdates: updates.result.length,
      needsNewPost: found.size === 0,
    }, { headers: { 'Cache-Control': 'no-store, private' } });
  } catch {
    return fail('ارتباط امن با سرویس بله/تلگرام برای شناسایی کانال برقرار نشد', 502);
  }
}
