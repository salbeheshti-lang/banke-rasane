import { NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type DeveloperContactEnv = {
  DEVELOPER_TELEGRAM_BOT_TOKEN?: string;
  DEVELOPER_TELEGRAM_CHAT_ID?: string;
};

function fail(error: string, status: number) {
  return NextResponse.json({ success: false, error }, { status, headers: { 'Cache-Control': 'no-store, private' } });
}

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('پایگاه مرکزی در دسترس نیست', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('برای ارسال پیام ابتدا وارد حساب شوید', 401);
  if (user.role !== 'viewer' && !(user.role === 'manager' && user.id === 1)) {
    return fail('این مسیر فقط برای کاربران عادی و حساب مالک توسعه‌دهنده در دسترس است', 403);
  }

  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('متن پیام معتبر نیست', 400);
    body = parsed as Record<string, unknown>;
  } catch {
    return fail('متن پیام معتبر نیست', 400);
  }
  if (Object.keys(body).some(key => key !== 'message')) return fail('فقط متن پیام پذیرفته می‌شود', 400);
  const message = String(body.message || '').trim();
  if (message.length < 8) return fail('متن پیام باید حداقل ۸ نویسه باشد', 400);
  if (message.length > 2000) return fail('متن پیام نباید بیشتر از ۲۰۰۰ نویسه باشد', 400);

  let env: DeveloperContactEnv;
  try {
    env = getCloudflareContext().env as DeveloperContactEnv;
  } catch {
    return fail('اتصال امن تلگرام روی سرور در دسترس نیست', 503);
  }
  const token = String(env.DEVELOPER_TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = String(env.DEVELOPER_TELEGRAM_CHAT_ID || '').trim();
  if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(token) || !chatId) {
    return fail('مسیر امن ارسال پیام هنوز روی سرور تنظیم نشده است', 503);
  }

  const now = Math.floor(Date.now() / 1000);
  const recent = await db.prepare(
    "SELECT COUNT(*) AS total FROM activity_log WHERE user_id = ? AND action = 'developer_contact_sent' AND created_at > ?",
  ).bind(user.id, now - 60).first<{ total: number }>();
  if (Number(recent?.total || 0) >= 3) return fail('برای جلوگیری از ارسال پیاپی، یک دقیقه بعد دوباره تلاش کنید', 429);

  const profile = await db.prepare('SELECT name FROM users WHERE id = ? LIMIT 1')
    .bind(user.id).first<{ name: string }>();
  const roleLabel = user.role === 'manager' ? 'مدیر' : user.role === 'admin' ? 'ادمین' : 'بیننده';
  const sender = String(profile?.name || user.username).slice(0, 100);
  const text = [
    '📨 پیام جدید از بانک‌رسانه',
    '👤 فرستنده: ' + sender,
    '🆔 نام کاربری: ' + user.username,
    '🎭 نقش: ' + roleLabel,
    '',
    '💬 متن پیام:',
    message,
  ].join('\n');

  try {
    const response = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(12000),
    });
    const telegram = await response.json() as Record<string, unknown>;
    if (!response.ok || telegram.ok !== true) {
      console.error('[developer-contact] Telegram delivery rejected', { status: response.status, errorCode: telegram.error_code });
      return fail('ارسال پیام به مقصد انجام نشد؛ تنظیمات ربات را بررسی کنید', 502);
    }
  } catch {
    return fail('ارتباط با سرویس ارسال پیام برقرار نشد؛ دوباره تلاش کنید', 502);
  }

  await db.prepare(
    "INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, 'developer_contact_sent', 'developer', '', 'private_message', ?)",
  ).bind(user.id, user.username, now).run();

  return NextResponse.json({ success: true }, { headers: { 'Cache-Control': 'no-store, private' } });
}
