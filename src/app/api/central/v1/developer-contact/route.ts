import { NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type DeveloperContactEnv = {
  DEVELOPER_TELEGRAM_BOT_TOKEN?: string;
  DEVELOPER_TELEGRAM_CHAT_ID?: string;
  DEVELOPER_TELEGRAM_WEBHOOK_SECRET?: string;
};

function fail(error: string, status: number) {
  return NextResponse.json({ success: false, error }, { status, headers: { 'Cache-Control': 'no-store, private' } });
}

async function resolveWebhookSecret(token: string, configuredSecret?: string): Promise<string> {
  const configured = String(configuredSecret || '').trim();
  if (/^[A-Za-z0-9_-]{32,256}$/.test(configured)) return configured;
  // Main can self-configure its Telegram webhook without requiring a second secret.
  // The token never leaves the server; only its SHA-256 digest is sent as Telegram's secret_token.
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('پایگاه مرکزی در دسترس نیست', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('برای ارسال پیام ابتدا وارد حساب شوید', 401);
  const canContactDeveloper = user.role === 'viewer' || (user.isSuperAdmin && user.username.trim().toLowerCase() === 'admin');
  if (!canContactDeveloper) return fail('این مسیر فقط برای حساب @admin و کاربران مشاهده‌کننده در دسترس است', 403);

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
  if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(token) || !/^-?\d{5,}$/.test(chatId)) {
    return fail('مسیر امن ارسال پیام هنوز روی سرور تنظیم نشده است', 503);
  }

  const now = Math.floor(Date.now() / 1000);
  const recent = await db.prepare(
    "SELECT COUNT(*) AS total FROM activity_log WHERE user_id = ? AND action = 'developer_contact_sent' AND created_at > ?",
  ).bind(user.id, now - 60).first<{ total: number }>();
  if (Number(recent?.total || 0) >= 3) return fail('برای جلوگیری از ارسال پیاپی، یک دقیقه بعد دوباره تلاش کنید', 429);

  const profile = await db.prepare('SELECT name FROM users WHERE id = ? LIMIT 1')
    .bind(user.id).first<{ name: string }>();
  const roleLabel = user.role === 'manager' ? 'مدیر مالک' : 'بیننده';
  const sender = String(profile?.name || user.username).slice(0, 100);

  await db.prepare(
    `INSERT INTO developer_contact_threads (user_id, username, created_at, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET username = excluded.username, updated_at = excluded.updated_at`,
  ).bind(user.id, user.username, now, now).run();
  const thread = await db.prepare('SELECT id FROM developer_contact_threads WHERE user_id = ? LIMIT 1')
    .bind(user.id).first<{ id: number }>();
  if (!thread) return fail('ایجاد صندوق پیام انجام نشد', 500);

  const text = [
    '📨 پیام جدید از بانک‌رسانه',
    '👤 فرستنده: ' + sender,
    '🆔 نام کاربری: ' + user.username,
    '🎭 نقش: ' + roleLabel,
    '🔖 شناسه گفتگو: ' + thread.id,
    '',
    '💬 متن پیام:',
    message,
    '',
    '↩️ برای پاسخ، روی همین پیام Reply بزنید.',
  ].join('\n');

  const inserted = await db.prepare(
    "INSERT INTO developer_contact_messages (thread_id, user_id, direction, message_text, delivery_status, created_at) VALUES (?, ?, 'user', ?, 'pending', ?)",
  ).bind(thread.id, user.id, message, now).run();
  const messageId = Number((inserted as { meta?: { last_row_id?: number } })?.meta?.last_row_id || 0);
  if (!messageId) return fail('ثبت پیام در صندوق انجام نشد', 500);

  try {
    // Register the Main Worker endpoint before sending. The QA branch has its own
    // deployment and does not execute this Main-only registration path.
    const webhookSecret = await resolveWebhookSecret(token, env.DEVELOPER_TELEGRAM_WEBHOOK_SECRET);
    const webhookUrl = new URL('/api/central/v1/developer-contact/webhook', request.url).toString();
    const webhookResponse = await fetch('https://api.telegram.org/bot' + token + '/setWebhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: webhookUrl, secret_token: webhookSecret, allowed_updates: ['message'], drop_pending_updates: false }),
      signal: AbortSignal.timeout(12000),
    });
    const webhookResult = await webhookResponse.json() as { ok?: boolean; error_code?: number };
    if (!webhookResponse.ok || webhookResult.ok !== true) {
      console.error('[developer-contact] Telegram webhook registration rejected', { status: webhookResponse.status, errorCode: webhookResult.error_code });
      await db.prepare("UPDATE developer_contact_messages SET delivery_status = 'failed' WHERE id = ?").bind(messageId).run();
      return fail('مسیر دریافت پاسخ تلگرام روی سرور فعال نشد؛ تنظیمات Webhook را بررسی کنید', 502);
    }

    const response = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true, reply_markup: { force_reply: true, input_field_placeholder: 'پاسخ خود را بنویسید…' } }),
      signal: AbortSignal.timeout(12000),
    });
    const telegram = await response.json() as {
      ok?: boolean;
      error_code?: number;
      result?: { message_id?: number; chat?: { id?: number | string } };
    };
    const telegramMessageId = Number(telegram.result?.message_id || 0);
    const telegramChatId = String(telegram.result?.chat?.id ?? '');
    if (!response.ok || telegram.ok !== true || !telegramMessageId || !telegramChatId) {
      console.error('[developer-contact] Telegram delivery rejected', { status: response.status, errorCode: telegram.error_code });
      await db.prepare("UPDATE developer_contact_messages SET delivery_status = 'failed' WHERE id = ?").bind(messageId).run();
      return fail('ارسال پیام به مقصد انجام نشد؛ تنظیمات ربات را بررسی کنید', 502);
    }
    await db.prepare(
      "UPDATE developer_contact_messages SET delivery_status = 'sent', telegram_chat_id = ?, telegram_message_id = ? WHERE id = ?",
    ).bind(telegramChatId, telegramMessageId, messageId).run();
  } catch {
    await db.prepare("UPDATE developer_contact_messages SET delivery_status = 'failed' WHERE id = ?").bind(messageId).run();
    return fail('ارتباط با سرویس ارسال پیام برقرار نشد؛ دوباره تلاش کنید', 502);
  }

  await db.prepare(
    "INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, 'developer_contact_sent', 'developer', ?, 'private_message', ?)",
  ).bind(user.id, user.username, String(thread.id), now).run();

  return NextResponse.json({ success: true, threadId: thread.id }, { headers: { 'Cache-Control': 'no-store, private' } });
}
